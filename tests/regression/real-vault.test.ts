import { describe, expect, it, vi } from "vitest";
import { ObsidianVaultStore } from "../../src/adapters/obsidian/vault-store";
import { SyncEngine } from "../../src/domain/sync-engine";
import { EMPTY_METADATA, type SyncMetadata } from "../../src/metadata/schema";
import type { MetadataPort, RemotePort } from "../../src/ports";

const bytes = (value: string) => new TextEncoder().encode(value);
const hash = (value: Uint8Array) => new TextDecoder().decode(value);

class TreeAdapter {
  files = new Map<string, Uint8Array>();
  async exists(path: string) { return this.files.has(path); }
  async readBinary(path: string) { return this.files.get(path)!.slice().buffer as ArrayBuffer; }
  async writeBinary(path: string, data: ArrayBuffer) { this.files.set(path, new Uint8Array(data)); }
  async remove(path: string) { this.files.delete(path); }
  async mkdir() {}
  // Mirrors Obsidian's DataAdapter.list: direct children only, hidden folders included.
  async list(path: string) {
    const prefix = path ? `${path}/` : ""; const files = new Set<string>(); const folders = new Set<string>();
    for (const key of this.files.keys()) { if (!key.startsWith(prefix)) continue; const rest = key.slice(prefix.length); const slash = rest.indexOf("/"); if (slash < 0) files.add(key); else folders.add(prefix + rest.slice(0, slash)); }
    return { files: [...files], folders: [...folders] };
  }
}
function realisticVault(files: Record<string, string>) {
  const adapter = new TreeAdapter(); for (const [path, value] of Object.entries(files)) adapter.files.set(path, bytes(value));
  return { adapter, getAbstractFileByPath: () => null, createBinary: vi.fn(), modifyBinary: vi.fn(), delete: vi.fn(), getFiles: () => [] };
}
function remote(entries: { path: string; sha: string; value: string }[] = []): RemotePort {
  const contents = new Map(entries.map(entry => [entry.sha, entry.value]));
  return { head: vi.fn().mockResolvedValue({ commit: "head-1", tree: "tree-1" }), tree: vi.fn(), treePage: vi.fn().mockResolvedValue({ entries: entries.map(({ path, sha, value }) => ({ path, sha, size: value.length, type: "blob" as const })) }), blob: vi.fn(async (sha: string) => bytes(contents.get(sha) ?? "")), publish: vi.fn().mockResolvedValue({ commit: "commit-2", tree: "tree-2" }), updateRef: vi.fn().mockResolvedValue("ok") };
}
const clock = { now: () => new Date("2026-01-01T00:00:00Z"), sleep: vi.fn().mockResolvedValue(undefined) };

describe("real Obsidian vault layouts", () => {
  it("syncs a vault that has Obsidian workspace state, other plugins, trash and a .git folder", async () => {
    const store = new ObsidianVaultStore(realisticVault({
      "Notes/idea.md": "hello",
      ".obsidian/app.json": "{}",
      ".obsidian/workspace.json": "{\"layout\":1}",
      ".obsidian/plugins/dataview/main.js": "code",
      ".obsidian/plugins/cerebro-sync/data.json": "{\"credentials\":{}}",
      ".git/config": "[core]",
      ".trash/old.md": "old",
    }) as never);
    expect((await store.list()).map(file => file.path)).toEqual([".obsidian/app.json", "Notes/idea.md"]);

    const remotePort = remote();
    const metadata: MetadataPort = { load: vi.fn().mockResolvedValue(JSON.parse(JSON.stringify(EMPTY_METADATA)) as SyncMetadata), saveAtomic: vi.fn() };
    const engine = new SyncEngine({ vault: store, remote: remotePort, metadata, clock, random: () => 0.5, hash, device: { id: "d", label: "Laptop" }, vaultId: "vault-a" });
    const preview = await engine.run(undefined, { dryRun: true });
    expect(preview.status).toBe("confirmation-required");
    await expect(engine.run(undefined, { confirmationToken: preview.preview!.token })).resolves.toMatchObject({ status: "success" });
    expect(remotePort.publish).toHaveBeenCalledWith(expect.objectContaining({ entries: [expect.objectContaining({ path: ".obsidian/app.json" }), expect.objectContaining({ path: "Notes/idea.md" })] }), undefined);
  });

  it("forgets a file deleted on both sides instead of publishing a delete for a path absent from the remote tree", async () => {
    const before: SyncMetadata = { ...EMPTY_METADATA, vaultId: "vault-a", checkpointId: "c", repo: { owner: "local", name: "vault", branch: "main" }, device: { id: "d", label: "Laptop" }, base: { commit: "head-1", tree: "tree-1" }, paths: { "gone.md": { localSha256: "x", remoteBlobSha: "y", size: 1, kind: "text", lastDevice: "d", lastSyncAt: "t" } } };
    const store = new ObsidianVaultStore(realisticVault({}) as never);
    const remotePort = remote();
    const metadata: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    const engine = new SyncEngine({ vault: store, remote: remotePort, metadata, clock, random: () => 0.5, hash, device: { id: "d", label: "Laptop" }, vaultId: "vault-a" });
    await expect(engine.run()).resolves.toMatchObject({ status: "success" });
    expect(remotePort.publish).not.toHaveBeenCalled();
    expect(metadata.saveAtomic).toHaveBeenCalledWith(expect.objectContaining({ paths: {} }), undefined);
  });

  it("records a baseline after a first sync where both sides are empty, so later syncs do not ask again", async () => {
    const store = new ObsidianVaultStore(realisticVault({}) as never);
    const metadata: MetadataPort = { load: vi.fn().mockResolvedValue(JSON.parse(JSON.stringify(EMPTY_METADATA)) as SyncMetadata), saveAtomic: vi.fn() };
    const engine = new SyncEngine({ vault: store, remote: remote(), metadata, clock, random: () => 0.5, hash, device: { id: "d", label: "Laptop" }, vaultId: "vault-a" });
    const preview = await engine.run(undefined, { dryRun: true });
    await expect(engine.run(undefined, { confirmationToken: preview.preview!.token })).resolves.toMatchObject({ status: "success" });
    expect(metadata.saveAtomic).toHaveBeenCalledWith(expect.objectContaining({ base: { commit: "head-1", tree: "tree-1" }, vaultId: "vault-a" }), undefined);
  });
});

