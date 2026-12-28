import nodemailer from "nodemailer";
import type { Insight } from "./db";
import type { InsightRow, TrendingSource } from "./recommendations";

const DOMAIN_COLORS: Record<string, string> = {
  "Technology & AI":          "#3b82f6",
  "Business & Startups":      "#10b981",
  "Health & Science":         "#ec4899",
  "Finance & Investing":      "#f59e0b",
  "Leadership & Productivity":"#8b5cf6",
  "Society & Culture":        "#ef4444",
  "Gaming": "#d946ef",
  "Weather": "#0ea5e9",
  "Other":                    "#6b7280",
};

export interface EmailContent {
  subject: string;
  html: string;
  text: string;
}

export async function sendEmail(to: string, content: EmailContent): Promise<void> {
  const sender  = process.env.GMAIL_SENDER;
  const appPass = process.env.GMAIL_APP_PASSWORD;
  if (!sender || !appPass) throw new Error("GMAIL_SENDER or GMAIL_APP_PASSWORD not configured");

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: sender, pass: appPass },
  });

  await transporter.sendMail({ from: `"Podcast Insights" <${sender}>`, to, ...content });
}

export function sendDigestEmail(
  to: string,
  date: string,
  insightsByDomain: Record<string, Insight[]>,
): Promise<void> {
  return sendEmail(to, buildDailyDigest(date, insightsByDomain));
}

export function buildDailyDigest(date: string, insightsByDomain: Record<string, Insight[]>): EmailContent {
  return {
    subject: `Podcast Insights — ${date}`,
    html: renderHtml(date, insightsByDomain),
    text: renderText(date, insightsByDomain),
  };
}

// ── Weekly-frequency digest: mirrors the worker's _render_week_summary_* ──

const TEASER_CHARS = 220;

