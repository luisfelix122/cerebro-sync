import type { ClockPort } from "../ports";
export type TriggerKind = "save" | "manual" | "timer";
export type SyncOperation = (signal: AbortSignal, operationId: string, kind: TriggerKind) => Promise<void>;

export class SyncRunner {
  private active?: Promise<void>; private activeKind?: TriggerKind; private queued?: { kind: TriggerKind; promise: Promise<void> }; private controller?: AbortController;
  activeOperationId?: string;
  constructor(private readonly operation: SyncOperation, private readonly clock: ClockPort) {}
  trigger(kind: TriggerKind): Promise<void> {
    if (this.active) {
      if (this.activeKind === kind) return this.active;
      if (this.queued) {
        if (kind === "manual") this.queued.kind = "manual";
        return this.queued.promise;
      }
      const queued = { kind, promise: Promise.resolve() as Promise<void> };
      queued.promise = this.active.then(() => this.start(queued.kind)); this.queued = queued; return queued.promise;
    }
    return this.start(kind);
  }
  cancel(): void { this.controller?.abort(); }
  shouldSuppressWrite(operationId: string | undefined): boolean { return Boolean(operationId && operationId === this.activeOperationId); }
  private start(kind: TriggerKind): Promise<void> {
    this.controller = new AbortController(); this.activeKind = kind; this.activeOperationId = `${this.clock.now().getTime()}-${Math.random().toString(36).slice(2)}`;
    const current = this.operation(this.controller.signal, this.activeOperationId, kind).finally(() => { if (this.active === current) { this.active = undefined; this.activeKind = undefined; this.controller = undefined; this.activeOperationId = undefined; this.queued = undefined; } });
    this.active = current; return current;
  }
}
