/**
 * Server-side storage for personal groups. Every query is scoped by user_id
 * because the service-role client bypasses RLS.
 */
import { EMPTY_GROUPING, type Grouping, type SourceAssignment, type UserGroup } from "@/lib/groups";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabase";

/**
 * `available` is false for guests, local SQLite dev, or when migration 026 has
 * not been applied yet — pages then render the default groups.
 */
export async function getUserGrouping(userId: string | null): Promise<Grouping & { available: boolean }> {
  if (!userId || !isSupabaseConfigured()) return { ...EMPTY_GROUPING, available: false };
  const sb = getSupabaseClient();
  const [groups, assignments] = await Promise.all([
    sb.from("user_groups").select("id, name, color, base_domain").eq("user_id", userId).order("created_at"),
    sb.from("user_source_groups").select("source_id, group_id, domain").eq("user_id", userId),
  ]);
  if (groups.error || assignments.error) return { ...EMPTY_GROUPING, available: false };
  return {
    groups: (groups.data ?? []) as UserGroup[],
    assignments: (assignments.data ?? []) as SourceAssignment[],
    available: true,
  };
}

export async function createGroup(
  userId: string,
  fields: { name: string; color: string; base_domain: string | null }
): Promise<UserGroup> {
  const { data, error } = await getSupabaseClient()
    .from("user_groups")
    .upsert({ user_id: userId, ...fields }, { onConflict: "user_id,base_domain" })
    .select("id, name, color, base_domain")
    .single();
  if (error) throw error;
  return data as UserGroup;
}

export async function updateGroup(userId: string, id: string, fields: { name: string; color: string }) {
  const { error } = await getSupabaseClient()
    .from("user_groups").update(fields).eq("user_id", userId).eq("id", id);
  if (error) throw error;
}

export async function deleteGroup(userId: string, id: string) {
  const { error } = await getSupabaseClient()
    .from("user_groups").delete().eq("user_id", userId).eq("id", id);
  if (error) throw error;
}

export async function setAssignment(userId: string, assignment: SourceAssignment) {
  const sb = getSupabaseClient();
  const { error } =
    assignment.group_id || assignment.domain
      ? await sb.from("user_source_groups").upsert({ user_id: userId, ...assignment }, { onConflict: "user_id,source_id" })
      : await sb.from("user_source_groups").delete().eq("user_id", userId).eq("source_id", assignment.source_id);
  if (error) throw error;
}
