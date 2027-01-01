"""
Main pipeline job — orchestrates the full ingestion → transcript → extraction → store flow.

Episode processing order:
  1. fetch_transcript_text()  — text/caption sources (no audio download)
  2. download_audio() + Whisper — fallback only if step 1 returns None

Performance: sources are RSS-fetched in parallel; episodes are processed (LLM / transcript)
concurrently up to _EPISODE_WORKERS simultaneous workers.
"""

import hashlib
import os
import threading
import traceback
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from worker.core.interfaces import PodcastSource
from worker.core.registry import (
    get_email_provider, get_llm_provider,
    get_storage_provider, get_transcription_provider,
)
from worker.config.settings import DIGEST_RECIPIENT, AUDIO_CACHE_DIR, GROQ_API_KEY
from worker.providers.source.rss_source import RSSSourceProvider
from worker.providers.source.youtube_source import YouTubeSourceProvider
from worker.jobs.episode_filters import is_likely_non_english_title, is_recap_or_highlight_title

_FETCH_WORKERS = 8    # parallel RSS / YouTube metadata fetches
_EPISODE_WORKERS = 4  # concurrent LLM + transcript workers
_WHISPER_LOCK = threading.Lock()  # prevent simultaneous Whisper runs (CPU-bound)
# Serializes LLM extraction across episode workers — transcript fetch/audio
# download stay parallel (pure I/O), but only one episode is ever inside its
# chunk map-reduce at a time. Without this, _EPISODE_WORKERS concurrent
# episodes can burst enough requests at a shared provider to trip its
# per-minute rate limit, which WaterfallLLM then treats as "dead for the rest
# of the run" — cascading failures onto every other in-flight episode that
# happened to be sharing that provider, not just the one that hit the limit.
_LLM_LOCK = threading.Lock()


