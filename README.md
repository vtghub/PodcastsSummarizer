# Podcast Insights System

Automatically extracts daily insights from podcasts and surfaces them via a personalized email digest and a web dashboard. Multi-user with Supabase Auth — each user subscribes to the podcasts they care about and receives their own daily digest.

---

## Architecture

→ See **[docs/architecture.md](docs/architecture.md)** for the full Mermaid diagram.

| Layer | Technology | Role |
|---|---|---|
| **Scheduler** | GitHub Actions (cron) | Ingestion pipeline every 4 hours; hourly digest fan-out; weekly recommendations Sundays 10 AM UTC |
| **Source** | Python — RSS / yt-dlp | Fetches episode metadata and audio (8 parallel RSS workers; 4 concurrent transcript/audio workers — LLM extraction itself is serialized one-episode-at-a-time across those workers, see LLM row) |
| **Transcription** | OpenAI Whisper (local, `tiny` model) | Converts audio to text when no caption available |
| **LLM** | Free-tier waterfall (Gemini 3.5 Flash/Flash-Lite, Groq GPT-OSS 120B/20B + Qwen3.8 27B, Cloudflare GPT-OSS 120B + GLM 4.7 Flash, Cohere Command A+, Mistral Small + Ministral 14B, 3 OpenRouter free slots; Cerebras trial credit last) | Extracts summary, key points, quotes, action items; chunked map-reduce for long transcripts; falls through to the next provider on quota/failure, sticky per-run so a dead provider isn't retried per chunk; toggle/reorder without a deploy via `/admin/llm-providers`. Model ids were re-verified against each provider's live catalog on 2026-10-16 — free lineups churn every few months and a retired model fails silently inside the waterfall (just skipped), so re-verify periodically (see `provider_registry.py`). LLM calls are serialized across episode workers (one episode's full chunk set finishes before the next starts) so a burst of concurrent requests can't trip a shared provider's per-minute rate limit and cascade failures onto unrelated episodes; once every provider is exhausted for the run, remaining episodes are deferred untouched (no wasted retry attempts) rather than each failing individually — see `retry_failed_episodes.yml` below for automatic recovery. |
| **Storage** | Supabase PostgreSQL (prod) / SQLite (dev) | Episodes, transcripts, insights, user profiles, subscriptions |
| **Email** | Gmail SMTP | Per-user personalized daily digest |
| **Dashboard** | Next.js 15 on Vercel | Insights viewer; podcast subscription management; profile |
| **Auth** | Supabase Auth (email + password, JWT, SSR cookies) | Full multi-user; RLS in Supabase |

---

## Request Workflow

→ See **[docs/request-workflow.md](docs/request-workflow.md)** for full sequence diagrams covering:
- Pipeline (GitHub Actions → Supabase → Gmail)
- Public dashboard request (`/dashboard`)
- Authenticated dashboard (personalized by subscriptions)
- My Podcasts — subscribe / unsubscribe flow
- Register / login / logout
- Profile update
- Admin source management

---

## Project Structure

```
PodcastsSummarizer/
│
├── worker/                          # Python ingestion pipeline
│   ├── core/
│   │   ├── interfaces.py            # Abstract provider contracts + UserDigestProfile dataclass
│   │   └── registry.py              # Resolves providers from env settings
│   ├── config/
│   │   └── settings.py              # All config — reads from .env
│   ├── providers/
│   │   ├── source/
│   │   │   ├── rss_source.py        # RSS feed fetching + audio download
│   │   │   └── youtube_source.py    # YouTube transcript + audio
│   │   ├── transcription/
│   │   │   └── local_whisper.py     # OpenAI Whisper (runs on Actions runner); domain-aware initial_prompt per source domain; post-processing corrections for known proper-noun mishearings (e.g. "Cloud AI" → "Claude AI", "Claude co-work" → "Claude Cowork")
│   │   ├── llm/
│   │   │   ├── gemini_llm.py        # Google Gemini — parametrized model (3.5 Flash + 3.5 Flash-Lite slots; GEMINI_MODEL / GEMINI_MODEL_LITE)
│   │   │   ├── groq_llm.py          # Groq — parametrized model (GPT-OSS 120B / Qwen3.8 27B / GPT-OSS 20B slots, separate quota buckets; GROQ_MODEL / GROQ_MODEL_QWEN / GROQ_MODEL_SMALL)
│   │   │   ├── mistral_llm.py       # Mistral — parametrized model (Mistral Small + Ministral 14B slots, rate-limited independently; REST)
│   │   │   ├── together_llm.py      # Together AI — Llama 3.1 8B Instruct Turbo (REST, OpenAI-compatible); NOT in the default waterfall (no free tier any more) — standalone via LLM_PROVIDER=together
│   │   │   ├── cohere_llm.py        # Cohere Command A+ (REST); reads only `text` content blocks — newer models return a `thinking` block first
│   │   │   ├── cerebras_llm.py      # Cerebras GPT-OSS 120B (REST, OpenAI-compatible) — trial credit only since Jul 2026 (one-time $5, 30 days, no auto-billing); the LAST waterfall rung
│   │   │   ├── cloudflare_llm.py    # Cloudflare Workers AI — GPT-OSS 120B and GLM 4.7 Flash; needs API token + account id; 10,000 free Neurons/day shared by both; a spent daily allocation isn't retried
│   │   │   ├── openrouter_llm.py    # OpenRouter — parametrized model (3 free-tier slots incl. the `openrouter/free` router; every model must be `:free`)
│   │   │   ├── chunking.py          # Shared chunked map-reduce extraction for long transcripts (split → per-chunk summarize → synthesize); logs each call's chunk/phase/provider/status to extraction_chunk_log (best-effort, migration 021)
│   │   │   ├── text_utils.py        # parse_json_response() — lenient fence/prose-stripping JSON parser shared by all providers
│   │   │   ├── waterfall.py         # WaterfallLLM — chains ordered (name, generate_fn) steps; sticky dead-provider tracking (skips a failed provider for the rest of the run instead of retrying it every chunk)
│   │   │   ├── provider_registry.py # PROVIDER_SLOTS (curated ladder) + build_enabled_slots(config, catalog) — applies the model catalog (retired out, discovered in), then admin-configured enabled/priority
│   │   │   ├── model_catalog.py     # Provider catalog listings, free-model candidate filters, error classification and add/retire rules used by the daily model refresh
│   │   │   └── waterfall_llm.py     # WaterfallLLMProvider — builds the pipeline's waterfall from provider_registry + Supabase-stored admin config (scope='pipeline')
│   │   ├── storage/
│   │   │   ├── sqlite_storage.py    # Local SQLite (dev, single-user)
│   │   │   └── supabase_storage.py  # Cloud Postgres — per-user digest helpers; find_duplicate_episode_id() catches episodes re-fetched under a new id when a feed rotates its audio URL; get_recent_episode_titles() supports foreign-language re-release detection (episode_filters.py); update_episode_title_en() persists English title translations; get_llm_provider_config() reads admin-configured waterfall overrides (scope='pipeline')
│   │   └── email/
│   │       └── gmail_smtp.py        # Gmail App Password SMTP + HTML renderer
│   └── jobs/
│       ├── pipeline.py              # Orchestration: fetch → transcribe → LLM → store → async email fan-out; episode retry; RSS backoff; run_single_episode() for on-demand. LLM extraction is serialized across the 4 episode workers (_LLM_LOCK) and short-circuits to a no-penalty "deferred" status once every provider is exhausted for the run; retries reuse an already-saved transcript instead of re-fetching/re-transcribing; skips highlights/recap re-clips and same-source foreign-language re-releases of an episode (episode_filters.py) before any transcript/audio/LLM work
│       ├── episode_filters.py       # Cheap title-only heuristics run before transcript/audio/LLM work: is_recap_or_highlight_title() (regex for "HIGHLIGHTS:"/"Recap:"/etc.), is_likely_non_english_title() (majority-non-Latin-script titles, skipped only if the source already has an English-titled episode within a 14-day window) — prevents duplicate insight cards when a podcast republishes the same interview as a dub or short clip
│       ├── recommendations.py       # Weekly recommendations job: LLM-ranked (scope='recommendations' waterfall, heuristic fallback) best insights + trending podcast discovery per user
│       ├── backfill_platform_links.py  # One-time job: discover platform URLs for all existing sources
│       ├── backfill_published_at.py    # One-time job: backfill episode published dates from RSS feeds
│       ├── backfill_insights.py        # Resumable job: re-runs every existing insight through the current LLM waterfall (scope='pipeline'), reusing its saved transcript; one bounded batch per invocation, progress tracked in backfill_jobs (migration 020)
│       ├── refresh_llm_models.py       # Daily job: probes every ladder model with a real request, retires withdrawn ones, adds working free ones (llm_model_catalog); --dry-run
│       ├── retry_failed_episodes.py    # Dedicated recovery job: re-attempts episode_queue rows with status='failed' using a fresh waterfall instance (reuses pipeline.py's _process_episode, so it gets the transcript-cache skip + exhaustion short-circuit too); bounded batch per invocation via --limit
│       └── seed_dictionary.py          # One-time (idempotent) job: loads Princeton WordNet (~130k word-sense entries) into dictionary_entries via NLTK — powers the insight card word-lookup feature
│   └── tests/
│       └── test_pipeline.py         # Pytest suite (137 tests) — SQLite storage, fan-out logic, email providers, pipeline resilience, _process_episode (exhaustion short-circuit + transcript-cache reuse + episode-variant skip), chunked extraction (incl. per-chunk logging), waterfall (incl. sticky dead-provider fallback + all_dead), LLM-backed ranking, insight backfill job, retry-failed-episodes job, provider registry (ladder guards: unique keys, Cerebras last, Together excluded, OpenRouter free-only, multi-model slots bind distinct models), Cohere thinking-block parsing, live Cerebras model discovery, episode-title-variant heuristics, systemic-vs-partial run failure, model catalog add/retire rules, Cloudflare provider, weekly digest window and teaser email
│
├── supabase/
│   └── migrations/
│       ├── 001_initial.sql          # Core tables: sources, episodes, transcripts, insights
│       ├── 002_multi_user.sql       # user_profiles, user_subscriptions, RLS policies
│       ├── 003_platform_links.sql   # platform_links JSONB column on sources
│       ├── 004_episode_queue.sql    # episode_queue table for async pipeline status signalling
│       ├── 005_engagement.sql       # insight_views, insight_reactions, insight_comments, comment_reactions
│       ├── 006_perf_indexes.sql     # Composite indexes on insights(date,source_id), (source_id,episode_id), (source_id,date)
│       ├── 007_fts.sql              # search_vector tsvector + GIN index + trigger + backfill for full-text search
│       ├── 008_digest_domains.sql   # digest_domains text[] on user_profiles for per-user email domain filter
│       ├── 009_pipeline_resilience.sql  # retry_count + retry_after on episode_queue; backoff_until + fetch_error_count + platform_links_attempted_at on sources
│       ├── 010_bookmarks.sql        # insight_bookmarks table with RLS (per-user SELECT/INSERT/DELETE)
│       ├── 011_last_visited.sql     # last_visited_at TIMESTAMPTZ on user_profiles (new-insight badge)
│       ├── 012_digest_frequency.sql # digest_frequency ('daily'|'weekly') + digest_day_of_week (0=Mon…6=Sun) on user_profiles
│       ├── 013_backfill_insight_dates.sql # One-time backfill: sets insight.date = episode.published_at for all existing rows
│       ├── 013_digest_timezone.sql  # digest_timezone TEXT on user_profiles (IANA tz string, default America/New_York)
│       ├── 014_insight_views_delete.sql # Adds DELETE RLS policy on insight_views so users can remove their own view rows (Mark as Unread)
│       ├── 015_search_vector_sources_episodes.sql # Extends search_vector trigger to include episode title + source name (search by podcast/episode/guest name)
│       ├── 016_admin_realtime.sql   # is_admin_user() SECURITY DEFINER + admin read-all RLS on user_profiles; adds user_profiles to supabase_realtime publication
│       ├── 017_episode_title_en.sql # title_en TEXT on episodes — English translation of non-English episode titles
│       ├── 018_llm_provider_config.sql # llm_provider_config table (provider_key, enabled, priority) — admin-editable LLM waterfall config
│       ├── 019_llm_provider_config_scopes.sql # Adds scope column ('pipeline' | 'ask_ai'); primary key becomes (scope, provider_key) so extraction and Ask AI have independent waterfalls
│       ├── 020_backfill_jobs.sql    # backfill_jobs + backfill_failures tables — tracks the resumable insight-reextraction backfill job (admin-only RLS, Realtime on backfill_jobs)
│       ├── 021_extraction_chunk_log.sql # extraction_chunk_log table — per-chunk LLM call detail (which model, status, error) written by chunked_extract(), admin-only RLS
│       ├── 022_dictionary_entries.sql # dictionary_entries table — English word lookup (seeded from WordNet, worker/jobs/seed_dictionary.py); public-readable RLS
│       ├── 023_weekly_recommendations_toggle.sql # weekly_recommendations_enabled BOOLEAN (default TRUE) on user_profiles — admin-controlled, independent of digest_enabled
│       ├── 024_episode_notes.sql    # episode_notes table (keyed on episode_id, not insight_id) with RLS (per-user SELECT/INSERT/UPDATE/DELETE) — private multi-note-per-episode annotations
│       ├── 025_llm_model_catalog.sql  # llm_model_catalog (provider, model_id, status, source, failure/health columns) — service-role only
│       └── 026_user_groups.sql      # user_groups + user_source_groups — personal podcast groups (per-user RLS)
│
├── dashboard/                       # Next.js 15 web dashboard
│   ├── app/
│   │   ├── layout.tsx               # Root layout — async; fetches user server-side; passes to NavBar
│   │   ├── dashboard/page.tsx       # Daily Insights — personalized when signed in; WelcomeOnboarding for new users; public preview for guests; PDF/Excel/Word export button for signed-in users
│   │   ├── dashboard/loading.tsx    # Instant skeleton shown by Next.js while the server fetches insight data
│   │   ├── analytics/page.tsx       # Analytics dashboard — KPI cards, insights-per-day chart, domain breakdown, top insights (signed-in only)
│   │   ├── saved/page.tsx           # Saved Insights — lists all bookmarked insights for signed-in user, sorted by bookmark date
│   │   ├── notes/page.tsx           # My Notes — lists every episode the signed-in user has private notes on, grouped and collapsible, most-recently-active episode first
│   │   ├── podcasts/page.tsx        # Podcast catalog — public read-only for guests, full subscribe/unsubscribe for signed-in users; admin controls
│   │   ├── profile/page.tsx         # User profile — loads settings and renders ProfileForm, passing the Episode Digest card into its right-hand column
│   │   ├── onboarding/page.tsx      # New-user onboarding wizard (auth-required; redirects to /dashboard if already subscribed)
│   │   ├── admin/users/page.tsx     # Admin-only user management — list/search users, grant/revoke admin, enable/disable email digest, subscribe/unsubscribe from Weekly Recommendations, reset onboarding, cascade-delete user (redirects non-admins to /dashboard)
│   │   ├── admin/llm-providers/page.tsx # Admin-only LLM waterfall control — toggle/reorder providers per feature (Pipeline Extraction, Ask AI, Recommendations), no deploy needed
│   │   ├── admin/task-status/page.tsx # Admin-only pipeline health — GitHub Actions runner status, episode transcription details (3-state: succeeded / recovered after retry / failed), Failed Episodes list with "Retry now"
│   │   ├── recommendations/page.tsx # On-demand best-of-week insights + trending podcasts, refreshed live via /api/recommendations (signed-in)
│   │   ├── about/page.tsx           # Public About page — feature overview, free-model waterfall list, credit pill, CTA buttons (no auth required)
│   │   ├── ask/page.tsx             # Server wrapper — fetches subscribedSources, renders AskChat (signed-in)
│   │   ├── login/page.tsx           # Email + password sign-in; "Forgot password?" link to /forgot-password
│   │   ├── forgot-password/page.tsx # Password reset request — email entry, calls supabase.auth.resetPasswordForEmail() client-side
│   │   ├── reset-password/page.tsx  # Password reset landing page — detects the recovery session from the email link, sets a new password via supabase.auth.updateUser()
│   │   ├── register/page.tsx        # New user registration
│   │   └── api/
│   │       ├── auth/login/          # signInWithPassword → Supabase sets SSR cookies
│   │       ├── auth/logout/         # signOut
│   │       ├── auth/register/       # signUp + INSERT user_profiles
│   │       ├── sources/             # CRUD for podcast catalog (admin only)
│   │       ├── subscriptions/       # GET/POST user subscriptions
│   │       ├── subscriptions/[id]/  # DELETE subscription
│   │       ├── digest/send/         # POST — send now (authed): { type: 'digest'|'recommendations', frequency?, domains?, timezone? } or { episodeId }
│   │       ├── digest/preview/      # GET ?type=&frequency=&domains=&timezone= — the same email as HTML in the browser (no email sent)
│   │       ├── digest/episodes/     # GET — RSS-aware episode list with processed flag
│   │       ├── digest/process/      # POST — trigger workflow_dispatch for unprocessed episode
│   │       ├── digest/status/       # GET — poll DB for insights on a specific episode
│   │       ├── podcasts/search/     # GET — proxy iTunes Search API for podcast name lookup
│   │       ├── recommendations/podcasts/ # GET ?domains=X,Y — catalog sources + iTunes suggestions for onboarding
│   │       ├── profile/             # GET/PUT user profile (display_name, digest_enabled, digest_hour, digest_domains, digest_frequency, digest_day_of_week)
│   │       ├── revalidate/          # POST — on-demand Next.js cache bust (called by pipeline after new insights saved)
│   │       ├── insights/[id]/engagement/ # GET ?view=1 — batched: record view + fetch views/likes/dislikes/commentCount/bookmarked/is_read in one round-trip
│   │       ├── insights/[id]/engagement/unread/ # DELETE — removes caller's insight_views row (mark as unread); requires auth
│   │       ├── insights/[id]/bookmark/ # GET is-bookmarked · POST toggle bookmark on/off (authed)
│   │       ├── insights/[id]/react/ # GET counts+mine · POST toggle like/dislike
│   │       ├── insights/[id]/comments/ # GET list · POST add comment
│   │       ├── episodes/[id]/notes/ # GET list caller's notes for this episode · POST add a note (authed; 401 otherwise)
│   │       ├── groups/              # POST create or rename · [id] PATCH/DELETE · assignments PUT (authed)
│   │       ├── episode-notes/[id]/  # PATCH edit note body (debounced autosave) · DELETE — both ownership-checked (authed)
│   │       ├── insights/export/     # GET ?format=csv|word|json|pdf&date=YYYY-MM-DD — download insights for a date (authed)
│   │       ├── insights/search/     # GET ?q= — full-text websearch across summary, key_points, quotes, tags; optional ?domain= ?from= ?to= filters
│   │       ├── ask/                 # POST — LLM Q&A: FTS context retrieval + 14-slot free-tier waterfall (see `lib/llm-waterfall.ts`), order/enabled reads llm_provider_config (scope='ask_ai') with hardcoded default fallback
│   │       ├── ask/suggestions/     # GET — personalized suggested questions from the user's subscriptions + last-7-days insights, templated (no LLM call); generic static fallback if nothing to personalize from
│   │       ├── ask/episode/         # GET ?id= — episode title/source/hasTranscript for the picker + deep links · POST { episodeId, question } — answers from the episode's saved transcript directly (works even without a generated insight), scope='ask_ai' waterfall
│   │       ├── admin/users/         # GET — list all users (auth.users + user_profiles + per-domain subscription channels), admin only
│   │       ├── admin/users/[id]/    # PATCH { is_admin } or { reset_onboarding } · DELETE — auth.admin.deleteUser cascades to all user_id-FK tables; admin only, self-protected
│   │       ├── admin/users/[id]/subscriptions/ # GET catalog + user's subscribedIds · POST/DELETE { sourceId } — admin subscribes/unsubscribes any user to/from any podcast
│   │       ├── admin/llm-providers/ # GET — providers grouped by scope ({pipeline, ask_ai, recommendations}) · PATCH { scope, provider_key, enabled?, priority? } — admin only
│   │       ├── admin/llm-providers/test/ # POST — "Test providers": one tiny request to every ladder slot in parallel (probeLadder()), returns per-slot health `ok | rate_limited | empty | error | timeout | no_key` + latency; admin only (403 otherwise), POST because it spends free quota, maxDuration 60s
│   │       ├── admin/backfill/      # GET — latest insight-reextraction backfill job + recent failures · POST — workflow_dispatch one batch now, admin only
│   │       ├── admin/workflows/     # GET — every GitHub Actions workflow + its most recent run · POST { action: "dispatch"|"cancel" } — trigger or cancel a run, admin only
│   │       ├── admin/extraction-chunks/ # GET — the 15 most recently chunked episodes with per-chunk LLM model/status/error detail, admin only
│   │       ├── recommendations/     # GET — on-demand best-of-week insight ranking (scope='recommendations') + trending unsubscribed podcasts, authed
│   │       └── comments/[id]/       # DELETE own comment · /react POST like/dislike comment
│   ├── components/
│   │   ├── NavBar.tsx               # Sticky nav — My Podcasts, Ask, For You (signed-in, desktop only), a "More ▾" dropdown (Analytics, Saved, My Notes, About) keeping the primary row uncluttered, "N new" pill when unread insights exist, Search button (Cmd/Ctrl+K overlay), user dropdown (Profile, admin-only "Manage Users" + "LLM Providers" + "Task Status" links, Sign out), TTS toggle (icon-only below xl), theme picker; listens for custom "profile:displayname" event to update display name instantly on profile save
│   │   ├── AnalyticsDashboard.tsx   # Client component — KPI cards, SVG bar chart (insights/day), domain breakdown bars, top-10 most-viewed list
│   │   ├── ExportDropdown.tsx       # Client component — "↓ Export ▾" button with PDF / Excel / Word options; left-aligned dropdown for mobile
│   │   ├── InsightCard.tsx          # Per-episode insight with read-aloud, bookmark toggle (☆/★), engagement bar (incl. a Sparkles "Ask AI about this episode" button deep-linking to /ask?episode=<id>, and a StickyNote "My notes" toggle opening NotesPanel); shows episode.title_en (English translation) in place of a non-English title when available; `defaultExpanded` opens every section on `/insight/[id]`
│   │   ├── SavedInsightsList.tsx    # Client wrapper for /saved — renders bookmarked InsightCards with empty state
│   │   ├── NotesPanel.tsx           # Expandable "My Notes" panel on InsightCard — lazy-loads on first expand; debounced auto-create (~600ms after typing stops) for new notes, renders each existing note as a NoteRow
│   │   ├── NoteRow.tsx              # One editable private note — debounced autosave on edit (PATCH), confirm-then-delete (DELETE); shared by InsightCard's NotesPanel and MyNotesList
│   │   ├── MyNotesList.tsx          # Client wrapper for /notes — episodes grouped by most-recent note activity; chevron toggles the collapsible NoteRow list, title/domain area links to /insight/[id] when that episode has a generated insight (plain text otherwise)
│   │   ├── DomainInsightView.tsx    # Domain tab filter (client) + Supabase Realtime subscription (auto-refresh on new insights)
│   │   ├── PodcastManager.tsx       # Catalog — All/Subscribed switch, domain tabs, initials-tile cards; optimistic subscribe toggles (revert + toast on failure); admin reclassify
│   │   ├── ProfileForm.tsx          # Profile layout: display-name card, Email Digest beside Weekly Recommendations + Episode Digest, on/off switches in card headers, send time next to timezone, per-domain filter chips, send/preview footers, sticky save bar with unsaved-changes state
│   │   ├── GroupManager.tsx         # Manage groups dialog — create, rename, recolour, delete/reset personal groups
│   │   ├── OnboardingWizard.tsx     # 3-step onboarding: domain picker → catalog + iTunes recommendations → subscribe & finish
│   │   ├── WelcomeOnboarding.tsx    # Fallback first-run card shown on dashboard if user skips onboarding — 3-step guide + CTA to /onboarding
│   │   ├── AdminUsersManager.tsx    # Client component for /admin/users — search, grant/revoke admin, enable/disable email digest (digest_enabled toggle), subscribe/unsubscribe from Weekly Recommendations (weekly_recommendations_enabled toggle), reset onboarding, cascade-delete (self-delete and self-demote blocked); each row collapsible (default collapsed) showing domain badges + per-domain channel names; expanding lazy-loads a "Manage subscriptions" panel to subscribe/unsubscribe the user to/from any catalog podcast; live updates via Supabase Realtime on user_profiles INSERT/DELETE (no polling) + manual Refresh button
│   │   ├── LlmProviderManager.tsx   # Client component for /admin/llm-providers — three sections (Pipeline Extraction, Ask AI, Recommendations), each independently toggle/reorder-able; optimistic UI with revert-on-failure toast; per-provider indicator distinguishes "runs in the dashboard" (env var checked live) from "runs in the worker" (checked at GitHub Actions/Supabase instead); a "Test providers" button shows a live health chip + latency on every row and a one-line summary
│   │   ├── TaskStatusManager.tsx    # Client component for /admin/task-status — insight backfill job progress bar, succeeded/failed/remaining counts, recent failures list, "Run batch now" button; Realtime-updated (no polling)
│   │   ├── AskChat.tsx              # Client component for /ask — two modes: "My Podcasts" (FTS-based chat, personalized suggested questions) and "Ask About an Episode" (podcast→episode picker, chats against that episode's saved transcript directly via /api/ask/episode); reads ?episode=<id> on mount for deep links from InsightCard / EpisodeDigestPicker
│   │   ├── LocalDateGuard.tsx       # Client component — corrects dashboard date when browser timezone differs from server UTC (runs once on mount; no-op if dates match)
│   │   ├── SendDigestButton.tsx     # Send-now + Preview button pair, used in both the Email Digest and Weekly Recommendations cards of ProfileForm
│   │   ├── EpisodeDigestPicker.tsx  # Pick podcast + episode → send or queue targeted digest, or "Ask AI about this episode" (deep-links to /ask?episode=<id>)
│   │   ├── SignOutButton.tsx        # POST /api/auth/logout → redirect
│   │   └── DateNav.tsx              # Calendar date picker — popover (desktop) / compact centred modal (mobile); available-date highlights; prefetches all dates
│   ├── contexts/
│   │   ├── ThemeContext.tsx          # 5 themes; CSS vars applied at runtime
│   │   └── TTSContext.tsx            # Global read-aloud enable/disable
│   ├── lib/
│   │   ├── auth.ts                  # React-cached getUser(), getUserId(), isAdmin(), getDisplayName()
│   │   ├── analytics.ts             # getAnalytics(userId) — aggregates totals, insights-per-day, domain stats, top insights from subscribed sources
│   │   ├── db.ts                    # Supabase / SQLite queries; unstable_cache for public views
│   │   ├── domain-colors.ts         # Canonical DOMAINS order + per-domain Tailwind colour tokens (classes are safelisted in globals.css)
│   │   ├── groups.ts / groups-db.ts # Personal groups: resolution logic (assignment, else default domain) and per-user storage
│   │   ├── email.ts                 # nodemailer Gmail SMTP sender + renderers: daily digest, weekly summary digest and weekly recommendations (the last two mirror worker/providers/email/gmail_smtp.py — change both)
│   │   ├── profile-email.ts         # Builds the content behind the Profile page's send/preview buttons (daily vs previous-7-days window, domain filter)
│   │   ├── recommendations.ts       # computeWeeklyRecommendations() — shared by /api/recommendations and the Profile buttons
│   │   ├── supabase.ts              # Service-role Supabase client (server-only)
│   │   ├── supabase-browser.ts      # Anon-key Supabase client singleton (browser — Realtime)
│   │   ├── llm-model-catalog.ts     # Mirrors the worker's apply_catalog()/auto_slot_key() over llm_model_catalog — used by the TS waterfall and the admin LLM page
│   │   └── llm-waterfall.ts         # Shared JS-callable waterfall (Gemini 3.5 Flash/Flash-Lite, Groq GPT-OSS 120B/20B + Qwen3.8 27B, Cloudflare GPT-OSS 120B + GLM 4.7 Flash, Cohere Command A+, Mistral Small + Ministral 14B, 3 OpenRouter free slots, Cerebras (trial credit, last)) + runWaterfall(scope, prompt) reading llm_provider_config — used by both /api/ask and /api/recommendations; 2048-token output cap so reasoning models (Gemini 3.x, GPT-OSS, Nemotron) aren't truncated mid-thought; `buildLadder()` is shared by `runWaterfall()` and `probeLadder()` (admin "Test providers")
│   └── middleware.ts                # Supabase SSR session refresh; guards /api routes (401 if no user); token-bucket rate limiting (20 req/min) on comment/reaction mutations
│
├── docs/
│   ├── architecture.md              # Mermaid system architecture diagram
│   └── request-workflow.md          # Mermaid request flow sequence diagrams
│
├── .github/workflows/
│   ├── daily_pipeline.yml           # Cron every 4 hours (ingestion only, no email); workflow_dispatch with since_days + force_email
│   ├── hourly_digest.yml            # Cron every hour — per-user digest fan-out (checks digest_hour in user's timezone)
│   ├── weekly_recommendations.yml   # Cron Sundays 10 AM UTC — LLM-ranked best-of-week + trending podcast discovery email
│   ├── backfill_platform_links.yml  # Manual workflow_dispatch — backfills platform URLs; optional source_id input
│   ├── backfill_published_at.yml    # Manual workflow_dispatch — backfills episode published dates; optional source_id input
│   ├── backfill_insights.yml        # Cron daily 3:30 AM UTC + workflow_dispatch — re-runs one batch of existing insights through the LLM waterfall; optional batch_size input; resumable across runs/days
│   ├── refresh_llm_models.yml       # Cron daily 1:30 AM UTC — retire withdrawn LLM models / add new free ones; workflow_dispatch input dry_run
│   ├── retry_failed_episodes.yml    # Cron 4×/day (3, 9, 15, 21 UTC), offset from daily_pipeline — dedicated recovery pass for episodes that failed ingestion, with a fresh waterfall instance each run; optional limit input
│   └── seed_dictionary.yml          # Manual workflow_dispatch — one-time (idempotent) load of WordNet into dictionary_entries
│
├── .env.example                     # Template — copy to .env and fill values
└── requirements.txt
```

---

## Multi-User Model

```
auth.users  (Supabase Auth)
    │
    ├── user_profiles       display_name, is_admin, digest_enabled, weekly_recommendations_enabled, digest_hour, digest_domains[], digest_frequency, digest_day_of_week, last_visited_at
    │
    └── user_subscriptions  user_id → source_id (many-to-many)
                                │
                            sources (global catalog, admin-managed, is_public=TRUE)
                                │
                            insights (shared table — filtered per-user at query time)
                                │
                                ├── insight_views      view count (deduped per signed-in user; anon views stack)
                                ├── insight_reactions  like/dislike per user (unique per insight+user)
                                ├── insight_bookmarks  saved/starred insights per user (unique per insight+user)
                                └── insight_comments   user comments
                                        │
                                        └── comment_reactions  like/dislike per comment per user

episodes (keyed independently of insights — an episode can exist with zero insight rows)
    │
    └── episode_notes  private, multi-note-per-episode annotations per user (editable, deletable)
```

- **Guests**: see all public insights (unfiltered preview); views are tracked anonymously
- **Signed-in users**: see only insights from their subscribed sources; can like, dislike, comment, and keep private notes on any episode
- **Admins** (`is_admin=TRUE`): full catalog management (add/enable/disable/delete sources); `/admin/users` page for listing users, granting/revoking admin, resetting onboarding, subscribing/unsubscribing any user to/from any podcast, enabling/disabling any user's email digest (`digest_enabled`, daily or weekly per their own frequency setting), subscribing/unsubscribing any user to/from the Weekly Recommendations email (independent of their digest setting), and cascade-deleting a user (`auth.admin.deleteUser` removes `auth.users` and every `ON DELETE CASCADE` row across `user_profiles`, `user_subscriptions`, `insight_bookmarks`, `insight_reactions`, `insight_comments`, `comment_reactions`, `episode_notes` in one call — the safe way to fully remove a user, vs. manually deleting rows from individual tables)
- **RLS**: `user_profiles`, `user_subscriptions`, `sources`, `insight_reactions`, `insight_bookmarks`, `insight_comments`, `comment_reactions`, `episode_notes`, `user_groups`, `user_source_groups` all have row-level security; `insights` and `insight_views` are public-readable; `insight_views` additionally allows authenticated users to delete their own rows (Mark as Unread); migration 016 adds `is_admin_user()` (SECURITY DEFINER) and a `profiles_admin_select_all` policy so admins can read every `user_profiles` row (previously self-only) — required for the Manage Users page and its live Realtime updates; migration 016 also adds `user_profiles` to the `supabase_realtime` publication; `episode_notes` (migration 024) is the only engagement table with an UPDATE policy alongside SELECT/INSERT/DELETE, since notes are edited in place

---

## Digest Fan-Out

The hourly digest job (`hourly_digest.yml`) sends N personalized emails in parallel, one per user whose local hour matches their configured `digest_hour`:

1. Query `user_profiles JOIN auth.users` for all users with `digest_enabled=TRUE`
2. For each user (up to 8 concurrent SMTP workers):
   - Compute the user's **local date** using `datetime.now(ZoneInfo(digest_timezone))` — avoids UTC date mismatch for users in negative-offset timezones late at night
   - Check `local_now.hour == digest_hour`; skip if not their send hour (unless `force=True`)
3. Fetch their `user_subscriptions` → look up insights for those source IDs: daily users get the **user's local date**; weekly users get the **7 complete days before it** (the send day goes into next week's email)
4. Apply per-user domain filter: if `digest_domains` is set, drop insights outside those domains (`NULL` = all domains)
5. Apply frequency filter: users with `digest_frequency = 'weekly'` are skipped unless `local_now.weekday() == digest_day_of_week` (0=Monday…6=Sunday)
6. Send one HTML email per user via Gmail SMTP (daily: full cards; weekly: per insight a title, date, ~220-character summary excerpt and a **Read the full insight** link to `/insight/[id]`, built from `NEXT_APP_URL`) — failures are isolated per-user and logged without blocking other recipients
7. Users with no subscriptions or no matching insights are skipped

