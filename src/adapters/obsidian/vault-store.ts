import { isProtectedPath, normalizeVaultPath } from "../../contracts/path";
import { isTransferPathAllowed } from "../../contracts/transfer";
import type { VaultFileMetadata, VaultPort } from "../../ports/vault";

interface AdapterLike {
  exists(path: string): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir?(path: string): Promise<void>;
  rename?(from: string, to: string): Promise<void>;
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
}
interface FileLike { path: string; stat: { size: number; mtime: number }; }
interface VaultLike {
  adapter: AdapterLike;
  getAbstractFileByPath(path: string): FileLike | null;
  createBinary(path: string, data: ArrayBuffer): Promise<unknown>;
  modifyBinary(file: FileLike, data: ArrayBuffer): Promise<void>;
  delete(file: FileLike): Promise<void>;
  getFiles(): FileLike[];
}

const asBuffer = (data: Uint8Array): ArrayBuffer => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
const internalPath = (kind: "tmp" | "backup", path: string) => `.cerebro-sync/${kind}/${encodeURIComponent(path)}`;

/** Vault/adapter-only implementation; plugin internals are never eligible for syncing. */
export class ObsidianVaultStore implements VaultPort {
  private readonly selfWrites = new Set<string>();
  constructor(private readonly vault: VaultLike) {}

  async list(): Promise<VaultFileMetadata[]> {
    const paths = await this.walk("");
    return paths
      .map(path => normalizeVaultPath(path))
      // Workspace state, other plugins, .git and .trash are skipped instead of aborting the whole sync.
      .filter(path => isTransferPathAllowed(path))
      .map(path => {
        const file = this.vault.getAbstractFileByPath(path);
        return { path, size: file?.stat.size ?? 0, modifiedAt: file?.stat.mtime ?? 0 };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async readText(path: string): Promise<string> { return new TextDecoder().decode(await this.read(path)); }
  async writeTextSafe(path: string, value: string): Promise<void> { await this.writeSafe(path, new TextEncoder().encode(value)); }

  async read(path: string): Promise<Uint8Array> {
    const safe = this.safe(path);
    return new Uint8Array(await this.vault.adapter.readBinary(safe));
  }

  async writeSafe(path: string, data: Uint8Array): Promise<void> {
    const safe = this.safe(path); const temp = internalPath("tmp", safe); const backup = internalPath("backup", safe);
    await this.ensureParent(temp);
    const hadOriginal = await this.vault.adapter.exists(safe);
    try {
      await this.vault.adapter.writeBinary(temp, asBuffer(data));
      if (hadOriginal) { await this.ensureParent(backup); await this.vault.adapter.writeBinary(backup, await this.vault.adapter.readBinary(safe)); }
      if (this.vault.adapter.rename) await this.vault.adapter.rename(temp, safe);
      else await this.vault.adapter.writeBinary(safe, asBuffer(data));
      this.selfWrites.add(safe);
      if (await this.vault.adapter.exists(backup)) await this.vault.adapter.remove(backup);
    } catch (error) {
      if (hadOriginal && await this.vault.adapter.exists(backup)) await this.vault.adapter.writeBinary(safe, await this.vault.adapter.readBinary(backup));
      throw error;
    } finally {
      if (await this.vault.adapter.exists(temp)) await this.vault.adapter.remove(temp);
    }
  }

  async removeSafe(path: string): Promise<void> {
    const safe = this.safe(path); const backup = internalPath("backup", safe);
    const exists = await this.vault.adapter.exists(safe); if (!exists) return;
    await this.ensureParent(backup);
    await this.vault.adapter.writeBinary(backup, await this.vault.adapter.readBinary(safe));
    try {
      const file = this.vault.getAbstractFileByPath(safe);
      if (file) await this.vault.delete(file); else await this.vault.adapter.remove(safe);
      this.selfWrites.add(safe);
      await this.vault.adapter.remove(backup);
    } catch (error) {
      if (await this.vault.adapter.exists(backup)) await this.vault.adapter.writeBinary(safe, await this.vault.adapter.readBinary(backup));
      throw error;
    }
  }

  consumeSelfWrite(path: string): boolean {
    const safe = normalizeVaultPath(path);
    const found = this.selfWrites.delete(safe);
    return found;
  }

  private safe(path: string): string { const safe = normalizeVaultPath(path); if (isProtectedPath(safe)) throw new Error("Plugin-owned paths cannot be accessed through sync."); return safe; }
  private async ensureParent(path: string): Promise<void> { const slash = path.lastIndexOf("/"); if (slash > 0) await this.vault.adapter.mkdir?.(path.slice(0, slash)); }
  private async walk(path: string): Promise<string[]> {
    const result = await this.vault.adapter.list(path); const childFolders = await Promise.all(result.folders.map(folder => this.walk(folder)));
    return [...result.files, ...childFolders.flat()];
  }
}