/** Whole sentences up to TEASER_CHARS; a long first sentence is cut at a word. */
export function teaser(summary: string): string {
  const text = summary.split(/\s+/).filter(Boolean).join(" ");
  if (text.length <= TEASER_CHARS) return text;
  let kept = "";
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const candidate = `${kept} ${sentence}`.trim();
    if (candidate.length > TEASER_CHARS) break;
    kept = candidate;
  }
  if (kept) return kept;
  const cut = text.slice(0, TEASER_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : cut.length)}…`;
}

export function buildWeeklyDigest(
  period: string,
  insightsByDomain: Record<string, Insight[]>,
  appUrl: string,
): EmailContent {
  const total = Object.values(insightsByDomain).reduce((n, group) => n + group.length, 0);
  const text = [`PODCAST INSIGHTS — WEEKLY DIGEST, ${period}`, "=".repeat(55), ""];
  let sections = "";

  for (const [domain, insights] of Object.entries(insightsByDomain)) {
    text.push(`[${domain.toUpperCase()}]`, "");
    let cards = "";
    for (const ins of insights) {
      const title = [ins.source_name, ins.episode_title].filter(Boolean).join(" — ") || domain;
      const url = `${appUrl}/insight/${ins.id}`;
      text.push(`  ${title} (${ins.date})`, `  ${teaser(ins.summary)}`, `  Read the full insight: ${url}`, "");
      cards += `
        <div style="background:#fff;border-radius:8px;padding:16px;margin-bottom:10px;border:1px solid #e5e7eb;">
          <p style="color:#111;font-size:14px;font-weight:600;margin:0 0 2px;">${esc(title)}</p>
          <p style="color:#9ca3af;font-size:12px;margin:0 0 8px;">${esc(ins.date)}</p>
          <p style="color:#374151;font-size:14px;line-height:1.5;margin:0 0 8px;">${esc(teaser(ins.summary))}</p>
          <a href="${esc(url)}" style="color:#c2410c;font-size:13px;font-weight:600;text-decoration:none;">Read the full insight &rarr;</a>
        </div>`;
    }
    sections += `
      <div style="margin-bottom:24px;">
        <h2 style="font-size:13px;color:#6b7280;margin:0 0 10px;text-transform:uppercase;">${esc(domain)}</h2>
        ${cards}
      </div>`;
  }

  return {
    subject: `Podcast Insights — Weekly Digest, ${period}`,
    text: text.join("\n"),
    html: page(`
      <h1 style="font-size:22px;color:#111;margin-bottom:4px;">Your Week in Podcasts</h1>
      <p style="color:#6b7280;margin:0 0 28px;">${esc(period)} &middot; ${total} insight${total === 1 ? "" : "s"}</p>
      ${sections}
      <p style="color:#9ca3af;font-size:12px;text-align:center;margin-top:32px;">Change your digest settings on your profile page.</p>`),
  };
}

// ── Weekly recommendations: mirrors the worker's _render_weekly_* ──

export function buildRecommendationsEmail(
  weekOf: string,
  insights: InsightRow[],
  sources: TrendingSource[],
): EmailContent {
  const text = [`YOUR WEEKLY PODCAST ROUNDUP — Week of ${weekOf}`, "=".repeat(55), ""];
  if (insights.length) {
    text.push("BEST INSIGHTS THIS WEEK", "-".repeat(30), "");
    for (const ins of insights) {
      text.push(`  ${ins.summary}`, ...(ins.key_points ?? []).slice(0, 3).map((p) => `    • ${p}`), "");
    }
  }
  if (sources.length) {
    text.push("PODCASTS YOU MIGHT LIKE", "-".repeat(30), "");
    text.push(...sources.map((s) => `  ${s.name} (${s.domain}) — ${s.insight_count} episode(s) this week`), "");
  }
  text.push("Update preferences at your profile page.");

  const insightCards = insights.map((ins) => `
    <div style="background:#fff;border-radius:8px;padding:20px;margin-bottom:12px;border:1px solid #e5e7eb;">
      <p style="color:#374151;margin:0 0 10px;">${esc(ins.summary)}</p>
      <ul style="color:#374151;margin:0;padding-left:20px;line-height:1.6;font-size:13px;">${(ins.key_points ?? []).slice(0, 3).map((p) => `<li>${esc(p)}</li>`).join("")}</ul>
    </div>`).join("");
  const sourceCards = sources.map((s) => `
    <div style="background:#fff;border-radius:8px;padding:16px;margin-bottom:10px;border:1px solid #e5e7eb;">
      <p style="font-weight:600;color:#111;margin:0 0 4px;font-size:14px;">${esc(s.name)}</p>
      <span style="background:${DOMAIN_COLORS[s.domain] ?? "#6b7280"};color:#fff;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:700;">${esc(s.domain)}</span>
      <span style="color:#6b7280;font-size:12px;margin-left:8px;">${s.insight_count} ep this week</span>
    </div>`).join("");

  return {
    subject: `Your Weekly Podcast Roundup — Week of ${weekOf}`,
    text: text.join("\n"),
    html: page(`
      <h1 style="font-size:22px;color:#111;margin-bottom:4px;">Your Weekly Podcast Roundup</h1>
      <p style="color:#6b7280;margin:0 0 28px;">Week of ${esc(weekOf)}</p>
      ${insights.length ? `<div style="margin-bottom:32px;"><h2 style="font-size:16px;color:#111;margin:0 0 16px;">Best Insights This Week</h2>${insightCards}</div>` : ""}
      ${sources.length ? `<div style="margin-bottom:32px;"><h2 style="font-size:16px;color:#111;margin:0 0 8px;">Podcasts You Might Like</h2><p style="color:#9ca3af;font-size:12px;margin:0 0 16px;">Active in your domains this week — not yet in your subscriptions.</p>${sourceCards}</div>` : ""}
      <p style="color:#9ca3af;font-size:12px;text-align:center;margin-top:32px;">Update preferences at your profile page.</p>`),
  };
}

function page(inner: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f9fafb;margin:0;padding:24px;">
    <div style="max-width:680px;margin:0 auto;">${inner}
    </div>
  </body></html>`;
}

