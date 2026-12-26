// @test-kind contract: batch environment edits on both hosts publish one validated update without losing concurrent commits.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { adminJsonCaller, environmentVariableFixture } from './fixtures/source-site.mjs';

const route = '/_sim/api/environment/variables';
const names = Array.from({ length: 13 }, (_, index) => 'sample_Value' + index);
const reference = 'https://sample.vault.azure.net/secrets/service';
const initial = { sample_Secret: reference, ...Object.fromEntries(names.slice(10).map((name) => [name, 'old'])) };
const values = Object.fromEntries(names.map((name, index) => [name, index >= 10 ? null : 'value' + index]));
values.sample_Value0 = '';
const restored = { sample_Value10: 'solution', sample_Value11: 'configured', sample_Value12: 'default' };

async function fixture(t, kind) {
  const { dir, portal, solution } = await environmentVariableFixture(t, 'mirage-batch-env-');
  for (const name of [...names, 'sample_Secret']) {
    const variable = path.join(solution, 'environmentvariabledefinitions', name);
    await fs.mkdir(variable, { recursive: true });
    const type = name === 'sample_Secret' ? 100000005 : 100000000;
    const fallback = name === 'sample_Secret' ? '' : '<defaultvalue>default</defaultvalue>';
    await fs.writeFile(
      path.join(variable, 'environmentvariabledefinition.xml'),
      `<environmentvariabledefinition schemaname="${name}"><type>${type}</type>${fallback}</environmentvariabledefinition>`,
    );
    if (name === 'sample_Value10' || name === 'sample_Value11')
      await fs.writeFile(
        path.join(variable, 'environmentvariablevalues.json'),
        JSON.stringify({
          environmentvariablevalues: { environmentvariablevalue: [{ schemaname: name, value: 'solution' }] },
        }),
      );
  }
  const options = {
    runtime: { kind },
    ...(kind === 'power-pages'
      ? { sourceDir: portal }
      : { dataverse: { enabled: true, tls: false, tds: { enabled: false } } }),
    projectRoot: dir,
    solutionRoots: [solution],
    environmentVariables: { sample_Value11: 'configured' },
    stateFile: path.join(dir, 'state.json'),
    watch: false,
    port: 0,
  };
  return async () => ownedClose(t, await createSimulator(options));
}

function verifyBatch(summary) {
  const current = new Map(summary.definitions.map((item) => [item.schemaName, item]));
  for (const [name, value] of Object.entries(values)) {
    assert.equal(current.get(name).overridden, value !== null, name);
    assert.equal(current.get(name).effectiveValue, value ?? restored[name], name);
  }
  assert.equal(Object.hasOwn(current.get('sample_Secret'), 'value'), false);
}

