# Request Workflow Diagrams

## 1. Pipeline — GitHub Actions → Supabase → Gmail

```mermaid
sequenceDiagram
    participant GH as GitHub Actions
    participant PY as Python Pipeline
    participant RSS as RSS/YouTube
    participant W as Whisper STT
    participant LLM as LLM Waterfall
    participant DB as Supabase DB
    participant NEXT as Next.js /api/revalidate
    participant MAIL as Gmail SMTP

    GH->>PY: trigger (cron or workflow_dispatch)
    Note over PY,DB: LLM_PROVIDER=waterfall — resolve once at run start
    PY->>DB: get_llm_provider_config() WHERE scope='pipeline'
    DB-->>PY: enabled/priority overrides (or empty — code defaults from PROVIDER_SLOTS)
    PY->>DB: get_llm_model_catalog() — None if migration 025 not applied
    PY->>PY: build_enabled_slots(config, catalog) — drop retired / append discovered models,<br/>filter to slots with env var present + enabled, sorted by priority; WaterfallLLM tracks per-provider "sticky dead" state for this run
    PY->>DB: get_sources(enabled=True, backoff_until<=NOW)
    DB-->>PY: sources (429/503-backoffed sources excluded)
    PY->>DB: get_episodes_for_retry(max_retries=3)
    Note over PY,DB: Atomic claim, not a plain read — UPDATE episode_queue<br/>SET retry_after=NOW()+60min ... RETURNING, in one statement.<br/>A concurrent caller (e.g. retry_failed_episodes.yml, if its<br/>schedule ever overlaps this one again) can't match the same<br/>rows once this transaction commits — prevents the duplicate-<br/>insight bug this was written to fix. Claim auto-expires after<br/>60min if this run crashes/times out mid-batch.
    DB-->>PY: failed episodes due for retry (now claimed)

    loop parallel (8 workers)
        PY->>RSS: fetch_latest_episodes(since)
        alt 429 or 503 response
            PY->>DB: update_source_backoff(source_id, backoff_until, error_count)
        else feed missing or unreadable
            PY->>PY: record feed error + ::warning:: annotation, skip source
        else success
            PY->>DB: reset_source_backoff(source_id)
            RSS-->>PY: new episodes
        end
        alt platform_links empty or last attempt over 7 days ago
            PY->>RSS: parse feed for website + Podcast 2.0 namespace (Spotify, YouTube)
            PY->>RSS: iTunes Search API → Apple Podcasts URL
            PY->>DB: update_source_platform_links(source_id, merged_links)
            PY->>DB: mark_platform_links_attempted(source_id)
        end
    end

    loop per episode (4 workers) — new + retry queue
        alt title matches "HIGHLIGHTS:"/"Recap:"/etc. (is_recap_or_highlight_title)
            PY->>PY: return "skipped" — short-form re-clip of an episode already covered
        else title is majority non-Latin script (is_likely_non_english_title)
            PY->>DB: get_recent_episode_titles(source_id, published_at, window_days=14)
            alt an English-titled sibling exists in that window
                PY->>PY: return "skipped" — foreign-language dub of an already-processed episode
            end
        end
        alt every provider already dead this run (all_providers_dead)
            PY->>PY: return "deferred" immediately — no transcript fetch,<br/>no audio download, no LLM call, no retry-count penalty
        else at least one provider still alive
            PY->>DB: get_transcript(episode_id) — already saved from a prior attempt?
            alt cached transcript found
                DB-->>PY: reuse as-is — skip captions fetch and Whisper entirely
            else no cached transcript
                PY->>RSS: fetch_transcript_text()
                alt captions available
                    RSS-->>PY: text transcript
                else no captions
                    PY->>RSS: download_audio()
                    PY->>W: transcribe(audio, domain=source.domain)
                    Note right of W: domain-aware initial_prompt (10 domains)<br/>+ post-processing corrections for known mishearings
                    W-->>PY: corrected transcript text
                end
            end
            alt transcript exceeds chunk threshold
                PY->>PY: chunking.py — split into chunks, summarize each,<br/>synthesize one structured insight from chunk summaries
            end
            Note over PY,LLM: _LLM_LOCK held for the whole call — only one episode's<br/>chunk map-reduce runs at a time, so a burst across episodes<br/>can't trip a shared provider's per-minute rate limit
            PY->>LLM: extract_insights(episode, transcript)
            alt current provider quota exceeded or fails
                PY->>PY: mark provider "sticky dead" for this run
                PY->>LLM: retry with next enabled provider in priority order<br/>(Gemini 3.5 Flash → Groq GPT-OSS 120B → Groq Qwen3.8 → Cloudflare GPT-OSS → Cohere A+ → Mistral → Ministral → Gemini Flash-Lite → Groq GPT-OSS 20B → Cloudflare GLM → OpenRouter ×3 → Cerebras last)
            end
            alt success
                LLM-->>PY: Insight (summary, key_points, quotes, actions, tags)
                Note over PY: insight.date = episode.published_at (UTC)<br/>falls back to pipeline run date if missing/pre-2020
                PY->>DB: save_insight(insight, date=episode.published_at)
                PY->>DB: mark_episode_done(episode_id)
                PY->>DB: mark_episode_queue_resolved(episode_id) — flips a stale 'failed' row to 'done'
            else failure
                PY->>DB: increment_episode_retry(episode_id, retry_after=exponential)
            end
        end
    end

    Note over PY,MAIL: Cache revalidation (before email fan-out)
    PY->>PY: _revalidate_dashboard_cache(date)
    PY->>NEXT: POST /api/revalidate (x-revalidate-secret header)
    NEXT-->>PY: 200 revalidated=true (guests see fresh insights immediately)

    Note over PY,MAIL: Async email fan-out (send_email=True, up to 8 parallel SMTP sends)
    PY->>DB: get_users_with_digest_enabled()
    DB-->>PY: [user1{digest_domains=[...]}, user2{digest_domains=null}, ...]
    loop parallel (8 workers) per user
        alt digest_frequency == 'weekly' and today != digest_day_of_week
            PY->>PY: skip — not their send day
        else daily or weekly on correct day
            PY->>DB: get_user_subscribed_source_ids(user_id)
            PY->>DB: get_insights_by_date_and_sources(date, source_ids) — weekly: previous 7 days
            PY->>PY: filter by user.digest_domains (null = all domains)
            alt has insights after domain filter
                PY->>MAIL: send_digest(...) or, for weekly users, send_weekly_digest(...)
            end
        end
    end
```

---

## 2. Public Dashboard Request (guest)

```mermaid
sequenceDiagram
    participant B as Browser
    participant MW as middleware.ts
    participant PAGE as dashboard/page.tsx
    participant CACHE as unstable_cache (1h TTL)
    participant DB as Supabase

    B->>MW: GET /dashboard?date=2026-07-05
    MW->>MW: refresh Supabase session (no-op for guest)
    MW-->>PAGE: pass through
    PAGE->>PAGE: getUser() → null (guest)
    PAGE->>CACHE: _cachedGetInsightsByDate("2026-07-05")
    alt cache miss
        CACHE->>DB: SELECT * FROM insights WHERE date=?
        DB-->>CACHE: 18 insights
        CACHE-->>PAGE: 18 insights (cached 1h)
    else cache hit
        CACHE-->>PAGE: 18 insights
    end
    PAGE->>CACHE: _cachedGetAvailableDates()
    CACHE-->>PAGE: ["2026-07-05", ...]
    PAGE-->>B: HTML — all public insights + guest banner
```

---

## 3. Authenticated Dashboard Request (personalized)

```mermaid
sequenceDiagram
    participant B as Browser
    participant MW as middleware.ts
    participant PAGE as dashboard/page.tsx
    participant DB as Supabase

    B->>MW: GET /dashboard (with JWT cookie)
    MW->>DB: verify + refresh JWT session
    MW-->>PAGE: pass through
    PAGE->>DB: getUser() [React cache — 1 req/render]
    DB-->>PAGE: user {id, email}
    PAGE->>DB: sbGetInsightsByDateForUser(date, userId)
    Note right of DB: JOIN user_subscriptions ON source_id WHERE user_id = userId
    DB-->>PAGE: insights for subscribed sources only
    PAGE->>DB: sbGetAvailableDatesForUser(userId)
    DB-->>PAGE: dates with insights for user's sources
    PAGE-->>B: HTML — personalized insights (no cache)
```

---

## 4. Register

```mermaid
sequenceDiagram
    participant B as Browser
    participant PAGE as register/page.tsx
    participant API as /api/auth/register
    participant SB as Supabase Auth
    participant DB as Supabase DB

    B->>PAGE: fill display_name, email, password
    B->>API: POST {displayName, email, password}
    API->>SB: supabase.auth.signUp({email, password})
    SB-->>API: {user, session}
    API->>DB: INSERT user_profiles (user_id, display_name, is_admin=false)
    API-->>B: 200 OK (Supabase sets SSR cookies)
    B->>B: redirect to /dashboard
```

---

## 5. Login / Logout

```mermaid
sequenceDiagram
    participant B as Browser
    participant API as /api/auth/login
    participant SB as Supabase Auth

    B->>API: POST {email, password}
    API->>SB: supabase.auth.signInWithPassword()
    SB-->>API: JWT session
    API-->>B: 200 OK (Supabase sets http-only SSR cookies)
    B->>B: redirect to /dashboard

    Note over B,SB: Logout
    B->>API: POST /api/auth/logout
    API->>SB: supabase.auth.signOut()
    SB-->>API: cleared
    API-->>B: 200 OK (cookies cleared)
    B->>B: redirect to /
```

