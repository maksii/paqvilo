// @test-kind contract: Paqvilo's synthetic global metadata version is a digest of the table mappings; it is digested again when the mappings read differently or a metadata write was logged, and not because a transaction worked on a private copy of them
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DataStore } from '../lib/data.mjs';
import { globalMetadataVersion } from '../lib/metadata-version.mjs';
import { seededOrganization } from './support/seeded-organization.mjs';
import { stringColumn, tableBody } from './support/web-api.mjs';

const VERSION = '@Microsoft.Dynamics.CRM.globalmetadataversion';
const APP = '11111111-2222-4333-8444-666666666666';
const SECRET_VARIABLE = 'PAQVILO_TEST_METADATA_VERSION_SECRET';

/** The version as a digest of the whole JSON text, which is what the number has always been. */
const digestOf = (mappings) =>
  String(Number.parseInt(createHash('sha256').update(JSON.stringify(mappings)).digest('hex').slice(0, 8), 16));
/** The version, and how often the mappings were digested whole since the last call of this. */
function reader(store) {
  let digests = store.work.mappingDigests;
  return () => {
    const version = globalMetadataVersion(store),
      now = store.work.mappingDigests,
      result = { version, digests: now - digests };
    digests = now;
    return result;
  };
}

const mapping = (name) => ({
  logicalName: name,
  entitySet: `${name}s`,
  idColumn: `${name}id`,
  fields: { name: { dataverseType: 'nvarchar' } },
});
const storeOf = (names) =>
  new DataStore({
    state: {
      mappings: Object.fromEntries(names.map((name) => [name, mapping(name)])),
      tables: Object.fromEntries(names.map((name) => [name, []])),
    },
  });

test('the version is the digest of the mappings as JSON, whatever their names', () => {
  const store = storeOf(['alpha', 'beta']);
  store.state.mappings['a "quoted" \\ name\n'] = mapping('odd');
  store.state.mappings.left_out = undefined;
  store.state.mappings.last = mapping('last');
  assert.equal(globalMetadataVersion(store), digestOf(store.state.mappings));
  assert.equal(globalMetadataVersion(new DataStore()), digestOf({}));
});

test('a transaction that works on a private copy of the mappings does not have them digested again', async () => {
  const names = Array.from({ length: 40 }, (_, index) => `table${index}`),
    store = storeOf(names),
    read = reader(store);
  const first = read();
  assert.deepEqual(first, { version: digestOf(store.state.mappings), digests: 1 });
  let replaced = 0;
  for (let round = 0; round < 100; round++) {
    const before = store.state.mappings,
      name = names[round % names.length];
    await store.transact(
      () => {
        // A row write reads the mapping of its table, which makes the transaction's copy of it.
        if (round % 3 !== 2) store.state.tables[name].push({ [`${name}id`]: `row-${round}`, name: `Row ${round}` });
        if (round % 3 === 1) assert.equal(store.state.mappings[name].entitySet, `${name}s`);
        if (round % 10 === 0)
          assert.deepEqual(read(), { version: first.version, digests: 0 }, 'inside the transaction');
      },
      { isolated: true },
    );
    if (store.state.mappings !== before) replaced++;
    assert.deepEqual(read(), { version: first.version, digests: 0 }, `after transaction ${round}`);
  }
  assert.equal(replaced, 100, 'each of these transactions left another mappings object behind');
  assert.equal(first.version, digestOf(store.state.mappings));
});

test('a version read inside a tracked transaction takes no mapping from it', async () => {
  const store = storeOf(['alpha', 'beta', 'gamma']);
  await store.transact(
    () => {
      const copied = store.work.backupMembers;
      assert.equal(
        globalMetadataVersion(store),
        digestOf({ alpha: mapping('alpha'), beta: mapping('beta'), gamma: mapping('gamma') }),
      );
      assert.equal(store.work.backupMembers, copied);
    },
    { tracked: true },
  );
});

