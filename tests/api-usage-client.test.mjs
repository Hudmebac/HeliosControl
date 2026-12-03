/**
 * How the browser sees a refused read.
 *
 * `givenergy.ts` imports by alias and pulls in `date-fns`, so it is transpiled
 * into a directory inside the project (where node_modules is reachable) rather
 * than the system temp dir. Everything else follows the same in-memory
 * transpile trick as the other tests.
 *
 * Run: npm test
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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

async function loadGivEnergy() {
  const dir = await fs.mkdtemp(path.join(TESTS_DIR, '.tmp-givenergy-'));
  for (const name of ['api-usage-core', 'api-usage', 'api-cache', 'givenergy']) {
    await transpile(dir, name);
  }
  const module = await import(pathToFileURL(path.join(dir, 'givenergy.mjs')).href);
  await fs.rm(dir, { recursive: true, force: true });
  return module;
}

test('a refused read is reported as the allowance, not a raw API error', async () => {
  const givenergy = await loadGivEnergy();

  const originalFetch = globalThis.fetch;
  const originalError = console.error;

  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/api-usage')) {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // What the proxy sends once the allowance is spent.
    return new Response(
      JSON.stringify({ error: 'Monthly GivEnergy API allowance used up (10,000 of 10,000 calls).' }),
      { status: 429, headers: { 'content-type': 'application/json' } }
    );
  };
  // The transport logs every failure; keep the test output readable.
  console.error = () => {};

  try {
    await assert.rejects(
      givenergy._fetchGivEnergyAPI('KEY', '/inverter/SA1/system-data/latest'),
      (error) => {
        // Caught by the dashboard as its allowance state, not as a generic
        // "API Request Error: 429" banner.
        assert.equal(error.name, 'ApiBudgetExceededError');
        assert.doesNotMatch(error.message, /429/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test('other failures are still reported as they are', async () => {
  const givenergy = await loadGivEnergy();

  const originalFetch = globalThis.fetch;
  const originalError = console.error;

  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: 'Internal error' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  console.error = () => {};

  try {
    await assert.rejects(
      givenergy._fetchGivEnergyAPI('KEY', '/inverter/SA1/system-data/latest'),
      (error) => {
        assert.notEqual(error.name, 'ApiBudgetExceededError');
        assert.match(error.message, /500/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});
