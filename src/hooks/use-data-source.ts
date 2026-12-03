"use client"

import { useSyncExternalStore } from "react";

/**
 * Where Helios Control gets its live data from.
 *
 * - "cloud"            GivEnergy's API (counts against the monthly allowance)
 * - "command-centre"   the local service on the home PC (no cloud calls)
 *
 * Shared store so the settings panel and the dashboard stay in step without a
 * reload.
 */

export type DataSourceKind = "cloud" | "command-centre";

export interface DataSourceSettings {
  kind: DataSourceKind;
  baseUrl: string;
  token: string;
}

const STORAGE_KEY = "helios-control-data-source-v1";

const DEFAULT_SETTINGS: DataSourceSettings = {
  kind: "cloud",
  baseUrl: "",
  token: "",
};

const SERVER_SNAPSHOT: DataSourceSettings = DEFAULT_SETTINGS;

let settings: DataSourceSettings = DEFAULT_SETTINGS;
let initialized = false;
let snapshot: DataSourceSettings = DEFAULT_SETTINGS;
const listeners = new Set<() => void>();

function hasStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

function load(): DataSourceSettings {
  if (!hasStorage()) return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<DataSourceSettings>;
    return {
      kind: parsed.kind === "command-centre" ? "command-centre" : "cloud",
      baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : "",
      token: typeof parsed.token === "string" ? parsed.token : "",
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  settings = load();
  snapshot = settings;
}

function notify(): void {
  snapshot = settings;
  listeners.forEach((listener) => listener());
}

export function getDataSourceSnapshot(): DataSourceSettings {
  ensureInitialized();
  return snapshot;
}

function getServerSnapshot(): DataSourceSettings {
  return SERVER_SNAPSHOT;
}

export function subscribeDataSource(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setDataSource(partial: Partial<DataSourceSettings>): void {
  ensureInitialized();
  settings = { ...settings, ...partial };
  if (hasStorage()) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      /* ignore */
    }
  }
  notify();
}

/** True when Command Centre is selected and has an address to call. */
export function isUsingCommandCentre(current: DataSourceSettings): boolean {
  return current.kind === "command-centre" && current.baseUrl.trim().length > 0;
}

/** True when there is a local service to fall back to. */
export function hasCommandCentreAddress(current: DataSourceSettings): boolean {
  return current.baseUrl.trim().length > 0;
}

/**
 * Where a read should actually come from.
 *
 * Command Centre on the home PC reads the inverter locally, so it costs nothing
 * against the monthly cloud allowance. Once that allowance is spent the app is
 * forced onto it whenever an address is configured, even when the cloud API is
 * the selected source: a dashboard of live numbers beats an error, and the
 * banner says where the numbers came from.
 */
export function resolveReadSource(
  current: DataSourceSettings,
  options: {
    budgetExhausted?: boolean;
    rateLimited?: boolean;
    hasApiKey?: boolean;
  } = {}
): { kind: DataSourceKind; forcedLocal: boolean; reason: "allowance" | "rate-limited" | null } {
  if (isUsingCommandCentre(current)) {
    return { kind: "command-centre", forcedLocal: false, reason: null };
  }
  if (options.hasApiKey === false && hasCommandCentreAddress(current)) {
    // Nothing to spend and a local service to ask: go straight to the inverter.
    return { kind: "command-centre", forcedLocal: false, reason: null };
  }
  if (options.budgetExhausted && hasCommandCentreAddress(current)) {
    return { kind: "command-centre", forcedLocal: true, reason: "allowance" };
  }
  if (options.rateLimited && hasCommandCentreAddress(current)) {
    // GivEnergy throttled this key: stop asking, read the inverter locally.
    return { kind: "command-centre", forcedLocal: true, reason: "rate-limited" };
  }
  return { kind: "cloud", forcedLocal: false, reason: null };
}

export function useDataSource() {
  const current = useSyncExternalStore(subscribeDataSource, getDataSourceSnapshot, getServerSnapshot);
  return {
    dataSource: current,
    setDataSource,
    isCommandCentre: isUsingCommandCentre(current),
  };
}