---

## Switching Providers

All providers are swapped via `.env` — no code changes needed:

| Setting | Local / Default | Cloud alternative |
|---|---|---|
| `TRANSCRIPTION_PROVIDER` | `local_whisper` | — |
| `LLM_PROVIDER` | `gemini` | `groq`, `mistral`, `cohere`, or `waterfall` (chains all configured providers with admin-editable enabled/order, sticky dead-provider fallback) |
| `STORAGE_PROVIDER` | `sqlite` | `supabase` |
| `EMAIL_PROVIDER` | `console` | `gmail_smtp` |

---

## Environment Variables

### Worker (`.env`)

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | Yes | Google AI Studio key (primary LLM) — powers the 3.5 Flash and 3.5 Flash-Lite waterfall slots |
| `GROQ_API_KEY` | No | Groq key — powers the GPT-OSS 120B, Qwen3.8 27B and GPT-OSS 20B waterfall slots |
| `MISTRAL_API_KEY` | No | Mistral AI key — waterfall slots (`mistral-small-latest`, `ministral-14b-latest`) |
| `COHERE_API_KEY` | No | Cohere key — waterfall slot (`command-a-plus-05-2026`) |
| `CEREBRAS_API_KEY` | No | Cerebras key — LAST-rung waterfall slot (`gpt-oss-120b`; one-time trial credit only, not a free tier) |
| `TOGETHER_API_KEY` | No | Together AI key — only for standalone `LLM_PROVIDER=together`; no longer in the default waterfall (no free tier) |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | No | Cloudflare Workers AI (token needs Workers AI Read + Edit; both required) — 2 waterfall slots sharing 10,000 free Neurons/day. Keep the account on the Workers **Free** plan: Paid bills usage above the allocation |
| `OPENROUTER_API_KEY` | No | OpenRouter key — 3 free-tier model waterfall slots (free-model cap is ~50 req/day, pooled across all `:free` models) |
| `GEMINI_MODEL`, `GEMINI_MODEL_LITE`, `GROQ_MODEL`, `GROQ_MODEL_QWEN`, `GROQ_MODEL_SMALL`, `MISTRAL_MODEL`, `MISTRAL_MODEL_2`, `COHERE_MODEL`, `CLOUDFLARE_MODEL`, `CLOUDFLARE_MODEL_2` | No | Optional model-id overrides for the waterfall slots (defaults verified 2026-10-16) — swap a retired model without a code change |
| `SUPABASE_DB_URL` | Cloud mode | Transaction Pooler URL (`aws-0-*.pooler.supabase.com:6543`) — **not** the direct IPv6 URL |
| `GMAIL_SENDER` | Email digest | Gmail address used as sender |
| `GMAIL_APP_PASSWORD` | Email digest | Gmail App Password (not your account password) |
| `STORAGE_PROVIDER` | No | `sqlite` (default) or `supabase` |
| `EMAIL_PROVIDER` | No | `console` (default) or `gmail_smtp` |
| `WHISPER_MODEL` | No | `tiny` / `base` / `small` (default: `base`) |

