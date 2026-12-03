import { redirect } from "next/navigation";
import { getUser } from "@/lib/auth";
import { getSupabaseClient } from "@/lib/supabase";
import { getUserSubscriptions, getPublicSourcesAsync } from "@/lib/db";
import ProfileForm from "@/components/ProfileForm";
import SignOutButton from "@/components/SignOutButton";
import EpisodeDigestPicker from "@/components/EpisodeDigestPicker";

export default async function ProfilePage() {
  const user = await getUser();
  if (!user) redirect("/login?from=/profile");

  const sb = getSupabaseClient();
  const [{ data: profile }, subscribedIds, allSources] = await Promise.all([
    sb.from("user_profiles")
      .select("display_name, digest_enabled, weekly_recommendations_enabled, digest_hour, digest_domains, digest_frequency, digest_day_of_week, digest_timezone")
      .eq("user_id", user.id)
      .single(),
    getUserSubscriptions(user.id),
    getPublicSourcesAsync(),
  ]);

  const subscribedSources = allSources.filter((s) => subscribedIds.includes(s.id));

  return (
    <div className="max-w-5xl mx-auto">
      {/* Header */}
      <div className="flex items-start justify-between gap-4 mb-8">
        <div>
          <h1 className="text-2xl font-bold tracking-tight mb-1" style={{ color: "var(--txt-1)" }}>Profile</h1>
          <p className="text-sm" style={{ color: "var(--txt-4)" }}>{user.email}</p>
        </div>
        <SignOutButton />
      </div>

      <ProfileForm
        initialDisplayName={profile?.display_name ?? ""}
        initialDigestEnabled={profile?.digest_enabled ?? true}
        initialWeeklyRecommendationsEnabled={(profile as { weekly_recommendations_enabled?: boolean })?.weekly_recommendations_enabled ?? true}
        initialDigestHour={profile?.digest_hour ?? 19}
        initialDigestDomains={(profile as { digest_domains?: string[] | null })?.digest_domains ?? null}
        initialDigestFrequency={((profile as { digest_frequency?: string })?.digest_frequency ?? "daily") as "daily" | "weekly"}
        initialDigestDayOfWeek={(profile as { digest_day_of_week?: number })?.digest_day_of_week ?? 0}
        initialDigestTimezone={(profile as { digest_timezone?: string })?.digest_timezone ?? "America/New_York"}
        episodeDigest={
          <section
            className="rounded-2xl border overflow-hidden"
            style={{ background: "var(--bg-surface)", borderColor: "var(--bdr)", boxShadow: "var(--shadow-card)" }}
          >
            <div className="px-5 py-4 border-b" style={{ borderColor: "var(--bdr)", background: "var(--bg-elevated)" }}>
              <h2 className="text-sm font-semibold" style={{ color: "var(--txt-1)" }}>Episode Digest</h2>
              <p className="text-xs mt-0.5" style={{ color: "var(--txt-4)" }}>Email yourself one specific episode.</p>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm" style={{ color: "var(--txt-3)" }}>
                Episodes marked ✓ send instantly; unprocessed episodes (○) are queued for analysis first.
              </p>
              {subscribedSources.length === 0 ? (
                <p className="text-sm" style={{ color: "var(--txt-4)" }}>
                  Subscribe to podcasts on the{" "}
                  <a href="/podcasts" style={{ color: "var(--acc)" }}>My Podcasts</a> page first.
                </p>
              ) : (
                <EpisodeDigestPicker subscribedSources={subscribedSources} />
              )}
            </div>
          </section>
        }
      />
    </div>
  );
}
