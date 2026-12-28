import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { makeInsight } from "../helpers/insight";

// Mock InsightCard to avoid rendering its full complexity
vi.mock("@/components/InsightCard", () => ({
  default: ({ insight }: { insight: { id: string } }) => (
    <div data-testid={`card-${insight.id}`} />
  ),
}));

// Realtime subscription needs no real client in tests
vi.mock("@/lib/supabase-browser", () => {
  const channel = { on: () => channel, subscribe: () => channel };
  return { getSupabaseBrowserClient: () => ({ channel: () => channel, removeChannel: () => {} }) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

import DomainInsightView from "@/components/DomainInsightView";
import { EMPTY_GROUPING, groupItems, type Grouping } from "@/lib/groups";

function buildGroups(domains: string[], grouping: Grouping = EMPTY_GROUPING) {
  const insights = domains.map((d, i) => makeInsight({ id: `ins-${i}`, domain: d, source_id: `src-${i}` }));
  return groupItems(grouping, insights, (ins) => ({ sourceId: ins.source_id, domain: ins.domain }));
}

beforeEach(() => {
  // Reset URL to plain /dashboard with no params
  vi.stubGlobal("location", { search: "", hash: "" });
});

describe("DomainInsightView — initial domain selection", () => {
  it("selects the first domain with content by default", () => {
    const groups = buildGroups(["Technology & AI", "Business & Startups"]);
    render(<DomainInsightView groups={groups} isAuthed={false} />);

    const techTab = screen.getByRole("button", { name: /Technology & AI/i });
    const bizTab  = screen.getByRole("button", { name: /Business & Startups/i });

    // "active" tab has aria-current or a different style; we check the card is rendered
    expect(screen.getByTestId("card-ins-0")).toBeInTheDocument();
    expect(screen.queryByTestId("card-ins-1")).not.toBeInTheDocument();
  });

  it("does NOT default to Business & Startups when Technology & AI comes first", () => {
    const groups = buildGroups(["Technology & AI", "Business & Startups"]);
    render(<DomainInsightView groups={groups} isAuthed={false} />);

    // Only the Technology & AI card should be visible
    expect(screen.getByTestId("card-ins-0")).toBeInTheDocument();
    expect(screen.queryByTestId("card-ins-1")).not.toBeInTheDocument();
  });

  it("selects first available domain even when Business & Startups is the only option", () => {
    const groups = buildGroups(["Business & Startups"]);
    render(<DomainInsightView groups={groups} isAuthed={false} />);

    expect(screen.getByTestId("card-ins-0")).toBeInTheDocument();
  });

  it("applies the ?domain= URL param to override the initial selection", () => {
    const groups = buildGroups(["Technology & AI", "Business & Startups"]);
    render(<DomainInsightView groups={groups} isAuthed={false} initialDomain="Business & Startups" />);

    // After mount effect runs, Business & Startups card should be shown
    expect(screen.getByTestId("card-ins-1")).toBeInTheDocument();
  });
});

describe("DomainInsightView — tab switching", () => {
  it("shows the correct cards when a different tab is clicked", () => {
    const groups = buildGroups(["Technology & AI", "Business & Startups"]);
    render(<DomainInsightView groups={groups} isAuthed={false} />);

    // Initially Technology & AI
    expect(screen.getByTestId("card-ins-0")).toBeInTheDocument();

    // Click Business & Startups tab
    const bizTab = screen.getByRole("button", { name: /Business & Startups/i });
    fireEvent.click(bizTab);

    expect(screen.getByTestId("card-ins-1")).toBeInTheDocument();
    expect(screen.queryByTestId("card-ins-0")).not.toBeInTheDocument();
  });

  it("renders a tab button for each domain", () => {
    const domains = ["Technology & AI", "Health & Science", "Society & Culture"];
    const groups = buildGroups(domains);
    render(<DomainInsightView groups={groups} isAuthed={false} />);

    domains.forEach((d) => {
      expect(screen.getByRole("button", { name: new RegExp(d.replace("&", "\\&"), "i") })).toBeInTheDocument();
    });
  });
});

describe("DomainInsightView — personal groups", () => {
  const grouping: Grouping = {
    groups: [{ id: "g1", name: "Commute", color: "wx", base_domain: null }],
    assignments: [{ source_id: "src-1", group_id: "g1", domain: null }],
  };

  it("shows a custom group tab and opens the tab holding the linked insight", () => {
    const groups = buildGroups(["Technology & AI", "Business & Startups"], grouping);
    render(
      <DomainInsightView groups={groups} isAuthed initialDomain="Business & Startups" initialInsightId="ins-1" />
    );

    expect(screen.getByRole("button", { name: /Commute/ })).toBeInTheDocument();
    expect(screen.getByTestId("card-ins-1")).toBeInTheDocument();
  });
});
