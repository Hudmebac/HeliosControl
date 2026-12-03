/**
 * Client for the Helios Command Centre service.
 *
 * Command Centre runs on the home PC, reads the inverter locally (Modbus or
 * GivTCP) and caches the result. Helios Control asks it for live data instead
 * of calling GivEnergy's cloud API, so a refresh costs nothing against the
 * monthly allowance.
 *
 * See docs/command-centre-contract.md for the endpoints this expects.
 */

import type { InverterPresetId, PresetSettings, RealTimeData } from "@/lib/types";

export interface CommandCentreConfig {
  /** Base URL of the service, e.g. http://192.168.1.10:8080 */
  baseUrl: string;
  /** Bearer token shown in Command Centre. Required even on the LAN. */
  token: string;
}

export class CommandCentreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandCentreError";
  }
}

export interface CommandCentreHealth {
  status: string;
  source?: string;
  inverter?: { serial?: string; model?: string };
  version?: string;
}

/**
 * Why a reading is being shown even though there is no live data.
 *
 * Command Centre answers `/api/snapshot` with 503 once its last reading is too
 * old, and includes that reading. That is a stale dashboard, not a broken one:
 * the app shows the numbers with a banner rather than blanking the screen.
 */
export interface StaleReading {
  /** A sentence to show the user. */
  message: string;
  /** The underlying failure, when it is known. */
  cause?: string;
}

/** A snapshot that may carry a staleness marker. */
export type CommandCentreSnapshot = RealTimeData & { stale?: StaleReading };

const REQUEST_TIMEOUT_MS = 8000;

export function normaliseBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function isCommandCentreConfigured(config: CommandCentreConfig): boolean {
  return normaliseBaseUrl(config.baseUrl).length > 0;
}

interface RawResponse {
  status: number;
  ok: boolean;
  body: unknown;
  /** The URL that was requested, so a 404 can say which one. */
  url: string;
}

/** One request, with the status kept so callers can interpret a 503. */
async function requestRaw(
  config: CommandCentreConfig,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {}
): Promise<RawResponse> {
  const base = normaliseBaseUrl(config.baseUrl);
  if (!base) {
    throw new CommandCentreError("No Command Centre address is configured.");
  }

  const url = `${base}${path}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        Accept: "application/json",
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      // Never let a stale local reading be served from the HTTP cache.
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error: any) {
    if (error?.name === "TimeoutError") {
      throw new CommandCentreError(
        `Command Centre at ${base} did not respond within ${REQUEST_TIMEOUT_MS / 1000}s.`
      );
    }
    // A browser reports a blocked cross-origin call the same way as a dead host.
    throw new CommandCentreError(
      `Could not reach Command Centre at ${base}. Check the service is running, the address is right, and that it allows requests from this app's origin (CORS).`
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new CommandCentreError("Command Centre rejected the access token.");
  }

  // A non-JSON error body should not hide the status, so only a successful
  // response is held to the "must be JSON" rule.
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.ok && body === null) {
    throw new CommandCentreError(
      "Command Centre returned a response that was not valid JSON."
    );
  }

  return { status: response.status, ok: response.ok, body, url };
}

function describeFailure(status: number, body: unknown, url?: string): CommandCentreError {
  const record = body as { error?: unknown; message?: unknown } | null;
  const detail =
    typeof record?.error === "string"
      ? record.error
      : typeof record?.message === "string"
        ? record.message
        : "";

  const where = url ? ` for ${url}` : "";
  // A 404 is nearly always one of three things, and they are worth naming
  // because the message alone cannot tell them apart.
  const hint =
    status === 404
      ? " That endpoint is missing: the service may predate it (re-apply the energy-tab patch and restart), the address may already include /api, or something other than Command Centre is answering on that port."
      : "";

  return new CommandCentreError(
    `Command Centre returned ${status}${where}${detail ? `: ${detail}` : ""}.${hint}`
  );
}

/**
 * A charge/discharge/export schedule, read from the local service.
 *
 * GivEnergy only exposes presets through its cloud API, so a throttled key used
 * to leave these pages empty. Command Centre reads the same registers through
 * GivTCP on the home PC, and answers in the same shape.
 */
export async function getLocalPreset(
  config: CommandCentreConfig,
  presetId: InverterPresetId
): Promise<PresetSettings> {
  const { status, ok, body, url } = await requestRaw(config, `/api/presets/${presetId}`);
  if (!ok) throw describeFailure(status, body, url);

  const data = (body as { data?: PresetSettings } | null)?.data;
  if (!data || typeof data.enabled !== "boolean" || !Array.isArray(data.slots)) {
    throw new CommandCentreError("Command Centre replied without a schedule.");
  }
  return data;
}

export interface HistorySample {
  at: number;
  solarWatts: number;
  gridWatts: number;
  homeWatts: number;
  batteryWatts: number;
  batteryPercent: number;
}

export interface LocalHistory {
  samples: HistorySample[];
  from: number | null;
  to: number | null;
  mock?: boolean;
}

/** Readings Command Centre has kept (one a minute, up to a day). */
export async function getLocalHistory(config: CommandCentreConfig): Promise<LocalHistory> {
  const { status, ok, body, url } = await requestRaw(config, "/api/history");
  if (!ok) throw describeFailure(status, body, url);
  const data = (body as { data?: LocalHistory; mock?: boolean } | null)?.data;
  if (!data || !Array.isArray(data.samples)) {
    throw new CommandCentreError("Command Centre replied without history.");
  }
  return { ...data, mock: (body as { mock?: boolean } | null)?.mock };
}

