"use client"

import { useEffect, useSyncExternalStore } from "react";
import { getDeviceIDs } from "@/lib/givenergy";
import { clearApiCache } from "@/lib/api-cache";
import type { GivEnergyIDs } from "@/lib/types";
import { getCommandCentreHealth } from "@/lib/command-centre";
import { getDataSourceSnapshot } from "@/hooks/use-data-source";

const API_KEY_STORAGE_KEY = "helios-control-api-key";
const INVERTER_SERIAL_STORAGE_KEY = "helios-control-inverter-serial";
const EV_CHARGER_ID_STORAGE_KEY = "helios-control-ev-charger-id";
const IDENTIFIERS_STORAGE_KEY = "helios-control-identifiers-v1";

/**
 * Every component shares one store.
 *
 * `useApiKey()` is called from the header, dashboard, settings, history,
 * tariffs, EV charger and timed-charge pages. Each call used to read
 * localStorage itself and could trigger its own device-discovery request,
 * meaning a single page load could send the same `/communication-device` and
 * `/ev-charger` calls several times. Device identifiers are now resolved once
 * per browser (and persisted), so discovery happens at most once per key.
 */

export interface ApiKeyState {
  apiKey: string | null;
  inverterSerial: string | null;
  evChargerId: string | null;
  batteryNominalCapacityKWh: number | null;
  deviceIDs: GivEnergyIDs | null;
  isLoadingApiKey: boolean;
  isDeviceIDsLoading: boolean;
  deviceIDsError: string | null;
  isProcessingNewKey: boolean;
}

const SERVER_STATE: ApiKeyState = {
  apiKey: null,
  inverterSerial: null,
  evChargerId: null,
  batteryNominalCapacityKWh: null,
  deviceIDs: null,
  isLoadingApiKey: true,
  isDeviceIDsLoading: false,
  deviceIDsError: null,
  isProcessingNewKey: false,
};

let state: ApiKeyState = SERVER_STATE;
let initialized = false;
let discoveryInFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function getSnapshot(): ApiKeyState {
  return state;
}

