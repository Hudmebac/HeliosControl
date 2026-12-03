/**
 * GivEnergy rate-limits a *key* ("rate limited this key, wait a minute"), which
 * is not the monthly allowance. Every page that keeps asking during that minute
 * makes the wait longer, and a settings page firing on mount makes it worse.
 *
 * A 429 of that kind is remembered here once, so cloud reads fail fast with the
 * remaining time and stop hammering the key. Reads that Command Centre can
 * answer on the home PC keep working throughout.
 */

export const DEFAULT_COOLDOWN_MS = 60_000;

let until = 0;

/** Honour GivEnergy's Retry-After when it sends one, otherwise a minute. */
export function noteCloudRateLimit(retryAfterMs?: number): void {
  const wait = Number.isFinite(retryAfterMs) && (retryAfterMs as number) > 0
    ? (retryAfterMs as number)
    : DEFAULT_COOLDOWN_MS;
  until = Math.max(until, Date.now() + Math.max(1_000, wait));
}

export function isCloudRateLimited(): boolean {
  return Date.now() < until;
}

export function cloudRateLimitRemainingSeconds(): number {
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

/** Used by tests and by an explicit user retry. */
export function clearCloudRateLimit(): void {
  until = 0;
}