---

## 5b. Forgot / Reset Password

```mermaid
sequenceDiagram
    participant B as Browser
    participant SB as Supabase Auth

    Note over B: /forgot-password
    B->>SB: supabase.auth.resetPasswordForEmail(email, { redirectTo: /reset-password })
    SB-->>B: 200 OK (same response whether or not the email is registered)
    SB->>B: (async) recovery email sent, if account exists

    Note over B: user clicks the emailed link → lands on /reset-password#access_token=...&type=recovery
    B->>B: Supabase client auto-detects tokens in URL hash (detectSessionInUrl)
    B->>B: onAuthStateChange fires PASSWORD_RECOVERY → transient client session established
    alt no valid recovery token
        B->>B: show "link invalid or expired" + link back to /forgot-password
    else valid
        B->>SB: supabase.auth.updateUser({ password })
        SB-->>B: 200 OK
        B->>SB: supabase.auth.signOut() (clears the transient client-only session)
        B->>B: redirect to /login?reset=success
    end
```

Entirely client-side against Supabase Auth — no new API routes. The transient recovery session lives only in the browser client's local storage and is distinct from the app's real session, which is the HttpOnly SSR cookie set by `/api/auth/login` (Login / Logout, above).

---

## 6. Subscribe / Unsubscribe (optimistic)

```mermaid
sequenceDiagram
    participant B as Browser
    participant PM as PodcastManager.tsx
    participant API as /api/subscriptions

    B->>PM: click Subscribe on source card
    PM->>PM: optimistic update (localSubs.add(source_id))
    PM->>API: POST {sourceId}
    alt success
        API-->>PM: 200 OK
    else error
        API-->>PM: 4xx/5xx
        PM->>PM: revert optimistic update
    end

    B->>PM: click Subscribed (toggle off)
    PM->>PM: optimistic update (localSubs.delete(source_id))
    PM->>API: DELETE /api/subscriptions/{sourceId}
```

---

## 7. Profile Update

```mermaid
sequenceDiagram
    participant B as Browser
    participant FORM as ProfileForm.tsx
    participant API as /api/profile

    B->>FORM: edit display_name / digest_enabled / weekly_recommendations_enabled / digest_hour / digest_domains / digest_frequency / digest_day_of_week
    FORM->>API: PUT {display_name, digest_enabled, weekly_recommendations_enabled, digest_hour, digest_domains, digest_frequency, digest_day_of_week}
    Note right of API: digest_domains: string[] or null; digest_frequency: 'daily'|'weekly'; digest_day_of_week: 0–6;<br/>weekly_recommendations_enabled is independent of digest_enabled — separate card in ProfileForm, same toggle also settable by an admin on /admin/users
    API->>API: validate: user authed, digest_hour 0-23, digest_frequency in ['daily','weekly'], digest_day_of_week 0-6
    API->>DB: UPDATE user_profiles SET ... WHERE user_id=?
    DB-->>API: ok
    API-->>FORM: 200 ok
    FORM->>FORM: save bar shows "Saved", Save disabled until the next change, router.refresh()
```

---

## 8. On-Demand Digest Send (Profile page)

```mermaid
sequenceDiagram
    participant B as Browser
    participant BTN as SendDigestButton.tsx (in each ProfileForm email card)
    participant API as /api/digest/send
    participant PE as lib/profile-email.ts
    participant DB as Supabase
    participant MAIL as Gmail SMTP

    B->>BTN: click "Send Digest Now" (Email Digest) or "Send Now" (Weekly Recommendations)
    BTN->>API: POST {type, frequency?, domains?, timezone?} — current, possibly unsaved, form values
    alt not signed in
        API-->>BTN: 401 Unauthorized
    else signed in
        API->>PE: buildProfileEmail(user.id, type, options, appUrl)
        alt type = digest, daily
            PE->>DB: latest date with insights for subscriptions
        else type = digest, weekly
            PE->>DB: insights for each of the previous 7 days (user timezone)
        else type = recommendations
            PE->>PE: computeWeeklyRecommendations() — LLM ranking + trending podcasts
        end
        alt nothing to send
            API-->>BTN: 404 with reason
        else has content
            API->>MAIL: sendEmail(user.email, content)
            API-->>BTN: 200 {ok, summary}
            BTN->>BTN: show "Sent!" → auto-reset after 6s
        end
    end
```

---

## 9. Episode Digest — Phase 1 (processed episode, fast path)

```mermaid
sequenceDiagram
    participant B as Browser
    participant PICKER as EpisodeDigestPicker.tsx
    participant EAPI as /api/digest/episodes
    participant SAPI as /api/digest/send
    participant DB as Supabase
    participant MAIL as Gmail SMTP

    B->>PICKER: select podcast
    PICKER->>EAPI: GET ?sourceId=X&includeAll=true
    EAPI->>DB: get processed episode_ids (insights table)
    EAPI->>EAPI: fetch RSS feed (redirect: follow)
    EAPI->>EAPI: parse items → normalizeUrl(audioUrl) → MD5 = episode_id
    EAPI-->>PICKER: EpisodeItem[] (processed ✓ / unprocessed ○)

    B->>PICKER: select processed episode (✓)
    PICKER->>PICKER: show "Send Episode Digest" button

    B->>PICKER: click Send Episode Digest
    PICKER->>SAPI: POST {episodeId}
    SAPI->>DB: getInsightsByEpisode(episodeId)
    DB-->>SAPI: insights[]
    SAPI->>MAIL: sendDigestEmail(user.email, date, byDomain)
    MAIL-->>SAPI: sent
    SAPI->>SAPI: revalidatePath("/dashboard") — bust public cache
    SAPI-->>PICKER: 200 {ok, date, count}
    PICKER->>PICKER: setState("sent") → auto-reset 8s
```

---

## 10. Episode Digest — Phase 2 (unprocessed episode, async fire-and-forget)

```mermaid
sequenceDiagram
    participant B as Browser
    participant PICKER as EpisodeDigestPicker.tsx
    participant PAPI as /api/digest/process
    participant GH as GitHub Actions
    participant PY as Python Pipeline
    participant DB as Supabase
    participant MAIL as Gmail SMTP

    B->>PICKER: select unprocessed episode (○)
    PICKER->>PICKER: show "Process & Send Digest" button (purple)

    B->>PICKER: click Process & Send Digest
    PICKER->>PAPI: POST {sourceId, audioUrl, episodeTitle}
    PAPI->>PAPI: verify user subscription
    PAPI->>GH: POST /actions/workflows/daily_pipeline.yml/dispatches
    Note right of GH: body: episode_audio_url, source_id, target_email
    GH-->>PAPI: 204 No Content
    PAPI-->>PICKER: 200 {queued: true}
    PICKER->>PICKER: setState("queued") — show "Queued!" + "View Dashboard" link
    Note over B,PICKER: Browser is free — no polling, page can be closed

    Note over GH,PY: GitHub Actions picks up dispatch (runs in background)
    GH->>PY: run_single_episode(audio_url, source_id, target_email)
    PY->>PY: fetch RSS → normalizeUrl match → find episode (or synthesise from URL)
    PY->>PY: transcribe → LLM
    alt success
        PY->>DB: save_insight(insight)
        PY->>DB: upsert episode_queue(status=done)
        PY->>MAIL: send_digest(target_email, date, insights)
    else failure
        PY->>DB: upsert episode_queue(status=failed, error_msg)
    end
```

---

## 11. Episode Digest — Live Update via Supabase Realtime

When the profile page is open and an episode is queued, the browser subscribes to Supabase Realtime. The ⏳ flips to ✓ the moment the pipeline writes the insight row — no polling, no page refresh.

```mermaid
sequenceDiagram
    participant B as Browser (profile page open)
    participant PICKER as EpisodeDigestPicker.tsx
    participant RT as Supabase Realtime (WebSocket)
    participant DB as Supabase DB
    participant PY as Python Pipeline

    Note over PICKER,RT: useEffect fires when queuedIds is non-empty
    PICKER->>RT: subscribe to insights INSERT and episode_queue INSERT/UPDATE
    Note right of RT: channel: queued-episode-updates
    RT-->>PICKER: SUBSCRIBED

    Note over PY,DB: GitHub Actions pipeline completes (~3–5 min later)
    alt pipeline succeeds
        PY->>DB: INSERT INTO insights (episode_id, ...)
        PY->>DB: UPSERT episode_queue (status=done)
        DB->>RT: logical replication event (insights INSERT)
        RT-->>PICKER: payload { new: { episode_id, ... } }
        PICKER->>PICKER: episode_id in queuedIds? → mark processed: true
        PICKER->>PICKER: removeQueuedId(localStorage)
        Note over B,PICKER: Dropdown ⏳ → ✓, button → "Send Episode Digest"
    else pipeline fails
        PY->>DB: UPSERT episode_queue (status=failed, error_msg)
        DB->>RT: logical replication event (episode_queue UPDATE)
        RT-->>PICKER: payload { new: { episode_id, status: "failed", error_msg } }
        PICKER->>PICKER: episode_id in queuedIds? → mark unprocessed, show error
        PICKER->>PICKER: removeQueuedId(localStorage)
        Note over B,PICKER: Dropdown ⏳ → ○, error message shown
    end
    PICKER->>RT: removeChannel() on cleanup
```

---

## 12. Add Podcast (Authenticated Source Management)

