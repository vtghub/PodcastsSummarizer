import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabaseClient: vi.fn() }));

import { applyCatalog, autoSlotKey, envPresent, SLOT_MODELS, type CatalogRow } from "@/lib/llm-model-catalog";

const slots = [...Object.keys(SLOT_MODELS), "cerebras"].map((key) => ({ key }));
const run = (rows: CatalogRow[]) => applyCatalog(slots, (s) => s.key, rows, (_r, key) => ({ key })).map((s) => s.key);

describe("applyCatalog", () => {
  it("leaves the built-in ladder alone without a catalog", () => {
    expect(run([])).toEqual(slots.map((s) => s.key));
  });

  it("drops retired models and adds discovered ones before Cerebras", () => {
    const keys = run([
      { provider: "openrouter", model_id: SLOT_MODELS.openrouter_laguna_s.model, status: "retired", source: "seed" },
      { provider: "openrouter", model_id: "x/new:free", status: "active", source: "discovered" },
      { provider: "groq", model_id: "rejected", status: "retired", source: "discovered" },
    ]);
    expect(keys).not.toContain("openrouter_laguna_s");
    expect(keys).not.toContain(autoSlotKey("groq", "rejected"));
    expect(keys.slice(-2)).toEqual(["openrouter_auto_x_new_free", "cerebras"]);
  });

  it("builds the same slot keys as the Python worker", () => {
    expect(autoSlotKey("openrouter", "x/new:free")).toBe("openrouter_auto_x_new_free");
  });
});

describe("envPresent", () => {
  it("needs the Cloudflare account id as well as the token", () => {
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "t");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    expect(envPresent("CLOUDFLARE_API_TOKEN")).toBe(false);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "a");
    expect(envPresent("CLOUDFLARE_API_TOKEN")).toBe(true);
    vi.unstubAllEnvs();
  });
});
