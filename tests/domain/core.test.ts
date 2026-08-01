import { describe, expect, it, vi } from "vitest";
import { SyncEngine } from "../../src/domain/sync-engine";
import { SyncRunner } from "../../src/domain/state-machine";
import { EMPTY_METADATA, type SyncMetadata } from "../../src/metadata/schema";
import type { ClockPort, MetadataPort, RemotePort, VaultPort } from "../../src/ports";

const bytes = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);
const hash = (value: Uint8Array) => text(value);

function metadata(paths: SyncMetadata["paths"] = {}): SyncMetadata {
  return { ...EMPTY_METADATA, device: { id: "base", label: "base" }, base: { commit: "base", tree: "base-tree" }, paths };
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
  return new SyncEngine({ vault, remote, metadata: store, clock, random, device: { id: "laptop", label: "Laptop" }, hash });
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
