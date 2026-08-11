import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubAuthService } from "../../src/adapters/github/auth";
import { GitHubClient } from "../../src/adapters/github/client";
import { PluginDataStore } from "../../src/adapters/obsidian/plugin-store";
import { redactSensitiveText } from "../../src/contracts/redaction";

const flow = { deviceCode: "device-secret", userCode: "ABCD", verificationUri: "https://github.com/login/device", intervalSeconds: 1, expiresIn: 30 };

type PluginState = { credentials?: { githubToken?: string } };
function realStore() {
  let state: PluginState = {};
  const plugin = {
    loadData: vi.fn(async () => state),
    saveData: vi.fn(async (next: PluginState) => { state = next; }),
  };
  return { plugin, store: new PluginDataStore(plugin as never) };
}
function authWith(responses: unknown[]) {
  const requestUrl = vi.fn(async (options: { body?: string }) => { void options; return { json: responses.shift() }; });
  return { auth: new GitHubAuthService(new GitHubClient(requestUrl), realStore().store, "public-client-id"), requestUrl };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("device-flow polling", () => {
  it("waits for an in-flight GitHub mutation after prompt abort instead of hiding its outcome", async () => {
    let resolveTransport!: (value: { json: unknown }) => void;
    const requestUrl = vi.fn(() => new Promise<{ json: unknown }>(resolve => { resolveTransport = resolve; }));
    const controller = new AbortController();
    const request = new GitHubClient(requestUrl).request<{ sha: string }>("/repos/acme/repo/git/refs/heads/main", {
      method: "PATCH",
      body: { sha: "next" },
      signal: controller.signal,
    });

    controller.abort();
    let settled = false;
    void request.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveTransport({ json: { sha: "next" } });
    await expect(request).resolves.toEqual({ sha: "next" });
  });

  it("continues polling for rejected OAuth payloads in messages or response text and redacts surfaced errors", async () => {
    vi.useFakeTimers();
    const messageError = Object.assign(new Error("authorization_pending: device_code=device-secret"), { status: 400 });
    const responseTextError = Object.assign(new Error("OAuth request failed"), { status: 400, response: { text: "slow_down: access_token=ghp_slow_secret" } });
    const terminalError = Object.assign(new Error("invalid_grant: device_code=device-secret&access_token=ghp_terminal_secret"), { status: 400 });
    const requestUrl = vi.fn()
      .mockRejectedValueOnce(messageError)
      .mockRejectedValueOnce(responseTextError)
      .mockRejectedValueOnce(terminalError);
    const pending = new GitHubAuthService(new GitHubClient(requestUrl), realStore().store, "public-client-id").pollDeviceFlow(flow);
    const result = expect(pending).rejects.toThrow(/REDACTED/);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(6_000);
    await result;
    expect(requestUrl).toHaveBeenCalledTimes(3);
  });

  it("classifies HTTP-200 terminal OAuth bodies and writes exactly once only for a token", async () => {
    const success = realStore();
    const successRequest = vi.fn(async () => ({ json: { access_token: "ghp_real_token" } }));
    await new GitHubAuthService(new GitHubClient(successRequest), success.store, "public-client-id").pollDeviceFlow(flow);
    expect(success.plugin.saveData).toHaveBeenCalledTimes(1);
    expect(await success.store.getToken()).toBe("ghp_real_token");

    for (const error of ["access_denied", "expired_token"]) {
      const terminal = realStore();
      const requestUrl = vi.fn(async () => ({ json: { error, error_description: `token=ghp_${error}_secret` } }));
      const service = new GitHubAuthService(new GitHubClient(requestUrl), terminal.store, "public-client-id");
      await expect(service.pollDeviceFlow(flow)).rejects.toThrow(error === "access_denied" ? /access denied/i : /expired/i);
      expect(terminal.plugin.saveData).toHaveBeenCalledTimes(0);
    }
  });

  it("accumulates +5 seconds after each HTTP-200 slow_down and uses the injected client ID", async () => {
    vi.useFakeTimers();
    const { auth, requestUrl } = authWith([{ error: "authorization_pending" }, { error: "slow_down" }, { error: "slow_down" }, { access_token: "ghp_done" }]);
    const pending = auth.pollDeviceFlow(flow);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requestUrl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(requestUrl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(requestUrl).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_999);
    expect(requestUrl).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(requestUrl).toHaveBeenCalledTimes(4);
    expect(JSON.parse(requestUrl.mock.calls[0][0].body!).client_id).toBe("public-client-id");
  });

  it("accepts a terminal result observed at the deadline boundary but expires pending work without another request", async () => {
    vi.useFakeTimers();
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValueOnce(0).mockReturnValue(999);
    const terminal = realStore();
    const terminalRequest = vi.fn(async () => ({ json: { access_token: "ghp_boundary" } }));
    await new GitHubAuthService(new GitHubClient(terminalRequest), terminal.store, "public-client-id").pollDeviceFlow({ ...flow, expiresIn: 1 });
    expect(terminal.plugin.saveData).toHaveBeenCalledTimes(1);

    clock.mockRestore();
    const expiryClock = vi.spyOn(Date, "now");
    expiryClock.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(1_000);
    const { auth, requestUrl } = authWith([{ error: "authorization_pending" }]);
    await expect(auth.pollDeviceFlow({ ...flow, expiresIn: 1 })).rejects.toThrow(/expired/i);
    expect(requestUrl).toHaveBeenCalledTimes(1);
    expiryClock.mockRestore();
  });

  it("rejects request-phase abort promptly, removes its listener, omits requestUrl signal, and ignores late success", async () => {
    let resolveTransport!: (value: { json: unknown }) => void;
    const requestUrl = vi.fn((options: { body?: string }) => { void options; return new Promise<{ json: unknown }>(resolve => { resolveTransport = resolve; }); });
    const client = new GitHubClient(requestUrl);
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const store = realStore();
    const pending = new GitHubAuthService(client, store.store, "public-client-id").pollDeviceFlow(flow, controller.signal);
    await Promise.resolve();
    expect(requestUrl.mock.calls[0][0]).not.toHaveProperty("signal");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(add).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    resolveTransport({ json: { access_token: "ghp_late" } });
    await Promise.resolve();
    expect(store.plugin.saveData).toHaveBeenCalledTimes(0);
  });


  it("rejects unknown HTTP-200 OAuth failures with redacted details and never saves", async () => {
    const target = realStore();
    const service = new GitHubAuthService(new GitHubClient(vi.fn(async () => ({ json: { error: "invalid_grant", error_description: "device_code=device-secret&access_token=ghp_unknown_secret" } }))), target.store, "public-client-id");
    await expect(service.pollDeviceFlow(flow)).rejects.toThrow(/REDACTED/);
    expect(target.plugin.saveData).toHaveBeenCalledTimes(0);
  });

  it("rejects cancellation before polling and while sleeping without another request or save", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const first = realStore();
    const firstRequest = vi.fn(async () => ({ json: { access_token: "ghp_never" } }));
    await expect(new GitHubAuthService(new GitHubClient(firstRequest), first.store, "public-client-id").pollDeviceFlow(flow, preAborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(firstRequest).not.toHaveBeenCalled();
    expect(first.plugin.saveData).toHaveBeenCalledTimes(0);

    vi.useFakeTimers();
    const sleeping = realStore();
    const requestUrl = vi.fn(async () => ({ json: { error: "authorization_pending" } }));
    const controller = new AbortController();
    const pending = new GitHubAuthService(new GitHubClient(requestUrl), sleeping.store, "public-client-id").pollDeviceFlow(flow, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(requestUrl).toHaveBeenCalledTimes(1);
    expect(sleeping.plugin.saveData).toHaveBeenCalledTimes(0);
  });

  it("expires an unresolved request at its absolute deadline and consumes a late rejection", async () => {
    vi.useFakeTimers();
    let rejectTransport!: (error: Error) => void;
    const requestUrl = vi.fn(() => new Promise<{ json: unknown }>((_resolve, reject) => { rejectTransport = reject; }));
    const store = realStore();
    const pending = new GitHubAuthService(new GitHubClient(requestUrl), store.store, "public-client-id").pollDeviceFlow({ ...flow, expiresIn: 1 });
    const expiry = expect(pending).rejects.toThrow(/expired/i);
    await vi.advanceTimersByTimeAsync(1_000);
    await expiry;
    rejectTransport(new Error("late device_code=device-secret"));
    await Promise.resolve();
    expect(store.plugin.saveData).toHaveBeenCalledTimes(0);
  });

  it("expires a hung OAuth request without retaining the caller abort listener", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const requestUrl = vi.fn(() => new Promise<{ json: unknown }>(() => undefined));
    const pending = new GitHubAuthService(new GitHubClient(requestUrl), realStore().store, "public-client-id").pollDeviceFlow({ ...flow, expiresIn: 1 }, controller.signal);

    const expiry = expect(pending).rejects.toThrow(/expired/i);
    await vi.advanceTimersByTimeAsync(1_000);
    await expiry;
    expect(add).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("redacts JSON-quoted OAuth keys and surfaced OAuth failures", () => {
    const source = '{"access_token":"ghp_json_secret","device_code":"device-secret","authorization_code":"auth-secret"}';
    const redacted = redactSensitiveText(source);
    expect(redacted).not.toContain("ghp_json_secret");
    expect(redacted).not.toContain("device-secret");
    expect(redacted).not.toContain("auth-secret");
  });
});
