import { describe, expect, it } from "vitest";
import { isRefRaceRetryAllowed } from "../../src/contracts/ref-race";

describe("ref race retry boundary", () => {
  it("allows at most three optimistic ref race retries", () => {
    expect([1, 2, 3].every(isRefRaceRetryAllowed)).toBe(true);
    expect(isRefRaceRetryAllowed(4)).toBe(false);
  });
});