import { assertTransferEligible } from "../contracts/transfer";
import type { SyncMetadata } from "../metadata/schema";
import type { RemotePort, RemoteTreeEntry, VaultFileMetadata } from "../ports";

export interface PlannedTransfer { path: string; sha?: string; size?: number; }
export interface PlannedConflict { path: string; sha: string; size: number; kind: "text" | "json" | "binary"; remoteDevice: string; }
export interface SyncPlan { upload: PlannedTransfer[]; download: PlannedTransfer[]; deleteLocal: string[]; deleteRemote: string[]; conflicts: PlannedConflict[]; }

export async function collectCompleteRemoteTree(remote: Pick<RemotePort, "treePage">, treeSha: string): Promise<RemoteTreeEntry[]> {
  const all: RemoteTreeEntry[] = [];
  let page: string | undefined;
  do {
    const response = await remote.treePage(treeSha, page);
    all.push(...response.entries);
    page = response.nextPage;
  } while (page !== undefined);
  for (const entry of all) if (entry.type === "blob") assertTransferEligible(entry);
  return all;
}

export async function buildSyncPlan(input: {
  local: readonly VaultFileMetadata[];
  remote: readonly RemoteTreeEntry[];
  metadata: SyncMetadata;
  hashLocal(path: string): Promise<string>;
}): Promise<SyncPlan> {
  const local = new Map(input.local.map(file => [file.path, file]));
  const remote = new Map(input.remote.filter(entry => entry.type === "blob").map(entry => [entry.path, entry]));
  const upload: PlannedTransfer[] = []; const download: PlannedTransfer[] = [];
  const deleteLocal: string[] = []; const deleteRemote: string[] = [];
  const conflicts: PlannedConflict[] = [];
  for (const [path, file] of local) {
    assertTransferEligible(file);
    const prior = input.metadata.paths[path]; const remoteEntry = remote.get(path);
    const localHash = await input.hashLocal(path);
    const localChanged = !prior || localHash !== prior.localSha256;
    const remoteChanged = Boolean(remoteEntry && (!prior || remoteEntry.sha !== prior.remoteBlobSha));
    if (remoteEntry && prior && localChanged && remoteChanged) conflicts.push({ path, sha: remoteEntry.sha, size: remoteEntry.size, kind: prior.kind, remoteDevice: prior.lastDevice });
    else if (localChanged) upload.push({ path, size: file.size });
    else if (!remoteEntry && prior) deleteLocal.push(path);
    else if (remoteEntry && remoteChanged) download.push({ path, sha: remoteEntry.sha, size: remoteEntry.size });
  }
  for (const [path, entry] of remote) if (!local.has(path)) {
    const prior = input.metadata.paths[path];
    if (prior && entry.sha === prior.remoteBlobSha) deleteRemote.push(path);
    else download.push({ path, sha: entry.sha, size: entry.size });
  }
  for (const path of Object.keys(input.metadata.paths)) if (!local.has(path) && !remote.has(path)) deleteRemote.push(path);
  return { upload: sort(upload), download: sort(download), deleteLocal: [...new Set(deleteLocal)].sort(), deleteRemote: [...new Set(deleteRemote)].sort(), conflicts: [...conflicts].sort((a, b) => a.path.localeCompare(b.path)) };
}
function sort(values: PlannedTransfer[]): PlannedTransfer[] { return [...values].sort((a, b) => a.path.localeCompare(b.path)); }