```mermaid
sequenceDiagram
    participant B as Browser (signed in)
    participant MW as middleware.ts
    participant API as /api/sources
    participant DB as Supabase
    participant GH as GitHub Actions

    B->>MW: POST /api/sources (with JWT cookie)
    MW->>MW: verify session → user present
    MW-->>API: pass through
    API->>API: getUserId() → user present?
    alt not signed in
        API-->>B: 401 Unauthorized
    else signed in
        API->>DB: INSERT sources (is_public=true)
        API-->>B: 201 Created
        Note over API,GH: fire-and-forget (does not block response)
        API->>GH: workflow_dispatch backfill_platform_links.yml { source_id }
        GH->>DB: discover & store platform URLs for new source
    end
```

## 13. Admin Domain Reclassification

```mermaid
sequenceDiagram
    participant B as Browser (admin)
    participant PM as PodcastManager (client)
    participant API as /api/sources/[id]
    participant DB as Supabase

    B->>PM: pick a default group from the tag icon on a source card
    PM->>PM: optimistic update — move card to new domain tab immediately
    PM->>API: PATCH /api/sources/:id { domain: "new domain" }
    API->>DB: isAdmin() → user_profiles.is_admin
    alt is_admin = true
        API->>DB: validate domain in DOMAIN_ORDER
        API->>DB: UPDATE sources SET domain = new domain
        API-->>PM: 200 OK
        PM->>PM: router.refresh() to sync server state
    else not admin
        API-->>PM: 403 Forbidden
        PM->>PM: revert card to original domain tab
    end
    Note over PM: On any API error, card reverts to original domain
```

---

## 14. Insight Card Engagement — Views, Reactions, Comments, Share

> Supabase is required for all engagement features in both local dev and production.

```mermaid
sequenceDiagram
    participant B as Browser
    participant CARD as InsightCard.tsx
    participant EAPI as /api/insights/[id]/engagement
    participant RAPI as /api/insights/[id]/react
    participant CAPI as /api/insights/[id]/comments
    participant CRAPI as /api/comments/[id]/react
    participant DB as Supabase

    Note over CARD,EAPI: On mount — single batched call records view + fetches all counts
    CARD->>EAPI: GET ?view=1 — user_id from cookie if signed in
    EAPI->>DB: UPSERT insight_views (deduped per user, anonymous inserts freely)
    EAPI->>DB: Promise.all — COUNT insight_views, SELECT insight_reactions, COUNT insight_comments, SELECT insight_bookmarks (authed only)
    EAPI-->>CARD: { views, likes, dislikes, mine, commentCount, bookmarked, is_read }
    CARD->>CARD: render engagement bar (eye, thumbs, EyeOff if is_read, bookmark ☆/★, comment count, share)

    Note over B,CARD: Like / Dislike (requires sign-in)
    B->>CARD: click Like
    CARD->>CARD: optimistic update (increment like, set active)
    CARD->>RAPI: POST { type: "like" }
    RAPI->>DB: check existing reaction for user
    alt no existing reaction
        RAPI->>DB: INSERT insight_reactions (like)
    else same type — toggle off
        RAPI->>DB: DELETE insight_reactions
    else different type — switch
        RAPI->>DB: UPDATE insight_reactions SET type
    end
    RAPI->>DB: SELECT counts
    RAPI-->>CARD: { likes, dislikes, mine }
    CARD->>CARD: reconcile with server counts

    Note over B,CARD: Share — deep link encodes date + domain + card anchor
    B->>CARD: click Share button
    CARD->>CARD: build shareUrl = /dashboard?date=YYYY-MM-DD&domain=...#insight-{id}
    CARD->>CARD: open dropdown (X, LinkedIn, Facebook, WhatsApp, Reddit, Telegram, Gmail, Copy link)
    B->>CARD: select platform
    alt copy link
        CARD->>CARD: navigator.clipboard.writeText(shareUrl) → "Copied!" feedback
    else social platform
        CARD->>B: window.open(platform share URL with shareUrl encoded, _blank)
    end
    Note over B,CARD: Recipient opens deep link
    B->>B: DomainInsightView reads ?domain= → selects correct tab
    B->>B: scrolls to #insight-{id} → card centred in viewport

    Note over B,CARD: Comments (requires sign-in to post)
    B->>CARD: click Comments toggle
    CARD->>CAPI: GET comments
    CAPI->>DB: SELECT insight_comments WHERE insight_id + display_names + reaction counts
    CAPI-->>CARD: { comments: [...] }
    CARD->>CARD: render comments list + input box

    B->>CARD: type and submit comment
    CARD->>CAPI: POST { body }
    CAPI->>DB: INSERT insight_comments
    CAPI-->>CARD: { comment: { id, body, display_name, likes:0, dislikes:0 } }
    CARD->>CARD: append comment optimistically

    B->>CARD: like/dislike a comment
    CARD->>CRAPI: POST { type: "like" | "dislike" }
    CRAPI->>DB: upsert/delete comment_reactions
    CRAPI-->>CARD: { likes, dislikes, mine }
    CARD->>CARD: update comment row counts

    B->>CARD: delete own comment → confirm
    CARD->>CRAPI: DELETE /api/comments/[id]
    CRAPI->>DB: DELETE insight_comments WHERE id AND user_id
    CRAPI-->>CARD: 200 OK
    CARD->>CARD: remove comment from list
```

---

## 15. Full-Text Search (Cmd+K / Ctrl+K overlay) with Filters

```mermaid
sequenceDiagram
    participant B as Browser
    participant NAV as NavBar.tsx
    participant API as /api/insights/search
    participant DB as Supabase (search_vector GIN index)

    B->>NAV: press Cmd+K (or click 🔍)
    NAV->>NAV: openSearch() → searchOpen=true, focus input
    Note over NAV: filter bar renders below input:<br/>domain chips (DOMAINS list) + from/to date pickers

    B->>NAV: type query (≥2 chars, 300ms debounce)
    NAV->>NAV: runSearch(query, filterDomain, filterFrom, filterTo)
    NAV->>API: GET /api/insights/search?q=<query>[&domain=X][&from=YYYY-MM-DD][&to=YYYY-MM-DD]
    API->>API: q.length < 2 → return {results:[]}
    API->>DB: .textSearch("search_vector", q, {type:"websearch"})
    opt domain filter set
        API->>DB: .eq("domain", domain)
    end
    opt from filter set
        API->>DB: .gte("date", from)
    end
    opt to filter set
        API->>DB: .lte("date", to)
    end
    Note right of DB: GIN index on tsvector (summary, key_points, quotes, actions, tags)
    DB-->>API: top 20 rows (id, date, domain, summary, source_name, episode_title)
    API-->>NAV: {results: [...summary truncated to 160 chars]}
    NAV->>NAV: render results list with domain color badges

    Note over B,NAV: Filter interactions (all re-trigger 300ms debounced search)
    alt click domain chip
        B->>NAV: setFilterDomain(domain) or clear if already active
    else change date input
        B->>NAV: setFilterFrom / setFilterTo
    else click Clear button
        B->>NAV: reset filterDomain + filterFrom + filterTo
    end

    alt user clicks result
        NAV->>NAV: handleResultClick() → closeSearch() → resets all filters
        NAV->>B: router.push("/dashboard?date=YYYY-MM-DD&domain=...#insight-{id}")
        NAV->>B: router.refresh()
        B->>B: navigate to date, domain tab auto-selected, card scrolled into view
    else user presses Escape or clicks backdrop
        NAV->>NAV: closeSearch() → searchOpen=false, query + all filters cleared
    end
```

---

## 16. Digest Email Preview

```mermaid
sequenceDiagram
    participant B as Browser
    participant BTN as SendDigestButton.tsx
    participant API as /api/digest/preview
    participant PE as lib/profile-email.ts

    B->>BTN: click "Preview" in either email card
    BTN->>API: GET ?type=digest&frequency=&domains=&timezone= or ?type=recommendations (new tab)
    alt not signed in
        API-->>B: 401 Unauthorized
    else signed in
        API->>PE: buildProfileEmail() — same builder as /api/digest/send
        API-->>B: 200 text/html — the rendered email (404 with reason if empty)
    end
```

---

## 17. Export Insights (PDF / Excel / Word)

```mermaid
sequenceDiagram
    participant B as Browser
    participant DD as ExportDropdown.tsx
    participant MW as middleware.ts
    participant API as /api/insights/export
    participant DB as Supabase

    B->>DD: click "↓ Export ▾"
    DD->>DD: setOpen(true) — show PDF / Excel / Word options (left-aligned, mobile-compact)

    B->>DD: select format
    DD->>DD: setOpen(false)

    alt format=pdf
        DD->>DD: generatePdf(date) — dynamic import jsPDF
        DD->>API: GET /api/insights/export?format=json&date=YYYY-MM-DD (fetch insights)
        API-->>DD: JSON insights array
        DD->>DD: render domain-colored cards, badges, quotes, page breaks
        DD->>B: jsPDF.save() — downloads insights-YYYY-MM-DD.pdf (client-side, no server round-trip)
    else format=excel|word
        DD->>B: anchor click → GET /api/insights/export?format=excel|word&date=YYYY-MM-DD

        B->>MW: GET /api/insights/export?format=...&date=YYYY-MM-DD
        MW->>MW: rate limit check (pass — GET not in RATE_LIMIT_METHODS)
        MW->>MW: supabase.auth.getUser()
        alt not signed in
            API-->>B: 401 Unauthorized
        else signed in
            MW-->>API: pass through
            API->>DB: getUserId() → user_id
            API->>DB: SELECT source_id FROM user_subscriptions WHERE user_id=? AND enabled=true
            DB-->>API: subscribed source IDs
            API->>DB: SELECT insights JOIN sources JOIN episodes WHERE date=? AND source_id IN (...)
            DB-->>API: insights with source name + episode title

            alt format=excel
                API->>API: insightsToExcel() — SheetJS builds .xlsx workbook
                Note over API: named sheet · preset column widths<br/>Date, Domain, Source, Episode, Summary<br/>Key Points, Key Quotes, Action Items, Tags
                API-->>B: 200 application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
                B->>B: downloads insights-YYYY-MM-DD.xlsx
            else format=word
                API->>API: insightsToWordBuffer() — docx pkg builds Open XML document
                Note over API: colored domain badge (ShadingType.SOLID)<br/>bold section labels · bullet key points<br/>italic key quotes with colored left border<br/>action item arrows · hashtag tags
                API-->>B: 200 application/vnd.openxmlformats-officedocument.wordprocessingml.document
                B->>B: downloads insights-YYYY-MM-DD.docx (Word 2007+)
            end
        end
    end
```

