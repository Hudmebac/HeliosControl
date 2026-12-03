#!/usr/bin/env node
import * as nodeFs from 'node:fs/promises';
/**
 * Helios Command Centre - energy HTTP service.
 *
 * Serves the inverter's live reading over HTTP/JSON so Helios Control can show
 * it at home or away. Runs inside Command Centre's main process, or standalone
 * from the command line. See docs/command-centre-contract.md in Helios Control
 * for the endpoints.
 *
 * Drop-in: this file has no required dependencies. Mock and GivTCP modes use
 * only Node built-ins. Modbus mode dynamically imports `givenergy-modbus`, and
 * only when you actually use it.
 *
 *   node energy-server.js --mock
 *   node energy-server.js --modbus 192.168.1.50
 *   node energy-server.js --givtcp http://192.168.1.50:8099
 *
 * Programmatic:
 *
 *   import { startEnergyServer } from './energy-server.js';
 *   const energy = await startEnergyServer({ token, mode: 'modbus', inverterHost: '192.168.1.50' });
 *   console.log(energy.url);
 *   // later: await energy.close();
 *
 * Sign conventions, matching the Helios Control contract:
 *   battery power  positive = discharging, negative = charging
 *   grid power     positive = exporting,   negative = importing
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const VERSION = '1.0.0';
export const DEFAULT_PORT = 8484;
export const DEFAULT_REFRESH_SECONDS = 15;

/** Nominal pack voltage per layout, used to turn Ah into kWh. */
function nominalBatteryVoltage(model, layout) {
  if (model === 'all_in_one') return 307;
  if (layout === 'three_phase') return 76.8;
  return 51.2;
}

const round = (value, places = 2) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

const toKw = (watts) => round(watts / 1000, 2);

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** How Helios Control labels the grid: importing, exporting, or idle. */
function gridFlow(watts) {
  if (watts > 25) return 'exporting';
  if (watts < -25) return 'importing';
  return 'idle';
}

/** "4 minutes" - for messages a person reads. */
function describeAge(seconds) {
  if (seconds === null || seconds === undefined) return 'an unknown time';
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} seconds`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} minutes`;
  return `${round(seconds / 3600, 1)} hours`;
}

/** Pull a number out of a value that might be a numeric string. */
function num(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Breadth-first search for the first object key matching one of `aliases`.
 *
 * GivTCP's response nests differently between versions (`Power.Power.x` in one,
 * `Power.x` in another, flat in older ones), so a name search is steadier than
 * hard-coding one shape.
 */