def run_pipeline(
    since: datetime | None = None,
    send_email: bool = True,
    dry_run: bool = False,
    force_email: bool = False,
) -> dict:
    """
    Full daily pipeline. Returns a summary dict with counts and errors.

    Args:
        since:       Only process episodes published after this datetime.
                     Defaults to 24 hours ago.
        send_email:  Whether to send the digest email after processing.
        dry_run:     Fetch and list episodes only — no download, no LLM, no email.
        force_email: Send digest using today's existing DB insights even if
                     no new episodes were processed this run (for testing).
    """
    if since is None:
        from datetime import timedelta
        since = datetime.now(timezone.utc) - timedelta(hours=24)

    storage = get_storage_provider()
    llm = get_llm_provider()

    sources = storage.get_sources(enabled_only=True)
    print(f"[Pipeline] Running for {len(sources)} source(s) | since={since.date()}")

    stats = {"processed": 0, "skipped": 0, "errors": 0, "insights": 0, "deferred": 0, "feed_errors": 0, "sources": len(sources)}
    stats_lock = threading.Lock()
    errors: list[str] = []
    errors_lock = threading.Lock()
    date_str = datetime.now().strftime("%Y-%m-%d")

    # ── Phase 1: fetch all source episode lists in parallel ─────────────────
    source_batches: list[tuple] = []  # (source, provider, episodes)

    _PLATFORM_LINKS_RETRY_DAYS = 7

    def _fetch(src: PodcastSource):
        prov = _get_source_provider(src)
        try:
            eps = prov.fetch_latest_episodes(src, since=since)
        except Exception as exc:
            # Detect rate-limit / service-unavailable from feedparser status codes
            status_code = getattr(exc, "status_code", None) or getattr(exc, "code", None)
            raise exc  # re-raise; 429/503 handled in the outer except below
        # Check if feedparser itself flagged a rate-limit or server error
        # (fetch_latest_episodes may surface these via the returned feed object)
        http_status = getattr(prov, "_last_feed_status", None)
        if http_status in (429, 503):
            from datetime import timedelta
            error_count = (src.fetch_error_count or 0) + 1
            delay_hours = min(2 ** (error_count - 1), 24)  # 1h, 2h, 4h, … 24h cap
            backoff_until = datetime.now(timezone.utc) + timedelta(hours=delay_hours)
            storage.update_source_backoff(src.id, backoff_until, error_count)
            raise RuntimeError(f"HTTP {http_status} — backing off {delay_hours}h (attempt {error_count})")
        # Successful fetch — clear any previous backoff
        if src.fetch_error_count > 0 or src.backoff_until:
            storage.reset_source_backoff(src.id)
        # Discover platform links: attempt if never tried or last attempt > 7 days ago
        from datetime import timedelta
        platform_stale = (
            src.platform_links_attempted_at is None
            or (datetime.now(timezone.utc) - src.platform_links_attempted_at).days >= _PLATFORM_LINKS_RETRY_DAYS
        )
        if platform_stale and hasattr(prov, "fetch_platform_links"):
            try:
                links = prov.fetch_platform_links(src)
                if links:
                    storage.update_source_platform_links(src.id, links)
                    src.platform_links = links
                    print(f"[{src.name}] platform links: {list(links.keys())}")
            except Exception as e:
                print(f"[{src.name}] [warn] platform link discovery failed: {e}")
            storage.mark_platform_links_attempted(src.id)
        return src, prov, eps

    with ThreadPoolExecutor(max_workers=min(len(sources), _FETCH_WORKERS)) as ex:
        fetch_futures = {ex.submit(_fetch, s): s for s in sources}
        for f in as_completed(fetch_futures):
            src = fetch_futures[f]
            try:
                source, provider, episodes = f.result()
                print(f"[{source.name}] {len(episodes)} new episode(s)")
                source_batches.append((source, provider, episodes))
            except Exception as e:
                msg = f"[ERROR] Fetch failed for {src.name}: {e}"
                print(msg)
                # Shows on the GitHub Actions run page even when the run stays green
                print(f"::warning title=Podcast feed failed::{' '.join(msg.split())}")
                with errors_lock:
                    errors.append(msg)
                with stats_lock:
                    stats["errors"] += 1
                    stats["feed_errors"] += 1

    # ── Phase 2: process all episodes concurrently ───────────────────────────
    all_work = [
        (source, provider, ep)
        for source, provider, episodes in source_batches
        for ep in episodes
    ]

    # Re-queue previously-failed episodes that are due for retry (max 3 attempts)
    if not dry_run:
        try:
            retry_pairs = storage.get_episodes_for_retry(max_retries=3)
            if retry_pairs:
                print(f"[Pipeline] Retrying {len(retry_pairs)} previously-failed episode(s)")
            for ep, src in retry_pairs:
                # Skip if already in this run's work list
                if not any(e.id == ep.id for _, _, e in all_work):
                    all_work.append((src, _get_source_provider(src), ep))
        except Exception as e:
            print(f"[Pipeline] [warn] Could not load retry queue: {e}")

    # Pre-load Whisper model in the main thread before workers start so no
    # episode worker pays the model-load cost while holding _WHISPER_LOCK.
    if all_work and not dry_run:
        get_transcription_provider()

    def _process(source: PodcastSource, provider, episode) -> tuple[str, str | None]:
        """Returns (stat_key, optional_error_message)."""
        if dry_run:
            tag = f"[{source.name}] [{episode.title[:50]}]"
            print(f"  {tag} dry-run — skip")
            return "skipped", None
        return _process_episode(storage, llm, source, provider, episode, date_str)

    with ThreadPoolExecutor(max_workers=_EPISODE_WORKERS) as ex:
        ep_futures = {
            ex.submit(_process, src, prov, ep): (src, ep)
            for src, prov, ep in all_work
        }
        for f in as_completed(ep_futures):
            src, ep = ep_futures[f]
            try:
                status, error_msg = f.result()
                with stats_lock:
                    stats[status] += 1
                    if status == "insights":
                        stats["processed"] += 1
                if error_msg:
                    print(error_msg)
                    with errors_lock:
                        errors.append(error_msg)
                # Queue failed episodes for retry on the next pipeline run
                if status == "errors" and not dry_run:
                    from datetime import timedelta
                    retry_after = datetime.now(timezone.utc) + timedelta(hours=1)
                    try:
                        storage.increment_episode_retry(ep.id, src.id, retry_after, error_msg)
                    except Exception as re:
                        print(f"[Pipeline] [warn] Could not queue retry for {ep.id[:8]}: {re}")
            except Exception as e:
                msg = f"[ERROR] Unexpected worker error: {e}"
                print(msg)
                with errors_lock:
                    errors.append(msg)
                with stats_lock:
                    stats["errors"] += 1

    # ── Post-Phase 2: invalidate the dashboard's public cache ───────────────
    if stats["insights"] > 0 and not dry_run:
        _revalidate_dashboard_cache(date_str)

    # ── Phase 3: digest email ────────────────────────────────────────────────
    should_email = send_email and not dry_run and (stats["insights"] > 0 or force_email)
    if should_email:
        email_date = date_str
        if force_email and stats["insights"] == 0:
            # Use most recent date with insights instead of today (which has none yet)
            available = storage.get_available_dates()
            email_date = available[0] if available else date_str
            print(f"[Email] force_email=True — sending digest from existing DB insights ({email_date})")
        _send_per_user_digests(storage, email_date)

    print(f"\n[Pipeline] Done — {stats}")
    if errors:
        print("[Pipeline] Errors:")
        for e in errors:
            print(f"  {e}")

    return {**stats, "date": date_str, "errors": errors}


