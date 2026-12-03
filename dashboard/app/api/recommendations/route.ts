import { NextResponse } from "next/server";
import { getUserId } from "@/lib/auth";
import { computeWeeklyRecommendations } from "@/lib/recommendations";

/**
 * On-demand counterpart to the worker's weekly_recommendations job — computes
 * the same two sections (best-of-week insights, trending unsubscribed
 * podcasts) live, so a user can refresh their recommendations without
 * waiting for Sunday's email. Ranking reads llm_provider_config scope=
 * 'recommendations', same as the weekly job, but can only call the 5
 * providers this file has JS callers for (see lib/llm-waterfall.ts) — any
 * OpenRouter slots enabled there apply only to the pre-computed weekly email.
 */
export async function GET() {
  const userId = await getUserId();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let result;
  try {
    result = await computeWeeklyRecommendations(userId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
  const { subscribed, topInsights, recommendedSources, model } = result;
  if (!subscribed) {
    return NextResponse.json({
      topInsights: [],
      recommendedSources: [],
      message: "Subscribe to some podcasts to get personalized recommendations.",
    });
  }

  const citations = topInsights.map((i, idx) => ({
    index: idx + 1,
    id: i.id,
    date: i.date,
    domain: i.domain,
    source_name: i.sources?.name ?? "",
    episode_title: i.episodes?.title_en || i.episodes?.title || "",
    summary: i.summary,
  }));

  return NextResponse.json({ topInsights: citations, recommendedSources, model });
}
