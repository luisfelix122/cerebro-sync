import { validatePublishPlan, type PublishTreeEntry, type RepositoryTarget } from "../contracts/remote";
import { resolveConflict } from "./conflicts";
import { preflightTransferBoundaries } from "./preflight";
import { buildSyncPlan, collectCompleteRemoteTree } from "./planner";
import type { ClockPort, MetadataPort, RemotePort, VaultPort } from "../ports";
import type { PathMetadata, SyncFileKind, SyncMetadata } from "../metadata/schema";

export type SyncStatus = "success" | "failed" | "cancelled";
export interface SyncEngineDependencies { vault: VaultPort; remote: RemotePort; metadata: MetadataPort; clock: ClockPort; random: () => number; hash(data: Uint8Array): string | Promise<string>; device: { id: string; label: string }; target?: RepositoryTarget; }
export class SyncEngine {
  constructor(private readonly deps: SyncEngineDependencies) {}
  async run(signal?: AbortSignal, options: { dryRun?: boolean } = {}): Promise<{ status: SyncStatus; attempts: number; dryRun?: boolean }> {
    try {
      const previous = await this.deps.metadata.load(signal); this.assertActive(signal);
      const target = this.deps.target ?? { owner: previous.repo.owner || "local", repository: previous.repo.name || "vault", branch: previous.repo.branch || "main" };
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        this.assertActive(signal);
        const head = await this.deps.remote.head(target, signal); this.assertActive(signal);
        const remoteTree = await collectCompleteRemoteTree({ treePage: (tree, page) => this.deps.remote.treePage(tree, page, signal) }, head.tree);
        this.assertActive(signal);
        await preflightTransferBoundaries({ vault: this.deps.vault, remote: this.deps.remote, remoteTree }); this.assertActive(signal);
        const local = await this.deps.vault.list(signal); this.assertActive(signal);
        const plan = await buildSyncPlan({ local, remote: remoteTree, metadata: previous, hashLocal: async path => this.hash(await this.deps.vault.read(path, signal)) }); this.assertActive(signal);
        if (options.dryRun) return { status: "success", attempts: attempt, dryRun: true };
        const outcome = await this.applyPlan(plan, previous, signal);
        if (outcome.entries.length === 0) return { status: "success", attempts: attempt };
        const published = await this.deps.remote.publish(validatePublishPlan({ target, expectedCommit: head.commit, parentCommit: head.commit, entries: outcome.entries }), signal); this.assertActive(signal);
        const cas = await this.deps.remote.updateRef(`refs/heads/${target.branch}`, published.commit, head.commit, signal); this.assertActive(signal);
        if (cas === "ok") {
          const next = this.completed(previous, target, published.commit, published.tree, outcome, published.remoteBlobShas ?? {});
          await this.deps.metadata.saveAtomic(next, signal); this.assertActive(signal);
          return { status: "success", attempts: attempt };
        }
        if (attempt < 3) { await this.deps.clock.sleep(Math.floor(25 * attempt * (1 + this.deps.random())), signal); this.assertActive(signal); }
      }
      return { status: "failed", attempts: 3 };
    } catch (error) {
      if (signal?.aborted || isAbort(error)) return { status: "cancelled", attempts: 0 };
      throw error;
    }
  }
  private async applyPlan(plan: Awaited<ReturnType<typeof buildSyncPlan>>, previous: SyncMetadata, signal?: AbortSignal): Promise<{ entries: PublishTreeEntry[]; paths: Record<string, PathMetadata>; conflicts: SyncMetadata["conflicts"] }> {
    const entries: PublishTreeEntry[] = []; const paths = { ...previous.paths }; const conflicts: SyncMetadata["conflicts"] = [];
    const record = async (path: string, data: Uint8Array, remoteBlobSha: string, kind: SyncFileKind): Promise<void> => { paths[path] = { localSha256: await this.hash(data), remoteBlobSha, size: data.byteLength, kind, lastDevice: this.deps.device.id, lastSyncAt: this.deps.clock.now().toISOString() }; };
    for (const item of plan.download) { this.assertActive(signal); const data = await this.deps.remote.blob(item.sha!, signal); this.assertActive(signal); await this.deps.vault.writeSafe(item.path, data, signal); this.assertActive(signal); await record(item.path, data, item.sha!, kindFor(item.path)); }
    for (const path of plan.deleteLocal) { this.assertActive(signal); await this.deps.vault.removeSafe(path, signal); this.assertActive(signal); delete paths[path]; }
    for (const path of plan.deleteRemote) { this.assertActive(signal); entries.push({ path, action: "delete" }); delete paths[path]; }
    for (const item of plan.upload) { this.assertActive(signal); const data = await this.deps.vault.read(item.path, signal); this.assertActive(signal); entries.push({ path: item.path, action: "upsert", data }); await record(item.path, data, await this.hash(data), kindFor(item.path)); }
    for (const item of plan.conflicts) {
      this.assertActive(signal); const [local, remote] = await Promise.all([this.deps.vault.read(item.path, signal), this.deps.remote.blob(item.sha, signal)]); this.assertActive(signal);
      const resolved = resolveConflict({ path: item.path, kind: item.kind, local, remote, base: item.kind === "json" ? new TextEncoder().encode("{}") : new Uint8Array(), localDevice: this.deps.device.label, remoteDevice: item.remoteDevice, remoteSha: item.sha });
      await this.deps.vault.writeSafe(item.path, resolved.content, signal); this.assertActive(signal); entries.push({ path: item.path, action: "upsert", data: resolved.content }); await record(item.path, resolved.content, await this.hash(resolved.content), item.kind);
      if (resolved.companionPath) { await this.deps.vault.writeSafe(resolved.companionPath, remote, signal); this.assertActive(signal); entries.push({ path: resolved.companionPath, action: "upsert", data: remote }); await record(resolved.companionPath, remote, item.sha, "binary"); }
      conflicts.push({ path: item.path, kind: item.kind, localDevice: this.deps.device.label, remoteDevice: item.remoteDevice, occurredAt: this.deps.clock.now().toISOString() });
    }
    return { entries, paths, conflicts };
  }
  private completed(previous: SyncMetadata, target: RepositoryTarget, commit: string, tree: string, outcome: Awaited<ReturnType<SyncEngine["applyPlan"]>>, remoteBlobShas: Record<string, string>): SyncMetadata {
    const paths = Object.fromEntries(Object.entries(outcome.paths).map(([path, record]) => [path, { ...record, remoteBlobSha: remoteBlobShas[path] ?? record.remoteBlobSha }]));
    return { ...previous, repo: { owner: target.owner, name: target.repository, branch: target.branch }, device: this.deps.device, base: { commit, tree }, paths, conflicts: [...previous.conflicts, ...outcome.conflicts], lastRun: { completedAt: this.deps.clock.now().toISOString(), status: "success" } };
  }
  private async hash(data: Uint8Array): Promise<string> { return await this.deps.hash(data); }
  private assertActive(signal?: AbortSignal): void { if (signal?.aborted) throw cancelled(); }
}
function kindFor(path: string): SyncFileKind { return path.toLowerCase().endsWith(".json") ? "json" : /\.(png|jpg|jpeg|gif|pdf|zip|mp3|mp4)$/i.test(path) ? "binary" : "text"; }
function cancelled(): Error { return Object.assign(new Error("Cancelled"), { name: "AbortError" }); }
function isAbort(error: unknown): boolean { return error instanceof Error && error.name === "AbortError"; }