function renderHtml(date: string, insightsByDomain: Record<string, Insight[]>): string {
  const sections = Object.entries(insightsByDomain).map(([domain, insights]) => {
    const color = DOMAIN_COLORS[domain] ?? "#6b7280";
    const cards = insights.map((ins) => {
      const points  = ins.key_points.map((p) => `<li>${esc(p)}</li>`).join("");
      const quotes  = ins.key_quotes.map((q) =>
        `<blockquote style="border-left:3px solid ${color};margin:8px 0;padding:6px 12px;color:#555;">"${esc(q)}"</blockquote>`
      ).join("");
      const actions = ins.action_items.length
        ? `<strong style="color:#111;font-size:13px;">Action Items</strong>
           <ul style="color:#374151;margin:8px 0;padding-left:20px;line-height:1.6;">
             ${ins.action_items.map((a) => `<li>${esc(a)}</li>`).join("")}
           </ul>`
        : "";
      const sourceLine = ins.source_name
        ? `<p style="font-size:11px;color:#9ca3af;margin:0 0 8px;">${esc(ins.source_name)}${ins.episode_title ? ` · ${esc(ins.episode_title)}` : ""}</p>`
        : "";
      return `
        <div style="background:#fff;border-radius:8px;padding:20px;margin-bottom:16px;border:1px solid #e5e7eb;box-shadow:0 1px 3px rgba(0,0,0,.06);">
          ${sourceLine}
          <p style="color:#374151;margin:0 0 12px;">${esc(ins.summary)}</p>
          <strong style="color:#111;font-size:13px;">Key Points</strong>
          <ul style="color:#374151;margin:8px 0 12px;padding-left:20px;line-height:1.6;">${points}</ul>
          ${quotes}
          ${actions}
        </div>`;
    }).join("");

    return `
      <div style="margin-bottom:32px;">
        <div style="display:inline-block;background:${color};color:#fff;padding:4px 12px;border-radius:4px;font-size:12px;font-weight:700;margin-bottom:16px;">
          ${esc(domain.toUpperCase())}
        </div>
        ${cards}
      </div>`;
  }).join("");

  return `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f9fafb;margin:0;padding:24px;">
    <div style="max-width:680px;margin:0 auto;">
      <h1 style="font-size:22px;color:#111;margin-bottom:4px;">🎙 Podcast Insights</h1>
      <p style="color:#6b7280;margin:0 0 28px;">${esc(date)}</p>
      ${sections}
      <p style="color:#9ca3af;font-size:12px;text-align:center;margin-top:32px;">
        Manage your digest preferences in your <a href="${process.env.NEXT_PUBLIC_SITE_URL ?? ""}/profile" style="color:#9ca3af;">Profile</a>.
      </p>
    </div>
  </body></html>`;
}

function renderText(date: string, insightsByDomain: Record<string, Insight[]>): string {
  const lines = [`PODCAST INSIGHTS — ${date}`, "=".repeat(50), ""];
  for (const [domain, insights] of Object.entries(insightsByDomain)) {
    lines.push(`[${domain.toUpperCase()}]`, "");
    for (const ins of insights) {
      if (ins.source_name) lines.push(`  ${ins.source_name}${ins.episode_title ? ` · ${ins.episode_title}` : ""}`, "");
      lines.push(`  ${ins.summary}`, "", "  KEY POINTS:");
      ins.key_points.forEach((p) => lines.push(`    • ${p}`));
      if (ins.action_items.length) {
        lines.push("", "  ACTION ITEMS:");
        ins.action_items.forEach((a) => lines.push(`    → ${a}`));
      }
      lines.push("");
    }
    lines.push("-".repeat(40));
  }
  return lines.join("\n");
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
