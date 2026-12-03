"""
Keeps the waterfall's model list in step with what providers actually offer.

Pure logic plus the provider catalog listings; the scheduled job that drives it
is worker/jobs/refresh_llm_models.py, and the results live in the
llm_model_catalog table (migration 025). provider_registry.apply_catalog()
turns those rows into waterfall slots, and dashboard/lib/llm-model-catalog.ts
mirrors that merge for Ask AI / Recommendations — keep the two in step.

Safety rules, in order of importance:
  * Never add a model that could bill: OpenRouter candidates must be priced $0
    AND end in ":free". Other providers are used with free-tier keys; Gemini is
    further limited to Flash / Flash-Lite.
  * Never retire a model on a transient problem (429, 5xx, timeout) or an
    account/network problem (401/403). Only "this model is gone" or repeatedly
    unusable output counts, and only after several consecutive checks.
  * If a provider's catalog can't be listed, leave that provider untouched.
  * Cloudflare is health-checked only; its models are never auto-added.

Cerebras is deliberately absent: the registry already discovers it live.
"""

import re
from datetime import datetime, timedelta

import requests

GONE_AFTER = 2          # consecutive "model is gone" checks before retiring
BAD_OUTPUT_AFTER = 3    # consecutive unusable replies before retiring
MAX_AUTO_ACTIVE = 3     # auto-added models kept active per provider
MAX_NEW_PROBES = 4      # untried candidates probed per provider per run
RECHECK_RETIRED_DAYS = 7
# Quality floor for auto-adds: tiny models write poor summaries, and one that
# takes half a minute for a trivial prompt would stall a chunked extraction.
MIN_PARAMS_BILLION = 7
MAX_ADD_LATENCY_MS = 30_000
PROTECTED_MODELS = {"openrouter/free"}  # a router, not a model — never retired

PROVIDER_ENV = {
    "gemini": "GEMINI_API_KEY",
    "groq": "GROQ_API_KEY",
    "mistral": "MISTRAL_API_KEY",
    "cohere": "COHERE_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "cloudflare": "CLOUDFLARE_API_TOKEN",
}
# Further env vars a provider can't work without.
PROVIDER_EXTRA_ENV = {"cloudflare": ("CLOUDFLARE_ACCOUNT_ID",)}
PROVIDER_LABEL = {
    "gemini": "Gemini", "groq": "Groq", "mistral": "Mistral",
    "cohere": "Cohere", "openrouter": "OpenRouter", "cloudflare": "Cloudflare",
}

_TIMEOUT = 30


# ── Catalog listings ─────────────────────────────────────────────────────────

def _get(url: str, headers: dict | None = None) -> dict:
    resp = requests.get(url, headers=headers or {}, timeout=_TIMEOUT)
    resp.raise_for_status()
    return resp.json()


def list_models(provider: str, api_key: str) -> list[dict]:
    """Every model the provider currently lists, as {"id", ...extras}. Raises on failure."""
    bearer = {"Authorization": f"Bearer {api_key}"}
    if provider == "gemini":
        data = _get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
                    {"x-goog-api-key": api_key})
        return [{"id": m["name"].removeprefix("models/")} for m in data["models"]
                if "generateContent" in m.get("supportedGenerationMethods", [])]
    if provider == "groq":
        data = _get("https://api.groq.com/openai/v1/models", bearer)
        return [{"id": m["id"], "context": m.get("context_window"), "created": m.get("created")}
                for m in data["data"] if m.get("active", True)]
    if provider == "mistral":
        data = _get("https://api.mistral.ai/v1/models", bearer)
        return [{"id": m["id"]} for m in data["data"]]
    if provider == "cohere":
        data = _get("https://api.cohere.com/v1/models?endpoint=chat&page_size=200", bearer)
        return [{"id": m["name"], "context": m.get("context_length")} for m in data["models"]]
    if provider == "openrouter":
        data = _get("https://openrouter.ai/api/v1/models")
        out = []
        for m in data["data"]:
            price = m.get("pricing") or {}
            try:
                free = float(price.get("prompt", 1)) == 0 and float(price.get("completion", 1)) == 0
            except (TypeError, ValueError):
                free = False
            outputs = (m.get("architecture") or {}).get("output_modalities") or ["text"]
            out.append({"id": m["id"], "context": m.get("context_length"), "created": m.get("created"),
                        "free": free, "text_only_output": outputs == ["text"]})
        return out
    if provider == "cloudflare":
        # Health checks only: just the curated models are "listed", so a
        # withdrawn one is caught by its probe and nothing is ever auto-added
        # (some Workers AI models need a paid billing method).
        from worker.config import settings as s
        return [{"id": s.CLOUDFLARE_MODEL}, {"id": s.CLOUDFLARE_MODEL_2}]
    raise ValueError(f"Unknown provider {provider!r}")


