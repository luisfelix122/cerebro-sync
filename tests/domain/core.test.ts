import { describe, expect, it, vi } from "vitest";
import { SyncEngine } from "../../src/domain/sync-engine";
import { SyncRunner } from "../../src/domain/state-machine";
import { requiresManualConfirmation } from "../../src/contracts/sync-safety-policy";
import { EMPTY_METADATA, type SyncMetadata } from "../../src/metadata/schema";
import type { ClockPort, MetadataPort, RemotePort, VaultPort } from "../../src/ports";

const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);
const hash = (value: Uint8Array) => text(value);

function metadata(paths: SyncMetadata["paths"] = {}): SyncMetadata {
  return { ...EMPTY_METADATA, vaultId: "vault-a", checkpointId: "checkpoint-a", repo: { owner: "local", name: "vault", branch: "main" }, device: { id: "base", label: "base" }, base: { commit: "base", tree: "base-tree" }, paths };
}

function fakeVault(initial: Record<string, string>): VaultPort & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  return {
    files,
    list: vi.fn(async () => [...files].map(([path, value]) => ({ path, size: value.length, modifiedAt: 1 }))),
    read: vi.fn(async (path: string) => bytes(files.get(path) ?? "")),
    writeSafe: vi.fn(async (path: string, value: Uint8Array) => { files.set(path, text(value)); }),
    removeSafe: vi.fn(async (path: string) => { files.delete(path); }),
  };
}

function fakeRemote(entries: { path: string; sha: string; value: string }[] = []): RemotePort & { contents: Map<string, string> } {
  const contents = new Map(entries.map(entry => [entry.sha, entry.value]));
  return {
    contents,
    head: vi.fn().mockResolvedValue({ commit: "head-1", tree: "tree-1" }),
    tree: vi.fn(),
    treePage: vi.fn().mockResolvedValue({ entries: entries.map(({ path, sha, value }) => ({ path, sha, size: value.length, type: "blob" as const })), nextPage: undefined }),
    blob: vi.fn(async (sha: string) => bytes(contents.get(sha) ?? "")),
    publish: vi.fn().mockResolvedValue({ commit: "commit-2", tree: "tree-2" }),
    updateRef: vi.fn().mockResolvedValue("ok"),
  };
}

const clock: ClockPort = { now: () => new Date("2026-01-01T00:00:00Z"), sleep: vi.fn().mockResolvedValue(undefined) };

