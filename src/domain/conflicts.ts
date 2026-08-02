import type { SyncFileKind } from "../metadata/schema";

const encoder = new TextEncoder(); const decoder = new TextDecoder();
export interface ConflictInput { path: string; kind: SyncFileKind; local: Uint8Array; remote: Uint8Array; base: Uint8Array; localDevice: string; remoteDevice: string; remoteSha?: string; }
export interface ConflictResult { content: Uint8Array; companionPath?: string; provenance: { local: string; remote: string }; }

export function resolveConflict(input: ConflictInput): ConflictResult {
  if (input.kind === "binary") return { content: input.local, companionPath: binaryConflictCompanionPath(input.path, input.remoteDevice, input.remoteSha ?? "unknown"), provenance: { local: input.localDevice, remote: input.remoteDevice } };
  if (input.kind === "json") return { content: encoder.encode(JSON.stringify(mergeJson(JSON.parse(decoder.decode(input.base)), JSON.parse(decoder.decode(input.local)), JSON.parse(decoder.decode(input.remote)), input), null, 2)), provenance: { local: input.localDevice, remote: input.remoteDevice } };
  const content = `<<<<<<< Cerebro Sync conflict from ${input.localDevice}\n${decoder.decode(input.local)}\n=======\nCerebro Sync conflict from ${input.remoteDevice}\n${decoder.decode(input.remote)}\n>>>>>>>`; 
  return { content: encoder.encode(content), provenance: { local: input.localDevice, remote: input.remoteDevice } };
}
function mergeJson(base: unknown, local: unknown, remote: unknown, input: ConflictInput): unknown {
  if (same(local, remote)) return local;
  if (same(local, base)) return remote;
  if (same(remote, base)) return local;
  if (object(base) && object(local) && object(remote)) {
    const result: Record<string, unknown> = {}; const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
    for (const key of [...keys].sort()) result[key] = mergeJson(base[key], local[key], remote[key], input);
    return result;
  }
  return { $cerebroConflict: { local, remote, base, devices: { local: input.localDevice, remote: input.remoteDevice } } };
}
function object(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
export function binaryConflictCompanionPath(path: string, device: string, sha: string): string { const dot = path.lastIndexOf("."); const base = dot > 0 ? path.slice(0, dot) : path; const ext = dot > 0 ? path.slice(dot) : ""; return `${base}.conflict-${device}-${sha.slice(0, 8)}${ext}`; }
