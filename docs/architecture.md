# System Architecture

```mermaid
graph TB
    subgraph CI["⚙️ GitHub Actions"]
        CRON["🕛 daily_pipeline.yml\nCron: every 4 hours (ingestion)\n+ workflow_dispatch\n(since_days, force_email,\nepisode_audio_url, source_id, target_email)"]
        HCRON["🕐 hourly_digest.yml\nCron: every hour\nper-user digest fan-out\n(weekly = 7-day summary)\n+ workflow_dispatch\n(date, force, target_email)"]
        WCRON["📅 weekly_recommendations.yml\nCron: Sundays 10 AM UTC\nweekly recommendations email"]
        BCRON["♻️ backfill_insights.yml\nCron: daily 3:30 AM UTC\n+ workflow_dispatch (batch_size)\nresumable, spans many runs/days"]
        MCRON["🧪 refresh_llm_models.yml\nCron: daily 1:30 AM UTC\n+ workflow_dispatch (dry_run)"]
        RCRON["🔁 retry_failed_episodes.yml\nCron: 4×/day (3,9,15,21 UTC)\n+ workflow_dispatch (limit)\nfresh waterfall instance per run"]
    end

    subgraph PIPELINE["🐍 Python Worker Pipeline"]
        SRC["Source Providers\nRSS · YouTube"]
        FETCH["Fetch Episodes\n(parallel, 8 workers)"]
        DEDUPE["Episode Variant Skip\nepisode_filters.py — highlights/recap\nre-clips + foreign-language re-releases\nof an already-processed episode"]
        TXT["Text Transcript\n(captions / subtitles)"]
        AUDIO["Download Audio"]
        WHISPER["Whisper STT\n(tiny model, local)\ndomain-aware initial_prompt"]
        LLM["LLM Insight Extraction\nWaterfall: Gemini 3.5 Flash → Groq GPT-OSS 120B/Qwen3.8 → Cloudflare GPT-OSS →\nCohere A+ → Mistral → Gemini Flash-Lite → Groq GPT-OSS 20B →\nCloudflare GLM → 3× OpenRouter free → Cerebras (trial credit, last)\nchunked map-reduce for long transcripts\nserialized per-episode (_LLM_LOCK);\nsticky dead-provider fallback;\ndefers (no retry penalty) once all dead"]
        FANOUT["Per-User Digest Fan-out\nuser_profiles × user_subscriptions"]
        EMAIL["Gmail SMTP\nPersonalized HTML email"]
        RECJOB["Weekly Recommendations Job\nLLM-ranked (scope=recommendations,\nheuristic fallback) + get_trending_sources"]
        BACKFILLJOB["Insight Backfill Job\nRe-extracts via waterfall (scope=pipeline)\nfrom saved transcript; resumable cursor;\none bounded batch per invocation"]
        REFRESHJOB["LLM Model Refresh Job\nlist catalogs + probe each model;\nretire withdrawn, add working free ones"]
        RETRYJOB["Retry Failed Episodes Job\nReuses _process_episode (transcript-cache\nskip + exhaustion short-circuit);\nbounded batch, stops early if exhausted again;\nget_episodes_for_retry() atomically claims rows\n(bumps retry_after) so a concurrent caller can't\ndouble-process the same episode"]
    end

    subgraph STORE["🗄️ Supabase PostgreSQL"]
        SOURCES[("sources\nis_public, user_id")]
        EPISODES[("episodes\nstatus: done/pending")]
        TRANSCRIPTS[("transcripts")]
        INSIGHTS[("insights\ndate, domain, source_id")]
        EPQUEUE[("episode_queue\nepisode_id, status\ndone·failed·pending")]
        VIEWS[("insight_views\ninsight_id, user_id")]
        REACTIONS[("insight_reactions\ninsight_id, user_id, type")]
        BOOKMARKS[("insight_bookmarks\ninsight_id, user_id")]
        COMMENTS[("insight_comments\ninsight_id, user_id, body")]
        CREACTIONS[("comment_reactions\ncomment_id, user_id, type")]
        PROFILES[("user_profiles\nis_admin, digest_enabled\nweekly_recommendations_enabled\ndigest_hour, digest_domains[]\ndigest_frequency, digest_day_of_week\nlast_visited_at")]
        SUBS[("user_subscriptions\nuser_id → source_id")]
        AUTHUSERS[("auth.users\nSupabase Auth")]
        LLMCONFIG[("llm_provider_config\nscope, provider_key,\nenabled, priority")]
        LLMCATALOG[("llm_model_catalog\nprovider, model_id,\nstatus, source, health")]
        BACKFILLJOBS[("backfill_jobs\nstatus, total/processed/\nsucceeded/failed_items,\ncursor_created_at, cursor_insight_id")]
        BACKFILLFAILS[("backfill_failures\njob_id, insight_id,\nepisode_id, error_msg")]
        DICT[("dictionary_entries\nword, pos, definition,\nexamples[], synonyms[]\nseeded from WordNet")]
        EPNOTES[("episode_notes\nepisode_id, user_id, body,\ncreated_at, updated_at")]
    end

    subgraph AUTH["🔐 Supabase Auth"]
        JWT["JWT + SSR Cookies\n(@supabase/ssr)"]
        RLS["Row Level Security\nsources · user_profiles\nuser_subscriptions"]
    end

    subgraph REALTIME["⚡ Supabase Realtime"]
        RT["postgres_changes WebSocket\nINSERT on insights table\nINSERT/UPDATE on episode_queue\nINSERT/DELETE on user_profiles (admin only, migration 016)"]
    end

    subgraph DASH["🌐 Next.js 15 Dashboard — Vercel"]
        MW["middleware.ts\nSession refresh · API guard"]
        LAYOUT["layout.tsx (async)\ngetUser() + getDisplayName()"]
        DPAGE["dashboard/page.tsx\nPersonalized or public preview\n+ PDF/Excel/Word export button"]
        PPAGE["podcasts/page.tsx\nCatalog + subscribe toggles"]
        PROF["profile/page.tsx\nDisplay name · digest + recommendations prefs\n· episode digest"]
        APAGE["analytics/page.tsx\nKPI cards · chart · top insights"]
        SPAGE["saved/page.tsx\nBookmarked insights list"]
        NPAGE["notes/page.tsx\nEpisode notes grouped by episode,\nmost-recently-active first"]
        ASKPAGE["ask/page.tsx + AskChat.tsx\nLLM Q&A chat UI — two modes:\nMy Podcasts (FTS, personalized suggestions)\nAsk About an Episode (podcast→episode picker,\nreads ?episode=<id> deep link)"]
        ONBOARD["onboarding/page.tsx\nDomain picker + subscribe wizard"]
        ADMINUSERS["admin/users/page.tsx\nAdmin-only — list/search users,\ngrant/revoke admin, toggle email digest\n& Weekly Recommendations, reset onboarding,\ncascade-delete user"]
        ADMINLLM["admin/llm-providers/page.tsx\nAdmin-only — toggle/reorder waterfall\nper feature (Pipeline, Ask AI, Recommendations)\n+ "Test providers" live health check"]
        ADMINTASK["admin/task-status/page.tsx\nAdmin-only — GitHub Actions runners\n(run now/cancel, polled) +\nFailed Episodes list (retry now)"]
        RECPAGE["recommendations/page.tsx\nOn-demand best-of-week insights\n+ trending podcasts, Refresh button"]
        REG["register/page.tsx"]
        LOGIN["login/page.tsx"]
        CACHE["unstable_cache\n1h TTL — public views only"]
    end

    subgraph APIROUTES["📡 API Routes"]
        ARAUTH["/api/auth/\nlogin · logout · register"]
        ARSRC["/api/sources\nPOST: authed users\nPATCH/DELETE: admin only"]
        ARSUBS["/api/subscriptions\nauthed users"]
        ARPROF["/api/profile\nauthed users"]
        ARDIG["/api/digest/send\nauthed users — send now:\ndigest (daily/weekly), recommendations\nor one episode"]
        ARDIGEPI["/api/digest/episodes\nRSS-aware episode list"]
        ARDIGPROC["/api/digest/process\ntriggers workflow_dispatch"]
        ARDIGSTAT["/api/digest/status\npoll for insights"]
        ARSEARCH["/api/podcasts/search\nproxies iTunes Search API"]
        ARREC["/api/recommendations/podcasts\nGET ?domains= → catalog + iTunes suggestions"]
        ARENG["/api/insights/[id]/engagement\nGET ?view=1 · /unread DELETE\n/react · /bookmark · /comments\n/api/comments/[id]\n/react · DELETE"]
        ARNOTES["/api/episodes/[id]/notes\nGET list · POST add note\n/api/episode-notes/[id]\nPATCH edit (debounced) · DELETE"]
        AREXP["/api/insights/export\nGET ?format=excel|word&date=\nauthed — download insights\n(PDF generated client-side via jsPDF)"]
        ARFTS["/api/insights/search\nGET ?q= ?domain= ?from= ?to=\nwebsearch FTS + filters"]
        ARASK["/api/ask\nPOST — LLM Q&A\nnamed-podcast lookup + FTS context\n14-slot waterfall: Gemini 3.5 Flash→Groq GPT-OSS 120B→Groq Qwen3.8→Cloudflare GPT-OSS→\nCohere A+→Mistral→Gemini Flash-Lite→Groq GPT-OSS 20B→Cloudflare GLM→3× OpenRouter free→Cerebras (last)\norder/enabled from llm_provider_config"]
        ARASKSUGGEST["/api/ask/suggestions\nGET — personalized suggested questions\nfrom subscriptions + last-7-days insights\n(templated, no LLM call)"]
        ARASKEPISODE["/api/ask/episode\nGET ?id= episode meta (picker/deep link)\nPOST { episodeId, question } — answers from\nthat episode's saved transcript directly,\nno insight required; scope=ask_ai waterfall"]
        ARADMINUSERS["/api/admin/users\nGET list (admin only)\n/[id] PATCH is_admin|reset_onboarding\n/[id] DELETE — auth.admin.deleteUser cascade\n/[id]/subscriptions GET catalog+subs · POST/DELETE sourceId"]
        ARADMINLLM["/api/admin/llm-providers\nGET providers by scope (admin only)\nPATCH scope, provider_key, enabled?, priority?\n/test POST — probe every slot (admin only)"]
        ARFAILEDEPS["/api/admin/failed-episodes\nGET episode_queue status='failed' rows\nPOST — workflow_dispatch retry now"]
        ARADMINWORKFLOWS["/api/admin/workflows\nGET every GH Actions workflow + latest run\nPOST { action: dispatch|cancel }"]
        ARRECOMMEND["/api/recommendations\nGET — on-demand LLM ranking (scope=recommendations)\n+ trending unsubscribed podcasts, authed"]
        ARREV["/api/revalidate\nPOST — bust public insight cache"]
        ARDIGPREV["/api/digest/preview\nGET ?type=digest|recommendations\nreturns email HTML (no email sent)"]
        ARDICT["/api/dictionary\nGET ?word= — direct retrieval,\nno LLM call; public, no auth"]
    end

    HCRON --> FANOUT
    WCRON --> RECJOB
    RECJOB --> INSIGHTS
    RECJOB --> SUBS
    RECJOB --> EMAIL
    RECJOB -.->|reads at run start, scope=recommendations| LLMCONFIG
    BCRON --> BACKFILLJOB
    BACKFILLJOB --> INSIGHTS
    BACKFILLJOB --> TRANSCRIPTS
    BACKFILLJOB -.->|reads at run start, scope=pipeline| LLMCONFIG
    BACKFILLJOB --> BACKFILLJOBS
    BACKFILLJOB --> BACKFILLFAILS
    RCRON --> RETRYJOB
    MCRON --> REFRESHJOB
    REFRESHJOB --> LLMCATALOG
    LLM -.->|retired out, discovered in| LLMCATALOG
    ARASK -.->|same catalog| LLMCATALOG
    ARADMINLLM -.-> LLMCATALOG
    RETRYJOB --> INSIGHTS
    RETRYJOB --> TRANSCRIPTS
    RETRYJOB -.->|fresh instance each run, scope=pipeline| LLMCONFIG
    RETRYJOB --> EPQUEUE
    CRON --> SRC
    SRC --> FETCH
    FETCH --> DEDUPE
    DEDUPE --> TXT
    TXT -->|no captions| AUDIO
    AUDIO --> WHISPER
    WHISPER --> LLM
    TXT --> LLM
    LLM --> INSIGHTS
    LLM --> EPISODES
    LLM --> TRANSCRIPTS
    FETCH --> SOURCES

    INSIGHTS --> FANOUT
    PROFILES --> FANOUT
    SUBS --> FANOUT
    FANOUT --> EMAIL

    AUTHUSERS --> PROFILES
    AUTHUSERS --> JWT
    JWT --> RLS
    RLS --> SOURCES
    RLS --> PROFILES
    RLS --> SUBS

    MW --> LAYOUT
    LAYOUT --> DPAGE
    LAYOUT --> PPAGE
    LAYOUT --> PROF
    LAYOUT --> APAGE
    LAYOUT --> SPAGE
    LAYOUT --> NPAGE
    LAYOUT --> ONBOARD
    LAYOUT --> ADMINUSERS
    LAYOUT --> ADMINLLM
    LAYOUT --> ADMINTASK
    LAYOUT --> RECPAGE
    LAYOUT --> REG
    LAYOUT --> LOGIN

    DPAGE --> CACHE
    CACHE --> INSIGHTS
    DPAGE --> SUBS

    PPAGE --> SOURCES
    PPAGE --> SUBS

    ARAUTH --> AUTHUSERS
    ARSRC --> SOURCES
    ARSUBS --> SUBS
    ARPROF --> PROFILES
    ARDIG --> INSIGHTS
    ARDIG --> EMAIL
    ARDIGEPI --> INSIGHTS
    ARDIGEPI -.->|RSS feed| SOURCES
    ARDIGPROC -.->|workflow_dispatch| CI
    ARDIGSTAT --> INSIGHTS
    ARREC --> SOURCES
    ARREC -.->|iTunes API| ARSEARCH
    ONBOARD --> ARREC
    ONBOARD --> ARSUBS
    ARSEARCH -.->|iTunes API| SOURCES
    ARENG --> VIEWS
    ARENG --> REACTIONS
    ARENG --> BOOKMARKS
    ARENG --> COMMENTS
    ARENG --> CREACTIONS
    SPAGE --> BOOKMARKS
    ARNOTES --> EPNOTES
    NPAGE --> EPNOTES
    ARFTS --> INSIGHTS
    ARASK --> INSIGHTS
    ARASK --> SUBS
    AREXP --> INSIGHTS
    APAGE --> INSIGHTS
    APAGE --> VIEWS
    APAGE --> SUBS
    ARDIGPREV --> INSIGHTS
    ARDIG -.->|recommendations type: LLM ranking| LLMCONFIG
    LLM -.->|POST after insights saved| ARREV
    ARREV -.->|revalidateTag insights| CACHE

    ADMINUSERS --> ARADMINUSERS
    ARADMINUSERS --> AUTHUSERS
    ARADMINUSERS --> PROFILES
    ARADMINUSERS --> SUBS
    ARADMINUSERS --> SOURCES
    PROFILES -.->|Realtime broadcast, migration 016| RT
    RT -.->|WebSocket push| ADMINUSERS

    ADMINLLM --> ARADMINLLM
    ARADMINLLM --> LLMCONFIG
    LLM -.->|reads at run start, scope=pipeline| LLMCONFIG
    ARASK -.->|reads per question, scope=ask_ai| LLMCONFIG

    ASKPAGE --> ARASKSUGGEST
    ARASKSUGGEST --> SUBS
    ARASKSUGGEST --> INSIGHTS
    ASKPAGE --> ARASKEPISODE
    ARASKEPISODE --> EPISODES
    ARASKEPISODE --> TRANSCRIPTS
    ARASKEPISODE --> SUBS
    ARASKEPISODE -.->|reads per question, scope=ask_ai| LLMCONFIG
    DPAGE -.->|"Ask AI" button on Insight Card, ?episode=id| ASKPAGE
    PROF -.->|"Ask AI about this episode" on Episode Digest picker, ?episode=id| ASKPAGE

    RECPAGE --> ARRECOMMEND
    ARRECOMMEND --> INSIGHTS
    ARRECOMMEND --> SOURCES
    ARRECOMMEND --> SUBS
    ARRECOMMEND -.->|reads per request, scope=recommendations, same JS-callable providers as ask_ai| LLMCONFIG

    ADMINTASK --> ARFAILEDEPS
    ARFAILEDEPS --> EPQUEUE
    ARFAILEDEPS -.->|workflow_dispatch retry_failed_episodes.yml| CI
    ADMINTASK --> ARADMINWORKFLOWS
    ARADMINWORKFLOWS -.->|list/dispatch/cancel via GitHub API| CI

    DPAGE -.->|double-click / toggle word on Insight Card| ARDICT
    ARDICT --> DICT

    LLM --> EPQUEUE
    INSIGHTS -.->|Realtime broadcast| RT
    EPQUEUE -.->|Realtime broadcast| RT
    RT -.->|WebSocket push| DASH
```

