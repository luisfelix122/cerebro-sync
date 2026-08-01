export type SyncFileKind = "text" | "binary" | "json";

export interface PathMetadata {
  localSha256: string;
  remoteBlobSha: string;
  size: number;
  kind: SyncFileKind;
  lastDevice: string;
  lastSyncAt: string;
}
export interface ConflictRecord { path: string; kind: SyncFileKind; localDevice: string; remoteDevice: string; occurredAt: string; }

export interface SyncMetadata {
  version: 1 | 2;
  vaultId?: string;
  checkpointId?: string;
  repo: { owner: string; name: string; branch: string };
  device: { id: string; label: string };
  base: { commit: string; tree: string };
  paths: Record<string, PathMetadata>;
  conflicts: ConflictRecord[];
  lastRun?: { completedAt: string; status: "success" | "failed" | "cancelled" };
}

export const EMPTY_METADATA: SyncMetadata = {
  version: 2,
  vaultId: "",
  checkpointId: "",
  repo: { owner: "", name: "", branch: "" },
  device: { id: "", label: "" },
  base: { commit: "", tree: "" },
  paths: {},
  conflicts: [],
};

export type BaselineLoadResult = { status: "baseline-required" } | { status: "ready"; baseline: { vaultId: string; target: { owner: string; repository: string; branch: string }; commit: string; tree: string; checkpointId: string; } };

export function loadBaselineIdentity(value: unknown): BaselineLoadResult {
  const metadata = value as Partial<SyncMetadata> | null | undefined;
  if (metadata?.version !== 2 || !metadata.vaultId || !metadata.checkpointId || !metadata.repo?.owner || !metadata.repo.name || !metadata.repo.branch || !metadata.base?.commit || !metadata.base.tree) return { status: "baseline-required" };
  return { status: "ready", baseline: { vaultId: metadata.vaultId, target: { owner: metadata.repo.owner, repository: metadata.repo.name, branch: metadata.repo.branch }, commit: metadata.base.commit, tree: metadata.base.tree, checkpointId: metadata.checkpointId } };
}
