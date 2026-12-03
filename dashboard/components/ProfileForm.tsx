"use client";

import { useState, useRef, useEffect, FormEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Check } from "lucide-react";
import { DOMAINS, getDomainColor } from "@/lib/domain-colors";
import SendDigestButton from "@/components/SendDigestButton";

const HOURS = Array.from({ length: 24 }, (_, i) => i);

// 0=Monday … 6=Sunday (Python weekday convention, matches the worker)
const DAYS_OF_WEEK = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

// Common IANA timezones grouped for the picker
const TIMEZONES: { label: string; value: string }[] = [
  { label: "Eastern Time (ET)",        value: "America/New_York" },
  { label: "Central Time (CT)",        value: "America/Chicago" },
  { label: "Mountain Time (MT)",       value: "America/Denver" },
  { label: "Pacific Time (PT)",        value: "America/Los_Angeles" },
  { label: "Alaska Time (AKT)",        value: "America/Anchorage" },
  { label: "Hawaii Time (HST)",        value: "Pacific/Honolulu" },
  { label: "UTC",                      value: "UTC" },
  { label: "London (GMT/BST)",         value: "Europe/London" },
  { label: "Paris / Berlin (CET)",     value: "Europe/Paris" },
  { label: "Dubai (GST)",              value: "Asia/Dubai" },
  { label: "India (IST)",              value: "Asia/Kolkata" },
  { label: "Singapore / HK (SGT)",     value: "Asia/Singapore" },
  { label: "Tokyo (JST)",              value: "Asia/Tokyo" },
  { label: "Sydney (AEST)",            value: "Australia/Sydney" },
];

function hourLabel(h: number, tz: string) {
  try {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setHours(h);
    return d.toLocaleTimeString("en-US", {
      hour: "numeric", minute: "2-digit", hour12: true,
      timeZone: tz,
    });
  } catch {
    return `${h}:00`;
  }
}

