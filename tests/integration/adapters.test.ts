import { describe, expect, it, vi } from "vitest";
import { ObsidianVaultStore } from "../../src/adapters/obsidian/vault-store";
import { PluginDataStore } from "../../src/adapters/obsidian/plugin-store";
import { ObsidianLifecycle } from "../../src/adapters/obsidian/lifecycle";
import { GitHubAuthService } from "../../src/adapters/github/auth";
import { GitDataRemoteAdapter, GitHubClient, GitHubRequestError } from "../../src/adapters/github/client";
import { validateIntervalMinutes } from "../../src/ui/settings";

const encoder = new TextEncoder();
const decode = (data: Uint8Array) => new TextDecoder().decode(data);

class MemoryAdapter {
  files = new Map<string, Uint8Array>();
  async exists(path: string): Promise<boolean> { return this.files.has(path); }
  async readBinary(path: string): Promise<ArrayBuffer> { return this.files.get(path)?.slice().buffer as ArrayBuffer ?? new ArrayBuffer(0); }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> { this.files.set(path, new Uint8Array(data)); }
  async remove(path: string): Promise<void> { this.files.delete(path); }
  async mkdir(): Promise<void> {}
  async list(path: string): Promise<{ files: string[]; folders: string[] }> { const prefix = path ? `${path}/` : ""; return { files: [...this.files].filter(([key]) => key.startsWith(prefix)).map(([key]) => key), folders: [] }; }
}

function vault(adapter = new MemoryAdapter()) {
  const files = new Map<string, { path: string; stat: { size: number; mtime: number } }>();
  return {
    adapter,
    getAbstractFileByPath: (path: string) => files.get(path) ?? null,
    createBinary: vi.fn(async (path: string, data: ArrayBuffer) => { files.set(path, { path, stat: { size: data.byteLength, mtime: 1 } }); await adapter.writeBinary(path, data); }),
    modifyBinary: vi.fn(async (file: { path: string }, data: ArrayBuffer) => { await adapter.writeBinary(file.path, data); }),
    delete: vi.fn(async (file: { path: string }) => { files.delete(file.path); await adapter.remove(file.path); }),
    getFiles: () => [...files.values()],
    on: vi.fn(() => ({ id: "event" })),
  };
}

