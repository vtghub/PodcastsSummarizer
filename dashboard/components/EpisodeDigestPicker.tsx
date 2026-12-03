"use client";

import { useState, useEffect, useCallback, useRef, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import { Loader2, Send, CheckCircle, AlertCircle, Zap, Clock, Search, ChevronDown, Sparkles } from "lucide-react";
import type { Source, EpisodeItem } from "@/lib/db";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";

type ButtonState = "idle" | "loading-episodes" | "sending" | "processing" | "sent" | "queued" | "error";
type EpisodeStatus = "processed" | "queued" | "unprocessed";

const STORAGE_KEY = "podcast_queued_episodes";
const QUEUE_TTL_MS = 20 * 60 * 1000; // 20 minutes

function readQueuedIds(): Set<string> {
  try {
    const entries: { id: string; queuedAt: number }[] = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    const now = Date.now();
    return new Set(entries.filter((e) => now - e.queuedAt < QUEUE_TTL_MS).map((e) => e.id));
  } catch {
    return new Set();
  }
}

function persistQueuedId(episodeId: string) {
  try {
    const entries: { id: string; queuedAt: number }[] = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    const now = Date.now();
    const fresh = entries.filter((e) => now - e.queuedAt < QUEUE_TTL_MS && e.id !== episodeId);
    fresh.push({ id: episodeId, queuedAt: now });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
  } catch {}
}

function removeQueuedId(episodeId: string) {
  try {
    const entries: { id: string; queuedAt: number }[] = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.filter((e) => e.id !== episodeId)));
  } catch {}
}

interface Props {
  subscribedSources: Source[];
}