# ── Candidate selection ──────────────────────────────────────────────────────

_GEMINI_RE = re.compile(r"^gemini-(\d+(?:\.\d+)?)-flash(-lite)?$")
_MISTRAL_RE = re.compile(r"^(mistral-(small|medium)|magistral-small|ministral-\d+b)-latest$")
_NOT_GENERAL = re.compile(
    r"whisper|tts|speech|audio|transcri|guard|safety|moderation|embed|rerank|ocr|image|vision|"
    r"-vl\b|translate|arabic|code|coder|reasoning|compound|orpheus|lyria|robotics|computer-use|preview",
    re.IGNORECASE,
)


def _too_small(model_id: str) -> bool:
    """True when the id advertises fewer than MIN_PARAMS_BILLION parameters (e.g. '-3b', '-1.7b')."""
    sizes = [float(x) for x in re.findall(r"(?<![a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])", model_id.lower())]
    return bool(sizes) and max(sizes) < MIN_PARAMS_BILLION


def select_candidates(provider: str, models: list[dict]) -> list[str]:
    """Models suitable for text summarisation on a free key, best first."""
    if provider == "cloudflare":
        return []  # curated only — see list_models
    models = [x for x in models if not _too_small(x["id"])]
    if provider == "gemini":
        hits = [(float(m.group(1)), 0 if m.group(2) else 1, m.group(0))
                for m in (_GEMINI_RE.match(x["id"]) for x in models) if m]
        return [i for _, _, i in sorted(hits, reverse=True)]
    if provider == "mistral":
        return sorted({x["id"] for x in models if _MISTRAL_RE.match(x["id"])})
    usable = [x for x in models if not _NOT_GENERAL.search(x["id"])]
    if provider == "groq":
        usable = [x for x in usable if (x.get("context") or 0) >= 8_000]
    elif provider == "cohere":
        usable = [x for x in usable if x["id"].startswith("command-")]
    elif provider == "openrouter":
        usable = [x for x in usable
                  if x.get("free") and x["id"].endswith(":free")
                  and x.get("text_only_output") and (x.get("context") or 0) >= 32_000]
    newest_first = sorted(usable, key=lambda x: (x.get("created") or 0, x.get("context") or 0), reverse=True)
    if provider == "cohere":  # no timestamps — newest release suffix (-MM-YYYY) first
        def release(x):
            m = re.search(r"-(\d{2})-(\d{4})$", x["id"])
            return (int(m.group(2)), int(m.group(1))) if m else (0, 0)
        newest_first = sorted(usable, key=release, reverse=True)
    return [x["id"] for x in newest_first]


# ── Probe result classification ──────────────────────────────────────────────

_GONE = re.compile(
    r"\b404\b|no longer available|does not exist|model_not_found|not found|decommission|"
    r"unavailable for free|was removed|has been removed|deprecated|no such model", re.IGNORECASE)
_AUTH = re.compile(r"\b401\b|\b403\b|unauthorized|access denied|invalid api key|permission", re.IGNORECASE)
_TRANSIENT = re.compile(
    r"\b429\b|\b5\d\d\b|rate.?limit|quota|exhausted|timed? ?out|timeout|deadline|overloaded|"
    r"high demand|connection", re.IGNORECASE)


def classify_error(message: str) -> str:
    """'gone' | 'auth' | 'transient' — anything unrecognised counts as transient."""
    if _TRANSIENT.search(message) and not re.search(r"\b404\b", message):
        return "transient"
    if _AUTH.search(message):
        return "auth"
    if _GONE.search(message):
        return "gone"
    return "transient"


def next_state(row: dict, outcome: str, now: datetime, detail: str = "") -> dict:
    """Apply one check result ('ok' | 'gone' | 'bad_output' | 'transient' | 'auth') to a catalog row."""
    new = dict(row)
    new["last_checked_at"] = now
    new["last_error"] = None if outcome == "ok" else detail[:300]
    if outcome == "ok":
        new.update(status="active", consecutive_failures=0, last_ok_at=now)
    elif outcome in ("gone", "bad_output"):
        failures = row.get("consecutive_failures", 0) + 1
        new["consecutive_failures"] = failures
        limit = GONE_AFTER if outcome == "gone" else BAD_OUTPUT_AFTER
        if failures >= limit and row["model_id"] not in PROTECTED_MODELS:
            new["status"] = "retired"
    return new


def due_for_recheck(row: dict, now: datetime) -> bool:
    """Active rows are checked every run; retired ones weekly, in case they come back."""
    if row.get("status") != "retired":
        return True
    last = row.get("last_checked_at")
    return last is None or now - last >= timedelta(days=RECHECK_RETIRED_DAYS)