---

## Data Model

```mermaid
erDiagram
    auth_users {
        uuid id PK
        text email
        timestamptz email_confirmed_at
    }
    user_profiles {
        uuid user_id PK
        text display_name
        bool is_admin
        bool digest_enabled
        bool weekly_recommendations_enabled
        int  digest_hour
        text[] digest_domains
        text digest_frequency
        int  digest_day_of_week
        text digest_timezone
        timestamptz last_visited_at
    }
    user_subscriptions {
        uuid user_id PK
        text source_id PK
        bool enabled
    }
    sources {
        text id PK
        text name
        text url
        text source_type
        text domain
        bool enabled
        bool deleted
        bool is_public
        uuid user_id
        jsonb platform_links
        timestamptz backoff_until
        int fetch_error_count
        timestamptz platform_links_attempted_at
    }
    episodes {
        text id PK
        text source_id FK
        text title
        text title_en
        timestamptz published_at
        text status
    }
    transcripts {
        text episode_id PK
        text text
        text language
    }
    insights {
        text id PK
        text episode_id FK
        text source_id FK
        text domain
        text date
        text summary
        jsonb key_points
        jsonb key_quotes
        jsonb action_items
        jsonb tags
        tsvector search_vector
    }

    episode_queue {
        text episode_id PK
        text source_id
        text status
        text error_msg
        int retry_count
        timestamptz retry_after "backoff delay AND claim marker — see get_episodes_for_retry()"
        timestamptz updated_at
    }
    insight_views {
        bigint id PK
        text insight_id FK
        uuid user_id FK
        timestamptz viewed_at
    }
    insight_reactions {
        bigint id PK
        text insight_id FK
        uuid user_id FK
        text type
        timestamptz created_at
    }
    insight_bookmarks {
        bigint id PK
        text insight_id FK
        uuid user_id FK
        timestamptz created_at
    }
    user_groups {
        uuid id PK
        uuid user_id FK
        text name
        text color
        text base_domain
        timestamptz created_at
    }
    user_source_groups {
        uuid user_id PK
        text source_id PK
        uuid group_id FK
        text domain
    }
    episode_notes {
        bigint id PK
        text episode_id FK
        uuid user_id FK
        text body
        timestamptz created_at
        timestamptz updated_at
    }
    insight_comments {
        bigint id PK
        text insight_id FK
        uuid user_id FK
        text body
        timestamptz created_at
    }
    comment_reactions {
        bigint id PK
        bigint comment_id FK
        uuid user_id FK
        text type
        timestamptz created_at
    }
    llm_model_catalog {
        text provider PK
        text model_id PK
        text status
        text source
        int consecutive_failures
        timestamptz first_seen_at
        timestamptz last_checked_at
        timestamptz last_ok_at
        text last_error
        int latency_ms
    }
    llm_provider_config {
        text scope PK
        text provider_key PK
        bool enabled
        int  priority
        timestamptz updated_at
        uuid updated_by
    }
    backfill_jobs {
        uuid id PK
        text job_type
        text status
        int  total_items
        int  processed_items
        int  succeeded_items
        int  failed_items
        int  batch_size
        timestamptz cursor_created_at
        text cursor_insight_id
        timestamptz started_at
        timestamptz updated_at
        timestamptz completed_at
        text last_error
    }
    backfill_failures {
        bigint id PK
        uuid job_id FK
        text insight_id
        text episode_id
        text error_msg
        timestamptz failed_at
    }
    dictionary_entries {
        bigint id PK
        text word
        text pos
        text definition
        text[] examples
        text[] synonyms
    }

    auth_users ||--|| user_profiles : "has"
    auth_users ||--o{ user_subscriptions : "subscribes"
    sources ||--o{ user_subscriptions : "subscribed by"
    sources ||--o{ episodes : "has"
    episodes ||--o| transcripts : "has"
    episodes ||--o| insights : "has"
    episodes ||--o| episode_queue : "queued in"
    episodes ||--o{ episode_notes : "noted by"
    user_groups ||--o{ user_source_groups : "holds"
    sources ||--o{ user_source_groups : "grouped as"
    insights ||--o{ insight_views : "tracked by"
    insights ||--o{ insight_reactions : "reacted to"
    insights ||--o{ insight_bookmarks : "bookmarked by"
    insights ||--o{ insight_comments : "commented on"
    insight_comments ||--o{ comment_reactions : "reacted to"
    backfill_jobs ||--o{ backfill_failures : "logs"
```

