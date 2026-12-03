import { describe, it, expect, vi, beforeEach } from "vitest";

const { getInsightsByDate, getAvailableDates, computeWeeklyRecommendations } = vi.hoisted(() => ({
  getInsightsByDate: vi.fn(), getAvailableDates: vi.fn(), computeWeeklyRecommendations: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ getInsightsByDate, getAvailableDates }));
vi.mock("@/lib/recommendations", () => ({ computeWeeklyRecommendations }));
vi.mock("@/lib/supabase", () => ({
  getSupabaseClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { digest_frequency: "daily" } }) }) }) }),
  }),
}));

import { buildProfileEmail, previousWeek } from "@/lib/profile-email";
import { teaser } from "@/lib/email";

const insight = (over: Record<string, unknown> = {}) => ({
  id: "i1", date: "2026-12-01", domain: "Technology & AI", summary: "Short <b>summary</b>.",
  key_points: ["SECRET POINT"], key_quotes: [], action_items: [], tags: [],
  source_name: "Pod", episode_title: "Ep", ...over,
});
const build = (kind: "digest" | "recommendations", options = {}) => buildProfileEmail("u1", kind, options, "https://app.example");

beforeEach(() => {
  vi.clearAllMocks();
  getAvailableDates.mockResolvedValue(["2026-12-01", "2026-11-30"]);
  getInsightsByDate.mockResolvedValue([insight()]);
});

describe("buildProfileEmail", () => {
  it("builds the daily digest from the latest day with full cards", async () => {
    const email = await build("digest");
    expect(getInsightsByDate).toHaveBeenCalledTimes(1);
    expect(email.ok && email.content.subject).toBe("Podcast Insights — 2026-12-01");
    expect(email.ok && email.content.html).toContain("SECRET POINT");
  });

  it("builds the weekly digest from seven days with excerpts and links", async () => {
    const email = await build("digest", { frequency: "weekly" });
    expect(getInsightsByDate).toHaveBeenCalledTimes(7);
    if (!email.ok) throw new Error(email.error);
    expect(email.content.subject).toContain("Weekly Digest");
    expect(email.content.html).toContain("https://app.example/insight/i1");
    expect(email.content.html).not.toContain("SECRET POINT");
    expect(email.content.html).not.toContain("<b>summary</b>");
  });

  it("applies the domain filter shown on the form", async () => {
    const email = await build("digest", { domains: "Health & Science" });
    expect(email.ok).toBe(false);
  });

  it("builds the recommendations email", async () => {
    computeWeeklyRecommendations.mockResolvedValue({
      subscribed: true, topInsights: [insight()], model: "m",
      recommendedSources: [{ id: "s", name: "New Pod", domain: "Other", insight_count: 2 }],
    });
    const email = await build("recommendations");
    if (!email.ok) throw new Error(email.error);
    expect(email.content.subject).toContain("Weekly Podcast Roundup");
    expect(email.content.html).toContain("New Pod");
    expect(getInsightsByDate).not.toHaveBeenCalled();
  });
});

describe("weekly helpers", () => {
  it("covers the seven days before today", () => {
    const days = previousWeek("2026-12-03");
    expect([days[0], days[6]]).toEqual(["2026-12-02", "2026-11-26"]);
  });

  it("keeps whole sentences in the excerpt", () => {
    expect(teaser(`First one. ${"Long filler sentence here. ".repeat(20)}`).length).toBeLessThanOrEqual(220);
  });
});