export default function ProfileForm({
  initialDisplayName,
  initialDigestEnabled,
  initialWeeklyRecommendationsEnabled,
  initialDigestHour,
  initialDigestDomains,
  initialDigestFrequency,
  initialDigestDayOfWeek,
  initialDigestTimezone,
  episodeDigest,
}: {
  initialDisplayName: string;
  initialDigestEnabled: boolean;
  initialWeeklyRecommendationsEnabled: boolean;
  initialDigestHour: number;
  initialDigestDomains: string[] | null;
  initialDigestFrequency: "daily" | "weekly";
  initialDigestDayOfWeek: number;
  initialDigestTimezone: string;
  /** The Episode Digest card, placed under Weekly Recommendations. */
  episodeDigest?: ReactNode;
}) {
  const router = useRouter();
  const [displayName, setDisplayName]           = useState(initialDisplayName);
  const [digestEnabled, setDigestEnabled]       = useState(initialDigestEnabled);
  const [weeklyRecommendationsEnabled, setWeeklyRecommendationsEnabled] = useState(initialWeeklyRecommendationsEnabled);
  const [digestHour, setDigestHour]             = useState(initialDigestHour);
  const [digestDomains, setDigestDomains]       = useState<string[] | null>(initialDigestDomains);
  const [digestFrequency, setDigestFrequency]   = useState<"daily" | "weekly">(initialDigestFrequency);
  const [digestDayOfWeek, setDigestDayOfWeek]   = useState(initialDigestDayOfWeek);
  const [digestTimezone, setDigestTimezone]     = useState(initialDigestTimezone);
  const [saving, setSaving]                     = useState(false);
  const [saved, setSaved]                       = useState(false);
  const [error, setError]                       = useState("");

  // Domain chip row scrolls horizontally, but a desktop mouse wheel only emits
  // vertical deltaY — translate it to horizontal scroll (touch already works).
  const domainScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = domainScrollRef.current;
    if (!el) return;
    function onWheel(e: WheelEvent) {
      if (e.deltaY === 0 || !el) return;
      el.scrollLeft += e.deltaY;
      e.preventDefault();
    }
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  function toggleDomain(domain: string) {
    setDigestDomains((prev) => {
      const current = prev ?? DOMAINS;
      if (current.includes(domain)) {
        const next = current.filter((d) => d !== domain);
        return next.length === DOMAINS.length ? null : next.length === 0 ? [domain] : next;
      }
      const next = [...current, domain];
      return next.length === DOMAINS.length ? null : next;
    });
  }

  const settings = {
    display_name: displayName,
    digest_enabled: digestEnabled,
    weekly_recommendations_enabled: weeklyRecommendationsEnabled,
    digest_hour: digestHour,
    digest_domains: digestDomains,
    digest_frequency: digestFrequency,
    digest_day_of_week: digestDayOfWeek,
    digest_timezone: digestTimezone,
  };
  const snapshot = JSON.stringify(settings);
  const [savedSnapshot, setSavedSnapshot] = useState(snapshot);
  const dirty = snapshot !== savedSnapshot;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: snapshot,
      });
      if (!res.ok) {
        const data = await res.json();
        setError(data.error ?? "Failed to save");
        return;
      }
      setSaved(true);
      setSavedSnapshot(snapshot);
      window.dispatchEvent(new CustomEvent("profile:displayname", { detail: displayName }));
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {/* Account card */}
      <section className="rounded-2xl border p-5 flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-6" style={CARD}>
        <div className="sm:w-64 flex-shrink-0">
          <h2 className="text-sm font-semibold" style={{ color: "var(--txt-1)" }}>Display name</h2>
          <p className="text-xs mt-0.5" style={{ color: "var(--txt-4)" }}>Shown in the navbar when you&apos;re signed in.</p>
        </div>
        <input
          type="text"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder="Your name"
          aria-label="Display name"
          className="input"
        />
      </section>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
        {/* Email Digest card */}
        <section className="rounded-2xl border overflow-hidden" style={CARD}>
          <CardHeader
            title="Email Digest"
            description="A summary of your subscribed podcasts by email."
            toggle={{ label: "Email digest", on: digestEnabled, onChange: () => setDigestEnabled((v) => !v) }}
          />
          <div className="p-5 space-y-4">
            {digestEnabled ? (
              <>
              {/* Frequency: Daily / Weekly */}
              <div className="space-y-1.5">
                <label className="text-xs font-medium block" style={{ color: "var(--txt-3)" }}>Frequency</label>
                <div className="flex gap-2">
                  {(["daily", "weekly"] as const).map((freq) => (
                    <button
                      key={freq}
                      type="button"
                      onClick={() => setDigestFrequency(freq)}
                      className="flex-1 py-2 rounded-lg text-sm font-medium border transition-all"
                      style={{
                        background: digestFrequency === freq ? "var(--acc)" : "var(--bg-elevated)",
                        color: digestFrequency === freq ? "white" : "var(--txt-3)",
                        borderColor: digestFrequency === freq ? "var(--acc)" : "var(--bdr)",
                      }}
                    >
                      {freq.charAt(0).toUpperCase() + freq.slice(1)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Day of week — only for weekly */}
              {digestFrequency === "weekly" && (
                <div className="space-y-1.5">
                  <label className="text-xs font-medium block" style={{ color: "var(--txt-3)" }}>Send on</label>
                  <div className="flex flex-wrap gap-1.5">
                    {DAYS_OF_WEEK.map((day, idx) => (
                      <button
                        key={day}
                        type="button"
                        onClick={() => setDigestDayOfWeek(idx)}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium border transition-all"
                        style={{
                          background: digestDayOfWeek === idx ? "var(--acc)" : "var(--bg-elevated)",
                          color: digestDayOfWeek === idx ? "white" : "var(--txt-3)",
                          borderColor: digestDayOfWeek === idx ? "var(--acc)" : "var(--bdr)",
                        }}
                      >
                        {day.slice(0, 3)}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs" style={{ color: "var(--txt-4)" }}>
                    A short summary of each insight from the previous 7 days, with a link to the full version.
                  </p>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* Send time */}
              <div className="space-y-1.5">
                <label className="text-xs font-medium block" style={{ color: "var(--txt-3)" }}>Send time</label>
                <select
                  value={digestHour}
                  onChange={(e) => setDigestHour(Number(e.target.value))}
                  className="input"
                >
                  {HOURS.map((h) => (
                    <option key={h} value={h}>{hourLabel(h, digestTimezone)}</option>
                  ))}
                </select>
              </div>

              {/* Timezone */}
              <div className="space-y-1.5">
                <label className="text-xs font-medium block" style={{ color: "var(--txt-3)" }}>Timezone</label>
                <select
                  value={digestTimezone}
                  onChange={(e) => setDigestTimezone(e.target.value)}
                  className="input"
                >
                  {TIMEZONES.map(({ label, value }) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </div>

              </div>
              <p className="text-xs -mt-2" style={{ color: "var(--txt-4)" }}>
                Digest emails go out within the hour after your send time.
              </p>

              {/* Domain filter */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium" style={{ color: "var(--txt-3)" }}>Email domains</label>
                  <span className="text-xs" style={{ color: "var(--txt-4)" }}>
                    {digestDomains === null
                      ? "All included"
                      : `${digestDomains.length} of ${DOMAINS.length} included`}
                  </span>
                </div>
                <div ref={domainScrollRef} className="flex gap-2 overflow-x-auto pb-2 scrollbar-x">
                  {/* All chip */}
                  <button
                    type="button"
                    onClick={() => setDigestDomains(null)}
                    className="flex-shrink-0 flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-full border font-medium transition-all"
                    style={digestDomains === null
                      ? { background: "var(--acc)", color: "#fff", borderColor: "var(--acc)" }
                      : { background: "var(--bg-elevated)", color: "var(--txt-4)", borderColor: "var(--bdr)" }}
                  >
                    {digestDomains === null && <Check className="w-3 h-3" />}
                    All
                  </button>
                  {DOMAINS.map((domain) => {
                    const active = digestDomains === null || digestDomains.includes(domain);
                    const colors = getDomainColor(domain);
                    return (
                      <button
                        key={domain}
                        type="button"
                        onClick={() => toggleDomain(domain)}
                        className={`flex-shrink-0 flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-full border font-medium transition-all ${
                          active ? `${colors.bg} ${colors.text} ${colors.border}` : ""
                        }`}
                        style={active ? {} : {
                          background: "var(--bg-elevated)",
                          color: "var(--txt-4)",
                          borderColor: "var(--bdr)",
                          textDecoration: "line-through",
                          opacity: 0.6,
                        }}
                        title={active ? `Remove ${domain} from digest` : `Add ${domain} to digest`}
                      >
                        {active
                          ? <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${colors.dot}`} />
                          : <span className="w-1.5 h-1.5 rounded-full flex-shrink-0 bg-current opacity-30" />}
                        {domain}
                      </button>
                    );
                  })}
                </div>
              </div>
              </>
            ) : (
              <p className="text-sm" style={{ color: "var(--txt-4)" }}>
                Scheduled digests are off. Turn them on to choose when and what you receive.
              </p>
            )}
          </div>
          <div className="px-5 py-4 border-t space-y-2" style={FOOTER}>
            <p className="text-xs" style={{ color: "var(--txt-4)" }}>
              {digestFrequency === "weekly"
                ? "Try it now: your weekly digest covers the previous 7 days."
                : "Try it now: your daily digest covers the latest day with new insights."}
            </p>
            <SendDigestButton
              type="digest"
              sendLabel="Send Digest Now"
              options={{ frequency: digestFrequency, domains: digestDomains?.join(",") ?? "all", timezone: digestTimezone }}
            />
          </div>
        </section>

        <div className="space-y-6 min-w-0">
          {/* Weekly Recommendations card */}
          <section className="rounded-2xl border overflow-hidden" style={CARD}>
            <CardHeader
              title="Weekly Recommendations"
              description="A Sunday email, separate from your digest."
              toggle={{ label: "Weekly recommendations email", on: weeklyRecommendationsEnabled, onChange: () => setWeeklyRecommendationsEnabled((v) => !v) }}
            />
            <p className="p-5 text-sm" style={{ color: "var(--txt-3)" }}>
              Your best insights from the past week, plus trending podcasts you&apos;re not subscribed to yet.
            </p>
            <div className="px-5 py-4 border-t" style={FOOTER}>
              <SendDigestButton type="recommendations" sendLabel="Send Now" />
            </div>
          </section>

          {episodeDigest}
        </div>
      </div>

      {/* Save bar — stays in view above the mobile tab bar */}
      <div className="sticky bottom-16 sm:bottom-4 z-30 rounded-2xl border px-4 py-3 flex items-center justify-between gap-3" style={CARD}>
        <p className="text-sm min-w-0" role="status" style={{ color: error ? "#F87171" : "var(--txt-4)" }}>
          {error ? error : dirty ? "You have unsaved changes" : saved ? (
            <span className="flex items-center gap-1.5 font-medium" style={{ color: "#34D399" }}>
              <Check className="w-4 h-4" /> Saved
            </span>
          ) : "No changes to save"}
        </p>
        <button
          type="submit"
          disabled={saving || !dirty}
          className="flex-shrink-0 flex items-center gap-2 px-5 py-2 rounded-xl text-sm font-semibold disabled:opacity-50 text-white transition-opacity"
          style={{ background: "var(--acc)" }}
        >
          {saving && <Loader2 className="w-4 h-4 animate-spin" />}
          {saving ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}

const CARD = { background: "var(--bg-surface)", borderColor: "var(--bdr)", boxShadow: "var(--shadow-card)" };
const FOOTER = { borderColor: "var(--bdr)", background: "var(--bg-elevated)" };

function CardHeader({ title, description, toggle }: {
  title: string;
  description: string;
  toggle: { label: string; on: boolean; onChange: () => void };
}) {
  return (
    <div className="px-5 py-4 border-b flex items-center justify-between gap-4" style={FOOTER}>
      <div className="min-w-0">
        <h2 className="text-sm font-semibold" style={{ color: "var(--txt-1)" }}>{title}</h2>
        <p className="text-xs mt-0.5" style={{ color: "var(--txt-4)" }}>{description}</p>
      </div>
      <button
        type="button"
        onClick={toggle.onChange}
        className="relative flex-shrink-0 w-11 h-6 rounded-full transition-colors"
        style={{ background: toggle.on ? "var(--acc)" : "var(--bdr-hov)" }}
        aria-pressed={toggle.on}
        aria-label={toggle.label}
      >
        <span
          className="absolute top-1 w-4 h-4 rounded-full bg-white shadow transition-transform"
          style={{ left: toggle.on ? "calc(100% - 1.25rem)" : "0.25rem" }}
        />
      </button>
    </div>
  );
}