---

## Provider Registry

Providers are resolved from environment variables at runtime — no code changes needed to switch backends:

| Env var | Options |
|---|---|
| `STORAGE_PROVIDER` | `sqlite` (dev) · `supabase` (prod) — controls content storage only; Supabase is always required for auth and engagement |
| `LLM_PROVIDER` | `gemini` · `groq` · `mistral` · `together` · `cohere` · `cerebras` · `ollama` · `waterfall` (chains every configured provider — see below) |
| `TRANSCRIPTION_PROVIDER` | `local_whisper` |
| `EMAIL_PROVIDER` | `console` (dev) · `gmail_smtp` (prod) |

### LLM Waterfall (`LLM_PROVIDER=waterfall`)

**Model catalog.** The curated ladder below is adjusted at build time by the `llm_model_catalog` table (migration 025), maintained daily by `worker/jobs/refresh_llm_models.py` using the rules in `model_catalog.py`: withdrawn models are dropped, newly discovered free models that pass a real request are appended as `<provider>_auto_<model>` slots (toggle/reorderable like any other) just before Cerebras. The dashboard applies the identical merge (`lib/llm-model-catalog.ts`). With no table the curated ladder is used unchanged, and the catalog can never empty the ladder. Cerebras keeps its own live discovery.

`worker/providers/llm/provider_registry.py` declares every provider *adapter* that exists in code (`PROVIDER_SLOTS`) — Gemini 3.5 Flash/Flash-Lite, Groq GPT-OSS 120B/20B + Qwen3.8 27B, Cloudflare GPT-OSS 120B + GLM 4.7 Flash, Cohere Command A+, Mistral Small + Ministral 14B, 3 OpenRouter free slots (including the `openrouter/free` router), and Cerebras. Every one of those is a fixed model string except **Cerebras** — declared last because since July 2026 it's a one-time $5 trial credit (card required, expires after 30 days, never auto-bills) rather than a free tier, so it only spends credit once every free provider is exhausted — whose catalog has changed shape before: `build_enabled_slots()` calls Cerebras's live `/v1/models` endpoint on each waterfall build and turns whatever it finds into slots (`_discover_cerebras_slots()`), so a model Cerebras adds later shows up as a new fallback automatically, no deploy needed. If that call fails for any reason (network, bad key, endpoint change) it falls back to `_CEREBRAS_FALLBACK_MODELS`, a one-entry hardcoded list (`gpt-oss-120b`, its Production-tier model) — so a Cerebras outage can't break every other provider's slot-building. The dashboard's `ask_ai`/`recommendations` side (`lib/llm-waterfall.ts`) stays on a single fixed Cerebras model rather than discovering live, since that runs per-request (would add latency/cost to every question) rather than once per pipeline run. Together AI was removed from the default ladder (no free tier any more; its adapter remains for `LLM_PROVIDER=together`). Free-tier lineups churn every few months — the ids were verified against each provider's live catalog and a real request on 2026-10-16 (Gemini 2.0/2.5, Groq's Llama 3.x and Cohere's `command-r` alias had all been retired, and a retired model just fails silently inside the waterfall), so re-verify periodically; a test enforces that every OpenRouter slot is `:free`, since a withdrawn `:free` slug can redirect to its paid version. Two adapter details matter for newer reasoning models: Cohere returns a `thinking` content block before the `text` block (the adapter reads only text blocks), and the dashboard's output cap is 2048 tokens because Gemini 3.x/Nemotron spend the budget on hidden reasoning. `build_enabled_slots(config)` resolves the full slot list against:

