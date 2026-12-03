/**
 * Request cache, in-flight coalescing and budget enforcement for GivEnergy
 * cloud API traffic.
 *
 * Every call the app makes goes through `cachedFetch`. It provides three
 * things that the old code lacked:
 *
 *  1. Per-endpoint freshness windows, so data that cannot change quickly
 *     (device topology, account details) is fetched once rather than on every
 *     poll.
 *  2. In-flight coalescing, so several components asking for the same thing at
 *     the same moment share one request. Previously each `useApiKey()` caller
 *     ran its own device discovery.
 *  3. A hard monthly budget guard on automatic reads. Commands still go
 *     through, because blocking a user's attempt to start a charge to save a
 *     call would be the wrong trade. The tally it reads is kept by the app
 *     server (`api-usage-store.ts`), so it is shared by every device.
 */

import { isBudgetExhausted, startApiUsagePolling } from './api-usage';

/** Why the cloud refused a read: the allowance is gone, or GivEnergy is throttling. */
// `unavailable` covers every other cloud failure: a bad key, a 404, the network.
export type CloudRefusalReason = 'allowance' | 'rate-limited' | 'unavailable';

export class ApiBudgetExceededError extends Error {
  readonly reason: CloudRefusalReason;

  constructor(reason: CloudRefusalReason = 'allowance', retryAfterSeconds?: number) {
    super(
      reason === 'allowance'
        ? 'Monthly GivEnergy API allowance used up. Automatic refreshing is paused — raise the allowance in Settings or reset the counter once GivEnergy\'s quota renews.'
        : `GivEnergy is rate-limiting this API key (HTTP 429). Cloud reads are paused for about ${
            retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds : 60
          }s; readings that Command Centre can serve keep working.`
    );
    this.name = 'ApiBudgetExceededError';
    this.reason = reason;
  }
}