---

## 18. Analytics Dashboard

```mermaid
sequenceDiagram
    participant B as Browser
    participant MW as middleware.ts
    participant PAGE as analytics/page.tsx
    participant LIB as lib/analytics.ts
    participant DB as Supabase

    B->>MW: GET /analytics
    MW->>MW: supabase.auth.getUser()
    alt not signed in
        MW-->>PAGE: pass through
        PAGE->>PAGE: getUserId() → null → redirect("/login?from=/analytics")
    else signed in
        MW-->>PAGE: pass through
        PAGE->>LIB: getAnalytics(userId)
        LIB->>DB: SELECT source_id FROM user_subscriptions WHERE user_id=?
        DB-->>LIB: subscribed source IDs
        LIB->>DB: SELECT insights WHERE source_id IN (...) ORDER BY date
        DB-->>LIB: all insights for subscribed sources
        LIB->>DB: SELECT insight_views WHERE insight_id IN (...)
        DB-->>LIB: view records
        LIB->>LIB: aggregate in JS — dayMap, domainMap, viewCountMap, top-10 by views
        LIB-->>PAGE: AnalyticsData {totals, insights_by_day, domain_stats, top_insights}
        PAGE->>B: render AnalyticsDashboard (KPI cards + SVG chart + domain bars + top-10 list)
    end
```

---

## 19. Bookmark Toggle (Save / Unsave Insight)

```mermaid
sequenceDiagram
    participant B as Browser
    participant CARD as InsightCard.tsx
    participant EAPI as /api/insights/[id]/engagement
    participant BAPI as /api/insights/[id]/bookmark
    participant DB as Supabase

    Note over CARD,EAPI: On mount — bookmarked state loaded with engagement data
    CARD->>EAPI: GET ?view=1
    EAPI->>DB: SELECT id FROM insight_bookmarks WHERE insight_id=? AND user_id=? (authed only)
    EAPI-->>CARD: { ..., bookmarked: true|false }
    CARD->>CARD: render ☆ (unbookmarked) or ★ amber (bookmarked)

    Note over B,CARD: User clicks bookmark button (requires sign-in)
    B->>CARD: click ☆ (save) or ★ (unsave)
    CARD->>CARD: optimistic toggle — setBookmarked(!prev), setBookmarking(true)

    CARD->>BAPI: POST /api/insights/[id]/bookmark
    BAPI->>DB: getUserId() from JWT cookie
    alt not signed in
        BAPI-->>CARD: 401 Unauthorized
        CARD->>CARD: revert to prev state
    else signed in
        BAPI->>DB: SELECT id FROM insight_bookmarks WHERE insight_id=? AND user_id=?
        alt bookmark exists → remove
            BAPI->>DB: DELETE FROM insight_bookmarks WHERE id=?
            BAPI-->>CARD: { bookmarked: false }
        else no bookmark → add
            BAPI->>DB: INSERT INTO insight_bookmarks (insight_id, user_id)
            BAPI-->>CARD: { bookmarked: true }
        end
        CARD->>CARD: reconcile state with server response
    end

    Note over B,CARD: Saved insights visible on /saved page
    B->>B: navigate to /saved
    B->>DB: SELECT insight_bookmarks WHERE user_id ORDER BY created_at DESC
    DB-->>B: bookmarked insight_ids in bookmark order
    B->>DB: SELECT insights + JOIN episodes + sources WHERE id IN (...)
    DB-->>B: full insight rows
    B->>B: render InsightCard grid (same cards as dashboard)
```

---

## 20. Realtime Dashboard Update

```mermaid
sequenceDiagram
    participant B as Browser (dashboard open)
    participant DIV as DomainInsightView.tsx
    participant RT as Supabase Realtime (WebSocket)
    participant DB as Supabase DB
    participant PY as Python Pipeline (or on-demand)

    Note over DIV,RT: useEffect on mount — subscribe to insights INSERT
    DIV->>RT: subscribe to insights INSERT
    Note right of RT: channel: dashboard-insights
    RT-->>DIV: SUBSCRIBED

    Note over PY,DB: Pipeline saves a new insight for today
    PY->>DB: INSERT INTO insights (date=today, ...)
    DB->>RT: logical replication event
    RT-->>DIV: payload { new: { date, ... } }
    DIV->>DIV: insightDate === currentDate? → router.refresh()
    Note over B,DIV: New insight card appears without manual reload
    DIV->>RT: removeChannel() on unmount
```

---

## 21. Onboarding Wizard (New User)

```mermaid
sequenceDiagram
    participant B as Browser
    participant MW as middleware.ts
    participant DASH as dashboard/page.tsx
    participant ONB as onboarding/page.tsx
    participant WIZ as OnboardingWizard (client)
    participant API as /api/recommendations/podcasts
    participant ITUNES as iTunes Search API
    participant DB as Supabase

    B->>MW: GET /dashboard (first login, JWT cookie)
    MW-->>DASH: pass through
    DASH->>DB: getUserSubscriptions(userId)
    DB-->>DASH: [] (no subscriptions yet)
    DASH-->>B: redirect /onboarding

    B->>MW: GET /onboarding
    MW-->>ONB: pass through
    ONB->>DB: getUserId() → userId
    ONB->>DB: getUserSubscriptions(userId)
    DB-->>ONB: [] → render wizard
    ONB-->>B: OnboardingWizard (Step 1: domain picker)

    Note over B,WIZ: Step 1 — User selects domains (e.g. "Technology & AI", "Finance")
    B->>WIZ: click Next (domains selected)

    WIZ->>API: GET /api/recommendations/podcasts?domains=Technology+%26+AI%2CFinance
    API->>DB: SELECT * FROM sources WHERE domain IN (...) AND enabled AND NOT deleted
    DB-->>API: catalog sources
    API->>ITUNES: search "artificial intelligence technology" (limit 8)
    ITUNES-->>API: iTunes results
    API->>ITUNES: search "finance investing personal finance" (limit 8)
    ITUNES-->>API: iTunes results
    API->>API: deduplicate iTunes results against catalog feedUrls
    API-->>WIZ: { catalog: [...], suggestions: [...] }

    Note over B,WIZ: Step 2 — User toggles subscribe on podcasts
    B->>WIZ: click Get Started

    loop per selected source
        WIZ->>DB: POST /api/subscriptions { sourceId }
        DB-->>WIZ: { ok: true }
    end
    WIZ->>DB: PUT /api/profile { digest_domains: selectedDomains }
    DB-->>WIZ: { ok: true }
    WIZ-->>B: redirect /dashboard
```

---

## 23. Hourly Digest Fan-Out (Timezone-Aware)

```mermaid
sequenceDiagram
    participant GH as GitHub Actions (hourly_digest.yml)
    participant PY as worker/jobs/pipeline.py
    participant DB as Supabase DB
    participant MAIL as Gmail SMTP

    GH->>PY: trigger (cron every hour, or workflow_dispatch with date/force/target_email)
    PY->>DB: get_users_with_digest_enabled()
    DB-->>PY: [user1, user2, ...] (digest_enabled=TRUE)
    opt target_email set
        PY->>PY: filter users to target_email only
    end

    loop per user (parallel)
        PY->>PY: user_tz = ZoneInfo(user.digest_timezone)
        PY->>PY: local_now = datetime.now(user_tz)
        PY->>PY: user_local_date = local_now.strftime("%Y-%m-%d")
        alt force=False and local_now.hour != user.digest_hour
            PY->>PY: skip — not their send hour
        else send hour matches (or force=True)
            alt digest_frequency == 'weekly' and local_now.weekday() != digest_day_of_week
                PY->>PY: skip — not their send day
            else daily or weekly on correct day
                PY->>DB: get_user_subscribed_source_ids(user_id)
                PY->>DB: get_insights_by_date_and_sources(date, source_ids) — daily: user_local_date,<br/>weekly: each of the 7 days before it
                Note right of DB: uses user's LOCAL date, not UTC — avoids next-day mismatch for late-night sends
                PY->>PY: filter by user.digest_domains (null = all domains)
                alt has insights after domain filter
                    PY->>MAIL: daily: send_digest(full cards)<br/>weekly: send_weekly_digest(excerpts + /insight/[id] links, NEXT_APP_URL)
                    MAIL-->>PY: sent
                else no matching insights
                    PY->>PY: skip — nothing to send
                end
            end
        end
    end
```

---

## 24. Mark as Unread

