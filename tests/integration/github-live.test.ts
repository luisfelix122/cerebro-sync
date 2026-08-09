import { describe, expect, it } from "vitest";
import { GitDataRemoteAdapter, GitHubClient } from "../../src/adapters/github/client";

const repository = process.env.CEREBRO_GITHUB_TEST_REPOSITORY;
const token = process.env.CEREBRO_GITHUB_TEST_TOKEN;
const enabled = process.env.CEREBRO_GITHUB_TEST === "1" && Boolean(repository) && Boolean(token);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type GitHubApiRequest = (options: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ json: unknown; status?: number; headers?: Record<string, string> }>;

const MAX_DELETE_ATTEMPTS = 3;

function isMissingRef(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && error.status === 404;
}

async function withTemporaryGithubRef<T>(
  repository: { owner: string; repository: string },
  request: GitHubApiRequest,
  run: (target: { owner: string; repository: string; branch: string }) => Promise<T>,
  createId: () => string = () => crypto.randomUUID(),
): Promise<T> {
  const prefix = `https://api.github.com/repos/${repository.owner}/${repository.repository}`;
  const details = await request({ url: prefix });
  const defaultBranch = (details.json as { default_branch?: unknown }).default_branch;
  if (typeof defaultBranch !== "string" || !defaultBranch) throw new Error("GitHub repository default branch is unavailable.");
  const source = await request({ url: `${prefix}/git/ref/heads/${encodeURIComponent(defaultBranch)}` });
  const sourceCommit = (source.json as { object?: { sha?: unknown } }).object?.sha;
  if (typeof sourceCommit !== "string" || !sourceCommit) throw new Error("GitHub default branch tip is unavailable.");
  const branch = `cerebro-sync-live/${createId()}`;
  let createAttempted = false;
  let primaryError: unknown;
  let cleanupError: unknown;
  let result: T | undefined;
  try {
    createAttempted = true;
    await request({ url: `${prefix}/git/refs`, method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: sourceCommit }) });
    result = await run({ ...repository, branch });
  } catch (error) {
    primaryError = error;
  } finally {
    if (createAttempted) {
      let cleanedUp = false;
      for (let attempt = 1; attempt <= MAX_DELETE_ATTEMPTS; attempt += 1) {
        try {
          await request({ url: `${prefix}/git/refs/heads/${encodeURIComponent(branch)}`, method: "DELETE" });
          cleanedUp = true;
          break;
        } catch (error) {
          if (isMissingRef(error)) {
            cleanedUp = true;
            break;
          }
          cleanupError = error;
        }
      }
      if (cleanedUp) cleanupError = undefined;
    }
  }
  if (primaryError) throw primaryError;
  if (cleanupError) throw cleanupError;
  return result as T;
}

function parseRepository(value: string): { owner: string; repository: string } {
  const [owner, repository, ...extra] = value.split("/");
  if (!owner || !repository || extra.length > 0) throw new Error("CEREBRO_GITHUB_TEST_REPOSITORY must be owner/repository.");
  return { owner, repository };
}

