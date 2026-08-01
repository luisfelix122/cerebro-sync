export const MAX_REF_RACE_RETRIES = 3;

export function isRefRaceRetryAllowed(attempt: number): boolean {
  return Number.isInteger(attempt) && attempt >= 1 && attempt <= MAX_REF_RACE_RETRIES;
}