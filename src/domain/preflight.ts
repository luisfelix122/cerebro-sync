import { assertTransferEligible } from "../contracts/transfer";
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
  for (const file of localFiles) {
    assertTransferEligible(file);
  }

  for (const entry of input.remoteTree) {
    if (entry.type === "blob") {
      assertTransferEligible(entry);
    }
  }
}