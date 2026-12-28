import { describe, it, expect } from "vitest";
import { EMPTY_GROUPING, groupItems, groupNameError, listGroups, type Grouping } from "@/lib/groups";

const grouping: Grouping = {
  groups: [
    { id: "o1", name: "Money", color: "fin", base_domain: "Finance & Investing" },
    { id: "c1", name: "Commute", color: "wx", base_domain: null },
  ],
  assignments: [
    { source_id: "a", group_id: "c1", domain: null },
    { source_id: "b", group_id: null, domain: "Finance & Investing" },
  ],
};

const group = (ids: [string, string][], g: Grouping = grouping) =>
  groupItems(g, ids, ([sourceId, domain]) => ({ sourceId, domain })).map(
    (x) => [x.group.name, x.items.map((i) => i[0])]
  );

describe("personal groups", () => {
  it("applies assignments and renames, in built-in then custom order", () => {
    expect(group([["a", "Technology & AI"], ["b", "Technology & AI"], ["c", "Health & Science"]])).toEqual([
      ["Health & Science", ["c"]],
      ["Money", ["b"]],
      ["Commute", ["a"]],
    ]);
  });

  it("uses default domains when the user has no groups, and Other for unknown ones", () => {
    expect(group([["a", "Gaming"], ["b", "Nonsense"]], EMPTY_GROUPING)).toEqual([
      ["Gaming", ["a"]],
      ["Other", ["b"]],
    ]);
  });

  it("keeps the built-in key when renamed", () => {
    expect(listGroups(grouping).find((g) => g.name === "Money")?.key).toBe("Finance & Investing");
  });

  it("rejects empty and duplicate names, but allows a group to keep its own", () => {
    expect(groupNameError(grouping, "")).toBeTruthy();
    expect(groupNameError(grouping, "commute")).toBeTruthy();
    expect(groupNameError(grouping, "money")).toBeTruthy();
    expect(groupNameError(grouping, "Commute", "c1")).toBeNull();
    expect(groupNameError(grouping, "Weekend")).toBeNull();
  });
});
