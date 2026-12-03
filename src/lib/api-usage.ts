/**
 * GivEnergy API usage accounting - the browser's view.
 *
 * GivEnergy meters cloud API access: roughly 10,000 calls per month per
 * account, with a charge for going over. The tally therefore has to live where
 * the calls actually happen (the app server, see `api-usage-store.ts`), so a
 * phone, a laptop and a fresh browser all read the same number.
 *
 * This module is only a mirror: it polls the server's snapshot so the existing
 * budget guard and the Settings panel keep working unchanged.
 */

import {
  DEFAULT_MONTHLY_BUDGET,
  CALLS_PER_SNAPSHOT,
  intervalForUsage,
  makeSnapshot,
  MIN_MONTHLY_BUDGET,
  MAX_MONTHLY_BUDGET,
  clampBudget,
  type ApiUsageSnapshot,
} from "./api-usage-core";

export {
  API_CALL_GROUPS,
  API_GROUP_LABELS,
  CALLS_PER_SNAPSHOT,
  DEFAULT_MONTHLY_BUDGET,
  MIN_MONTHLY_BUDGET,
  MAX_MONTHLY_BUDGET,
  estimateMonthlyCalls,
  intervalForUsage,
} from "./api-usage-core";
export type { ApiCallGroup, ApiUsageSnapshot } from "./api-usage-core";

const ENDPOINT = "/api/api-usage";
/** Well inside a poll cycle, cheap (same origin, no GivEnergy call). */
const POLL_MS = 30_000;

/** Shown until the server answers for the first time. */
const UNKNOWN: ApiUsageSnapshot = makeSnapshot(
  { month: "", day: "", total: 0, today: 0, groups: {} },
  DEFAULT_MONTHLY_BUDGET
);

let snapshot: ApiUsageSnapshot = UNKNOWN;
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
let polling = false;

function adopt(next: ApiUsageSnapshot): void {
  if (!next || typeof next.total !== "number") return;
  // Only wake the UI when something visible changed: this is polled, and the
  // dashboard subscribes to it.
  const changed =
    snapshot.total !== next.total ||
    snapshot.budget !== next.budget ||
    snapshot.month !== next.month ||
    snapshot.day !== next.day;
  snapshot = next;
  if (changed) listeners.forEach((listener) => listener());
}

async function doRefresh(): Promise<void> {
  try {
    const response = await fetch(ENDPOINT, { cache: "no-store" });
    if (response.ok) adopt((await response.json()) as ApiUsageSnapshot);
  } catch {
    // Server unreachable: keep the last known numbers rather than pretending
    // the allowance is untouched.
  }
}

/** Ask the server for the shared tally. Concurrent callers share one request. */
export function refreshApiUsage(): Promise<void> {
  if (inflight) return inflight;
  const run = doRefresh();
  inflight = run;
  void run
    .finally(() => {
      if (inflight === run) inflight = null;
    })
    .catch(() => {
      // doRefresh already swallows failures; this only guards the chain.
    });
  return run;
}

/**
 * Keep the tally fresh while the app is open. Idempotent: the first caller
 * starts it and it runs for the lifetime of the page.
 */
export function startApiUsagePolling(): void {
  if (polling || typeof window === "undefined") return;
  polling = true;
  void refreshApiUsage();
  setInterval(() => {
    void refreshApiUsage();
  }, POLL_MS);
}

export function getApiUsageSnapshot(): ApiUsageSnapshot {
  return snapshot;
}

export function subscribeApiUsage(listener: () => void): () => void {
  listeners.add(listener);
  startApiUsagePolling();
  return () => {
    listeners.delete(listener);
  };
}

export function isBudgetExhausted(): boolean {
  return snapshot.exhausted;
}

export function getRemainingCalls(): number {
  return snapshot.remaining;
}

/** The longest interval the remaining allowance can sustain right now. */
export function suggestedRefreshIntervalSec(
  snapshotCalls: number = CALLS_PER_SNAPSHOT
): number {
  return intervalForUsage(snapshot, snapshotCalls);
}

async function post(body: unknown): Promise<void> {
  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.ok) adopt((await response.json()) as ApiUsageSnapshot);
  } catch {
    // Nothing to save to locally any more; the next poll will show the truth.
  }
}

export async function setMonthlyBudget(next: number): Promise<void> {
  if (!Number.isFinite(next)) return;
  await post({ action: "set-budget", budget: clampBudget(next) });
}

export async function resetApiUsage(): Promise<void> {
  await post({ action: "reset" });
}
