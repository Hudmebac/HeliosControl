/**
 * The one GivEnergy API usage tally, owned by the app server.
 *
 * Every cloud call already goes through `/api/proxy-givenergy`, so counting
 * there means the allowance is shared by every browser that uses this
 * deployment - unlike the old localStorage counter, which each device kept to
 * itself (and which any private window reset to zero).
 *
 * The tally is persisted to a small JSON file so a restart does not forget the
 * month. That needs a writable filesystem: fine for `next start` on a home
 * server, VPS or container with a volume, but NOT for a serverless host, where
 * it would silently fall back to per-instance memory. Point `HELIOS_USAGE_FILE`
 * at a mounted path if the app directory is read-only.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MONTHLY_BUDGET,
  clampBudget,
  makeSnapshot,
  type ApiCallGroup,
  type ApiUsageSnapshot,
  type UsageCounters,
} from "./api-usage-core";

interface StoredFile {
  usage?: UsageCounters;
  budget?: number;
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function dayKey(date: Date): string {
  return `${monthKey(date)}-${String(date.getDate()).padStart(2, "0")}`;
}

function blank(date: Date): UsageCounters {
  return { month: monthKey(date), day: dayKey(date), total: 0, today: 0, groups: {} };
}

/** Roll the month/day counters over when the clock has moved past them. */
function roll(usage: UsageCounters, date: Date): UsageCounters {
  if (usage.month !== monthKey(date)) return blank(date);
  if (usage.day !== dayKey(date)) return { ...usage, day: dayKey(date), today: 0 };
  return usage;
}

export interface UsageStoreOptions {
  /** Where the tally is kept. Defaults to $HELIOS_USAGE_FILE or `.data/api-usage.json`. */
  file?: string;
  /** Injectable clock, so tests can cross a month boundary. */
  now?: () => Date;
}

export function createUsageStore(options: UsageStoreOptions = {}) {
  const file =
    options.file ??
    process.env.HELIOS_USAGE_FILE ??
    path.join(process.cwd(), ".data", "api-usage.json");
  const now = options.now ?? (() => new Date());

  let usage = blank(now());
  let budget = DEFAULT_MONTHLY_BUDGET;
  let loaded: Promise<void> | null = null;
  let writing: Promise<void> = Promise.resolve();
  let warned = false;

  const warnOnce = (what: string, error: unknown) => {
    if (warned) return;
    warned = true;
    console.warn(`[api-usage] ${what} (${file}):`, error instanceof Error ? error.message : error);
  };

  async function read(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8")) as StoredFile;
      const stored = parsed.usage;
      if (!stored || typeof stored.total !== "number") return;
      usage = {
        month: typeof stored.month === "string" ? stored.month : monthKey(now()),
        day: typeof stored.day === "string" ? stored.day : dayKey(now()),
        total: stored.total,
        today: typeof stored.today === "number" ? stored.today : 0,
        groups: stored.groups && typeof stored.groups === "object" ? stored.groups : {},
      };
      budget = clampBudget(
        typeof parsed.budget === "number" ? parsed.budget : DEFAULT_MONTHLY_BUDGET
      );
    } catch (error: any) {
      // First run, or an unreadable file: start from zero rather than failing.
      if (error?.code !== "ENOENT") warnOnce("Could not read the usage tally", error);
    }
  }

  function load(): Promise<void> {
    if (!loaded) loaded = read();
    return loaded;
  }

  /**
   * Queue a write so concurrent requests cannot interleave. Failure (a
   * read-only filesystem) is reported once and otherwise ignored: losing the
   * tally is bad, breaking the dashboard over it is worse.
   */
  function persist(): Promise<void> {
    const payload = JSON.stringify({ usage, budget });
    writing = writing
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const temp = `${file}.tmp`;
        await fs.writeFile(temp, payload, "utf8");
        await fs.rename(temp, file);
      })
      .catch((error: unknown) => warnOnce("Could not save the usage tally", error));
    return writing;
  }

  return {
    /** Count one call that actually reached GivEnergy. */
    async record(group: ApiCallGroup): Promise<void> {
      await load();
      usage = roll(usage, now());
      usage.total += 1;
      usage.today += 1;
      usage.groups[group] = Number(usage.groups[group] ?? 0) + 1;
      await persist();
    },

    async snapshot(): Promise<ApiUsageSnapshot> {
      await load();
      usage = roll(usage, now());
      return makeSnapshot(usage, budget);
    },

    async setBudget(next: number): Promise<ApiUsageSnapshot> {
      await load();
      budget = clampBudget(next);
      await persist();
      return makeSnapshot(usage, budget);
    },

    async reset(): Promise<ApiUsageSnapshot> {
      await load();
      usage = blank(now());
      await persist();
      return makeSnapshot(usage, budget);
    },
  };
}

export type UsageStore = ReturnType<typeof createUsageStore>;

/** The process-wide tally that every browser shares. */
export const usageStore = createUsageStore();
