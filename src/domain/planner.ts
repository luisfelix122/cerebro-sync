import { assertTransferEligible, isTransferPathAllowed } from "../contracts/transfer";
import { assertUniqueCanonicalPaths } from "../contracts/sync-safety-policy";
import type { SyncMetadata } from "../metadata/schema";
import { kindFor } from "./file-kind";
import type { RemotePort, RemoteTreeEntry, VaultFileMetadata } from "../ports";

export interface PlannedTransfer { path: string; sha?: string; localSha256?: string; size?: number; }
export interface PlannedConflict { path: string; sha: string; localSha256: string; size: number; kind: "text" | "json" | "binary"; remoteDevice: string; }
export interface PlannedAdoption { path: string; sha: string; localSha256: string; size: number; }
export interface PlannedLocalTargetState { path: string; present: boolean; sha256?: string; }
export interface SyncPlan { upload: PlannedTransfer[]; download: PlannedTransfer[]; deleteLocal: string[]; deleteRemote: string[]; conflicts: PlannedConflict[]; localTargetStates: PlannedLocalTargetState[]; forget: string[]; adopt: PlannedAdoption[]; contentIdentity: string; }

export async function collectCompleteRemoteTree(remote: Pick<RemotePort, "treePage">, treeSha: string): Promise<RemoteTreeEntry[]> {
  const all: RemoteTreeEntry[] = [];
  let page: string | undefined;
  do {
    const response = await remote.treePage(treeSha, page);
    all.push(...response.entries);
    page = response.nextPage;
  } while (page !== undefined);
  // Paths this plugin never syncs (e.g. a workspace.json committed by another tool) stay untouched in the remote tree.
  const eligible = all.filter(entry => entry.type !== "blob" || isTransferPathAllowed(entry.path));
  for (const entry of eligible) if (entry.type === "blob") assertTransferEligible(entry);
  return eligible;
}

export async function buildSyncPlan(input: {
  local: readonly VaultFileMetadata[];
  remote: readonly RemoteTreeEntry[];
  metadata: SyncMetadata;
  hashLocal(path: string): Promise<string>;
  /** Git blob id of the local content; lets a first sync recognise files that already match the remote. */
  gitBlobShaLocal?(path: string): Promise<string>;
}): Promise<SyncPlan> {
  const remotePaths = input.remote.filter(entry => entry.type === "blob").map(entry => entry.path);
  assertUniqueCanonicalPaths(input.local.map(file => file.path));
  assertUniqueCanonicalPaths(remotePaths);
  for (const path of input.local.map(file => file.path)) {
    const collision = remotePaths.find(remotePath => remotePath !== path && remotePath.normalize("NFC").toLocaleLowerCase("en-US") === path.normalize("NFC").toLocaleLowerCase("en-US"));
    if (collision) throw new Error(`Canonical path collision: ${collision}`);
  }
  const local = new Map(input.local.map(file => [file.path, file]));
  const remote = new Map(input.remote.filter(entry => entry.type === "blob").map(entry => [entry.path, entry]));
  const localHashes = new Map<string, string>();
  const upload: PlannedTransfer[] = []; const download: PlannedTransfer[] = [];
  const deleteLocal: string[] = []; const deleteRemote: string[] = [];
  const conflicts: PlannedConflict[] = []; const adopt: PlannedAdoption[] = [];
  for (const [path, file] of local) {
    assertTransferEligible(file);
    const prior = input.metadata.paths[path]; const remoteEntry = remote.get(path);
    const localHash = await input.hashLocal(path);
    localHashes.set(path, localHash);
    const localChanged = !prior || localHash !== prior.localSha256;
    const remoteChanged = Boolean(remoteEntry && (!prior || remoteEntry.sha !== prior.remoteBlobSha));
    if (remoteEntry && !prior) {
      // Never synced before but present on both sides (e.g. an existing vault joining its repository):
      // identical content is adopted without transfer; different content is a conflict, never a silent overwrite.
      if (input.gitBlobShaLocal && await input.gitBlobShaLocal(path) === remoteEntry.sha) adopt.push({ path, sha: remoteEntry.sha, localSha256: localHash, size: file.size });
      else conflicts.push({ path, sha: remoteEntry.sha, localSha256: localHash, size: remoteEntry.size, kind: kindFor(path), remoteDevice: "GitHub" });
    }
    else if (remoteEntry && prior && localChanged && remoteChanged) conflicts.push({ path, sha: remoteEntry.sha, localSha256: localHash, size: remoteEntry.size, kind: prior.kind, remoteDevice: prior.lastDevice });
    else if (localChanged) upload.push({ path, localSha256: localHash, size: file.size });
    else if (!remoteEntry && prior) deleteLocal.push(path);
    else if (remoteEntry && remoteChanged) download.push({ path, sha: remoteEntry.sha, size: remoteEntry.size });
  }
  for (const [path, entry] of remote) if (!local.has(path)) {
    const prior = input.metadata.paths[path];
    if (prior && entry.sha === prior.remoteBlobSha) deleteRemote.push(path);
    else download.push({ path, sha: entry.sha, size: entry.size });
  }
  // Deleted on both sides: nothing to publish, only drop the stale metadata record.
  const forget = Object.keys(input.metadata.paths).filter(path => !local.has(path) && !remote.has(path)).sort();
  const plan = { upload: sort(upload), download: sort(download), deleteLocal: [...new Set(deleteLocal)].sort(), deleteRemote: [...new Set(deleteRemote)].sort(), conflicts: [...conflicts].sort((a, b) => a.path.localeCompare(b.path)) };
  const localTargetStates = [...new Set([...plan.download.map(item => item.path), ...plan.deleteLocal, ...plan.conflicts.map(item => item.path)])].sort().map(path => {
    const present = local.has(path);
    return present ? { path, present, sha256: localHashes.get(path)! } : { path, present };
  });
  const adopted = [...adopt].sort((a, b) => a.path.localeCompare(b.path));
  return { ...plan, localTargetStates, forget, adopt: adopted, contentIdentity: JSON.stringify({ adopt: adopted.map(({ path, sha }) => [path, sha]), upload: plan.upload.map(({ path, localSha256 }) => [path, localSha256]), download: plan.download.map(({ path, sha }) => [path, sha]), deleteLocal: plan.deleteLocal, deleteRemote: plan.deleteRemote, conflicts: plan.conflicts.map(({ path, localSha256, sha, kind, remoteDevice }) => [path, localSha256, sha, kind, remoteDevice]), localTargetStates: localTargetStates.map(({ path, present, sha256 }) => [path, present, sha256 ?? null]) }) };
}
function sort(values: PlannedTransfer[]): PlannedTransfer[] { return [...values].sort((a, b) => a.path.localeCompare(b.path)); }
