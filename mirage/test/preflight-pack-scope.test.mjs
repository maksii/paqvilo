// @test-kind contract: offline preflight checks only the saved state and pack operators that this runtime would use.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { preflight } from '../lib/preflight.mjs';
import { createPackRegistries, expressionOperator, runWithPackRegistries } from '../lib/extensions.mjs';
import { StateStorage } from '../lib/state-storage.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';

async function inputs(t, saved) {
  const { root } = await sourceFixture(t, {
    prefix: 'preflight-pack-scope-',
    files: {
      'portal/website.yml': 'adx_websiteid: site\nadx_name: Invented',
      'portal/web-pages/home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
      'state.json': JSON.stringify({ version: 1, tables: {}, ...saved }),
    },
  });
  return { sourceDir: path.join(root, 'portal'), stateFile: path.join(root, 'state.json') };
}

test('dry-run preflight refuses a preset that exists only in saved state', async (t) => {
  const options = await inputs(t, { presets: { custom: { name: 'Custom', tables: {} } } });
  const preset = 'custom';
  await preflight({ ...options, preset });
  await assert.rejects(preflight({ ...options, preset, simulation: { level: 'dry-run' } }), /Unknown preset 'custom'/);
});

test('a saved-only preset and its diagnostics use one state revision per preflight', async (t) => {
  const options = await inputs(t, { presets: { custom: { name: 'Custom', tables: {} } } });
  const check = () => preflight({ ...options, preset: 'custom' });
  const rule = { id: 'later', entity: 'contact', operations: ['create'], set: { nickname: { op: 'missingOperator' } } };
  const load = StateStorage.prototype.load;
  let reads = 0;
  t.mock.method(StateStorage.prototype, 'load', async function (...args) {
    const state = await load.apply(this, args);
    if (this.file === options.stateFile) {
      reads++;
      if (reads === 1)
        await fs.writeFile(options.stateFile, JSON.stringify({ version: 1, tables: {}, plugins: [rule] }));
    }
    return state;
  });
  const first = await check();
  assert.equal(
    first.diagnostics.some((item) => item.code === 'STATE_RULE_UNLOADABLE'),
    false,
  );
  assert.equal(reads, 1);
  await assert.rejects(check(), /Unknown preset 'custom'/);
});

test('preset discovery and saved rules see the preflight packs and leave the enclosing scope intact', async (t) => {
  const rule = { id: 'saved', entity: 'contact', operations: ['create'], set: { nickname: { op: 'preflightScope' } } };
  const options = await inputs(t, { plugins: [rule] });
  const read = () => expressionOperator('preflightScope')?.();
  const seen = [];
  const pack = (id) => ({
    id,
    name: id,
    description: 'Invented operator',
    matches: () => true,
    expressionOperators: { preflightScope: () => id },
    presets() {
      seen.push(read());
      return {};
    },
  });
  const caller = createPackRegistries([pack('caller')]);
  await runWithPackRegistries(caller, async () => {
    const [matched, missing] = await Promise.all([
      preflight({ ...options, packs: [pack('matched')] }),
      preflight({ ...options, packs: [] }),
    ]);
    assert.equal(read(), 'caller');
    assert.deepEqual(seen, ['matched']);
    const refused = (report) => report.diagnostics.some((item) => item.code === 'STATE_RULE_UNLOADABLE');
    assert.equal(refused(matched), false);
    assert.equal(refused(missing), true);
  });
});
