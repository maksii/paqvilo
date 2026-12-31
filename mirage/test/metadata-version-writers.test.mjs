// @test-kind contract: Paqvilo's synthetic global metadata version is the digest of the table mappings; every product path that changes a mapping changes the version that the Web API reports, also a write that changes the mapping where it is and logs no metadata write
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { globalMetadataVersion, mappingsChangedInPlace } from '../lib/metadata-version.mjs';
import { untracked } from '../lib/state-tracking.mjs';
import { presetLibrary } from '../lib/preset-registry.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { simulatorAdmin } from './support/simulator-admin.mjs';
import { clientCredentialsCall, label, startAdminApi, stringColumn, tableBody } from './support/web-api.mjs';

const VERSION = '@Microsoft.Dynamics.CRM.globalmetadataversion';
const ANNOTATED = { Prefer: 'odata.include-annotations="*"' };
const APP = '11111111-2222-4333-8444-777777777777';
const SECRET_VARIABLE = 'PAQVILO_TEST_METADATA_WRITERS_SECRET';

/** The version as a digest of the whole JSON text of the mappings. */
const digestOf = (mappings) =>
  String(Number.parseInt(createHash('sha256').update(JSON.stringify(mappings)).digest('hex').slice(0, 8), 16));

/**
 * The checks of one host. Each reads the version that the Web API reports (`reported`), so the version of the state
 * before a step is known to the store when the step runs: a change that the store does not see would keep that one.
 */
function versions(store, reported) {
  let last = null;
  const read = async (what) => {
    const version = await reported();
    assert.equal(version, digestOf(store.state.mappings), `${what}: the version of the mappings as they are`);
    return version;
  };
  return {
    read: async (what) => {
      last = await read(what);
    },
    /** The step changed a mapping: another version, which the next read reports again without another digest. */
    async changed(what) {
      const before = last;
      last = await read(what);
      assert.notEqual(last, before, `${what}: another version`);
      const digests = store.work.mappingDigests;
      assert.equal(await reported(), last, `${what}: kept`);
      assert.equal(store.work.mappingDigests, digests, `${what}: kept without another digest`);
    },
    /** The step changed no mapping: the version before it. */
    async unchanged(what) {
      const before = last;
      last = await read(what);
      assert.equal(last, before, `${what}: the same version`);
    },
  };
}

/** A Web API over an empty store, with an application that is a System Administrator. */
async function webApi(t) {
  const store = await new DataStore({ state: emptyState() }).init();
  const { request } = await startAdminApi(t, store);
  const answered = async (method, path, body, headers) => {
    const response = await request(method, path, body, headers);
    assert.ok(response.status < 300, `${method} ${path}: ${response.status} ${JSON.stringify(response.json)}`);
    return response.json;
  };
  /** The version beside the rows of a read. */
  const beside = async () =>
    (await answered('GET', '/systemusers?$select=fullname&$top=1', undefined, ANNOTATED))[VERSION];
  /** That version once the jobs that the requests so far started have ended. */
  const reported = async () => {
    await store.scheduler.drain();
    return beside();
  };
  /** A read while such a job may still wait: what the job then changes, it changes in the mappings that this read saw. */
  const beforeJobs = async (what) => assert.equal(await beside(), digestOf(store.state.mappings), what);
  return { store, answered, beforeJobs, ...versions(store, reported) };
}

const keyOf = (store, table, name) => store.state.mappings[table].alternateKeys.find((key) => key.name === name);
const BOX = "/EntityDefinitions(LogicalName='xx_box')";
const KEY = { EntityLogicalName: 'xx_box', EntityKeyLogicalName: 'xx_colourkey' };

