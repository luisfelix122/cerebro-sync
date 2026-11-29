import { validatePublishPlan, type PublishTreeEntry, type RepositoryTarget } from "../contracts/remote";
import { assertUniqueCanonicalPaths, createTransitionPreview, requiresManualConfirmation, validateConfirmationToken, type TransitionImpact, type TransitionPreview } from "../contracts/sync-safety-policy";
import { loadBaselineIdentity } from "../metadata/schema";
import { binaryConflictCompanionPath, resolveConflict } from "./conflicts";
import { preflightTransferBoundaries } from "./preflight";
import { buildSyncPlan, collectCompleteRemoteTree } from "./planner";
import { kindFor } from "./file-kind";
import { gitBlobSha } from "../primitives/hash";
export { kindFor };
import type { ClockPort, MetadataPort, RemotePort, VaultPort } from "../ports";
import type { PathMetadata, SyncFileKind, SyncMetadata } from "../metadata/schema";

export type SyncStatus = "success" | "failed" | "cancelled" | "confirmation-required";
export interface SyncEngineDependencies { vault: VaultPort; remote: RemotePort; metadata: MetadataPort; clock: ClockPort; random: () => number; hash(data: Uint8Array): string | Promise<string>; device: { id: string; label: string }; vaultId?: string; target?: RepositoryTarget; }
export class SyncEngine {
  constructor(private readonly deps: SyncEngineDependencies) {}
  async run(signal?: AbortSignal, options: { dryRun?: boolean; confirmationToken?: string } = {}): Promise<{ status: SyncStatus; attempts: number; dryRun?: boolean; preview?: TransitionPreview }> {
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
        const baseline = loadBaselineIdentity(previous);
        const baselineRequired = baseline.status === "baseline-required" && !isNewVault(previous);
        const planningMetadata = baselineRequired ? { ...previous, paths: {} } : previous;
        const plan = await buildSyncPlan({ local, remote: remoteTree, metadata: planningMetadata, hashLocal: async path => this.hash(await this.deps.vault.read(path, signal)), gitBlobShaLocal: async path => gitBlobSha(await this.deps.vault.read(path, signal)) }); this.assertActive(signal);
        const impact = impactFor(plan);
        const preview = createTransitionPreview({ baseline: baseline.status === "ready" ? baseline.baseline : null, selectedTarget: target, fetchedHead: head.commit, vaultIsEmpty: local.length === 0, currentVaultId: this.deps.vaultId ?? previous.vaultId ?? "", impact, planContentIdentity: plan.contentIdentity, baselineRequired });
        const requiresConfirmation = requiresManualConfirmation(preview.action);
        if (options.dryRun || preview.action === "baseline-required" || requiresConfirmation && !validateConfirmationToken(preview, options.confirmationToken ?? "", { vaultIsEmpty: local.length === 0, currentVaultId: this.deps.vaultId ?? previous.vaultId ?? "" }, { fetchedHead: head.commit, impact, planContentIdentity: plan.contentIdentity })) return { status: "confirmation-required", attempts: attempt, dryRun: options.dryRun, preview };
        this.assertCanonicalMutationSafety(local.map(file => file.path), plan);
        const confirmedLocalContent = await this.captureConfirmedLocalContent(plan, signal);
        if (!confirmedLocalContent) continue;
        await this.revalidateLocalMutationTargets(plan, signal);
        const outcome = await this.applyPlan(plan, previous, confirmedLocalContent, signal);
        if (outcome.entries.length === 0) {
          if (plan.download.length > 0 || plan.deleteLocal.length > 0 || plan.forget.length > 0 || plan.adopt.length > 0 || baseline.status !== "ready") {
            await this.deps.metadata.saveAtomic(this.completed(previous, target, head.commit, head.tree, outcome, {}), signal); this.assertActive(signal);
          }
          return { status: "success", attempts: attempt };
        }
        assertUniqueCanonicalPaths(outcome.entries.map(entry => entry.path));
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
  private assertCanonicalMutationSafety(existingPaths: readonly string[], plan: Awaited<ReturnType<typeof buildSyncPlan>>): void {
    const generatedCompanions = plan.conflicts
      .filter(item => item.kind === "binary")
      .map(item => binaryConflictCompanionPath(item.path, item.remoteDevice, item.sha));
    const plannedPaths = [...plan.download.map(item => item.path), ...plan.deleteLocal, ...plan.upload.map(item => item.path), ...plan.conflicts.map(item => item.path)];
    assertUniqueCanonicalPaths(plannedPaths);
    const protectedExistingPaths = existingPaths.filter(path => !plannedPaths.includes(path));
    assertUniqueCanonicalPaths([...protectedExistingPaths, ...generatedCompanions]);
    assertUniqueCanonicalPaths([...plannedPaths, ...generatedCompanions]);
  }
  private async captureConfirmedLocalContent(plan: Awaited<ReturnType<typeof buildSyncPlan>>, signal?: AbortSignal): Promise<Map<string, Uint8Array> | null> {
    const content = new Map<string, Uint8Array>();
    for (const item of [...plan.upload, ...plan.conflicts]) {
      this.assertActive(signal); const data = await this.deps.vault.read(item.path, signal); this.assertActive(signal);
      if (await this.hash(data) !== item.localSha256) return null;
      content.set(item.path, data);
    }
    return content;
  }
  private async revalidateLocalMutationTargets(plan: Awaited<ReturnType<typeof buildSyncPlan>>, signal?: AbortSignal): Promise<void> {
    if (plan.localTargetStates.length === 0) return;
    this.assertActive(signal);
    const currentPaths = new Set((await this.deps.vault.list(signal)).map(file => file.path));
    this.assertActive(signal);
    for (const expected of plan.localTargetStates) {
      const present = currentPaths.has(expected.path);
      if (present !== expected.present) throw new Error(`Local target changed after planning: ${expected.path}`);
      if (!present) continue;
      const data = await this.deps.vault.read(expected.path, signal);
      this.assertActive(signal);
      if (await this.hash(data) !== expected.sha256) throw new Error(`Local target changed after planning: ${expected.path}`);
    }
  }
  private async applyPlan(plan: Awaited<ReturnType<typeof buildSyncPlan>>, previous: SyncMetadata, confirmedLocalContent: ReadonlyMap<string, Uint8Array>, signal?: AbortSignal): Promise<{ entries: PublishTreeEntry[]; paths: Record<string, PathMetadata>; conflicts: SyncMetadata["conflicts"] }> {
    const entries: PublishTreeEntry[] = []; const paths = { ...previous.paths }; for (const path of plan.forget) delete paths[path]; for (const item of plan.adopt) paths[item.path] = { localSha256: item.localSha256, remoteBlobSha: item.sha, size: item.size, kind: kindFor(item.path), lastDevice: this.deps.device.id, lastSyncAt: this.deps.clock.now().toISOString() }; const conflicts: SyncMetadata["conflicts"] = [];
    const record = async (path: string, data: Uint8Array, remoteBlobSha: string, kind: SyncFileKind): Promise<void> => { paths[path] = { localSha256: await this.hash(data), remoteBlobSha, size: data.byteLength, kind, lastDevice: this.deps.device.id, lastSyncAt: this.deps.clock.now().toISOString() }; };
    for (const item of plan.download) { this.assertActive(signal); const data = await this.deps.remote.blob(item.sha!, signal); this.assertActive(signal); await this.deps.vault.writeSafe(item.path, data, signal); this.assertActive(signal); await record(item.path, data, item.sha!, kindFor(item.path)); }
    for (const path of plan.deleteLocal) { this.assertActive(signal); await this.deps.vault.removeSafe(path, signal); this.assertActive(signal); delete paths[path]; }
    for (const path of plan.deleteRemote) { this.assertActive(signal); entries.push({ path, action: "delete" }); delete paths[path]; }
    for (const item of plan.upload) { this.assertActive(signal); const data = confirmedLocalContent.get(item.path)!; entries.push({ path: item.path, action: "upsert", data }); await record(item.path, data, await this.hash(data), kindFor(item.path)); }
    for (const item of plan.conflicts) {
      this.assertActive(signal); const [remote] = await Promise.all([this.deps.remote.blob(item.sha, signal)]); const local = confirmedLocalContent.get(item.path)!; this.assertActive(signal);
      const resolved = resolveConflict({ path: item.path, kind: item.kind, local, remote, base: item.kind === "json" ? new TextEncoder().encode("{}") : new Uint8Array(), localDevice: this.deps.device.label, remoteDevice: item.remoteDevice, remoteSha: item.sha });
      await this.deps.vault.writeSafe(item.path, resolved.content, signal); this.assertActive(signal); entries.push({ path: item.path, action: "upsert", data: resolved.content }); await record(item.path, resolved.content, await this.hash(resolved.content), item.kind);
      if (resolved.companionPath) { await this.deps.vault.writeSafe(resolved.companionPath, remote, signal); this.assertActive(signal); entries.push({ path: resolved.companionPath, action: "upsert", data: remote }); await record(resolved.companionPath, remote, item.sha, "binary"); }
      conflicts.push({ path: item.path, kind: item.kind, localDevice: this.deps.device.label, remoteDevice: item.remoteDevice, occurredAt: this.deps.clock.now().toISOString() });
    }
    return { entries, paths, conflicts };
  }
  private completed(previous: SyncMetadata, target: RepositoryTarget, commit: string, tree: string, outcome: Awaited<ReturnType<SyncEngine["applyPlan"]>>, remoteBlobShas: Record<string, string>): SyncMetadata {
    const paths = Object.fromEntries(Object.entries(outcome.paths).map(([path, record]) => [path, { ...record, remoteBlobSha: remoteBlobShas[path] ?? record.remoteBlobSha }]));
    return { ...previous, version: 2, vaultId: this.deps.vaultId ?? previous.vaultId ?? crypto.randomUUID(), checkpointId: crypto.randomUUID(), repo: { owner: target.owner, name: target.repository, branch: target.branch }, device: this.deps.device, base: { commit, tree }, paths, conflicts: [...previous.conflicts, ...outcome.conflicts], lastRun: { completedAt: this.deps.clock.now().toISOString(), status: "success" } };
  }
  private async hash(data: Uint8Array): Promise<string> { return await this.deps.hash(data); }
  private assertActive(signal?: AbortSignal): void { if (signal?.aborted) throw cancelled(); }
}
function impactFor(plan: Awaited<ReturnType<typeof buildSyncPlan>>): TransitionImpact {
  return { upload: plan.upload.map(item => item.path), download: plan.download.map(item => item.path), localDelete: plan.deleteLocal, remoteDelete: plan.deleteRemote, conflicts: plan.conflicts.map(item => item.path) };
}

function isNewVault(metadata: SyncMetadata): boolean { return metadata.version === 2 && !metadata.vaultId && !metadata.checkpointId && !metadata.repo.owner && !metadata.repo.name && !metadata.repo.branch && !metadata.base.commit && !metadata.base.tree && Object.keys(metadata.paths).length === 0; }
function cancelled(): Error { return Object.assign(new Error("Cancelled"), { name: "AbortError" }); }
function isAbort(error: unknown): boolean { return error instanceof Error && error.name === "AbortError"; }



