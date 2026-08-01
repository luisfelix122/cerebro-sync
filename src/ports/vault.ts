export interface VaultFileMetadata {
  path: string;
  size: number;
  modifiedAt: number;
}

export interface VaultPort {
  list(signal?: AbortSignal): Promise<VaultFileMetadata[]>;
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  writeSafe(path: string, data: Uint8Array, signal?: AbortSignal): Promise<void>;
  removeSafe(path: string, signal?: AbortSignal): Promise<void>;
}
