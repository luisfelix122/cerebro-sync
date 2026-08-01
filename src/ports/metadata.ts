import type { SyncMetadata } from "../metadata/schema";

export interface MetadataPort {
  load(signal?: AbortSignal): Promise<SyncMetadata>;
  saveAtomic(metadata: SyncMetadata, signal?: AbortSignal): Promise<void>;
}