function getServerSnapshot(): ApiKeyState {
  return SERVER_STATE;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setState(partial: Partial<ApiKeyState>): void {
  state = { ...state, ...partial };
  listeners.forEach((listener) => listener());
}

function hasStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

function readStoredIdentifiers(): Partial<ApiKeyState> {
  if (!hasStorage()) return {};
  try {
    const blob = window.localStorage.getItem(IDENTIFIERS_STORAGE_KEY);
    if (blob) {
      const parsed = JSON.parse(blob) as GivEnergyIDs;
      if (parsed?.inverterSerial) {
        return {
          inverterSerial: parsed.inverterSerial,
          evChargerId: parsed.evChargerId ?? null,
          batteryNominalCapacityKWh: parsed.batteryNominalCapacityKWh ?? null,
        };
      }
    }
  } catch {
    // fall through to the legacy keys
  }

  // Older versions stored the two identifiers separately.
  try {
    const serial = window.localStorage.getItem(INVERTER_SERIAL_STORAGE_KEY);
    const charger = window.localStorage.getItem(EV_CHARGER_ID_STORAGE_KEY);
    if (serial || charger) {
      return { inverterSerial: serial, evChargerId: charger };
    }
  } catch {
    /* ignore */
  }
  return {};
}

function persistIdentifiers(ids: GivEnergyIDs): void {
  if (!hasStorage()) return;
  try {
    window.localStorage.setItem(IDENTIFIERS_STORAGE_KEY, JSON.stringify(ids));
    if (ids.inverterSerial) window.localStorage.setItem(INVERTER_SERIAL_STORAGE_KEY, ids.inverterSerial);
    else window.localStorage.removeItem(INVERTER_SERIAL_STORAGE_KEY);
    if (ids.evChargerId) window.localStorage.setItem(EV_CHARGER_ID_STORAGE_KEY, ids.evChargerId);
    else window.localStorage.removeItem(EV_CHARGER_ID_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function forgetIdentifiers(): void {
  if (!hasStorage()) return;
  try {
    window.localStorage.removeItem(IDENTIFIERS_STORAGE_KEY);
    window.localStorage.removeItem(INVERTER_SERIAL_STORAGE_KEY);
    window.localStorage.removeItem(EV_CHARGER_ID_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function syncDeviceIDsFromState(): void {
  if (state.inverterSerial) {
    setState({
      deviceIDs: {
        inverterSerial: state.inverterSerial,
        evChargerId: state.evChargerId,
        batteryNominalCapacityKWh: state.batteryNominalCapacityKWh,
      },
    });
  }
}

/**
 * The inverter serial when GivEnergy cannot tell us.
 *
 * Command Centre on the home PC reads the inverter directly, so it knows the
 * serial even while the cloud API is rate-limiting the key. Filling it in here
 * is what keeps the app usable through a throttle.
 */
async function adoptSerialFromCommandCentre(): Promise<boolean> {
  if (state.inverterSerial) return true;

  const source = getDataSourceSnapshot();
  if (!source.baseUrl.trim()) return false;

  try {
    const health = await getCommandCentreHealth({ baseUrl: source.baseUrl, token: source.token });
    const serial = health.inverter?.serial?.trim();
    if (!serial) return false;

    const ids = {
      inverterSerial: serial,
      evChargerId: state.evChargerId,
      batteryNominalCapacityKWh: state.batteryNominalCapacityKWh,
    } as GivEnergyIDs;
    persistIdentifiers(ids);
    setState({ inverterSerial: serial, deviceIDs: ids, deviceIDsError: null });
    return true;
  } catch {
    // No local service, or no serial in its answer: leave it blank and quiet.
    return false;
  }
}

/**
 * Resolve the inverter serial / EV charger UUID for a key.
 *
 * This is the only place that spends calls on discovery, and callers share a
 * single in-flight request.
 */
export function refreshDeviceIDs(apiKey: string): Promise<void> {
  if (!apiKey) {
    setState({ deviceIDs: null, inverterSerial: null, evChargerId: null, batteryNominalCapacityKWh: null, deviceIDsError: null });
    return Promise.resolve();
  }

  if (discoveryInFlight) return discoveryInFlight;

  setState({ isDeviceIDsLoading: true, deviceIDsError: null });

  discoveryInFlight = (async () => {
    try {
      const ids = await getDeviceIDs(apiKey);
      persistIdentifiers(ids);
      setState({
        inverterSerial: ids.inverterSerial ?? null,
        evChargerId: ids.evChargerId ?? null,
        batteryNominalCapacityKWh: ids.batteryNominalCapacityKWh ?? null,
        deviceIDs: ids,
        deviceIDsError: null,
      });
    } catch (error: any) {
      console.error("Failed to fetch device IDs:", error);
      // Keep whatever serial we already had: a rate-limited lookup says
      // nothing about it, and wiping it left the dashboard with no device at all.
      setState({
        deviceIDsError: error?.message || "Failed to retrieve device identifiers.",
      });
      throw error;
    } finally {
      setState({ isDeviceIDsLoading: false });
      discoveryInFlight = null;
    }
  })();

  return discoveryInFlight;
}

/** Backwards-compatible alias used by the settings UI. */
export const fetchAndSetDeviceIDs = refreshDeviceIDs;

function initialize(): void {
  if (initialized) return;
  initialized = true;

  if (!hasStorage()) {
    setState({ isLoadingApiKey: false });
    return;
  }

  let storedKey: string | null = null;
  try {
    storedKey = window.localStorage.getItem(API_KEY_STORAGE_KEY);
  } catch (error) {
    console.error("Failed to load API key from localStorage:", error);
  }

  const identifiers = readStoredIdentifiers();

  setState({
    apiKey: storedKey,
    ...identifiers,
    isLoadingApiKey: false,
  });
  syncDeviceIDsFromState();

  // Only discover when this key has never been resolved on this browser.
  if (storedKey && !identifiers.inverterSerial) {
    refreshDeviceIDs(storedKey)
      .catch(() => {
        /* surfaced through deviceIDsError */
      })
      .finally(() => {
        void adoptSerialFromCommandCentre();
      });
  } else {
    void adoptSerialFromCommandCentre();
  }
}

export async function saveApiKey(key: string): Promise<void> {
  setState({ isProcessingNewKey: true, deviceIDsError: null });
  try {
    if (hasStorage()) window.localStorage.setItem(API_KEY_STORAGE_KEY, key);
    // Identifiers and cached responses belong to the previous key.
    clearApiCache();
    forgetIdentifiers();
    setState({
      apiKey: key,
      inverterSerial: null,
      evChargerId: null,
      batteryNominalCapacityKWh: null,
      deviceIDs: null,
    });
    // Saving the key is a local action. A throttled or offline lookup must not
    // report the save as failed, and must not throw the key away.
    await refreshDeviceIDs(key).catch(() => {
      /* surfaced through deviceIDsError */
    });
    await adoptSerialFromCommandCentre();
  } finally {
    setState({ isProcessingNewKey: false });
  }
}

export function clearApiKey(): void {
  try {
    if (hasStorage()) window.localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch (error) {
    console.error("Failed to remove API key from localStorage:", error);
  }
  clearApiCache();
  forgetIdentifiers();
  setState({
    apiKey: null,
    inverterSerial: null,
    evChargerId: null,
    batteryNominalCapacityKWh: null,
    deviceIDs: null,
    deviceIDsError: null,
  });
}

export function exportApiKey(): void {
  if (!state.apiKey) return;
  const blob = new Blob([JSON.stringify({ apiKey: state.apiKey })], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "helios-control-api-key.json";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export async function importApiKey(file: File): Promise<void> {
  setState({ isProcessingNewKey: true, deviceIDsError: null });
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed?.apiKey || typeof parsed.apiKey !== "string") {
      throw new Error("Invalid API key file format.");
    }
    await saveApiKey(parsed.apiKey);
  } finally {
    setState({ isProcessingNewKey: false });
  }
}

export function useApiKey() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    initialize();
  }, []);

  return {
    ...snapshot,
    /** Kept for callers that used the older name. */
    isLoading: snapshot.isLoadingApiKey,
    saveApiKey,
    clearApiKey,
    exportApiKey,
    importApiKey,
    fetchAndSetDeviceIDs: refreshDeviceIDs,
  };
}
