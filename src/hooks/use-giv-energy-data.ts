"use client"

import { useState, useEffect, useCallback, useRef } from "react";
import type { RealTimeData } from "@/lib/types";
import { getLiveSnapshot } from "@/lib/givenergy";
import { useToast } from "@/hooks/use-toast";
import { useAppSettings } from "@/hooks/use-app-settings";
import { useApiKey } from "@/hooks/use-api-key";
import { appEventBus, REFRESH_DASHBOARD_EVENT, DATA_FETCH_COMPLETED_EVENT } from "@/lib/event-bus";
import { ApiBudgetExceededError, type CloudRefusalReason } from "@/lib/api-cache";
import { isBudgetExhausted, suggestedRefreshIntervalSec } from "@/lib/api-usage";
import { isCloudRateLimited } from "@/lib/cloud-cooldown";
import { useApiUsage } from "@/hooks/use-api-usage";
import {
  getCommandCentreSnapshot,
  CommandCentreError,
  type CommandCentreSnapshot,
  type StaleReading,
} from "@/lib/command-centre";
import {
  useDataSource,
  resolveReadSource,
  hasCommandCentreAddress,
} from "@/hooks/use-data-source";

const HIGH_CONSUMPTION_THRESHOLD = 2.5; // kW from grid
const HIGH_CONSUMPTION_ALERT_COOLDOWN_MS = 30 * 60 * 1000;
const FALLBACK_NOTICE_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Dashboard data.
 *
 * One refresh is three calls: system data, meter totals and EV charger
 * status. Device identifiers come from the shared store, so the dashboard no
 * longer re-discovers the inverter and EV charger on every poll.
 *
 * Polling is paused while the tab is hidden, and stops altogether once the
 * monthly allowance is spent.
 */
