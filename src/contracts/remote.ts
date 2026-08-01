const SELECTOR = /^(?!.*(?:\.\.|[\\/]))[A-Za-z0-9_.-]+$/;
const BRANCH = /^(?!refs\/)(?!.*(?:\.\.|[\\]))[A-Za-z0-9_./-]+$/;

export interface RepositoryTarget {
  owner: string;
  repository: string;
  branch: string;
}

export interface PublishPlan {
  target: RepositoryTarget;
  expectedCommit: string;
  parentCommit: string;
  entries: PublishTreeEntry[];
  destinationRef?: string;
}

/** A complete desired delta; adapters construct the Git tree from this, never a synthetic head tree. */
export interface PublishTreeEntry { path: string; action: "upsert" | "delete"; data?: Uint8Array; }
export interface PublishResult { commit: string; tree: string; remoteBlobShas?: Record<string, string>; }

export interface ValidatedPublishPlan extends PublishPlan {
  destinationRef: string;
}

export function validateRepositoryTarget(target: RepositoryTarget): RepositoryTarget {
  if (!SELECTOR.test(target.owner) || !SELECTOR.test(target.repository) || !BRANCH.test(target.branch)) {
    throw new Error("Repository target contains an unsafe selector.");
  }
  return { ...target };
}

export function validatePublishPlan(plan: PublishPlan): ValidatedPublishPlan {
  const target = validateRepositoryTarget(plan.target);
  if (!plan.expectedCommit || !plan.parentCommit || plan.expectedCommit !== plan.parentCommit) {
    throw new Error("Publish plan must retain the fetched parent commit.");
  }
  if (plan.entries.length === 0 || plan.entries.some(entry => !entry.path || (entry.action === "upsert" && !entry.data))) {
    throw new Error("Publish plan requires a non-empty final entry delta.");
  }

  const destinationRef = `refs/heads/${target.branch}`;
  if (plan.destinationRef !== undefined && plan.destinationRef !== destinationRef) {
    throw new Error("Publish plan can update only the selected branch ref.");
  }

  return { ...plan, target, destinationRef };
}
