import { NextResponse } from "next/server";
import { getUserId } from "@/lib/auth";
import { DOMAINS } from "@/lib/domain-colors";
import { getUserGrouping, setAssignment } from "@/lib/groups-db";

// PUT { sourceId, groupKey } — groupKey null returns the podcast to its default group
export async function PUT(req: Request) {
  const userId = await getUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { sourceId, groupKey } = await req.json().catch(() => ({}));
  if (typeof sourceId !== "string" || !sourceId) {
    return NextResponse.json({ error: "sourceId required" }, { status: 400 });
  }

  const isDomain = typeof groupKey === "string" && DOMAINS.includes(groupKey);
  if (groupKey !== null && !isDomain) {
    const grouping = await getUserGrouping(userId);
    if (!grouping.groups.some((g) => g.id === groupKey && !g.base_domain)) {
      return NextResponse.json({ error: "Invalid group" }, { status: 400 });
    }
  }

  await setAssignment(userId, {
    source_id: sourceId,
    group_id: groupKey !== null && !isDomain ? groupKey : null,
    domain: isDomain ? groupKey : null,
  });
  return NextResponse.json({ ok: true });
}
