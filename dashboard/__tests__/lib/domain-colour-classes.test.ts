import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DOMAINS, domainColorKey } from "@/lib/domain-colors";

describe("domain colour classes", () => {
  it("safelists every domain key in globals.css", () => {
    const css = readFileSync(path.resolve(process.cwd(), "app/globals.css"), "utf8");
    const listed = css.match(/@source inline\(".*--d-\{([^}]+)\}/)?.[1].split(",") ?? [];
    for (const domain of DOMAINS) expect(listed).toContain(domainColorKey(domain));
  });
});
