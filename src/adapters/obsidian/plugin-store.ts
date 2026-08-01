import { EMPTY_METADATA, type SyncMetadata } from "../../metadata/schema";
import type { CredentialsPort, MetadataPort } from "../../ports";

interface PluginDataLike { loadData(): Promise<unknown>; saveData(data: unknown): Promise<void>; }
interface StoredData { metadata?: SyncMetadata; credentials?: { githubToken?: string }; vaultId?: string; }

/** Keeps credentials in a distinct data section; the whole data.json path is protected from syncing. */
export class PluginDataStore implements MetadataPort, CredentialsPort {
  constructor(private readonly plugin: PluginDataLike) {}
  async load(): Promise<SyncMetadata> { return (await this.read()).metadata ?? { ...EMPTY_METADATA, repo: { ...EMPTY_METADATA.repo }, device: { ...EMPTY_METADATA.device }, base: { ...EMPTY_METADATA.base }, paths: {}, conflicts: [] }; }
  async saveAtomic(metadata: SyncMetadata): Promise<void> { const current = await this.read(); await this.plugin.saveData({ ...current, metadata }); }
  async getToken(): Promise<string | null> { return (await this.read()).credentials?.githubToken ?? null; }
  async saveToken(token: string): Promise<void> { if (!token.trim()) throw new Error("A GitHub token is required."); const current = await this.read(); await this.plugin.saveData({ ...current, credentials: { githubToken: token } }); }
  async clearToken(): Promise<void> { const current = await this.read(); delete current.credentials; await this.plugin.saveData(current); }
  async getOrCreateVaultId(): Promise<string> { const current = await this.read(); if (current.vaultId) return current.vaultId; const vaultId = crypto.randomUUID(); await this.plugin.saveData({ ...current, vaultId }); return vaultId; }
  private async read(): Promise<StoredData> { return (await this.plugin.loadData() ?? {}) as StoredData; }
}