test('each definition write of the Web API changes the reported version, and a record write keeps it', async (t) => {
  const { store, answered, beforeJobs, read, changed, unchanged } = await webApi(t);
  await read('the organization as it starts');

  await answered('POST', '/EntityDefinitions', tableBody('xx_Box'));
  await changed('a table more');
  await answered('POST', `${BOX}/Attributes`, stringColumn('xx_Colour', { MaxLength: 50 }));
  await changed('a column more');
  await answered(
    'PUT',
    `${BOX}/Attributes(LogicalName='xx_colour')`,
    stringColumn('xx_Colour', { MaxLength: 50, DisplayName: label('Paint') }),
    { 'MSCRM.MergeLabels': 'true' },
  );
  await changed('a column with another label');
  await answered('PUT', BOX, { ...tableBody('xx_Box'), DisplayName: label('Crate') }, { 'MSCRM.MergeLabels': 'true' });
  await changed('a table with another label');

  await answered('POST', '/xx_boxes', { fx_name: 'one', xx_colour: 'red' });
  await answered('POST', '/xx_boxes', { fx_name: 'two', xx_colour: 'red' });
  await unchanged('two records more');

  // The key is logged when it is made; its index job then changes its status where it is.
  await answered('POST', `${BOX}/Keys`, {
    SchemaName: 'xx_ColourKey',
    KeyAttributes: ['xx_colour'],
    DisplayName: label('Colour'),
  });
  await beforeJobs('a key more, before its index job ends');
  await changed('a key more, which the duplicate colours make Failed');
  assert.equal(keyOf(store, 'xx_box', 'xx_colourkey').indexStatus, 'Failed');
  const [, second] = (await answered('GET', '/xx_boxes?$select=fx_name&$orderby=fx_name')).value;
  await answered('PATCH', `/xx_boxes(${second.xx_boxid})`, { xx_colour: 'blue' });
  await unchanged('a record with another colour');

  // The key messages log no metadata write: the status changes in the mapping as it is.
  await answered('POST', '/ReactivateEntityKey', KEY);
  await changed('the key made Active by its index job');
  assert.equal(keyOf(store, 'xx_box', 'xx_colourkey').indexStatus, 'Active');
  await answered('POST', '/DeactivateEntityKey', KEY);
  await changed('the key deactivated');
  assert.equal(keyOf(store, 'xx_box', 'xx_colourkey').indexStatus, 'Failed');
  await answered('POST', '/ReactivateEntityKey', KEY);
  await changed('the key made Active again');

  // An imported translation writes the table labels where they are, without a logged metadata write.
  await answered('POST', '/publishers', {
    uniquename: 'xx_pub',
    friendlyname: 'XX',
    customizationprefix: 'xx',
    customizationoptionvalueprefix: 10000,
  });
  const [{ publisherid }] = (await answered('GET', "/publishers?$select=publisherid&$filter=uniquename eq 'xx_pub'"))
    .value;
  await answered('POST', '/solutions', {
    uniquename: 'xx_labels',
    friendlyname: 'xx_labels',
    version: '1.0.0.0',
    'publisherid@odata.bind': `/publishers(${publisherid})`,
  });
  await unchanged('a publisher and a solution row');
  const { ExportTranslationFile } = await answered('POST', '/solutions/Microsoft.Dynamics.CRM.ExportTranslation', {
    SolutionName: 'xx_labels',
  });
  await answered('PUT', BOX, { ...tableBody('xx_Box'), DisplayName: label('Chest') }, { 'MSCRM.MergeLabels': 'true' });
  await changed('the table label that the exported translation does not have');
  await answered('POST', '/ImportTranslation', { TranslationFile: ExportTranslationFile, ImportJobId: randomUUID() });
  await changed('the exported translation imported');
  assert.equal(store.state.mappings.xx_box.dataverseMetadata.labels.DisplayName[1033], 'Crate');

  await answered('POST', '/EntityDefinitions', tableBody('xx_Shelf'));
  await changed('a second table');
  await answered('POST', '/RelationshipDefinitions', {
    '@odata.type': '#Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
    SchemaName: 'xx_shelf_box',
    ReferencedEntity: 'xx_shelf',
    ReferencedAttribute: 'xx_shelfid',
    ReferencingEntity: 'xx_box',
    CascadeConfiguration: { Assign: 'NoCascade', Delete: 'RemoveLink' },
    Lookup: {
      '@odata.type': '#Microsoft.Dynamics.CRM.LookupAttributeMetadata',
      SchemaName: 'xx_ShelfId',
      DisplayName: label('Shelf'),
    },
  });
  await changed('a relationship more');
  await answered('DELETE', "/RelationshipDefinitions(SchemaName='xx_shelf_box')");
  await changed('a relationship less');

  await answered('POST', `${BOX}/Attributes`, {
    '@odata.type': '#Microsoft.Dynamics.CRM.PicklistAttributeMetadata',
    SchemaName: 'xx_Grade',
    DisplayName: label('Grade'),
    OptionSet: {
      '@odata.type': '#Microsoft.Dynamics.CRM.OptionSetMetadata',
      IsGlobal: false,
      OptionSetType: 'Picklist',
      Options: [{ Value: 100000000, Label: label('First') }],
    },
  });
  await changed('a choice column more');
  await answered('POST', '/InsertOptionValue', {
    EntityLogicalName: 'xx_box',
    AttributeLogicalName: 'xx_grade',
    Label: label('Second'),
  });
  await changed('an option more');

  await answered('DELETE', `${BOX}/Keys(LogicalName='xx_colourkey')`);
  await changed('a key less');
  await answered('DELETE', `${BOX}/Attributes(LogicalName='xx_colour')`);
  await changed('a column less');
  await answered('DELETE', "/EntityDefinitions(LogicalName='xx_shelf')");
  await changed('a table less');
});

