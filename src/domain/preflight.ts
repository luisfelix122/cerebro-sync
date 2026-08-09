import { assertTransferEligible } from "../contracts/transfer";
import { assertUniqueCanonicalPaths } from "../contracts/sync-safety-policy";
import type { RemotePort, RemoteTreeEntry } from "../ports/remote";
import type { VaultPort } from "../ports/vault";

export interface TransferPreflightInput {
  vault: Pick<VaultPort, "list" | "read">;
  remote: Pick<RemotePort, "blob">;
  /**
   * The caller must supply every entry from the recursively/paginated remote
   * tree before any blob retrieval is attempted. Tree entries are metadata-only.
   */
  remoteTree: readonly RemoteTreeEntry[];
}

/**
 * Enforces transfer-size and protected-path boundaries using metadata only.
 * Content reads and blob downloads belong to the later sync engine.
 */
export async function preflightTransferBoundaries(input: TransferPreflightInput): Promise<void> {
  const localFiles = await input.vault.list();
  const remotePaths = input.remoteTree.filter(entry => entry.type === "blob").map(entry => entry.path);
  assertUniqueCanonicalPaths(localFiles.map(file => file.path));
  assertUniqueCanonicalPaths(remotePaths);
  assertNoCrossCollectionCollision(localFiles.map(file => file.path), remotePaths);
  for (const file of localFiles) {
    assertTransferEligible(file);
  }

  for (const entry of input.remoteTree) {
    if (entry.type === "blob") {
      assertTransferEligible(entry);
    }
  }
}
function assertNoCrossCollectionCollision(localPaths: readonly string[], remotePaths: readonly string[]): void {
  const remoteByKey = new Map(remotePaths.map(path => [path.normalize("NFC").toLocaleLowerCase("en-US"), path]));
  for (const path of localPaths) {
    const remotePath = remoteByKey.get(path.normalize("NFC").toLocaleLowerCase("en-US"));
    if (remotePath !== undefined && remotePath !== path) throw new Error(`Canonical path collision: ${remotePath}`);
  }
}
