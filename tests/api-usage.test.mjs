/**
 * GivEnergy API usage accounting.
 *
 * The tally itself lives on the app server (`api-usage-store.ts`) and is
 * counted at the proxy, so every device sees the same number. These tests
 * cover the counting, grouping, persistence and rollover rules.
 *
 * The modules are transpiled in memory, the same way the Command Centre tests
 * do it, so there is one source of truth and no build step.
 *
 * Run: npm test
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const LIB_DIR = path.join(TESTS_DIR, '..', 'src', 'lib');

async function transpile(dir, name) {
  const source = await fs.readFile(path.join(LIB_DIR, `${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  // Extensionless imports (relative or aliased) need one once they are .mjs files.
  const patched = outputText
    .replace(/from ['"]@\/lib\/([\w-]+)['"]/g, 'from "./$1.mjs"')
    .replace(/from ['"]\.\/([\w-]+)['"]/g, 'from "./$1.mjs"');
  const target = path.join(dir, `${name}.mjs`);
  await fs.writeFile(target, patched);
  return target;
}

let modulesPromise;
function loadModules() {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helios-usage-'));
      const core = await transpile(dir, 'api-usage-core');
      const store = await transpile(dir, 'api-usage-store');
      const sameOrigin = await transpile(dir, 'same-origin');
      return {
        core: await import(pathToFileURL(core).href),
        store: await import(pathToFileURL(store).href),
        sameOrigin: await import(pathToFileURL(sameOrigin).href),
      };
    })();
  }
  return modulesPromise;
}

async function tempFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helios-usage-file-'));
  return path.join(dir, 'api-usage.json');
}

test('every call is counted on one shared tally', async () => {
  const { store } = await loadModules();
  const tally = store.createUsageStore({ file: await tempFile() });

  await tally.record('live');
  await tally.record('live');
  await tally.record('history');

  const snapshot = await tally.snapshot();
  assert.equal(snapshot.total, 3);
  assert.equal(snapshot.today, 3);
  assert.equal(snapshot.groups.live, 2);
  assert.equal(snapshot.groups.history, 1);
  assert.equal(snapshot.remaining, 9_997);
});

test('a second device reads the same numbers', async () => {
  const { store } = await loadModules();
  const file = await tempFile();

  const laptop = store.createUsageStore({ file });
  await laptop.record('live');
  await laptop.record('commands');

  // A different browser does not get its own counter: it reads the same file.
  const phone = store.createUsageStore({ file });
  const snapshot = await phone.snapshot();

  assert.equal(snapshot.total, 2);
  assert.equal(snapshot.groups.commands, 1);
});

test('a restart keeps the month and its counters', async () => {
  const { store } = await loadModules();
  const file = await tempFile();
  const clock = () => new Date('2026-12-03T12:00:00Z');

  const before = store.createUsageStore({ file, now: clock });
  await before.record('live');
  await before.setBudget(4_000);
  // Wait for the queued write, the way a shutdown eventually would.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const after = store.createUsageStore({ file, now: clock });
  const snapshot = await after.snapshot();
  assert.equal(snapshot.total, 1);
  assert.equal(snapshot.month, '2026-12');
  assert.equal(snapshot.budget, 4_000);
});

test('a new month starts from zero but keeps the allowance', async () => {
  const { store } = await loadModules();
  const file = await tempFile();

  const december = store.createUsageStore({ file, now: () => new Date('2026-12-03T12:00:00Z') });
  await december.record('live');
  await december.record('live');
  await december.setBudget(6_000);
  await new Promise((resolve) => setTimeout(resolve, 50));

  const january = store.createUsageStore({ file, now: () => new Date('2027-01-02T12:00:00Z') });
  const snapshot = await january.snapshot();
  assert.equal(snapshot.total, 0);
  assert.equal(snapshot.month, '2027-01');
  assert.equal(snapshot.budget, 6_000);
});

test('the allowance is clamped and reports exhaustion', async () => {
  const { store } = await loadModules();
  const tally = store.createUsageStore({ file: await tempFile() });

  assert.equal((await tally.setBudget(10)).budget, 500);
  assert.equal((await tally.setBudget(999_999)).budget, 100_000);
  assert.equal((await tally.setBudget(Number.NaN)).budget, 10_000);

  await tally.setBudget(500);
  for (let i = 0; i < 3; i += 1) await tally.record('live');
  const snapshot = await tally.snapshot();
  assert.equal(snapshot.exhausted, false);
  assert.equal(snapshot.percentUsed, (3 / 500) * 100);
});

test('a reset clears the counters but not the allowance', async () => {
  const { store } = await loadModules();
  const tally = store.createUsageStore({ file: await tempFile() });

  await tally.setBudget(5_000);
  await tally.record('live');
  const snapshot = await tally.reset();
  assert.equal(snapshot.total, 0);
  assert.equal(snapshot.budget, 5_000);
});

test('the allowance blocks reads but never commands', async () => {
  const { core } = await loadModules();

  assert.equal(core.isReadOnlyCall('inverter/SA1/system-data/latest', 'GET'), true);
  assert.equal(core.isReadOnlyCall('ev-charger/abc/status', 'GET'), true);
  // Energy flows are a POST, but they are a read.
  assert.equal(core.isReadOnlyCall('inverter/SA1/energy-flows', 'POST'), true);

  // Being unable to stop a charge to save allowance would be the wrong trade.
  assert.equal(core.isReadOnlyCall('inverter/SA1/presets/1', 'POST'), false);
  assert.equal(core.isReadOnlyCall('inverter/SA1/settings/24/write', 'POST'), false);
  assert.equal(core.isReadOnlyCall('ev-charger/abc/commands/charge-now', 'POST'), false);
});

const USAGE_URL = 'http://helios.local/api/api-usage';

function usagePost(headers) {
  return new Request(USAGE_URL, { method: 'POST', headers });
}

/** Node's Request carries no Host header outside a server, so the Origin
 *  fallback is exercised with the headers a real server would see. */
