import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { getUser } from "@/lib/auth";
import { getInsightsByEpisode } from "@/lib/db";
import { sendDigestEmail, sendEmail } from "@/lib/email";
import { appUrlFor, buildProfileEmail } from "@/lib/profile-email";

export async function POST(req: NextRequest) {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const episodeId: string | undefined = body?.episodeId;

    // ── Single-episode digest ─────────────────────────────────────────────────
    if (episodeId) {
      const insights = await getInsightsByEpisode(episodeId);
      if (insights.length === 0)
        return NextResponse.json({ error: "No insights found for this episode" }, { status: 404 });

      const date = insights[0].date;
      const byDomain: Record<string, typeof insights> = {};
      for (const ins of insights) (byDomain[ins.domain] ??= []).push(ins);

      await sendDigestEmail(user.email!, date, byDomain);
      revalidatePath("/dashboard");
      return NextResponse.json({ ok: true, date, count: insights.length });
    }

    // ── Profile page "Send now": email digest or weekly recommendations ───────
    const email = await buildProfileEmail(
      user.id,
      body?.type === "recommendations" ? "recommendations" : "digest",
      { frequency: body?.frequency, domains: body?.domains, timezone: body?.timezone },
      appUrlFor(req),
    );
    if (!email.ok) return NextResponse.json({ error: email.error }, { status: 404 });

    await sendEmail(user.email!, email.content);
    revalidatePath("/dashboard");
    return NextResponse.json({ ok: true, summary: email.summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Internal server error";
    console.error("[digest/send]", err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