export default function EpisodeDigestPicker({ subscribedSources }: Props) {
  const router = useRouter();
  const [sourceId, setSourceId]     = useState("");
  const [episodes, setEpisodes]     = useState<EpisodeItem[]>([]);
  const [episodeId, setEpisodeId]   = useState("");
  const [state, setState]           = useState<ButtonState>("idle");
  const [message, setMessage]       = useState("");
  const [queuedIds, setQueuedIds]   = useState<Set<string>>(new Set());

  const [podcastQuery, setPodcastQuery] = useState("");
  const [podcastOpen, setPodcastOpen]   = useState(false);
  const [panelPos, setPanelPos] = useState({ top: 0, left: 0, width: 0, maxHeight: 320 });
  const podcastRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const [episodeQuery, setEpisodeQuery] = useState("");
  const [episodeOpen, setEpisodeOpen]   = useState(false);
  const [episodePanelPos, setEpisodePanelPos] = useState({ top: 0, left: 0, width: 0, maxHeight: 320 });
  const episodeRef = useRef<HTMLDivElement>(null);
  const episodePanelRef = useRef<HTMLDivElement>(null);

  // Computes the panel's position AND how tall it's allowed to be, capped to
  // whatever space is actually visible around the trigger. On mobile this
  // visible area shrinks to whatever's above the on-screen keyboard — since
  // the panel is position:fixed, page scrolling can never bring an
  // off-screen (behind-the-keyboard) portion into view, so instead of
  // overflowing we shrink the panel to always fit entirely on screen. If the
  // trigger itself sits too close to the visible area's bottom edge (e.g.
  // the keyboard now covers most of the space below it), flip the panel to
  // open above the trigger instead, same as a standard popover would.
  const MIN_PANEL_HEIGHT = 120;
  const MAX_PANEL_HEIGHT = 320;
  const GAP = 4;

  function computePanelRect(triggerRef: RefObject<HTMLDivElement | null>) {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const vv = window.visualViewport;
    const visibleTop = vv ? vv.offsetTop : 0;
    const visibleBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;

    const spaceBelow = visibleBottom - (rect.bottom + GAP) - 8;
    const spaceAbove = (rect.top - GAP) - visibleTop - 8;

    if (spaceBelow >= MIN_PANEL_HEIGHT || spaceBelow >= spaceAbove) {
      const maxHeight = Math.max(MIN_PANEL_HEIGHT, Math.min(MAX_PANEL_HEIGHT, spaceBelow));
      return { top: rect.bottom + GAP, left: rect.left, width: rect.width, maxHeight };
    }

    const maxHeight = Math.max(MIN_PANEL_HEIGHT, Math.min(MAX_PANEL_HEIGHT, spaceAbove));
    return { top: rect.top - GAP - maxHeight, left: rect.left, width: rect.width, maxHeight };
  }

  function openPodcastDropdown() {
    const next = computePanelRect(podcastRef);
    if (next) setPanelPos(next);
    setPodcastOpen(true);
  }

  function openEpisodeDropdown() {
    const next = computePanelRect(episodeRef);
    if (next) setEpisodePanelPos(next);
    setEpisodeOpen(true);
  }

  // Click outside either trigger or its portal'd panel closes that dropdown
  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (!podcastRef.current?.contains(target) && !panelRef.current?.contains(target)) {
        setPodcastOpen(false);
      }
      if (!episodeRef.current?.contains(target) && !episodePanelRef.current?.contains(target)) {
        setEpisodeOpen(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, []);

  // Scrolling the page (or resizing — e.g. an on-screen keyboard opening on
  // mobile once the user taps the search field) would leave the portal panel
  // misaligned with its trigger, since it's positioned in viewport
  // coordinates. Reposition it from the trigger's current rect rather than
  // closing it — closing on scroll also caught scrolls of the panel's own
  // podcast list (scroll events don't bubble, so a capture-phase window
  // listener sees them too).
  //
  // Mobile keyboards resize the *visual* viewport, not the layout viewport —
  // window/document scroll & resize events don't reliably fire for that, so
  // a position computed only from those goes stale (the panel visibly
  // "floats" away from its trigger). visualViewport's own resize/scroll
  // events are what actually fire in that case, so listen there too.
  useEffect(() => {
    if (!podcastOpen) return;
    function reposition() {
      const next = computePanelRect(podcastRef);
      if (next) setPanelPos(next);
    }
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("scroll", reposition);
    };
  }, [podcastOpen]);

  useEffect(() => {
    if (!episodeOpen) return;
    function reposition() {
      const next = computePanelRect(episodeRef);
      if (next) setEpisodePanelPos(next);
    }
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("scroll", reposition);
    };
  }, [episodeOpen]);

  // Tracks which episode ID should be auto-sent once processing completes.
  // Using a ref avoids stale-closure issues inside the Realtime useEffect.
  const pendingSendRef = useRef<string | null>(null);

  // Load queued IDs from localStorage on mount
  useEffect(() => { setQueuedIds(readQueuedIds()); }, []);

  // Core send logic — shared by manual send and auto-send after processing
  const sendDigestForEpisode = useCallback(async (epId: string) => {
    setState("sending");
    setMessage("");
    try {
      const res = await fetch("/api/digest/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ episodeId: epId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setState("error");
        setMessage(data.error ?? "Failed to send digest");
      } else {
        setState("sent");
        setMessage(`Digest sent — ${data.count} insight${data.count !== 1 ? "s" : ""} from ${data.date}`);
        setTimeout(() => { setState("idle"); setMessage(""); }, 8000);
      }
    } catch {
      setState("error");
      setMessage("Network error — please try again");
    }
  }, []);

  // Subscribe to Supabase Realtime for queued episodes.
  // Watches two tables:
  //   - insights INSERT  → pipeline succeeded, mark episode processed + auto-send if pending
  //   - episode_queue INSERT/UPDATE → done or failed status
  useEffect(() => {
    const visibleQueued = episodes
      .filter((ep) => queuedIds.has(ep.id) && !ep.processed)
      .map((ep) => ep.id);
    if (visibleQueued.length === 0) return;

    function markDone(epId: string) {
      setEpisodes((prev) =>
        prev.map((ep) => ep.id === epId ? { ...ep, processed: true } : ep)
      );
      setQueuedIds((prev) => { const next = new Set(prev); next.delete(epId); return next; });
      removeQueuedId(epId);

      // Auto-send if user originally clicked "Process & Send Digest" for this episode
      if (pendingSendRef.current === epId) {
        pendingSendRef.current = null;
        sendDigestForEpisode(epId);
      }
    }

    function markFailed(epId: string, errMsg?: string) {
      setEpisodes((prev) =>
        prev.map((ep) => ep.id === epId ? { ...ep, processed: false } : ep)
      );
      setQueuedIds((prev) => { const next = new Set(prev); next.delete(epId); return next; });
      removeQueuedId(epId);
      pendingSendRef.current = null;
      setMessage(errMsg ?? "Processing failed — you can try again.");
      setState("error");
    }

    const supabase = getSupabaseBrowserClient();
    const channel = supabase
      .channel("queued-episode-updates")
      // insights INSERT → success
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "insights" },
        (payload) => {
          const epId = payload.new?.episode_id as string | undefined;
          if (!epId || !visibleQueued.includes(epId)) return;
          markDone(epId);
        }
      )
      // episode_queue INSERT or UPDATE → done or failed
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "episode_queue" },
        (payload) => {
          const row = payload.new as { episode_id?: string; status?: string; error_msg?: string } | undefined;
          if (!row?.episode_id || !visibleQueued.includes(row.episode_id)) return;
          if (row.status === "done") markDone(row.episode_id);
          else if (row.status === "failed") markFailed(row.episode_id, row.error_msg ?? undefined);
        }
      )
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [queuedIds, episodes, sendDigestForEpisode]);

  const selectedEpisode = episodes.find((e) => e.id === episodeId);

  function epStatus(ep: EpisodeItem): EpisodeStatus {
    if (ep.processed) return "processed";
    if (queuedIds.has(ep.id)) return "queued";
    return "unprocessed";
  }

  const selectedStatus: EpisodeStatus = selectedEpisode ? epStatus(selectedEpisode) : "unprocessed";

  const loadEpisodes = useCallback(async (sid: string) => {
    setEpisodeQuery("");
    if (!sid) { setEpisodes([]); setEpisodeId(""); return; }
    setState("loading-episodes");
    setEpisodes([]);
    setEpisodeId("");
    setMessage("");
    try {
      const res = await fetch(`/api/digest/episodes?sourceId=${encodeURIComponent(sid)}&includeAll=true`);
      const data: EpisodeItem[] = await res.json();
      setEpisodes(data);
    } catch {
      setMessage("Failed to load episodes");
    } finally {
      setState("idle");
    }
  }, []);

  useEffect(() => { loadEpisodes(sourceId); }, [sourceId, loadEpisodes]);

  async function handleSend() {
    if (!selectedEpisode) return;
    await sendDigestForEpisode(selectedEpisode.id);
  }

  async function handleProcess() {
    if (!selectedEpisode) return;
    setState("processing");
    setMessage("");
    try {
      const res = await fetch("/api/digest/process", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceId,
          audioUrl: selectedEpisode.audioUrl,
          episodeId: selectedEpisode.id,
          episodeTitle: selectedEpisode.title,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setState("error");
        setMessage(data.error ?? "Failed to queue processing");
        return;
      }
      // Mark this episode for auto-send when processing completes
      pendingSendRef.current = selectedEpisode.id;

      persistQueuedId(selectedEpisode.id);
      setQueuedIds(readQueuedIds());

      setState("queued");
      setMessage("");
    } catch {
      setState("error");
      setMessage("Network error — please try again");
    }
  }

  const busy = state === "sending" || state === "processing" || state === "loading-episodes";

  function epLabel(ep: EpisodeItem): string {
    const status = epStatus(ep);
    const prefix = status === "processed" ? "✓ " : status === "queued" ? "⏳ " : "○ ";
    const date = ep.publishedAt ? ` (${formatDate(ep.publishedAt)})` : "";
    return `${prefix}${ep.title}${date}`;
  }

  // Is the currently-selected episode the one pending auto-send?
  const isAutoSendPending = selectedEpisode && pendingSendRef.current === selectedEpisode.id;

  const selectedSource = subscribedSources.find((s) => s.id === sourceId);
  const filteredSources = podcastQuery
    ? subscribedSources.filter((s) => s.name.toLowerCase().includes(podcastQuery.toLowerCase()))
    : subscribedSources;

  const filteredEpisodes = episodeQuery
    ? episodes.filter((ep) => ep.title.toLowerCase().includes(episodeQuery.toLowerCase()))
    : episodes;

  return (
    <div className="space-y-3">
      {/* Podcast selector */}
      <div className="space-y-1.5">
        <label className="text-xs font-medium" style={{ color: "var(--txt-3)" }}>Podcast</label>
        <div ref={podcastRef} className="relative">
          <button
            type="button"
            onClick={() => (podcastOpen ? setPodcastOpen(false) : openPodcastDropdown())}
            disabled={busy}
            className="input flex items-center justify-between gap-2 disabled:opacity-60"
          >
            <span className="truncate" style={{ color: selectedSource ? "var(--txt-1)" : "var(--txt-4)" }}>
              {selectedSource ? selectedSource.name : "— choose a podcast —"}
            </span>
            <ChevronDown
              className="w-4 h-4 flex-shrink-0 transition-transform"
              style={{ color: "var(--txt-4)", transform: podcastOpen ? "rotate(180deg)" : undefined }}
            />
          </button>
        </div>
      </div>

      {podcastOpen && typeof document !== "undefined" && createPortal(
        <div
          ref={panelRef}
          className="fixed rounded-xl border shadow-xl overflow-hidden flex flex-col"
          style={{
            top: panelPos.top,
            left: panelPos.left,
            width: panelPos.width,
            maxHeight: panelPos.maxHeight,
            zIndex: 100,
            background: "var(--bg-nav)",
            borderColor: "var(--bdr-hov)",
          }}
        >
          <div className="relative p-2 border-b flex-shrink-0" style={{ borderColor: "var(--bdr)" }}>
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: "var(--txt-4)" }} />
            <input
              value={podcastQuery}
              onChange={(e) => setPodcastQuery(e.target.value)}
              placeholder="Search podcasts…"
              className="input"
              style={{ paddingLeft: "2.25rem" }}
              autoComplete="off"
            />
          </div>
          <ul className="overflow-y-auto" style={{ minHeight: 0 }}>
            {filteredSources.length === 0 ? (
              <li className="px-3 py-2.5 text-xs" style={{ color: "var(--txt-4)" }}>No podcasts match.</li>
            ) : (
              filteredSources.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setSourceId(s.id);
                      setPodcastOpen(false);
                      setPodcastQuery("");
                    }}
                    className="w-full text-left px-3 py-2.5 text-sm transition-colors hover:opacity-80"
                    style={{
                      color: "var(--txt-1)",
                      background: s.id === sourceId ? "var(--bg-elevated)" : "transparent",
                    }}
                  >
                    {s.name}
                  </button>
                </li>
              ))
            )}
          </ul>
        </div>,
        document.body
      )}

      {/* Episode selector */}
      {sourceId && (
        <div className="space-y-1.5">
          <label className="text-xs font-medium" style={{ color: "var(--txt-3)" }}>Episode</label>
          {state === "loading-episodes" ? (
            <div className="flex items-center gap-2 py-2 text-xs" style={{ color: "var(--txt-4)" }}>
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading episodes…
            </div>
          ) : episodes.length === 0 ? (
            <p className="text-xs py-2" style={{ color: "var(--txt-4)" }}>No episodes found.</p>
          ) : (
            <div ref={episodeRef} className="relative">
              <button
                type="button"
                onClick={() => (episodeOpen ? setEpisodeOpen(false) : openEpisodeDropdown())}
                disabled={busy}
                className="input flex items-center justify-between gap-2 disabled:opacity-60"
              >
                <span className="truncate" style={{ color: selectedEpisode ? "var(--txt-1)" : "var(--txt-4)" }}>
                  {selectedEpisode ? epLabel(selectedEpisode) : "— choose an episode —"}
                </span>
                <ChevronDown
                  className="w-4 h-4 flex-shrink-0 transition-transform"
                  style={{ color: "var(--txt-4)", transform: episodeOpen ? "rotate(180deg)" : undefined }}
                />
              </button>
            </div>
          )}
        </div>
      )}

      {episodeOpen && typeof document !== "undefined" && createPortal(
        <div
          ref={episodePanelRef}
          className="fixed rounded-xl border shadow-xl overflow-hidden flex flex-col"
          style={{
            top: episodePanelPos.top,
            left: episodePanelPos.left,
            width: episodePanelPos.width,
            maxHeight: episodePanelPos.maxHeight,
            zIndex: 100,
            background: "var(--bg-nav)",
            borderColor: "var(--bdr-hov)",
          }}
        >
          <div className="relative p-2 border-b flex-shrink-0" style={{ borderColor: "var(--bdr)" }}>
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none" style={{ color: "var(--txt-4)" }} />
            <input
              value={episodeQuery}
              onChange={(e) => setEpisodeQuery(e.target.value)}
              placeholder="Search episodes…"
              className="input"
              style={{ paddingLeft: "2.25rem" }}
              autoComplete="off"
            />
          </div>
          <ul className="overflow-y-auto" style={{ minHeight: 0 }}>
            {filteredEpisodes.length === 0 ? (
              <li className="px-3 py-2.5 text-xs" style={{ color: "var(--txt-4)" }}>No episodes match.</li>
            ) : (
              filteredEpisodes.map((ep) => (
                <li key={ep.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setEpisodeId(ep.id);
                      setState("idle");
                      setMessage("");
                      setEpisodeOpen(false);
                      setEpisodeQuery("");
                    }}
                    className="w-full text-left px-3 py-2.5 text-sm transition-colors hover:opacity-80"
                    style={{
                      color: "var(--txt-1)",
                      background: ep.id === episodeId ? "var(--bg-elevated)" : "transparent",
                    }}
                  >
                    {epLabel(ep)}
                  </button>
                </li>
              ))
            )}
          </ul>
        </div>,
        document.body
      )}

      {/* Legend */}
      {episodes.length > 0 && (
        <p className="text-xs" style={{ color: "var(--txt-4)" }}>
          ✓ = insights ready · ⏳ = processing queued · ○ = not yet processed
        </p>
      )}

      {/* Action button */}
      {episodeId && selectedEpisode && (
        <div className="space-y-2 pt-1">
          <button
            type="button"
            onClick={() => router.push(`/ask?episode=${encodeURIComponent(selectedEpisode.id)}`)}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors border"
            style={{ background: "var(--bg-elevated)", borderColor: "var(--bdr)", color: "var(--txt-2)" }}
          >
            <Sparkles className="w-4 h-4" style={{ color: "var(--acc)" }} />
            Ask AI about this episode
          </button>

          {selectedStatus === "processed" && (
            <button
              type="button"
              onClick={handleSend}
              disabled={busy || state === "sent"}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors border disabled:opacity-60"
              style={{
                background:  state === "sent" ? "var(--bg-elevated)" : "var(--acc)",
                borderColor: state === "sent" ? "var(--bdr)" : "var(--acc)",
                color:       state === "sent" ? "var(--txt-2)" : "#fff",
              }}
            >
              {state === "sending" && <Loader2 className="w-4 h-4 animate-spin" />}
              {state === "sent"    && <CheckCircle className="w-4 h-4" style={{ color: "#34D399" }} />}
              {(state === "idle" || state === "error") && <Send className="w-4 h-4" />}
              {state === "sending" ? "Sending…" : state === "sent" ? "Digest sent!" : "Send Episode Digest"}
            </button>
          )}

          {selectedStatus === "queued" && (
            <button
              type="button"
              disabled
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium disabled:opacity-60 text-white"
              style={{ background: "#6b7280" }}
            >
              <Clock className="w-4 h-4 animate-pulse" />
              {isAutoSendPending ? "Processing — will send when ready…" : "Processing Queued"}
            </button>
          )}

          {selectedStatus === "unprocessed" && (
            <button
              type="button"
              onClick={handleProcess}
              disabled={busy || state === "queued"}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-60 text-white"
              style={{ background: state === "queued" ? "#6b7280" : "#7c3aed" }}
            >
              {state === "processing"
                ? <Loader2 className="w-4 h-4 animate-spin" />
                : state === "queued"
                ? <CheckCircle className="w-4 h-4" style={{ color: "#34D399" }} />
                : <Zap className="w-4 h-4" />}
              {state === "processing" ? "Queueing…" : state === "queued" ? "Queued!" : "Process & Send Digest"}
            </button>
          )}

          {/* Status / help messages */}
          {(state === "queued" || selectedStatus === "queued") && state !== "error" && (
            <p className="text-xs" style={{ color: "var(--txt-4)" }}>
              {isAutoSendPending
                ? "Processing in background (~3–5 min) — digest will be emailed to you automatically when done."
                : "Processing in background — select this episode again and click \"Send Episode Digest\" when the ⏳ turns to ✓."}
            </p>
          )}

          {message && state !== "queued" && selectedStatus !== "queued" && (
            <p className="text-xs flex items-start gap-1.5" style={{ color: state === "error" ? "#F87171" : "var(--txt-4)" }}>
              {state === "error" && <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />}
              {message}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function formatDate(raw: string): string {
  try {
    return new Date(raw).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return raw;
  }
}