for (const kind of ['power-pages', 'dataverse-api']) {
  test(kind + ': one PATCH sets ten values, clears three, and publishes one revision', async (t) => {
    const start = await fixture(t, kind);
    const app = await start();
    const call = adminJsonCaller(app);
    const revision = async () => (await call('/_sim/api/status')).json.revision;
    const seeded = await call(route, 'PATCH', { values: initial });
    assert.equal(seeded.status, 200);
    const overridden = seeded.json.environmentVariables.definitions.filter((item) => item.overridden && !item.secret);
    assert.deepEqual(overridden.map((item) => item.schemaName).sort(), names.slice(10));
    for (const item of overridden) assert.equal(item.effectiveValue, 'old');
    const before = await revision(),
      commit = app.store.revision;
    const unknown = await call(route, 'PATCH', { values: { sample_value1: 'invented', x_Nothing: 'invented' } });
    assert.equal(unknown.status, 404);
    assert.match(
      unknown.json.error.message,
      /not found: 'sample_value1' \(close matches: sample_Value1, .*\), 'x_Nothing'\. The selected Solutions/,
    );
    const plain = await call(route, 'PATCH', { values: { sample_Secret: 'invented' } });
    assert.equal(plain.status, 400);
    assert.match(plain.json.error.message, /^The Secret environment variable 'sample_Secret' takes a Key Vault/);
    const updated = await call(route, 'PATCH', { values });
    assert.equal(updated.status, 200);
    assert.equal(app.store.revision, commit + 1);
    assert.equal(await revision(), before + 1);
    if (kind === 'power-pages') {
      const { items } = (await call('/_sim/api/logs?type=reload')).json;
      assert.deepEqual(
        items.map((item) => item.revision).filter((revision) => revision > before),
        [before + 1],
      );
    }
    verifyBatch(updated.json.environmentVariables);
    assert.equal(updated.json.environmentVariables.definitions.find((item) => item.secret).reference, reference);
    const read = await call('/_sim/api/environment');
    assert.deepEqual(read.json.environmentVariables, updated.json.environmentVariables);
    await app.close();
    const restarted = adminJsonCaller(await start());
    verifyBatch((await restarted('/_sim/api/environment')).json.environmentVariables);
  });

  test(kind + ': concurrent PATCH requests publish complete batches and retain disjoint edits', async (t) => {
    const start = await fixture(t, kind);
    const app = await start();
    const call = adminJsonCaller(app);
    const before = app.store.revision;
    const batches = [
      { sample_Value0: 'first', sample_Value1: 'first' },
      { sample_Value2: 'second', sample_Value3: 'second' },
    ];
    const replies = await Promise.all(batches.map((values) => call(route, 'PATCH', { values })));
    assert.equal(app.store.revision, before + 2);
    const read = await call('/_sim/api/environment');
    for (const [index, response] of [...replies, read].entries()) {
      assert.equal(response.status, 200);
      const current = new Map(
        response.json.environmentVariables.definitions.map((item) => [item.schemaName, item.effectiveValue]),
      );
      for (const [batchIndex, batch] of batches.entries()) {
        const [left, right] = Object.keys(batch);
        assert.equal(current.get(left), current.get(right), 'no partially visible batch');
        if (index === batchIndex || response === read) assert.equal(current.get(left), batch[left]);
      }
    }
  });

  // @test-kind security: failed authentication, invalid bodies and secret misuse cannot publish a partial batch.
  test(kind + ': invalid edits leave overrides and revisions unchanged', async (t) => {
    const start = await fixture(t, kind);
    const app = await start();
    const call = adminJsonCaller(app);
    assert.equal((await call(route, 'PATCH', { values: initial })).status, 200);
    const before = await call('/_sim/api/environment');
    const revision = (await call('/_sim/api/status')).json.revision,
      commit = app.store.revision;
    const forbidden = await fetch(app.url + route, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values }),
    });
    assert.equal(forbidden.status, 403);
    for (const [body, status] of [
      [{ values: { ...values, sample_Absent: 'no' } }, 404],
      [{ values: { ...values, sample_Secret: 'literal-secret' } }, 400],
      [{ values: { ...values, sample_Value0: 1 } }, 400],
      [{ values: [] }, 400],
      [{ values: null }, 400],
      [{ values: {} }, 400],
      [{ values, extra: true }, 400],
      [{}, 400],
    ]) {
      const result = await call(route, 'PATCH', body);
      assert.equal(result.status, status, JSON.stringify(result.json));
      assert.doesNotMatch(JSON.stringify(result.json), /literal-secret/);
      assert.equal(app.store.revision, commit);
      assert.equal((await call('/_sim/api/status')).json.revision, revision);
      assert.deepEqual(
        (await call('/_sim/api/environment')).json.environmentVariables,
        before.json.environmentVariables,
      );
    }
  });
}

test('a queued background row commit survives the portal batch rebase', async (t) => {
  const start = await fixture(t, 'power-pages');
  const app = await start();
  const call = adminJsonCaller(app);
  const original = app.store.snapshot.bind(app.store);
  const contactid = 'aaaaaaaa-bbbb-cccc-dddd-111111111111';
  let background;
  const spy = t.mock.method(app.store, 'snapshot', (projection, options) => {
    const state = original(projection, options);
    if (options?.forkTables) {
      spy.mock.restore();
      background = app.store.create('contact', { contactid, fullname: 'Background' }, { admin: true });
    }
    return state;
  });
  const result = await call(route, 'PATCH', { values });
  assert.equal(result.status, 200);
  assert.ok(background);
  await background;
  assert.ok(app.store.tableRows('contact').some((row) => row.contactid === contactid));
  verifyBatch(result.json.environmentVariables);
});
