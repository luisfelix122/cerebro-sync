import { afterEach, describe, expect, it } from "vitest";
import { GitDataRemoteAdapter, GitHubClient } from "../../src/adapters/github/client";

const repository = process.env.CEREBRO_GITHUB_TEST_REPOSITORY;
const token = process.env.CEREBRO_GITHUB_TEST_TOKEN;
const enabled = process.env.CEREBRO_GITHUB_TEST === "1" && Boolean(repository) && Boolean(token);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

describe.skipIf(!enabled)("real GitHub opt-in contract", () => {
  const cleanup: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()!();
  });

  it("round-trips a temporary Git Data file through the configured private repository", async () => {
    const target = { ...parseRepository(repository!), branch: process.env.CEREBRO_GITHUB_TEST_BRANCH || "main" };
    const remote = new GitDataRemoteAdapter(new GitHubClient(githubRequest), () => token!);
    const path = `cerebro-sync-live/${crypto.randomUUID()}.md`;
    const content = `Cerebro Sync live test ${path}`;
    let createdCommit: string | undefined;

    cleanup.push(async () => {
      if (!createdCommit) return;
      const current = await remote.head(target);
      const deletion = await remote.publish({ target, expectedCommit: current.commit, parentCommit: current.commit, entries: [{ path, action: "delete" }] });
      expect(await remote.updateRef(`refs/heads/${target.branch}`, deletion.commit, current.commit)).toBe("ok");
      const finalHead = await remote.head(target);
      expect(finalHead.commit).toBe(deletion.commit);
      const finalTree = await remote.tree(finalHead.tree);
      expect(finalTree.some(entry => entry.path === path)).toBe(false);
    });

    const initialHead = await remote.head(target);
    const published = await remote.publish({ target, expectedCommit: initialHead.commit, parentCommit: initialHead.commit, entries: [{ path, action: "upsert", data: encoder.encode(content) }] });
    createdCommit = published.commit;
    expect(await remote.updateRef(`refs/heads/${target.branch}`, published.commit, initialHead.commit)).toBe("ok");

    const remoteHead = await remote.head(target);
    expect(remoteHead.commit).toBe(published.commit);
    const entry = (await remote.tree(remoteHead.tree)).find(candidate => candidate.path === path);
    expect(entry).toBeDefined();
    expect(decoder.decode(await remote.blob(entry!.sha))).toBe(content);
  }, 20_000);
});
