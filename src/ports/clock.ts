export interface ClockPort {
  now(): Date;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}