test('an imported Solution changes the reported version, with the table it brings and with the key its index job fails', async (t) => {
  const source = await webApi(t);
  await source.answered('POST', '/publishers', {
    uniquename: 'xx_pub',
    friendlyname: 'XX',
    customizationprefix: 'xx',
    customizationoptionvalueprefix: 10000,
  });
  const [{ publisherid }] = (
    await source.answered('GET', "/publishers?$select=publisherid&$filter=uniquename eq 'xx_pub'")
  ).value;
  await source.answered('POST', '/solutions', {
    uniquename: 'xx_keys',
    friendlyname: 'xx_keys',
    version: '1.0.0.0',
    'publisherid@odata.bind': `/publishers(${publisherid})`,
  });
  const inSolution = { 'MSCRM.SolutionUniqueName': 'xx_keys' };
  const exported = async () =>
    (await source.answered('POST', '/ExportSolution', { SolutionName: 'xx_keys', Managed: false })).ExportSolutionFile;
  await source.answered('POST', '/EntityDefinitions', tableBody('xx_Box'), inSolution);
  await source.answered('POST', `${BOX}/Attributes`, stringColumn('xx_Colour', { MaxLength: 50 }), inSolution);
  const withoutKey = await exported();
  await source.answered(
    'POST',
    `${BOX}/Keys`,
    { SchemaName: 'xx_ColourKey', KeyAttributes: ['xx_colour'], DisplayName: label('Colour') },
    inSolution,
  );
  const withKey = await exported();

  const { store, answered, beforeJobs, read, changed, unchanged } = await webApi(t);
  const imported = (CustomizationFile) =>
    answered('POST', '/ImportSolution', {
      OverwriteUnmanagedCustomizations: false,
      PublishWorkflows: false,
      ImportJobId: randomUUID(),
      CustomizationFile,
    });
  await read('the organization as it starts');
  await imported(withoutKey);
  await changed('the table of the Solution');
  await answered('POST', '/xx_boxes', { fx_name: 'one', xx_colour: 'red' });
  await answered('POST', '/xx_boxes', { fx_name: 'two', xx_colour: 'red' });
  await unchanged('two records more');
  await imported(withKey);
  await beforeJobs('the key of the Solution, before its index job ends');
  await changed('the key of the Solution, which the duplicate colours make Failed');
  assert.equal(keyOf(store, 'xx_box', 'xx_colourkey').indexStatus, 'Failed');
});

/** A portal host (its /_sim/ administration edits the mappings) with a Web API for one System Administrator application. */
async function portalHost(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'metadata-version-writers-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Metadata version\n');
  process.env[SECRET_VARIABLE] = 'invented';
  const simulator = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    dataverse: {
      enabled: true,
      port: 0,
      tls: false,
      tds: { enabled: false },
      applications: [
        {
          appId: APP,
          displayName: 'Invented',
          secretEnvironmentVariable: SECRET_VARIABLE,
          roles: ['System Administrator'],
        },
      ],
    },
  });
  ownedFixture(t).add(() => simulator.close());
  return { simulator, send: await clientCredentialsCall(simulator.dataverse, APP, 'invented') };
}

