import { NextResponse } from "next/server";
import { getUserId } from "@/lib/auth";
import { GROUP_COLORS, groupNameError } from "@/lib/groups";
import { deleteGroup, getUserGrouping, updateGroup } from "@/lib/groups-db";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  const body = await req.json().catch(() => ({}));
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const color: string = body.color;
  if (!(GROUP_COLORS as readonly string[]).includes(color)) {
    return NextResponse.json({ error: "Invalid colour" }, { status: 400 });
  }

  const grouping = await getUserGrouping(userId);
  const group = grouping.groups.find((g) => g.id === id);
  if (!group) return NextResponse.json({ error: "Group not found" }, { status: 404 });
  const nameError = groupNameError(grouping, name, group.base_domain ?? group.id);
  if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });

  await updateGroup(userId, id, { name, color });
  return NextResponse.json({ ok: true });
}

// Deletes a custom group, or resets a renamed built-in group to its default
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  await deleteGroup(userId, id);
  return NextResponse.json({ ok: true });
}
