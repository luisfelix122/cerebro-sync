import { redactSensitiveText } from "../../contracts/redaction";

export type GitHubErrorKind = "offline" | "rate-limit" | "unauthorized" | "not-found" | "race" | "request";
export class GitHubRequestError extends Error {
  constructor(public readonly kind: GitHubErrorKind, message: string, public readonly retryAfter?: string, public readonly oauthError?: "authorization_pending" | "slow_down") { super(redactSensitiveText(message)); this.name = "GitHubRequestError"; }
}
export interface RequestUrlLike { (options: { url: string; method?: string; headers?: Record<string, string>; body?: string; throw?: boolean }): Promise<{ json: unknown; status?: number; headers?: Record<string, string> }>; }
type CancellationPolicy = "abort" | "reconcile";

export class GitHubClient {
  constructor(private readonly requestUrl: RequestUrlLike) {}
  async request<T>(path: string, options: { method?: string; token?: string; body?: unknown; signal?: AbortSignal; cacheBust?: boolean; cancellationPolicy?: CancellationPolicy } = {}): Promise<T> {
    this.assertActive(options.signal);
    const method = options.method ?? "GET";
    const mustReconcile = isMutation(method) && (options.cancellationPolicy ?? "reconcile") === "reconcile";
    try {
      const url = path.startsWith("http") ? path : `https://api.github.com${path}`;
      const request = this.requestUrl({
        url: options.cacheBust ? `${url}${url.includes("?") ? "&" : "?"}cerebro_ref=${Date.now()}` : url,
        method,
        // github.com OAuth endpoints answer form-encoded unless JSON is requested explicitly.
        headers: { Accept: url.startsWith("https://github.com/login/") ? "application/json" : "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(options.cacheBust ? { "Cache-Control": "no-cache", Pragma: "no-cache" } : {}), ...(options.body === undefined ? {} : { "Content-Type": "application/json" }), ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        throw: true,
      });
      const result = await (mustReconcile ? request : raceWithAbort(request, options.signal));
      if (!mustReconcile) this.assertActive(options.signal);
      return result.json as T;
    } catch (error) {
      if (options.signal?.aborted && !mustReconcile) throw abort();
      throw mapError(error);
    }
  }
  private assertActive(signal?: AbortSignal): void { if (signal?.aborted) throw abort(); }
}

interface GitTreeResponse { tree: Array<{ path: string; type: "blob" | "tree"; sha: string; size?: number }>; truncated?: boolean; }
interface TreeCursor { pending: Array<{ sha: string; prefix: string }>; seen: string[]; }
const encodeBase64 = (data: Uint8Array): string => { let text = ""; for (const byte of data) text += String.fromCharCode(byte); return btoa(text); };
const decodeBase64 = (content: string): Uint8Array => Uint8Array.from(atob(content.replaceAll(/\s/g, "")), char => char.charCodeAt(0));
const cursor = (value?: string): TreeCursor => value ? JSON.parse(decodeURIComponent(value)) as TreeCursor : { pending: [], seen: [] };
const nextCursor = (value: TreeCursor): string | undefined => value.pending.length ? encodeURIComponent(JSON.stringify(value)) : undefined;

export function mapError(error: unknown): GitHubRequestError {
  if (error instanceof GitHubRequestError) return error;
  const value = error as { status?: number; message?: string; error?: unknown; response?: { status?: number; headers?: Record<string, string>; text?: string; json?: { error?: unknown } } };
  const status = value.status ?? value.response?.status;
  const message = value.message ?? value.response?.text ?? "GitHub request failed.";
  const oauthError = oauthErrorFrom(value.error, value.message, value.response?.text, value.response?.json?.error);
  if (status === 401 || status === 403 && !value.response?.headers?.["x-ratelimit-reset"]) return new GitHubRequestError("unauthorized", "GitHub authentication failed. Sign in again.");
  if (status === 429 || value.response?.headers?.["x-ratelimit-remaining"] === "0") return new GitHubRequestError("rate-limit", "GitHub rate limit reached. Retry after the reset time.", value.response?.headers?.["x-ratelimit-reset"]);
  if (status === 404) return new GitHubRequestError("not-found", "The selected repository or branch was not found.");
  if (status === 409 || status === 422) return new GitHubRequestError("race", "The branch changed while syncing. Retry safely.");
  if (!status || error instanceof TypeError) return new GitHubRequestError("offline", "Network unavailable. Retry when you are online.");
  return new GitHubRequestError("request", message, undefined, oauthError);
}
function oauthErrorFrom(...values: unknown[]): "authorization_pending" | "slow_down" | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const match = /(?:^|[^a-z_])(authorization_pending|slow_down)(?:$|[^a-z_])/.exec(value);
    if (match) return match[1] as "authorization_pending" | "slow_down";
  }
  return undefined;
}
function abort(): Error { return Object.assign(new Error("Cancelled"), { name: "AbortError" }); }
function isMutation(method: string): boolean { return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()); }
function raceWithAbort<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  const activeSignal = signal;
  if (activeSignal.aborted) { void request.catch(() => undefined); return Promise.reject(abort()); }
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(abort());
    function finish(error?: Error, value?: T): void { activeSignal.removeEventListener("abort", onAbort); if (error) reject(error); else resolve(value as T); }
    activeSignal.addEventListener("abort", onAbort, { once: true });
    request.then(value => finish(undefined, value), error => finish(error));
  });
}