/** The Web API and the administration of a portal host, with the checks of `versions`. */
async function portal(t) {
  const { simulator, send } = await portalHost(t);
  const store = simulator.store,
    admin = simulatorAdmin(simulator);
  const answered = async (method, route, body, headers) => {
    const response = await send(method, route, body, headers);
    const text = await response.text();
    assert.ok(response.status < 300, `${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
    return text;
  };
  const administered = async (route, options) => {
    const response = await admin(route, options);
    assert.ok(response.status < 300, `${route}: ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
    return response.body;
  };
  const beside = async () =>
    JSON.parse(await answered('GET', 'accounts?$select=name&$top=1', undefined, ANNOTATED))[VERSION];
  const reported = async () => {
    await store.scheduler.drain();
    return beside();
  };
  const beforeJobs = async (what) => assert.equal(await beside(), digestOf(store.state.mappings), what);
  return { store, answered, administered, beforeJobs, ...versions(store, reported) };
}

test('an organization whose scheduler runs the index job of a key later reports the version of the mappings before and after it', async (t) => {
  const { store, answered, beforeJobs, read, changed } = await portal(t);
  await read('the organization as it starts');
  await answered('POST', 'EntityDefinitions', tableBody('xx_Box'));
  await answered(
    'POST',
    "EntityDefinitions(LogicalName='xx_box')/Attributes",
    stringColumn('xx_Colour', { MaxLength: 50 }),
  );
  await changed('a table and a column more');
  await answered('POST', "EntityDefinitions(LogicalName='xx_box')/Keys", {
    SchemaName: 'xx_ColourKey',
    KeyAttributes: ['xx_colour'],
    DisplayName: label('Colour'),
  });
  await beforeJobs('a key more, read before its index job has to have ended');
  await changed('the key that its index job made Active');
  assert.equal(keyOf(store, 'xx_box', 'xx_colourkey').indexStatus, 'Active');
  await answered('POST', 'DeactivateEntityKey', KEY);
  await changed('the key deactivated');
  await answered('POST', 'ReactivateEntityKey', KEY);
  await beforeJobs('the key reactivated, read before its index job has to have ended');
  await changed('the key made Active again');
  assert.equal(keyOf(store, 'xx_box', 'xx_colourkey').indexStatus, 'Active');
});

test('the mappings, the state import, the reset and the reload of /_sim/ leave the reported version that of the mappings', async (t) => {
  const { answered, administered, read, changed } = await portal(t);
  await read('the organization as it starts');

  await answered('POST', 'EntityDefinitions', tableBody('xx_Box'));
  await changed('a table that the Web API made');
  const local = { logicalName: 'xx_local', entitySet: 'xx_locals', idColumn: 'xx_localid' };
  await administered('/mappings', { method: 'POST', body: local });
  await changed('a mapping that the administration added');
  await administered('/mappings/xx_local', { method: 'PATCH', body: { nameColumn: 'xx_name' } });
  await changed('that mapping with a name column');
  await administered('/mappings/xx_local', { method: 'DELETE' });
  await changed('that mapping removed');

  // Each of these makes the state anew: whatever the mappings are afterwards, the version is theirs.
  const state = await administered('/state/export');
  await administered('/mappings', { method: 'POST', body: local });
  await changed('the mapping added again');
  await administered('/state/import', { method: 'POST', body: state });
  await changed('the exported state, which is without that mapping, imported');
  await administered('/reload', { method: 'POST' });
  await read('the sources reloaded');
  await administered('/reset', { method: 'POST' });
  await read('the state reset');
});

test('a write that changes a mapping where it is and says so gets a version of its own, also when it is undone', async () => {
  const mapping = (name) => ({ logicalName: name, entitySet: `${name}s`, idColumn: `${name}id`, fields: {} });
  const store = new DataStore({
    state: { mappings: { alpha: mapping('alpha'), beta: mapping('beta') }, tables: { alpha: [], beta: [] } },
  });
  const first = globalMetadataVersion(store);
  assert.equal(first, digestOf(store.state.mappings));
  const write = (fn) => store.transact(fn, { tracked: true });
  await write(() => {
    store.state.mappings.alpha.fields.added = { dataverseType: 'int' };
    mappingsChangedInPlace(store);
  });
  const second = globalMetadataVersion(store);
  assert.equal(second, digestOf(store.state.mappings));
  assert.notEqual(second, first);
  // Private transactions that take another table do not bring the version before the write back.
  for (let round = 0; round < 3; round++) {
    await store.transact(
      () => {
        store.state.tables.beta.push({ betaid: `row-${round}` });
      },
      { isolated: true },
    );
    assert.equal(globalMetadataVersion(store), second);
  }
  await assert.rejects(
    write(() => {
      store.state.mappings.alpha.fields.refused = { dataverseType: 'int' };
      mappingsChangedInPlace(store);
      assert.equal(globalMetadataVersion(store), digestOf(store.state.mappings), 'inside the write');
      throw new Error('refused');
    }),
    /refused/,
  );
  assert.equal(globalMetadataVersion(store), second);
  assert.equal(second, digestOf(store.state.mappings));
});

test('a preset of a data pack that brings a table, or the table with a column more, gets a version of its own', async () => {
  // The documented route of a pack to a table definition: a preset with `mappings`, applied with the pack library.
  const pack = (id, fields) => ({
    id,
    name: 'Invented pack',
    description: 'Invented records for this test',
    matches: () => true,
    presets: () => ({
      [`${id}-items`]: {
        name: 'Invented items',
        description: 'One table with one row',
        mappings: { xx_item: { entitySet: 'xx_items', idColumn: 'xx_itemid', fields } },
        tables: { xx_item: [{ xx_itemid: '11111111-1111-4111-8111-111111111111', xx_name: 'Invented' }] },
      },
    }),
    generators: {},
    personas: [],
    plugins: [],
  });
  const library = presetLibrary({
    packs: [
      pack('first', { xx_name: { dataverseType: 'nvarchar' } }),
      pack('second', { xx_name: { dataverseType: 'nvarchar' }, xx_size: { dataverseType: 'int' } }),
    ],
  });
  const store = new DataStore();
  const seen = [globalMetadataVersion(store)];
  assert.equal(seen[0], digestOf(store.state.mappings));
  for (const preset of ['first-items', 'second-items']) {
    await store.applyPreset(preset, { generatedPresets: library });
    const version = globalMetadataVersion(store);
    assert.equal(version, digestOf(store.state.mappings), preset);
    assert.ok(!seen.includes(version), `${preset}: a version of its own`);
    seen.push(version);
  }
  assert.deepEqual(Object.keys(store.state.mappings.xx_item.fields), ['xx_name', 'xx_size']);
});

test('a transaction that changes a mapping where it is and logs no metadata write gets a version of its own', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-version-in-place-'));
  ownedFixture(t).add(() => fs.rm(directory, { recursive: true, force: true }));
  const mapping = (name) => ({ logicalName: name, entitySet: `${name}s`, idColumn: `${name}id`, fields: {} });
  const kinds = {
    plain: {},
    tracked: { tracked: true },
    journaled: { incremental: true },
    private: { isolated: true },
  };
  for (const kept of ['in memory', 'in a file'])
    for (const [kind, options] of Object.entries(kinds)) {
      const what = `a ${kind} transaction of a store ${kept}`;
      const state = { mappings: { alpha: mapping('alpha'), beta: mapping('beta') }, tables: { alpha: [], beta: [] } };
      const file = kept === 'in a file' ? path.join(directory, `${kind}.json`) : undefined;
      const store = await new DataStore({ file, state }).init();
      const seen = [globalMetadataVersion(store)];
      const changed = (step) => {
        const version = globalMetadataVersion(store);
        assert.equal(version, digestOf(store.state.mappings), `${what}, ${step}: the version of the mappings`);
        assert.ok(!seen.includes(version), `${what}, ${step}: a version of its own`);
        seen.push(version);
      };
      // Project code that edits the definition it reads from the state, as store.state gives it.
      await store.transact(() => {
        store.state.mappings.alpha.fields.added = { dataverseType: 'int' };
      }, options);
      changed('a column more');
      await store.transact(() => {
        store.state.mappings.alpha.fields.added.maxLength = 10;
        store.state.tables.beta.push({ betaid: 'beside' });
      }, options);
      changed('a property of that column, beside a row');
      // A transaction that takes the mappings and changes none keeps the version, and nothing is digested whole.
      const digests = store.work.mappingDigests;
      await store.transact(() => {
        assert.equal(store.state.mappings.alpha.fields.added.maxLength, 10);
        store.state.tables.beta.push({ betaid: 'only a row' });
      }, options);
      assert.equal(globalMetadataVersion(store), seen.at(-1), `${what}: rows alone`);
      assert.equal(store.work.mappingDigests, digests, `${what}: rows alone, no digest`);
      // A change that the transaction takes back with its failure is no change.
      await assert.rejects(
        store.transact(() => {
          store.state.mappings.beta.fields.refused = { dataverseType: 'int' };
          throw new Error('refused');
        }, options),
        /refused/,
      );
      assert.equal(globalMetadataVersion(store), seen.at(-1), `${what}: refused`);
      assert.equal(seen.at(-1), digestOf(store.state.mappings), `${what}: refused, the mappings as before`);
      await store.close?.();
    }
});