export interface GivTcpKeyReport {
  expectedCount: number;
  foundCount: number;
  found: Record<
    string,
    { foundAs: string; write: string; viaAlias: boolean; value: unknown }
  >;
  missing: string[];
  availableKeyCount: number;
  availableKeys: string[];
}

/** Which register names this service finds in GivTCP's /readData. */
export async function getGivTcpKeyReport(
  config: CommandCentreConfig
): Promise<GivTcpKeyReport> {
  const { status, ok, body, url } = await requestRaw(config, "/api/givtcp/keys");
  if (!ok) throw describeFailure(status, body, url);
  const data = (body as { data?: GivTcpKeyReport } | null)?.data;
  if (!data || !Array.isArray(data.missing)) {
    throw new CommandCentreError("Command Centre replied without a key report.");
  }
  return data;
}

export interface BatteryOptions {
  reservePercent: number;
  chargeTargetPercent: number;
  dischargeTargetPercent: number;
}

function readPresetBody(body: unknown): PresetSettings {
  const data = (body as { data?: PresetSettings } | null)?.data;
  if (!data || typeof data.enabled !== "boolean" || !Array.isArray(data.slots)) {
    throw new CommandCentreError("Command Centre replied without a schedule.");
  }
  return data;
}

/** Write a schedule through the local service (needs settings.energy.allowWrites). */
export async function saveLocalPreset(
  config: CommandCentreConfig,
  presetId: InverterPresetId,
  settings: PresetSettings
): Promise<PresetSettings> {
  const { status, ok, body, url } = await requestRaw(config, `/api/presets/${presetId}`, {
    method: "POST",
    body: settings,
  });
  if (!ok) throw describeFailure(status, body, url);
  return readPresetBody(body);
}

export async function getLocalBatteryOptions(
  config: CommandCentreConfig
): Promise<BatteryOptions> {
  const { status, ok, body, url } = await requestRaw(config, "/api/battery-options");
  if (!ok) throw describeFailure(status, body, url);
  const data = (body as { data?: BatteryOptions } | null)?.data;
  if (!data || typeof data.reservePercent !== "number") {
    throw new CommandCentreError("Command Centre replied without battery options.");
  }
  return data;
}

export async function saveLocalBatteryOptions(
  config: CommandCentreConfig,
  options: BatteryOptions
): Promise<BatteryOptions> {
  const { status, ok, body, url } = await requestRaw(config, "/api/battery-options", {
    method: "POST",
    body: options,
  });
  if (!ok) throw describeFailure(status, body, url);
  const data = (body as { data?: BatteryOptions } | null)?.data;
  if (!data || typeof data.reservePercent !== "number") {
    throw new CommandCentreError("Command Centre replied without battery options.");
  }
  return data;
}

export async function getCommandCentreHealth(
  config: CommandCentreConfig
): Promise<CommandCentreHealth> {
  const { status, ok, body, url } = await requestRaw(config, "/api/health");
  if (!ok) throw describeFailure(status, body, url);
  return body as CommandCentreHealth;
}

function looksLikeReading(value: unknown): value is RealTimeData {
  const data = value as RealTimeData | null | undefined;
  return (
    !!data &&
    typeof data === "object" &&
    typeof data.battery?.percentage === "number" &&
    data.grid !== undefined &&
    data.homeConsumption !== undefined
  );
}

/** The service may omit the EV charger when there is none; keep the UI shape stable. */
function unavailableEvCharger(): RealTimeData["evCharger"] {
  return {
    value: "N/A",
    unit: "kW",
    status: "Status Unknown",
    rawStatus: "unavailable",
  };
}

/**
 * Live snapshot.
 *
 * Rejects if the payload does not look like a snapshot, so a misconfigured
 * address that returns an HTML page is reported clearly instead of rendering
 * an empty dashboard.
 *
 * A stale reading is *not* an error: Command Centre sends 503 with the last
 * reading attached, and that comes back marked `stale` so the dashboard can
 * keep showing it with a banner.
 */
export async function getCommandCentreSnapshot(
  config: CommandCentreConfig
): Promise<CommandCentreSnapshot> {
  const { status, ok, body, url } = await requestRaw(config, "/api/snapshot");

  if (!ok) {
    const payload = (body ?? {}) as {
      stale?: boolean;
      error?: string;
      detail?: string;
      lastReading?: unknown;
    };
    const lastReading = payload.lastReading;

    if (status === 503 && payload.stale === true && looksLikeReading(lastReading)) {
      return {
        ...lastReading,
        evCharger: lastReading.evCharger ?? unavailableEvCharger(),
        stale: {
          message: payload.error ?? "Command Centre has no live reading from the inverter.",
          cause: payload.detail,
        },
      };
    }

    throw describeFailure(status, body, url);
  }

  const data = body as RealTimeData;

  if (!looksLikeReading(data)) {
    throw new CommandCentreError(
      "Command Centre replied, but not with a live snapshot. Check the address points at Helios Command Centre and not another service."
    );
  }

  return {
    ...data,
    evCharger: data.evCharger ?? unavailableEvCharger(),
  };
}
