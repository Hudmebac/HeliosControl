/**
 * Tariff and cost-ledger tests.
 *
 * The modules are transpiled in memory, so the numbers are worked out by the
 * same code the page runs rather than by a copy of it.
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadModules() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'helios-tariff-'));
  for (const name of ['tariff', 'cost-ledger']) {
    const source = await fs.readFile(path.join(ROOT, 'src', 'lib', `${name}.ts`), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    // The imports are extension-less in TypeScript; node needs the extension.
    const fixed = outputText.replace(/from "\.\/tariff"/g, 'from "./tariff.mjs"');
    await fs.writeFile(path.join(dir, `${name}.mjs`), fixed, 'utf8');
  }
  const tariff = await import(pathToFileURL(path.join(dir, 'tariff.mjs')).href);
  const ledger = await import(pathToFileURL(path.join(dir, 'cost-ledger.mjs')).href);
  return { tariff, ledger };
}

const { tariff, ledger } = await loadModules();

const COSY = {
  periods: [
    { id: 'cheap', label: 'Cheap', start: '04:30', end: '00:30', ratePence: 8.5 },
    { id: 'peak', label: 'Peak', start: '00:30', end: '04:30', ratePence: 28.96 },
  ],
  standingChargePence: 60,
  exportRatePence: 15,
};

function at(hhmm) {
  const [hours, minutes] = hhmm.split(':').map(Number);
  return new Date(2026, 11, 3, hours, minutes, 0, 0);
}

test('a period that wraps midnight covers the small hours', () => {
  assert.equal(tariff.periodAt(COSY.periods, at('01:00')).id, 'peak');
  assert.equal(tariff.periodAt(COSY.periods, at('05:00')).id, 'cheap');
  assert.equal(tariff.periodAt(COSY.periods, at('23:59')).id, 'cheap');
  assert.equal(tariff.periodAt(COSY.periods, at('00:30')).id, 'peak');
});

test('periods must cover the day without gaps or overlaps', () => {
  assert.deepEqual(tariff.validatePeriods(COSY.periods), []);

  const gap = tariff.validatePeriods([
    { id: 'a', label: 'A', start: '00:00', end: '06:00', ratePence: 10 },
    { id: 'b', label: 'B', start: '07:00', end: '00:00', ratePence: 20 },
  ]);
  assert.ok(gap.some((problem) => /No rate covers 06:00 to 07:00/.test(problem)));

  const overlap = tariff.validatePeriods([
    { id: 'a', label: 'A', start: '00:00', end: '12:00', ratePence: 10 },
    { id: 'b', label: 'B', start: '11:00', end: '00:00', ratePence: 20 },
  ]);
  assert.ok(overlap.some((problem) => /overlap/.test(problem)));

  // A single whole-day band is valid, but not alongside others.
  assert.deepEqual(
    tariff.validatePeriods([
      { id: 'flat', label: 'Flat', start: '00:00', end: '00:00', ratePence: 24 },
    ]),
    []
  );
});

test('cost is import at each rate, plus standing, less export credit', () => {
  const summary = tariff.summariseCost(COSY, { cheap: 10, peak: 2 }, 4);
  assert.equal(summary.importKwh, 12);
  assert.equal(summary.importPence, 10 * 8.5 + 2 * 28.96);
  assert.equal(summary.standingPence, 60);
  assert.equal(summary.exportCreditPence, 60);
  assert.equal(summary.totalPence, 85 + 57.92 + 60 - 60);
  assert.equal(tariff.formatMoney(summary.totalPence), '£1.43');
});

test('the ledger counts only energy that arrived, in the period it arrived', () => {
  let state = ledger.emptyLedger('2026-12-03');

  // First reading is a baseline: it prices nothing, it just starts the meter.
  state = ledger.applyReading(state, { at: at('05:00').getTime(), gridImportKwh: 1 }, COSY);
  assert.deepEqual(state.importKwhByPeriod, {});
  assert.ok(state.startedAt);

  // 0.5 kWh more at 05:10, inside the cheap period.
  state = ledger.applyReading(
    state,
    { at: at('05:10').getTime(), gridImportKwh: 1.5, gridExportKwh: 0.2 },
    COSY
  );
  assert.equal(state.importKwhByPeriod.cheap, 0.5);
  assert.equal(state.exportKwh, 0.2);

  // 1 kWh more at 01:00, inside the peak period.
  state = ledger.applyReading(
    state,
    { at: at('01:00').getTime(), gridImportKwh: 2.5, gridExportKwh: 0.2 },
    COSY
  );
  assert.equal(state.importKwhByPeriod.peak, 1);
});

test('a meter that resets does not create negative energy', () => {
  let state = ledger.emptyLedger('2026-12-03');
  state = ledger.applyReading(state, { at: at('10:00').getTime(), gridImportKwh: 5 }, COSY);
  state = ledger.applyReading(state, { at: at('10:05').getTime(), gridImportKwh: 0.4 }, COSY);
  assert.deepEqual(state.importKwhByPeriod, {});

  // The next increase counts again from the new baseline.
  state = ledger.applyReading(state, { at: at('10:10').getTime(), gridImportKwh: 0.6 }, COSY);
  // 0.6 - 0.4 is not exact in binary; compare to a sensible precision.
  assert.ok(Math.abs(state.importKwhByPeriod.cheap - 0.2) < 1e-9);
});

test('a new day starts a new ledger', () => {
  let state = ledger.emptyLedger('2026-12-02');
  state = ledger.applyReading(state, { at: new Date(2026, 11, 2, 20, 0).getTime(), gridImportKwh: 3 }, COSY);
  assert.equal(state.date, '2026-12-02');

  state = ledger.applyReading(state, { at: new Date(2026, 11, 3, 20, 5).getTime(), gridImportKwh: 9 }, COSY);
  assert.equal(state.date, '2026-12-03');
  assert.deepEqual(state.importKwhByPeriod, {});
});
