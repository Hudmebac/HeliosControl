/**
 * Self-test for energy-server.js.
 *
 * Starts the real service in mock mode and drives it with Helios Control's real
 * client (src/lib/command-centre.ts), so a pass means the two halves agree.
 *
 * Run: node --test tools/command-centre-server/energy-server.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

import { startEnergyServer, createEnergyServer } from './energy-server.js';


const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Load Helios Control's client without a build step. */
async function loadClient() {
  const sourcePath = path.join(HERE, '..', '..', 'src', 'lib', 'command-centre.ts');
  const source = await fs.readFile(sourcePath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: 'command-centre.ts',
  });
  const outFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ccs-')), 'client.mjs');
  await fs.writeFile(outFile, outputText);
  return import(pathToFileURL(outFile).href);
}

const TOKEN = 'self-test-token';

/**
 * Fixed numbers make the mapping assertions exact. They are also physically
 * consistent, so the balance test covers the derivation: grid is omitted and
 * must come out as solar + battery - load.
 */
const FIXED_MOCK = {
  fixed: true,
  batteryPercent: 76,
  solarPower: 1850,
  loadPower: 2500,
  batteryPower: -640,
  capacityKWh: 10.2,
};

async function withServer(run) {
  const energy = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    mode: 'mock',
    mock: FIXED_MOCK,
    refreshSeconds: 2,
    log: { warn() {}, log() {} },
  });

  // Wait for the first reading to land.
  for (let attempt = 0; attempt < 50 && !energy.state.snapshot; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  try {
    await run(energy);
  } finally {
    await energy.close();
  }
}

test('health answers and reports the source', async () => {
  const client = await loadClient();

  await withServer(async ({ url }) => {
    const health = await client.getCommandCentreHealth({ baseUrl: url, token: TOKEN });
    assert.equal(health.status, 'ok');
    assert.equal(health.source, 'mock');
    assert.equal(health.version, '1.0.0');
  });
});

test('the snapshot passes the client and maps to the contract exactly', async () => {
  const client = await loadClient();

  await withServer(async ({ url }) => {
    const data = await client.getCommandCentreSnapshot({ baseUrl: url, token: TOKEN });

    assert.equal(data.battery.percentage, 76);
    assert.equal(data.battery.rawPowerWatts, -640);
    assert.equal(data.battery.capacityKWh, 10.2);
    assert.equal(data.battery.energyKWh, 7.8);

    assert.equal(data.solarGeneration.value, 1.85);
    assert.equal(data.homeConsumption.value, 2.5);

    // 1850 W solar, 640 W charging, 2500 W load => 1290 W imported.
    // Negative means importing, and the display value is positive kW.
    assert.equal(data.rawGridPowerWatts, -1290);
    assert.equal(data.grid.value, 1.29);
    assert.equal(data.grid.flow, 'importing');

    assert.equal(data.evCharger.status, 'Disconnected');
    assert.equal(typeof data.timestamp, 'number');
  });
});

test('the simulated house balances: load = solar + battery - grid', async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/api/snapshot`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const data = await response.json();

    const residual =
      data.rawHomeConsumptionWatts -
      (data.rawSolarPowerWatts + data.rawBatteryPowerWattsFromAPI - data.rawGridPowerWatts);
    assert.ok(Math.abs(residual) <= 1, `energy balance off by ${residual} W`);
  });
});

test('a wrong token is rejected with 401', async () => {
  const client = await loadClient();

  await withServer(async ({ url }) => {
    await assert.rejects(
      () => client.getCommandCentreSnapshot({ baseUrl: url, token: 'not-the-token' }),
      /rejected the access token/i
    );
  });
});

test('a missing token is rejected too', async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/api/snapshot`);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('content-type'), /application\/json/);
  });
});

test('an unreachable service is reported clearly', async () => {
  const client = await loadClient();
  const energy = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    mode: 'mock',
    mock: FIXED_MOCK,
    log: { warn() {}, log() {} },
  });
  const { url } = energy;
  await energy.close();

  await assert.rejects(
    () => client.getCommandCentreSnapshot({ baseUrl: url, token: TOKEN }),
    /Could not reach Command Centre/i
  );
});

