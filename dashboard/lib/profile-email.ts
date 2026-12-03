import { getAvailableDates, getInsightsByDate, type Insight } from "@/lib/db";
import { getSupabaseClient } from "@/lib/supabase";
import { buildDailyDigest, buildRecommendationsEmail, buildWeeklyDigest, type EmailContent } from "@/lib/email";
import { computeWeeklyRecommendations } from "@/lib/recommendations";
import { DOMAINS } from "@/lib/domain-colors";

// Content behind the Profile page's "Send now" and "Preview" buttons.

export type EmailKind = "digest" | "recommendations";

/** What the form currently shows; anything omitted falls back to the saved profile. */
export interface DigestOptions {
  frequency?: string | null;
  /** Comma-separated; empty or omitted means the saved filter. "all" clears it. */
  domains?: string | null;
  timezone?: string | null;
}

export type ProfileEmail =
  | { ok: true; content: EmailContent; summary: string }
  | { ok: false; error: string };

/** Today as YYYY-MM-DD in `timezone` (UTC if the zone is unknown). */
export function localDate(timezone: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** The 7 complete days before `today`, newest first — same window as the worker. */
export function previousWeek(today: string): string[] {
  const end = Date.parse(`${today}T00:00:00Z`);
  return [1, 2, 3, 4, 5, 6, 7].map((n) => new Date(end - n * 86_400_000).toISOString().slice(0, 10));
}

function groupByDomain(insights: Insight[], domains: string[] | null) {
  const byDomain: Record<string, Insight[]> = {};
  for (const ins of insights) {
    if (!domains || domains.includes(ins.domain)) (byDomain[ins.domain] ??= []).push(ins);
  }
  return byDomain;
}

async function buildDigest(userId: string, options: DigestOptions, appUrl: string): Promise<ProfileEmail> {
  const { data } = await getSupabaseClient()
    .from("user_profiles")
    .select("digest_frequency, digest_domains, digest_timezone")
    .eq("user_id", userId)
    .maybeSingle();
  const saved = data as { digest_frequency?: string; digest_domains?: string[] | null; digest_timezone?: string } | null;

  const frequency = options.frequency || saved?.digest_frequency || "daily";
  const chosen = options.domains?.split(",").filter((d) => DOMAINS.includes(d));
  const domains = options.domains === "all" ? null : chosen?.length ? chosen : saved?.digest_domains ?? null;

  let dates: string[];
  if (frequency === "weekly") {
    dates = previousWeek(localDate(options.timezone || saved?.digest_timezone || "America/New_York"));
  } else {
    // Send-now shows the most recent day that has anything, so it is never empty first thing in the morning.
    dates = (await getAvailableDates(userId)).slice(0, 1);
  }
  const insights = (await Promise.all(dates.map((d) => getInsightsByDate(d, userId)))).flat();
  const byDomain = groupByDomain(insights, domains);
  const count = Object.values(byDomain).reduce((n, group) => n + group.length, 0);
  const period = frequency === "weekly" ? `${dates[dates.length - 1]} to ${dates[0]}` : dates[0];
  if (!count) {
    return {
      ok: false,
      error: frequency === "weekly"
        ? `No insights for your subscriptions and domains from ${period}`
        : "No insights for your subscriptions and domains",
    };
  }
  const content = frequency === "weekly"
    ? buildWeeklyDigest(period, byDomain, appUrl)
    : buildDailyDigest(period, byDomain);
  return { ok: true, content, summary: `${count} insight${count === 1 ? "" : "s"} from ${period}` };
}

async function buildRecommendations(userId: string): Promise<ProfileEmail> {
  const { subscribed, topInsights, recommendedSources } = await computeWeeklyRecommendations(userId);
  if (!subscribed) return { ok: false, error: "Subscribe to some podcasts first" };
  if (!topInsights.length && !recommendedSources.length) {
    return { ok: false, error: "Nothing to recommend from the past week" };
  }
  const content = buildRecommendationsEmail(localDate("UTC"), topInsights, recommendedSources);
  return {
    ok: true,
    content,
    summary: `${topInsights.length} top insight${topInsights.length === 1 ? "" : "s"}, ${recommendedSources.length} podcast suggestion${recommendedSources.length === 1 ? "" : "s"}`,
  };
}

export function buildProfileEmail(
  userId: string,
  kind: EmailKind,
  options: DigestOptions,
  appUrl: string,
): Promise<ProfileEmail> {
  return kind === "recommendations" ? buildRecommendations(userId) : buildDigest(userId, options, appUrl);
}

/** Base URL for links in emails: configured site URL, else the host serving this request. */
export function appUrlFor(req: Request): string {
  return (process.env.NEXT_PUBLIC_SITE_URL || new URL(req.url).origin).replace(/\/$/, "");
}
