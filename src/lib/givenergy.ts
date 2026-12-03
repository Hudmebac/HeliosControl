import type {
  RealTimeData,
  GivEnergyIDs,
  Metric,
  BatteryStatus,
  EVChargerStatus,
  RawCommunicationDevicesResponse,
  RawSystemDataLatestResponse,
  RawEVChargersResponse,
  RawEVChargerStatusResponse,
  RawCommunicationDevice,
  RawEVCharger,
  RawSystemDataLatest,
  RawEVChargerStatus as RawEVChargerStatusType,
  GivEnergyAPIData,
  AccountData,
  RawAccountResponse,
  RawMeterDataLatestResponse,
  RawMeterDataLatest,
  DailyEnergyTotals,
  EnergyFlowRawEntry,
  EnergyFlowApiResponse,
  EnergyFlowTypeID,
} from "@/lib/types";
import { cachedFetch, ApiBudgetExceededError } from "@/lib/api-cache";
import {
  noteCloudRateLimit,
  isCloudRateLimited,
  cloudRateLimitRemainingSeconds,
} from "@/lib/cloud-cooldown";
import { format, parseISO } from 'date-fns';


const PROXY_API_BASE_URL = "/api/proxy-givenergy";
const GIVENERGY_API_V1_BASE_URL_FOR_STRIPPING = 'https://api.givenergy.cloud/v1';

export interface FetchOptions extends RequestInit {
  /** Statuses that should resolve to an empty object instead of throwing. */
  suppressErrorForStatus?: number[];
  /** Read through the request cache even if a fresh entry exists. */
  force?: boolean;
}

/**
 * Cache namespace: derived from the tail of the key so two different accounts
 * never share entries, without ever storing the key itself.
 */
function namespaceForKey(apiKey: string): string {
  return `key-${apiKey.slice(-8)}`;
}

/**
 * The single transport for all GivEnergy traffic.
 *
 * Caching, request coalescing and the monthly budget guard all live in
 * `cachedFetch`, so every caller inherits them.
 */
