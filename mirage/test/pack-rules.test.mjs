// @test-kind contract: the rules of a kept state follow the loaded pack, while rules a user added or edited stay (mirage/docs/data-packs.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulator } from '../api.mjs';
import { contactId, contoso, mappings, packStateFixture, rule } from './fixtures/pack-state.mjs';
import { readStateFile } from '../lib/state-storage.mjs';

const stamp = { op: 'contosoStamp' };
const operators = { expressionOperators: { contosoStamp: () => 'from pack 1' } };
const version1 = contoso({ rules: [rule('contoso-stamp', stamp)], ...operators });
const version2 = contoso({ rules: [rule('contoso-title', 'from pack 2')] });
const ids = (app) => app.store.state.plugins.map(({ id }) => id);
const findings = async (app, code) =>
  (await app.call('/diagnostics')).value.diagnostics.filter((entry) => entry.code === code);

async function startAndStop(start, ...args) {
  const app = await start(...args);
  await app.close();
}

for (const presetMode of ['bootstrap', 'always'])
  test(`${presetMode} starts a state whose rule needs an operator the new pack no longer has`, async (t) => {
    const { start, stateFile } = await packStateFixture(t);
    await startAndStop(start, version1);
    const app = await start(version2, { presetMode });
    assert.deepEqual(ids(app), ['contoso-title']);
    const row = await app.store.create('contact', { fullname: 'Ada' }, { admin: true });
    assert.equal(row.jobtitle, 'from pack 2');
    await app.close();
    const saved = await readStateFile(stateFile);
    assert.deepEqual(
      saved.plugins.map(({ id }) => id),
      ['contoso-title'],
    );
  });

test('a rule that changed under the same ID follows the pack and keeps its switch', async (t) => {
  const { start } = await packStateFixture(t);
  const first = await start(contoso({ rules: [rule('title', 'one'), rule('off', 'one')] }));
  first.store.state.plugins.find(({ id }) => id === 'off').enabled = false;
  await first.store.save();
  await first.close();
  const next = await start(contoso({ rules: [rule('title', 'two'), rule('off', 'two')] }));
  assert.deepEqual(next.store.state.plugins, [rule('title', 'two'), { ...rule('off', 'two'), enabled: false }]);
  assert.equal(next.state().status.startupPreset.drift, undefined);
  const [followed] = await findings(next, 'PACK_RULES_FOLLOWED');
  assert.deepEqual(followed.replaced, ['title', 'off']);
  await next.close();
  // Nothing is left to follow or report at the next start.
  const again = await start(contoso({ rules: [rule('title', 'two'), rule('off', 'two')] }));
  assert.equal((await findings(again, 'PACK_RULES_FOLLOWED')).length, 0);
});

test('a rule added in the administration survives a pack change, and a deleted pack rule stays deleted', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(contoso({ rules: [rule('title', 'one'), rule('unwanted', 'one')] }));
  const own = rule('mine', 'my value');
  assert.equal((await app.call('/plugins', 'POST', own)).status, 201);
  assert.equal((await app.call('/plugins/unwanted', 'DELETE')).status, 200);
  await app.close();
  const next = await start(contoso({ rules: [rule('title', 'two'), rule('unwanted', 'two'), rule('new', 'two')] }));
  assert.deepEqual(ids(next), ['title', 'new', 'mine']);
  assert.equal(next.store.state.plugins.at(-1).set.jobtitle, 'my value');
});

test('an edited pack rule stays, is reported until it is refreshed, and the refresh keeps added rules', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(contoso({ rules: [rule('title', 'one')] }));
  await app.call('/plugins', 'POST', rule('mine', 'my value'));
  assert.equal((await app.call('/plugins/title', 'PATCH', { set: { jobtitle: 'edited' } })).status, 200);
  await app.close();
  // The pack is unchanged: an edit alone is no finding.
  const same = await start(contoso({ rules: [rule('title', 'one')] }));
  assert.equal(same.state().status.startupPreset.drift, undefined);
  await same.close();
  const changed = contoso({ rules: [rule('title', 'two')] });
  for (let index = 0; index < 2; index++) {
    const next = await start(changed);
    assert.equal(next.store.state.plugins[0].set.jobtitle, 'edited');
    const [drift] = next.state().status.startupPreset.drift;
    assert.equal(drift.code, 'PACK_RULES_DRIFT');
    assert.match(drift.message, /preset 'base' of data pack 'contoso'.*title \(edited locally\).*--refresh-rules/);
    assert.notEqual(drift.stored, drift.current);
    assert.equal((await findings(next, 'PACK_RULES_DRIFT')).length, 1);
    if (index === 1) {
      const refreshed = await next.call('/pack-rules/refresh', 'POST', {});
      assert.equal(refreshed.status, 200, JSON.stringify(refreshed.value));
      assert.deepEqual(refreshed.value.drift, []);
      assert.deepEqual(next.store.state.plugins, [rule('title', 'two'), rule('mine', 'my value')]);
      assert.equal((await findings(next, 'PACK_RULES_DRIFT')).length, 0);
    }
    await next.close();
  }
  const settled = await start(changed);
  assert.equal(settled.state().status.startupPreset.drift, undefined);
});

