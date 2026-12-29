"use client";

import { useState, useTransition, useRef, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  Rss, Video, Plus, Trash2, PowerOff, Power, X, Loader2,
  Lock, Search, Tag, Check, Settings2,
} from "lucide-react";
import type { Source, PlatformLinks } from "@/lib/db";
import type { PodcastSearchResult } from "@/app/api/podcasts/search/route";
import { DOMAINS as DOMAIN_ORDER } from "@/lib/domain-colors";
import { EMPTY_GROUPING, groupItems, groupKeyFor, listGroups, type GroupDef, type Grouping } from "@/lib/groups";
import GroupManager from "@/components/GroupManager";


type FormState = { name: string; url: string; source_type: "rss" | "youtube"; domain: string };
const EMPTY_FORM: FormState = { name: "", url: "", source_type: "rss", domain: "Technology & AI" };

interface Props {
  sources: Source[];
  subscribedIds: string[];
  isAuthed: boolean;
  isAdmin: boolean;
  /** The user's personal groups; `available` is false for guests or before migration 026. */
  grouping?: Grouping & { available: boolean };
}

const NO_GROUPING = { ...EMPTY_GROUPING, available: false };

export default function PodcastManager({ sources, subscribedIds, isAuthed, isAdmin, grouping: initialGrouping = NO_GROUPING }: Props) {
  const canGroup = initialGrouping.available;
  const [grouping, setGrouping] = useState<Grouping>(initialGrouping);
  const [showGroups, setShowGroups] = useState(false);
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [actionId, setActionId] = useState<string | null>(null);
  const [localSubs, setLocalSubs] = useState<Set<string>>(new Set(subscribedIds));
  const [localSources, setLocalSources] = useState<Source[]>(sources);
  useEffect(() => { setLocalSources(sources); }, [sources]);

  const [toast, setToast] = useState<{ msg: string; type: "error" | "success" } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function showToast(msg: string, type: "error" | "success" = "error") {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ msg, type });
    toastTimer.current = setTimeout(() => setToast(null), 4000);
  }

  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<PodcastSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [showResults, setShowResults] = useState(false);
  const searchTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchRef = useRef<HTMLDivElement>(null);

  const runSearch = useCallback(async (q: string) => {
    if (q.length < 2) { setSearchResults([]); setShowResults(false); return; }
    setSearching(true);
    try {
      const res = await fetch(`/api/podcasts/search?q=${encodeURIComponent(q)}`);
      const data: PodcastSearchResult[] = await res.json();
      setSearchResults(data);
      setShowResults(data.length > 0);
    } finally {
      setSearching(false);
    }
  }, []);

  function handleSearchChange(e: React.ChangeEvent<HTMLInputElement>) {
    const q = e.target.value;
    setSearchQuery(q);
    if (searchTimeout.current) clearTimeout(searchTimeout.current);
    searchTimeout.current = setTimeout(() => runSearch(q), 350);
  }

  function handlePickResult(r: PodcastSearchResult) {
    setForm({ ...form, name: r.name, url: r.feedUrl, source_type: "rss" });
    setSearchQuery(r.name);
    setShowResults(false);
  }

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setShowResults(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  function openAdd() {
    setShowAdd(true);
    setError("");
    setSearchQuery("");
    setSearchResults([]);
    setShowResults(false);
    setForm(EMPTY_FORM);
  }

  const refresh = () => startTransition(() => router.refresh());

  async function handleSubscribe(source: Source) {
    if (!isAuthed) { router.push("/login?from=/podcasts"); return; }
    setActionId(source.id);
    const isSubscribed = localSubs.has(source.id);
    setLocalSubs((prev) => {
      const next = new Set(prev);
      isSubscribed ? next.delete(source.id) : next.add(source.id);
      return next;
    });
    try {
      const res = isSubscribed
        ? await fetch(`/api/subscriptions/${source.id}`, { method: "DELETE" })
        : await fetch("/api/subscriptions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sourceId: source.id }),
          });
      if (!res.ok) throw new Error("subscription update failed");
    } catch {
      showToast("Couldn't update your subscription. Please try again.");
      setLocalSubs((prev) => {
        const next = new Set(prev);
        isSubscribed ? next.add(source.id) : next.delete(source.id);
        return next;
      });
    } finally {
      setActionId(null);
    }
  }

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      if (!res.ok) {
        const data = await res.json();
        setError(data.error ?? "Failed to add podcast");
        return;
      }
      setShowAdd(false);
      setForm(EMPTY_FORM);
      refresh();
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(source: Source) {
    setActionId(source.id);
    try {
      await fetch(`/api/sources/${source.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !source.enabled }),
      });
      refresh();
    } finally {
      setActionId(null);
    }
  }

  async function handleDelete(source: Source) {
    if (!confirm(`Remove "${source.name}" from the catalog? This cannot be undone.`)) return;
    setActionId(source.id);
    try {
      await fetch(`/api/sources/${source.id}`, { method: "DELETE" });
      refresh();
    } finally {
      setActionId(null);
    }
  }

  async function handleAssign(source: Source, groupKey: string) {
    const previous = grouping.assignments.find((a) => a.source_id === source.id);
    const others = grouping.assignments.filter((a) => a.source_id !== source.id);
    const isDefault = groupKey === source.domain;
    const isDomain = DOMAIN_ORDER.includes(groupKey);
    const next = isDefault
      ? others
      : [...others, { source_id: source.id, group_id: isDomain ? null : groupKey, domain: isDomain ? groupKey : null }];
    setGrouping((g) => ({ ...g, assignments: next }));
    try {
      const res = await fetch("/api/groups/assignments", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceId: source.id, groupKey: isDefault ? null : groupKey }),
      });
      if (!res.ok) throw new Error("assignment failed");
    } catch {
      setGrouping((g) => ({ ...g, assignments: previous ? [...others, previous] : others }));
      showToast("Couldn't move that podcast. Please try again.");
    }
  }

  async function handleClassify(source: Source, newDomain: string) {
    if (newDomain === source.domain) return;
    setLocalSources((prev) =>
      prev.map((s) => s.id === source.id ? { ...s, domain: newDomain } : s)
    );
    try {
      const res = await fetch(`/api/sources/${source.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: newDomain }),
      });
      if (!res.ok) {
        setLocalSources((prev) =>
          prev.map((s) => s.id === source.id ? { ...s, domain: source.domain } : s)
        );
        showToast("Failed to reclassify — changes reverted");
      } else {
        refresh();
      }
    } catch {
      setLocalSources((prev) =>
        prev.map((s) => s.id === source.id ? { ...s, domain: source.domain } : s)
      );
      showToast("Network error — changes reverted");
    }
  }

  const [view, setView] = useState<"all" | "subscribed">("all");
  const viewSources = view === "subscribed"
    ? localSources.filter((s) => localSubs.has(s.id))
    : localSources;
  const subscribedCount = localSources.filter((s) => localSubs.has(s.id)).length;

  const groupList = listGroups(grouping);
  const bucket = (list: Source[]) => groupItems(grouping, list, (s) => ({ sourceId: s.id, domain: s.domain }));

  const viewGroups = bucket(viewSources);
  // In the All view, empty custom groups still get a tab so they can be found
  const tabs = view === "all"
    ? groupList.flatMap((group) => {
        const items = viewGroups.find((g) => g.group.key === group.key)?.items ?? [];
        return items.length > 0 || group.custom ? [{ group, items }] : [];
      })
    : viewGroups;
  const groupCounts = Object.fromEntries(bucket(localSources).map((g) => [g.group.key, g.items.length]));
  const totalGroups = Object.keys(groupCounts).length;

  const [selectedDomain, setSelectedDomain] = useState("");

  // Fall back to the first tab when the chosen one is gone (view switch, reclassify, delete)
  const current = tabs.find((t) => t.group.key === selectedDomain) ?? tabs[0];

  // Catalog-wide search — matches across all domains, not just the active tab
  const [catalogQuery, setCatalogQuery] = useState("");
  const trimmedQuery = catalogQuery.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  const catalogResults = isSearching
    ? viewSources.filter((s) => s.name.toLowerCase().includes(trimmedQuery))
    : [];

  const searchGroups = bucket(catalogResults);

  const sectionProps = {
    subscribedIds: localSubs,
    actionId,
    isAdmin,
    groupOptions: canGroup ? groupList : [],
    onSubscribe: handleSubscribe,
    onToggle: handleToggle,
    onDelete: handleDelete,
    onClassify: handleClassify,
    onAssign: handleAssign,
    groupKeyOf: (s: Source) => groupKeyFor(grouping, s.id, s.domain),
  };

  return (
    <>
      {/* Header */}
      <div className="mb-6 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold" style={{ color: "var(--txt-1)" }}>My Podcasts</h1>
          <p className="text-sm mt-1" style={{ color: "var(--txt-3)" }}>
            {localSources.length} podcast{localSources.length !== 1 ? "s" : ""}
            {" across "}
            {totalGroups} group{totalGroups !== 1 ? "s" : ""}
            {isPending && <span className="ml-2" style={{ color: "var(--txt-4)" }}>refreshing…</span>}
          </p>
        </div>
        {isAuthed && (
          <button
            onClick={openAdd}
            className="flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium transition-opacity hover:opacity-90 flex-shrink-0 whitespace-nowrap text-white"
            style={{ background: "var(--acc)" }}
          >
            <Plus className="w-4 h-4" />
            Add<span className="hidden sm:inline -ml-1">Podcast</span>
          </button>
        )}
      </div>

      {/* Guest notice */}
      {!isAuthed && (
        <div
          className="flex items-center gap-2 mb-6 px-4 py-3 rounded-lg border text-sm"
          style={{ background: "var(--bg-elevated)", borderColor: "var(--bdr)", color: "var(--txt-3)" }}
        >
          <Lock className="w-4 h-4 flex-shrink-0" style={{ color: "var(--acc)" }} />
          <span>
            <a href="/login?from=/podcasts" style={{ color: "var(--acc)" }} className="font-medium hover:underline">
              Sign in
            </a>{" "}
            to subscribe to podcasts and get a personalised daily digest.
          </span>
        </div>
      )}

      {/* Domain tabs + cards */}
      {sources.length === 0 ? (
        <div className="flex flex-col items-center py-20 text-center">
          <span className="text-5xl mb-4">🎙</span>
          <h2 className="text-lg font-semibold mb-2" style={{ color: "var(--txt-1)" }}>No podcasts yet</h2>
          {isAuthed && (
            <p className="text-sm max-w-sm" style={{ color: "var(--txt-3)" }}>
              Click <strong>Add Podcast</strong> to add the first RSS or YouTube source.
            </p>
          )}
        </div>
      ) : (
        <>
          {/* Toolbar: view switch + catalog search */}
          <div className="mb-4 flex flex-col sm:flex-row gap-3">
            {isAuthed && (
              <div
                role="group"
                aria-label="Show"
                className="flex p-1 rounded-xl border flex-shrink-0"
                style={{ background: "var(--bg-elevated)", borderColor: "var(--bdr)" }}
              >
                {([
                  ["all", "All", localSources.length],
                  ["subscribed", "Subscribed", subscribedCount],
                ] as const).map(([key, label, count]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setView(key)}
                    aria-pressed={view === key}
                    className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-4 py-1.5 rounded-lg text-sm font-medium transition-colors"
                    style={view === key
                      ? { background: "var(--bg-surface)", color: "var(--txt-1)", boxShadow: "var(--shadow-card)" }
                      : { color: "var(--txt-3)" }
                    }
                  >
                    {label}
                    <span className="text-xs tabular-nums" style={{ color: view === key ? "var(--acc)" : "var(--txt-4)" }}>{count}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: "var(--txt-4)" }} />
              <input
                value={catalogQuery}
                onChange={(e) => setCatalogQuery(e.target.value)}
                placeholder={view === "subscribed" ? "Search your subscriptions…" : "Search all podcasts…"}
                aria-label="Search podcasts"
                className="input h-full"
                style={{ paddingLeft: "2.25rem", paddingRight: catalogQuery ? "2.25rem" : undefined }}
                autoComplete="off"
              />
              {catalogQuery && (
                <button
                  type="button"
                  onClick={() => setCatalogQuery("")}
                  aria-label="Clear search"
                  className="absolute right-3 top-1/2 -translate-y-1/2"
                  style={{ color: "var(--txt-4)" }}
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {isSearching ? (
            <>
              <p className="text-xs mb-4" style={{ color: "var(--txt-4)" }}>
                {catalogResults.length} result{catalogResults.length !== 1 ? "s" : ""} for &quot;{catalogQuery.trim()}&quot;
                {searchGroups.length > 0 &&
                  ` across ${searchGroups.length} group${searchGroups.length !== 1 ? "s" : ""}`}
              </p>
              {searchGroups.length === 0 ? (
                <div className="flex flex-col items-center py-16 text-center">
                  <span className="text-4xl mb-3">🔍</span>
                  <p className="text-sm" style={{ color: "var(--txt-3)" }}>
                    No podcasts match &quot;{catalogQuery.trim()}&quot;.
                  </p>
                </div>
              ) : (
                <div className="space-y-8">
                  {searchGroups.map(({ group, items }) => (
                    <DomainSection key={group.key} group={group} sources={items} {...sectionProps} />
                  ))}
                </div>
              )}
            </>
          ) : view === "subscribed" && subscribedCount === 0 ? (
            <div className="flex flex-col items-center py-16 text-center">
              <span className="text-4xl mb-3">🎧</span>
              <p className="text-sm mb-4" style={{ color: "var(--txt-3)" }}>
                You haven&apos;t subscribed to any podcasts yet.
              </p>
              <button
                type="button"
                onClick={() => setView("all")}
                className="px-4 py-2 rounded-full text-sm font-medium text-white"
                style={{ background: "var(--acc)" }}
              >
                Browse all podcasts
              </button>
            </div>
          ) : (
            <>
              {/* Group tabs */}
              <div className="flex gap-2 mb-6 overflow-x-auto pb-1 sm:flex-wrap sm:pb-0 no-scrollbar">
                {tabs.map(({ group, items }) => {
                  const active = group.key === current?.group.key;
                  return (
                    <button
                      key={group.key}
                      onClick={() => setSelectedDomain(group.key)}
                      className={`flex items-center gap-2 px-3.5 py-2 sm:py-1.5 rounded-full text-xs font-medium border transition-colors flex-shrink-0 whitespace-nowrap ${
                        active ? "shadow-sm" : "hover:opacity-70"
                      }`}
                      aria-pressed={active}
                      style={active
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
                {canGroup && (
                  <button
                    type="button"
                    onClick={() => setShowGroups(true)}
                    className="flex items-center gap-1.5 px-3.5 py-2 sm:py-1.5 rounded-full text-xs font-medium border border-dashed flex-shrink-0 whitespace-nowrap hover:opacity-70"
                    style={{ borderColor: "var(--bdr-hov)", color: "var(--acc-txt)" }}
                  >
                    <Settings2 className="w-3.5 h-3.5" /> Manage groups
                  </button>
                )}
              </div>

              {/* Active group cards */}
              {current && <DomainSection group={current.group} sources={current.items} {...sectionProps} />}
            </>
          )}
        </>
      )}

      {showGroups && (
        <GroupManager grouping={grouping} counts={groupCounts} onChange={setGrouping} onClose={() => setShowGroups(false)} />
      )}

      {/* Add podcast dialog */}
      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm px-4">
          <div
            className="w-full max-w-md rounded-2xl border shadow-2xl p-6"
            style={{ background: "var(--bg-nav)", borderColor: "var(--bdr-hov)" }}
          >
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-lg font-semibold" style={{ color: "var(--txt-1)" }}>Add to Catalog</h2>
              <button onClick={() => setShowAdd(false)} className="transition-colors" style={{ color: "var(--txt-4)" }}>
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleAdd} className="space-y-4">
              <Field label="Search Podcast">
                <div ref={searchRef} className="relative">
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: "var(--txt-4)" }} />
                    {searching
                      ? <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 animate-spin" style={{ color: "var(--txt-4)" }} />
                      : searchQuery && (
                        <button type="button" onClick={() => { setSearchQuery(""); setSearchResults([]); setShowResults(false); setForm(EMPTY_FORM); }}
                          className="absolute right-3 top-1/2 -translate-y-1/2" style={{ color: "var(--txt-4)" }}>
                          <X className="w-4 h-4" />
                        </button>
                      )
                    }
                    <input
                      value={searchQuery}
                      onChange={handleSearchChange}
                      onFocus={() => searchResults.length > 0 && setShowResults(true)}
                      placeholder="Search by podcast name…"
                      className="input"
                      style={{ paddingLeft: "2.25rem", paddingRight: "2.25rem" }}
                      autoComplete="off"
                    />
                  </div>
                  {showResults && (
                    <ul
                      className="absolute z-10 w-full mt-1 rounded-xl border shadow-xl overflow-hidden"
                      style={{ background: "var(--bg-nav)", borderColor: "var(--bdr-hov)" }}
                    >
                      {searchResults.map((r) => (
                        <li key={r.id}>
                          <button
                            type="button"
                            onClick={() => handlePickResult(r)}
                            className="w-full flex items-center gap-3 px-3 py-2.5 text-left transition-colors hover:opacity-80"
                            style={{ background: "transparent" }}
                          >
                            {r.artworkUrl
                              ? <img src={r.artworkUrl} alt="" className="w-9 h-9 rounded-md flex-shrink-0 object-cover" />
                              : <div className="w-9 h-9 rounded-md flex-shrink-0" style={{ background: "var(--bg-elevated)" }} />
                            }
                            <div className="min-w-0">
                              <p className="text-sm font-medium truncate" style={{ color: "var(--txt-1)" }}>{r.name}</p>
                              {r.publisher && r.publisher !== r.name && (
                                <p className="text-xs truncate" style={{ color: "var(--txt-4)" }}>{r.publisher}</p>
                              )}
                            </div>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </Field>

              <Field label="Name">
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Lex Fridman Podcast"
                  className="input"
                />
              </Field>

              <Field label="RSS / YouTube URL">
                <input
                  required
                  type="url"
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder="https://feeds.example.com/feed.rss"
                  className="input"
                />
              </Field>

              <div className="grid grid-cols-2 gap-3">
                <Field label="Type">
                  <select
                    value={form.source_type}
                    onChange={(e) => setForm({ ...form, source_type: e.target.value as "rss" | "youtube" })}
                    className="input"
                  >
                    <option value="rss">RSS</option>
                    <option value="youtube">YouTube</option>
                  </select>
                </Field>

                <Field label="Domain">
                  <select
                    value={form.domain}
                    onChange={(e) => setForm({ ...form, domain: e.target.value })}
                    className="input"
                  >
                    {DOMAIN_ORDER.map((d) => <option key={d}>{d}</option>)}
                  </select>
                </Field>
              </div>

              {error && (
                <p className="text-sm rounded-lg px-3 py-2" style={{ color: "#F87171", background: "rgba(127,29,29,0.3)", border: "1px solid rgba(185,28,28,0.4)" }}>{error}</p>
              )}

              <div className="flex gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => setShowAdd(false)}
                  className="flex-1 px-4 py-2 rounded-lg text-sm transition-colors border"
                  style={{ borderColor: "var(--bdr)", color: "var(--txt-2)" }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="flex-1 flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 text-white"
                  style={{ background: "var(--acc)" }}
                >
                  {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                  {saving ? "Adding…" : "Add Podcast"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Toast notification */}
      {toast && (
        <div
          className="fixed bottom-20 sm:bottom-6 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 px-4 py-3 rounded-xl text-sm font-medium shadow-lg border"
          style={{
            background: toast.type === "error" ? "rgba(127,29,29,0.95)" : "rgba(6,78,59,0.95)",
            borderColor: toast.type === "error" ? "rgba(185,28,28,0.6)" : "rgba(6,95,70,0.6)",
            color: "#fff",
          }}
        >
          {toast.msg}
        </div>
      )}
    </>
  );
}

// ── Domain section ──────────────────────────────────────────────────────────

function DomainSection({
  group, sources, subscribedIds, actionId, isAdmin, groupOptions, groupKeyOf,
  onSubscribe, onToggle, onDelete, onClassify, onAssign,
}: {
  group: GroupDef; sources: Source[]; subscribedIds: Set<string>;
  actionId: string | null; isAdmin: boolean;
  groupOptions: GroupDef[]; groupKeyOf: (s: Source) => string;
  onSubscribe: (s: Source) => void; onToggle: (s: Source) => void; onDelete: (s: Source) => void;
  onClassify: (s: Source, domain: string) => void; onAssign: (s: Source, groupKey: string) => void;
}) {
  // Subscribed sources float to the top within each domain
  const sorted = [...sources].sort((a, b) => {
    const aS = subscribedIds.has(a.id) ? 0 : 1;
    const bS = subscribedIds.has(b.id) ? 0 : 1;
    return aS - bS;
  });

  return (
    <section>
      {/* Domain header */}
      <div className="flex items-center gap-3 mb-3">
        <span
          className="w-2 h-2 rounded-full flex-shrink-0"
          style={{ background: `var(--d-${group.color}-dot)` }}
        />
        <h2
          className="text-xs font-bold uppercase tracking-widest flex-shrink-0"
          style={{ color: "var(--txt-1)" }}
        >
          {group.name}
        </h2>
        <div className="flex-1 h-px" style={{ background: "var(--bdr)" }} />
        <span className="text-xs flex-shrink-0" style={{ color: "var(--txt-4)" }}>
          {sources.filter((s) => subscribedIds.has(s.id)).length > 0
            ? `${sources.filter((s) => subscribedIds.has(s.id)).length} of ${sources.length} subscribed`
            : `${sources.length} podcast${sources.length !== 1 ? "s" : ""}`}
        </span>
      </div>

      {sources.length === 0 && (
        <p className="text-sm py-8 text-center" style={{ color: "var(--txt-3)" }}>
          No podcasts here yet. Use the Group menu on any card to move one in.
        </p>
      )}
      <div className="grid gap-3 sm:gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {sorted.map((s) => (
          <SourceCard
            key={s.id}
            source={s}
            subscribed={subscribedIds.has(s.id)}
            isAdmin={isAdmin}
            busy={actionId === s.id}
            color={group.color}
            groupKey={groupKeyOf(s)}
            groupOptions={groupOptions}
            onAssign={(key) => onAssign(s, key)}
            onSubscribe={() => onSubscribe(s)}
            onToggle={() => onToggle(s)}
            onDelete={() => onDelete(s)}
            onClassify={(d) => onClassify(s, d)}
          />
        ))}
      </div>
    </section>
  );
}

// ── Source card ─────────────────────────────────────────────────────────────

function SourceCard({
  source, subscribed, busy, isAdmin, color, groupKey, groupOptions, onAssign,
  onSubscribe, onToggle, onDelete, onClassify,
}: {
  source: Source; subscribed: boolean; busy: boolean;
  isAdmin: boolean; color: string; groupKey: string; groupOptions: GroupDef[];
  onAssign: (groupKey: string) => void;
  onSubscribe: () => void; onToggle: () => void; onDelete: () => void;
  onClassify: (domain: string) => void;
}) {
  const isYT = source.source_type === "youtube";
  const links = source.platform_links ?? {};

  return (
    <div
      className="card-lift rounded-2xl border flex flex-col relative overflow-hidden"
      style={{
        background: "var(--bg-surface)",
        borderColor: subscribed ? "var(--acc)" : "var(--bdr)",
        boxShadow: "var(--shadow-card)",
      }}
    >
      {busy && (
        <div className="absolute inset-0 z-10 flex items-center justify-center" style={{ background: "var(--bg-quote)", opacity: 0.8 }}>
          <Loader2 className="w-5 h-5 animate-spin" style={{ color: "var(--txt-3)" }} />
        </div>
      )}

      <div className="p-4 flex items-start gap-3 flex-1">
        {/* Monogram tile, tinted by domain */}
        <div
          aria-hidden="true"
          className="w-12 h-12 rounded-xl border flex items-center justify-center flex-shrink-0 text-base font-bold"
          style={{ background: `var(--d-${color}-bg)`, borderColor: `var(--d-${color}-bdr)`, color: `var(--d-${color}-txt)` }}
        >
          {monogram(source.name)}
        </div>

        <div className="min-w-0 flex-1">
          <h3
            className="font-semibold text-sm leading-snug line-clamp-2"
            style={{ color: "var(--txt-1)" }}
            title={source.name}
          >
            {source.name}
          </h3>
          <div className="flex items-center gap-3 mt-1.5">
            <span className="flex items-center gap-1 text-xs" style={{ color: "var(--txt-4)" }} title={source.url}>
              {isYT
                ? <Video className="w-3.5 h-3.5 text-red-400" />
                : <Rss   className="w-3.5 h-3.5 text-orange-400" />
              }
              {isYT ? "YouTube" : "RSS"}
            </span>
            <PlatformLinksMini links={links} />
          </div>
          {groupOptions.length > 0 && (
            <label className="flex items-center gap-1.5 mt-2 text-xs" style={{ color: "var(--txt-4)" }}>
              Group
              <select
                value={groupKey}
                onChange={(e) => onAssign(e.target.value)}
                aria-label={`Group for ${source.name}`}
                className="min-w-0 max-w-full truncate rounded-md px-1.5 py-1 cursor-pointer"
                style={{ background: "var(--bg-elevated)", border: "1px solid var(--bdr)", color: "var(--txt-2)" }}
              >
                {groupOptions.map((g) => <option key={g.key} value={g.key}>{g.name}</option>)}
              </select>
            </label>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t" style={{ borderColor: "var(--bdr)", background: "var(--bg-elevated)" }}>
        <button
          onClick={onSubscribe}
          aria-pressed={subscribed}
          title={subscribed ? "Unsubscribe" : "Subscribe"}
          className="group flex items-center justify-center gap-1.5 text-xs font-semibold px-3.5 py-1.5 rounded-full transition-opacity hover:opacity-80 border min-w-[7.25rem] flex-shrink-0"
          style={subscribed
            ? { background: "var(--acc-bg)", borderColor: "transparent", color: "var(--acc-txt)" }
            : { background: "var(--bg-surface)", borderColor: "var(--acc)", color: "var(--acc-txt)" }
          }
        >
          {subscribed ? (
            <>
              <span className="flex items-center gap-1.5 group-hover:hidden"><Check className="w-3.5 h-3.5" /> Subscribed</span>
              <span className="hidden group-hover:flex items-center gap-1.5"><X className="w-3.5 h-3.5" /> Unsubscribe</span>
            </>
          ) : (
            <><Plus className="w-3.5 h-3.5" /> Subscribe</>
          )}
        </button>

        {isAdmin && (
          <div className="flex flex-1 items-center justify-end gap-1 min-w-0">
            {!source.enabled && (
              <span className="text-[0.65rem] px-1.5 py-0.5 rounded-md border flex-shrink-0" style={{ color: "var(--txt-4)", borderColor: "var(--bdr)" }}>
                off
              </span>
            )}
            {/* Icon only, so the card names a group once. The invisible select on top supplies the menu. */}
            <div
              className="relative p-1.5 flex-shrink-0 rounded-md hover:opacity-70 focus-within:ring-2 focus-within:ring-[var(--acc)]"
              style={{ color: "var(--txt-4)" }}
            >
              <Tag aria-hidden="true" className="w-3.5 h-3.5" />
              <select
                value={source.domain}
                onChange={(e) => onClassify(e.target.value)}
                aria-label={`Default group for everyone: ${source.name}`}
                title={`Default group for everyone: ${source.domain}`}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              >
                <optgroup label="Default group for everyone" style={{ background: "var(--bg-surface)", color: "var(--txt-1)" }}>
                  {DOMAIN_ORDER.map((d) => <option key={d} value={d}>{d}</option>)}
                </optgroup>
              </select>
            </div>
            <button
              onClick={onToggle}
              title={source.enabled ? "Disable in pipeline" : "Enable in pipeline"}
              className="p-1.5 flex-shrink-0 rounded-md transition-opacity hover:opacity-70"
              style={{ color: "var(--txt-4)" }}
            >
              {source.enabled
                ? <PowerOff className="w-3.5 h-3.5" />
                : <Power    className="w-3.5 h-3.5" style={{ color: "#34D399" }} />
              }
            </button>
            <button
              onClick={onDelete}
              title="Remove from catalog"
              className="p-1.5 flex-shrink-0 rounded-md transition-opacity hover:opacity-70"
              style={{ color: "var(--txt-4)" }}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Up to two initials, ignoring a leading "The". */
function monogram(name: string): string {
  const words = name.replace(/^the\s+/i, "").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.slice(0, 2).map((w) => w.match(/[\p{L}\p{N}]/u)![0].toUpperCase()).join("") || "🎙";
}

// ── Platform links mini-row ─────────────────────────────────────────────────

const PLATFORM_ICONS: Record<string, { label: string; color: string; svg: React.ReactElement }> = {
  spotify: {
    label: "Spotify",
    color: "#1DB954",
    svg: (
      <svg viewBox="0 0 24 24" fill="currentColor" width="13" height="13">
        <path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z" />
      </svg>
    ),
  },
  apple: {
    label: "Apple Podcasts",
    color: "#B150E2",
    svg: (
      <svg viewBox="0 0 24 24" fill="currentColor" width="13" height="13">
        <path d="M12.002 1c6.075 0 10.998 4.923 10.998 10.998S18.077 23 12.002 23C5.927 23 1 18.073 1 11.998S5.923 1 12.002 1zm0 1.5C6.75 2.5 2.5 6.75 2.5 11.998 2.5 17.25 6.75 21.5 12.002 21.5 17.25 21.5 21.5 17.25 21.5 11.998 21.5 6.75 17.25 2.5 12.002 2.5zm0 2.77a6.73 6.73 0 110 13.46A6.73 6.73 0 0112 5.27zm0 1.5a5.23 5.23 0 100 10.46A5.23 5.23 0 0012 6.77zm0 1.98c.69 0 1.25.56 1.25 1.25 0 .53-.33.98-.8 1.16v4.09c0 .25-.2.45-.45.45s-.45-.2-.45-.45v-4.09a1.253 1.253 0 01-.8-1.16c0-.69.56-1.25 1.25-1.25z" />
      </svg>
    ),
  },
  youtube: {
    label: "YouTube",
    color: "#FF0000",
    svg: (
      <svg viewBox="0 0 24 24" fill="currentColor" width="13" height="13">
        <path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
      </svg>
    ),
  },
  website: {
    label: "Website",
    color: "var(--txt-3)",
    svg: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="13" height="13">
        <circle cx="12" cy="12" r="10" />
        <line x1="2" y1="12" x2="22" y2="12" />
        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>
    ),
  },
};

function PlatformLinksMini({ links }: { links: PlatformLinks }) {
  const entries = (["spotify", "apple", "youtube", "website"] as const).filter((k) => links[k]);
  if (entries.length === 0) return null;
  return (
    <div className="flex items-center gap-2">
      {entries.map((key) => {
        const { label, color, svg } = PLATFORM_ICONS[key];
        return (
          <a
            key={key}
            href={links[key]}
            target="_blank"
            rel="noopener noreferrer"
            title={label}
            className="flex items-center justify-center rounded transition-opacity hover:opacity-70"
            style={{ color }}
          >
            {svg}
          </a>
        );
      })}
    </div>
  );
}

// ── Shared ──────────────────────────────────────────────────────────────────

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium" style={{ color: "var(--txt-3)" }}>{label}</label>
      {children}
    </div>
  );
}
