/**
 * GivEnergy API usage accounting.
 *
 * GivEnergy now meters cloud API access: accounts are limited to roughly
 * 10,000 calls per month, with a charge for going over. Helios Control used to
 * re-discover devices and re-fetch static data on every dashboard poll, which
 * could burn a whole month's allowance in a day.
 *
 * This module keeps a durable, per-month tally of every call the app makes so
 * that:
 *   - the dashboard can stop polling before the allowence is spent,
 *   - the settings panel can show real usage instead of a guess,
 *   - the app can stretch the poll interval to fit the remaining budget.
 */

export type ApiCallGroup =
  | 'devices'
  | 'live'
  | 'history'
  | 'account'
  | 'ev-charger'
  | 'commands'
  | 'other';

export const API_CALL_GROUPS: ApiCallGroup[] = [
  'live',
  'devices',
  'history',
  'ev-charger',
  'commands',
  'account',
  'other',
];

export const API_GROUP_LABELS: Record<ApiCallGroup, string> = {
  live: 'Live power / meter data',
  devices: 'Device discovery',
  history: 'History & energy flows',
  'ev-charger': 'EV charger detail',
  commands: 'Settings & commands',
  account: 'Account details',
  other: 'Other',
};

/** GivEnergy's published monthly allowance. */
export const DEFAULT_MONTHLY_BUDGET = 10_000;

/** Allowable budget range in the UI. */
export const MIN_MONTHLY_BUDGET = 500;
export const MAX_MONTHLY_BUDGET = 100_000;

/** Calls needed for one dashboard refresh (system data, meter totals, EV status). */
export const CALLS_PER_SNAPSHOT = 3;

const USAGE_STORAGE_KEY = 'helios-control-api-usage-v1';
const BUDGET_STORAGE_KEY = 'helios-control-api-budget-v1';

export interface ApiUsageSnapshot {
  /** YYYY-MM the tally belongs to. */
  month: string;
  /** Today, YYYY-MM-DD. */
  day: string;
  /** Calls made this month. */
  total: number;
  /** Calls made today. */
  today: number;
  /** Calls this month, broken down by kind. */
  groups: Record<ApiCallGroup, number>;
  /** Monthly allowance. */
  budget: number;
  /** Calls still available this month (never below 0). */
  remaining: number;
  /** 0-100, fraction of the allowance used. */
  percentUsed: number;
  /** True once the allowance is spent. */
  exhausted: boolean;
}

interface StoredUsage {
  month: string;
  day: string;
  total: number;
  today: number;
  groups: Partial<Record<ApiCallGroup, number>>;
}

function monthKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function dayKey(date = new Date()): string {
  return `${monthKey(date)}-${String(date.getDate()).padStart(2, '0')}`;
}

function emptyGroups(): Record<ApiCallGroup, number> {
  return API_CALL_GROUPS.reduce(
    (acc, group) => ({ ...acc, [group]: 0 }),
    {} as Record<ApiCallGroup, number>
  );
}

function blankUsage(): StoredUsage {
  return { month: monthKey(), day: dayKey(), total: 0, today: 0, groups: {} };
}

function storageAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
}

function loadStoredUsage(): StoredUsage {
  if (!storageAvailable()) return blankUsage();
  try {
    const raw = window.localStorage.getItem(USAGE_STORAGE_KEY);
    if (!raw) return blankUsage();
    const parsed = JSON.parse(raw) as Partial<StoredUsage>;
    const usage: StoredUsage = {
      month: typeof parsed.month === 'string' ? parsed.month : monthKey(),
      day: typeof parsed.day === 'string' ? parsed.day : dayKey(),
      total: typeof parsed.total === 'number' ? parsed.total : 0,
      today: typeof parsed.today === 'number' ? parsed.today : 0,
      groups: parsed.groups && typeof parsed.groups === 'object' ? parsed.groups : {},
    };
    // Roll over on a new month so last month's tally never blocks this one.
    if (usage.month !== monthKey()) {
      return blankUsage();
    }
    if (usage.day !== dayKey()) {
      usage.today = 0;
      usage.day = dayKey();
    }
    return usage;
  } catch {
    return blankUsage();
  }
}

function loadBudget(): number {
  if (!storageAvailable()) return DEFAULT_MONTHLY_BUDGET;
  try {
    const raw = window.localStorage.getItem(BUDGET_STORAGE_KEY);
    if (!raw) return DEFAULT_MONTHLY_BUDGET;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_MONTHLY_BUDGET;
    return Math.min(MAX_MONTHLY_BUDGET, Math.max(MIN_MONTHLY_BUDGET, Math.round(parsed)));
  } catch {
    return DEFAULT_MONTHLY_BUDGET;
  }
}