function usagePostWithHost(entries) {
  return { headers: new Headers(entries) };
}

test('the usage endpoint only accepts writes from this app', async () => {
  const { sameOrigin } = await loadModules();
  const check = sameOrigin.isSameOriginRequest;

  assert.equal(check(usagePost({ 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(check(usagePost({ 'sec-fetch-site': 'same-site' })), false);
  assert.equal(check(usagePost({ 'sec-fetch-site': 'cross-site' })), false);
  // 'none' means the user navigated there directly; never a same-origin write.
  assert.equal(check(usagePost({ 'sec-fetch-site': 'none' })), false);

  // Browsers without fetch metadata: Origin must match Host.
  assert.equal(
    check(usagePostWithHost({ origin: 'http://helios.local', host: 'helios.local' })),
    true
  );
  assert.equal(
    check(usagePostWithHost({ origin: 'https://evil.example', host: 'helios.local' })),
    false
  );
  // Different port is a different origin.
  assert.equal(
    check(usagePostWithHost({ origin: 'http://helios.local:8080', host: 'helios.local' })),
    false
  );
  // No Origin at all: a form or a non-browser client. Refuse.
  assert.equal(check(usagePostWithHost({ host: 'helios.local' })), false);
  assert.equal(check(usagePost({})), false);
  assert.equal(
    check(usagePostWithHost({ origin: 'not a url', host: 'helios.local' })),
    false
  );
  // Sec-Fetch-Site wins over a mismatched Origin: the browser is authoritative.
  assert.equal(
    check(usagePostWithHost({ 'sec-fetch-site': 'cross-site', origin: 'http://helios.local', host: 'helios.local' })),
    false
  );
});

test('endpoints are grouped the way Settings reports them', async () => {
  const { core } = await loadModules();

  assert.equal(core.classifyEndpoint('/inverter/SA1/system-data/latest'), 'live');
  assert.equal(core.classifyEndpoint('/inverter/SA1/meter-data/latest'), 'live');
  assert.equal(core.classifyEndpoint('/ev-charger/abc/status'), 'live');
  assert.equal(core.classifyEndpoint('/communication-device'), 'devices');
  assert.equal(core.classifyEndpoint('/ev-charger'), 'devices');
  assert.equal(core.classifyEndpoint('/account'), 'account');

  // The proxy forwards a slug with no leading slash.
  assert.equal(core.classifyEndpoint('account'), 'account');
  assert.equal(core.classifyEndpoint('communication-device'), 'devices');
  assert.equal(core.classifyEndpoint('ev-charger'), 'devices');
  // Energy flows are a POST, but they are a read.
  assert.equal(core.classifyEndpoint('/inverter/SA1/energy-flows', 'POST'), 'history');
  assert.equal(core.classifyEndpoint('/ev-charger/abc/charging-sessions'), 'history');
  assert.equal(core.classifyEndpoint('/ev-charger/abc'), 'ev-charger');
  // Commands are counted, never grouped as reads.
  assert.equal(core.classifyEndpoint('/inverter/SA1/presets/1', 'POST'), 'commands');
  assert.equal(core.classifyEndpoint('/inverter/SA1/settings/24/write', 'POST'), 'commands');
});
