import type { CredentialsPort } from "../../ports";
import { GitHubClient, GitHubRequestError } from "./client";

export interface DeviceFlowStart { deviceCode: string; userCode: string; verificationUri: string; intervalSeconds: number; expiresIn: number; }
const wait = (milliseconds: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => { const timer = setTimeout(resolve, milliseconds); signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("Cancelled"), { name: "AbortError" })); }, { once: true }); });

export class GitHubAuthService {
  readonly deviceFlowAvailable: boolean;
  constructor(private readonly client: GitHubClient, private readonly credentials: CredentialsPort, private readonly clientId: string | undefined) { this.deviceFlowAvailable = Boolean(clientId); }
  async beginDeviceFlow(signal?: AbortSignal): Promise<DeviceFlowStart> {
    if (!this.clientId) throw new GitHubRequestError("request", "Device flow is unavailable in this build. Use a personal access token instead.");
    const data = await this.client.request<{ device_code: string; user_code: string; verification_uri: string; interval?: number; expires_in?: number }>("https://github.com/login/device/code", { method: "POST", body: { client_id: this.clientId, scope: "repo" }, signal });
    return { deviceCode: data.device_code, userCode: data.user_code, verificationUri: data.verification_uri, intervalSeconds: data.interval ?? 5, expiresIn: data.expires_in ?? 900 };
  }
  async pollDeviceFlow(flow: DeviceFlowStart, signal?: AbortSignal): Promise<void> {
    if (!this.clientId) throw new GitHubRequestError("request", "Device flow is unavailable in this build.");
    const deadline = Date.now() + flow.expiresIn * 1_000;
    while (Date.now() < deadline) {
      try {
        const data = await this.client.request<{ access_token?: string }>("https://github.com/login/oauth/access_token", { method: "POST", body: { client_id: this.clientId, device_code: flow.deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }, signal });
        if (data.access_token) { await this.credentials.saveToken(data.access_token); return; }
      } catch (error) {
        if (!(error instanceof GitHubRequestError) || !/authorization_pending|slow_down/i.test(error.message)) throw error;
      }
      await wait(flow.intervalSeconds * 1_000, signal);
    }
    throw new GitHubRequestError("request", "Device authorization expired. Start a new device flow.");
  }
  async savePat(token: string): Promise<void> { await this.credentials.saveToken(token); }
  async signOut(): Promise<void> { await this.credentials.clearToken(); }
}
