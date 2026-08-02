import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const workflowPath = join(process.cwd(), ".github", "workflows", "ci.yml");

function workflow(): string {
  return readFileSync(workflowPath, "utf8");
}

describe("quality-gates workflow", () => {
  it("runs the stable quality-gates contract for pull requests and main", () => {
    const content = workflow();

    expect(content).toMatch(/^on:\s*\n\s*pull_request:\s*\n\s*push:\s*\n\s*branches:\s*\n\s*- main/m);
    expect(content).toMatch(/^\s{2}quality-gates:\s*$/m);
    expect(content).toMatch(/^\s{4}name: quality-gates\s*$/m);
    expect(content).toMatch(/^\s{4}timeout-minutes:\s*\d+\s*$/m);
    expect(content).toContain("permissions:\n  contents: read");
    expect(content).toContain("cancel-in-progress: true");
  });

  it("uses only pinned, read-only setup and the ordered offline gates", () => {
    const content = workflow();

    expect(content).toContain("actions/checkout@11d5960a326750d5838078e36cf38b85af677262");
    expect(content).toContain("actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020");
    expect(content).toContain("node-version: 24.18.1");
    expect(content).toContain("cache: npm");
    expect(content).toContain("persist-credentials: false");
    expect(content).not.toMatch(/^\s+(?:repository|ref):/m);
    expect(content).not.toContain("pull_request_target");
    expect(content).not.toMatch(/secrets\.|validate:test-vault|release|deploy/i);

    const commands = ["npm ci", "npm run build", "npm run typecheck", "npm run lint", "npm test -- --run"];
    let previousIndex = -1;
    for (const command of commands) {
      const index = content.indexOf(command);
      expect(index).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  });
});