describe("file kinds", () => {
  it("treats unknown formats as binary so conflicts never inject text markers into them", async () => {
    const { kindFor } = await import("../../src/domain/sync-engine");
    for (const path of ["a.pptx", "b.webp", "c.docx", "d.PDF", "e.bak", "noext"]) expect(kindFor(path)).toBe("binary");
    for (const path of ["n.md", "s.css", "t.txt"]) expect(kindFor(path)).toBe("text");
    expect(kindFor(".obsidian/app.json")).toBe("json");
  });
});

describe("existing vault joining its repository", () => {
  const gitSha = async (value: string) => (await import("../../src/primitives/hash")).gitBlobSha(bytes(value));
  async function firstSync(localFiles: Record<string, string>, remoteFiles: Record<string, string>) {
    const store = new ObsidianVaultStore(realisticVault(localFiles) as never);
    const entries = await Promise.all(Object.entries(remoteFiles).map(async ([path, value]) => ({ path, sha: await gitSha(value), value })));
    const remotePort = remote(entries);
    const metadata: MetadataPort = { load: vi.fn().mockResolvedValue(JSON.parse(JSON.stringify(EMPTY_METADATA)) as SyncMetadata), saveAtomic: vi.fn() };
    const engine = new SyncEngine({ vault: store, remote: remotePort, metadata, clock, random: () => 0.5, hash, device: { id: "d", label: "Laptop" }, vaultId: "vault-a" });
    const preview = await engine.run(undefined, { dryRun: true });
    const result = await engine.run(undefined, { confirmationToken: preview.preview!.token });
    return { preview: preview.preview!, result, remotePort, metadata, store };
  }

  it("adopts files that already match the remote without uploading or downloading them", async () => {
    const { preview, result, remotePort, metadata } = await firstSync({ "a.md": "same", "img/x.png": "\u0089PNG" }, { "a.md": "same", "img/x.png": "\u0089PNG" });
    expect(preview.counts).toEqual({ upload: 0, download: 0, localDelete: 0, remoteDelete: 0, conflicts: 0 });
    expect(result.status).toBe("success");
    expect(remotePort.publish).not.toHaveBeenCalled(); expect(remotePort.blob).not.toHaveBeenCalled();
    expect(metadata.saveAtomic).toHaveBeenCalledWith(expect.objectContaining({ paths: expect.objectContaining({ "a.md": expect.objectContaining({ remoteBlobSha: await gitSha("same") }) }) }), undefined);
  });

  it("turns differing content into a conflict that keeps both versions instead of overwriting GitHub", async () => {
    const { preview, remotePort } = await firstSync({ "a.md": "local text" }, { "a.md": "remote text" });
    expect(preview.counts).toMatchObject({ upload: 0, conflicts: 1 });
    const published = vi.mocked(remotePort.publish).mock.calls[0]![0].entries[0]!;
    const merged = new TextDecoder().decode(published.data);
    expect(merged).toContain("local text"); expect(merged).toContain("remote text");
  });
});

describe("GitHub OAuth device flow requests", () => {
  it("asks github.com login endpoints for JSON and keeps the REST media type for the API", async () => {
    const { GitHubClient } = await import("../../src/adapters/github/client");
    const seen: Array<{ url: string; accept?: string }> = [];
    const client = new GitHubClient(async options => { seen.push({ url: options.url, accept: options.headers?.Accept }); return { json: {} }; });
    await client.request("https://github.com/login/device/code", { method: "POST", body: {}, cancellationPolicy: "abort" });
    await client.request("/user/repos");
    expect(seen).toEqual([{ url: "https://github.com/login/device/code", accept: "application/json" }, { url: "https://api.github.com/user/repos", accept: "application/vnd.github+json" }]);
  });
});