let usage: StoredUsage = blankUsage();
let budget = DEFAULT_MONTHLY_BUDGET;
let initialized = false;
let snapshot: ApiUsageSnapshot = buildSnapshot();
const listeners = new Set<() => void>();

function buildSnapshot(): ApiUsageSnapshot {
  const groups = emptyGroups();
  for (const group of API_CALL_GROUPS) {
    groups[group] = Number(usage.groups[group] ?? 0);
  }
  const remaining = Math.max(0, budget - usage.total);
  return {
    month: usage.month,
    day: usage.day,
    total: usage.total,
    today: usage.today,
    groups,
    budget,
    remaining,
    percentUsed: budget > 0 ? Math.min(100, (usage.total / budget) * 100) : 0,
    exhausted: usage.total >= budget,
  };
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  usage = loadStoredUsage();
  budget = loadBudget();
  snapshot = buildSnapshot();
}

function persist(): void {
  if (!storageAvailable()) return;
  try {
    window.localStorage.setItem(USAGE_STORAGE_KEY, JSON.stringify(usage));
  } catch {
    /* storage full or blocked - usage accounting is best effort */
  }
}

function notify(): void {
  snapshot = buildSnapshot();
  listeners.forEach((listener) => listener());
}

/** Record one API call. Called for every request the app makes. */
export function recordApiCall(group: ApiCallGroup = 'other'): void {
  ensureInitialized();
  // New month / new day may have started while the tab stayed open.
  if (usage.month !== monthKey()) {
    usage = blankUsage();
  } else if (usage.day !== dayKey()) {
    usage = { ...usage, day: dayKey(), today: 0 };
  }
  usage.total += 1;
  usage.today += 1;
  usage.groups[group] = Number(usage.groups[group] ?? 0) + 1;
  persist();
  notify();
}

/** Stable snapshot for useSyncExternalStore. */
export function getApiUsageSnapshot(): ApiUsageSnapshot {
  ensureInitialized();
  if (usage.month !== monthKey() || usage.day !== dayKey()) {
    usage = usage.month !== monthKey() ? blankUsage() : { ...usage, day: dayKey(), today: 0 };
    persist();
    snapshot = buildSnapshot();
  }
  return snapshot;
}

export function subscribeApiUsage(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMonthlyBudget(): number {
  ensureInitialized();
  return budget;
}

export function setMonthlyBudget(next: number): void {
  ensureInitialized();
  const clamped = Math.min(MAX_MONTHLY_BUDGET, Math.max(MIN_MONTHLY_BUDGET, Math.round(next)));
  budget = clamped;
  if (storageAvailable()) {
    try {
      window.localStorage.setItem(BUDGET_STORAGE_KEY, String(clamped));
    } catch {
      /* ignore */
    }
  }
  notify();
}

export function isBudgetExhausted(): boolean {
  const current = getApiUsageSnapshot();
  return current.exhausted;
}

export function getRemainingCalls(): number {
  return getApiUsageSnapshot().remaining;
}

/**
 * Reset this month's tally. Useful after raising the allowance or when the
 * user knows their portal figure differs from the local tally.
 */
export function resetApiUsage(): void {
  ensureInitialized();
  usage = blankUsage();
  persist();
  notify();
}

/**
 * The longest poll interval that still fits the remaining allowance for the
 * rest of the month, rounded up to a common choice.
 */
export function suggestedRefreshIntervalSec(snapshotCalls = CALLS_PER_SNAPSHOT): number {
  const current = getApiUsageSnapshot();
  const now = new Date();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeft = Math.max(1, daysInMonth - now.getDate() + 1);
  const callsPerDay = current.remaining / daysLeft;
  const cyclesPerDay = callsPerDay / Math.max(1, snapshotCalls);

  if (cyclesPerDay < 1) return Number.POSITIVE_INFINITY;
  const interval = 86_400 / cyclesPerDay;

  const options = [60, 120, 300, 600, 900, 1800, 3600];
  return options.find((option) => option >= interval) ?? 3600;
}

/** Projected calls per 30-day month for a given poll interval. */
export function estimateMonthlyCalls(intervalSec: number, snapshotCalls = CALLS_PER_SNAPSHOT): number {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) return 0;
  const cyclesPerDay = 86_400 / intervalSec;
  return Math.round(cyclesPerDay * snapshotCalls * 30);
}