function githubRequest(options: { url: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<{ json: unknown; status?: number; headers?: Record<string, string> }> {
  return globalThis.fetch(options.url, { method: options.method, headers: options.headers, body: options.body }).then(async response => {
    const text = await response.text();
    const headers = Object.fromEntries(response.headers.entries());
    if (!response.ok) {
      const error = Object.assign(new Error(text || `GitHub request failed with ${response.status}.`), { status: response.status, response: { status: response.status, headers, text } });
      throw error;
    }
    return { json: text ? JSON.parse(text) : {}, status: response.status, headers };
  });
}

describe("temporary GitHub live-ref fixture", () => {
  const source = { owner: "owner", repository: "repository" };

  it("creates a unique ref from the default tip and deletes it after success", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const result = await withTemporaryGithubRef(source, async request => {
      calls.push(request);
      if (request.url.endsWith("/repos/owner/repository")) return { json: { default_branch: "trunk" } };
      if (request.url.endsWith("/git/ref/heads/trunk")) return { json: { object: { sha: "base-commit" } } };
      return { json: {} };
    }, async target => {
      expect(target).toEqual({ ...source, branch: "cerebro-sync-live/fixed-id" });
      return "verified";
    }, () => "fixed-id");

    expect(result).toBe("verified");
    expect(calls).toContainEqual(expect.objectContaining({ method: "POST", url: "https://api.github.com/repos/owner/repository/git/refs", body: JSON.stringify({ ref: "refs/heads/cerebro-sync-live/fixed-id", sha: "base-commit" }) }));
    expect(calls).toContainEqual(expect.objectContaining({ method: "DELETE", url: "https://api.github.com/repos/owner/repository/git/refs/heads/cerebro-sync-live%2Ffixed-id" }));
  });

  it("deletes the exact temporary ref when verification fails", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    await expect(withTemporaryGithubRef(source, async request => {
      calls.push(request);
      if (request.url.endsWith("/repos/owner/repository")) return { json: { default_branch: "main" } };
      if (request.url.endsWith("/git/ref/heads/main")) return { json: { object: { sha: "base-commit" } } };
      return { json: {} };
    }, async () => { throw new Error("verification failed"); }, () => "failure-id")).rejects.toThrow("verification failed");

    expect(calls).toContainEqual(expect.objectContaining({ method: "DELETE", url: "https://api.github.com/repos/owner/repository/git/refs/heads/cerebro-sync-live%2Ffailure-id" }));
  });

  it("cleans up after an accepted create whose response is lost", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    await expect(withTemporaryGithubRef(source, async request => {
      calls.push(request);
      if (request.url.endsWith("/repos/owner/repository")) return { json: { default_branch: "main" } };
      if (request.url.endsWith("/git/ref/heads/main")) return { json: { object: { sha: "base-commit" } } };
      if (request.method === "POST") throw Object.assign(new Error("response lost"), { status: 502 });
      return { json: {} };
    }, async () => "unreachable", () => "lost-response-id")).rejects.toThrow("response lost");

    expect(calls).toContainEqual(expect.objectContaining({ method: "DELETE", url: "https://api.github.com/repos/owner/repository/git/refs/heads/cerebro-sync-live%2Flost-response-id" }));
  });

  it("retries transient cleanup and preserves the verification error", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    let deleteAttempts = 0;
    await expect(withTemporaryGithubRef(source, async request => {
      calls.push(request);
      if (request.url.endsWith("/repos/owner/repository")) return { json: { default_branch: "main" } };
      if (request.url.endsWith("/git/ref/heads/main")) return { json: { object: { sha: "base-commit" } } };
      if (request.method === "DELETE" && ++deleteAttempts < 3) throw Object.assign(new Error("temporary failure"), { status: 503 });
      return { json: {} };
    }, async () => { throw new Error("verification failed"); }, () => "retry-id")).rejects.toThrow("verification failed");

    expect(deleteAttempts).toBe(3);
    expect(calls.filter(call => call.method === "DELETE")).toHaveLength(3);
  });
});

describe.skipIf(!enabled)("real GitHub opt-in contract", () => {
  it("round-trips a temporary Git Data file through the configured private repository", async () => {
    const remote = new GitDataRemoteAdapter(new GitHubClient(githubRequest), () => token!);
    const source = parseRepository(repository!);
    let temporaryBranch = "";
    const authenticatedRequest: GitHubApiRequest = options => githubRequest({ ...options, headers: { ...options.headers, Authorization: `Bearer ${token!}` } });

    await withTemporaryGithubRef(source, authenticatedRequest, async target => {
      temporaryBranch = target.branch;
      const path = `cerebro-sync-live/${crypto.randomUUID()}.md`;
      const content = `Cerebro Sync live test ${path}`;
      const initialHead = await remote.head(target);
      const published = await remote.publish({ target, expectedCommit: initialHead.commit, parentCommit: initialHead.commit, entries: [{ path, action: "upsert", data: encoder.encode(content) }] });
      expect(await remote.updateRef(`refs/heads/${target.branch}`, published.commit, initialHead.commit)).toBe("ok");

      const remoteHead = await remote.head(target);
      expect(remoteHead.commit).toBe(published.commit);
      const entry = (await remote.tree(remoteHead.tree)).find(candidate => candidate.path === path);
      expect(entry).toBeDefined();
      expect(decoder.decode(await remote.blob(entry!.sha))).toBe(content);
    });

    expect(temporaryBranch).toMatch(/^cerebro-sync-live\//);
    await expect(authenticatedRequest({ url: `https://api.github.com/repos/${source.owner}/${source.repository}/git/ref/heads/${encodeURIComponent(temporaryBranch)}?cerebro_ref=${Date.now()}` })).rejects.toMatchObject({ status: 404 });
    console.info(`Verified deleted temporary GitHub ref: ${temporaryBranch}`);
  }, 20_000);
});
