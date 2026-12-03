"""
Scheduled job (.github/workflows/refresh_llm_models.yml): checks every model
the waterfall uses against its provider's live catalog with a real
extraction-style request, retires the ones that are gone, and adds new free
models that pass. Rules live in worker/providers/llm/model_catalog.py.

    python -m worker.jobs.refresh_llm_models [--dry-run]
"""

import argparse
import os
import sys
import threading
import time
from datetime import datetime, timezone

from worker.core.registry import get_storage_provider
from worker.providers.llm import model_catalog as mc
from worker.providers.llm.provider_registry import PROVIDER_SLOTS, build_model
from worker.providers.llm.text_utils import parse_json_response

PROBE_PROMPT = (
    "Return ONLY valid JSON with keys: summary (string, 2 sentences), key_points (array of 3 strings). "
    "No prose, no markdown fences.\n\nTranscript:\nA biotech investor explains that clinical data, not "
    "revenue, drives value. The firm accepts a 40 to 50 percent failure rate so winners must cover losers, "
    "pairs experienced CEOs with new science, and prefers milestone-based tranches."
)


def _disable_retries() -> None:
    """A probe wants one honest answer, not minutes of backoff."""
    import importlib
    for name in ("gemini_llm", "groq_llm", "mistral_llm", "cohere_llm", "openrouter_llm", "cloudflare_llm"):
        importlib.import_module(f"worker.providers.llm.{name}")._RETRY_DELAYS = []


PROBE_TIMEOUT_S = 60


def _generate_with_timeout(provider: str, model: str, timeout_s: float) -> str:
    """Some SDK calls hang far past any useful limit; a daemon thread lets the job move on."""
    result: dict = {}

    def call():
        try:
            result["text"] = build_model(provider, model)._generate_text(PROBE_PROMPT)
        except BaseException as e:  # noqa: BLE001 — re-raised on the caller's thread
            result["error"] = e

    worker = threading.Thread(target=call, daemon=True)
    worker.start()
    worker.join(timeout_s)
    if worker.is_alive():
        raise TimeoutError(f"timed out after {timeout_s:.0f}s")
    if "error" in result:
        raise result["error"]
    return result["text"]


def probe(provider: str, model: str, timeout_s: float = PROBE_TIMEOUT_S) -> tuple[str, str, int]:
    """Returns (outcome, detail, latency_ms)."""
    started = time.time()
    try:
        text = _generate_with_timeout(provider, model, timeout_s)
    except Exception as e:  # noqa: BLE001 — every failure mode gets classified
        message = " ".join(str(e).split())
        return mc.classify_error(message), message, int((time.time() - started) * 1000)
    latency = int((time.time() - started) * 1000)
    try:
        if not parse_json_response(text).get("summary"):
            return "bad_output", "reply had no summary", latency
    except ValueError:
        return "bad_output", f"reply was not JSON: {text[:80]!r}", latency
    return "ok", "", latency