```mermaid
sequenceDiagram
    participant B as Browser
    participant CARD as InsightCard.tsx
    participant API as /api/insights/[id]/engagement/unread
    participant DB as Supabase

    Note over CARD: is_read=true, user is signed in (card is not dimmed)
    Note over CARD: EyeOff icon visible in engagement bar

    B->>CARD: click EyeOff (Mark as unread)
    CARD->>CARD: optimistic update — setIsRead(false), views -= 1
    CARD->>API: DELETE /api/insights/[id]/engagement/unread (JWT cookie)
    API->>DB: getUserId() from cookie
    alt not signed in
        API-->>CARD: 401 Unauthorized
        CARD->>CARD: revert — setIsRead(true), views += 1
    else signed in
        API->>DB: DELETE FROM insight_views WHERE insight_id=? AND user_id=?
        alt delete succeeds
            DB-->>API: ok
            API-->>CARD: 200 { ok: true }
            Note over CARD: EyeOff icon hidden
        else DB error
            DB-->>API: error
            API-->>CARD: 500 { error: message }
            CARD->>CARD: revert — setIsRead(true), views += 1
        end
    end

    Note over B,CARD: Next time user scrolls past or revisits the card
    CARD->>API: GET ?view=1 (on mount)
    API->>DB: INSERT insight_views (re-records the view)
    API-->>CARD: { is_read: false, views: N+1 }
    Note over CARD: EyeOff icon appears on the next load, once is_read=true
```

---

## 22. Weekly Recommendations Email

```mermaid
sequenceDiagram
    participant GH as GitHub Actions (weekly_recommendations.yml)
    participant JOB as worker/jobs/recommendations.py
    participant DB as Supabase DB
    participant LLM as WaterfallLLMProvider(scope="recommendations")
    participant MAIL as Gmail SMTP

    GH->>JOB: trigger (cron Sundays 10 AM UTC or workflow_dispatch)
    JOB->>DB: get_llm_provider_config(scope="recommendations")
    alt at least one provider enabled + API key present
        JOB->>JOB: build WaterfallLLMProvider — ranker ready
    else none available
        JOB->>JOB: ranker = None (heuristic fallback for every user this run)
    end
    JOB->>DB: get_users_for_weekly_recommendations()
    DB-->>JOB: [user1, user2, ...] (weekly_recommendations_enabled=TRUE — independent of digest_enabled; self-service toggle on /profile, also admin-togglable per user on /admin/users)

    loop per user
        JOB->>DB: get_user_subscribed_source_ids(user_id)
        DB-->>JOB: [source_id_1, source_id_2, ...]

        Note over JOB,DB: Section 1 — Best insights from the past 7 days
        JOB->>DB: get_insights_for_week(source_ids, days=7)
        DB-->>JOB: insights (JOIN episodes + sources, last 7 days)
        alt ranker available
            JOB->>LLM: rank_insights(insights, digest_domains, top_n=5)
            LLM->>LLM: build prompt (candidates tagged by id) → waterfall .generate()
            alt LLM call + JSON parse succeed, ranked_ids match candidates
                LLM-->>JOB: top 5 insights, in ranked order
            else LLM fails, unparseable, or ids don't match
                JOB->>JOB: fallback — default_rank_insights() sorts by len(key_points)+len(key_quotes)
            end
        else no ranker this run
            JOB->>JOB: default_rank_insights() — sort by len(key_points)+len(key_quotes)
        end

        Note over JOB,DB: Section 2 — Podcast discovery
        JOB->>DB: get_trending_sources(domains, exclude_ids=source_ids, days=7, limit=5)
        DB-->>JOB: sources ranked by insight_count DESC (not already subscribed)

        alt no insights AND no trending sources
            JOB->>JOB: skip user
        else has content
            JOB->>MAIL: send_weekly_recommendations(email, week_of, top_insights, trending_sources)
            MAIL-->>JOB: sent (two-section HTML: Best Insights + Podcasts You Might Like)
        end
    end
```


---

## 25. Ask AI — LLM-Powered Q&A

```mermaid
sequenceDiagram
    participant B as Browser (signed in)
    participant PAGE as AskChat.tsx (mode="general")
    participant SUG as /api/ask/suggestions
    participant API as /api/ask
    participant DB as Supabase
    participant LLM1 as Gemini 3.5 Flash / Flash-Lite
    participant LLM2 as Groq (GPT-OSS 120B / Qwen3.8 27B / GPT-OSS 20B)
    participant LLM3 as Cloudflare / Cohere / Mistral / OpenRouter / Cerebras

    B->>PAGE: navigate to /ask ("My Podcasts" mode, default)
    PAGE->>PAGE: render chat UI with 4 static fallback questions immediately
    PAGE->>SUG: GET /api/ask/suggestions
    SUG->>DB: SELECT subscribed source_ids, then last-7-days insights (domain, source name)
    DB-->>SUG: rows (or empty — no subscriptions/recent insights)
    SUG->>SUG: template up to 6 questions from real podcast names + domains<br/>("What's the latest from X?", "What's new in Y this week?"), no LLM call
    SUG-->>PAGE: { questions } — falls back to the static list if nothing to personalize from
    PAGE->>PAGE: swap in personalized suggestions once loaded

    B->>PAGE: click suggested question (or type + Enter)
    PAGE->>PAGE: append user bubble, setLoading(true)
    PAGE->>API: POST /api/ask { question }

    API->>DB: getUserId() from JWT cookie
    alt not signed in
        API-->>PAGE: 401 Unauthorized
        PAGE->>PAGE: show error bubble
    else signed in
        API->>DB: SELECT source_id FROM user_subscriptions WHERE user_id=? AND enabled=true
        DB-->>API: subscribedSourceIds[]

        Note over API,DB: 0. Does the question name a subscribed podcast?
        API->>DB: SELECT id, name FROM sources WHERE id IN (subscribedSourceIds)
        API->>API: match source names as substrings of the question (min 4 chars);<br/>keep only the most specific match if one name contains another<br/>(e.g. "Claude AI" vs. "Claude AI Genius Podcast ...")

        alt podcast named and matched
            API->>DB: per matched source: SELECT insights WHERE source_id=? ORDER BY date DESC LIMIT 5
            DB-->>API: namedSourceInsights[] (may be empty)
            alt exactly one podcast matched AND it has zero insights
                API-->>PAGE: { answer: "Subscribed but no processed episodes yet...", citations: [] }
                PAGE->>PAGE: show assistant bubble (no citations)
            end
        end

        Note over API,DB: 1. FTS search restricted to user's subscriptions
        API->>DB: .textSearch("search_vector", question, {type:"websearch"}) .in("source_id", subscribedSourceIds) .limit(8)
        DB-->>API: matched insights (or empty)
        API->>API: merge namedSourceInsights ahead of FTS results, dedupe by id, cap at 8

        alt FTS + named-source merge returns 0 results
            Note over API,DB: 2. Fallback — most recent insights from subscriptions
            API->>DB: SELECT insights WHERE source_id IN (...) ORDER BY date DESC LIMIT 8
            DB-->>API: recent insights
        end

        alt still 0 insights
            API-->>PAGE: { answer: "No insights yet...", citations: [] }
            PAGE->>PAGE: show assistant bubble (no citations)
        else has insights
            API->>API: build context block (summary + key_points + key_quotes per insight)
            API->>API: compose prompt — notes entries are newest-first per podcast,<br/>with [1][2]... citation instructions

            Note over API,DB: Load enabled/priority overrides for this feature
            API->>DB: SELECT provider_key, enabled, priority FROM llm_provider_config WHERE scope='ask_ai'
            DB-->>API: config rows (or empty — falls back to hardcoded default order)
            API->>API: filter to steps with an API key present, sort by config priority

            Note over API,LLM1: 14-slot waterfall (admin-editable order) — try each until one succeeds
            API->>LLM1: POST generateContent (Gemini 3.5 Flash)
            alt Gemini quota exceeded (429 / RESOURCE_EXHAUSTED)
                API->>LLM2: POST /openai/v1/chat (Groq openai/gpt-oss-120b)
                alt Groq GPT-OSS 120B quota exceeded
                    API->>LLM2: POST /openai/v1/chat (Groq qwen/qwen3.8-27b)
                    alt Groq Qwen3.8 quota exceeded
                        API->>LLM3: POST Cloudflare / Cohere / Mistral / Ministral / Gemini Flash-Lite / Groq GPT-OSS 20B /<br/>3× OpenRouter / Cerebras last (first key + enabled slot available, in priority order)
                    end
                end
            end
            Note over API: logs "[ask] answered by <model-name>"

            API-->>PAGE: { answer, citations[{index, id, date, domain, source_name, episode_title}], model }
            PAGE->>PAGE: append assistant bubble (answer text, pre-wrap)
            PAGE->>PAGE: render citation cards below bubble
            B->>PAGE: click citation card
            PAGE->>B: router.push("/dashboard?date=...&domain=...&insight=<id>")
        end
    end
```

---

## 26. Admin — Manage Users

