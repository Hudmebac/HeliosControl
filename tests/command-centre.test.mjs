/**
 * Command Centre client tests.
 *
 * Runs the real `src/lib/command-centre.ts` against a local mock of the
 * service described in docs/command-centre-contract.md, so the transport,
 * auth, mapping and error paths are exercised without any hardware.
 *
 * The module is loaded by transpiling it in memory, which keeps a single
 * source of truth and needs no build step (`typescript` is already a
 * devDependency).
 *
 * Run: npm test
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** A snapshot matching the contract's example. */
const SNAPSHOT = {
  homeConsumption: { value: 0.42, unit: 'kW' },
  solarGeneration: { value: 1.85, unit: 'kW' },
  battery: {
    value: 76,
    unit: '%',
    percentage: 76,
    rawPowerWatts: -640,
    energyKWh: 7.6,
    capacityKWh: 10.2,
  },
  grid: { value: 0.11, unit: 'kW', flow: 'importing' },
  evCharger: {
    value: 'N/A',
    unit: 'kW',
    status: 'Disconnected',
    rawStatus: 'available',
    sessionKWhDelivered: 0,
  },
  timestamp: 1764777600000,
  rawHomeConsumptionWatts: 420,
  rawSolarPowerWatts: 1850,
  rawGridPowerWatts: -110,
  rawBatteryPowerWattsFromAPI: -640,
  inferredRawBatteryPowerWatts: -620,
  today: {
    solar: 4.21,
    gridImport: 0.83,
    gridExport: 1.44,
    batteryCharge: 2.1,
    batteryDischarge: 1.7,
    consumption: 5.02,
    acCharge: 0,
  },
};

async function loadClient() {
  const sourcePath = path.join(TESTS_DIR, '..', 'src', 'lib', 'command-centre.ts');
  const source = await fs.readFile(sourcePath, 'utf8');

  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: 'command-centre.ts',
  });

  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-test-'));
  const outFile = path.join(outDir, 'command-centre.mjs');
  await fs.writeFile(outFile, outputText);

  return import(pathToFileURL(outFile).href);
}

/**
 * Mock Command Centre.
 *
 * `token` is the token it accepts. `behaviour` lets a test make the service
 * misbehave in a specific way.
 */
function createMockServer({ token = 'good-token', behaviour = 'ok' } = {}) {
  const seen = [];

  const server = http.createServer((req, res) => {
    seen.push({
      url: req.url,
      method: req.method,
      authorization: req.headers.authorization,
    });

    // The contract requires these on every response, including preflight.
    res.setHeader('Access-Control-Allow-Origin', 'http://localhost:3000');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorised' }));
      return;
    }

    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          source: 'modbus',
          inverter: { serial: 'SA1234A567', model: 'hybrid_gen3' },
          version: '1.0.0',
        })
      );
      return;
    }

    if (req.url === '/api/snapshot') {
      if (behaviour === 'stale') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'No live reading from the inverter; the last one is 4 minutes old.',
            detail: 'Inverter connection lost: socket hang up',
            stale: true,
            ageSeconds: 240,
            lastReading: SNAPSHOT,
          })
        );
        return;
      }
      if (behaviour === 'stale-broken') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ stale: true, ageSeconds: 240, lastReading: { hello: 'world' } })
        );
        return;
      }
      if (behaviour === 'html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>Not the service you are looking for</body></html>');
        return;
      }
      if (behaviour === 'wrong-shape') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ hello: 'world' }));
        return;
      }
      if (behaviour === 'server-error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'inverter unreachable' }));
        return;
      }
      if (behaviour === 'no-ev-charger') {
        const { evCharger, ...withoutCharger } = SNAPSHOT;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(withoutCharger));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(SNAPSHOT));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return { server, seen };
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** Find a port nothing is listening on. */
async function freePort() {
  const { server } = createMockServer();
  const port = await listen(server);
  await close(server);
  return port;
}

async function withMock(options, run) {
  const { server, seen } = createMockServer(options);
  const port = await listen(server);
  try {
    await run({ baseUrl: `http://127.0.0.1:${port}`, seen });
  } finally {
    await close(server);
  }
}

test('health reports the service, source and inverter', async () => {
  const client = await loadClient();

  await withMock({}, async ({ baseUrl, seen }) => {
    const health = await client.getCommandCentreHealth({ baseUrl, token: 'good-token' });

    assert.equal(health.status, 'ok');
    assert.equal(health.source, 'modbus');
    assert.equal(health.inverter.serial, 'SA1234A567');
    assert.equal(seen[0].authorization, 'Bearer good-token');
  });
});

test('snapshot is returned and mapped for the dashboard', async () => {
  const client = await loadClient();

  await withMock({}, async ({ baseUrl }) => {
    const snapshot = await client.getCommandCentreSnapshot({ baseUrl, token: 'good-token' });

    assert.equal(snapshot.battery.percentage, 76);
    assert.equal(snapshot.battery.rawPowerWatts, -640);
    assert.equal(snapshot.grid.flow, 'importing');
    assert.equal(snapshot.solarGeneration.value, 1.85);
    assert.equal(snapshot.today.solar, 4.21);
    assert.equal(snapshot.evCharger.status, 'Disconnected');
  });
});