export class GitDataRemoteAdapter {
  constructor(private readonly client: GitHubClient, private readonly token: () => string | null) {}
  async head(target: import("../../contracts/remote").RepositoryTarget, signal?: AbortSignal): Promise<{ commit: string; tree: string }> {
    this.activeTarget = target;
    const expected = this.pendingRef && sameTarget(this.pendingRef.target, target) ? this.pendingRef.commit : undefined;
    const ref = expected ? await this.waitForRef(target, expected, signal) : await this.ref(target, signal);
    if (expected && ref.object.sha !== expected) throw new GitHubRequestError("race", "The branch did not converge on the published commit.");
    if (expected) this.pendingRef = undefined;
    const commit = await this.client.request<{ tree: { sha: string } }>(`/repos/${target.owner}/${target.repository}/git/commits/${ref.object.sha}`, { token: this.requiredToken(), signal });
    return { commit: ref.object.sha, tree: commit.tree.sha };
  }
  async treePage(treeSha: string, page?: string, signal?: AbortSignal): Promise<import("../../ports/remote").RemoteTreePage> {
    const state = cursor(page); if (!page) state.pending.push({ sha: treeSha, prefix: "" });
    const current = state.pending.shift(); if (!current) return { entries: [] };
    const identity = `${current.sha}\u0000${current.prefix}`;
    if (state.seen.includes(identity)) return this.treePage(treeSha, nextCursor(state), signal);
    state.seen.push(identity);
    const response = await this.client.request<GitTreeResponse>(`/repos/${this.ownerRepo()}/git/trees/${current.sha}`, { token: this.requiredToken(), signal });
    if (response.truncated) throw new GitHubRequestError("request", "GitHub returned a truncated tree; sync stopped before transfer.");
    const entries = response.tree.map(entry => ({ path: `${current.prefix}${entry.path}`, sha: entry.sha, size: entry.size ?? 0, type: entry.type }));
    for (const entry of response.tree) if (entry.type === "tree") state.pending.push({ sha: entry.sha, prefix: `${current.prefix}${entry.path}/` });
    return { entries, nextPage: nextCursor(state) };
  }
  async tree(treeSha: string, signal?: AbortSignal): Promise<import("../../ports/remote").RemoteTreeEntry[]> { const all: import("../../ports/remote").RemoteTreeEntry[] = []; let page: string | undefined; do { const result = await this.treePage(treeSha, page, signal); all.push(...result.entries); page = result.nextPage; } while (page); return all; }
  async blob(sha: string, signal?: AbortSignal): Promise<Uint8Array> { const result = await this.client.request<{ content: string; encoding: string }>(`/repos/${this.ownerRepo()}/git/blobs/${sha}`, { token: this.requiredToken(), signal }); if (result.encoding !== "base64") throw new GitHubRequestError("request", "GitHub returned an unsupported blob encoding."); return decodeBase64(result.content); }
  async publish(plan: import("../../contracts/remote").PublishPlan, signal?: AbortSignal): Promise<import("../../contracts/remote").PublishResult> {
    const validated = (await import("../../contracts/remote")).validatePublishPlan(plan); const prefix = `/repos/${validated.target.owner}/${validated.target.repository}`; const token = this.requiredToken();
    const parent = await this.client.request<{ tree: { sha: string } }>(`${prefix}/git/commits/${validated.parentCommit}`, { token, signal }); const remoteBlobShas: Record<string, string> = {};
    const entries = await Promise.all(validated.entries.map(async entry => {
      if (entry.action === "delete") return { path: entry.path, mode: "100644", type: "blob", sha: null };
      const blob = await this.client.request<{ sha: string }>(`${prefix}/git/blobs`, { method: "POST", token, body: { content: encodeBase64(entry.data!), encoding: "base64" }, signal }); remoteBlobShas[entry.path] = blob.sha; return { path: entry.path, mode: "100644", type: "blob", sha: blob.sha };
    }));
    const tree = await this.client.request<{ sha: string }>(`${prefix}/git/trees`, { method: "POST", token, body: { base_tree: parent.tree.sha, tree: entries }, signal });
    const commit = await this.client.request<{ sha: string }>(`${prefix}/git/commits`, { method: "POST", token, body: { message: "Cerebro Sync update", tree: tree.sha, parents: [validated.parentCommit] }, signal });
    return { commit: commit.sha, tree: tree.sha, remoteBlobShas };
  }
  async updateRef(destinationRef: string, nextCommit: string, expectedCommit: string, signal?: AbortSignal): Promise<"ok" | "race"> {
    const selectedRef = this.activeTarget && `refs/heads/${this.activeTarget.branch}`;
    if (!selectedRef || destinationRef !== selectedRef || !expectedCommit) throw new GitHubRequestError("request", "Ref update requires the selected branch and expected commit.");
    try {
      await this.client.request(`/repos/${this.ownerRepo()}/git/${destinationRef}`, { method: "PATCH", token: this.requiredToken(), body: { sha: nextCommit, force: false }, signal });
      this.pendingRef = { target: this.activeTarget!, commit: nextCommit };
      return "ok";
    } catch (error) { if (error instanceof GitHubRequestError && error.kind === "race") return "race"; throw error; }
  }
  async listRepositories(signal?: AbortSignal): Promise<Array<{ owner: string; repository: string }>> { const rows = await this.client.request<Array<{ name: string; owner: { login: string } }>>("/user/repos?per_page=100&sort=updated", { token: this.requiredToken(), signal }); return rows.map(row => ({ owner: row.owner.login, repository: row.name })); }
  async listBranches(target: import("../../contracts/remote").RepositoryTarget, signal?: AbortSignal): Promise<string[]> { const rows = await this.client.request<Array<{ name: string }>>(`/repos/${target.owner}/${target.repository}/branches?per_page=100`, { token: this.requiredToken(), signal }); return rows.map(row => row.name); }
  private requiredToken(): string { const token = this.token(); if (!token) throw new GitHubRequestError("unauthorized", "GitHub authentication is required."); return token; }
  private activeTarget?: import("../../contracts/remote").RepositoryTarget;
  private pendingRef?: { target: import("../../contracts/remote").RepositoryTarget; commit: string };
  private ref(target: import("../../contracts/remote").RepositoryTarget, signal?: AbortSignal): Promise<{ object: { sha: string } }> { return this.client.request(`/repos/${target.owner}/${target.repository}/git/ref/heads/${encodeURIComponent(target.branch)}`, { token: this.requiredToken(), signal, cacheBust: true }); }
  private async waitForRef(target: import("../../contracts/remote").RepositoryTarget, expected: string, signal?: AbortSignal): Promise<{ object: { sha: string } }> {
    let ref = await this.ref(target, signal);
    for (let attempt = 0; ref.object.sha !== expected && attempt < 4; attempt++) { await waitForRefVisibility(50 * 2 ** attempt, signal); ref = await this.ref(target, signal); }
    return ref;
  }
  private ownerRepo(): string { if (!this.activeTarget) throw new GitHubRequestError("request", "A repository target is required for this operation."); return `${this.activeTarget.owner}/${this.activeTarget.repository}`; }
}

function sameTarget(left: import("../../contracts/remote").RepositoryTarget, right: import("../../contracts/remote").RepositoryTarget): boolean { return left.owner === right.owner && left.repository === right.repository && left.branch === right.branch; }
function waitForRefVisibility(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abort());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, milliseconds);
    const onAbort = () => { clearTimeout(timer); done(abort()); };
    function done(error?: Error): void { signal?.removeEventListener("abort", onAbort); if (error) reject(error); else resolve(); }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}