test('a state made without the rules of the preset says so until a refresh installs them', async (t) => {
  const { start } = await packStateFixture(t);
  await startAndStop(start, contoso());
  const kept = await start(version1);
  assert.deepEqual(ids(kept), []);
  const [told, ...others] = kept.state().status.startupPreset.drift;
  assert.deepEqual(
    [told.code, told.pack, told.rules, others],
    ['PACK_RULES_NOT_INSTALLED', 'contoso', ['contoso-stamp'], []],
  );
  assert.match(told.message, /Start with --refresh-rules/);
  await kept.close();
  const refreshed = await start(version1, { refreshRules: true });
  assert.deepEqual(ids(refreshed), ['contoso-stamp']);
  assert.equal(refreshed.state().status.startupPreset.drift, undefined);
});

test('a preset of the user with rules is not reported as missing pack rules, and a refresh installs those of the pack', async (t) => {
  const { start, editState } = await packStateFixture(t);
  await startAndStop(start, version1);
  await editState((state) => {
    const own = { ...rule('mine', 'my value') };
    state.presets.mine = { name: 'Mine', userConfigured: true, tables: { contact: [] }, plugins: [own] };
  });
  const app = await start(version1);
  assert.equal((await app.call('/presets/mine/apply', 'POST', {})).status, 200);
  assert.deepEqual(ids(app), ['mine']);
  assert.equal((await app.call('/datasets')).value.rules, null);
  await app.close();
  for (const pack of [version1, { ...version2, ...operators }]) {
    const kept = await start(pack);
    assert.deepEqual(ids(kept), ['mine']);
    assert.equal(kept.state().status.startupPreset.drift, undefined);
    await kept.close();
  }
  const refreshed = await start(version1, { refreshRules: true });
  assert.deepEqual(ids(refreshed), ['contoso-stamp', 'mine']);
});

test('a state that lost its rule receipt is not guessed at: its rules stay, and only a new preset drops them', async (t) => {
  const { start, editState, stateFile } = await packStateFixture(t);
  await startAndStop(start, version1);
  await editState((state) => delete state.provenance.presetRules);
  const kept = await start({ ...version2, ...operators });
  assert.deepEqual(ids(kept), ['contoso-stamp']);
  assert.equal(kept.state().status.startupPreset.drift[0].code, 'PACK_RULES_NOT_INSTALLED');
  await kept.close();
  for (const options of [{}, { refreshRules: true }])
    await assert.rejects(start(version2, options), (error) => {
      assert.equal(error.code, 'STATE_RULE_UNLOADABLE');
      for (const part of [stateFile, 'contoso-stamp', '--preset-mode always'])
        assert.ok(error.message.includes(part), `${part} in ${error.message}`);
      return true;
    });
  const replaced = await start(version2, { presetMode: 'always' });
  assert.deepEqual(ids(replaced), ['contoso-title']);
});

test('always drops only what the preset replaces, and refuses an invalid rule that it keeps', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(contoso(operators));
  await app.call('/plugins', 'POST', rule('mine', stamp));
  await app.close();
  // This preset has no rules, so the added rule would stay in the state.
  await assert.rejects(start(contoso(), { presetMode: 'always' }), (error) => {
    assert.equal(error.code, 'STATE_RULE_UNLOADABLE');
    assert.match(error.message, /rule 'mine'/);
    return true;
  });
  const replaced = await start(version2, { presetMode: 'always' });
  assert.deepEqual(ids(replaced), ['contoso-title']);
});

test('a preset without rules takes back the rules it installed earlier', async (t) => {
  const { start } = await packStateFixture(t);
  const app = await start(version1);
  await app.call('/plugins', 'POST', rule('mine', 'my value'));
  await app.close();
  const next = await start(contoso(), { presetMode: 'always' });
  assert.deepEqual(ids(next), ['mine']);
});

test('a loader runs again only when the state holds rules it could have installed', async (t) => {
  const { start } = await packStateFixture(t);
  let loads = 0;
  const lazy = (rules) => ({
    ...contoso(),
    presets: () => ({
      base: {
        name: 'Base',
        description: 'Lazy',
        load: () => {
          loads++;
          return { mappings, tables: { contact: [] }, ...(rules ? { plugins: rules } : {}) };
        },
      },
    }),
  });
  await startAndStop(start, lazy());
  loads = 0;
  const plain = await start(lazy());
  assert.equal(loads, 0);
  await plain.close();
  const ruled = await start(lazy([rule('title', 'one')]), { presetMode: 'always' });
  await ruled.close();
  const next = await start(lazy([rule('title', 'two')]));
  assert.equal(next.store.state.plugins[0].set.jobtitle, 'two');
});

