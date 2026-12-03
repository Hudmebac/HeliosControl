"use client"

import { useState, useEffect, useCallback } from "react";

const REFRESH_INTERVAL_STORAGE_KEY = "helios-control-refresh-interval";

/**
 * Default is five minutes.
 *
 * GivEnergy's cloud allowance is around 10,000 calls a month. A 60-second
 * dashboard poll at three calls per refresh is roughly 130,000 calls a month,
 * so the old default could exhaust an account in days.
 */
export const DEFAULT_REFRESH_INTERVAL = 300; // seconds
export const MIN_REFRESH_INTERVAL = 60; // seconds
export const REFRESH_INTERVAL_OPTIONS = [60, 120, 300, 600, 900, 1800];

function coerceInterval(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_REFRESH_INTERVAL;
  if (REFRESH_INTERVAL_OPTIONS.includes(value)) return value;
  // Snap older stored values (5s, 10s, 15s, 30s, 90s, ...) to something sustainable.
  if (value < MIN_REFRESH_INTERVAL) return MIN_REFRESH_INTERVAL;
  return REFRESH_INTERVAL_OPTIONS.find((option) => option >= value) ?? DEFAULT_REFRESH_INTERVAL;
}

export function useAppSettings() {
  const [refreshInterval, setRefreshIntervalState] = useState<number>(DEFAULT_REFRESH_INTERVAL);
  const [isMounted, setIsMounted] = useState(false);

  useEffect(() => {
    setIsMounted(true);
    try {
      const storedInterval = localStorage.getItem(REFRESH_INTERVAL_STORAGE_KEY);
      if (storedInterval) {
        const parsed = parseInt(storedInterval, 10);
        const coerced = coerceInterval(parsed);
        setRefreshIntervalState(coerced);
        if (coerced !== parsed) {
          localStorage.setItem(REFRESH_INTERVAL_STORAGE_KEY, String(coerced));
        }
      } else {
        localStorage.setItem(REFRESH_INTERVAL_STORAGE_KEY, String(DEFAULT_REFRESH_INTERVAL));
      }
    } catch (error) {
      console.error("Failed to load refresh interval from localStorage:", error);
      setRefreshIntervalState(DEFAULT_REFRESH_INTERVAL);
    }
  }, []);

  const setRefreshInterval = useCallback((newInterval: number) => {
    const coerced = coerceInterval(newInterval);
    try {
      localStorage.setItem(REFRESH_INTERVAL_STORAGE_KEY, String(coerced));
      setRefreshIntervalState(coerced);
    } catch (error) {
      console.error("Failed to save refresh interval to localStorage:", error);
    }
  }, []);

  return {
    // Return the default until mounted to avoid hydration mismatch.
    refreshInterval: isMounted ? refreshInterval : DEFAULT_REFRESH_INTERVAL,
    setRefreshInterval,
    refreshIntervalOptions: REFRESH_INTERVAL_OPTIONS,
    isSettingsLoaded: isMounted,
  };
}
