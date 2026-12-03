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

import type { RealTimeData } from "@/lib/types";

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

const REQUEST_TIMEOUT_MS = 8000;

export function normaliseBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function isCommandCentreConfigured(config: CommandCentreConfig): boolean {
  return normaliseBaseUrl(config.baseUrl).length > 0;
}

async function request<T>(config: CommandCentreConfig, path: string): Promise<T> {
  const base = normaliseBaseUrl(config.baseUrl);
  if (!base) {
    throw new CommandCentreError("No Command Centre address is configured.");
  }

  const url = `${base}${path}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
      },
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

  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.json();
      detail = body?.error ?? body?.message ?? "";
    } catch {
      /* non-JSON error body */
    }
    throw new CommandCentreError(
      `Command Centre returned ${response.status}${detail ? `: ${detail}` : ""}.`
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new CommandCentreError("Command Centre returned a response that was not valid JSON.");
  }
}

export async function getCommandCentreHealth(
  config: CommandCentreConfig
): Promise<CommandCentreHealth> {
  return request<CommandCentreHealth>(config, "/api/health");
}

/**
 * Live snapshot.
 *
 * Rejects if the payload does not look like a snapshot, so a misconfigured
 * address that returns an HTML page is reported clearly instead of rendering
 * an empty dashboard.
 */
export async function getCommandCentreSnapshot(
  config: CommandCentreConfig
): Promise<RealTimeData> {
  const data = await request<RealTimeData>(config, "/api/snapshot");

  const looksValid =
    data &&
    typeof data === "object" &&
    typeof data.battery?.percentage === "number" &&
    data.grid !== undefined &&
    data.homeConsumption !== undefined;

  if (!looksValid) {
    throw new CommandCentreError(
      "Command Centre replied, but not with a live snapshot. Check the address points at Helios Command Centre and not another service."
    );
  }

  // The service may omit the EV charger when there is none; keep the UI shape stable.
  if (!data.evCharger) {
    return {
      ...data,
      evCharger: {
        value: "N/A",
        unit: "kW",
        status: "Status Unknown",
        rawStatus: "unavailable",
      },
    };
  }

  return data;
}
