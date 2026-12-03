import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { appUrlFor, buildProfileEmail } from "@/lib/profile-email";

export async function GET(req: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const params = new URL(req.url).searchParams;
  try {
    const email = await buildProfileEmail(
      user.id,
      params.get("type") === "recommendations" ? "recommendations" : "digest",
      { frequency: params.get("frequency"), domains: params.get("domains"), timezone: params.get("timezone") },
      appUrlFor(req),
    );
    if (!email.ok) return NextResponse.json({ error: email.error }, { status: 404 });
    return new Response(email.content.html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  } catch (err) {
    console.error("[digest/preview]", err);
    return NextResponse.json({ error: "Could not build the preview" }, { status: 500 });
  }
}