export async function _fetchGivEnergyAPI<T>(
  apiKey: string,
  endpoint: string,
  options?: FetchOptions
): Promise<T> {
  const headers = new Headers({
    "Authorization": `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "Accept": "application/json",
  });

  const correctedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const fetchUrl = `${PROXY_API_BASE_URL}${correctedEndpoint}`;
  const method = options?.method || 'GET';
  const requestBody = typeof options?.body === 'string' ? options.body : null;

  // When the caller wants to swallow a status, the result is not a real
  // response, so it must never enter the cache.
  const suppress = options?.suppressErrorForStatus;

  return cachedFetch<T>({
    endpoint: correctedEndpoint,
    method,
    body: requestBody,
    namespace: namespaceForKey(apiKey),
    force: options?.force === true,
    skipCache: !!(suppress && suppress.length > 0),
    request: async () => {
      try {
        // A rate-limited key stays rate-limited for a minute: asking again only
        // lengthens it, so hold reads back. Commands still go out — refusing a
        // charge locally would be worse than one extra request.
        if (method === 'GET' && isCloudRateLimited()) {
          throw new ApiBudgetExceededError('rate-limited', cloudRateLimitRemainingSeconds());
        }

        const response = await fetch(fetchUrl, {
          ...options,
          method,
          headers,
        });

        if (!response.ok) {
          if (suppress?.includes(response.status)) {
            return {} as T;
          }

          // The proxy refuses reads once the monthly allowance is spent. That
          // is the allowance being spent, not a GivEnergy API failure, and the
          // dashboard has its own state for it.
          if (response.status === 429) {
            // The proxy's own refusal includes the shared tally. A bare 429 is
            // GivEnergy throttling us, which says nothing about the allowance.
            let refusal: any = null;
            try {
              refusal = await response.json();
            } catch {
              refusal = null;
            }
            // The proxy's own refusal carries the shared tally (and says
            // "allowance"); a throttle carries neither.
            const fromAllowance =
              !!refusal &&
              (typeof refusal.budget === 'number' ||
                typeof refusal.total === 'number' ||
                /allowance/i.test(String(refusal.error ?? refusal.message ?? '')));
            if (!fromAllowance) {
              const header = Number(response.headers.get('retry-after'));
              noteCloudRateLimit(Number.isFinite(header) && header > 0 ? header * 1000 : undefined);
              throw new ApiBudgetExceededError('rate-limited', cloudRateLimitRemainingSeconds());
            }
            throw new ApiBudgetExceededError('allowance');
          }

          let errorBody: any = {};
          try {
            errorBody = await response.json();
          } catch (e) {
            // Non-JSON error response or empty body
          }

          const detailMessage = errorBody?.error || errorBody?.message || "No additional details from API.";
          const errorMessage = `API Request Error: ${response.status} ${response.statusText}. Detail: ${detailMessage}`;

          throw new Error(errorMessage);
        }

        return response.json() as Promise<T>;
      } catch (error) {
        console.error(`_fetchGivEnergyAPI failed for endpoint ${correctedEndpoint}:`, error);
        throw error;
      }
    },
  });
}

export async function validateApiKey(apiKey: string): Promise<boolean> {
  if (!apiKey) return false;
  try {
    await _fetchGivEnergyAPI<RawCommunicationDevicesResponse>(apiKey, "/communication-device");
    return true;
  } catch (error) {
    return false;
  }
}

async function _getPrimaryDeviceIDs(apiKey: string): Promise<GivEnergyIDs> {
  let inverterSerial: string | null = null;
  let evChargerId: string | null = null;
  let batteryNominalCapacityKWh: number | null = null;

  const allCommDevices: RawCommunicationDevice[] = [];
  let commDevicesNextPageEndpoint: string | null = "/communication-device";

  try {
    while (commDevicesNextPageEndpoint) {
      const commDevicesResponse: RawCommunicationDevicesResponse = await _fetchGivEnergyAPI<RawCommunicationDevicesResponse>(apiKey, commDevicesNextPageEndpoint);
      allCommDevices.push(...(commDevicesResponse.data || []));

      const nextFullUrl: string | null | undefined = commDevicesResponse.links?.next;
      if (nextFullUrl && nextFullUrl.startsWith(GIVENERGY_API_V1_BASE_URL_FOR_STRIPPING)) {
        let nextEndpoint = nextFullUrl.substring(GIVENERGY_API_V1_BASE_URL_FOR_STRIPPING.length);
        if (!nextEndpoint.startsWith('/')) nextEndpoint = '/' + nextEndpoint;
        commDevicesNextPageEndpoint = nextEndpoint;
      } else {
        commDevicesNextPageEndpoint = null;
      }
    }

    const primaryDevice = allCommDevices.find(device => device.inverter?.serial);
    if (primaryDevice && primaryDevice.inverter?.serial) {
        inverterSerial = primaryDevice.inverter.serial;
        const batteryInfo = primaryDevice.inverter.info?.battery;
        if (batteryInfo && typeof batteryInfo.nominal_capacity === 'number' && typeof batteryInfo.nominal_voltage === 'number' && batteryInfo.nominal_capacity > 0 && batteryInfo.nominal_voltage > 0) {
            batteryNominalCapacityKWh = (batteryInfo.nominal_capacity * batteryInfo.nominal_voltage) / 1000;
        }
    }


    if (!inverterSerial) {
      const numDevices = allCommDevices.length;
      const deviceSerialsText = allCommDevices.map(d => d.serial_number).join(', ') || 'none';
      const errorMsg = `Failed to identify a primary inverter. Checked ${numDevices} communication device(s) (dongle serials: [${deviceSerialsText}]). Ensure: API key is correct with full permissions, inverter is registered & online, and dongle is connected to the inverter. Verify details on GivEnergy portal.`;
      throw new Error(errorMsg);
    }

  } catch (error: unknown) {
    let originalMessage = "Unknown error during communication device fetch";
     if (error instanceof Error) {
        originalMessage = error.message;
    } else if (typeof error === 'string') {
        originalMessage = error;
    }
    if (originalMessage && (originalMessage.toLowerCase().includes('network error:') || originalMessage.startsWith('API Request Error:') || originalMessage.startsWith('Failed to identify a primary inverter') || originalMessage.includes('Monthly GivEnergy API allowance'))) {
        throw error;
    }
    throw new Error(`Failed to retrieve essential device identifiers: ${originalMessage}`);
  }

  if (inverterSerial) {
    const allEVChargers: RawEVCharger[] = [];
    let evChargersNextPageEndpoint: string | null = "/ev-charger";
    try {
      while (evChargersNextPageEndpoint) {
        const evChargersResponse: RawEVChargersResponse = await _fetchGivEnergyAPI<RawEVChargersResponse>(apiKey, evChargersNextPageEndpoint, {suppressErrorForStatus: [404]});
        if (evChargersResponse && evChargersResponse.data) {
            allEVChargers.push(...evChargersResponse.data);
        }

        const nextFullUrl: string | null | undefined = evChargersResponse?.links?.next;
        if (nextFullUrl && nextFullUrl.startsWith(GIVENERGY_API_V1_BASE_URL_FOR_STRIPPING)) {
          let nextEndpoint = nextFullUrl.substring(GIVENERGY_API_V1_BASE_URL_FOR_STRIPPING.length);
          if (!nextEndpoint.startsWith('/')) nextEndpoint = '/' + nextEndpoint;
          evChargersNextPageEndpoint = nextEndpoint;
        } else {
          evChargersNextPageEndpoint = null;
        }
      }

      if (allEVChargers.length > 0 && allEVChargers[0].uuid) {
          evChargerId = allEVChargers[0].uuid;
      }
    } catch {
      // EV chargers are optional; the inverter is still usable without one.
      evChargerId = null;
    }
  }

  if (!inverterSerial) {
    throw new Error("Inverter serial could not be determined after device discovery and EV charger search.");
  }

  return { inverterSerial, evChargerId, batteryNominalCapacityKWh };
}


export async function getDeviceIDs(apiKey: string): Promise<GivEnergyIDs> {
    if (!apiKey) {
        throw new Error("API Key not provided for getDeviceIDs");
    }
    return _getPrimaryDeviceIDs(apiKey);
}

export function mapEVChargerAPIStatus(apiStatus: string | undefined | null): string {
    if (!apiStatus) return "Status Unknown";
    const lowerApiStatus = apiStatus.toLowerCase().trim();

    if (lowerApiStatus === "available") return "Disconnected";
    if (lowerApiStatus === "preparing") return "Preparing";
    if (lowerApiStatus === "charging") return "Charging";
    if (lowerApiStatus === "suspendedevse") return "Paused (Charger)";
    if (lowerApiStatus === "suspendedev") return "Paused (Vehicle)";
    if (lowerApiStatus === "finishing") return "Finishing";
    if (lowerApiStatus === "reserved") return "Reserved";
    if (lowerApiStatus === "unavailable") return "Unavailable";
    if (lowerApiStatus === "faulted") return "Faulted";

    const idleLikeStates = [
        "eco", "eco+", "boost", "modbusslave",
        "vehicle connected", "standby", "paused",
        "plugged in", "idle", "connected", "stopped", "ready",
        "plugged_in_not_charging"
    ];
     if (idleLikeStates.some(s => lowerApiStatus.includes(s))) {
        return "Idle / Connected";
    }

    return apiStatus;
}

const GRID_IDLE_THRESHOLD_WATTS = 50;
const POWER_FLOW_THRESHOLD_WATTS = 20;

interface LiveSnapshotInputs {
  rawData: RawSystemDataLatest;
  dailyTotals: DailyEnergyTotals;
  batteryNominalCapacityKWh?: number | null;
  evStatus?: RawEVChargerStatusType | null;
  dailyAcChargeKWh?: number;
}

/**
 * Pure mapping from API payloads to the shape the UI renders.
 */
function buildRealTimeData({
  rawData,
  dailyTotals,
  batteryNominalCapacityKWh,
  evStatus,
  dailyAcChargeKWh,
}: LiveSnapshotInputs): RealTimeData {
  const consumptionWatts = typeof rawData.consumption === 'number' ? rawData.consumption : 0;
  const solarPowerWatts = typeof rawData.solar?.power === 'number' ? rawData.solar.power : 0;
  const gridPowerWatts = typeof rawData.grid?.power === 'number' ? rawData.grid.power : 0;
  const apiBatteryPowerWatts = typeof rawData.battery?.power === 'number' ? rawData.battery.power : 0;
  const batteryPercentage = typeof rawData.battery?.percent === 'number' ? rawData.battery.percent : 0;

  const inferredBatteryPowerWattsCalculation = consumptionWatts - solarPowerWatts + gridPowerWatts;
  let effectiveBatteryPowerFlow = apiBatteryPowerWatts;

  const API_REPORTED_IDLE_THRESHOLD = 20;
  const MIN_INFERRED_FLOW_TO_OVERRIDE = 20;

  if (!isNaN(inferredBatteryPowerWattsCalculation)) {
    if (Math.abs(apiBatteryPowerWatts) < API_REPORTED_IDLE_THRESHOLD &&
        Math.abs(inferredBatteryPowerWattsCalculation) >= MIN_INFERRED_FLOW_TO_OVERRIDE) {
      effectiveBatteryPowerFlow = inferredBatteryPowerWattsCalculation;
    }
  }

  const homeConsumption: Metric = {
    value: parseFloat((consumptionWatts / 1000).toFixed(2)),
    unit: "kW",
  };

  const solarGeneration: Metric = {
    value: parseFloat((solarPowerWatts / 1000).toFixed(2)),
    unit: "kW",
  };

  const actualCapacityKWh = batteryNominalCapacityKWh != null && batteryNominalCapacityKWh > 0 ? batteryNominalCapacityKWh : undefined;
  const currentEnergyKWh = actualCapacityKWh ? (batteryPercentage / 100) * actualCapacityKWh : undefined;

  const battery: BatteryStatus = {
    value: batteryPercentage,
    unit: "%",
    percentage: batteryPercentage,
    rawPowerWatts: effectiveBatteryPowerFlow,
    energyKWh: currentEnergyKWh !== undefined ? parseFloat(currentEnergyKWh.toFixed(2)) : undefined,
    capacityKWh: actualCapacityKWh !== undefined ? parseFloat(actualCapacityKWh.toFixed(2)) : undefined,
  };

  const grid: Metric & { flow: 'importing' | 'exporting' | 'idle' } = {
    value: parseFloat((Math.abs(gridPowerWatts) / 1000).toFixed(2)),
    unit: "kW",
    flow: gridPowerWatts > GRID_IDLE_THRESHOLD_WATTS ? 'exporting' : (gridPowerWatts < -GRID_IDLE_THRESHOLD_WATTS ? 'importing' : 'idle'),
  };

  let evCharger: EVChargerStatus = {
    value: "N/A",
    unit: "kW",
    status: mapEVChargerAPIStatus("unavailable"),
    rawStatus: "unavailable",
    dailyTotalKWh: dailyAcChargeKWh || 0,
    sessionKWhDelivered: undefined,
  };

  if (evStatus) {
    const evPowerInWatts = evStatus.charge_session?.power;
    const sessionKWh = evStatus.charge_session?.kwh_delivered;
    const evApiStatusString = evStatus.status;

    evCharger = {
      value: (typeof evPowerInWatts === 'number' && !isNaN(evPowerInWatts)) ? parseFloat((evPowerInWatts / 1000).toFixed(1)) : "N/A",
      unit: "kW",
      status: mapEVChargerAPIStatus(evApiStatusString),
      rawStatus: evApiStatusString || "unavailable",
      dailyTotalKWh: dailyAcChargeKWh || 0,
      sessionKWhDelivered: typeof sessionKWh === 'number' ? parseFloat(sessionKWh.toFixed(1)) : undefined,
    };
  }

  const timeValue = rawData?.time ? new Date(rawData.time).getTime() : NaN;

  return {
    homeConsumption,
    solarGeneration,
    battery,
    grid,
    evCharger,
    timestamp: Number.isFinite(timeValue) ? timeValue : Date.now(),
    rawHomeConsumptionWatts: consumptionWatts,
    rawSolarPowerWatts: solarPowerWatts,
    rawGridPowerWatts: gridPowerWatts,
    rawBatteryPowerWattsFromAPI: apiBatteryPowerWatts,
    inferredRawBatteryPowerWatts: !isNaN(inferredBatteryPowerWattsCalculation) ? inferredBatteryPowerWattsCalculation : undefined,
    today: dailyTotals
  };
}

/**
 * Fetch one dashboard refresh.
 *
 * With known device identifiers this is exactly three calls: system data,
 * meter totals and (if present) EV charger status. Device discovery only
 * happens when the caller has no identifiers cached.
 */
export async function getLiveSnapshot(
  apiKey: string,
  ids: GivEnergyIDs,
  options?: { force?: boolean }
): Promise<RealTimeData> {
  const inverterSerial = ids.inverterSerial;
  if (!apiKey || !inverterSerial) {
    throw new Error("API key and inverter serial are required to fetch live data.");
  }
  const force = options?.force === true;

  const [systemDataResponse, meterDataResponse, evStatus] = await Promise.all([
    _fetchGivEnergyAPI<RawSystemDataLatestResponse>(apiKey, `/inverter/${inverterSerial}/system-data/latest`, { force }),
    // Daily totals are a nicety; a failed meter read must not blank the dashboard.
    _fetchGivEnergyAPI<RawMeterDataLatestResponse>(apiKey, `/inverter/${inverterSerial}/meter-data/latest`, { force })
      .catch((error) => {
        console.warn("Could not fetch daily meter data (optional):", error);
        return null;
      }),
    ids.evChargerId
      ? _fetchGivEnergyAPI<RawEVChargerStatusResponse>(apiKey, `/ev-charger/${ids.evChargerId}/status`, { force })
          .then((response) => response?.data ?? null)
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  let dailyTotals: DailyEnergyTotals = {};
  let dailyAcChargeKWh = 0;
  if (meterDataResponse?.data) {
    const rawMeterData: RawMeterDataLatest = meterDataResponse.data;
    dailyTotals = {
      solar: rawMeterData.today.solar,
      gridImport: rawMeterData.today.grid.import,
      gridExport: rawMeterData.today.grid.export,
      batteryCharge: rawMeterData.today.battery.charge,
      batteryDischarge: rawMeterData.today.battery.discharge,
      consumption: rawMeterData.today.consumption,
      acCharge: rawMeterData.today.ac_charge
    };
    dailyAcChargeKWh = rawMeterData.today.ac_charge || 0;
  }

  return buildRealTimeData({
    rawData: systemDataResponse.data,
    dailyTotals,
    batteryNominalCapacityKWh: ids.batteryNominalCapacityKWh,
    evStatus,
    dailyAcChargeKWh,
  });
}

/**
 * Real-time data for the dashboard.
 *
 * Pass the identifiers from `useApiKey()` so no discovery calls are made.
 * When they are omitted the identifiers are discovered once and then reused
 * by the caller on subsequent polls.
 */
export async function getRealTimeData(
  apiKey: string,
  knownIds?: GivEnergyIDs | null,
  options?: { force?: boolean }
): Promise<RealTimeData> {
  const ids = knownIds?.inverterSerial
    ? knownIds
    : await getDeviceIDs(apiKey);

  return getLiveSnapshot(apiKey, ids, options);
}

export async function getAccountDetails(apiKey: string): Promise<AccountData> {
  if (!apiKey) {
    throw new Error("API Key not provided for getAccountDetails");
  }
  const response = await _fetchGivEnergyAPI<RawAccountResponse>(apiKey, "/account");
  return response.data;
}

export async function getEnergyFlows(
  apiKey: string,
  inverterSerial: string,
  startTime: string, // Expected format "YYYY-MM-DD" or "YYYY-MM-DD HH:MM"
  endTime: string,   // Expected format "YYYY-MM-DD" or "YYYY-MM-DD HH:MM"
  grouping: number,  // API grouping ID (0-4)
  types?: EnergyFlowTypeID[]
): Promise<EnergyFlowRawEntry[]> {
  if (!apiKey || !inverterSerial) {
    throw new Error("API Key or Inverter Serial not provided for energy flows.");
  }

  const body: {
    start_time: string;
    end_time: string;
    grouping: number;
    types?: number[];
  } = {
    start_time: startTime,
    end_time: endTime,
    grouping: grouping,
  };

  if (types && types.length > 0) {
    body.types = types.map(Number);
  }

  const response = await _fetchGivEnergyAPI<EnergyFlowApiResponse>(
    apiKey,
    `/inverter/${inverterSerial}/energy-flows`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    }
  );

  if (response && response.data) {
    if (Array.isArray(response.data)) {
      return response.data;
    }
    if (typeof response.data === 'object' && Object.keys(response.data).length > 0) {
      return Object.values(response.data);
    }
  }
  return [];
}
