// @test-kind contract: Paqvilo's own comparison of a kept state with the version of the preset that seeded it (mirage/docs/data-packs.md, "Changed packs and kept state")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createSimulator } from '../api.mjs';
import { builtinPresets } from '../lib/presets.mjs';
import { readPackState, savedStateFindings } from '../lib/pack-state.mjs';
import { defineLazyPreset } from '../lib/preset-registry.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { mappings, packStateFixture, rule } from './fixtures/pack-state.mjs';

const CODES = ['PRESET_DRIFT', 'PRESET_VERSION_UNAVAILABLE'];
const accounts = (count) => Array.from({ length: count }, (_, index) => ({ accountid: `a${index}`, name: `${index}` }));
const packOf = (presets) => ({
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented pack',
  matches: () => true,
  presets: () => presets,
});
/** A pack whose preset `base` has `rows` accounts; without a version the body has no such member. */
const seed = (version, rows = 1, more = {}) =>
  packOf({
    base: {
      name: 'Base',
      description: 'Rows',
      mappings,
      tables: { contact: [], account: accounts(rows) },
      ...(version === undefined ? {} : { version }),
      ...more,
    },
  });
const drift = (app) => app.state().status.startupPreset.drift ?? [];
const versions = (app) => app.store.state.provenance?.presetVersions;
async function findings(app) {
  const { diagnostics } = (await app.call('/diagnostics')).value;
  return diagnostics.filter(({ code }) => CODES.includes(code));
}

test('a kept state warns once while its preset has another version, until the preset is applied again or reset', async (t) => {
  const { start, stateFile } = await packStateFixture(t);
  const first = await start(seed('1'));
  assert.deepEqual(versions(first), { base: { pack: 'contoso', version: '1' } });
  assert.deepEqual(drift(first), []);
  await first.close();
  const same = await start(seed('1'));
  assert.deepEqual([drift(same), await findings(same)], [[], []]);
  await same.close();

  for (const replace of ['/presets/base/apply', '/reset']) {
    const next = await start(seed('2', 2));
    const [finding, ...others] = drift(next);
    assert.equal(others.length, 0);
    assert.deepEqual(
      [finding.code, finding.severity, finding.preset, finding.pack, finding.stored, finding.current],
      ['PRESET_DRIFT', 'warning', 'base', 'contoso', '1', '2'],
    );
    assert.match(finding.message, /^The preset 'base' of data pack 'contoso' changed .*stored version 1, current/);
    assert.match(finding.message, /--preset base --preset-mode always\) or reset the state\.$/);
    assert.equal((await findings(next)).length, 1);
    const status = (await next.call('/status')).value;
    assert.equal(status.startupPreset.drift[0].code, 'PRESET_DRIFT');
    assert.equal(status.diagnostics.byCode.PRESET_DRIFT, 1);
    const live = (await next.call('/preflight')).value;
    assert.equal(live.diagnostics.filter(({ code }) => code === 'PRESET_DRIFT').length, 1);
    assert.equal(next.store.state.tables.account.length, 1, 'the stored rows stay');
    const saved = await fs.readFile(stateFile);
    assert.equal((await next.call(replace, 'POST', {})).status, 200, replace);
    assert.equal(next.store.state.tables.account.length, 2, replace);
    assert.deepEqual([drift(next), await findings(next)], [[], []], replace);
    await next.close();
    const settled = await start(seed('2', 2));
    assert.deepEqual([drift(settled), versions(settled).base.version], [[], '2'], replace);
    await settled.close();
    await fs.writeFile(stateFile, saved);
  }
  const always = await start(seed('2', 2), { presetMode: 'always' });
  assert.deepEqual([drift(always), always.store.state.tables.account.length], [[], 2]);
});

test('a preset without a version, in the state or in the pack, is not compared', async (t) => {
  const { start } = await packStateFixture(t);
  const first = await start(seed());
  assert.equal(versions(first), undefined);
  await first.close();
  const versioned = await start(seed('2'));
  assert.deepEqual(drift(versioned), []);
  assert.equal((await versioned.call('/presets/base/apply', 'POST', {})).status, 200);
  assert.equal(versions(versioned).base.version, '2');
  await versioned.close();
  const without = await start(seed());
  assert.deepEqual(drift(without), []);
  assert.equal((await without.call('/presets/base/apply', 'POST', {})).status, 200);
  assert.equal(versions(without), undefined);
});

