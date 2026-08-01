export type OperationsPhase = "idle" | "scanning" | "syncing" | "cancelled" | "failed" | "complete";
export interface SyncStatusView { phase: OperationsPhase; progress: string; error?: string; retryGuidance?: string; conflicts: number; checkpoint?: { commit: string; tree: string }; }
export class StatusModel {
  private value: SyncStatusView = { phase: "idle", progress: "Ready", conflicts: 0 };
  snapshot(): SyncStatusView { return { ...this.value, checkpoint: this.value.checkpoint && { ...this.value.checkpoint } }; }
  setProgress(phase: OperationsPhase, progress: string): void { this.value = { ...this.value, phase, progress, error: undefined, retryGuidance: undefined }; }
  setFailure(error: string, kind?: "offline" | "rate-limit"): void { this.value = { ...this.value, phase: "failed", error, progress: "Sync failed", retryGuidance: kind === "rate-limit" ? "Wait for GitHub's reset time, then retry." : kind === "offline" ? "Reconnect to the internet, then retry." : undefined }; }
  setCancelled(): void { this.value = { ...this.value, phase: "cancelled", progress: "Sync cancelled. Last safe checkpoint is preserved." }; }
  complete(checkpoint: { commit: string; tree: string }, conflicts: number): void { this.value = { phase: "complete", progress: "Sync complete", conflicts, checkpoint }; }
}