test('a missing EV charger is filled in so the UI shape stays stable', async () => {
  const client = await loadClient();

  await withMock({ behaviour: 'no-ev-charger' }, async ({ baseUrl }) => {
    const snapshot = await client.getCommandCentreSnapshot({ baseUrl, token: 'good-token' });

    assert.equal(snapshot.evCharger.value, 'N/A');
    assert.equal(snapshot.evCharger.rawStatus, 'unavailable');
    assert.equal(snapshot.battery.percentage, 76);
  });
});

test('a wrong token is reported as an auth failure', async () => {
  const client = await loadClient();

  await withMock({ token: 'good-token' }, async ({ baseUrl }) => {
    await assert.rejects(
      () => client.getCommandCentreSnapshot({ baseUrl, token: 'wrong-token' }),
      (error) => {
        assert.equal(error.name, 'CommandCentreError');
        assert.match(error.message, /rejected the access token/i);
        return true;
      }
    );
  });
});

test('an unreachable service is reported clearly', async () => {
  const client = await loadClient();
  const port = await freePort();

  await assert.rejects(
    () => client.getCommandCentreSnapshot({ baseUrl: `http://127.0.0.1:${port}`, token: 'anything' }),
    (error) => {
      assert.equal(error.name, 'CommandCentreError');
      assert.match(error.message, /Could not reach Command Centre/i);
      return true;
    }
  );
});

test('a different service answering is not mistaken for a snapshot', async () => {
  const client = await loadClient();

  await withMock({ behaviour: 'html' }, async ({ baseUrl }) => {
    await assert.rejects(
      () => client.getCommandCentreSnapshot({ baseUrl, token: 'good-token' }),
      /not valid JSON/i
    );
  });
});

test('valid JSON that is not a snapshot is rejected', async () => {
  const client = await loadClient();

  await withMock({ behaviour: 'wrong-shape' }, async ({ baseUrl }) => {
    await assert.rejects(
      () => client.getCommandCentreSnapshot({ baseUrl, token: 'good-token' }),
      /not with a live snapshot/i
    );
  });
});

test('a server error surfaces the status and detail', async () => {
  const client = await loadClient();

  await withMock({ behaviour: 'server-error' }, async ({ baseUrl }) => {
    await assert.rejects(
      () => client.getCommandCentreSnapshot({ baseUrl, token: 'good-token' }),
      /returned 500 for .*\/api\/snapshot: inverter unreachable/i
    );
  });
});

test('a 404 names the URL it asked for and what to check', async () => {
  const client = await loadClient();

  await withMock({}, async ({ baseUrl }) => {
    await assert.rejects(
      () => client.getLocalPreset({ baseUrl, token: 'good-token' }, 'timed-charge'),
      (error) => {
        assert.match(error.message, /returned 404 for .*\/api\/presets\/timed-charge/i);
        assert.match(error.message, /predate|already include \/api/i);
        return true;
      }
    );
  });
});

test('a stale reading comes back as data marked stale, not as an error', async () => {
  const client = await loadClient();

  await withMock({ behaviour: 'stale' }, async ({ baseUrl }) => {
    const data = await client.getCommandCentreSnapshot({ baseUrl, token: 'good-token' });

    assert.equal(data.battery.percentage, 76);
    assert.equal(data.grid.flow, 'importing');
    assert.match(data.stale.message, /No live reading from the inverter/i);
    assert.match(data.stale.message, /4 minutes old/i);
    assert.equal(data.stale.cause, 'Inverter connection lost: socket hang up');

    // The reading keeps the time the inverter produced it, not the time it was
    // served, so the banner can say how old it is.
    assert.equal(data.timestamp, SNAPSHOT.timestamp);
  });
});

test('a 503 without a usable reading is still an error', async () => {
  const client = await loadClient();

  await withMock({ behaviour: 'stale-broken' }, async ({ baseUrl }) => {
    await assert.rejects(
      () => client.getCommandCentreSnapshot({ baseUrl, token: 'good-token' }),
      /returned 503/i
    );
  });
});

test('trailing slashes and whitespace are tolerated in the address', async () => {
  const client = await loadClient();

  assert.equal(client.normaliseBaseUrl('  http://192.168.1.10:8080///  '), 'http://192.168.1.10:8080');
  assert.equal(client.isCommandCentreConfigured({ baseUrl: '  ', token: '' }), false);
  assert.equal(client.isCommandCentreConfigured({ baseUrl: 'http://pc:8080', token: '' }), true);

  await withMock({}, async ({ baseUrl }) => {
    const health = await client.getCommandCentreHealth({ baseUrl: `${baseUrl}/`, token: 'good-token' });
    assert.equal(health.status, 'ok');
  });
});
