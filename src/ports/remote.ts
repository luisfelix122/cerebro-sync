import type { PublishPlan, PublishResult, RepositoryTarget } from "../contracts/remote";

export interface RemoteHead {
  commit: string;
  tree: string;
}

export interface RemoteTreeEntry {
  path: string;
  sha: string;
  size: number;
  type: "blob" | "tree";
}

export interface RemoteTreePage {
  entries: RemoteTreeEntry[];
  nextPage?: string;
}

export interface RemotePort {
  head(target: RepositoryTarget, signal?: AbortSignal): Promise<RemoteHead>;
  tree(treeSha: string, signal?: AbortSignal): Promise<RemoteTreeEntry[]>;
  treePage(treeSha: string, page?: string, signal?: AbortSignal): Promise<RemoteTreePage>;
  blob(sha: string, signal?: AbortSignal): Promise<Uint8Array>;
  publish(plan: PublishPlan, signal?: AbortSignal): Promise<PublishResult>;
  updateRef(destinationRef: string, nextCommit: string, expectedCommit: string, signal?: AbortSignal): Promise<"ok" | "race">;
}