```mermaid
sequenceDiagram
    participant B as Browser (admin)
    participant PAGE as admin/users/page.tsx
    participant MGR as AdminUsersManager.tsx
    participant MW as middleware.ts
    participant LIST as GET /api/admin/users
    participant DETAIL as /api/admin/users/[id]
    participant SUBS as /api/admin/users/[id]/subscriptions
    participant AUTH as Supabase Auth Admin API
    participant DB as Supabase (Postgres)
    participant RT as Supabase Realtime

    B->>PAGE: navigate to /admin/users
    PAGE->>PAGE: getUser() — not signed in? redirect /login
    PAGE->>PAGE: isAdmin() — false? redirect /dashboard
    PAGE->>MGR: render (currentUserId)

    MGR->>LIST: GET /api/admin/users
    LIST->>LIST: isAdmin() check (403 if false)
    LIST->>AUTH: auth.admin.listUsers({ perPage: 1000 })
    AUTH-->>LIST: auth.users rows (id, email, created_at, email_confirmed_at)
    LIST->>DB: SELECT user_id, display_name, is_admin, digest_enabled, weekly_recommendations_enabled, created_at FROM user_profiles
    LIST->>DB: SELECT user_id, sources(name, domain) FROM user_subscriptions WHERE enabled=true
    DB-->>LIST: profiles + subscription rows joined with source name/domain
    LIST->>LIST: merge by user_id; group channels by domain;<br/>has_profile=false if no matching profile row<br/>(surfaces orphaned auth.users left behind by manual DB deletes)
    LIST-->>MGR: { users: [{ ...domains[], channels[] }] } sorted newest first
    MGR->>B: render collapsed rows (default) — email, display name, ADMIN badge,<br/>"N subscriptions across M domains" summary, verified/unverified, "no profile row" warning

    B->>MGR: type in search box
    MGR->>MGR: client-side filter by email / display_name

    Note over MGR,RT: Push-based refresh (migration 016) — no polling
    MGR->>RT: subscribe channel "admin-users" — postgres_changes<br/>INSERT + DELETE on public.user_profiles
    Note over RT,DB: requires profiles_admin_select_all RLS policy<br/>(is_admin_user() SECURITY DEFINER fn) + user_profiles<br/>added to supabase_realtime publication
    par New user registers elsewhere
        DB->>RT: INSERT on user_profiles broadcast
        RT-->>MGR: postgres_changes event
        MGR->>LIST: GET /api/admin/users (silent refetch)
        LIST-->>MGR: updated list
        MGR->>MGR: diff against previously known IDs → toast "New user registered: <email>"
    end
    B->>MGR: click Refresh button (manual, same silent-diff path)

    B->>MGR: click row / chevron → expand (collapsed by default)
    MGR->>SUBS: GET /api/admin/users/[id]/subscriptions (lazy — only on first expand)
    SUBS->>SUBS: isAdmin() check
    SUBS->>DB: getPublicSourcesAsync() + getUserSubscriptions(id)
    DB-->>SUBS: full catalog + subscribedIds
    SUBS-->>MGR: { sources[], subscribedIds[] }
    MGR->>B: render domain badges + "Manage subscriptions" panel<br/>(catalog grouped by domain, Subscribe/Subscribed toggle per podcast)

    alt Subscribe/Unsubscribe a podcast
        B->>MGR: click Subscribe or Subscribed toggle
        MGR->>SUBS: POST (subscribe) or DELETE (unsubscribe) { sourceId }
        SUBS->>SUBS: isAdmin() check
        SUBS->>DB: subscribeToSource(userId, sourceId) or unsubscribeFromSource(userId, sourceId)
        DB-->>SUBS: ok
        SUBS-->>MGR: { ok: true }
        MGR->>MGR: update cached catalog + recompute domains/channels/subscription_count<br/>for that row's summary line, show success toast
    end

    alt Grant/Revoke admin
        B->>MGR: click Shield icon
        MGR->>DETAIL: PATCH /api/admin/users/[id] { is_admin: !current }
        DETAIL->>DETAIL: isAdmin() check · block self-revoke (id===callerId && is_admin=false)
        DETAIL->>DB: UPDATE user_profiles SET is_admin=? WHERE user_id=?
        DETAIL-->>MGR: { ok: true }
        MGR->>MGR: update row locally, show success toast
    else Enable/Disable email digest
        B->>MGR: click Mail icon
        MGR->>DETAIL: PATCH /api/admin/users/[id] { digest_enabled: !current }
        DETAIL->>DB: UPDATE user_profiles SET digest_enabled=? WHERE user_id=?
        Note over DETAIL,DB: read by worker/jobs/pipeline.py's get_users_with_digest_enabled()<br/>(daily or weekly cadence per the user's own digest_frequency) — independent<br/>of weekly_recommendations_enabled below
        DETAIL-->>MGR: { ok: true }
        MGR->>MGR: update row locally, show success toast
    else Subscribe/Unsubscribe Weekly Recommendations
        B->>MGR: click Calendar icon
        MGR->>DETAIL: PATCH /api/admin/users/[id] { weekly_recommendations_enabled: !current }
        DETAIL->>DB: UPDATE user_profiles SET weekly_recommendations_enabled=? WHERE user_id=?
        Note over DETAIL,DB: independent of digest_enabled — read by worker/jobs/recommendations.py's<br/>get_users_for_weekly_recommendations() (Weekly Recommendations Email, above)
        DETAIL-->>MGR: { ok: true }
        MGR->>MGR: update row locally, show success toast
    else Reset onboarding
        B->>MGR: click RotateCcw icon
        MGR->>DETAIL: PATCH /api/admin/users/[id] { reset_onboarding: true }
        DETAIL->>DB: DELETE FROM user_subscriptions WHERE user_id=?
        Note over DETAIL,DB: user's next /dashboard visit finds 0 subscriptions<br/>→ redirect("/onboarding") — same wizard new users see
        DETAIL-->>MGR: { ok: true }
        MGR->>MGR: subscription_count → 0, domains/channels cleared,<br/>cached subscription catalog reset locally, show success toast
    else Delete user
        B->>MGR: click Trash icon → Confirm
        MGR->>DETAIL: DELETE /api/admin/users/[id]
        DETAIL->>DETAIL: isAdmin() check · block self-delete (id===callerId)
        DETAIL->>AUTH: auth.admin.deleteUser(id)
        Note over AUTH,DB: removes auth.users row; every table with a user_id FK<br/>(user_profiles, user_subscriptions, insight_bookmarks,<br/>insight_reactions, insight_comments, comment_reactions)<br/>is ON DELETE CASCADE and is cleaned up automatically
        AUTH-->>DETAIL: { error: null }
        DETAIL-->>MGR: { ok: true }
        DB->>RT: DELETE on user_profiles broadcast (other admins' tabs silently refetch)
        MGR->>MGR: remove row locally, show success toast
    end
```

---

## 27. Admin — LLM Providers

```mermaid
sequenceDiagram
    participant B as Browser (admin)
    participant PAGE as admin/llm-providers/page.tsx
    participant MGR as LlmProviderManager.tsx
    participant API as /api/admin/llm-providers
    participant DB as Supabase (llm_provider_config)
    participant WORKER as Worker (next pipeline run)
    participant ASK as /api/ask (next question)
    participant TEST as /api/admin/llm-providers/test
    participant LLMS as LLM providers (Gemini, Groq, Cloudflare, Cohere, Mistral, OpenRouter, Cerebras)

    B->>PAGE: navigate to /admin/llm-providers
    PAGE->>PAGE: isAdmin() — false? redirect /dashboard
    PAGE->>MGR: render

    MGR->>API: GET /api/admin/llm-providers
    API->>API: isAdmin() check (403 if false)
    API->>DB: SELECT scope, provider_key, enabled, priority FROM llm_provider_config
    DB-->>API: config rows (or empty if migration not yet applied — degrades to defaults)
    API->>API: for each of PROVIDER_SLOTS[pipeline], [ask_ai] and [recommendations]:<br/>merge config row (or default enabled=true, priority=index),<br/>check process.env[env_var] presence (dashboard's own env), sort by priority
    API-->>MGR: { pipeline: Provider[], ask_ai: Provider[], recommendations: Provider[] }
    MGR->>B: render three sections — "Pipeline Extraction", "Ask AI" and "Recommendations"<br/>each row: position badge, name, env-var-detected indicator, enable toggle, reorder arrows

    alt Toggle enabled
        B->>MGR: click toggle on a provider row
        MGR->>MGR: optimistic UI flip
        MGR->>API: PATCH { scope, provider_key, enabled }
        API->>API: isAdmin() check · validate scope + provider_key against PROVIDER_SLOTS[scope]
        API->>DB: UPSERT (scope, provider_key) enabled, priority (read existing or default), updated_by=callerId
        DB-->>API: ok
        API-->>MGR: { scope, provider_key, enabled, priority }
        Note over MGR: on failure, reverts optimistic change + shows toast
    else Reorder (move up/down)
        B->>MGR: click chevron arrow
        MGR->>MGR: optimistic swap of two rows' positions
        MGR->>API: PATCH x2 — swap priority values for the two affected provider_keys (parallel)
        API->>DB: UPSERT both rows
        DB-->>API: ok x2
        API-->>MGR: confirmed priorities
        Note over MGR: on failure, reverts optimistic reorder + shows toast
    end

    Note over B,LLMS: "Test providers" — find out which free models are really alive (a retired one otherwise fails silently and is skipped)
    B->>MGR: click "Test providers"
    MGR->>TEST: POST /api/admin/llm-providers/test
    TEST->>TEST: isAdmin() check (403 if false)
    TEST->>TEST: probeLadder() — buildLadder("Reply with exactly one word: OK"), the SAME ladder runWaterfall() uses;<br/>a slot with no key in the dashboard's env is reported no_key without any call
    loop every slot that has a key, in parallel (40s timeout each)
        TEST->>LLMS: one tiny request per provider/model
        LLMS-->>TEST: answer text / 429 / error / nothing
    end
    TEST->>TEST: classify each: ok · rate_limited · empty (no visible text) · error · timeout
    TEST-->>MGR: { results: ProbeResult[], tested_at }
    MGR->>B: status chip + latency on every row of all three sections (pipeline's cerebras_gpt_oss_120b row maps to the dashboard's "cerebras" slot) + one-line summary
    Note over MGR,TEST: Tests the DASHBOARD's keys — pipeline rows confirm the model is alive, but the worker uses its own GitHub Actions secrets.<br/>Spends ~1 free request per slot (OpenRouter's ~50/day cap is pooled across its slots). POST, never GET, so a prefetch can't trigger it.

    Note over WORKER,DB: Pipeline reads scope='pipeline' config once at the start of each run<br/>(get_llm_provider_config() in supabase_storage.py) — changes here<br/>take effect on the worker's NEXT run, not instantly
    WORKER->>DB: SELECT ... WHERE scope='pipeline' (on next pipeline start)

    Note over ASK,DB: Ask AI reads scope='ask_ai' config on every question — changes take effect immediately
    ASK->>DB: SELECT ... WHERE scope='ask_ai' (per /api/ask call)
```

