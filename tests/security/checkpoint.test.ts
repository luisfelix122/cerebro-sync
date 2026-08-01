import { describe, expect, it } from "vitest";
import { PluginDataStore } from "../../src/adapters/obsidian/plugin-store";
import { loadBaselineIdentity } from "../../src/metadata/schema";

describe("metadata checkpoint safety", () => {
  it("persists a stable random vault UUID independently from metadata", async () => {
    let data: unknown = {};
    const plugin = { loadData: async () => data, saveData: async (next: unknown) => { data = next; } };
    const store = new PluginDataStore(plugin);
    const first = await store.getOrCreateVaultId();
    const second = await store.getOrCreateVaultId();
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    expect(second).toBe(first);
  });

  it.each([
    undefined,
    { version: 1, repo: { owner: "octocat", name: "notes", branch: "main" }, base: { commit: "c", tree: "t" } },
    { version: 2, vaultId: "vault", repo: { owner: "", name: "notes", branch: "main" }, base: { commit: "c", tree: "t" } },
  ])("returns baseline-required for legacy or partial metadata", (metadata) => {
    expect(loadBaselineIdentity(metadata)).toEqual({ status: "baseline-required" });
  });

  it("does not rewrite legacy or partial checkpoint metadata while loading", async () => {
    const legacy = { version: 1, checkpointId: "legacy-checkpoint", repo: { owner: "octocat", name: "notes", branch: "main" }, base: { commit: "c", tree: "t" } };
    let writes = 0;
    const store = new PluginDataStore({ loadData: async () => ({ metadata: legacy }), saveData: async () => { writes += 1; } });
    await store.load();
    expect(loadBaselineIdentity(legacy)).toEqual({ status: "baseline-required" });
    expect(legacy.checkpointId).toBe("legacy-checkpoint");
    expect(writes).toBe(0);
  });

  it("loads a complete v2 baseline identity without rewriting it", () => {
    const metadata = { version: 2, vaultId: "vault", repo: { owner: "octocat", name: "notes", branch: "main" }, device: { id: "device", label: "Device" }, base: { commit: "c", tree: "t" }, checkpointId: "checkpoint", paths: {}, conflicts: [] };
    expect(loadBaselineIdentity(metadata)).toEqual({ status: "ready", baseline: { vaultId: "vault", target: { owner: "octocat", repository: "notes", branch: "main" }, commit: "c", tree: "t", checkpointId: "checkpoint" } });
  });
});
