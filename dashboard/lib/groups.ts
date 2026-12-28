/**
 * Personal podcast groups — pure logic, safe for client and server.
 *
 * A group's `key` is stable across renames: built-in groups use their domain
 * name, custom groups use their UUID.
 */
import { DOMAINS, domainColorKey } from "@/lib/domain-colors";

/** Colour keys that have --d-<key>-* tokens in every theme. */
export const GROUP_COLORS = ["tech", "biz", "hlth", "fin", "lead", "soc", "game", "wx", "gen", "oth"] as const;
export const MAX_GROUP_NAME = 40;
export const MAX_CUSTOM_GROUPS = 20;

export interface UserGroup {
  id: string;
  name: string;
  color: string;
  base_domain: string | null;
}

export interface SourceAssignment {
  source_id: string;
  group_id: string | null;
  domain: string | null;
}

export interface Grouping {
  groups: UserGroup[];
  assignments: SourceAssignment[];
}

export const EMPTY_GROUPING: Grouping = { groups: [], assignments: [] };

export interface GroupDef {
  key: string;
  name: string;
  color: string;
  custom: boolean;
  /** Built-in group the user has renamed or recoloured (holds the override row id). */
  overrideId?: string;
}

/** Built-in groups (with the user's names/colours) in canonical order, then custom groups. */
export function listGroups(grouping: Grouping): GroupDef[] {
  const builtIn = DOMAINS.map((domain): GroupDef => {
    const override = grouping.groups.find((g) => g.base_domain === domain);
    return {
      key: domain,
      name: override?.name ?? domain,
      color: override?.color ?? domainColorKey(domain),
      custom: false,
      overrideId: override?.id,
    };
  });
  const custom = grouping.groups
    .filter((g) => !g.base_domain)
    .map((g): GroupDef => ({ key: g.id, name: g.name, color: g.color, custom: true }));
  return [...builtIn, ...custom];
}

/** The group a podcast belongs to for this user: their assignment, else its default domain. */
export function groupKeyFor(grouping: Grouping, sourceId: string, defaultDomain: string): string {
  const a = grouping.assignments.find((x) => x.source_id === sourceId);
  return a?.group_id ?? a?.domain ?? defaultDomain;
}

/** Bucket items by the user's groups, in group order. Unknown domains fall into "Other". */
export function groupItems<T>(
  grouping: Grouping,
  items: T[],
  sourceOf: (item: T) => { sourceId: string; domain: string }
): { group: GroupDef; items: T[] }[] {
  const groups = listGroups(grouping);
  const known = new Set(groups.map((g) => g.key));
  const byKey = new Map<string, T[]>();
  for (const item of items) {
    const { sourceId, domain } = sourceOf(item);
    let key = groupKeyFor(grouping, sourceId, domain);
    if (!known.has(key)) key = "Other";
    const bucket = byKey.get(key);
    if (bucket) bucket.push(item);
    else byKey.set(key, [item]);
  }
  return groups.filter((g) => byKey.has(g.key)).map((group) => ({ group, items: byKey.get(group.key)! }));
}

/** Returns an error message, or null when the name is usable. */
export function groupNameError(grouping: Grouping, name: string, ownKey?: string): string | null {
  if (!name) return "Enter a group name";
  if (name.length > MAX_GROUP_NAME) return `Group names are limited to ${MAX_GROUP_NAME} characters`;
  const lower = name.toLowerCase();
  if (listGroups(grouping).some((g) => g.key !== ownKey && g.name.toLowerCase() === lower)) {
    return "You already have a group with that name";
  }
  return null;
}