# A run with this many failed episodes and nothing to show for it points at
# something broken (storage, transcription, every LLM) rather than one bad feed.
_SYSTEMIC_EPISODE_ERRORS = 3


def systemic_failure_reason(stats: dict) -> str | None:
    """
    Decides whether a pipeline run should be reported as FAILED. Returns the
    reason, or None for a healthy / partially-successful run.

    Individual episode errors (a blocked audio download, one malformed LLM
    reply) are normal for third-party feeds, are queued for retry, and must
    not turn an otherwise good run red — that noise hides real outages.
    """
    errors = stats.get("errors") or []
    if not errors and not stats.get("deferred"):
        return None
    sources = stats.get("sources", 0)
    feed_errors = stats.get("feed_errors", 0)
    if sources and feed_errors >= sources:
        return f"every source feed failed to fetch ({feed_errors}/{sources})"
    if stats.get("insights", 0) > 0:
        return None
    if stats.get("deferred", 0) > 0:
        return f"every LLM provider was exhausted — {stats['deferred']} episode(s) deferred and no insights produced"
    episode_errors = len(errors) - feed_errors
    if episode_errors >= _SYSTEMIC_EPISODE_ERRORS:
        return f"{episode_errors} episodes failed and no insights were produced"
    return None


def run_single_episode(
    audio_url: str,
    source_id: str,
    user_email: str = "",
    send_email: bool = True,
) -> dict:
    """
    Process one specific episode (identified by its audio URL) and optionally
    send a targeted digest email to user_email.

    Used by on-demand processing triggered from the dashboard.
    """
    storage = get_storage_provider()
    llm = get_llm_provider()
    date_str = datetime.now().strftime("%Y-%m-%d")

    source = storage.get_source(source_id)
    if not source:
        return {"error": f"Source {source_id} not found", "date": date_str}

    provider = _get_source_provider(source)

    from datetime import timedelta
    from urllib.parse import unquote as _unquote
    from worker.core.interfaces import Episode as _Episode

    norm_url = _unquote(audio_url)
    episode_id = hashlib.md5(norm_url.encode()).hexdigest()

    # Fast path: already processed — just resend the email
    if storage.episode_exists(episode_id):
        print(f"[SingleEpisode] Already processed ({episode_id[:8]}), resending email")
        if send_email and user_email:
            email = get_email_provider()
            from collections import defaultdict
            insights = storage.get_insights_by_date_and_sources(date_str, [source_id])
            # Fall back to any date if today has no insights for this episode
            if not any(i.episode_id == episode_id for i in insights):
                insights = [i for d in storage.get_available_dates() or []
                            for i in storage.get_insights_by_date_and_sources(d, [source_id])
                            if i.episode_id == episode_id]
            ep_insights = [i for i in insights if i.episode_id == episode_id]
            if ep_insights:
                by_domain: dict[str, list] = defaultdict(list)
                for ins in ep_insights:
                    by_domain[ins.domain].append(ins)
                try:
                    email.send_digest(user_email, ep_insights[0].date, dict(by_domain))
                    print(f"[SingleEpisode] Digest resent to {user_email}")
                except Exception as e:
                    print(f"[SingleEpisode] Email send failed: {e}")
        return {"stat": "resent", "error": None, "date": date_str}

    # Try to locate episode in RSS feed (covers recent episodes)
    since = datetime.now(timezone.utc) - timedelta(days=365)
    try:
        episodes = provider.fetch_latest_episodes(source, since=since)
    except Exception as e:
        return {"error": f"RSS fetch failed: {e}", "date": date_str}

    episode = next((e for e in episodes if _unquote(e.url) == norm_url), None)

    # Fallback: episode is older than the RSS feed window — synthesise a minimal Episode
    if not episode:
        print(f"[SingleEpisode] Not in feed, constructing minimal episode from URL")
        episode = _Episode(
            id=episode_id,
            source_id=source_id,
            title="(Episode)",
            url=norm_url,
            published_at=datetime.now(timezone.utc),
            duration_seconds=0,
            description="",
        )

    print(f"[SingleEpisode] Processing: {episode.title[:80]}")

    stat, error_msg = _process_episode(storage, llm, source, provider, episode, date_str)
    if error_msg:
        print(error_msg)

    # Signal completion status via episode_queue so the dashboard Realtime listener
    # can react instantly — on both success and failure.
    queue_status = "done" if stat == "insights" else "failed"
    try:
        storage.upsert_episode_queue_status(episode.id, source_id, queue_status, error_msg)
        print(f"[SingleEpisode] Queue status → {queue_status}")
    except Exception as e:
        print(f"[SingleEpisode] Failed to write queue status: {e}")

    if stat == "insights" and send_email and user_email:
        email = get_email_provider()
        from collections import defaultdict
        insights = storage.get_insights_by_date_and_sources(date_str, [source_id])
        ep_insights = [i for i in insights if i.episode_id == episode.id]
        if ep_insights:
            by_domain: dict[str, list] = defaultdict(list)
            for ins in ep_insights:
                by_domain[ins.domain].append(ins)
            try:
                email.send_digest(user_email, date_str, dict(by_domain))
                print(f"[SingleEpisode] Digest sent to {user_email}")
            except Exception as e:
                print(f"[SingleEpisode] Email send failed: {e}")

    return {"stat": stat, "error": error_msg, "date": date_str}