function engine(vault: VaultPort, remote: RemotePort, store: MetadataPort, random = () => 0.5): SyncEngine {
  return new SyncEngine({ vault, remote, metadata: store, clock, random, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", hash });
}

describe("sync engine pure-core orchestration", () => {
  it("applies planned downloads/deletes, uploads only planned blobs, publishes final entries, then checkpoints after CAS", async () => {
    const vault = fakeVault({ "changed.md": "local", "deleted-remote.md": "unchanged", "local-new.md": "new" });
    const remote = fakeRemote([
      { path: "changed.md", sha: "old-remote", value: "remote-old" },
      { path: "download.md", sha: "remote-new", value: "download" },
      { path: "deleted-local.md", sha: "same", value: "deleted" },
    ]);
    const before = metadata({
      "changed.md": { localSha256: "old-local", remoteBlobSha: "old-remote", size: 3, kind: "text", lastDevice: "base", lastSyncAt: "x" },
      "deleted-remote.md": { localSha256: "unchanged", remoteBlobSha: "gone", size: 9, kind: "text", lastDevice: "base", lastSyncAt: "x" },
      "deleted-local.md": { localSha256: "gone", remoteBlobSha: "same", size: 7, kind: "text", lastDevice: "base", lastSyncAt: "x" },
    });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };

    await expect(engine(vault, remote, store).run()).resolves.toMatchObject({ status: "success" });
    expect(vault.files.get("download.md")).toBe("download");
    expect(vault.files.has("deleted-remote.md")).toBe(false);
    expect(remote.blob).toHaveBeenCalledTimes(1);
    expect(remote.publish).toHaveBeenCalledWith(expect.objectContaining({
      entries: expect.arrayContaining([
        expect.objectContaining({ path: "changed.md", action: "upsert", data: bytes("local") }),
        expect.objectContaining({ path: "local-new.md", action: "upsert", data: bytes("new") }),
        expect.objectContaining({ path: "deleted-local.md", action: "delete" }),
      ]),
    }), undefined);
    expect(remote.updateRef).toHaveBeenCalledBefore(store.saveAtomic as ReturnType<typeof vi.fn>);
    expect(store.saveAtomic).toHaveBeenCalledWith(expect.objectContaining({
      base: { commit: "commit-2", tree: "tree-2" },
      paths: expect.objectContaining({ "download.md": expect.objectContaining({ remoteBlobSha: "remote-new" }) }),
    }), undefined);
  });

  it("rejects a generated binary companion that collides with an existing planned path before every mutation", async () => {
    const companion = "photo.conflict-phone-r-bin.png";
    const vault = fakeVault({ "photo.png": "local-binary", [companion]: "existing-companion" });
    const remote = fakeRemote([{ path: "photo.png", sha: "r-bin", value: "remote-binary" }]);
    const before = metadata({ "photo.png": { localSha256: "base", remoteBlobSha: "base", size: 1, kind: "binary", lastDevice: "phone", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Canonical path collision");
    expect(vault.writeSafe).not.toHaveBeenCalled();
    expect(vault.files.get(companion)).toBe("existing-companion");
    expect(remote.publish).not.toHaveBeenCalled();
    expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("allows save and timer syncs to run unattended only for the same target", () => {
    expect(requiresManualConfirmation("same-target")).toBe(false);
    expect(requiresManualConfirmation("confirm-repository-replace")).toBe(true);
    expect(requiresManualConfirmation("confirm-branch-change")).toBe(true);
    expect(requiresManualConfirmation("compare-merge-nonempty-vault")).toBe(true);
    expect(requiresManualConfirmation("baseline-required")).toBe(false);
  });

  it("invokes text, JSON, and binary conflict handling and persists records only after CAS", async () => {
    const vault = fakeVault({ "note.md": "local", "settings.json": '{"a":2}', "photo.png": "local-binary" });
    const remote = fakeRemote([
      { path: "note.md", sha: "r-note", value: "remote" },
      { path: "settings.json", sha: "r-json", value: '{"a":3}' },
      { path: "photo.png", sha: "r-bin", value: "remote-binary" },
    ]);
    const before = metadata(Object.fromEntries(["note.md", "settings.json", "photo.png"].map(path => [path, { localSha256: "base", remoteBlobSha: "base", size: 1, kind: path.endsWith("json") ? "json" : path.endsWith("png") ? "binary" : "text", lastDevice: "phone", lastSyncAt: "x" }])));
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };

    await engine(vault, remote, store).run();
    expect(text(await vault.read("note.md"))).toContain("Cerebro Sync conflict from Laptop");
    expect(JSON.parse(text(await vault.read("settings.json")))).toMatchObject({ a: { $cerebroConflict: { local: 2, remote: 3 } } });
    expect(vault.files.get("photo.conflict-phone-r-bin.png")).toBe("remote-binary");
    expect(store.saveAtomic).toHaveBeenCalledWith(expect.objectContaining({ conflicts: expect.arrayContaining([
      expect.objectContaining({ path: "note.md", localDevice: "Laptop", remoteDevice: "phone" }),
      expect.objectContaining({ path: "settings.json", kind: "json" }),
      expect.objectContaining({ path: "photo.png", kind: "binary" }),
    ]) }), undefined);
  });

  it("uses injected jitter and refetches/replans each CAS race", async () => {
    const vault = fakeVault({ "a.md": "v" }); const remote = fakeRemote();
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata()), saveAtomic: vi.fn() };
    vi.mocked(remote.updateRef).mockResolvedValueOnce("race").mockResolvedValueOnce("ok");
    await expect(engine(vault, remote, store, () => 0.25).run()).resolves.toMatchObject({ status: "success", attempts: 2 });
    expect(remote.head).toHaveBeenCalledTimes(2); expect(remote.publish).toHaveBeenCalledTimes(2);
    expect(clock.sleep).toHaveBeenCalledWith(31, undefined);
  });

  it("stops cooperative port writes and checkpointing after cancellation", async () => {
    const vault = fakeVault({ "a.md": "v" }); const remote = fakeRemote();
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata()), saveAtomic: vi.fn() };
    const controller = new AbortController();
    vi.mocked(remote.publish).mockImplementation(async (_plan, signal) => { controller.abort(); if (signal?.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" }); return { commit: "x", tree: "x" }; });
    await expect(engine(vault, remote, store).run(controller.signal)).resolves.toMatchObject({ status: "cancelled" });
    expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("does not publish or checkpoint a no-op plan", async () => {
    const vault = fakeVault({ "a.md": "same" }); const remote = fakeRemote([{ path: "a.md", sha: "same", value: "same" }]);
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata({ "a.md": { localSha256: "same", remoteBlobSha: "same", size: 4, kind: "text", lastDevice: "base", lastSyncAt: "x" } })), saveAtomic: vi.fn() };
    await expect(engine(vault, remote, store).run()).resolves.toMatchObject({ status: "success" });
    expect(remote.publish).not.toHaveBeenCalled(); expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("returns a preview and blocks mutation until its exact confirmation token is supplied", async () => {
    const vault = fakeVault({ "a.md": "local" }); const remote = fakeRemote();
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata()), saveAtomic: vi.fn() };
    const guarded = new SyncEngine({ vault, remote, metadata: store, clock, random: () => 0, hash, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", target: { owner: "octocat", repository: "notes", branch: "main" } });

    const preview = await guarded.run();
    expect(preview).toMatchObject({ status: "confirmation-required", preview: expect.objectContaining({ action: "confirm-repository-replace", destination: { owner: "octocat", repository: "notes", branch: "main" } }) });
    expect(remote.publish).not.toHaveBeenCalled();
    expect(remote.updateRef).not.toHaveBeenCalled();
    expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("rejects a stale confirmation when the fetched head changes", async () => {
    const vault = fakeVault({ "a.md": "local" }); const remote = fakeRemote();
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata()), saveAtomic: vi.fn() };
    const guarded = new SyncEngine({ vault, remote, metadata: store, clock, random: () => 0, hash, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", target: { owner: "octocat", repository: "notes", branch: "main" } });
    const first = await guarded.run();
    vi.mocked(remote.head).mockResolvedValue({ commit: "head-2", tree: "tree-2" });

    await expect(guarded.run(undefined, { confirmationToken: first.preview?.token })).resolves.toMatchObject({ status: "confirmation-required", preview: expect.objectContaining({ fetchedHead: "head-2" }) });
    expect(remote.publish).not.toHaveBeenCalled();
    expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("fails closed for incomplete checkpoint metadata without reusing legacy paths", async () => {
    const vault = fakeVault({}); const remote = fakeRemote([{ path: "legacy.md", sha: "legacy", value: "legacy" }]);
    const legacy = { ...metadata({ "legacy.md": { localSha256: "legacy", remoteBlobSha: "legacy", size: 6, kind: "text", lastDevice: "base", lastSyncAt: "x" } }), version: 1 as const };
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(legacy), saveAtomic: vi.fn() };

    const first = await engine(vault, remote, store).run();
    await expect(engine(vault, remote, store).run(undefined, { confirmationToken: first.preview?.token })).resolves.toMatchObject({ status: "confirmation-required", preview: expect.objectContaining({ action: "baseline-required" }) });
    expect(vault.writeSafe).not.toHaveBeenCalled();
    expect(vault.removeSafe).not.toHaveBeenCalled();
    expect(remote.publish).not.toHaveBeenCalled();
    expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("rejects confirmation when same-path local bytes change after preview", async () => {
    const vault = fakeVault({ "a.md": "preview-bytes" }); const remote = fakeRemote();
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata()), saveAtomic: vi.fn() };
    const guarded = new SyncEngine({ vault, remote, metadata: store, clock, random: () => 0, hash, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", target: { owner: "octocat", repository: "notes", branch: "main" } });

    const first = await guarded.run();
    vault.files.set("a.md", "unconfirmed-bytes");

    await expect(guarded.run(undefined, { confirmationToken: first.preview?.token })).resolves.toMatchObject({ status: "confirmation-required" });
    expect(remote.publish).not.toHaveBeenCalled();
    expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("rejects confirmation when relevant remote content changes after preview", async () => {
    const vault = fakeVault({ "a.md": "base" }); const remote = fakeRemote([{ path: "a.md", sha: "remote-1", value: "remote-one" }]);
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata({ "a.md": { localSha256: "base", remoteBlobSha: "base-remote", size: 4, kind: "text", lastDevice: "base", lastSyncAt: "x" } })), saveAtomic: vi.fn() };
    const guarded = new SyncEngine({ vault, remote, metadata: store, clock, random: () => 0, hash, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", target: { owner: "octocat", repository: "notes", branch: "main" } });

    const first = await guarded.run();
    vi.mocked(remote.head).mockResolvedValue({ commit: "head-2", tree: "tree-2" });
    vi.mocked(remote.treePage).mockResolvedValue({ entries: [{ path: "a.md", sha: "remote-2", size: 10, type: "blob" }], nextPage: undefined });

    await expect(guarded.run(undefined, { confirmationToken: first.preview?.token })).resolves.toMatchObject({ status: "confirmation-required" });
    expect(remote.publish).not.toHaveBeenCalled();
    expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("fails closed when an existing download target changes after planning", async () => {
    const vault = fakeVault({ "download.md": "base" });
    const remote = fakeRemote([{ path: "download.md", sha: "remote-download", value: "downloaded" }]);
    const before = metadata({ "download.md": { localSha256: "base", remoteBlobSha: "old-remote", size: 4, kind: "text", lastDevice: "base", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    vi.mocked(vault.read).mockImplementation(async (path: string) => { if (path === "download.md" && vi.mocked(vault.read).mock.calls.length === 2) vault.files.set(path, "concurrent"); return bytes(vault.files.get(path) ?? ""); });

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Local target changed after planning: download.md");
    expect(vault.files.get("download.md")).toBe("concurrent");
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(vault.removeSafe).not.toHaveBeenCalled(); expect(remote.blob).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("fails closed when a formerly absent download target is created after planning", async () => {
    const vault = fakeVault({}); const remote = fakeRemote([{ path: "download.md", sha: "remote-download", value: "downloaded" }]);
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata()), saveAtomic: vi.fn() };
    vi.mocked(vault.list).mockImplementation(async () => { if (vi.mocked(vault.list).mock.calls.length === 3) vault.files.set("download.md", "concurrent"); return [...vault.files].map(([path, value]) => ({ path, size: value.length, modifiedAt: 1 })); });

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Local target changed after planning: download.md");
    expect(vault.files.get("download.md")).toBe("concurrent");
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(remote.blob).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("fails closed when a delete-local target changes after planning", async () => {
    const vault = fakeVault({ "removed.md": "base" }); const remote = fakeRemote();
    const before = metadata({ "removed.md": { localSha256: "base", remoteBlobSha: "remote-gone", size: 4, kind: "text", lastDevice: "base", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    vi.mocked(vault.read).mockImplementation(async (path: string) => { if (path === "removed.md" && vi.mocked(vault.read).mock.calls.length === 2) vault.files.set(path, "concurrent"); return bytes(vault.files.get(path) ?? ""); });

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Local target changed after planning: removed.md");
    expect(vault.files.get("removed.md")).toBe("concurrent");
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(vault.removeSafe).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("fails closed when a delete-local target is deleted after planning", async () => {
    const vault = fakeVault({ "removed.md": "base" }); const remote = fakeRemote();
    const before = metadata({ "removed.md": { localSha256: "base", remoteBlobSha: "remote-gone", size: 4, kind: "text", lastDevice: "base", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    vi.mocked(vault.list).mockImplementation(async () => { if (vi.mocked(vault.list).mock.calls.length === 3) vault.files.delete("removed.md"); return [...vault.files].map(([path, value]) => ({ path, size: value.length, modifiedAt: 1 })); });

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Local target changed after planning: removed.md");
    expect(vault.removeSafe).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("validates every local mutation target before applying any mixed plan mutation", async () => {
    const vault = fakeVault({ "first.md": "base-first", "second.md": "base-second" });
    const remote = fakeRemote([{ path: "first.md", sha: "remote-first", value: "first" }, { path: "second.md", sha: "remote-second", value: "second" }]);
    const before = metadata({
      "first.md": { localSha256: "base-first", remoteBlobSha: "old-first", size: 10, kind: "text", lastDevice: "base", lastSyncAt: "x" },
      "second.md": { localSha256: "base-second", remoteBlobSha: "old-second", size: 11, kind: "text", lastDevice: "base", lastSyncAt: "x" },
    });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    vi.mocked(vault.read).mockImplementation(async (path: string) => { if (path === "second.md" && vi.mocked(vault.read).mock.calls.length === 4) vault.files.set(path, "concurrent"); return bytes(vault.files.get(path) ?? ""); });

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Local target changed after planning: second.md");
    expect(vault.files.get("first.md")).toBe("base-first"); expect(vault.files.get("second.md")).toBe("concurrent");
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(vault.removeSafe).not.toHaveBeenCalled(); expect(remote.blob).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("fails closed when a conflict target is edited after its content is captured", async () => {
    const vault = fakeVault({ "conflict.md": "local-change" });
    const remote = fakeRemote([{ path: "conflict.md", sha: "remote-change", value: "remote-change" }]);
    const before = metadata({ "conflict.md": { localSha256: "base", remoteBlobSha: "base-remote", size: 4, kind: "text", lastDevice: "phone", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    vi.mocked(vault.list).mockImplementation(async () => {
      if (vi.mocked(vault.list).mock.calls.length === 3) vault.files.set("conflict.md", "concurrent-change");
      return [...vault.files].map(([path, value]) => ({ path, size: value.length, modifiedAt: 1 }));
    });

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Local target changed after planning: conflict.md");
    expect(vault.files.get("conflict.md")).toBe("concurrent-change");
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(vault.removeSafe).not.toHaveBeenCalled(); expect(remote.blob).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("rejects a stale confirmation when conflict content changes after preview", async () => {
    const vault = fakeVault({ "conflict.md": "local-change" });
    const remote = fakeRemote([{ path: "conflict.md", sha: "remote-change", value: "remote-change" }]);
    const before = metadata({ "conflict.md": { localSha256: "base", remoteBlobSha: "base-remote", size: 4, kind: "text", lastDevice: "phone", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    const guarded = new SyncEngine({ vault, remote, metadata: store, clock, random: () => 0, hash, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", target: { owner: "octocat", repository: "notes", branch: "main" } });

    const first = await guarded.run({} as AbortSignal, { dryRun: true });
    vault.files.set("conflict.md", "unconfirmed-change");

    await expect(guarded.run(undefined, { confirmationToken: first.preview?.token })).resolves.toMatchObject({ status: "confirmation-required" });
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("rejects a confirmed conflict when its kind changes after preview", async () => {
    const vault = fakeVault({ "conflict.md": "local-change" });
    const remote = fakeRemote([{ path: "conflict.md", sha: "remote-change", value: "remote-change" }]);
    const before = metadata({ "conflict.md": { localSha256: "base", remoteBlobSha: "base-remote", size: 4, kind: "text", lastDevice: "phone", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    const guarded = new SyncEngine({ vault, remote, metadata: store, clock, random: () => 0, hash, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", target: { owner: "octocat", repository: "notes", branch: "main" } });

    const first = await guarded.run({} as AbortSignal, { dryRun: true });
    before.paths["conflict.md"].kind = "json";

    await expect(guarded.run(undefined, { confirmationToken: first.preview?.token })).resolves.toMatchObject({ status: "confirmation-required" });
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("rejects a confirmed binary conflict when its remote device changes after preview", async () => {
    const vault = fakeVault({ "photo.png": "local-binary" });
    const remote = fakeRemote([{ path: "photo.png", sha: "remote-binary", value: "remote-binary" }]);
    const before = metadata({ "photo.png": { localSha256: "base", remoteBlobSha: "base-remote", size: 4, kind: "binary", lastDevice: "phone", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    const guarded = new SyncEngine({ vault, remote, metadata: store, clock, random: () => 0, hash, device: { id: "laptop", label: "Laptop" }, vaultId: "vault-a", target: { owner: "octocat", repository: "notes", branch: "main" } });

    const first = await guarded.run({} as AbortSignal, { dryRun: true });
    before.paths["photo.png"].lastDevice = "tablet";

    await expect(guarded.run(undefined, { confirmationToken: first.preview?.token })).resolves.toMatchObject({ status: "confirmation-required" });
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("validates stale conflict targets before every mutation in a mixed plan", async () => {
    const vault = fakeVault({ "conflict.md": "local-change" });
    const remote = fakeRemote([
      { path: "conflict.md", sha: "remote-change", value: "remote-change" },
      { path: "download.md", sha: "remote-download", value: "downloaded" },
    ]);
    const before = metadata({ "conflict.md": { localSha256: "base", remoteBlobSha: "base-remote", size: 4, kind: "text", lastDevice: "phone", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };
    vi.mocked(vault.list).mockImplementation(async () => {
      if (vi.mocked(vault.list).mock.calls.length === 3) vault.files.set("conflict.md", "concurrent-change");
      return [...vault.files].map(([path, value]) => ({ path, size: value.length, modifiedAt: 1 }));
    });

    await expect(engine(vault, remote, store).run()).rejects.toThrow("Local target changed after planning: conflict.md");
    expect(vault.files.get("conflict.md")).toBe("concurrent-change"); expect(vault.files.has("download.md")).toBe(false);
    expect(vault.writeSafe).not.toHaveBeenCalled(); expect(vault.removeSafe).not.toHaveBeenCalled(); expect(remote.blob).not.toHaveBeenCalled(); expect(remote.publish).not.toHaveBeenCalled(); expect(remote.updateRef).not.toHaveBeenCalled(); expect(store.saveAtomic).not.toHaveBeenCalled();
  });

  it("checkpoints fetched remote head and path records after a download-only local mutation", async () => {
    const vault = fakeVault({});
    const remote = fakeRemote([{ path: "download.md", sha: "remote-download", value: "downloaded" }]);
    vi.mocked(remote.head).mockResolvedValue({ commit: "fetched-commit", tree: "fetched-tree" });
    const before = metadata();
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };

    await expect(engine(vault, remote, store).run()).resolves.toMatchObject({ status: "success" });
    expect(vault.files.get("download.md")).toBe("downloaded");
    expect(remote.publish).not.toHaveBeenCalled();
    expect(remote.updateRef).not.toHaveBeenCalled();
    expect(store.saveAtomic).toHaveBeenCalledWith(expect.objectContaining({
      base: { commit: "fetched-commit", tree: "fetched-tree" },
      paths: expect.objectContaining({ "download.md": expect.objectContaining({ remoteBlobSha: "remote-download" }) }),
    }), undefined);
  });

  it("checkpoints fetched remote head and removes path records after a delete-local-only mutation", async () => {
    const vault = fakeVault({ "removed.md": "unchanged" });
    const remote = fakeRemote();
    vi.mocked(remote.head).mockResolvedValue({ commit: "fetched-commit", tree: "fetched-tree" });
    const before = metadata({ "removed.md": { localSha256: "unchanged", remoteBlobSha: "remote-gone", size: 9, kind: "text", lastDevice: "base", lastSyncAt: "x" } });
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(before), saveAtomic: vi.fn() };

    await expect(engine(vault, remote, store).run()).resolves.toMatchObject({ status: "success" });
    expect(vault.files.has("removed.md")).toBe(false);
    expect(remote.publish).not.toHaveBeenCalled();
    expect(remote.updateRef).not.toHaveBeenCalled();
    expect(store.saveAtomic).toHaveBeenCalledWith(expect.objectContaining({
      base: { commit: "fetched-commit", tree: "fetched-tree" },
      paths: {},
    }), undefined);
  });

  it("surfaces checkpoint persistence failure after a download-only local mutation", async () => {
    const vault = fakeVault({});
    const remote = fakeRemote([{ path: "download.md", sha: "remote-download", value: "downloaded" }]);
    const store: MetadataPort = { load: vi.fn().mockResolvedValue(metadata()), saveAtomic: vi.fn().mockRejectedValue(new Error("checkpoint unavailable")) };

    await expect(engine(vault, remote, store).run()).rejects.toThrow("checkpoint unavailable");
    expect(vault.files.get("download.md")).toBe("downloaded");
    expect(remote.publish).not.toHaveBeenCalled();
    expect(remote.updateRef).not.toHaveBeenCalled();
    expect(store.saveAtomic).toHaveBeenCalledTimes(1);
  });

});

describe("state machine", () => {
  it("coalesces all pending kinds into one manual-priority rerun", async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const run = vi.fn().mockImplementationOnce(async () => gate).mockResolvedValue(undefined);
    const runner = new SyncRunner(run, clock);
    const active = runner.trigger("save"); const timer = runner.trigger("timer"); const manual = runner.trigger("manual");
    expect(timer).toBe(manual); release(); await Promise.all([active, timer, manual]);
    expect(run).toHaveBeenCalledTimes(2); expect(run.mock.calls[1][2]).toBe("manual");
  });
});
