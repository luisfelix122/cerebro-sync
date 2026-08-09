import { describe, expect, it, vi } from "vitest";
import { preflightTransferBoundaries } from "../../src/domain/preflight";
import type { RemotePort, RemoteTreeEntry } from "../../src/ports/remote";
import type { VaultPort } from "../../src/ports/vault";

function vaultWith(files: Awaited<ReturnType<VaultPort["list"]>>): VaultPort {
  return {
    list: vi.fn().mockResolvedValue(files),
    read: vi.fn(),
    writeSafe: vi.fn(),
    removeSafe: vi.fn(),
  };
}

function remote(): RemotePort {
  return {
    head: vi.fn(),
    tree: vi.fn(),
    treePage: vi.fn(),
    blob: vi.fn(),
    publish: vi.fn(),
    updateRef: vi.fn(),
  };
}

describe("transfer preflight boundaries", () => {
  it("rejects portable canonical collisions before any content read", async () => {
    const vault = vaultWith([{ path: "Notes/Plan.md", size: 1, modifiedAt: 0 }, { path: "notes/plan.md", size: 1, modifiedAt: 0 }]);
    const remotePort = remote();

    await expect(preflightTransferBoundaries({ vault, remote: remotePort, remoteTree: [] })).rejects.toThrow("Canonical path collision");

    expect(vault.read).not.toHaveBeenCalled();
    expect(remotePort.blob).not.toHaveBeenCalled();
  });

  it("rejects local/remote canonical collisions before planning", async () => {
    const vault = vaultWith([{ path: "note.md", size: 1, modifiedAt: 0 }]);
    const remotePort = remote();

    await expect(preflightTransferBoundaries({ vault, remote: remotePort, remoteTree: [{ path: "NOTE.md", sha: "x", size: 1, type: "blob" }] })).rejects.toThrow("Canonical path collision");

    expect(vault.read).not.toHaveBeenCalled();
    expect(remotePort.blob).not.toHaveBeenCalled();
  });
  it("rejects a local 100 MB file before VaultPort.read", async () => {
    const vault = vaultWith([{ path: "movie.mp4", size: 100_000_000, modifiedAt: 0 }]);
    const remotePort = remote();

    await expect(preflightTransferBoundaries({ vault, remote: remotePort, remoteTree: [] })).rejects.toThrow(
      "Files at or above 100 MB cannot be transferred.",
    );

    expect(vault.read).not.toHaveBeenCalled();
    expect(remotePort.blob).not.toHaveBeenCalled();
  });

  it("rejects complete remote-tree metadata at 100 MB before RemotePort.blob", async () => {
    const vault = vaultWith([]);
    const remotePort = remote();
    const completeRemoteTree: RemoteTreeEntry[] = [
      { path: "nested/movie.mp4", sha: "blob-1", size: 100_000_000, type: "blob" },
    ];

    await expect(preflightTransferBoundaries({ vault, remote: remotePort, remoteTree: completeRemoteTree })).rejects.toThrow(
      "Files at or above 100 MB cannot be transferred.",
    );

    expect(remotePort.blob).not.toHaveBeenCalled();
    expect(vault.read).not.toHaveBeenCalled();
  });
});
