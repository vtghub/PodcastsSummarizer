"""Cloudflare Workers AI LLM provider — OpenAI-compatible REST endpoint.

Free allocation: 10,000 "Neurons" a day per account, reset at 00:00 UTC and
shared by every model. On the Workers Free plan requests simply fail once it
is used up; on Workers Paid the excess is BILLED, so keep this account on the
Free plan. Needs two settings: an API token (Workers AI Read + Edit) and the
account id, which is part of the URL. Terms checked 2026-12-02:
https://developers.cloudflare.com/workers-ai/platform/pricing/
"""

import hashlib
import textwrap
import time
from datetime import datetime, timezone

import requests

from worker.core.interfaces import Episode, Insight, LLMProvider, Transcript
from worker.config.settings import CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN
from worker.providers.llm.prompts import EXTRACTION_PROMPT
from worker.providers.llm.text_utils import parse_json_response
from worker.providers.llm.chunking import chunked_extract

# Both models on the ladder have ~128k-token context windows, so chunks can be
# larger than for the tighter free tiers — fewer calls, fewer output neurons.
_MAX_TRANSCRIPT_CHARS = 48_000
_CHUNK_TARGET_CHARS = 36_000
# These are reasoning models: hidden thinking counts against this ceiling.
_MAX_OUTPUT_TOKENS = 4096
_RETRY_DELAYS = [4, 16, 64]  # seconds; only for transient rate-limit errors


class CloudflareLLMProvider(LLMProvider):

    def __init__(self, model: str):
        if not CLOUDFLARE_API_TOKEN:
            raise ValueError("CLOUDFLARE_API_TOKEN is not set. Add it to your .env file.")
        if not CLOUDFLARE_ACCOUNT_ID:
            raise ValueError("CLOUDFLARE_ACCOUNT_ID is not set. Add it to your .env file.")
        self._model = model

    def extract_insights(self, episode: Episode, transcript: Transcript, domain: str) -> Insight:
        if len(transcript.text) > _MAX_TRANSCRIPT_CHARS:
            data = chunked_extract(
                self._generate_text, parse_json_response, episode, domain,
                transcript.text, _CHUNK_TARGET_CHARS, log_prefix=f"    [Cloudflare/{self._model}]",
            )
        else:
            prompt = textwrap.dedent(EXTRACTION_PROMPT).format(
                title=episode.title,
                domain=domain,
                description=episode.description[:500],
                transcript=transcript.text,
            )
            data = parse_json_response(self._generate_text(prompt))

        insight_id = hashlib.md5(f"{episode.id}:{datetime.now(timezone.utc).isoformat()}".encode()).hexdigest()
        date_str = episode.published_at.strftime("%Y-%m-%d")

        return Insight(
            id=insight_id,
            episode_id=episode.id,
            source_id=episode.source_id,
            domain=domain,
            date=date_str,
            summary=data.get("summary", ""),
            key_points=data.get("key_points", []),
            key_quotes=data.get("key_quotes", []),
            action_items=data.get("action_items", []),
            tags=data.get("tags", []),
            title_en=data.get("title_en", ""),
        )

    def _generate_text(self, prompt: str) -> str:
        """Call Workers AI with retry-on-transient-error, returning raw response text."""
        url = f"https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1/chat/completions"
        last_exc: Exception | None = None
        for attempt, delay in enumerate([0] + _RETRY_DELAYS):
            if delay:
                print(f"    [Cloudflare/{self._model}] retry {attempt}/{len(_RETRY_DELAYS)} in {delay}s…")
                time.sleep(delay)
            try:
                response = requests.post(
                    url,
                    headers={"Authorization": f"Bearer {CLOUDFLARE_API_TOKEN}", "Content-Type": "application/json"},
                    json={
                        "model": self._model,
                        "messages": [{"role": "user", "content": prompt}],
                        "max_tokens": _MAX_OUTPUT_TOKENS,
                        "temperature": 0.3,
                    },
                    timeout=120,
                )
                if not response.ok:
                    body = response.text
                    error = RuntimeError(f"Cloudflare/{self._model} {response.status_code}: {body[:300]}")
                    # A spent daily allocation won't come back within a retry.
                    if response.status_code == 429 and not any(w in body.lower() for w in ("neuron", "daily")):
                        last_exc = error
                        continue
                    raise error
                content = response.json()["choices"][0]["message"].get("content")
                return (content or "").strip()
            except requests.RequestException as e:
                last_exc = e
                continue
        raise last_exc  # type: ignore[misc]
