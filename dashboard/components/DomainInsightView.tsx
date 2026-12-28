"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import type { Insight } from "@/lib/db";
import type { GroupDef } from "@/lib/groups";
import InsightCard from "@/components/InsightCard";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";

interface Props {
  groups: { group: GroupDef; items: Insight[] }[];
  isAuthed: boolean;
  initialDomain?: string;
  initialInsightId?: string;
}

export default function DomainInsightView({ groups, isAuthed, initialDomain, initialInsightId }: Props) {
  // Deep links carry the default domain, but the user may keep that podcast in
  // another group, so prefer the tab that actually holds the linked insight.
  const tabFor = (insightId?: string) =>
    insightId ? groups.find((g) => g.items.some((i) => i.id === insightId))?.group.key : undefined;
  const [selected, setSelected] = useState(
    () => tabFor(initialInsightId) ?? groups.find((g) => g.group.key === initialDomain)?.group.key ?? groups[0]?.group.key
  );
  const router = useRouter();

  // Scroll to the target insight card on mount (?insight= or #insight-)
  useEffect(() => {
    const id = initialInsightId ?? window.location.hash?.replace("#insight-", "");
    if (!id) return;
    const tab = tabFor(id);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the hash is only known on the client
    if (tab) setSelected(tab);
    setTimeout(() => document.getElementById(`insight-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Realtime: refresh when a new insight is inserted for the current date
  useEffect(() => {
    const currentDate = new URLSearchParams(window.location.search).get("date");
    const supabase = getSupabaseBrowserClient();
    const channel = supabase
      .channel("dashboard-insights")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "insights" },
        (payload) => {
          const insightDate = (payload.new as { date?: string })?.date;
          if (!currentDate || insightDate === currentDate) {
            router.refresh();
          }
        }
      )
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const active = groups.find((g) => g.group.key === selected) ?? groups[0];
  if (!active) return null;
  const insights = active.items;
  const dk = active.group.color;

  return (
    <div>
      {/* Group tabs */}
      <div className="flex gap-2 mb-6 overflow-x-auto pb-1 sm:flex-wrap sm:pb-0 no-scrollbar">
        {groups.map(({ group, items }) => {
          const isActive = group.key === active.group.key;
          return (
            <button
              key={group.key}
              onClick={() => setSelected(group.key)}
              aria-pressed={isActive}
              className={`flex items-center gap-2 px-3.5 py-2 sm:py-1.5 rounded-full text-xs font-medium border transition-colors flex-shrink-0 whitespace-nowrap ${
                isActive ? "shadow-sm" : "hover:opacity-70"
              }`}
              style={
                isActive
                  ? { background: `var(--d-${group.color}-bg)`, borderColor: `var(--d-${group.color}-bdr)`, color: `var(--d-${group.color}-txt)` }
                  : { background: "var(--bg-surface)", borderColor: "var(--bdr)", color: "var(--txt-2)" }
              }
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: `var(--d-${group.color}-dot)` }} />
              {group.name}
              <span className="tabular-nums opacity-60">{items.length}</span>
            </button>
          );
        })}
      </div>

      {/* Active group heading */}
      <div className="flex items-center gap-3 mb-5">
        <span className="w-2.5 h-2.5 rounded-full" style={{ background: `var(--d-${dk}-dot)` }} />
        <h2 className="text-sm font-bold uppercase tracking-widest" style={{ color: `var(--d-${dk}-txt)` }}>
          {active.group.name}
        </h2>
        <div className="flex-1 h-px" style={{ background: "var(--bdr)" }} />
        <span className="text-xs" style={{ color: "var(--txt-4)" }}>
          {insights.length} episode{insights.length !== 1 ? "s" : ""}
        </span>
      </div>

      {/* Cards */}
      <div className="grid gap-5 lg:grid-cols-2">
        {insights.map((insight) => (
          <InsightCard key={insight.id} insight={insight} colorKey={dk} isAuthed={isAuthed} />
        ))}
      </div>
    </div>
  );
}
