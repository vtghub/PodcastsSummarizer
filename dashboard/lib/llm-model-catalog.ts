import { getSupabaseClient } from "@/lib/supabase";

// Mirrors apply_catalog() / auto_slot_key() in
// worker/providers/llm/provider_registry.py — keep the two in step. Rows are
// maintained daily by worker/jobs/refresh_llm_models.py (migration 025).

export type CatalogProvider = "gemini" | "groq" | "mistral" | "cohere" | "openrouter" | "cloudflare";

export interface CatalogRow {
  provider: CatalogProvider;
  model_id: string;
  status: "active" | "retired";
  source: "seed" | "discovered";
}

export const PROVIDER_ENV: Record<CatalogProvider, string> = {
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  cohere: "COHERE_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  cloudflare: "CLOUDFLARE_API_TOKEN",
};

/** Env vars needed on top of the key (Cloudflare's account id is part of its URL). */
const EXTRA_ENV: Record<string, string[]> = {
  CLOUDFLARE_API_TOKEN: ["CLOUDFLARE_ACCOUNT_ID"],
};

/** True when `envVar`, and anything it can't work without, is set in this environment. */
export function envPresent(envVar: string): boolean {
  return [envVar, ...(EXTRA_ENV[envVar] ?? [])].every((v) => Boolean(process.env[v]));
}

const PROVIDER_LABEL: Record<CatalogProvider, string> = {
  gemini: "Gemini", groq: "Groq", mistral: "Mistral", cohere: "Cohere", openrouter: "OpenRouter", cloudflare: "Cloudflare",
};

/** The model each built-in slot calls (same ids as the worker's settings defaults). */
export const SLOT_MODELS: Record<string, { provider: CatalogProvider; model: string }> = {
  gemini:                    { provider: "gemini",     model: "gemini-3.5-flash" },
  groq_gpt_oss_120b:         { provider: "groq",       model: "openai/gpt-oss-120b" },
  groq_qwen_27b:             { provider: "groq",       model: "qwen/qwen3.8-27b" },
  cohere:                    { provider: "cohere",     model: "command-a-plus-05-2026" },
  mistral:                   { provider: "mistral",    model: "mistral-small-latest" },
  mistral_ministral:         { provider: "mistral",    model: "ministral-14b-latest" },
  gemini_flash_lite:         { provider: "gemini",     model: "gemini-3.5-flash-lite" },
  groq_gpt_oss_20b:          { provider: "groq",       model: "openai/gpt-oss-20b" },
  openrouter_laguna_s:       { provider: "openrouter", model: "poolside/laguna-s-2.1:free" },
  openrouter_nemotron_super: { provider: "openrouter", model: "nvidia/nemotron-3-super-120b-a12b:free" },
  openrouter_free:           { provider: "openrouter", model: "openrouter/free" },
  cloudflare_gpt_oss_120b:   { provider: "cloudflare", model: "@cf/openai/gpt-oss-120b" },
  cloudflare_glm_flash:      { provider: "cloudflare", model: "@cf/zai-org/glm-4.7-flash" },
};

export function autoSlotKey(provider: string, model: string): string {
  return `${provider}_auto_` + model.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

export function autoDisplayName(row: CatalogRow): string {
  return `${PROVIDER_LABEL[row.provider]} — ${row.model_id} (auto-added)`;
}

/**
 * Drops slots whose model was retired and adds discovered working ones just
 * before Cerebras. Never returns an empty list.
 */
export function applyCatalog<T>(
  slots: T[],
  keyOf: (slot: T) => string,
  rows: CatalogRow[],
  make: (row: CatalogRow, key: string) => T
): T[] {
  if (!rows.length) return slots;
  const pair = (provider: string, model: string) => `${provider}\u0000${model}`;
  const retired = new Set(rows.filter((r) => r.status === "retired").map((r) => pair(r.provider, r.model_id)));
  const builtIn = new Set(Object.values(SLOT_MODELS).map((m) => pair(m.provider, m.model)));
  const kept = slots.filter((s) => {
    const m = SLOT_MODELS[keyOf(s)];
    return !m || !retired.has(pair(m.provider, m.model));
  });
  const added = rows
    .filter((r) => r.status === "active" && r.source === "discovered" && PROVIDER_ENV[r.provider])
    .filter((r) => !builtIn.has(pair(r.provider, r.model_id)))
    .sort((a, b) => pair(a.provider, a.model_id).localeCompare(pair(b.provider, b.model_id)))
    .map((r) => make(r, autoSlotKey(r.provider, r.model_id)));
  if (!kept.length && !added.length) return slots;
  const at = kept.findIndex((s) => keyOf(s).startsWith("cerebras"));
  const cut = at === -1 ? kept.length : at;
  return [...kept.slice(0, cut), ...added, ...kept.slice(cut)];
}

/** Empty when the table is missing or unreachable — callers then use the built-in ladder. */
export async function loadModelCatalog(): Promise<CatalogRow[]> {
  try {
    const { data, error } = await getSupabaseClient()
      .from("llm_model_catalog")
      .select("provider, model_id, status, source");
    return error || !data ? [] : (data as CatalogRow[]);
  } catch {
    return [];
  }
}