/**
 * Reads the version inside every transaction of `store` from here on, around the transaction's own code. `before` is
 * read once every mapping was taken, as a plug-in step or an earlier part of a request that reads the definitions takes
 * them: the version then knows the mappings by the objects that the transaction works on. `after` is read when that code
 * has ended, also with a failure, beside the digest of the mappings as they are then (`real`). Answers `take`, which
 * gives the readings of the transactions that ended since it was last called.
 */
function versionsInside(store) {
  const readings = [];
  const transact = store.transact.bind(store);
  store.transact = (fn, options) =>
    transact(() => {
      const taken = Object.values(store.state.mappings ?? {}).length;
      const before = globalMetadataVersion(store);
      const read = (failed) =>
        readings.push({
          taken,
          before,
          after: globalMetadataVersion(store),
          real: digestOf(untracked(store.state.mappings ?? {})),
          failed,
        });
      let result;
      try {
        result = fn();
      } catch (error) {
        read(true);
        throw error;
      }
      if (typeof result?.then !== 'function') {
        read(false);
        return result;
      }
      return result.then(
        (value) => {
          read(false);
          return value;
        },
        (error) => {
          read(true);
          throw error;
        },
      );
    }, options);
  return { take: () => readings.splice(0) };
}

/**
 * The transactions of one operation read the version of the mappings as they were inside (`after` is `real`), and at
 * least one of them changed a mapping. The version after the commit is the one of the committed mappings.
 */
