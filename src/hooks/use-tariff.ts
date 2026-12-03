"use client";

/**
 * The tariff the cost page uses, stored in this browser.
 *
 * Kept local rather than in Command Centre so rates can be edited while the
 * PC service is unreachable; the ledger only needs the rates at the moment a
 * reading is folded in.
 */

import { useCallback, useEffect, useState } from "react";
import { defaultTariff, validatePeriods, type TariffSettings } from "@/lib/tariff";

const TARIFF_STORAGE_KEY = "helios-control-tariff-v1";

function read(): TariffSettings {
  if (typeof window === "undefined") return defaultTariff();
  try {
    const raw = window.localStorage.getItem(TARIFF_STORAGE_KEY);
    if (!raw) return defaultTariff();
    const parsed = JSON.parse(raw) as Partial<TariffSettings>;
    if (!Array.isArray(parsed.periods) || parsed.periods.length === 0) return defaultTariff();
    return {
      periods: parsed.periods.map((period, index) => ({
        id: period.id || `period-${index + 1}`,
        label: period.label || `Period ${index + 1}`,
        start: period.start,
        end: period.end,
        ratePence: Number(period.ratePence) || 0,
      })),
      standingChargePence: Number(parsed.standingChargePence) || 0,
      exportRatePence: Number(parsed.exportRatePence) || 0,
    };
  } catch {
    return defaultTariff();
  }
}

export function useTariff() {
  const [tariff, setTariff] = useState<TariffSettings>(defaultTariff);
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    setTariff(read());
    setIsLoaded(true);
  }, []);

  const save = useCallback((next: TariffSettings) => {
    setTariff(next);
    try {
      window.localStorage.setItem(TARIFF_STORAGE_KEY, JSON.stringify(next));
    } catch (error) {
      console.error("Could not save the tariff in this browser:", error);
    }
  }, []);

  return { tariff, save, isLoaded, problems: validatePeriods(tariff.periods) };
}