test('the version changes with the members of the mappings and with what a private transaction made of one', async () => {
  const store = storeOf(['alpha', 'beta', 'gamma']),
    read = reader(store),
    seen = [read().version];
  const changed = (what) => {
    const { version, digests } = read();
    assert.equal(version, digestOf(store.state.mappings), what);
    assert.ok(!seen.includes(version), `${what}: a version of its own`);
    assert.equal(digests, 1, what);
    assert.deepEqual(read(), { version, digests: 0 }, `${what}: kept`);
    seen.push(version);
  };
  store.state.mappings.delta = mapping('delta');
  changed('a member more');
  delete store.state.mappings.beta;
  changed('a member less');
  store.state.mappings.alpha = { ...mapping('alpha'), entitySet: 'alphas_renamed' };
  changed('a member replaced');
  const { alpha, ...rest } = store.state.mappings;
  store.state.mappings = { ...rest, alpha };
  changed('the members in another order');
  await store.transact(
    () => {
      store.state.mappings.gamma.fields.added = { dataverseType: 'int' };
      changed('a member changed in a private transaction, inside it');
    },
    { isolated: true },
  );
  assert.deepEqual(read(), { version: seen.at(-1), digests: 0 }, 'and the same after its commit');
  await assert.rejects(
    store.transact(
      () => {
        store.state.mappings.gamma.fields.refused = { dataverseType: 'int' };
        changed('a member changed in a transaction that fails');
        throw new Error('refused');
      },
      { isolated: true },
    ),
    /refused/,
  );
  // The version of the state before the failed transaction again; the store kept that answer.
  assert.deepEqual(read(), { version: seen.at(-2), digests: 0 });
  // The same members in another object, each of them a copy: compared by their text, not digested whole.
  store.state.mappings = structuredClone(store.state.mappings);
  assert.deepEqual(read(), { version: seen.at(-2), digests: 0 });
});

async function organization(t) {
  const { simulator, send } = await seededOrganization(t, APP, SECRET_VARIABLE);
  const answered = async (method, route, body, headers) => {
    const response = await send(method, route, body, headers);
    const text = await response.text();
    assert.ok(response.status < 300, `${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
    return text;
  };
  /** The version that a read of the Web API reports beside its rows. */
  const reported = async () =>
    JSON.parse(
      await answered('GET', 'accounts?$select=name&$top=1', undefined, { Prefer: 'odata.include-annotations="*"' }),
    )[VERSION];
  return { simulator, store: simulator.store, answered, reported };
}

test('Web API reads after changesets report the version without another digest of the mappings', async (t) => {
  const { simulator, store, answered, reported } = await organization(t);
  const version = await reported();
  assert.equal(version, digestOf(store.state.mappings));
  const digests = store.work.mappingDigests;
  for (let round = 0; round < 20; round++) {
    const before = store.state.mappings;
    const changeset = {
      id: '1',
      atomicityGroup: 'group',
      method: 'POST',
      url: 'accounts',
      headers: { 'content-type': 'application/json' },
      body: { name: `In changeset ${round}` },
    };
    assert.match(await answered('POST', '$batch', { requests: [changeset] }), /HTTP\/1\.1 204/);
    await simulator.settle?.();
    assert.notEqual(store.state.mappings, before, 'the changeset committed its own mappings object');
    assert.equal(await reported(), version);
  }
  assert.equal(store.work.mappingDigests - digests, 0);
  assert.equal(store.tableRows('account').filter((row) => /^In changeset/.test(row.name)).length, 20);
});

test('a metadata write of the Web API changes the reported version', async (t) => {
  const { simulator, store, answered, reported } = await organization(t);
  const seen = [await reported()];
  const changed = async (what) => {
    await simulator.settle?.();
    const version = await reported();
    assert.equal(version, digestOf(store.state.mappings), what);
    assert.ok(!seen.includes(version), `${what}: a version of its own`);
    seen.push(version);
  };
  await answered('POST', 'EntityDefinitions', tableBody('xx_Box'));
  await changed('a table more');
  await answered('POST', "EntityDefinitions(LogicalName='xx_box')/Attributes", stringColumn('xx_Colour'));
  await changed('a column more');
  await answered('DELETE', "EntityDefinitions(LogicalName='xx_box')/Attributes(LogicalName='xx_colour')");
  await changed('a column less');
  // A record write is no change of the definitions.
  await answered('POST', 'xx_boxes', { fx_name: 'Box' });
  await simulator.settle?.();
  assert.equal(await reported(), seen.at(-1));
});