function assertSeenInside(store, readings, what) {
  assert.ok(readings.length > 0, `${what}: ran in a transaction`);
  for (const { after, real } of readings)
    assert.equal(after, real, `${what}: the version inside the transaction is the one of its mappings`);
  const changing = readings.filter(({ before, real }) => real !== before);
  assert.ok(changing.length > 0, `${what}: changed a mapping`);
  for (const { before, after } of changing) assert.notEqual(after, before, `${what}: another version inside`);
  assert.equal(globalMetadataVersion(store), digestOf(store.state.mappings), `${what}: the version after the commit`);
}

test('a definition write that puts the columns of the metadata API back onto a mapping reports their version inside its transaction', async (t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  const { request } = await startAdminApi(t, store);
  const made = async (path, body) => {
    const response = await request('POST', path, body);
    assert.ok(response.status < 300, `POST ${path}: ${response.status} ${JSON.stringify(response.json)}`);
  };
  await made('/EntityDefinitions', tableBody('xx_Box'));
  await made(`${BOX}/Attributes`, stringColumn('xx_Colour', { MaxLength: 50 }));
  // A mapping that a preset or a reload of the sources replaced is without the column that the metadata API created.
  const withoutColumn = () =>
    store.transact(() => {
      delete store.state.mappings.xx_box.fields.xx_colour;
    });
  await withoutColumn();
  assert.equal(globalMetadataVersion(store), digestOf(store.state.mappings));
  const inside = versionsInside(store);
  // Every definition write first puts such columns back. This one is then refused: the column is there again.
  const refused = await request('POST', `${BOX}/Attributes`, stringColumn('xx_Colour', { MaxLength: 50 }));
  assert.ok(refused.status >= 400, `a column that exists: ${refused.status}`);
  const readings = inside.take();
  assert.ok(
    readings.some(({ failed }) => failed),
    'the refused write ran in a transaction',
  );
  assertSeenInside(store, readings, 'a refused column');
  assert.equal(store.state.mappings.xx_box.fields.xx_colour, undefined, 'the refused write is taken back');
  // A write that is accepted puts the column back for good, beside its own.
  await made(`${BOX}/Attributes`, stringColumn('xx_Size', { MaxLength: 50 }));
  assertSeenInside(store, inside.take(), 'another column');
  assert.ok(store.state.mappings.xx_box.fields.xx_colour, 'the column of the metadata API is back');
});