### Dashboard (`dashboard/.env.local`)

> **Supabase is required in all environments** — auth and engagement features (views, likes, comments) always use Supabase directly. Point your local `.env.local` at the same Supabase project you use in production.

| Variable | Required | Description |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes | Supabase anon key (public, safe to expose) |
| `SUPABASE_URL` | Yes | Same as above (server-side client) |
| `SUPABASE_SERVICE_KEY` | Yes | Supabase service role key (bypasses RLS) |
| `GMAIL_SENDER` | On-demand digest | Gmail address — used by `/api/digest/send` |
| `GMAIL_APP_PASSWORD` | On-demand digest | Gmail App Password — used by `/api/digest/send` |
| `GH_TOKEN` | Phase 2 episode processing | GitHub PAT with `workflow` scope — used by `/api/digest/process` to trigger `workflow_dispatch` |
| `GH_OWNER` | No | GitHub repo owner (default: `vtghub`) |
| `GH_REPO` | No | GitHub repo name (default: `PodcastsSummarizer`) |
| `GEMINI_API_KEY` | Ask AI | Google AI Studio key — primary LLM for `/api/ask` (3.5 Flash #1, 3.5 Flash-Lite #8) |
| `GROQ_API_KEY` | Ask AI | Groq key — fallbacks #2, #3 and #9 (GPT-OSS 120B, Qwen3.8 27B, GPT-OSS 20B) |
| `MISTRAL_API_KEY` | Ask AI | Mistral AI key — fallbacks #6 and #7 (mistral-small-latest, ministral-14b-latest) |
| `COHERE_API_KEY` | Ask AI | Cohere key — fallback #5 (Command A+) |
| `CEREBRAS_API_KEY` | Ask AI | Cerebras key — fallback #14, last (GPT-OSS 120B, trial credit) |
| `OPENROUTER_API_KEY` | Ask AI | OpenRouter key — fallbacks #11-13 (3 free-tier model slots) |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Ask AI | Cloudflare Workers AI — fallbacks #4 (GPT-OSS 120B) and #10 (GLM 4.7 Flash); both variables required |

### GitHub Actions Secrets

| Secret | Description |
|---|---|
| `SUPABASE_DB_URL` | Transaction Pooler connection string |
| `GEMINI_API_KEY` | Gemini API key |
| `GROQ_API_KEY` | Groq API key (GPT-OSS 120B/20B + Qwen3.8 waterfall slots) |
| `MISTRAL_API_KEY` | Mistral API key (waterfall slot, optional) |
| `COHERE_API_KEY` | Cohere API key (waterfall slot, optional) |
| `CEREBRAS_API_KEY` | Cerebras API key (last-rung trial-credit slot, optional) |
| `TOGETHER_API_KEY` | Together AI API key (standalone use only — not in the default waterfall) |
| `OPENROUTER_API_KEY` | OpenRouter API key (3 free-tier waterfall slots, optional) |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Workers AI token and account id (2 waterfall slots, optional; both required) |
| `GMAIL_SENDER` | Gmail sender address |
| `GMAIL_APP_PASSWORD` | Gmail App Password |
| `NEXT_APP_URL` | Vercel deployment URL — used to call `/api/revalidate` after pipeline runs and to build the insight links in weekly digests |
| `REVALIDATE_SECRET` | Shared secret for cache revalidation endpoint (must also be set in Vercel env vars) |

---

## Quick Start

```bash
# 1. Install Python dependencies
pip install -r requirements.txt

# 2. Configure worker
cp .env.example .env
# Edit .env — minimum: GEMINI_API_KEY

# 3. Run the pipeline locally (prints digest to console)
python -m worker.jobs.pipeline

# 4. Start the dashboard
cd dashboard
cp .env.local.example .env.local   # add Supabase keys
npm install
npm run dev      # http://localhost:3000
```

---

## Dashboard Features

| Feature | Details |
|---|---|
| **Daily Insights** | Summaries, key points, quotes, and action items per episode; each card shows the episode's original release date (fetched from RSS `published_at`); instant loading skeleton while data fetches |
| **Personalized view** | Signed-in users see only insights from their subscribed podcasts |
| **Domain Tabs** | Filter by domain (Technology & AI, Business & Startups, etc.); auto-resets to first available tab on date change; **mobile**: single horizontally-scrollable chip row (no wrapping, swipe to reveal all domains); **desktop**: wraps naturally across multiple rows |
| **Calendar Date Picker** | Month calendar replaces the date dropdown — available dates marked with an accent dot, selected date shown as filled circle, today highlighted with an outline ring; all available dates prefetched for instant navigation; **mobile**: compact centred floating card (`min(320px, 100vw-32px)`), dimmed backdrop closes on tap, × button, 36px cells — no longer occupies full screen; **desktop**: right-aligned popover |
| **Read Aloud** | Per-card TTS via Web Speech API; global toggle in navbar |
| **Themes** | 5 built-in themes: **Parchment** (warm light), **Midnight** (deep blue slate), **Aurora** (ocean depths), **Cosmos** (violet nebula), **Forest** (deep emerald); compact swatch-grid picker (~196 px) — header shows "THEME / &lt;name&gt;" with the name updating live on hover; five 3-stripe colour chips (bg · mid · accent) in a single row; active chip glows in its accent colour |
| **Personal Groups** | Signed-in users create their own groups, rename or recolour built-in ones and move podcasts between them; only they see the changes. Used on My Podcasts and the Dashboard — emails, search, exports, analytics and Profile digest choices still use the default names. Needs migration 026 |
| **My Podcasts** | Catalog visible to all visitors (public read-only); subscribe/unsubscribe requires sign-in; grouped by domain tabs (same canonical order as the Dashboard — Technology & AI, Business & Startups, etc., including Gaming and Weather); signed-in users get an **All / Subscribed** switch; cards show a domain-tinted initials tile and a Subscribe / Subscribed button; **catalog-wide search box filters podcasts across all domains at once** (replaces the domain tabs with grouped, matched results while a query is active); domain strip is a horizontally-scrollable single row on mobile (swipe to reveal all domains); subscribed cards show an accent-coloured border + soft ring shadow, unsubscribed cards are borderless; admin controls for catalog management (add, delete, enable/disable, reclassify domain); admins change a podcast's default group for everyone from a tag icon on the card — the card moves immediately unless the admin has a personal group set for it, and **reverts with a toast notification on API failure**; "Add Podcast" dialog has its own iTunes-powered search-as-you-type dropdown for finding a feed to add |
| **Search** | Full-text search across all insight summaries, key points, quotes, and action items; triggered via Search button in the navbar or `Cmd/Ctrl+K`; opens a fixed overlay with a debounced input (300ms), domain-colour-badged results, episode title and date, and click-to-navigate deep links that land on the exact insight card; **filter bar** below the input: domain chips (abbreviated labels, accent-coloured when active, toggle off on second click) + `from` / `to` date pickers; Clear button appears when any filter is active; all filters reset on overlay close; re-search fires on any filter change |
| **Onboarding Wizard** | New signed-in users are automatically redirected to `/onboarding` where they pick interest domains (Technology & AI, Business, etc.), browse catalog podcasts and iTunes suggestions for those domains, and subscribe before reaching the dashboard; `WelcomeOnboarding` card shown as fallback if user reaches dashboard with 0 subscriptions |
| **Profile** | Compact display-name card, then Email Digest beside Weekly Recommendations and Episode Digest (single column on mobile); on/off switches in the card headers; sticky save bar that shows unsaved changes (Save is disabled when nothing changed); **Daily / Weekly frequency toggle** (Weekly mode reveals a Mon–Sun day-of-week picker), digest hour, **per-domain email filter** — horizontally-scrollable chip row (mobile + desktop) with a visible themed scrollbar plus a wheel handler that converts vertical mouse-wheel scroll into horizontal (desktop mice have no native way to scroll a horizontal-only row); solid orange **"All" chip** with ✓ when all domains included, color-coded domain chips when active, strikethrough + gray when excluded; "N of M included" counter top-right; **send-now and Preview buttons in both email cards** — Email Digest (follows the frequency, domains and timezone shown on the form, saved or not: daily = latest day with insights, weekly = previous 7 days as excerpts with links) and Weekly Recommendations (the roundup email, ranked live); Preview opens the email in a new tab; Episode Digest picker |
| **Realtime Dashboard** | `DomainInsightView` subscribes to Supabase Realtime `postgres_changes` INSERT on `insights`; when a new insight lands for the currently viewed date, the page auto-refreshes via `router.refresh()` — new cards appear without a manual reload |
| **Episode Digest** | Pick a subscribed podcast (searchable combobox — type to filter the subscribed list; panel is portal'd to `document.body` and positioned in viewport coordinates so it isn't clipped by the card's `overflow-hidden`) + episode → instant email (✓) or fire-and-forget async processing (○, triggers GitHub Actions); clicking "Process & Send Digest" on an unprocessed episode queues the pipeline **and automatically sends the digest email when processing completes** — no second click needed; button shows "Processing — will send when ready…" during the wait; queued episodes show ⏳ in the dropdown; queued state persisted in localStorage (20-min TTL); when pipeline completes the ⏳ flips to ✓ live via Supabase Realtime (no page refresh); if pipeline fails, the `episode_queue` table receives a `failed` status row — Realtime pushes it to the browser instantly, resetting the episode to ○ with an error message (no polling) |
| **Engagement** | Per-card: view count (auto-tracked, deduped per signed-in user), **Mark as Unread** (`EyeOff` icon — appears when a card is already read; deletes the caller's `insight_views` row so the view count decrements (cards show at full brightness whether or not they have been read); rolls back on error), like/dislike with optimistic UI and toggle-off, **copy-to-clipboard** button (writes both `text/html` and `text/plain` via `ClipboardItem` — pasting into Notion/Docs/email produces rich formatting with headings, bullets, and blockquotes; pasting into plain text gives clean ASCII; falls back to `writeText` on older browsers; icon swaps to ✓ for 2 s on success), share dropdown (Twitter/X, LinkedIn, Facebook, WhatsApp, Reddit, Telegram, Gmail, Copy link — share URL is a deep link encoding date + domain tab + card anchor so recipients land directly on the shared insight), collapsible comments panel with per-comment like/dislike and delete-own-comment; reactions and comments require sign-in; views tracked for all visitors |
| **Dictionary Lookup** | Double-click any word in a card's summary, key points, quotes, or action items for an instant definition popover — works everywhere, no mode needed. A `BookOpen` toggle button on each card additionally makes every word individually clickable (dotted-underline) for discoverability. Backed by `dictionary_entries` (seeded from the Princeton WordNet database, ~130k entries — `worker/jobs/seed_dictionary.py`) via `GET /api/dictionary?word=`, a direct retrieval lookup with no LLM call; results are cached client-side across all cards for the session. Available to guests too — no sign-in required. |
| **Platform Links** | Each insight card shows a "Listen on" icon row — Spotify (green), Apple Podcasts (purple), YouTube (red), Website — linked to the correct platform; URLs auto-discovered by the pipeline: Apple via iTunes Search API (public, no key), Spotify + YouTube via Podcast 2.0 namespace tags in the RSS feed, Website from RSS `<channel><link>`; no API key required; when a new podcast is added to the catalog, a fire-and-forget `workflow_dispatch` to `backfill_platform_links.yml` runs automatically so icons appear without manual backfill |
| **Export** | Signed-in users click "↓ Export ▾" next to the date navigator to open a dropdown with three formats (ordered PDF, Excel, Word) — **PDF** (real binary PDF generated client-side via jsPDF — no new tab, no print dialog; insights grouped by domain with colored badges, white cards, blockquote-style quotes, section headers, page numbers, and automatic page-break logic), **Excel** (`.xlsx` workbook generated server-side via SheetJS — named sheet, preset column widths, columns: Date, Domain, Source, Episode, Summary, Key Points, Key Quotes, Action Items, Tags), **Word** (rich `.docx` Open XML generated server-side via the `docx` npm package — colored domain badge shading, bold section labels, bullet key points, italic block-quoted key quotes with colored left border, action item arrows, hashtag tags; compatible with Word 2007+); all server formats served by `GET /api/insights/export?format=excel|word&date=YYYY-MM-DD` (auth required); dropdown is left-aligned and compact for mobile |
| **Bookmarks** | Signed-in users can bookmark any insight with the ☆/★ button on the engagement bar (amber when saved); toggle-style — click once to save, click again to remove; optimistic UI with server reconciliation; saved insights appear on `/saved` page sorted by bookmark date; **Saved** link in the navbar (signed-in users only) |
| **Episode Notes** | Signed-in users can keep multiple private notes per episode via the teal StickyNote toggle on the engagement bar, opening a lazily-loaded panel (`NotesPanel`). Fully auto-save, no Save button: typing in "Add a note" creates a new note ~600ms after the user stops typing; editing an existing note (`NoteRow`) autosaves the same way with a small Saving…/Saved indicator; delete uses a confirm-then-delete inline control, same pattern as Comments. Keyed on `episode_id` (not `insight_id` like other engagement tables), so notes work even for episodes with no insight row yet. `/notes` page (mirrors `/saved`) lists every episode with notes, grouped and collapsible, most-recently-active first; **My Notes** link in the navbar "More" dropdown (signed-in users only) |
| **Analytics** | `/analytics` page (signed-in only) — four KPI cards (total insights, views, subscribed sources, days with insights); SVG bar chart of insights per day (last 30 days); domain breakdown with proportional horizontal bars; top-10 most-viewed insights ranked list with deep links back to the insight card |
| **Ask AI (Q&A)** | Signed-in users can ask any question in plain language on the `/ask` page. Retrieval first checks whether the question names a specific subscribed podcast (e.g. "latest episode from Signals & Threads") and fetches that source's own recent insights directly — since Postgres FTS only searches insight content and never matches a bare podcast name; falls back to FTS over subscribed episode insights, then to most-recent-across-subscriptions if both come up empty. Builds a context block (entries marked newest-first per podcast) and calls an LLM to answer with inline citations (e.g. [1], [2]); each citation card links directly to the exact insight on the dashboard. **14-slot free-tier waterfall** — Gemini 3.5 Flash → Groq GPT-OSS 120B → Groq Qwen3.8 27B → Cloudflare GPT-OSS 120B → Cohere Command A+ → Mistral Small → Mistral Ministral 14B → Gemini 3.5 Flash-Lite → Groq GPT-OSS 20B → Cloudflare GLM 4.7 Flash → 3 OpenRouter free slots (Poolside Laguna S 2.1, NVIDIA Nemotron 3 Super, OpenRouter Free Router) → Cerebras (trial credit, last); providers are tried in order and skipped on 429/quota without surfacing errors to the user; enabled/order is admin-editable on `/admin/llm-providers` (falls back to this default order if unconfigured). **Suggested questions** on the empty-chat state are personalized from the user's actual subscriptions and last-7-days insights (`GET /api/ask/suggestions` — podcast names + domains templated into questions, no LLM call; falls back to a generic static list with no subscriptions/recent insights). **"Ask About an Episode" mode** (toggle at the top of `/ask`) answers free-form questions about one specific episode using its saved transcript directly (`POST /api/ask/episode`, same `ask_ai`-scope waterfall) — works even when insight extraction hasn't run or failed for that episode, since it only needs a transcript, not a generated insight; reachable via the mode toggle's own podcast→episode picker (any subscribed episode with a saved transcript, "✓"/"○" processed indicator), a "Ask AI about this episode" button on the Episode Digest picker (Profile page), or a Sparkles icon in every Insight Card's engagement bar — both deep-link to `/ask?episode=<id>`. "Ask" link in desktop navbar; **Ask** tab in mobile bottom bar. |
| **LLM Providers (admin)** | Admin-only `/admin/llm-providers` page — three independently toggle/reorder-able, collapsible sections, each editing its own `llm_provider_config` scope: **Pipeline Extraction** (worker's insight-extraction waterfall) and **Ask AI** / **Recommendations** (the dashboard's own `lib/llm-waterfall.ts`, since both scopes call the exact same `runWaterfall()` function) — all three share the identical 14-slot set: Gemini 3.5 Flash/Flash-Lite, Groq GPT-OSS 120B/20B + Qwen3.8 27B, Cloudflare GPT-OSS 120B + GLM 4.7 Flash, Cohere Command A+, Mistral Small + Ministral 14B, 3 OpenRouter free slots, Cerebras (trial credit, last). The pipeline picks up changes on its next run; Ask AI/Recommendations pick them up on the next question/refresh. Each row shows whether its API key is detected in the current environment. **Test providers** button: sends one tiny request to every slot in parallel (`probeLadder()` in `lib/llm-waterfall.ts`, which shares `buildLadder()` with the real waterfall so the test can't drift from the real calls) and shows a per-row status chip — Working (with latency) / Rate-limited / Empty reply / Failing / Timed out / No key here, with the error in the tooltip — plus a summary line like `9 of 11 responding · 2 rate-limited`. This surfaces retired free models, which otherwise fail silently inside the waterfall and just get skipped. It tests the dashboard's own keys, so pipeline rows confirm the *model* is alive but the worker uses its own GitHub Actions secrets; each click spends ~1 free request per slot (OpenRouter's ~50/day cap is pooled across its slots). |
| **About Page** | Public `/about` page — no auth required; gradient hero glow, 12 feature cards in a 2-column grid (1-column mobile) with Lucide icons colored via the domain-color palette (cycled per card), a "Powered by Free AI Models" section listing every model in each of the three waterfalls (Insight Extraction, Recommendations, Ask AI) as chip tags — plus a note that Dictionary Lookup is pure retrieval and uses no AI model — and Get Started / Sign in CTA; "About" link visible in the navbar for all visitors |
| **Auth** | Supabase email + password; SSR JWT cookies; RLS enforced at DB level; "Forgot password?" on `/login` → `/forgot-password` (email entry, `resetPasswordForEmail()`) → emailed link → `/reset-password` (detects the recovery session from the URL, sets a new password via `updateUser()`) — all client-side against Supabase Auth, no new API routes |
| **New Insights Indicator** | When new episodes have been processed since the user's last visit, a **"N new"** orange pill appears inline next to the Dashboard link on desktop (with a tooltip); on mobile, the Dashboard bottom-tab icon shows a count badge and a **"new"** sublabel beneath the tab text. Count is derived from `last_visited_at` on `user_profiles` vs. `insights.created_at` for the user's subscribed sources. |
| **Mobile** | Responsive layout — single-column cards, compact NavBar (My Podcasts hidden — accessible via bottom tab bar), fixed 5-tab bottom bar (Dashboard · Podcasts · **Ask** · **For You** · Profile); domain filter strips are horizontally scrollable on mobile across Dashboard and Podcast Catalog. Desktop's "More" dropdown (Analytics/Saved/About) is hidden below `sm`, since there's no bottom-tab room for 3 more entries — those links live in the Account menu dropdown instead on mobile (same avatar button, `sm:hidden` items), so nothing is unreachable. |
| **Recommendations ("For You")** | Signed-in users can view/refresh their best-of-week insight picks and trending-podcast suggestions on demand at `/recommendations`, in addition to the Sunday email — same LLM ranking (`scope='recommendations'`), computed fresh on request via the same 14-slot `runWaterfall()` used by Ask AI (see the Ask AI row for the ladder). "For You" link in desktop navbar; **For You** tab in mobile bottom bar. |
| **Task Status (admin)** | Admin-only `/admin/task-status` page with three sections: **GitHub Actions Runners** — every workflow in the repo with its most recent run status, a "Run now" button (workflow_dispatch), and a "Cancel" button when a run is queued/in progress, polled every 20s; **Failed Episodes** — episodes stuck in `episode_queue` with `status='failed'` (title, source, retry count, last error, last updated), with a "Retry now" button that dispatches `retry_failed_episodes.yml` immediately instead of waiting for its next scheduled run; and **Episode Transcription Detail** — the 15 most recently chunked episodes, expandable to show every chunk's LLM model, status, timestamp, and error message, with three outcome states per episode (not just success/fail): a clean green check for succeeded-first-try, an amber "Recovered after retry" badge for episodes where a chunk failed but a later retry got it through (`episodes.status='done'` despite `extraction_chunk_log` showing a failure somewhere in its history), and a red X only for episodes still genuinely stuck. |

---

## CI/CD & Deployment

- **Pipeline** (`daily_pipeline.yml`): runs **every 4 hours** (0:00, 4:00, 8:00, 12:00, 16:00, 20:00 UTC) — ingestion only (`send_email=False`); uses the full LLM waterfall (`LLM_PROVIDER=waterfall`), not a single provider, so a chunk failure falls through to the next of 8+ configured providers instead of failing the whole episode. The run is marked **failed only on systemic breakage** (every feed failing, every LLM provider exhausted with nothing produced, or 3+ episode failures with nothing produced); a missing or unreadable RSS feed (HTTP 4xx/5xx, unknown host, not a feed) counts as a feed error and raises a warning annotation; isolated episode errors become warning annotations and stay queued for retry. Both ingestion workflows run `apt-get update` before installing ffmpeg — without it a stale runner package index took ingestion down for a week in Nov 2026.
  - `since_days` input: look-back window (default: 1)
  - `force_email` input: send digest from existing DB insights even if no new episodes (for testing)
  - `episode_audio_url` + `source_id` + `target_email` inputs: single-episode on-demand mode (triggered by `/api/digest/process`)
- **Hourly Digest** (`hourly_digest.yml`): runs every hour — checks each user's `digest_hour` in their `digest_timezone` and sends digest email to users whose local hour matches. Weekly-frequency users get a summary of the previous 7 days with links to each full insight (`NEXT_APP_URL`).
  - `date` input: override date (YYYY-MM-DD); defaults to today (UTC).
  - `force` input: skip the hour check and send to all eligible users immediately (`true`/`false`; default: `false`).
  - `target_email` input: restrict send to a single email address (leave blank for all users; useful for testing).
- **Weekly Recommendations** (`weekly_recommendations.yml`): runs **Sundays at 10 AM UTC (~6 AM EST)** — sends every user with `weekly_recommendations_enabled=TRUE` (independent of their daily/hourly `digest_enabled` setting; self-service toggle on `/profile`, also admin-togglable per user on `/admin/users`) a two-section email: LLM-ranked best insights from their subscriptions + trending podcasts they aren't subscribed to in their domains.
  - `date` input: override date (YYYY-MM-DD); defaults to today.
- **Backfill platform links**: `backfill_platform_links.yml` — manual `workflow_dispatch`; optional `source_id` input to run for a single source (leave blank to backfill all).
- **Backfill published dates**: `backfill_published_at.yml` — manual `workflow_dispatch`; optional `source_id` input to run per-source and stay within the 30-minute job timeout (leave blank to process all sources).
- **Backfill insights**: `backfill_insights.yml` — cron **daily at 3:30 AM UTC** + manual `workflow_dispatch`; `batch_size` input (default 30) controls how many insights are re-extracted per run. Resumable via a `(created_at, id)` cursor stored on the job row (`backfill_jobs`) — a full backfill is expected to span many runs/days.
- **Retry failed episodes**: `retry_failed_episodes.yml` — cron **4×/day (3, 9, 15, 21 UTC)**, fully offset from `daily_pipeline.yml`'s `0,4,8,12,16,20` cadence (no shared hours — an earlier `2,8,14,20` schedule looked offset but actually collided at 8:00/20:00, letting both workflows run concurrently and each save a duplicate insight for the same episode before `get_episodes_for_retry()`'s atomic claim was added), + manual `workflow_dispatch`; `limit` input (default 20) bounds how many failed episodes it attempts per run. Builds a fresh waterfall instance each run (fresh per-provider quota state) so episodes that failed when every provider was exhausted get a real second chance once quota's likely recovered, rather than waiting on the next ingestion run's luck. Stops early if every provider is exhausted again this run too. Progress visible on `/admin/task-status`'s **Failed Episodes** section; a "Retry now" button there triggers an extra run outside the schedule.
- **Refresh LLM models**: `refresh_llm_models.yml` — daily **1:30 AM UTC** + `workflow_dispatch` (`dry_run`). Lists each provider's catalog and sends a real extraction-style request: a model gone on 2 consecutive checks is retired (3 for unusable replies), retired ones are rechecked weekly, and new free models that answer correctly are added (max 3 per provider, 7B+, under 30s). 429/5xx/timeouts and 401/403 never retire anything; an unlistable provider is left untouched; OpenRouter candidates must be $0 and `:free`; Cloudflare models are health-checked only, never auto-added. Requires migration 025 — without it the job only warns and the built-in ladder is used. Providers other than OpenRouter expose no price, so keep those keys on free tiers (no billing).
- **Dashboard**: Vercel auto-deploys on every push to `main`.
- **Branching**: `main` ← `develop` ← `feature/*`. PRs merged via GitHub; develop promoted to main after each feature.

---

## Running Tests

### Dashboard (TypeScript — Vitest + React Testing Library)

```bash
cd dashboard
npm test            # single run (CI)
npm run test:watch  # watch mode (development)
```

83 tests across 12 files covering all layers:

| Layer | Files | What's tested |
|---|---|---|
| **lib** | `groups`, `domain-colour-classes`, `domain-colors`, `llm-model-catalog`, `llm-waterfall-probe`, `profile-email` | DOMAINS order and colour mapping, model catalog merge, provider probing, Profile send/preview content |
| **API routes** | `engagement`, `react`, `comments` | Auth gating, count tallying, reaction toggle, dedup guard, validation, CRUD |
| **Components** | `DomainInsightView`, `InsightCard` | Domain tab default, `?domain=` deep-link, tab switching, rendering, copy button, engagement state |
| **Contexts** | `ThemeContext`, `TTSContext` | CSS variable application, localStorage persist/restore, toggle behaviour |

Test infrastructure: `dashboard/vitest.config.ts` (Vitest 2, happy-dom, `@/` alias), `dashboard/vitest.setup.ts` (global mocks for `next/headers`, `next/navigation`, Clipboard API, `speechSynthesis`), and shared helpers in `dashboard/__tests__/helpers/`.

### Worker (Python — pytest)

```bash
pytest worker/tests/ -v
```
