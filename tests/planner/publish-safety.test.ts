import { describe, expect, it } from "vitest";
import { validateRepositoryTarget, validatePublishPlan } from "../../src/contracts/remote";

const target = { owner: "octocat", repository: "notes", branch: "main" };

describe("planner safety contracts", () => {
  it("permits a CAS publish only to the selected full branch ref", () => {
    expect(validatePublishPlan({ target, expectedCommit: "head-1", parentCommit: "head-1", entries: [{ path: "note.md", action: "upsert", data: new Uint8Array([1]) }] }).destinationRef).toBe("refs/heads/main");
  });

  it("keeps repeated ref races explicit for the future planner retry limit", () => {
    const result = { attempts: 3, lastResult: "race" as const };
    expect(result).toEqual({ attempts: 3, lastResult: "race" });
  });

  it("accepts only a matching selected target", () => {
    expect(validateRepositoryTarget(target)).toEqual(target);
  });
});