test('an imported Solution that changes a mapping where it is and logs no metadata write reports the version inside its transaction', async (t) => {
  const source = await webApi(t);
  const solution = async (name) => {
    const publishers = "/publishers?$select=publisherid&$filter=uniquename eq 'xx_pub'";
    if (!(await source.answered('GET', publishers)).value.length)
      await source.answered('POST', '/publishers', {
        uniquename: 'xx_pub',
        friendlyname: 'XX',
        customizationprefix: 'xx',
        customizationoptionvalueprefix: 10000,
      });
    const [{ publisherid }] = (await source.answered('GET', publishers)).value;
    await source.answered('POST', '/solutions', {
      uniquename: name,
      friendlyname: name,
      version: '1.0.0.0',
      'publisherid@odata.bind': `/publishers(${publisherid})`,
    });
    return { 'MSCRM.SolutionUniqueName': name };
  };
  const exported = async (SolutionName) =>
    (await source.answered('POST', '/ExportSolution', { SolutionName, Managed: true })).ExportSolutionFile;
  // Two managed Solutions with the same table, and a later version of the first with other table properties.
  const first = await solution('xx_first');
  await source.answered('POST', '/EntityDefinitions', tableBody('xx_Box'), first);
  await source.answered('POST', `${BOX}/Attributes`, stringColumn('xx_Colour', { MaxLength: 50 }), first);
  const lower = await exported('xx_first');
  await solution('xx_second');
  const { MetadataId } = await source.answered('GET', `${BOX}?$select=MetadataId`);
  await source.answered('POST', '/AddSolutionComponent', {
    ComponentId: MetadataId,
    ComponentType: 1,
    SolutionUniqueName: 'xx_second',
    AddRequiredComponents: false,
  });
  const upper = await exported('xx_second');
  await source.answered(
    'PUT',
    BOX,
    { ...tableBody('xx_Box'), IsAuditEnabled: { Value: true, CanBeChanged: true }, ChangeTrackingEnabled: true },
    { 'MSCRM.MergeLabels': 'true' },
  );
  const lowerAudited = await exported('xx_first');
  // A Solution that brings one web resource and no table.
  const resources = await solution('xx_resources');
  await source.answered(
    'POST',
    '/webresourceset',
    { name: 'xx_one.js', displayname: 'One', webresourcetype: 3, content: Buffer.from('1').toString('base64') },
    resources,
  );
  const withResource = await exported('xx_resources');

  const { store, answered } = await webApi(t);
  const imported = (CustomizationFile, OverwriteUnmanagedCustomizations = false) =>
    answered('POST', '/ImportSolution', {
      OverwriteUnmanagedCustomizations,
      PublishWorkflows: false,
      ImportJobId: randomUUID(),
      CustomizationFile,
    });
  await imported(lower);
  await imported(upper);
  assert.equal(globalMetadataVersion(store), digestOf(store.state.mappings));
  const inside = versionsInside(store);
  const logged = () => store.state.dataverse.metadataLog.length;

  // The layer below the top one is imported again: its columns are kept, and its table properties are written.
  let writes = logged();
  await imported(lowerAudited, true);
  assert.equal(logged(), writes, 'the import of the lower layer logs no metadata write');
  assert.equal(store.state.mappings.xx_box.dataverseMetadata.ChangeTrackingEnabled, true);
  assertSeenInside(store, inside.take(), 'the table properties of a lower layer');

  // The mapping of the component table gets the facts of the table definition with the first row of a Solution.
  writes = logged();
  const facts = JSON.stringify(store.state.mappings.webresource);
  await imported(withResource);
  assert.equal(logged(), writes, 'the import of a web resource logs no metadata write');
  assert.notEqual(JSON.stringify(store.state.mappings.webresource), facts, 'the mapping of the component table');
  assertSeenInside(store, inside.take(), 'a web resource');
});

test('a managed identity that /_sim/ adds reports the version inside its transaction when the mapping of the table gets columns', async (t) => {
  const { simulator } = await portalHost(t);
  const store = simulator.store,
    admin = simulatorAdmin(simulator);
  assert.ok(store.state.mappings.managedidentity.fields.subjectscope, 'the organization seeded the table');
  // A mapping of the table that a preset or a Solution brought is without columns of the platform's.
  await store.transact(() => {
    delete store.state.mappings.managedidentity.fields.subjectscope;
  });
  assert.equal(globalMetadataVersion(store), digestOf(store.state.mappings));
  const inside = versionsInside(store);
  const created = await admin('/dataverse/managed-identities', {
    method: 'POST',
    body: {
      clientId: '77777777-7777-4777-8777-777777777777',
      displayName: 'Invented',
      roles: ['System Administrator'],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(store.state.mappings.managedidentity.fields.subjectscope, 'the column is back');
  assertSeenInside(store, inside.take(), 'a managed identity more');
});