def run_digest_fanout(date_str: str | None = None, force: bool = False, target_email: str | None = None) -> None:
    """
    Send digest emails to all eligible users for a given date.
    Called by the hourly digest workflow — no ingestion, just email fan-out.
    Respects each user's digest_hour and digest_timezone preferences.

    Args:
        date_str:     Override the lookup date (YYYY-MM-DD). Defaults to UTC today.
        force:        Skip the hour check — send immediately to all eligible users.
        target_email: If set, only send to this email address (for targeted testing).
    """
    storage = get_storage_provider()
    if date_str is None:
        date_str = datetime.now().strftime("%Y-%m-%d")
    label = f"date={date_str}" + (" (forced)" if force else "") + (f" → {target_email}" if target_email else "")
    print(f"[DigestFanout] Running for {label}")
    _send_per_user_digests(storage, date_str, force=force, target_email=target_email)


def _process_episode(
    storage, llm, source: "PodcastSource", provider, episode, date_str: str
) -> tuple[str, str | None]:
    """Extract insights from one episode. Returns (stat_key, error_msg|None)."""
    tag = f"[{source.name}] [{episode.title[:50]}]"

    if storage.episode_exists(episode.id):
        print(f"  {tag} already processed — skip")
        return "skipped", None

    # Some feeds rotate audio URLs (ad-insertion / tracking redirects) on every
    # fetch, so episode.id (derived from the URL) can differ between runs for
    # what is unmistakably the same episode — same source, title, and
    # published_at. Catch that here so it isn't silently reprocessed into a
    # duplicate insight.
    dup_id = storage.find_duplicate_episode_id(source.id, episode.title, episode.published_at)
    if dup_id:
        print(f"  {tag} duplicate of already-processed episode {dup_id[:8]} (URL changed) — skip")
        return "skipped", None

    # Some podcasts re-publish the same underlying episode more than once —
    # a short "HIGHLIGHTS:"/"Recap:" re-clip, or a dubbed re-release with a
    # foreign-language title. Both are cheap to catch from the title alone,
    # before any transcript/audio/LLM work, so we always keep just the
    # original full-length English episode rather than generating a second,
    # near-duplicate insight card for the same content.
    if is_recap_or_highlight_title(episode.title):
        print(f"  {tag} recap/highlights re-clip — skip")
        return "skipped", None
    if is_likely_non_english_title(episode.title):
        sibling_titles = storage.get_recent_episode_titles(source.id, episode.published_at)
        if any(not is_likely_non_english_title(t) for t in sibling_titles):
            print(f"  {tag} foreign-language variant of an existing English episode — skip")
            return "skipped", None

    # Once every provider in this run has already failed once, every remaining
    # episode is guaranteed to fail the same way — bail before doing any work
    # (no transcript fetch, no audio download, no LLM call) instead of burning
    # one of this episode's limited retry attempts on a call known to fail.
    # This episode is left completely untouched, so it's picked up fresh
    # (not penalized) whenever quota is next available.
    if llm.all_providers_dead:
        print(f"  {tag} skip — every LLM provider is already exhausted this run")
        return "deferred", None

    storage.save_episode(episode)

    # A previous attempt may have already saved a transcript and only failed
    # at the LLM step — skip straight to extraction instead of re-fetching
    # captions or re-downloading/re-transcribing audio for no reason.
    cached_transcript = storage.get_transcript(episode.id)
    transcript_text: str | None = cached_transcript.text if cached_transcript else None
    transcript_source = "cached" if transcript_text else ""

    if not transcript_text:
        try:
            transcript_text = provider.fetch_transcript_text(episode)
            if transcript_text:
                transcript_source = "text"
        except Exception as e:
            print(f"  {tag} [warn] text transcript failed: {e}")

    if not transcript_text:
        print(f"  {tag} downloading audio for Whisper…")
        audio_path: str | None = None
        try:
            audio_path = provider.download_audio(episode)
        except Exception as e:
            return "errors", f"  {tag} [ERROR] audio download: {e}"
        try:
            transcriber = get_transcription_provider()  # singleton — no I/O after first call
            with _WHISPER_LOCK:
                result = transcriber.transcribe(audio_path, domain=source.domain)
            transcript_text = result.text
            transcript_source = "whisper"
            print(f"  {tag} Whisper: {len(transcript_text):,} chars")
        except Exception as e:
            return "errors", f"  {tag} [ERROR] Whisper: {e}"
        finally:
            if audio_path and os.path.exists(audio_path):
                os.remove(audio_path)

    if not transcript_text:
        return "errors", f"  {tag} [ERROR] no transcript available"

    if cached_transcript and transcript_source == "cached":
        transcript = cached_transcript
    else:
        from worker.core.interfaces import Transcript
        transcript = Transcript(episode_id=episode.id, text=transcript_text, language="en")
        storage.save_transcript(transcript)
    print(f"  {tag} transcript [{transcript_source}]: {len(transcript_text):,} chars")

    # Use the episode's release date so the insight appears on the day the podcast
    # was published, not the day the pipeline ran. Falls back to pipeline run date
    # for episodes with missing or implausible published_at values.
    ep_date = date_str
    if episode.published_at and episode.published_at.year >= 2020:
        ep_date = episode.published_at.astimezone(timezone.utc).strftime("%Y-%m-%d")

    try:
        with _LLM_LOCK:
            insight = llm.extract_insights(episode, transcript, domain=source.domain)
        insight.date = ep_date
    except Exception as e:
        if _is_quota_error(e) and GROQ_API_KEY:
            print(f"  {tag} Gemini quota — falling back to Groq")
            try:
                from worker.providers.llm.groq_llm import GroqLLMProvider
                with _LLM_LOCK:
                    groq = GroqLLMProvider()
                    insight = groq.extract_insights(episode, transcript, domain=source.domain)
                insight.date = ep_date
            except Exception as groq_e:
                return "errors", f"  {tag} [ERROR] Groq fallback also failed: {groq_e}"
        else:
            return "errors", f"  {tag} [ERROR] LLM: {e}"

    storage.save_insight(insight)
    if insight.title_en and insight.title_en != episode.title:
        storage.update_episode_title_en(episode.id, insight.title_en)
    storage.mark_episode_done(episode.id)
    storage.mark_episode_queue_resolved(episode.id)
    print(f"  {tag} insights: {len(insight.key_points)} points, {len(insight.key_quotes)} quotes")
    return "insights", None