function findKey(root, aliases) {
  const wanted = new Set(aliases.map((alias) => alias.toLowerCase()));
  const queue = [root];
  const seen = new Set();

  while (queue.length > 0) {
    const node = queue.shift();
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);

    const entries = Array.isArray(node) ? node.entries() : Object.entries(node);
    for (const [key, value] of entries) {
      if (typeof key === 'string' && wanted.has(key.toLowerCase())) return value;
    }
    for (const [, value] of entries) {
      if (value !== null && typeof value === 'object') queue.push(value);
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Reading -> contract
// ---------------------------------------------------------------------------

/**
 * Turn a normalised reading into the payload Helios Control renders.
 *
 * A "reading" is: { source, serial, model, solarWatts, batteryWatts,
 * gridWatts, loadWatts, batteryPercent, capacityKWh, today, at, evCharger }.
 */
function toContract(reading) {
  const capacityKWh = reading.capacityKWh > 0 ? reading.capacityKWh : 0;
  const batteryPercent = clamp(reading.batteryPercent, 0, 100);

  return {
    homeConsumption: { value: toKw(reading.loadWatts), unit: 'kW' },
    solarGeneration: { value: toKw(reading.solarWatts), unit: 'kW' },
    battery: {
      value: Math.round(batteryPercent),
      unit: '%',
      percentage: round(batteryPercent, 1),
      rawPowerWatts: Math.round(reading.batteryWatts),
      energyKWh: round((capacityKWh * batteryPercent) / 100, 1),
      capacityKWh: round(capacityKWh, 1),
    },
    grid: {
      value: toKw(Math.abs(reading.gridWatts)),
      unit: 'kW',
      flow: gridFlow(reading.gridWatts),
    },
    ...(reading.evCharger ? { evCharger: reading.evCharger } : {}),
    timestamp: reading.at.getTime(),
    rawHomeConsumptionWatts: Math.round(reading.loadWatts),
    rawSolarPowerWatts: Math.round(reading.solarWatts),
    rawGridPowerWatts: Math.round(reading.gridWatts),
    rawBatteryPowerWattsFromAPI: Math.round(reading.batteryWatts),
    inferredRawBatteryPowerWatts: Math.round(reading.batteryWatts),
    today: reading.today,
  };
}

const emptyToday = () => ({
  solar: 0,
  gridImport: 0,
  gridExport: 0,
  batteryCharge: 0,
  batteryDischarge: 0,
  consumption: 0,
  acCharge: 0,
});

// ---------------------------------------------------------------------------
// Source: mock
// ---------------------------------------------------------------------------

/**
 * A simulated house, so the whole chain runs without an inverter.
 *
 * Energy balance: load = solar + battery - grid (battery + = discharge,
 * grid + = export). The battery absorbs or covers the difference between solar
 * and load, and the grid takes the remainder, so the numbers always add up.
 */
function createMockSource(settings) {
  const mock = settings.mock ?? {};
  const fixed = mock.fixed === true;
  const capacityKWh = num(mock.capacityKWh) ?? 10.2;
  const startedAt = Date.now();

  let batteryPercent = clamp(num(mock.batteryPercent) ?? 76, 0, 100);
  let solarKWh = 4.21;
  let importKWh = 0.83;
  let exportKWh = 1.44;
  let chargeKWh = 2.1;
  let dischargeKWh = 1.7;
  let acChargeKWh = 0;
  let lastAt = startedAt;

  function modelled(now) {
    // Solar follows a rough daylight curve peaking around 13:00.
    const hour = new Date(now).getHours() + new Date(now).getMinutes() / 60;
    const daylight = Math.max(0, Math.sin(((hour - 6) / 14) * Math.PI));
    const solarWatts = Math.round(daylight * 3600);

    const loadWatts = Math.round(420 + 120 * Math.sin((now - startedAt) / 40000));

    const surplus = solarWatts - loadWatts;
    const batteryWatts = surplus >= 0 ? -Math.min(surplus, 2000) : Math.min(-surplus, 1500);
    const gridWatts = solarWatts + batteryWatts - loadWatts;

    return { solarWatts, loadWatts, batteryWatts, gridWatts };
  }

  return {
    source: 'mock',
    async read() {
      const now = Date.now();

      let solarWatts;
      let loadWatts;
      let batteryWatts;
      let gridWatts;

      if (fixed) {
        solarWatts = num(mock.solarPower) ?? 1850;
        loadWatts = num(mock.loadPower) ?? 420;
        batteryWatts = num(mock.batteryPower) ?? -640;
        gridWatts = num(mock.gridPower) ?? solarWatts + batteryWatts - loadWatts;
        batteryPercent = clamp(num(mock.batteryPercent) ?? batteryPercent, 0, 100);
      } else {
        ({ solarWatts, loadWatts, batteryWatts, gridWatts } = modelled(now));

        // Integrate the battery so the state of charge actually moves.
        const hours = Math.max(0, (now - lastAt) / 3_600_000);
        lastAt = now;
        batteryPercent = clamp(batteryPercent + (batteryWatts * hours) / 10 / capacityKWh, 0, 100);

        if (batteryWatts > 0) dischargeKWh += (batteryWatts * hours) / 1000;
        if (batteryWatts < 0) chargeKWh += (-batteryWatts * hours) / 1000;
        solarKWh += (solarWatts * hours) / 1000;
        if (gridWatts < 0) importKWh += (-gridWatts * hours) / 1000;
        if (gridWatts > 0) exportKWh += (gridWatts * hours) / 1000;
      }

      return {
        source: 'mock',
        serial: mock.serial ?? 'MOCK000000',
        model: mock.model ?? 'mock_hybrid',
        solarWatts,
        batteryWatts,
        gridWatts,
        loadWatts,
        batteryPercent,
        capacityKWh,
        today: fixed
          ? emptyToday()
          : {
              solar: round(solarKWh, 1),
              gridImport: round(importKWh, 1),
              gridExport: round(exportKWh, 1),
              batteryCharge: round(chargeKWh, 1),
              batteryDischarge: round(dischargeKWh, 1),
              consumption: round(Math.max(0, solarKWh + importKWh - exportKWh - acChargeKWh), 1),
              acCharge: round(acChargeKWh, 1),
            },
        at: new Date(now),
        evCharger: {
          value: 'N/A',
          unit: 'kW',
          status: 'Disconnected',
          rawStatus: 'available',
          sessionKWhDelivered: 0,
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Source: GivTCP REST (port 8099)
// ---------------------------------------------------------------------------

const PRESET_IDS = ['timed-charge', 'timed-discharge', 'timed-export'];

/** GivTCP reports times as "00:30", "00:30:00" or 30 (minutes), depending on build. */
function toHhMm(value) {
  if (value === null || value === undefined) return '00:00';
  const text = String(value).trim();
  const colon = /^(\d{1,2}):(\d{2})/.exec(text);
  if (colon) return `${colon[1].padStart(2, '0')}:${colon[2]}`;
  if (/^\d{1,4}$/.test(text)) {
    const padded = text.padStart(4, '0');
    return `${padded.slice(0, 2)}:${padded.slice(2)}`;
  }
  return '00:00';
}

function truthy(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'on' || text === 'enabled';
}

/**
 * The cloud's three presets from GivTCP's register dump.
 *
 * Charge slots and discharge slots are separate register sets; "timed export" is
 * the discharge set with export enabled, which is how GivEnergy models it too.
 */
function clampPercent(value, fallback = 0) {
  const n = num(value);
  if (n === null || n === undefined) return fallback;
  return Math.min(100, Math.max(0, Math.round(n)));
}

/** Battery options as GivTCP reports them; the same three keys it can write. */
/**
 * Every inverter register this service touches, in one place.
 *
 * `read` is the alias list the readers try, most canonical first; `write` is the
 * name sent to GivTCP, which matches it exactly. The key report, the readers and
 * the writers all come from this table, so they cannot disagree.
 */
const GIVTCP_REGISTERS = Object.freeze(
  (() => {
    const list = [];
    for (const kind of ['charge', 'discharge']) {
      const prefix = kind === 'charge' ? 'Charge' : 'Discharge';
      for (const slot of [1, 2, 3]) {
        list.push(
          {
            id: `${kind}_start_time_slot_${slot}`,
            read: [`${kind}_start_time_slot_${slot}`],
            write: `${prefix}_start_time_slot_${slot}`,
          },
          {
            id: `${kind}_end_time_slot_${slot}`,
            read: [`${kind}_end_time_slot_${slot}`],
            write: `${prefix}_end_time_slot_${slot}`,
          },
          {
            id: `${kind}_target_soc_${slot}`,
            read: [`${kind}_target_soc_${slot}`, `${kind}_target_soc_slot_${slot}`],
            write: `${prefix}_target_soc_${slot}`,
          }
        );
      }
      list.push({
        id: `${kind}_enable`,
        read: [`${kind}_enable`, `enable_${kind}`],
        write: `${prefix}_enable`,
      });
    }
    list.push(
      {
        id: 'battery_reserve',
        read: ['battery_reserve', 'battery_reserve_soc', 'battery_pause_soc'],
        write: 'Battery_Reserve',
      },
      {
        id: 'charge_target_soc',
        read: ['charge_target_soc', 'charge_target_soc_1'],
        write: 'Charge_Target_SOC',
      },
      {
        id: 'discharge_target_soc',
        read: ['discharge_target_soc', 'discharge_target_soc_1'],
        write: 'Discharge_Target_SOC',
      }
    );
    return list;
  })()
);

const GIVTCP_BY_ID = new Map(GIVTCP_REGISTERS.map((entry) => [entry.id, entry]));

function givTcpRegister(id) {
  const entry = GIVTCP_BY_ID.get(id);
  if (!entry) throw new Error(`Unknown GivTCP register "${id}"`);
  return entry;
}

/** Read a register, trying every alias the table lists for it. */
function readRegister(result, id) {
  return findKey(result, givTcpRegister(id).read);
}

/** The name a write must send. */
function writeName(id) {
  return givTcpRegister(id).write;
}

/** The key /readData used for an alias list, so casing differences stay visible. */
function findEntry(result, aliases) {
  const keys = Object.keys(result ?? {});
  for (const alias of aliases) {
    const target = String(alias).toLowerCase();
    const hit = keys.find((key) => key.toLowerCase() === target);
    if (hit) return { key: hit, value: result[hit] };
  }
  return null;
}

function batteryOptionsFromGivTcp(result) {
  return {
    reservePercent: clampPercent(readRegister(result, 'battery_reserve'), 4),
    chargeTargetPercent: clampPercent(readRegister(result, 'charge_target_soc'), 100),
    dischargeTargetPercent: clampPercent(
      readRegister(result, 'discharge_target_soc'),
      4
    ),
  };
}

/**
 * Which registers exist in /readData, and under what name.
 *
 * A register found through an alias is present - reporting it missing would be
 * wrong - but its `foundAs` will differ from the name a write sends, which is
 * what the caller needs to know.
 */
function describeGivTcpKeys(result) {
  const found = {};
  const missing = [];

  for (const entry of GIVTCP_REGISTERS) {
    const hit = findEntry(result, entry.read);
    if (hit) {
      found[entry.id] = {
        foundAs: hit.key,
        write: entry.write,
        viaAlias: hit.key.toLowerCase() !== entry.write.toLowerCase(),
        value: hit.value,
      };
    } else {
      missing.push(entry.id);
    }
  }

  const available = Object.keys(result ?? {}).sort();
  return {
    expectedCount: GIVTCP_REGISTERS.length,
    foundCount: Object.keys(found).length,
    found,
    missing,
    availableKeyCount: available.length,
    availableKeys: available.slice(0, 400),
  };
}

function presetsFromGivTcp(result, presetId) {
  const kind = presetId === 'timed-charge' ? 'charge' : 'discharge';
  const slots = [];

  for (const n of [1, 2, 3]) {
    const start = readRegister(result, `${kind}_start_time_slot_${n}`);
    const end = readRegister(result, `${kind}_end_time_slot_${n}`);
    if (start === undefined && end === undefined) continue;
    const percent = num(readRegister(result, `${kind}_target_soc_${n}`));
    slots.push({
      start_time: toHhMm(start),
      end_time: toHhMm(end),
      percent_limit: percent === null || percent === undefined ? 100 : percent,
    });
  }

  return {
    enabled: truthy(readRegister(result, `${kind}_enable`)),
    slots,
  };
}

function createGivTcpSource(settings) {
  const base = String(settings.givtcpUrl ?? '').replace(/\/+$/, '');

  async function fetchReadData() {
    const attempt = async (method) => {
      const response = await fetch(`${base}/readData`, {
        method,
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const error = new Error(`GivTCP returned ${response.status} for /readData`);
        error.status = response.status;
        throw error;
      }
      return response.json();
    };

    try {
      return await attempt('GET');
    } catch (error) {
      // Some GivTCP versions only accept POST here.
      if (error.status === 405) return attempt('POST');
      throw error;
    }
  }

  async function writeRegisters(registers) {
    const response = await fetch(`${base}/writeData`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(registers),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`GivTCP rejected the write (${response.status}).`);
    }
    return response.json().catch(() => ({}));
  }

  return {
    source: 'givtcp',
    async describeKeys() {
      const body = await fetchReadData();
      return describeGivTcpKeys(body?.result ?? body);
    },
    async readBatteryOptions() {
      const body = await fetchReadData();
      return batteryOptionsFromGivTcp(body?.result ?? body);
    },
    async writeBatteryOptions(options) {
      // Same register names the read uses, so a read-back confirms the write.
      await writeRegisters({
        [writeName('battery_reserve')]: clampPercent(options?.reservePercent, 4),
        [writeName('charge_target_soc')]: clampPercent(options?.chargeTargetPercent, 100),
        [writeName('discharge_target_soc')]: clampPercent(options?.dischargeTargetPercent, 4),
      });
      return this.readBatteryOptions();
    },
    async writePreset(presetId, settings) {
      const kind = presetId === 'timed-charge' ? 'charge' : 'discharge';
      const slots = Array.isArray(settings?.slots) ? settings.slots.slice(0, 3) : [];
      const registers = {};

      // Unused slots are written as 00:00-00:00, which is how GivEnergy disables
      // one; leaving the old times behind would keep a phantom slot active.
      for (let index = 0; index < 3; index += 1) {
        const slot = slots[index];
        const n = index + 1;
        registers[writeName(`${kind}_start_time_slot_${n}`)] = slot
          ? toHhMm(slot.start_time)
          : '00:00';
        registers[writeName(`${kind}_end_time_slot_${n}`)] = slot
          ? toHhMm(slot.end_time)
          : '00:00';
        registers[writeName(`${kind}_target_soc_${n}`)] = slot
          ? clampPercent(slot.percent_limit, 100)
          : 4;
      }
      registers[writeName(`${kind}_enable`)] = settings?.enabled ? 1 : 0;

      await writeRegisters(registers);
      return presetsFromGivTcp(registers, presetId);
    },
    async readPresets(presetId) {
      // Same /readData dump the live readings use: no extra inverter traffic.
      const body = await fetchReadData();
      return presetsFromGivTcp(body?.result ?? body, presetId);
    },
    async read() {
      const body = await fetchReadData();
      const result = body?.result ?? body;

      const solarWatts = num(findKey(result, ['solar_power', 'pv_power', 'solarPower'])) ?? 0;
      const gridWatts = num(findKey(result, ['grid_power', 'gridPower'])) ?? 0;
      const loadWatts =
        num(findKey(result, ['load_power', 'home_power', 'consumption_power'])) ?? 0;
      let batteryWatts = num(findKey(result, ['battery_power', 'batteryPower'])) ?? 0;
      const batteryPercent = num(findKey(result, ['battery_percent', 'battery_soc', 'soc'])) ?? 0;

      // GivTCP reports battery power positive while discharging, matching the
      // register it reads. Flip it if your version/build does the opposite.
      if (settings.batterySign === 'positive-charge') batteryWatts = -batteryWatts;

      const todayBlock = findKey(result, ['today']);
      const today = emptyToday();
      if (todayBlock && typeof todayBlock === 'object') {
        today.solar = round(num(todayBlock.solar) ?? 0, 1);
        today.gridImport = round(num(todayBlock.import) ?? 0, 1);
        today.gridExport = round(num(todayBlock.export) ?? 0, 1);
        today.batteryCharge = round(num(todayBlock.charge) ?? 0, 1);
        today.batteryDischarge = round(num(todayBlock.discharge) ?? 0, 1);
        today.consumption = round(num(todayBlock.consumption) ?? 0, 1);
        today.acCharge = round(num(todayBlock.AC_Charge) ?? num(todayBlock.ac_charge) ?? 0, 1);
      }

      const capacityAh = num(findKey(result, ['battery_capacity_ah', 'batteryCapacityAh']));

      return {
        source: 'givtcp',
        serial: findKey(result, ['serial_number', 'invertor_serial', 'serial']) ?? undefined,
        model: findKey(result, ['device_type', 'model']) ?? undefined,
        solarWatts,
        batteryWatts,
        gridWatts,
        loadWatts,
        batteryPercent,
        capacityKWh: capacityAh ? (capacityAh * 51.2) / 1000 : 0,
        today,
        at: new Date(),
        evCharger: undefined,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Source: Modbus 8899 via givenergy-modbus
// ---------------------------------------------------------------------------

function fromModbusSnapshot(snapshot, sampledAt) {
  const layout = snapshot.layout;
  const solar = snapshot.solar ?? {};
  const battery = snapshot.battery ?? {};
  const grid = snapshot.grid ?? {};
  const load = snapshot.load ?? {};
  const inverter = snapshot.inverter ?? {};

  const capacityAh = num(snapshot.identity?.batteryCapacityAh) ?? 0;
  const capacityKWh = capacityAh * (nominalBatteryVoltage(snapshot.model, layout) / 1000);

  const gridImport = num(grid.energy?.importTodayKwh) ?? 0;
  const gridExport = num(grid.energy?.exportTodayKwh) ?? 0;
  const solarToday = num(solar.energyTodayKwh) ?? 0;
  const acCharge = num(inverter.energy?.acChargeTodayKwh) ?? 0;

  // The library leaves this out on AC-coupled models, where the register does
  // not exist; fall back to the same formula the GivEnergy app uses.
  const consumption =
    num(load.energyTodayKwh) ?? Math.max(0, solarToday + gridImport - gridExport - acCharge);

  return {
    source: 'modbus',
    serial: snapshot.identity?.serialNumber,
    model: snapshot.model,
    solarWatts: num(solar.power) ?? 0,
    // The library already uses the contract's signs: + discharge, - charge.
    batteryWatts: num(battery.power) ?? 0,
    // + export, - import.
    gridWatts: num(grid.power) ?? 0,
    loadWatts: num(load.power) ?? 0,
    batteryPercent: num(battery.stateOfCharge) ?? 0,
    capacityKWh,
    today: {
      solar: round(solarToday, 1),
      gridImport: round(gridImport, 1),
      gridExport: round(gridExport, 1),
      batteryCharge: round(num(battery.energy?.chargeTodayKwh) ?? 0, 1),
      batteryDischarge: round(num(battery.energy?.dischargeTodayKwh) ?? 0, 1),
      consumption: round(consumption, 1),
      acCharge: round(acCharge, 1),
    },
    at: sampledAt,
    evCharger: undefined,
  };
}

function createModbusSource(settings) {
  let inverter = null;
  let connecting = null;
  let lastError = null;
  // The library keeps its last snapshot when the socket drops, so getData()
  // alone cannot tell a live reading from a cached one. Track the connection
  // and when the inverter last actually produced data.
  let connected = false;
  let lastDataAt = 0;

  async function connect() {
    let library;
    try {
      library = await import('givenergy-modbus');
    } catch {
      throw new Error(
        'Modbus mode needs the givenergy-modbus package. Run: npm install givenergy-modbus'
      );
    }

    const instance = await library.GivEnergyInverter.connect({
      host: settings.inverterHost,
      port: settings.inverterPort,
      autoReconnect: true,
      pollIntervalMs: Math.max(5, settings.refreshSeconds) * 1000,
    });

    connected = true;
    lastDataAt = Date.now();

    instance.on('data', () => {
      connected = true;
      lastDataAt = Date.now();
      lastError = null;
    });
    instance.on('lost', (error) => {
      connected = false;
      lastError = error instanceof Error ? error : new Error(String(error));
      settings.log?.warn?.(`[energy] inverter connection lost: ${lastError.message}`);
    });
    instance.on('reconnected', () => {
      connected = true;
      lastDataAt = Date.now();
      lastError = null;
    });

    return instance;
  }

  return {
    source: 'modbus',
    async read() {
      if (!inverter) {
        if (!connecting) {
          connecting = connect().then(
            (instance) => {
              inverter = instance;
              connecting = null;
              return instance;
            },
            (error) => {
              connecting = null;
              throw error;
            }
          );
        }
        await connecting;
      }

      if (!connected) {
        throw new Error(
          lastError
            ? `Inverter connection lost: ${lastError.message}`
            : 'Not connected to the inverter yet.'
        );
      }

      const snapshot = inverter.getData();
      if (!snapshot) throw new Error('The inverter has not completed a poll yet.');

      // Stamp the reading with when the inverter produced it, not when we asked,
      // so a cached snapshot ages instead of looking fresh on every read.
      return fromModbusSnapshot(snapshot, new Date(lastDataAt));
    },
    async close() {
      const instance = inverter;
      inverter = null;
      connected = false;
      if (instance) await instance.stop?.();
    },
  };
}

function createSource(settings) {
  if (settings.mode === 'modbus') {
    if (!settings.inverterHost) throw new Error('modbus mode needs inverterHost (the dongle IP).');
    return createModbusSource(settings);
  }
  if (settings.mode === 'givtcp') {
    if (!settings.givtcpUrl) throw new Error('givtcp mode needs givtcpUrl (e.g. http://ip:8099).');
    return createGivTcpSource(settings);
  }
  return createMockSource(settings);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function resolveConfig(config) {
  // Never simulate by default. A service with nothing configured must refuse to
  // start rather than serve invented numbers that look like the real inverter;
  // simulation has to be asked for (--mock, or mode: 'mock').
  const mode =
    config.mode ?? (config.inverterHost ? 'modbus' : config.givtcpUrl ? 'givtcp' : null);
  if (!mode) {
    throw new Error(
      'No inverter configured: set inverterHost (modbus) or givtcpUrl, or pass --mock explicitly for simulated data.'
    );
  }
  const refreshSeconds = clamp(config.refreshSeconds ?? DEFAULT_REFRESH_SECONDS, 2, 3600);

  return {
    port: config.port ?? DEFAULT_PORT,
    host: config.host ?? '0.0.0.0',
    token: config.token ?? '',
    mode,
    inverterHost: config.inverterHost,
    inverterPort: config.inverterPort ?? 8899,
    givtcpUrl: config.givtcpUrl,
    batterySign: config.batterySign ?? 'positive-discharge',
    allowedOrigins: config.allowedOrigins ?? ['*'],
    refreshSeconds,
    // How old a reading may be before it stops counting as live: three refresh
    // intervals, never under a minute, so a single missed poll is not an outage.
    staleAfterSeconds: clamp(
      config.staleAfterSeconds ?? Math.max(60, refreshSeconds * 3),
      1,
      86_400
    ),
    // Pin the inverter: readings from any other serial (a second inverter on the
    // LAN, or a simulated source) are refused instead of shown as yours.
    inverterSerial: config.inverterSerial ? String(config.inverterSerial).trim() : null,
    // Writes change the inverter, so they are off unless the owner asks for them.
    allowWrites: config.allowWrites === true,
    mock: config.mock ?? {},
    log: config.log ?? console,
  };
}

/** Read a JSON request body, tolerating an empty one. */
async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function bearerMatches(header, token) {
  if (!header || !token) return false;
  const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
  if (!match) return false;

  const given = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function applyCors(req, res, allowedOrigins) {
  const origin = req.headers.origin;

  if (allowedOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '600');
}

let cachedView = null;

/** The status page, read once and kept in memory. */
async function viewHtml() {
  if (cachedView === null) {
    cachedView = await nodeFs.readFile(new URL('./energy-view.html', import.meta.url), 'utf8');
  }
  return cachedView;
}

/**
 * A simulated reading must never pass for a real one, so the marker travels
 * with the payload instead of living only in /api/health.
 */
function markedReading(reading, source) {
  return source.source === 'mock' ? { ...reading, mock: true } : reading;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/**
 * Build the server and its state without listening, so tests can drive it.
 */
export function createEnergyServer(config = {}) {
  const settings = resolveConfig(config);
  const token = settings.token || crypto.randomBytes(24).toString('base64url');
  const source = createSource(settings);

  const state = {
    snapshot: null,
    lastOkAt: null,
    lastError: null,
    startedAt: Date.now(),
    reading: null,
    // One sample a minute for a day: enough for a local history view without
    // keeping every 15-second refresh in memory.
    history: [],
  };

  const HISTORY_MAX_SAMPLES = 1440;
  const HISTORY_MIN_GAP_MS = 55_000;

  function recordHistory(reading) {
    if (!reading) return;
    const at = Number(reading.at ?? Date.now());
    const previous = state.history[state.history.length - 1];
    if (previous && at - previous.at < HISTORY_MIN_GAP_MS) return;

    state.history.push({
      at,
      solarWatts: round(num(reading.solarWatts) ?? 0, 0),
      gridWatts: round(num(reading.gridWatts) ?? 0, 0),
      homeWatts: round(num(reading.loadWatts) ?? 0, 0),
      batteryWatts: round(num(reading.batteryWatts ?? reading.batteryPowerWatts) ?? 0, 0),
      batteryPercent: round(num(reading.batteryPercent) ?? 0, 1),
    });

    const cutoff = at - 24 * 60 * 60 * 1000;
    while (state.history.length > HISTORY_MAX_SAMPLES || state.history[0].at < cutoff) {
      state.history.shift();
    }
  }

  let refreshing = null;

  async function refreshNow() {
    if (refreshing) return refreshing;

    refreshing = (async () => {
      try {
        const reading = await source.read();
        const expected = settings.inverterSerial;
        if (expected && String(reading?.serial ?? '').trim() !== expected) {
          throw new Error(
            `reading came from inverter ${reading?.serial || 'unknown'}, not ${expected}`
          );
        }
        state.reading = reading;
        state.snapshot = toContract(reading);
        state.lastOkAt = Date.now();
        state.lastError = null;
        recordHistory(reading);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== state.lastError) {
          settings.log?.warn?.(`[energy] read failed: ${message}`);
        }
        state.lastError = message;
      } finally {
        refreshing = null;
      }

      return state.snapshot;
    })();

    return refreshing;
  }

  /**
   * How old the reading is, from the time the inverter produced it.
   *
   * Deliberately not "when did we last ask": a source that keeps answering with
   * a cached snapshot must still go stale.
   */
  function freshness() {
    if (!state.snapshot) return { ageSeconds: null, stale: true };
    const ageSeconds = Math.max(0, (Date.now() - state.snapshot.timestamp) / 1000);
    return {
      ageSeconds: Math.round(ageSeconds),
      stale: ageSeconds > settings.staleAfterSeconds,
    };
  }

  function health() {
    const { ageSeconds, stale } = freshness();

    return {
      status:
        state.snapshot === null
          ? state.lastError
            ? 'error'
            : 'starting'
          : stale
            ? 'degraded'
            : 'ok',
      source: source.source,
      inverter: {
        serial: state.reading?.serial ?? undefined,
        model: state.reading?.model ?? undefined,
      },
      version: VERSION,
      uptimeSeconds: Math.round((Date.now() - state.startedAt) / 1000),
      lastReadingAt: state.snapshot?.timestamp ?? null,
      ageSeconds,
      stale,
      staleAfterSeconds: settings.staleAfterSeconds,
      lastError: state.lastError,
      mock: source.source === 'mock' || undefined,
    };
  }

  const server = http.createServer(async (req, res) => {
    applyCors(req, res, settings.allowedOrigins);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (pathname === '/') {
      sendJson(res, 200, {
        service: 'helios-command-centre',
        version: VERSION,
        source: source.source,
        endpoints: ['/api/health', '/api/snapshot'],
        view: '/view',
      });
      return;
    }

    if (pathname === '/view') {
      // Static and data-free, so it needs no token: everything it shows it
      // fetches from the API with the Bearer token it was given.
      try {
        const html = await viewHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Cache-Control': 'no-store',
        });
        res.end(html);
      } catch (error) {
        sendJson(res, 500, {
          error: 'energy-view.html is missing next to energy-server.js.',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (!pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'Not found.' });
      return;
    }

    if (!bearerMatches(req.headers.authorization, token)) {
      sendJson(res, 401, { error: 'Unauthorised. Send Authorization: Bearer <token>.' });
      return;
    }

    // Reads only, except the two endpoints that can write the inverter.
    const writesAllowed =
      pathname.startsWith('/api/presets/') || pathname === '/api/battery-options';
    if (req.method !== 'GET' && !writesAllowed) {
      sendJson(res, 405, { error: `Method ${req.method} not allowed.` });
      return;
    }

    if (pathname === '/api/health') {
      sendJson(res, 200, health());
      return;
    }

    if (pathname === '/api/history') {
      const samples = state.history;
      sendJson(res, 200, {
        data: {
          samples,
          count: samples.length,
          from: samples[0]?.at ?? null,
          to: samples[samples.length - 1]?.at ?? null,
        },
        source: source.source,
        mock: source.source === 'mock' || undefined,
      });
      return;
    }

    if (pathname === '/api/givtcp/keys') {
      if (typeof source.describeKeys !== 'function') {
        sendJson(res, 501, {
          error: 'No GivTCP to inspect (settings.energy.givtcpUrl); Modbus exposes far fewer registers.',
        });
        return;
      }
      try {
        sendJson(res, 200, { data: await source.describeKeys(), source: source.source });
      } catch (error) {
        sendJson(res, 502, { error: 'Could not read /readData from GivTCP.', detail: String(error?.message ?? error) });
      }
      return;
    }

    if (pathname === '/api/battery-options') {
      if (req.method === 'GET') {
        if (typeof source.readBatteryOptions !== 'function') {
          sendJson(res, 501, {
            error: 'Battery options need GivTCP (settings.energy.givtcpUrl); the Modbus source supplies live readings only.',
          });
          return;
        }
        try {
          sendJson(res, 200, { data: await source.readBatteryOptions(), source: source.source });
        } catch (error) {
          sendJson(res, 502, { error: 'Could not read battery options from GivTCP.', detail: String(error?.message ?? error) });
        }
        return;
      }

      if (req.method === 'POST') {
        if (!settings.allowWrites) {
          sendJson(res, 403, { error: 'Writes are disabled on this service. Set settings.energy.allowWrites to true to change the inverter.' });
          return;
        }
        const body = await readJsonBody(req);
        try {
          sendJson(res, 200, { data: await source.writeBatteryOptions(body), source: source.source });
        } catch (error) {
          sendJson(res, 502, { error: 'Could not write battery options to GivTCP.', detail: String(error?.message ?? error) });
        }
        return;
      }

      sendJson(res, 405, { error: `Method ${req.method} not allowed.` });
      return;
    }

    if (pathname.startsWith('/api/presets/')) {
      const presetId = pathname.slice('/api/presets/'.length);
      if (!PRESET_IDS.includes(presetId)) {
        sendJson(res, 404, { error: `Unknown preset "${presetId}".` });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendJson(res, 405, { error: `Method ${req.method} not allowed.` });
        return;
      }
      if (typeof source.readPresets !== 'function') {
        sendJson(res, 501, {
          error:
            'This service cannot read schedules from its current source. Preset reads need GivTCP (settings.energy.givtcpUrl); the Modbus source only supplies live readings.',
        });
        return;
      }
      if (req.method === 'POST') {
        if (!settings.allowWrites) {
          sendJson(res, 403, { error: 'Writes are disabled on this service. Set settings.energy.allowWrites to true to change the inverter.' });
          return;
        }
        if (typeof source.writePreset !== 'function') {
          sendJson(res, 501, { error: 'Writing schedules needs GivTCP (settings.energy.givtcpUrl).' });
          return;
        }
        const body = await readJsonBody(req);
        try {
          sendJson(res, 200, { data: await source.writePreset(presetId, body), source: source.source });
        } catch (error) {
          sendJson(res, 502, { error: `Could not write ${presetId} to GivTCP.`, detail: String(error?.message ?? error) });
        }
        return;
      }

      try {
        sendJson(res, 200, { data: await source.readPresets(presetId), source: source.source });
      } catch (error) {
        sendJson(res, 502, {
          error: `Could not read ${presetId} from GivTCP.`,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (pathname === '/api/snapshot') {
      if (!state.snapshot) {
        sendJson(res, 503, {
          error: 'No reading yet. The inverter has not answered since the service started.',
          detail: state.lastError ?? undefined,
        });
        return;
      }

      const { ageSeconds, stale } = freshness();

      if (stale) {
        // Never pass a cached reading off as live. It is still included, so a
        // caller can show "last known" if it wants to, but not as current data.
        sendJson(res, 503, {
          error: `No live reading from the inverter; the last one is ${describeAge(ageSeconds)} old.`,
          detail: state.lastError ?? undefined,
          stale: true,
          ageSeconds,
          lastReading: state.snapshot,
          mock: source.source === 'mock' || undefined,
        });
        return;
      }

      sendJson(res, 200, markedReading({ ...state.snapshot, ageSeconds }, source));
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  });

  return { server, settings, source, state, token, refreshNow, health };
}

/**
 * Start serving. Resolves once the port is listening, before the first reading
 * arrives, so a slow inverter never blocks startup.
 */
export async function startEnergyServer(config = {}) {
  const built = createEnergyServer(config);
  const { server, settings, source, refreshNow } = built;

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(settings.port, settings.host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  // First read immediately, then keep a warm cache for every client.
  void refreshNow();
  const timer = setInterval(() => void refreshNow(), settings.refreshSeconds * 1000);
  timer.unref?.();

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : settings.port;
  const displayHost =
    settings.host === '0.0.0.0' || settings.host === '::' ? 'localhost' : settings.host;

  return {
    ...built,
    mock: source.source === 'mock',
    port,
    url: `http://${displayHost}:${port}`,
    async close() {
      clearInterval(timer);
      await source.close?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const config = {};

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => argv[++index];

    if (arg === '--mock') config.mode = 'mock';
    else if (arg === '--modbus') {
      config.mode = 'modbus';
      config.inverterHost = next();
    } else if (arg === '--givtcp') {
      config.mode = 'givtcp';
      config.givtcpUrl = next();
    } else if (arg === '--port') config.port = Number(next());
    else if (arg === '--host') config.host = next();
    else if (arg === '--token') config.token = next();
    else if (arg === '--refresh') config.refreshSeconds = Number(next());
    else if (arg === '--help' || arg === '-h') config.help = true;
    else if (arg.startsWith('--')) {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }

  return config;
}

function printHelp() {
  console.log(`Helios Command Centre energy service ${VERSION}

  node energy-server.js --mock                     simulated data, no inverter
  node energy-server.js --modbus 192.168.1.50     read the dongle on port 8899
  node energy-server.js --givtcp http://ip:8099   read a GivTCP instance

Options:
  --port <n>       listen port (default ${DEFAULT_PORT})
  --host <addr>    listen address (default 0.0.0.0, so other devices can reach it)
  --token <text>   access token (default: generated and printed once)
  --refresh <s>    seconds between inverter reads (default ${DEFAULT_REFRESH_SECONDS})
`);
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  if (config.help) {
    printHelp();
    return;
  }

  const energy = await startEnergyServer(config);

  console.log(`Helios Command Centre energy service ${VERSION}`);
  console.log(`  mode:   ${energy.settings.mode}${energy.settings.mode === 'mock' ? '  (SIMULATED DATA)' : ''}`);
  console.log(`  url:    ${energy.url}`);
  console.log(`  token:  ${energy.token}`);
  console.log('');
  console.log('In Helios Control: Settings -> Data Source -> Command Centre');
  console.log(`  address: ${energy.url}`);
  console.log(`  token:   ${energy.token}`);
  console.log('');
  console.log('Press Ctrl+C to stop.');

  const shutdown = async () => {
    await energy.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((error) => {
    console.error('Failed to start:', error.message);
    process.exit(1);
  });
}
