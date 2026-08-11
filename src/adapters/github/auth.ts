import type { CredentialsPort } from "../../ports";
import { GitHubClient, GitHubRequestError } from "./client";

export interface DeviceFlowStart { deviceCode: string; userCode: string; verificationUri: string; intervalSeconds: number; expiresIn: number; }
type PollResponse = { access_token?: string; error?: string; error_description?: string };

function expired(): GitHubRequestError { return new GitHubRequestError("request", "Device authorization expired. Start a new device flow."); }
function waitUntil(milliseconds: number, deadline: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error("Cancelled"), { name: "AbortError" }));
  const duration = Math.max(0, Math.min(milliseconds, deadline - Date.now()));
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => done(), duration);
    const onAbort = () => done(Object.assign(new Error("Cancelled"), { name: "AbortError" }));
    function done(error?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function linkedCancellationSignal(parent?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (parent?.aborted) controller.abort(); else parent?.addEventListener("abort", onAbort, { once: true });
  let disposed = false;
  return {
    signal: controller.signal,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      parent?.removeEventListener("abort", onAbort);
      controller.abort();
    },
  };
}
function beforeDeadline<T>(promise: Promise<T>, deadline: number, cancel: () => void): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) { cancel(); void promise.catch(() => undefined); return Promise.reject(expired()); }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { if (finish()) { cancel(); reject(expired()); } }, remaining);
    function finish(): boolean {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      return true;
    }
    promise.then(value => { if (finish()) resolve(value); }, error => { if (finish()) reject(error); });
  });
}

export class GitHubAuthService {
  readonly deviceFlowAvailable: boolean;
  constructor(private readonly client: GitHubClient, private readonly credentials: CredentialsPort, private readonly clientId: string | undefined) { this.deviceFlowAvailable = Boolean(clientId); }
  async beginDeviceFlow(signal?: AbortSignal): Promise<DeviceFlowStart> {
    if (!this.clientId) throw new GitHubRequestError("request", "Device flow is unavailable in this build. Use a personal access token instead.");
    const data = await this.client.request<{ device_code: string; user_code: string; verification_uri: string; interval?: number; expires_in?: number }>("https://github.com/login/device/code", { method: "POST", body: { client_id: this.clientId, scope: "repo" }, signal, cancellationPolicy: "abort" });
    return { deviceCode: data.device_code, userCode: data.user_code, verificationUri: data.verification_uri, intervalSeconds: data.interval ?? 5, expiresIn: data.expires_in ?? 900 };
  }
  async pollDeviceFlow(flow: DeviceFlowStart, signal?: AbortSignal): Promise<void> {
    if (!this.clientId) throw new GitHubRequestError("request", "Device flow is unavailable in this build.");
    const deadline = Date.now() + flow.expiresIn * 1_000;
    let interval = flow.intervalSeconds * 1_000;
    while (Date.now() < deadline) {
      let data: PollResponse;
      const requestAbort = linkedCancellationSignal(signal);
      try {
        data = await beforeDeadline(this.client.request<PollResponse>("https://github.com/login/oauth/access_token", { method: "POST", body: { client_id: this.clientId, device_code: flow.deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }, signal: requestAbort.signal, cancellationPolicy: "abort" }), deadline, requestAbort.dispose);
      } catch (error) {
        if (!(error instanceof GitHubRequestError) || !error.oauthError) throw error;
        data = { error: error.oauthError };
      } finally {
        requestAbort.dispose();
      }
      if (data.access_token) {
        if (signal?.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" });
        await this.credentials.saveToken(data.access_token);
        return;
      }
      if (data.error === "access_denied") throw new GitHubRequestError("request", "Device authorization access denied.");
      if (data.error === "expired_token") throw expired();
      if (data.error && data.error !== "authorization_pending" && data.error !== "slow_down") throw new GitHubRequestError("request", data.error_description ?? `GitHub OAuth error: ${data.error}`);
      if (Date.now() >= deadline) throw expired();
      if (data.error === "slow_down") interval += 5_000;
      await waitUntil(interval, deadline, signal);
      if (Date.now() >= deadline) throw expired();
    }
    throw expired();
  }
  async savePat(token: string): Promise<void> { await this.credentials.saveToken(token); }
  async signOut(): Promise<void> { await this.credentials.clearToken(); }
}