---

## 28. On-Demand Recommendations ("For You")

```mermaid
sequenceDiagram
    participant B as Browser (signed in)
    participant PAGE as recommendations/page.tsx
    participant API as /api/recommendations
    participant DB as Supabase
    participant WF as lib/llm-waterfall.ts

    B->>PAGE: navigate to /recommendations (or click "For You")
    PAGE->>API: GET /api/recommendations

    Note over API: computation lives in lib/recommendations.ts, also used by the Profile page's recommendations send/preview
    API->>DB: getUserId() from JWT cookie
    alt not signed in
        API-->>PAGE: 401
        PAGE->>PAGE: "Sign in to see your personalized recommendations."
    else signed in
        API->>DB: SELECT digest_domains FROM user_profiles
        API->>DB: SELECT source_id FROM user_subscriptions WHERE enabled=true
        alt no subscriptions
            API-->>PAGE: { topInsights: [], recommendedSources: [], message: "Subscribe to..." }
        else has subscriptions
            API->>DB: SELECT insights WHERE source_id IN (...) AND date >= 7 days ago
            DB-->>API: week's insights (summary, key_points, key_quotes per insight)

            API->>API: build candidates block, tag each with [id]
            API->>WF: runWaterfall("recommendations", prompt)
            WF->>DB: SELECT provider_key, enabled, priority FROM llm_provider_config WHERE scope='recommendations'
            DB-->>WF: config (or empty — falls back to default order)
            WF->>WF: filter to the JS-callable providers with a key present, sorted by priority
            Note over WF: try each until one succeeds — same pattern as /api/ask
            WF-->>API: { text, model } or throws if all exhausted

            alt waterfall succeeds and JSON parses with usable ranked_ids
                API->>API: map ranked_ids back to insight rows, cap at 5
            else waterfall fails, unparseable, or empty
                API->>API: defaultRank() — sort by key_points.length + key_quotes.length
            end

            Note over API,DB: Trending podcasts — candidates in the user's domains, not subscribed
            API->>DB: SELECT sources WHERE domain IN (...) AND NOT deleted AND enabled
            API->>DB: SELECT source_id FROM insights WHERE source_id IN (candidates) AND date >= 7 days ago
            API->>API: count per source_id in JS, sort desc, take top 5

            API-->>PAGE: { topInsights: [{index,id,date,domain,source_name,episode_title,summary}], recommendedSources: [...], model }
            PAGE->>PAGE: render insight cards (deep-link to dashboard) + trending podcast list (deep-link to /podcasts)
        end
    end

    B->>PAGE: click Refresh
    PAGE->>API: GET /api/recommendations (recomputed live, not cached)
```

---

## 29. Admin — Task Status (Runners + Failed Episodes)

```mermaid
sequenceDiagram
    participant B as Browser (admin)
    participant PAGE as admin/task-status/page.tsx
    participant MGR as TaskStatusManager.tsx
    participant WFAPI as /api/admin/workflows
    participant FEAPI as /api/admin/failed-episodes
    participant GH as GitHub Actions API
    participant DB as Supabase
    participant JOB as worker/jobs/retry_failed_episodes.py

    B->>PAGE: navigate to /admin/task-status
    PAGE->>PAGE: isAdmin() — false? redirect /dashboard
    PAGE->>MGR: render

    par Runners section
        MGR->>WFAPI: GET /api/admin/workflows
        WFAPI->>WFAPI: isAdmin() check
        WFAPI->>GH: GET /repos/.../actions/workflows
        GH-->>WFAPI: every workflow (daily_pipeline, hourly_digest,<br/>weekly_recommendations, backfill_*, retry_failed_episodes, ...)
        WFAPI->>GH: per workflow, GET .../runs?per_page=1
        GH-->>WFAPI: latest run (status, conclusion, created_at, html_url)
        WFAPI-->>MGR: { workflows: [{ id, name, fileName, latestRun }] }
        MGR->>B: render status badge + last-run time + Run now / Cancel per workflow
        Note over MGR,WFAPI: no GitHub push channel available in-browser —<br/>re-poll every 20s while the page is open
    and Failed Episodes section
        MGR->>FEAPI: GET /api/admin/failed-episodes
        FEAPI->>DB: SELECT episode_id, source_id, error_msg, retry_count, updated_at<br/>FROM episode_queue WHERE status='failed' ORDER BY updated_at DESC LIMIT 30
        FEAPI->>DB: SELECT id, title, title_en FROM episodes WHERE id IN (...)
        FEAPI->>DB: SELECT id, name FROM sources WHERE id IN (...)
        FEAPI-->>MGR: { episodes: [{ episodeTitle, sourceName, retryCount, errorMsg, updatedAt }] }
        MGR->>B: render list — title, source, retry count, last error, last updated
    end

    alt Trigger a workflow run
        B->>MGR: click "Run now" on a workflow row
        MGR->>WFAPI: POST { action: "dispatch", fileName }
        WFAPI->>GH: POST .../workflows/{fileName}/dispatches { ref: "main" }
        GH-->>WFAPI: 204 (queued)
        WFAPI-->>MGR: { queued: true }
        MGR->>MGR: toast "Run queued", re-fetch after 3s
    else Cancel a running workflow
        B->>MGR: click "Cancel" on an in-progress/queued row
        MGR->>WFAPI: POST { action: "cancel", runId }
        WFAPI->>GH: POST .../actions/runs/{runId}/cancel
        GH-->>WFAPI: 202
        WFAPI-->>MGR: { cancelled: true }
    else Retry failed episodes now
        B->>MGR: click "Retry now"
        MGR->>FEAPI: POST /api/admin/failed-episodes
        FEAPI->>GH: POST .../workflows/retry_failed_episodes.yml/dispatches
        GH-->>FEAPI: 204 (queued)
    end

    Note over GH,JOB: GitHub Actions starts the runner within ~1 minute
    GH->>JOB: run retry_failed_episodes.py --limit N
    JOB->>DB: get_episodes_for_retry(max_retries=10)
    Note over JOB,DB: Atomic claim (see pipeline sequence diagram above) —<br/>episodes returned here are unavailable to any other concurrent<br/>caller (e.g. daily_pipeline.yml's own in-band retry) for 60min
    loop per (episode, source) pair, up to limit
        JOB->>JOB: _process_episode() — reused from pipeline.py
        alt every provider already exhausted this run
            JOB->>JOB: return "deferred" — stop the loop, no further attempts this run
        else transcript already saved
            JOB->>DB: get_transcript() — reused, no re-fetch/re-Whisper
            JOB->>JOB: WaterfallLLMProvider(scope="pipeline").extract_insights()
            alt success
                JOB->>DB: save_insight() + mark_episode_done()
                JOB->>DB: mark_episode_queue_resolved() — flips episode_queue.status to 'done'
            else failure
                JOB->>DB: increment_episode_retry(retry_after=+4h)
            end
        end
    end
    Note over B,FEAPI: no push channel for this list — refreshed via the<br/>manual "Refresh" button, same as the Runners section
```

---

## 30. Ask AI — About a Specific Episode

