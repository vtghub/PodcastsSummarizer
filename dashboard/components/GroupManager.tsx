"use client";

import { useState } from "react";
import { Check, Loader2, Pencil, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { GROUP_COLORS, MAX_GROUP_NAME, listGroups, type GroupDef, type Grouping, type UserGroup } from "@/lib/groups";

interface Props {
  grouping: Grouping;
  counts: Record<string, number>;
  onChange: (next: Grouping) => void;
  onClose: () => void;
}

type Draft = { key: string | null; name: string; color: string };

const NEW_DRAFT: Draft = { key: null, name: "", color: "gen" };

/** Dialog for creating, renaming, recolouring and removing personal groups. */
export default function GroupManager({ grouping, counts, onChange, onClose }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const groups = listGroups(grouping);

  function edit(next: Draft | null) {
    setDraft(next);
    setError("");
  }

  async function request(url: string, method: string, body?: object) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "Something went wrong. Please try again.");
        return null;
      }
      return data as { group?: UserGroup };
    } catch {
      setError("Network error. Please try again.");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const { key, color } = draft;
    const name = draft.name.trim();
    const target = groups.find((g) => g.key === key);
    const rowId = target?.custom ? target.key : target?.overrideId;

    if (rowId) {
      if (!(await request(`/api/groups/${rowId}`, "PATCH", { name, color }))) return;
      onChange({ ...grouping, groups: grouping.groups.map((g) => (g.id === rowId ? { ...g, name, color } : g)) });
    } else {
      const data = await request("/api/groups", "POST", { name, color, baseDomain: target?.key ?? null });
      if (!data?.group) return;
      onChange({ ...grouping, groups: [...grouping.groups, data.group] });
    }
    edit(null);
  }

  async function remove(group: GroupDef) {
    const rowId = group.custom ? group.key : group.overrideId;
    if (!rowId) return;
    if (group.custom && !confirm(`Delete "${group.name}"? Its podcasts go back to their default groups.`)) return;
    if (!(await request(`/api/groups/${rowId}`, "DELETE"))) return;
    onChange({
      groups: grouping.groups.filter((g) => g.id !== rowId),
      assignments: grouping.assignments.filter((a) => a.group_id !== rowId),
    });
    edit(null);
  }

  const form = draft && (
    <form onSubmit={save} className="space-y-3 rounded-xl border p-3" style={{ borderColor: "var(--acc)", background: "var(--bg-elevated)" }}>
      <input
        autoFocus
        required
        maxLength={MAX_GROUP_NAME}
        value={draft.name}
        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        placeholder="Group name"
        aria-label="Group name"
        className="input"
      />
      <div className="flex flex-wrap gap-2" role="group" aria-label="Colour">
        {GROUP_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => setDraft({ ...draft, color: c })}
            aria-label={`Colour ${c}`}
            aria-pressed={draft.color === c}
            className="w-6 h-6 rounded-full flex items-center justify-center"
            style={{ background: `var(--d-${c}-dot)` }}
          >
            {draft.color === c && <Check className="w-3.5 h-3.5 text-white" />}
          </button>
        ))}
      </div>
      {error && <p role="alert" className="text-xs" style={{ color: "#F87171" }}>{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => edit(null)} className="px-3 py-1.5 rounded-lg text-xs border" style={{ borderColor: "var(--bdr)", color: "var(--txt-2)" }}>
          Cancel
        </button>
        <button type="submit" disabled={busy} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white disabled:opacity-50" style={{ background: "var(--acc)" }}>
          {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          Save
        </button>
      </div>
    </form>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm px-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Manage groups"
        className="w-full max-w-md max-h-[85vh] flex flex-col rounded-2xl border shadow-2xl"
        style={{ background: "var(--bg-nav)", borderColor: "var(--bdr-hov)" }}
      >
        <div className="flex items-start justify-between gap-4 p-5 pb-3">
          <div>
            <h2 className="text-lg font-semibold" style={{ color: "var(--txt-1)" }}>Manage groups</h2>
            <p className="text-xs mt-0.5" style={{ color: "var(--txt-3)" }}>Only you see these changes.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ color: "var(--txt-4)" }}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="overflow-y-auto px-5 pb-5 space-y-1.5">
          {draft && draft.key === null ? form : (
            <button
              type="button"
              onClick={() => edit(NEW_DRAFT)}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl border border-dashed text-sm font-medium"
              style={{ borderColor: "var(--bdr-hov)", color: "var(--acc-txt)" }}
            >
              <Plus className="w-4 h-4" /> New group
            </button>
          )}
          {!draft && error && <p role="alert" className="text-xs" style={{ color: "#F87171" }}>{error}</p>}

          {groups.map((group) =>
            draft?.key === group.key ? (
              <div key={group.key}>{form}</div>
            ) : (
              <div key={group.key} className="flex items-center gap-2 px-3 py-1.5 rounded-xl" style={{ background: "var(--bg-surface)" }}>
                <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: `var(--d-${group.color}-dot)` }} />
                <div className="min-w-0 flex-1">
                  <p className="text-sm truncate" style={{ color: "var(--txt-1)" }}>{group.name}</p>
                  {!group.custom && group.name !== group.key && (
                    <p className="text-[0.65rem] truncate" style={{ color: "var(--txt-4)" }}>Default: {group.key}</p>
                  )}
                </div>
                <span className="text-xs tabular-nums" style={{ color: "var(--txt-4)" }}>{counts[group.key] ?? 0}</span>
                <button type="button" onClick={() => edit({ key: group.key, name: group.name, color: group.color })} aria-label={`Edit ${group.name}`} title="Rename or recolour" className="p-1.5" style={{ color: "var(--txt-3)" }}>
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                {group.custom ? (
                  <button type="button" disabled={busy} onClick={() => remove(group)} aria-label={`Delete ${group.name}`} title="Delete group" className="p-1.5" style={{ color: "var(--txt-3)" }}>
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <button type="button" disabled={busy || !group.overrideId} onClick={() => remove(group)} aria-label={`Reset ${group.name}`} title="Reset to default" className="p-1.5 disabled:opacity-20" style={{ color: "var(--txt-3)" }}>
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}