export function useGivEnergyData(apiKey: string | null) {
  const [data, setData] = useState<RealTimeData | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState<StaleReading | null>(null);
  // Distinct from `error`: the allowance being spent is a known state the
  // dashboard explains, not a failure it reports.
  const [allowanceSpent, setAllowanceSpent] = useState(false);
  // Why the readings on screen come from Command Centre instead of the cloud,
  // so the dashboard can say so accurately: a spent allowance is not the same
  // as GivEnergy throttling us for a minute.
  const [forcedReason, setForcedReason] = useState<CloudRefusalReason | null>(null);
  const { usage: apiUsage } = useApiUsage();
  const { toast } = useToast();
  const { refreshInterval, isSettingsLoaded } = useAppSettings();
  const { inverterSerial, evChargerId, batteryNominalCapacityKWh, isLoadingApiKey } = useApiKey();
  const lastHighConsumptionAlert = useRef<number>(0);
  // The cloud failing is not worth a toast on every poll.
  const lastFallbackNotice = useRef<number>(0);
  const manualRefreshRef = useRef<(() => void) | null>(null);
  const { dataSource } = useDataSource();
  const readSource = resolveReadSource(dataSource, {
    budgetExhausted: apiUsage.exhausted,
    rateLimited: isCloudRateLimited(),
    hasApiKey: Boolean(apiKey),
  });
  const viaLocal = readSource.kind === 'command-centre';

  const runCycle = useCallback(async (isManualRefresh: boolean = false) => {
    // Cloud while it can answer; the local service once the allowance is gone.
    const source = resolveReadSource(dataSource, {
      budgetExhausted: apiUsage.exhausted || isBudgetExhausted(),
      rateLimited: isCloudRateLimited(),
      hasApiKey: Boolean(apiKey),
    });
    const viaCommandCentre = source.kind === 'command-centre';

    if (!viaCommandCentre) {
      if (!apiKey) {
        setData(null);
        setError("API Key not provided. Please configure your API key in Settings.");
        setIsLoading(false);
        return;
      }
      if (!inverterSerial) {
        // Discovery has not completed yet; the effect re-runs when it does.
        return;
      }
    }

    setIsLoading(true);
    setError(null);
    try {
      // Command Centre is local, so a refresh costs nothing against the
      // GivEnergy allowance and needs no identifiers here.
      const readLocal = () =>
        getCommandCentreSnapshot({ baseUrl: dataSource.baseUrl, token: dataSource.token });

      let usedLocal = viaCommandCentre;
      let fallbackReason: CloudRefusalReason | null = null;
      let newData: RealTimeData;
      try {
        newData = usedLocal
          ? await readLocal()
          : await getLiveSnapshot(
              apiKey!,
              { inverterSerial, evChargerId, batteryNominalCapacityKWh },
              { force: isManualRefresh }
            );
      } catch (e) {
        const localAvailable = !usedLocal && hasCommandCentreAddress(dataSource);

        if (e instanceof ApiBudgetExceededError && localAvailable) {
          // The allowance can run out between polls. When there is a local
          // service to ask, ask it rather than leaving the dashboard on an error.
          newData = await readLocal();
          usedLocal = true;
          fallbackReason = e.reason;
        } else if (localAvailable && apiKey) {
          // Any other refusal - a bad or expired key, a 404, the network - is
          // still no reason to show nothing when the inverter is reachable.
          try {
            newData = await readLocal();
            usedLocal = true;
            fallbackReason = 'unavailable';
            const now = Date.now();
            if (now - lastFallbackNotice.current > FALLBACK_NOTICE_COOLDOWN_MS) {
              lastFallbackNotice.current = now;
              toast({
                title: "Using local readings",
                description: "The GivEnergy API did not answer, so these values come from Command Centre.",
              });
            }
          } catch {
            // The local service failed too; report the cloud error, which is
            // the one the user can act on.
            throw e;
          }
        } else {
          throw e;
        }
      }

      setData(newData);
      setAllowanceSpent(false);
      setForcedReason(
        source.reason ?? (usedLocal && !viaCommandCentre ? fallbackReason ?? 'allowance' : null)
      );

      // A stale reading still comes back as data; say so rather than passing it
      // off as a fresh one.
      const staleInfo = viaCommandCentre
        ? (newData as CommandCentreSnapshot).stale ?? null
        : null;
      setStale(staleInfo);

      if (
        !staleInfo &&
        newData.grid.flow === 'importing' &&
        typeof newData.grid.value === 'number' &&
        newData.grid.value > HIGH_CONSUMPTION_THRESHOLD &&
        Date.now() - lastHighConsumptionAlert.current > HIGH_CONSUMPTION_ALERT_COOLDOWN_MS
      ) {
        lastHighConsumptionAlert.current = Date.now();
        toast({
          title: "High Grid Consumption Alert",
          description: `Currently importing ${newData.grid.value} ${newData.grid.unit} from the grid.`,
          variant: "destructive",
          duration: 10000,
        });
      }
      if (isManualRefresh) {
        toast({
          title: staleInfo ? "Showing the Last Reading" : "Dashboard Refreshed",
          description: staleInfo ? staleInfo.message : "Data has been updated.",
          duration: 3000,
        });
      }
    } catch (e: unknown) {
      let errorMessage = "An unexpected error occurred while fetching data. Please check your API key, network connection, and ensure your GivEnergy devices are online.";
      const budgetSpent = e instanceof ApiBudgetExceededError;
      if (budgetSpent) {
        errorMessage = (e as Error).message;
      } else if (e instanceof CommandCentreError) {
        errorMessage = `${e.message} You can switch back to the cloud API in Settings.`;
      } else if (e instanceof Error) {
        errorMessage = e.message;
      } else if (typeof e === 'string') {
        errorMessage = e;
      }
      console.error("Error in useGivEnergyData runCycle:", e);
      setError(errorMessage);
      setAllowanceSpent(budgetSpent);
      if (viaCommandCentre) {
        // The service could not be asked, so what is still on screen is the
        // last reading we managed to fetch. Say that instead of going blank.
        setStale({ message: errorMessage });
      }
      if (isManualRefresh) {
        toast({
          title: "Refresh Failed",
          description: errorMessage,
          variant: "destructive",
          duration: 5000,
        });
      }
    } finally {
      setIsLoading(false);
    }
  }, [apiKey, inverterSerial, evChargerId, batteryNominalCapacityKWh, dataSource, toast]);

  useEffect(() => {
    if (isLoadingApiKey) return;

    // Cloud mode needs a key and the discovered identifiers; Command Centre
    // supplies the data itself.
    if (!viaLocal) {
      if (!apiKey) {
        setData(null);
        setIsLoading(false);
        setError("API Key not provided. Please configure your API key in Settings.");
        if (isSettingsLoaded) appEventBus.emit(DATA_FETCH_COMPLETED_EVENT);
        return;
      }

      if (!inverterSerial) {
        // Still resolving identifiers, or discovery failed (surfaced elsewhere).
        setIsLoading(true);
        return;
      }
    }

    if (!isSettingsLoaded) return;

    let cancelled = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    // Never poll faster than the remaining monthly allowance can sustain.
    // Recomputed each cycle so the cadence tightens as the allowance is spent.
    const nextIntervalMs = () => {
      // Local readings cost nothing, so no need to stretch for the allowance.
      if (viaLocal) return refreshInterval * 1000;
      const sustainable = suggestedRefreshIntervalSec();
      const seconds = Math.max(
        refreshInterval,
        Number.isFinite(sustainable) ? sustainable : refreshInterval
      );
      return seconds * 1000;
    };

    const scheduleNext = () => {
      clearTimer();
      if (cancelled || document.visibilityState !== 'visible') return;
      // The monthly allowance only applies to cloud calls, and an exhausted
      // allowance must not stop polling while a local service can answer.
      if (!viaLocal && isBudgetExhausted() && !hasCommandCentreAddress(dataSource)) return;
      timer = setTimeout(tick, nextIntervalMs());
    };

    const tick = async () => {
      if (cancelled || running) return;
      running = true;
      try {
        await runCycle(false);
      } finally {
        running = false;
        appEventBus.emit(DATA_FETCH_COMPLETED_EVENT);
      }
      scheduleNext();
    };

    const manual = async () => {
      clearTimer();
      if (cancelled) return;
      if (running) {
        // A cycle is already in flight; restart the cadence when it settles.
        return;
      }
      running = true;
      try {
        await runCycle(true);
      } finally {
        running = false;
        appEventBus.emit(DATA_FETCH_COMPLETED_EVENT);
      }
      scheduleNext();
    };

    manualRefreshRef.current = manual;

    tick();

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        tick();
      } else {
        clearTimer();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    appEventBus.on(REFRESH_DASHBOARD_EVENT, manual);

    return () => {
      cancelled = true;
      clearTimer();
      manualRefreshRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      appEventBus.off(REFRESH_DASHBOARD_EVENT, manual);
    };
  }, [apiKey, isLoadingApiKey, inverterSerial, evChargerId, batteryNominalCapacityKWh, viaLocal, refreshInterval, isSettingsLoaded, runCycle, apiUsage.exhausted]);

  const refetch = useCallback(() => {
    if (manualRefreshRef.current) {
      manualRefreshRef.current();
    } else {
      appEventBus.emit(REFRESH_DASHBOARD_EVENT);
    }
  }, []);

  return { data, isLoading, error, refetch, stale, allowanceSpent, forcedReason };
}