```mermaid
sequenceDiagram
    participant B as Browser (signed in)
    participant CARD as InsightCard.tsx / EpisodeDigestPicker.tsx
    participant PAGE as AskChat.tsx (mode="episode")
    participant META as GET /api/ask/episode
    participant ASK as POST /api/ask/episode
    participant DB as Supabase
    participant WF as lib/llm-waterfall.ts

    alt Deep link from an Insight Card or the Episode Digest picker
        B->>CARD: click "Ask AI about this episode" (Sparkles icon / button)
        CARD->>B: router.push("/ask?episode=<id>")
        B->>PAGE: navigate to /ask?episode=<id>
        PAGE->>PAGE: mode="episode" (auto-selected)
        PAGE->>META: GET /api/ask/episode?id=<id>
        META->>DB: SELECT episode (title, title_en, source_id)
        META->>DB: verify user_subscriptions has this source_id
        META->>DB: SELECT sources.name · SELECT transcripts.episode_id (existence only)
        META-->>PAGE: { title, sourceName, sourceId, hasTranscript }
        PAGE->>PAGE: show episode header ("Asking about: <title>"), ready to chat
    else Manual pick from /ask directly
        B->>PAGE: click "Ask About an Episode" toggle
        PAGE->>PAGE: render podcast search list (subscribedSources, server-fetched prop)
        B->>PAGE: click a podcast
        PAGE->>DB: GET /api/digest/episodes?sourceId=&includeAll=true (existing endpoint)
        DB-->>PAGE: every RSS episode + processed flag (✓ has insight / ○ doesn't yet)
        B->>PAGE: choose an episode from the <select>
        PAGE->>PAGE: selectedEpisode set directly (title already known from the list)
    end

    B->>PAGE: type a question, Enter
    PAGE->>ASK: POST /api/ask/episode { episodeId, question }
    ASK->>DB: getUserId() from JWT cookie; re-verify episode + subscription
    alt no transcript saved for this episode
        ASK-->>PAGE: 404 { error: "This episode hasn't been transcribed yet..." }
        PAGE->>PAGE: show error bubble (same rendering path as a failed general-mode answer)
    else transcript exists
        ASK->>DB: SELECT transcripts.text WHERE episode_id=?
        ASK->>ASK: truncate to 16,000 chars if longer (single-call budget,<br/>no chunked map-reduce — this is one ad-hoc question, not full extraction)
        ASK->>ASK: build prompt — episode title + (possibly truncated) transcript + question
        ASK->>WF: runWaterfall("ask_ai", prompt) — same waterfall as general-mode /api/ask
        WF->>DB: SELECT llm_provider_config WHERE scope='ask_ai' (enabled/priority)
        WF->>WF: try the 14-slot ladder in order (Gemini 3.5 Flash → Groq GPT-OSS 120B → … → Cerebras last)
        WF-->>ASK: { text, model }
        ASK-->>PAGE: { answer, model, episodeTitle, truncated }
        PAGE->>PAGE: append assistant bubble (no citations — grounded in one transcript, not FTS-retrieved insights)
    end
```

## 31. Dictionary Word Lookup (Insight Card)

```mermaid
sequenceDiagram
    participant B as Browser (guest or signed in)
    participant CARD as InsightCard.tsx
    participant WL as WordLookup.tsx (useWordLookup + LookupableText)
    participant API as GET /api/dictionary
    participant DB as Supabase (dictionary_entries)

    alt Double-click a word (always available, any card text)
        B->>WL: dblclick — window.getSelection() reads selected word
    else Dictionary-mode toggle is on (BookOpen button)
        B->>CARD: click BookOpen toggle
        CARD->>CARD: setDictionaryMode(true)
        CARD->>WL: LookupableText renders every word as a<br/>clickable, dotted-underline span
        B->>WL: click a word span
    end

    WL->>WL: cleanWord() — strip punctuation, lowercase
    alt word already in module-level lookupCache
        WL->>WL: read cached DictEntry[], skip network call
    else not cached
        WL->>WL: show popover in loading state
        WL->>API: GET /api/dictionary?word=<word>
        API->>API: validate word (alpha + apostrophes only)
        API->>DB: SELECT pos, definition, examples, synonyms<br/>WHERE word=? LIMIT 12
        alt table missing / migration 022 not yet applied
            DB-->>API: error
            API-->>WL: { word, entries: [], error: "Dictionary not available yet" }
        else lookup succeeds
            DB-->>API: matching entries (0 or more)
            API->>API: sort by pos (noun → verb → adjective → adverb)
            API-->>WL: { word, entries }
        end
        WL->>WL: cache result in lookupCache
    end
    WL->>B: DictionaryPopover renders (portal to document.body)<br/>— definition(s) by part of speech, or "No definition found"
```

`dictionary_entries` is seeded once (idempotently) by `worker/jobs/seed_dictionary.py`, loading the Princeton WordNet corpus (~130k word-sense entries) via NLTK — triggered manually through the `Seed Dictionary` GitHub Actions workflow, not run automatically. The lookup itself is pure retrieval (no LLM call) and is public — no auth check, works for guests on the public insight preview too.

---

## 32. Episode Notes (Add / Edit / Delete, Debounced Autosave)

```mermaid
sequenceDiagram
    participant B as Browser (signed in)
    participant CARD as InsightCard.tsx
    participant NP as NotesPanel.tsx
    participant NR as NoteRow.tsx
    participant LAPI as /api/episodes/[id]/notes
    participant IAPI as /api/episode-notes/[id]
    participant DB as Supabase (episode_notes)

    Note over B,CARD: My Notes toggle only rendered when signed in (like Ask AI)
    B->>CARD: click StickyNote toggle
    CARD->>CARD: setShowNotes(true) — mounts NotesPanel
    NP->>LAPI: GET /api/episodes/{episode_id}/notes (on mount)
    LAPI->>LAPI: getUserId() — 401 if signed out
    LAPI->>DB: SELECT id, body, created_at, updated_at<br/>WHERE episode_id=? AND user_id=? ORDER BY created_at ASC
    DB-->>LAPI: caller's notes for this episode only
    LAPI-->>NP: { notes: [...] }
    NP->>B: render one NoteRow per note + "Add a note…" textarea

    Note over B,NP: Add a note — debounced auto-create, no Save button
    B->>NP: type in "Add a note…"
    NP->>NP: clearTimeout + setTimeout(600ms) on every keystroke
    NP->>LAPI: POST { body } (fires only after 600ms of no typing)
    LAPI->>DB: INSERT INTO episode_notes (episode_id, user_id, body)
    DB-->>LAPI: new note row
    LAPI-->>NP: { note }
    NP->>NP: append to local list, clear the input

    Note over B,NR: Edit an existing note — debounced autosave per row
    B->>NR: type in a note's textarea
    NR->>NR: clearTimeout + setTimeout(600ms), local state updates immediately
    NR->>IAPI: PATCH { body } (fires only after 600ms of no typing)
    IAPI->>IAPI: getUserId() — 401 if signed out
    IAPI->>DB: UPDATE episode_notes SET body=?, updated_at=NOW()<br/>WHERE id=? AND user_id=? (ownership guard — service-role client bypasses RLS)
    DB-->>IAPI: updated row
    IAPI-->>NR: { note }
    NR->>B: show "Saved" indicator (~1.5s), then fade to idle

    Note over B,NR: Delete a note — confirm-then-delete, same pattern as Comments
    B->>NR: click trash icon → "Delete?" → Yes
    NR->>IAPI: DELETE /api/episode-notes/{id}
    IAPI->>DB: DELETE FROM episode_notes WHERE id=? AND user_id=?
    DB-->>IAPI: ok
    IAPI-->>NR: { ok: true }
    NR->>NP: onDelete(id) — remove from local list (optimistic, no rollback needed since server already confirmed)
```

`episode_notes` is keyed on `episode_id`, not `insight_id` like every other engagement table (Bookmarks, Reactions, Comments) — episodes can exist with zero insight rows, and notes stay valid regardless. Ownership is enforced explicitly in every API route (`getUserId()` + `.eq("user_id", userId)`) since routes use the service-role Supabase client, which bypasses RLS; the RLS policies on `episode_notes` (migration 024) are defense-in-depth for any future direct client-side access, matching the same pattern used by every other engagement table.

The `/notes` page (`app/notes/page.tsx` → `MyNotesList.tsx`) mirrors `/saved`'s auth guard (`getUserId()` → `redirect("/login?from=/notes")` if signed out) and server-side data-fetch pattern, but groups notes by episode (most-recently-updated note first) instead of listing individual rows — each group is collapsible and reuses the same `NoteRow` component for inline edit/delete, so autosave behavior is identical whether the note is edited from an insight card or from the notes page. The chevron and the title/domain area are separate click targets: the chevron toggles the note list open/closed, while the title/domain area navigates to `/insight/[id]` for that episode — `notes/page.tsx` resolves each episode's `insight_id` via a second query against `insights` (since `episode_notes` is keyed on `episode_id`, not every episode has a generated insight yet), and renders plain non-clickable text instead of a link when one doesn't exist.

---

## 33. Daily LLM Model Refresh

```mermaid
sequenceDiagram
    participant GH as GitHub Actions (refresh_llm_models.yml)
    participant JOB as worker/jobs/refresh_llm_models.py
    participant API as Provider catalogs + chat APIs
    participant DB as Supabase (llm_model_catalog)

    GH->>JOB: daily 1:30 AM UTC or workflow_dispatch (dry_run)
    JOB->>DB: get_llm_model_catalog()
    alt table unavailable
        JOB-->>GH: warning, exit 0 (built-in ladder stays in use)
    end
    loop each provider with an API key
        JOB->>API: list models
        alt listing fails or is empty
            JOB->>JOB: leave this provider untouched
        else listed
            JOB->>API: probe each known model (60s hard timeout), then up to 4 new free candidates
            JOB->>JOB: ok → active · gone x2 or bad output x3 → retired<br/>429/5xx/timeout/401/403 → no strike
            JOB->>DB: upsert rows (skipped on dry run)
        end
    end
    JOB-->>GH: job summary (added / retired / working); fails only if nothing anywhere answered
```

The next pipeline run, Ask AI question and `/admin/llm-providers` load all read the updated catalog.


---

## 34. Personal Podcast Groups

```mermaid
sequenceDiagram
    participant B as Browser
    participant PAGE as /podcasts or /dashboard
    participant API as /api/groups
    participant DB as Supabase

    B->>PAGE: navigate
    PAGE->>DB: user_groups + user_source_groups (by user_id)
    Note right of PAGE: group = own assignment, else sources.domain<br/>guests or missing tables → default groups
    PAGE->>B: tabs with the user's names and colours
    B->>API: POST (new group or rename built-in) · PATCH/DELETE /[id]
    B->>API: PUT /assignments {sourceId, groupKey}
    API->>DB: write rows scoped to the signed-in user
```
