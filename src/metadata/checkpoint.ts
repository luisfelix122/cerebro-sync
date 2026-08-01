export type CheckpointOutcome = "success" | "failed" | "cancelled";

export interface BaseCheckpoint {
  commit: string;
  tree: string;
}

export function checkpointForSuccess(
  previous: BaseCheckpoint,
  candidate: BaseCheckpoint,
  outcome: CheckpointOutcome,
): BaseCheckpoint {
  if (outcome !== "success") {
    return { ...previous };
  }
  if (!candidate.commit || !candidate.tree) {
    throw new Error("A complete checkpoint requires a commit and tree.");
  }
  return { ...candidate };
}