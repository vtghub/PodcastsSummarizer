import { NextResponse } from "next/server";
import { getUserId } from "@/lib/auth";
import { DOMAINS } from "@/lib/domain-colors";
import { GROUP_COLORS, MAX_CUSTOM_GROUPS, groupNameError } from "@/lib/groups";
import { createGroup, getUserGrouping } from "@/lib/groups-db";

// POST { name, color, baseDomain? } — new custom group, or (with baseDomain) rename a built-in one
export async function POST(req: Request) {
  const userId = await getUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const color: string = body.color;
  const baseDomain: string | null = body.baseDomain ?? null;

  if (!(GROUP_COLORS as readonly string[]).includes(color)) {
    return NextResponse.json({ error: "Invalid colour" }, { status: 400 });
  }
  if (baseDomain !== null && !DOMAINS.includes(baseDomain)) {
    return NextResponse.json({ error: "Invalid group" }, { status: 400 });
  }

  const grouping = await getUserGrouping(userId);
  if (!grouping.available) {
    return NextResponse.json({ error: "Custom groups aren't set up yet" }, { status: 503 });
  }
  const nameError = groupNameError(grouping, name, baseDomain ?? undefined);
  if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });
  if (!baseDomain && grouping.groups.filter((g) => !g.base_domain).length >= MAX_CUSTOM_GROUPS) {
    return NextResponse.json({ error: `You can have up to ${MAX_CUSTOM_GROUPS} custom groups` }, { status: 400 });
  }

  const group = await createGroup(userId, { name, color, base_domain: baseDomain });
  return NextResponse.json({ group });
}
