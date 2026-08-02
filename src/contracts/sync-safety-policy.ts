import { canonicalVaultPathKey } from "./path";

export interface TargetIdentity { owner: string; repository: string; branch: string; }
export interface BaselineIdentity { vaultId: string; target: TargetIdentity; commit: string; tree: string; checkpointId: string; }
export type TransitionAction = "same-target" | "pull-empty-vault" | "confirm-repository-replace" | "confirm-branch-change" | "compare-merge-nonempty-vault" | "baseline-required";
export interface TransitionImpact { upload: string[]; download: string[]; localDelete: string[]; remoteDelete: string[]; conflicts: string[]; }
export interface TransitionCounts { upload: number; download: number; localDelete: number; remoteDelete: number; conflicts: number; }
export interface TransitionPreview { baseline: BaselineIdentity | null; source: TargetIdentity | null; destination: TargetIdentity; fetchedHead: string; action: TransitionAction; impact: TransitionImpact; planContentIdentity: string; counts: TransitionCounts; paths: string[]; token: string; }

function exactTarget(left: TargetIdentity, right: TargetIdentity): boolean {
  return left.owner === right.owner && left.repository === right.repository && left.branch === right.branch;
}

export function assertUniqueCanonicalPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const key = canonicalVaultPathKey(path);
    if (seen.has(key)) throw new Error(`Canonical path collision: ${path}`);
    seen.add(key);
  }
}

export function requiresManualConfirmation(action: TransitionAction): boolean { return action !== "same-target" && action !== "baseline-required"; }

export function classifyTargetTransition(baseline: BaselineIdentity | null, selectedTarget: TargetIdentity, vaultIsEmpty: boolean, currentVaultId: string, baselineRequired = false): TransitionAction {
  if (baselineRequired) return "baseline-required";
  if (!baseline) return vaultIsEmpty ? "pull-empty-vault" : "compare-merge-nonempty-vault";
  if (baseline.vaultId !== currentVaultId) return "compare-merge-nonempty-vault";
  if (exactTarget(baseline.target, selectedTarget)) return "same-target";
  if (baseline.target.owner === selectedTarget.owner && baseline.target.repository === selectedTarget.repository) return "confirm-branch-change";
  return "confirm-repository-replace";
}

function sorted(values: readonly string[]): string[] { return [...values].sort((left, right) => left.localeCompare(right)); }
function normalizedImpact(impact: TransitionImpact): TransitionImpact {
  return { upload: sorted(impact.upload), download: sorted(impact.download), localDelete: sorted(impact.localDelete), remoteDelete: sorted(impact.remoteDelete), conflicts: sorted(impact.conflicts) };
}
function countsFor(impact: TransitionImpact): TransitionCounts {
  return { upload: impact.upload.length, download: impact.download.length, localDelete: impact.localDelete.length, remoteDelete: impact.remoteDelete.length, conflicts: impact.conflicts.length };
}
function tokenFor(value: Omit<TransitionPreview, "token" | "paths" | "source" | "counts">): string {
  const payload = JSON.stringify({ baseline: value.baseline, destination: value.destination, fetchedHead: value.fetchedHead, action: value.action, impact: normalizedImpact(value.impact), planContentIdentity: value.planContentIdentity });
  return `sync-confirm:${encodeURIComponent(payload)}`;
}

export function createTransitionPreview(input: { baseline: BaselineIdentity | null; selectedTarget: TargetIdentity; fetchedHead: string; vaultIsEmpty: boolean; currentVaultId: string; impact: TransitionImpact; planContentIdentity?: string; baselineRequired?: boolean; }): TransitionPreview {
  const impact = normalizedImpact(input.impact);
  const paths = sorted([...impact.upload, ...impact.download, ...impact.localDelete, ...impact.remoteDelete, ...impact.conflicts]);
  assertUniqueCanonicalPaths(paths);
  const action = classifyTargetTransition(input.baseline, input.selectedTarget, input.vaultIsEmpty, input.currentVaultId, input.baselineRequired);
  const preview = { baseline: input.baseline, source: input.baseline?.target ?? null, destination: input.selectedTarget, fetchedHead: input.fetchedHead, action, impact, planContentIdentity: input.planContentIdentity ?? "", counts: countsFor(impact), paths };
  return { ...preview, token: tokenFor(preview) };
}

export function validateConfirmationToken(preview: TransitionPreview, token: string, vault: { vaultIsEmpty: boolean; currentVaultId: string }, live: { fetchedHead: string; impact: TransitionImpact; planContentIdentity?: string }): boolean {
  try {
    const previewImpact = normalizedImpact(preview.impact);
    const impact = normalizedImpact(live.impact);
    assertUniqueCanonicalPaths([...previewImpact.upload, ...previewImpact.download, ...previewImpact.localDelete, ...previewImpact.remoteDelete, ...previewImpact.conflicts]);
    assertUniqueCanonicalPaths([...impact.upload, ...impact.download, ...impact.localDelete, ...impact.remoteDelete, ...impact.conflicts]);
    const action = classifyTargetTransition(preview.baseline, preview.destination, vault.vaultIsEmpty, vault.currentVaultId, preview.action === "baseline-required");
    return preview.fetchedHead === live.fetchedHead
      && JSON.stringify(previewImpact) === JSON.stringify(impact)
      && preview.planContentIdentity === (live.planContentIdentity ?? "")
      && preview.action === action
      && token === tokenFor({ baseline: preview.baseline, destination: preview.destination, fetchedHead: live.fetchedHead, action, impact, planContentIdentity: live.planContentIdentity ?? "" });
  } catch { return false; }
}
