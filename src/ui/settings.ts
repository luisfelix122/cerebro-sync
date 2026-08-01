export interface SyncSettings { repository?: { owner: string; name: string; branch: string }; deviceLabel: string; onSave: boolean; intervalMinutes: number; }
export const DEFAULT_SETTINGS: SyncSettings = { deviceLabel: "This device", onSave: true, intervalMinutes: 15 };
export function validateIntervalMinutes(value: number): number { if (!Number.isInteger(value) || value < 1) throw new Error("Sync interval must be a whole number of at least one minute."); return value; }
export function updateSettings(current: SyncSettings, patch: Partial<SyncSettings>): SyncSettings { const next = { ...current, ...patch }; next.intervalMinutes = validateIntervalMinutes(next.intervalMinutes); return next; }
export function deviceFlowMessage(available: boolean): string { return available ? "Connect GitHub in your browser using a device code." : "Device flow is unavailable in this build. Use a personal access token instead."; }