export interface CachePolicy {
  /** How long a stored response may be reused. */
  ttlMs: number;
  /** Whether the response can be stored at all. */
  cacheable: boolean;
  /** False for anything that changes server state. */
  readOnly: boolean;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const DEFAULT_READ_POLICY: CachePolicy = {
  ttlMs: 30 * SECOND,
  cacheable: true,
  readOnly: true,
};

/** Endpoint shape -> freshness window and usage category. */
const POLICIES: Array<{ match: RegExp; policy: CachePolicy }> = [
  // Device topology is effectively static between hardware changes.
  { match: /^\/communication-device(\/|$)/, policy: { ttlMs: 7 * DAY, cacheable: true, readOnly: true } },
  { match: /^\/ev-charger$/, policy: { ttlMs: 7 * DAY, cacheable: true, readOnly: true } },
  { match: /^\/account$/, policy: { ttlMs: DAY, cacheable: true, readOnly: true } },

  // Live readings - short windows, long enough for components to share a fetch.
  { match: /^\/inverter\/[^/]+\/system-data\/latest$/, policy: { ttlMs: 12 * SECOND, cacheable: true, readOnly: true } },
  { match: /^\/inverter\/[^/]+\/meter-data\/latest$/, policy: { ttlMs: 45 * SECOND, cacheable: true, readOnly: true } },
  { match: /^\/ev-charger\/[^/]+\/status$/, policy: { ttlMs: 20 * SECOND, cacheable: true, readOnly: true } },
  { match: /^\/ev-charger\/[^/]+\/meter-data/, policy: { ttlMs: 60 * SECOND, cacheable: true, readOnly: true } },

  // EV charger detail and history.
  { match: /^\/ev-charger\/[^/]+$/, policy: { ttlMs: 5 * MINUTE, cacheable: true, readOnly: true } },
  { match: /^\/ev-charger\/[^/]+\/charging-sessions/, policy: { ttlMs: 5 * MINUTE, cacheable: true, readOnly: true } },

  // Settings reads and command state.
  { match: /^\/inverter\/[^/]+\/settings\/\d+\/read$/, policy: { ttlMs: 5 * MINUTE, cacheable: true, readOnly: true } },
  { match: /^\/inverter\/[^/]+\/presets\//, policy: { ttlMs: 60 * SECOND, cacheable: true, readOnly: true } },
  { match: /^\/ev-charger\/[^/]+\/commands\//, policy: { ttlMs: 60 * SECOND, cacheable: true, readOnly: true } },
  { match: /^\/ev-charger\/[^/]+\/settings\//, policy: { ttlMs: 5 * MINUTE, cacheable: true, readOnly: true } },

  // Energy flows are a POST query, not a mutation.
  { match: /\/energy-flows$/, policy: { ttlMs: 15 * MINUTE, cacheable: true, readOnly: true } },
];

function pathOf(endpoint: string): string {
  const withoutQuery = endpoint.split('?')[0];
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
}

function isEnergyFlowQuery(method: string, path: string): boolean {
  return method === 'POST' && /\/energy-flows$/.test(path);
}

export function getCachePolicy(endpoint: string, method: string): CachePolicy {
  const verb = method.toUpperCase();
  const path = pathOf(endpoint);

  if (verb !== 'GET' && verb !== 'HEAD' && !isEnergyFlowQuery(verb, path)) {
    // Mutations are never cached and never blocked by the budget.
    return { ttlMs: 0, cacheable: false, readOnly: false };
  }

  for (const { match, policy } of POLICIES) {
    if (match.test(path)) return policy;
  }
  return DEFAULT_READ_POLICY;
}

function cacheKey(method: string, endpoint: string, body: string | null | undefined, namespace: string): string {
  return `${namespace}|${method.toUpperCase()}|${endpoint}|${body ?? ''}`;
}

interface CacheEntry {
  value: unknown;
  storedAt: number;
  ttlMs: number;
}

const memoryCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();

/** Drop everything, e.g. when the API key changes. */
export function clearApiCache(): void {
  memoryCache.clear();
  inFlight.clear();
}

/** Drop entries whose key matches a predicate. */
function dropWhere(predicate: (key: string) => boolean): void {
  for (const key of Array.from(memoryCache.keys())) {
    if (predicate(key)) memoryCache.delete(key);
  }
}

/**
 * After a write, drop anything that write may have invalidated so the UI does
 * not show a stale schedule, limit or status.
 */
function invalidateAfterWrite(namespace: string | null, endpoint: string): void {
  const path = pathOf(endpoint);
  const prefix = namespace ? `${namespace}|` : '';

  const charger = /^\/ev-charger\/([^/]+)/.exec(path);
  if (charger) {
    const uuid = charger[1];
    dropWhere(
      (key) =>
        key.startsWith(prefix) &&
        (key.includes(`/ev-charger/${uuid}`) || key.includes('|GET|/ev-charger|'))
    );
  }

  if (/\/presets\//.test(path)) {
    dropWhere((key) => key.startsWith(prefix) && key.includes('/presets/'));
  }

  if (/\/inverter\/[^/]+\/settings\//.test(path)) {
    dropWhere((key) => key.startsWith(prefix) && key.includes('/settings/'));
  }

  if (/\/ev-charger$/.test(path)) {
    dropWhere((key) => key.startsWith(prefix) && key.includes('/ev-charger'));
  }
}

/**
 * Drop anything a command may have invalidated, for a request made outside
 * `cachedFetch` (the EV charger page calls the proxy directly so it can inspect
 * status codes). Counting is the proxy route's job now.
 */
export function trackProxyRequest(endpoint: string, method: string = 'GET'): CachePolicy {
  const policy = getCachePolicy(endpoint, method);
  if (!policy.readOnly) {
    invalidateAfterWrite(null, endpoint);
  }
  return policy;
}

export interface CachedRequestOptions<T> {
  endpoint: string;
  method?: string;
  body?: string | null;
  /** Namespace so different API keys never share entries. */
  namespace?: string;
  /** Read through the cache even if a fresh entry exists. */
  force?: boolean;
  /** Bypass the cache entirely (used when errors are intentionally swallowed). */
  skipCache?: boolean;
  /** Set false to allow a read even when the allowance is spent. */
  enforceBudget?: boolean;
  request: () => Promise<T>;
}

/**
 * Perform an API request through the cache and budget guard.
 */
export async function cachedFetch<T>(options: CachedRequestOptions<T>): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const namespace = options.namespace ?? 'default';
  const policy = getCachePolicy(options.endpoint, method);

  const readOnly = policy.readOnly;
  const enforceBudget = options.enforceBudget !== false && readOnly;
  const useCache = !options.skipCache && policy.cacheable;
  const key = cacheKey(method, options.endpoint, options.body, namespace);

  const run = async (): Promise<T> => {
    // The tally is kept by the app server; make sure this page has a recent
    // copy of it before deciding whether a read is affordable.
    if (enforceBudget) startApiUsagePolling();
    if (enforceBudget && isBudgetExhausted()) {
      // Prefer a stale answer over breaking the dashboard.
      const stale = memoryCache.get(key);
      if (stale) return stale.value as T;
      throw new ApiBudgetExceededError();
    }

    const value = await options.request();

    if (!readOnly) {
      invalidateAfterWrite(namespace, options.endpoint);
    } else if (useCache) {
      memoryCache.set(key, { value, storedAt: Date.now(), ttlMs: policy.ttlMs });
    }
    return value;
  };

  if (!useCache) return run();

  if (!options.force) {
    const entry = memoryCache.get(key);
    if (entry && Date.now() - entry.storedAt < entry.ttlMs) {
      return entry.value as T;
    }
  }

  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;

  const promise = run().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}
