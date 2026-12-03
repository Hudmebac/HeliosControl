"use client";

/**
 * Accumulates kWh per tariff period from live readings.
 *
 * Reads from Command Centre when it is configured (that is the source that
 * keeps working when the API is down) and from the cloud otherwise. Each
 * reading is folded into a ledger kept in this browser, so cost survives a
 * reload even though the inverter only reports running totals.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useApiKey } from "@/hooks/use-api-key";
import { hasCommandCentreAddress, useDataSource } from "@/hooks/use-data-source";
import { getLiveSnapshot } from "@/lib/givenergy";
import { getCommandCentreSnapshot, CommandCentreError } from "@/lib/command-centre";
import { applyReading, emptyLedger, localDateKey, type CostLedger } from "@/lib/cost-ledger";
import type { TariffSettings } from "@/lib/tariff";

const LEDGER_STORAGE_KEY = "helios-control-cost-ledger-v1";
const POLL_MS = 60_000;

export type CostSource = "command-centre" | "cloud";

function readLedger(): CostLedger | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(LEDGER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CostLedger;
    if (!parsed?.date || typeof parsed.importKwhByPeriod !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function useCostLedger(tariff: TariffSettings) {
  const { dataSource } = useDataSource();
  const { apiKey, inverterSerial, evChargerId, batteryNominalCapacityKWh } = useApiKey();
  const [ledger, setLedger] = useState<CostLedger>(() => emptyLedger(localDateKey(new Date())));
  const [source, setSource] = useState<CostSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  // Keep the latest tariff available to the poller without re-creating it.
  const tariffRef = useRef(tariff);
  tariffRef.current = tariff;

  useEffect(() => {
    const stored = readLedger();
    if (stored) setLedger(stored);
  }, []);

  const poll = useCallback(async () => {
    const local = hasCommandCentreAddress(dataSource)
      ? { baseUrl: dataSource.baseUrl, token: dataSource.token }
      : null;

    let sample: { at: number; gridImportKwh?: number; gridExportKwh?: number } | null = null;
    let usedSource: CostSource = "cloud";

    if (local) {
      try {
        const snapshot = await getCommandCentreSnapshot(local);
        sample = {
          at: snapshot.timestamp || Date.now(),
          gridImportKwh: snapshot.today?.gridImport,
          gridExportKwh: snapshot.today?.gridExport,
        };
        usedSource = "command-centre";
      } catch (localError) {
        // A local service that cannot answer is worth naming, but the cloud
        // may still fill the gap below.
        setError(localError instanceof CommandCentreError ? localError.message : null);
      }
    }

    if (!sample && apiKey && inverterSerial) {
      try {
        const snapshot = await getLiveSnapshot(apiKey, {
          inverterSerial,
          evChargerId,
          batteryNominalCapacityKWh,
        });
        sample = {
          at: snapshot.timestamp || Date.now(),
          gridImportKwh: snapshot.today?.gridImport,
          gridExportKwh: snapshot.today?.gridExport,
        };
        usedSource = "cloud";
      } catch (cloudError) {
        setError(cloudError instanceof Error ? cloudError.message : String(cloudError));
      }
    }

    if (!sample) {
      setIsLoading(false);
      return;
    }

    setError(null);
    setSource(usedSource);
    setLastUpdated(sample.at);
    setLedger((current) => {
      const next = applyReading(current, sample!, tariffRef.current);
      try {
        window.localStorage.setItem(LEDGER_STORAGE_KEY, JSON.stringify(next));
      } catch (storageError) {
        console.error("Could not save the cost ledger:", storageError);
      }
      return next;
    });
    setIsLoading(false);
  }, [apiKey, batteryNominalCapacityKWh, dataSource, evChargerId, inverterSerial]);

  useEffect(() => {
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => clearInterval(timer);
  }, [poll]);

  return { ledger, source, error, isLoading, lastUpdated, refresh: poll };
}