test('a version beside the loader is read without generating the preset, and a missing preset is reported', async (t) => {
  const { start } = await packStateFixture(t);
  let runs = 0;
  const lazy = (version, declared) => {
    const load = () => {
      runs++;
      return { mappings, tables: { account: accounts(1) }, ...(declared ? {} : { version }) };
    };
    return packOf({ base: { name: 'Base', description: 'Rows', load, ...(declared ? { version } : {}) } });
  };
  await (await start(lazy(1, true))).close();
  runs = 0;
  const declared = await start(lazy(2, true));
  assert.deepEqual(
    [runs, drift(declared).map(({ code, stored, current }) => [code, stored, current])],
    [0, [['PRESET_DRIFT', '1', '2']]],
  );
  await declared.close();
  const generated = await start(lazy(3, false));
  assert.deepEqual([runs, drift(generated)[0].current], [1, '3']);
  await generated.close();
  const gone = await start(packOf({ other: { name: 'Other', description: 'Other', tables: {} } }), { preset: 'other' });
  assert.deepEqual(
    drift(gone).map(({ code }) => code),
    ['PRESET_VERSION_UNAVAILABLE'],
  );
});

test('a preset without tables leaves the version of the seeded one, and a rule refresh leaves the finding', async (t) => {
  const { start } = await packStateFixture(t);
  const first = await start(seed('1', 1, { plugins: [rule('title', 'One')] }));
  assert.equal((await first.call('/presets/open-sandbox/apply', 'POST', {})).status, 200);
  assert.equal(versions(first).base.version, '1');
  await first.close();
  const next = await start(seed('2', 1, { plugins: [rule('title', 'Two')] }));
  assert.deepEqual(
    drift(next).map(({ code }) => code),
    ['PRESET_DRIFT'],
  );
  const rules = (await next.call('/pack-rules')).value;
  assert.deepEqual([rules.rules.drift, rules.drift], [false, []]);
  const refreshed = await next.call('/pack-rules/refresh', 'POST', {});
  assert.deepEqual(
    refreshed.value.drift.map(({ code }) => code),
    ['PRESET_DRIFT'],
  );
  assert.equal((await next.call('/presets/contact-demo/apply', 'POST', {})).status, 200);
  assert.deepEqual([versions(next), drift(next)], [undefined, []], 'other data replaced the seeded rows');
});

test('a runtime without a portal compares the version too, and preflight reads it from the state file', async (t) => {
  const { stateFile } = await packStateFixture(t);
  const start = async (pack, options = {}) => {
    const app = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      stateFile,
      packs: [pack],
      preset: 'base',
      presetMode: 'bootstrap',
      port: 0,
      watch: false,
      ...options,
    });
    ownedFixture(t).add(() => app.close());
    return app;
  };
  const status = async (app) => (await (await fetch(app.url + '/_sim/api/status')).json()).startupPreset;
  const first = await start(seed('1'));
  assert.equal((await status(first)).drift, undefined);
  await first.close();
  const next = await start(seed('2', 2));
  assert.deepEqual(
    (await status(next)).drift.map(({ code, stored, current }) => [code, stored, current]),
    [['PRESET_DRIFT', '1', '2']],
  );
  await next.close();
  // Such a runtime keeps the rows of tables that another preset does not have: their version is still compared.
  const seeded = await fs.readFile(stateFile);
  const other = (tables) =>
    packOf({ ...seed('2', 2).presets(), other: { name: 'Other', description: 'Other', mappings, tables } });
  for (const [tables, codes] of [
    [{ contact: [{ contactid: 'c1' }] }, ['PRESET_DRIFT']],
    [{ account: accounts(3) }, []],
  ]) {
    const pack = other(tables);
    const switched = { preset: 'other', presetMode: 'always' };
    const library = Object.create(null);
    for (const [id, body] of Object.entries(pack.presets())) defineLazyPreset(library, id, body, { pack: 'contoso' });
    const offline = await savedStateFindings({
      stateFile,
      saved: await readPackState(stateFile),
      ...switched,
      mergesPresets: true,
      library,
    });
    const running = await start(pack, switched);
    for (const list of [offline, (await status(running)).drift ?? []])
      assert.deepEqual(
        list.map(({ code }) => code),
        codes,
      );
    await running.close();
    await fs.writeFile(stateFile, seeded);
  }
  const library = Object.create(null);
  defineLazyPreset(library, 'base', seed('2').presets().base, { pack: 'contoso' });
  const options = { stateFile, preset: 'base', library: { ...builtinPresets, ...library } };
  const kept = await savedStateFindings({ ...options, saved: await readPackState(stateFile), presetMode: 'bootstrap' });
  assert.equal(kept.filter(({ code }) => code === 'PRESET_DRIFT').length, 1);
  const replaced = await savedStateFindings({
    ...options,
    saved: await readPackState(stateFile),
    presetMode: 'always',
  });
  assert.deepEqual(replaced, []);
  await (await start(seed('2', 2), { presetMode: 'always' })).close();
  assert.equal((await status(await start(seed('2', 2)))).drift, undefined);
});
