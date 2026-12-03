/**
 * Shared vocabulary and arithmetic for GivEnergy API usage accounting.
 *
 * No I/O here on purpose: the server-side tally (`api-usage-store.ts`) and the
 * browser's read-only mirror (`api-usage.ts`) both build their numbers with
 * these functions, so the two can never disagree about what "80% used" means.
 */

export type ApiCallGroup =
  | 'live'
  | 'devices'
  | 'history'
  | 'ev-charger'
  | 'commands'
  | 'account'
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

/** The raw counters the tally keeps. */
export interface UsageCounters {
  month: string;
  day: string;
  total: number;
  today: number;
  groups: Partial<Record<ApiCallGroup, number>>;
}

function emptyGroups(): Record<ApiCallGroup, number> {
  return API_CALL_GROUPS.reduce(
    (acc, group) => ({ ...acc, [group]: 0 }),
    {} as Record<ApiCallGroup, number>
  );
}

/** Derive the numbers the UI shows from raw counters and a budget. */
export function makeSnapshot(usage: UsageCounters, budget: number): ApiUsageSnapshot {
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

/** Clamp a user-supplied allowance to the supported range. */
export function clampBudget(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MONTHLY_BUDGET;
  return Math.min(MAX_MONTHLY_BUDGET, Math.max(MIN_MONTHLY_BUDGET, Math.round(value)));
}

/**
 * Which "area" a proxied endpoint belongs to. Used for the breakdown in
 * Settings, and derived from the path so the proxy route can count a call
 * without the browser having to tell it what kind it was.
 */
/** The proxy forwards the slug without its leading slash ("account"). */
function pathOf(endpoint: string): string {
  const raw = endpoint.split('?')[0];
  return raw.startsWith('/') ? raw : `/${raw}`;
}

/**
 * True for anything that only reads data: GETs, and the energy-flows POST,
 * which is a query despite its verb.
 *
 * This is what the allowance applies to. Commands are never blocked for want
 * of a call: being unable to stop a charge to save allowance is the wrong
 * trade.
 */
export function isReadOnlyCall(endpoint: string, method: string = 'GET'): boolean {
  const verb = method.toUpperCase();
  const path = pathOf(endpoint);
  return verb === 'GET' || verb === 'HEAD' || (verb === 'POST' && /\/energy-flows$/.test(path));
}

export function classifyEndpoint(endpoint: string, method: string = 'GET'): ApiCallGroup {
  const path = pathOf(endpoint);
  if (!isReadOnlyCall(endpoint, method)) return 'commands';
  if (/^\/communication-device(\/|$)/.test(path) || /^\/ev-charger$/.test(path)) return 'devices';
  if (/^\/account$/.test(path)) return 'account';
  if (/\/energy-flows$/.test(path) || /charging-sessions/.test(path)) return 'history';
  if (/\/system-data\/latest$/.test(path) || /meter-data/.test(path)) return 'live';
  if (/^\/ev-charger\/[^/]+\/status$/.test(path)) return 'live';
  if (/^\/ev-charger\/[^/]+$/.test(path)) return 'ev-charger';
  if (/\/settings\//.test(path) || /\/presets\//.test(path)) return 'commands';
  return 'other';
}

/**
 * The longest poll interval that still fits the remaining allowance for the
 * rest of the month, rounded up to a common choice.
 */
export function intervalForUsage(
  usage: ApiUsageSnapshot,
  snapshotCalls: number = CALLS_PER_SNAPSHOT
): number {
  const now = new Date();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeft = Math.max(1, daysInMonth - now.getDate() + 1);
  const callsPerDay = usage.remaining / daysLeft;
  const cyclesPerDay = callsPerDay / Math.max(1, snapshotCalls);

  if (cyclesPerDay < 1) return Number.POSITIVE_INFINITY;
  const interval = 86_400 / cyclesPerDay;

  const options = [60, 120, 300, 600, 900, 1800, 3600];
  return options.find((option) => option >= interval) ?? 3600;
}

/** Projected calls per 30-day month for a given poll interval. */
export function estimateMonthlyCalls(
  intervalSec: number,
  snapshotCalls: number = CALLS_PER_SNAPSHOT
): number {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) return 0;
  const cyclesPerDay = 86_400 / intervalSec;
  return Math.round(cyclesPerDay * snapshotCalls * 30);
}