def refresh_provider(provider: str, api_key: str, rows: list[dict], now: datetime,
                     probe_fn=probe, list_fn=mc.list_models) -> tuple[list[dict], list[str]]:
    """Returns (rows to save, human-readable change lines) for one provider."""
    try:
        listed = list_fn(provider, api_key)
    except Exception as e:  # noqa: BLE001
        return [], [f"{provider}: could not list models, left unchanged ({str(e)[:120]})"]
    if not listed:
        return [], [f"{provider}: catalog came back empty, left unchanged"]

    listed_ids = {m["id"] for m in listed}
    known = {r["model_id"]: r for r in rows if r["provider"] == provider}
    for slot in PROVIDER_SLOTS:
        if slot.provider == provider and slot.model not in known:
            known[slot.model] = {"provider": provider, "model_id": slot.model, "status": "active",
                                 "source": "seed", "consecutive_failures": 0}

    updates: list[dict] = []
    changes: list[str] = []

    def check(row: dict) -> dict:
        model = row["model_id"]
        print(f"  checking {provider}/{model}", flush=True)
        if model not in listed_ids and model not in mc.PROTECTED_MODELS:
            outcome, detail, latency = "gone", "not in the provider's model list", None
        else:
            outcome, detail, latency = probe_fn(provider, model)
        new = mc.next_state(row, outcome, now, detail)
        new["latency_ms"] = latency
        if new["status"] != row.get("status"):
            changes.append(f"{provider}: {model} {'RETIRED' if new['status'] == 'retired' else 'RESTORED'}"
                           + (f" — {detail[:120]}" if detail else ""))
        elif outcome != "ok":
            changes.append(f"{provider}: {model} {outcome} (strike {new.get('consecutive_failures', 0)}) — {detail[:120]}")
        return new

    for row in known.values():
        if mc.due_for_recheck(row, now):
            updates.append(check(row))

    state = {**known, **{u["model_id"]: u for u in updates}}
    auto_active = sum(1 for r in state.values() if r.get("source") == "discovered" and r["status"] == "active")
    probed = 0
    for model in mc.select_candidates(provider, listed):
        if auto_active >= mc.MAX_AUTO_ACTIVE or probed >= mc.MAX_NEW_PROBES:
            break
        if model in state:
            continue
        probed += 1
        print(f"  trying new {provider}/{model}", flush=True)
        outcome, detail, latency = probe_fn(provider, model)
        if outcome in ("transient", "auth"):
            continue  # unknown either way — try again next run
        if outcome == "ok" and latency is not None and latency > mc.MAX_ADD_LATENCY_MS:
            outcome, detail = "bad_output", f"too slow ({latency} ms)"
        ok = outcome == "ok"
        updates.append({"provider": provider, "model_id": model, "source": "discovered",
                        "status": "active" if ok else "retired",
                        "consecutive_failures": 0 if ok else 1,
                        "last_checked_at": now, "last_ok_at": now if ok else None,
                        "last_error": None if ok else detail[:300], "latency_ms": latency})
        if ok:
            auto_active += 1
            changes.append(f"{provider}: {model} ADDED ({latency} ms)")
    return updates, changes


def run(dry_run: bool = False) -> int:
    storage = get_storage_provider()
    rows = storage.get_llm_model_catalog()
    if rows is None:
        print("::warning::llm_model_catalog is unavailable (apply migration 025) — nothing to do")
        return 0

    _disable_retries()
    now = datetime.now(timezone.utc)
    all_updates: list[dict] = []
    all_changes: list[str] = []
    checked = []
    for provider, env_var in mc.PROVIDER_ENV.items():
        needed = (env_var, *mc.PROVIDER_EXTRA_ENV.get(provider, ()))
        missing = [v for v in needed if not os.getenv(v)]
        if missing:
            all_changes.append(f"{provider}: skipped, {', '.join(missing)} not set")
            continue
        key = os.getenv(env_var)
        updates, changes = refresh_provider(provider, key, rows, now)
        checked.append(provider)
        all_updates += updates
        all_changes += changes

    if not dry_run:
        for row in all_updates:
            storage.upsert_llm_model(row)

    merged = {(r["provider"], r["model_id"]): r for r in [*rows, *all_updates]}
    healthy = sorted(f"{r['provider']}/{r['model_id']}" for r in all_updates if r.get("last_ok_at") == now)
    report = [f"## LLM model refresh{' (dry run)' if dry_run else ''}",
              f"{len(healthy)} model(s) answered correctly; "
              f"{sum(1 for r in merged.values() if r['status'] == 'retired')} retired.", "",
              "### Changes", *([f"- {c}" for c in all_changes] or ["- none"]), "",
              "### Working now", *[f"- {h}" for h in healthy]]
    print("\n".join(report))
    summary = os.getenv("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write("\n".join(report) + "\n")

    if checked and not healthy:
        print("::error::no model on any provider answered correctly — check keys and network")
        return 1
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="Check and report, but save nothing")
    sys.exit(run(dry_run=parser.parse_args().dry_run))