1. Whether the slot's env var (e.g. `OPENROUTER_API_KEY`) is actually set — Cloudflare slots need both `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
2. Admin-configured `enabled`/`priority` overrides in `llm_provider_config` (scope `pipeline`), editable at `/admin/llm-providers` without a deploy — note that auto-discovered Cerebras models only have a toggle row here if `/admin/llm-providers`' static mirror list happens to include that model's key; new models still work in the actual waterfall either way, just without an individual toggle until the mirror list is updated

`WaterfallLLM` (`waterfall.py`) then tries each enabled slot in priority order per chunk. On failure or quota exhaustion it falls through to the next — and marks that provider "sticky dead" for the rest of the run, so later chunks skip straight past it instead of re-trying (and re-failing) it every time; `all_dead` flips true once every slot has failed. Long transcripts are handled by `chunking.py`'s shared chunked map-reduce: split → per-chunk summarize → synthesize one structured insight.

The daily ingestion pipeline (`worker/jobs/pipeline.py`) serializes LLM extraction across its 4 concurrent episode workers (`_LLM_LOCK`) — transcript fetch/audio download stay parallel, but only one episode is ever inside its chunk map-reduce at a time, so a burst of concurrent requests can't trip a shared provider's per-minute rate limit and cascade "dead" onto unrelated episodes. Once `all_providers_dead` is true, `_process_episode()` returns a `"deferred"` status for every remaining episode without attempting any work and without counting against that episode's retry limit — it's picked up fresh whenever quota is next available, either by the next scheduled `daily_pipeline.yml` run or by `retry_failed_episodes.yml` (a dedicated recovery job on its own 4×/day schedule, building a fresh waterfall instance each time so a run that previously found every provider dead gets a real second chance rather than reusing exhausted state).

The dashboard's Ask AI chat (`/api/ask`) runs through `lib/llm-waterfall.ts`'s 14-slot `runWaterfall()` (the same ladder as the pipeline, minus live Cerebras discovery), configured the same way but under scope `ask_ai` — see [request-workflow.md](request-workflow.md) for its sequence diagram. `/api/ask/episode` (answering a question from one episode's saved transcript directly, rather than FTS-retrieved insight content) reuses this exact same `ask_ai`-scoped waterfall via `lib/llm-waterfall.ts`.

A third scope, `recommendations`, ranks the best insights from the past week (replacing a pure "sort by richness" heuristic with an actual LLM call). It has two call sites reading the *same* config rows: the worker's weekly job (`WaterfallLLMProvider(scope="recommendations")`, all 14 pipeline-style slots) and the dashboard's on-demand `/api/recommendations` refresh (`lib/llm-waterfall.ts`'s `runWaterfall("recommendations", prompt)` — the exact same function `ask_ai` uses, just a different scope name for config lookup). Both sides have the identical 14-slot reach (see above). Both fall back to the heuristic ranking if no provider is configured/available.