test('rules declared beside a loader are compared without running it', async (t) => {
  const { start } = await packStateFixture(t);
  let loads = 0;
  const lazy = (value) => ({
    ...contoso(),
    presets: () => ({
      base: {
        name: 'Base',
        description: 'Lazy',
        plugins: [rule('title', value)],
        load: () => {
          loads++;
          return { tables: { contact: [] } };
        },
      },
    }),
  });
  await startAndStop(start, lazy('one'));
  const before = loads;
  const next = await start(lazy('two'));
  assert.equal(next.store.state.plugins[0].set.jobtitle, 'two');
  assert.equal(loads, before);
});

test('a createOwned factory runs once for the comparison when the state holds rules, without generating its paged rows', async (t) => {
  const { start } = await packStateFixture(t);
  let runs = 0,
    rows = 0;
  function* contacts() {
    rows++;
    yield { contactid: contactId(1), fullname: 'Generated' };
  }
  const owned = (rules, exports) => ({
    ...contoso(exports),
    presets: () => ({
      base: {
        name: 'Base',
        description: 'Generated',
        createOwned: ({ records }) => {
          runs++;
          return {
            mappings: structuredClone(mappings),
            tables: { contact: records.table(contacts(), { primaryKey: 'contactid' }) },
            ...(rules ? { plugins: structuredClone(rules) } : {}),
          };
        },
      },
    }),
  });
  await startAndStop(start, owned([rule('title', 'one')]));
  runs = rows = 0;
  const same = await start(owned([rule('title', 'one')]));
  assert.deepEqual([runs, rows, same.state().status.startupPreset.drift], [1, 0, undefined]);
  await same.close();
  // The rule changed under the same ID: the kept state follows the pack.
  const followed = await start(owned([rule('title', 'two')]));
  assert.equal(followed.store.state.plugins[0].set.jobtitle, 'two');
  assert.equal(followed.store.tableRows('contact').length, 1);
  await followed.store.transact(() => {
    followed.store.state.plugins[0].set.jobtitle = 'edited';
  });
  await followed.close();
  const kept = await start(owned([rule('title', 'three')]));
  assert.equal(kept.store.state.plugins[0].set.jobtitle, 'edited');
  assert.equal(kept.state().status.startupPreset.drift[0].code, 'PACK_RULES_DRIFT');
  await kept.close();
  const refreshed = await start(owned([rule('title', stamp)], operators), { refreshRules: true });
  assert.deepEqual(refreshed.store.state.plugins[0].set.jobtitle, stamp);
  assert.equal(refreshed.state().status.startupPreset.drift, undefined);
  await refreshed.close();
  const repaired = await start(owned([rule('title', 'three')]));
  assert.equal(repaired.store.state.plugins[0].set.jobtitle, 'three');
  await repaired.close();
  const without = await start(owned());
  assert.deepEqual(ids(without), []);
});

test('a state still starts when its pack is gone', async (t) => {
  const { start } = await packStateFixture(t);
  await startAndStop(start, contoso({ rules: [rule('title', 'one')] }));
  const app = await start({ ...contoso(), id: 'other', presets: () => ({}) }, { preset: undefined });
  assert.deepEqual(ids(app), ['title']);
  assert.equal(app.state().status.startupPreset.drift[0].code, 'PACK_RULES_UNAVAILABLE');
});

test('a standalone runtime follows the pack and refreshes its rules too', async (t) => {
  const { root, stateFile } = await packStateFixture(t);
  const start = async (pack, options) => {
    const app = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      projectRoot: root,
      stateFile,
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
      packs: [pack],
      preset: 'base',
      presetMode: 'bootstrap',
      watch: false,
      port: 0,
      ...options,
    });
    t.after(() => app.close());
    const api = async (route, method = 'GET') => {
      const { csrf } = await (await fetch(app.adminOrigin + '/_sim/api/status')).json();
      const response = await fetch(app.adminOrigin + '/_sim/api' + route, { method, headers: { 'x-sim-csrf': csrf } });
      return { status: response.status, value: await response.json() };
    };
    return Object.assign(app, { api });
  };
  const first = await start(version1);
  await first.close();
  const next = await start(version2);
  assert.deepEqual(ids(next), ['contoso-title']);
  await next.store.transact(() => {
    next.store.state.plugins[0].set.jobtitle = 'edited';
  });
  await next.close();
  const third = await start(contoso({ rules: [rule('contoso-title', 'from pack 3')] }));
  const status = (await third.api('/status')).value;
  assert.equal(status.startupPreset.drift[0].code, 'PACK_RULES_DRIFT');
  assert.equal(status.diagnostics.byCode.PACK_RULES_DRIFT, 1);
  const answer = await third.api('/pack-rules/refresh', 'POST');
  assert.equal(answer.status, 200, JSON.stringify(answer.value));
  assert.equal(third.store.state.plugins[0].set.jobtitle, 'from pack 3');
  assert.equal((await third.api('/status')).value.startupPreset.drift, undefined);
  await third.close();
  await assert.rejects(start(version2, { refreshDatasets: ['items'] }), /no startup datasets/);
});
