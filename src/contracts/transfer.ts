import { normalizeVaultPath, isProtectedPath } from "./path";

export const GITHUB_BLOB_LIMIT_BYTES = 100_000_000;

export interface TransferCandidate {
  path: string;
  size: number;
}

/** Version-control internals and Obsidian's local trash are never part of the synced vault. */
const NEVER_SYNCED_PREFIXES = [".git/", ".trash/"];
const OBSIDIAN_ALLOWED_FILES = new Set([".obsidian/app.json", ".obsidian/appearance.json", ".obsidian/core-plugins.json", ".obsidian/hotkeys.json"]);

export function isTransferPathAllowed(path: string): boolean {
  const normalized = normalizeVaultPath(path);
  const folded = normalized.toLocaleLowerCase("en-US");
  if (isProtectedPath(normalized)) return false;
  if (NEVER_SYNCED_PREFIXES.some(prefix => folded.startsWith(prefix))) return false;
  if (!folded.startsWith(".obsidian/")) return true;
  return OBSIDIAN_ALLOWED_FILES.has(folded) || /^\.obsidian\/snippets\/[^/]+\.css$/.test(folded);
}

export function assertTransferEligible(candidate: TransferCandidate): void {
  const path = normalizeVaultPath(candidate.path);
  if (!isTransferPathAllowed(path)) throw new Error("This path cannot be transferred.");
  if (!Number.isSafeInteger(candidate.size) || candidate.size < 0 || candidate.size >= GITHUB_BLOB_LIMIT_BYTES) {
    throw new Error("Files at or above 100 MB cannot be transferred.");
  }
}