def _is_quota_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return any(k in msg for k in ("resource_exhausted", "quota", "429"))


def _get_source_provider(source: PodcastSource):
    if source.source_type == "youtube":
        return YouTubeSourceProvider()
    return RSSSourceProvider()


_EMAIL_WORKERS = 8  # max concurrent SMTP connections for digest fan-out


def _send_per_user_digests(storage, date_str: str, force: bool = False, target_email: str | None = None):
    """Fan out personalised digest emails to every user with digest_enabled=TRUE."""
    email = get_email_provider()

    try:
        users = storage.get_users_with_digest_enabled()
    except Exception as e:
        print(f"[Email] Could not load digest users: {e}")
        traceback.print_exc()
        return

    if not users:
        # Fallback for local SQLite dev: send the old single-recipient digest
        _send_single_digest(storage, date_str, email)
        return

    if target_email:
        users = [u for u in users if u.email == target_email]
        if not users:
            print(f"[Email] No digest-enabled user found with email {target_email}")
            return

    print(f"[Email] Sending digests to {len(users)} user(s)")

    def _send_one(user):
        # Resolve user's local time once — used for hour check, DOW check, and date lookup
        try:
            user_tz = ZoneInfo(user.digest_timezone)
            local_now = datetime.now(user_tz)
            user_local_date = local_now.strftime("%Y-%m-%d")
        except ZoneInfoNotFoundError:
            print(f"[Email] {user.email} — unknown timezone '{user.digest_timezone}', using UTC date")
            local_now = datetime.now(timezone.utc)
            user_local_date = date_str  # fall back to the UTC date

        # Check if the current hour in the user's timezone matches their chosen send hour
        if not force and local_now.hour != user.digest_hour:
            print(f"[Email] {user.email} — not their send hour (local={local_now.hour}, want={user.digest_hour}), skipping")
            return

        # Weekly users only receive on their chosen day of week (0=Monday…6=Sunday)
        if user.digest_frequency == "weekly":
            if local_now.weekday() != user.digest_day_of_week:
                print(f"[Email] {user.email} — weekly digest not scheduled today, skipping")
                return

        source_ids = storage.get_user_subscribed_source_ids(user.user_id)
        if not source_ids:
            print(f"[Email] {user.email} — no subscriptions, skipping")
            return
        # Use the user's LOCAL date so that evening sends (e.g. 8 PM EST = midnight UTC)
        # look up insights for the correct day rather than the next UTC day.
        weekly = user.digest_frequency == "weekly"
        dates = _previous_week(user_local_date) if weekly else [user_local_date]
        period = f"{dates[-1]} to {dates[0]}" if weekly else user_local_date
        insights = [i for d in dates for i in storage.get_insights_by_date_and_sources(d, source_ids)]
        if not insights:
            print(f"[Email] {user.email} — no insights for {period}, skipping")
            return
        by_domain: dict[str, list] = defaultdict(list)
        for ins in insights:
            if user.digest_domains is None or ins.domain in user.digest_domains:
                by_domain[ins.domain].append(ins)
        if not by_domain:
            print(f"[Email] {user.email} — no insights match domain filter, skipping")
            return
        if weekly:
            shown = [i for group in by_domain.values() for i in group]
            ok = email.send_weekly_digest(
                user.email, period, dict(by_domain), _insight_titles(storage, shown), _app_url())
        else:
            ok = email.send_digest(user.email, period, dict(by_domain))
        status = "sent" if ok else "failed"
        count = sum(len(group) for group in by_domain.values())
        print(f"[Email] {user.email} — {count} insight(s) for {period} — {status}")

    with ThreadPoolExecutor(max_workers=min(len(users), _EMAIL_WORKERS)) as ex:
        futures = {ex.submit(_send_one, u): u for u in users}
        for fut in as_completed(futures):
            user = futures[fut]
            exc = fut.exception()
            if exc:
                print(f"[Email] {user.email} — error: {exc}")
                traceback.print_exc()