test('CORS preflight is answered for the browser', async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/api/snapshot`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.match(response.headers.get('access-control-allow-headers'), /authorization/i);
  });
});

test('readings are never cached by the browser', async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/api/health`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
});

test('unknown paths and methods are rejected', async () => {
  await withServer(async ({ url }) => {
    const auth = { Authorization: `Bearer ${TOKEN}` };

    assert.equal((await fetch(`${url}/api/nope`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${url}/api/snapshot`, { method: 'POST', headers: auth })).status, 405);

    const root = await fetch(url);
    assert.equal(root.status, 200);
    assert.equal((await root.json()).service, 'helios-command-centre');
  });
});

test('a disallowed origin gets no CORS grant', async () => {
  const energy = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    mode: 'mock',
    mock: FIXED_MOCK,
    allowedOrigins: ['https://helios.example.com'],
    log: { warn() {}, log() {} },
  });

  try {
    const allowed = await fetch(`${energy.url}/api/health`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'https://helios.example.com' },
    });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://helios.example.com');

    const denied = await fetch(`${energy.url}/api/health`, {
      headers: { Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example.com' },
    });
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  } finally {
    await energy.close();
  }
});

// ---------------------------------------------------------------------------
// Staleness: a dropped inverter connection must not read as live
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in for GivTCP, so the read path can succeed and then fail. */
function startFakeGivTcp() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        Success: true,
        result: {
          Power: {
            Power: {
              solar_power: 1850,
              grid_power: -110,
              load_power: 420,
              battery_power: -640,
              battery_percent: 76,
            },
          },
          Today: {
            solar: 4.2,
            import: 0.8,
            export: 1.4,
            charge: 2.1,
            discharge: 1.7,
            consumption: 5.0,
            AC_Charge: 0,
          },
        },
      })
    );
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: server.address().port })
    );
  });
}

test('a lost inverter connection is reported as stale, not served as live', async () => {
  const fake = await startFakeGivTcp();
  const energy = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    mode: 'givtcp',
    givtcpUrl: `http://127.0.0.1:${fake.port}`,
    refreshSeconds: 2,
    staleAfterSeconds: 3,
    log: { warn() {}, log() {} },
  });

  const get = (path) =>
    fetch(`${energy.url}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } });

  try {
    for (let attempt = 0; attempt < 100 && !energy.state.snapshot; attempt++) await sleep(20);
    assert.ok(energy.state.snapshot, 'the first reading never arrived');

    // While the inverter answers, the reading is live.
    const freshResponse = await get('/api/snapshot');
    assert.equal(freshResponse.status, 200);
    const fresh = await freshResponse.json();
    assert.equal(fresh.battery.percentage, 76);
    assert.equal(fresh.grid.flow, 'importing');
    assert.ok(fresh.ageSeconds < 3);

    const healthy = await (await get('/api/health')).json();
    assert.equal(healthy.status, 'ok');
    assert.equal(healthy.stale, false);

    // The inverter goes away: the next reads fail, but the old snapshot remains.
    await new Promise((resolve) => fake.server.close(resolve));
    await sleep(4200);

    const health = await (await get('/api/health')).json();
    assert.equal(health.status, 'degraded');
    assert.equal(health.stale, true);
    assert.ok(health.ageSeconds >= 3, `ageSeconds was ${health.ageSeconds}`);
    assert.match(health.lastError, /fetch failed|ECONNREFUSED/i);

    // The reading is no longer served as live, and it is still labelled as old.
    const staleResponse = await get('/api/snapshot');
    assert.equal(staleResponse.status, 503);
    const stale = await staleResponse.json();
    assert.equal(stale.stale, true);
    assert.match(stale.error, /No live reading/i);
    assert.equal(stale.lastReading.battery.percentage, 76);
    assert.ok(Date.now() - stale.lastReading.timestamp > 3000);

    // Serving it twice does not re-stamp it as fresh.
    const again = await (await get('/api/snapshot')).json();
    assert.equal(again.lastReading.timestamp, stale.lastReading.timestamp);
  } finally {
    await energy.close();
  }
});

test('the built-in view is served without a token and carries no data', async () => {
  await withServer(async (energy) => {
    const response = await fetch(energy.url + '/view');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(response.headers.get('cache-control'), 'no-store');

    const body = await response.text();
    assert.match(body, /Helios Energy/);
    // Nothing secret rides along with the page, and it is the static file
    // rather than a rendering of the current reading.
    assert.ok(!body.includes(TOKEN), 'the page must not embed the token');
    const again = await (await fetch(energy.url + '/view')).text();
    assert.equal(again, body, 'the page must be static');

    // The data it draws from is still guarded.
    const snapshot = await fetch(energy.url + '/api/snapshot');
    assert.equal(snapshot.status, 401);
  });
});

test('a simulated reading is marked so no client can present it as live', async () => {
  const service = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: 'mock-token',
    mode: 'mock',
    refreshSeconds: 2,
  });
  try {
    let snapshot = null;
    for (let attempt = 0; attempt < 60 && !snapshot; attempt++) {
      const response = await fetch(`${service.url}/api/snapshot`, {
        headers: { authorization: 'Bearer mock-token' },
      });
      if (response.ok) snapshot = await response.json();
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(snapshot, 'the mock source should produce a reading');
    assert.equal(snapshot.mock, true, 'a simulated reading must be marked in the payload');
    assert.equal(service.mock, true, 'the service must report that it is simulated');

    const health = await (
      await fetch(`${service.url}/api/health`, { headers: { authorization: 'Bearer mock-token' } })
    ).json();
    assert.equal(health.mock, true);
  } finally {
    await service.close();
  }
});

test('a service with no inverter refuses to start instead of simulating', () => {
  assert.throws(() => createEnergyServer({ token: 'x' }), /No inverter configured/);
});

test('readings from a different inverter are refused when a serial is pinned', async () => {
  const service = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: 'pinned-token',
    mode: 'mock',
    inverterSerial: 'FA2411G150',
    refreshSeconds: 2,
    log: { warn() {}, log() {} },
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const snapshot = await fetch(`${service.url}/api/snapshot`, {
      headers: { authorization: 'Bearer pinned-token' },
    });
    assert.equal(snapshot.status, 503, 'no reading should be served from the wrong inverter');

    const health = await (
      await fetch(`${service.url}/api/health`, { headers: { authorization: 'Bearer pinned-token' } })
    ).json();
    assert.match(String(health.lastError), /not FA2411G150/);
  } finally {
    await service.close();
  }
});

test('schedules are served from GivTCP, in the shape the cloud uses', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        result: {
          Charge_start_time_slot_1: '00:30:00',
          Charge_end_time_slot_1: '04:30:00',
          Charge_target_soc_1: 100,
          Charge_start_time_slot_2: '13:00',
          Charge_end_time_slot_2: '14:00',
          Charge_target_soc_2: 80,
          Charge_enable: true,
          Discharge_start_time_slot_1: '16:00',
          Discharge_end_time_slot_1: '19:00',
          Discharge_target_soc_1: 20,
          Disable_Discharge: false,
        },
      })
    );
  });
  const port = await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  );

  const energy = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    mode: 'givtcp',
    givtcpUrl: `http://127.0.0.1:${port}`,
    refreshSeconds: 60,
    log: { warn() {}, log() {} },
  });

  const get = (path) =>
    fetch(`${energy.url}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } });

  try {
    const charge = await (await get('/api/presets/timed-charge')).json();
    assert.deepEqual(charge.data, {
      enabled: true,
      slots: [
        { start_time: '00:30', end_time: '04:30', percent_limit: 100 },
        { start_time: '13:00', end_time: '14:00', percent_limit: 80 },
      ],
    });
    assert.equal(charge.source, 'givtcp');

    // Timed export is the discharge register set, which is how GivEnergy models it.
    const exported = await (await get('/api/presets/timed-export')).json();
    assert.deepEqual(exported.data.slots, [
      { start_time: '16:00', end_time: '19:00', percent_limit: 20 },
    ]);

    const unknown = await get('/api/presets/battery-options');
    assert.equal(unknown.status, 404);
  } finally {
    await energy.close();
    server.close();
  }
});

test('a service without GivTCP says schedules cannot be read, and does not invent them', async () => {
  const energy = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    mode: 'mock',
    refreshSeconds: 60,
    log: { warn() {}, log() {} },
  });
  try {
    const response = await fetch(`${energy.url}/api/presets/timed-charge`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 501);
    const body = await response.json();
    assert.match(body.error, /GivTCP/);
  } finally {
    await energy.close();
  }
});

test('battery options are read from GivTCP and writes are refused until enabled', async () => {
  const written = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        written.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        result: {
          Battery_Reserve: 8,
          Charge_Target_SOC: 95,
          Discharge_Target_SOC: 10,
        },
      })
    );
  });
  const port = await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  );

  const make = (allowWrites) =>
    startEnergyServer({
      port: 0,
      host: '127.0.0.1',
      token: TOKEN,
      mode: 'givtcp',
      givtcpUrl: `http://127.0.0.1:${port}`,
      refreshSeconds: 60,
      allowWrites,
      log: { warn() {}, log() {} },
    });

  const locked = await make(false);
  const unlocked = await make(true);

  const call = (energy, path, init) =>
    fetch(`${energy.url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });

  try {
    const read = await (await call(locked, '/api/battery-options')).json();
    assert.deepEqual(read.data, {
      reservePercent: 8,
      chargeTargetPercent: 95,
      dischargeTargetPercent: 10,
    });

    // Reading is safe; writing is not, and is off by default.
    const refused = await call(locked, '/api/battery-options', {
      method: 'POST',
      body: JSON.stringify({ reservePercent: 20 }),
    });
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).error, /allowWrites/);

    const refusedPreset = await call(locked, '/api/presets/timed-charge', {
      method: 'POST',
      body: JSON.stringify({ enabled: true, slots: [] }),
    });
    assert.equal(refusedPreset.status, 403);

    // Enabled: the write goes to GivTCP as registers, and unused slots are cleared.
    const wrote = await call(unlocked, '/api/presets/timed-charge', {
      method: 'POST',
      body: JSON.stringify({
        enabled: true,
        slots: [{ start_time: '00:30', end_time: '04:30', percent_limit: 90 }],
      }),
    });
    assert.equal(wrote.status, 200);
    assert.deepEqual(written[0], {
      Charge_start_time_slot_1: '00:30',
      Charge_end_time_slot_1: '04:30',
      Charge_target_soc_1: 90,
      Charge_start_time_slot_2: '00:00',
      Charge_end_time_slot_2: '00:00',
      Charge_target_soc_2: 4,
      Charge_start_time_slot_3: '00:00',
      Charge_end_time_slot_3: '00:00',
      Charge_target_soc_3: 4,
      Charge_enable: 1,
    });
  } finally {
    await locked.close();
    await unlocked.close();
    server.close();
  }
});

test('the key report names every register the local code relies on', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        result: {
          // Deliberately the wrong case for one key: reads cope, writes would not.
          charge_start_time_slot_1: '00:30',
          Charge_end_time_slot_1: '04:30',
          // GivTCP sometimes only exposes the alias: still found, not missing.
          battery_pause_soc: 12,
          Solar_Power: 1200,
        },
      })
    );
  });
  const port = await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  );
  const energy = await startEnergyServer({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    mode: 'givtcp',
    givtcpUrl: `http://127.0.0.1:${port}`,
    refreshSeconds: 60,
    log: { warn() {}, log() {} },
  });

  try {
    const response = await fetch(`${energy.url}/api/givtcp/keys`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(response.status, 200);
    const { data } = await response.json();

    assert.equal(data.expectedCount, 23);
    assert.equal(data.foundCount, 3);
    // An alias counts as found: reads use it, and the write name is reported next to it.
    assert.equal(data.found.battery_reserve.foundAs, 'battery_pause_soc');
    assert.equal(data.found.battery_reserve.write, 'Battery_Reserve');
    assert.equal(data.found.battery_reserve.viaAlias, true);
    assert.equal(data.found.battery_reserve.value, 12);
    // Case difference is reported, not hidden by the case-insensitive read.
    assert.equal(data.found.charge_start_time_slot_1.foundAs, 'charge_start_time_slot_1');
    assert.equal(data.found.charge_start_time_slot_1.viaAlias, false);
    assert.ok(!data.missing.includes('battery_reserve'));
    assert.ok(data.missing.includes('discharge_target_soc'));
    assert.ok(data.missing.includes('charge_target_soc'));
    assert.ok(data.availableKeys.includes('Solar_Power'));
  } finally {
    await energy.close();
    server.close();
  }
});
