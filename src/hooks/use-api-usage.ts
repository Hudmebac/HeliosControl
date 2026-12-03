"use client"

import { useSyncExternalStore } from "react";
import {
  getApiUsageSnapshot,
  subscribeApiUsage,
  resetApiUsage,
  setMonthlyBudget,
  type ApiUsageSnapshot,
} from "@/lib/api-usage";

/** Stable server snapshot so hydration does not loop. */
const SERVER_SNAPSHOT: ApiUsageSnapshot = {
  month: "",
  day: "",
  total: 0,
  today: 0,
  groups: {
    live: 0,
    devices: 0,
    history: 0,
    'ev-charger': 0,
    commands: 0,
    account: 0,
    other: 0,
  },
  budget: 0,
  remaining: 0,
  percentUsed: 0,
  exhausted: false,
};

function getServerSnapshot(): ApiUsageSnapshot {
  return SERVER_SNAPSHOT;
}

export function useApiUsage() {
  const usage = useSyncExternalStore(subscribeApiUsage, getApiUsageSnapshot, getServerSnapshot);
  return {
    usage,
    setBudget: setMonthlyBudget,
    resetUsage: resetApiUsage,
  };
}