def _previous_week(today: str) -> list[str]:
    """
    The 7 complete days before `today` (YYYY-MM-DD), newest first. Today is
    left for next week's email, so consecutive digests neither overlap nor skip.
    """
    end = datetime.strptime(today, "%Y-%m-%d")
    return [(end - timedelta(days=n)).strftime("%Y-%m-%d") for n in range(1, 8)]


def _insight_titles(storage, insights: list) -> dict[str, str]:
    """Insight id -> "Podcast — Episode title", with whatever parts can be looked up."""
    sources: dict[str, str] = {}
    titles: dict[str, str] = {}
    for ins in insights:
        if ins.source_id not in sources:
            source = storage.get_source(ins.source_id)
            sources[ins.source_id] = source.name if source else ""
        episode = None if ins.title_en else storage.get_episode(ins.episode_id)
        episode_title = ins.title_en or (episode.title if episode else "")
        titles[ins.id] = " — ".join(p for p in (sources[ins.source_id], episode_title) if p)
    return titles


def _app_url() -> str:
    url = os.getenv("NEXT_APP_URL", "").rstrip("/")
    if not url:
        print("[Email] NEXT_APP_URL not set — weekly digest will have no links")
    return url


def _revalidate_dashboard_cache(date_str: str) -> None:
    """Call the Next.js on-demand revalidation endpoint so public guests see fresh insights."""
    import requests as _requests
    url = os.getenv("NEXT_APP_URL", "").rstrip("/")
    secret = os.getenv("REVALIDATE_SECRET", "")
    if not url or not secret:
        return
    try:
        resp = _requests.post(
            f"{url}/api/revalidate",
            headers={"x-revalidate-secret": secret},
            timeout=10,
        )
        if resp.ok:
            print(f"[Pipeline] Dashboard cache revalidated ({date_str})")
        else:
            print(f"[Pipeline] Revalidation failed: HTTP {resp.status_code}")
    except Exception as e:
        print(f"[Pipeline] Revalidation error (non-fatal): {e}")


def _send_single_digest(storage, date_str: str, email):
    """Legacy single-recipient digest for local SQLite dev mode."""
    if not DIGEST_RECIPIENT:
        print("[Email] DIGEST_RECIPIENT not set — skipping.")
        return

    insights = storage.get_insights_by_date(date_str)
    if not insights:
        print("[Email] No insights for today — skipping.")
        return

    by_domain: dict[str, list] = defaultdict(list)
    for ins in insights:
        by_domain[ins.domain].append(ins)

    try:
        email.send_digest(DIGEST_RECIPIENT, date_str, dict(by_domain))
    except Exception as e:
        print(f"[Email] Send failed: {e}")
        traceback.print_exc()
