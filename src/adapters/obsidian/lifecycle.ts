import type { SyncRunner } from "../../domain/state-machine";

interface VaultEventLike { on(name: "modify" | "create" | "delete", callback: (file: { path: string }) => void): unknown; }
interface LifecycleOptions { intervalMinutes: number; onSave: boolean; onTimer(): void; consumeSelfWrite?(path: string): boolean; registerEvent?(reference: unknown): void; }

/** Registers only Obsidian vault events and browser timers; Android timing is deliberately best effort. */
export class ObsidianLifecycle {
  private debounce?: ReturnType<typeof setTimeout>;
  private interval?: ReturnType<typeof setInterval>;
  isStopped = false;
  constructor(private readonly vault: VaultEventLike, private readonly runner: Pick<SyncRunner, "trigger" | "cancel" | "shouldSuppressWrite">, private readonly options: LifecycleOptions) {}
  start(): void {
    this.isStopped = false;
    for (const event of ["modify", "create", "delete"] as const) this.options.registerEvent?.(this.vault.on(event, file => this.onVaultEvent(file.path)));
    if (this.options.intervalMinutes >= 1) this.interval = setInterval(() => this.options.onTimer(), this.options.intervalMinutes * 60_000);
  }
  stop(): void { this.isStopped = true; if (this.debounce) clearTimeout(this.debounce); if (this.interval) clearInterval(this.interval); this.runner.cancel(); }
  private onVaultEvent(path: string): void {
    if (this.isStopped || !this.options.onSave || this.options.consumeSelfWrite?.(path) || this.runner.shouldSuppressWrite(path)) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => { void this.runner.trigger("save"); }, 500);
  }
}