describe("work unit 3 integration boundaries", () => {
  it("uses a safe in-memory Obsidian vault and suppresses its own write events", async () => {
    const memory = new MemoryAdapter(); const raw = vault(memory);
    const store = new ObsidianVaultStore(raw as never);
    await store.writeSafe(".obsidian/app.json", encoder.encode("{}"));
    expect(decode(await store.read(".obsidian/app.json"))).toBe("{}");
    expect(await store.list()).toEqual(expect.arrayContaining([expect.objectContaining({ path: ".obsidian/app.json" })]));
    expect(store.consumeSelfWrite(".obsidian/app.json")).toBe(true);
    expect(store.consumeSelfWrite(".obsidian/app.json")).toBe(false);
  });

  it("keeps the token separable, clears it on sign-out, and never exposes it in status data", async () => {
    let data: unknown = null;
    const plugin = { loadData: vi.fn(async () => data), saveData: vi.fn(async next => { data = next; }) };
    const store = new PluginDataStore(plugin as never);
    await store.saveToken("ghp_secret_token");
    await store.saveAtomic({ version: 1, repo: { owner: "o", name: "r", branch: "main" }, device: { id: "id", label: "Laptop" }, base: { commit: "c", tree: "t" }, paths: {}, conflicts: [] });
    expect(await store.getToken()).toBe("ghp_secret_token");
    await store.clearToken();
    expect(await store.getToken()).toBeNull();
    expect(JSON.stringify(data)).not.toContain("ghp_secret_token");
  });

  it("uses requestUrl-shaped Git Data requests, pagination, CAS, and redacted errors", async () => {
    const request = vi.fn(async (options: { url: string; method: string }) => {
      if (options.url.includes("/user/repos")) return { json: [{ name: "notes", owner: { login: "octocat" } }] };
      if (options.url.includes("/branches?")) return { json: [{ name: "main" }] };
      if (options.url.includes("/git/ref/")) return { json: { object: { sha: "commit" } } };
      if (options.url.includes("/git/commits/commit")) return { json: { tree: { sha: "tree" } } };
      if (options.url.includes("/git/trees/tree")) return { json: { tree: [{ path: "note.md", type: "blob", sha: "blob", size: 4 }], truncated: false } };
      if (options.url.includes("/git/blobs/blob")) return { json: { content: "dGVzdA==", encoding: "base64" } };
      if (options.url.includes("/git/blobs/remote")) return { json: { content: "cmVtb3Rl", encoding: "base64" } };
      if (options.url.includes("/git/blobs")) return { json: { sha: "new-blob" } };
      if (options.url.includes("/git/trees")) return { json: { sha: "new-tree" } };
      if (options.url.includes("/git/commits")) return { json: { sha: "new-commit" } };
      return { json: [] };
    });
    const remote = new GitDataRemoteAdapter(new GitHubClient(request as never), () => "ghp_secret_token");
    const target = { owner: "octocat", repository: "notes", branch: "main" };
    await expect(remote.head(target)).resolves.toEqual({ commit: "commit", tree: "tree" });
    await expect(remote.treePage("tree")).resolves.toMatchObject({ entries: [expect.objectContaining({ path: "note.md" })] });
    await expect(remote.blob("blob")).resolves.toEqual(encoder.encode("test"));
    await remote.publish({ target, expectedCommit: "commit", parentCommit: "commit", entries: [{ path: "note.md", action: "upsert", data: encoder.encode("next") }] });
    await expect(remote.updateRef("refs/heads/main", "new-commit", "commit")).resolves.toBe("ok");
    const requestsBeforeWrongBranch = request.mock.calls.length;
    await expect(remote.updateRef("refs/heads/other", "new-commit", "commit")).rejects.toMatchObject({ kind: "request" });
    expect(request).toHaveBeenCalledTimes(requestsBeforeWrongBranch);
    await expect(remote.listRepositories()).resolves.toEqual([{ owner: "octocat", repository: "notes" }]);
    await expect(remote.listBranches(target)).resolves.toEqual(["main"]);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: "PATCH", url: expect.stringContaining("/git/refs/heads/main") }));
    expect(new GitHubRequestError("offline", "Authorization: Bearer ghp_secret_token").message).not.toContain("ghp_secret_token");
  });

  it("retains repeated tree SHAs under distinct prefixes during traversal", async () => {
    const request = vi.fn(async (options: { url: string }) => {
      if (options.url.includes("/git/ref/")) return { json: { object: { sha: "commit" } } };
      if (options.url.includes("/git/commits/commit")) return { json: { tree: { sha: "root" } } };
      if (options.url.includes("/git/trees/root")) return { json: { tree: [{ path: "left", type: "tree", sha: "shared" }, { path: "right", type: "tree", sha: "shared" }], truncated: false } };
      if (options.url.includes("/git/trees/shared")) return { json: { tree: [{ path: "note.md", type: "blob", sha: "note", size: 4 }], truncated: false } };
      return { json: {} };
    });
    const remote = new GitDataRemoteAdapter(new GitHubClient(request as never), () => "ghp_secret_token");
    await remote.head({ owner: "octocat", repository: "notes", branch: "main" });
    const entries = await remote.tree("root");

    expect(entries.filter(entry => entry.type === "blob").map(entry => entry.path).sort()).toEqual(["left/note.md", "right/note.md"]);
  });

  it("supports device flow when configured, PAT fallback always, cancellation, interval validation, and lifecycle cleanup", async () => {
    const credentials = { getToken: vi.fn(), saveToken: vi.fn(), clearToken: vi.fn() };
    const request = vi.fn(async () => ({ json: { device_code: "code", user_code: "ABCD", verification_uri: "https://github.com/login/device", interval: 1, access_token: "ghp_token" } }));
    const auth = new GitHubAuthService(new GitHubClient(request as never), credentials, "public-client-id");
    await expect(auth.beginDeviceFlow()).resolves.toMatchObject({ userCode: "ABCD" });
    await auth.savePat("ghp_pat");
    expect(credentials.saveToken).toHaveBeenCalledWith("ghp_pat");
    expect(() => validateIntervalMinutes(0)).toThrow(); expect(validateIntervalMinutes(1)).toBe(1);
    const raw = vault(); const lifecycle = new ObsidianLifecycle(raw as never, { trigger: vi.fn(), cancel: vi.fn(), shouldSuppressWrite: vi.fn().mockReturnValue(false) } as never, { intervalMinutes: 1, onSave: true, onTimer: vi.fn() });
    lifecycle.start(); lifecycle.stop();
    expect(lifecycle.isStopped).toBe(true);
  });
});


  it("drives the composed in-memory vault, Git Data adapter, and dry-run without checkpointing before confirmation", async () => {
    let data: unknown = null;
    const plugin = { loadData: vi.fn(async () => data), saveData: vi.fn(async next => { data = next; }) };
    const store = new PluginDataStore(plugin as never); await store.saveToken("ghp_secret_token");
    const raw = vault(); const local = new ObsidianVaultStore(raw as never); await local.writeTextSafe("note.md", "next");
    const request = vi.fn(async (options: { url: string }) => {
      if (options.url.includes("/git/ref/")) return { json: { object: { sha: "commit" } } };
      if (options.url.includes("/git/commits/commit")) return { json: { tree: { sha: "tree" } } };
      if (options.url.includes("/git/trees/tree")) return { json: { tree: [{ path: "remote.md", type: "blob", sha: "remote", size: 6 }], truncated: false } };
      if (options.url.includes("/git/blobs/remote")) return { json: { content: "cmVtb3Rl", encoding: "base64" } };
      if (options.url.includes("/git/blobs")) return { json: { sha: "new-blob" } };
      if (options.url.includes("/git/trees")) return { json: { sha: "new-tree" } };
      if (options.url.includes("/git/commits")) return { json: { sha: "new-commit" } };
      return { json: {} };
    });
    const remote = new GitDataRemoteAdapter(new GitHubClient(request as never), () => "ghp_secret_token");
    const engine = new (await import("../../src/domain/sync-engine")).SyncEngine({ vault: local, remote, metadata: store, clock: { now: () => new Date("2026-01-01"), sleep: vi.fn() }, random: () => 0, hash: async value => decode(value), device: { id: "device", label: "Laptop" }, target: { owner: "octocat", repository: "notes", branch: "main" } });
    const preview = await engine.run(undefined, { dryRun: true });
    expect(preview).toMatchObject({ status: "confirmation-required", dryRun: true });
    expect((await store.load()).base.commit).toBe("");
    await expect(engine.run(undefined, { confirmationToken: preview.preview?.token })).resolves.toMatchObject({ status: "success" });
    expect((await store.load()).base.commit).toBe("new-commit");
  });
