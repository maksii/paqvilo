// @test-kind contract: Paqvilo's own cost of a request: work that belongs to the request does not grow with the number of tables, rows, answered rows or pages beside it. Counted, never timed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { createMappedTables, createSolutionMetadataOverlay } from '../lib/dataverse-solution-metadata.mjs';
import { createFlowRunStore } from '../lib/flow-runs.mjs';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { evaluateApply } from '../lib/odata-query.mjs';
import { createScheduler, fixedClock, sequentialIds } from '../lib/runtime-clock.mjs';
import { stateTrackingChecks } from '../lib/state-tracking.mjs';
import { createWebApiFormatter } from '../lib/webapi-format.mjs';
import { webApiPolicy } from '../lib/webapi-policy.mjs';
import { workOf } from '../lib/work-counter.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

// Every tracked transaction also keeps whole copies and compares them when it ends.
test.before(() => {
  stateTrackingChecks.verify = true;
});
test.after(() => {
  stateTrackingChecks.verify = false;
});

const guid = (kind, n) => `${kind.padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const text = { dataverseType: 'nvarchar' };

/** Two related tables with `rows` rows each (`groups` of the one the other refers to), and `tables` tables that no request names. */
function inventedState({ tables = 0, rows = 3, groups = rows } = {}) {
  const state = emptyState();
  state.mappings.x_group = {
    logicalName: 'x_group',
    entitySet: 'x_groups',
    idColumn: 'x_groupid',
    nameColumn: 'x_name',
    fields: { x_name: text },
  };
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    fields: { x_name: text, x_kind: text, x_groupid: { dataverseType: 'lookup', targets: ['x_group'] } },
    relationships: {
      x_groupid: { entity: 'x_group', from: 'x_groupid', to: 'x_groupid', many: false, schemaName: 'x_group_item' },
    },
  };
  state.mappings.x_group.relationships = {
    x_group_item: { entity: 'x_item', from: 'x_groupid', to: 'x_groupid', many: true, schemaName: 'x_group_item' },
  };
  state.tables.x_group = Array.from({ length: groups }, (_, n) => ({ x_groupid: guid('a1', n), x_name: `Group ${n}` }));
  state.tables.x_item = Array.from({ length: rows }, (_, n) => ({
    x_itemid: guid('b1', n),
    x_name: `Item ${n}`,
    x_kind: n % 2 ? 'odd' : 'even',
    x_groupid: { id: guid('a1', n % 3), logical_name: 'x_group' },
  }));
  for (let n = 0; n < tables; n++) {
    state.mappings[`x_other${n}`] = {
      logicalName: `x_other${n}`,
      entitySet: `x_others${n}`,
      idColumn: `x_other${n}id`,
      fields: { x_name: text },
    };
    state.tables[`x_other${n}`] = [{ [`x_other${n}id`]: guid('c1', n), x_name: 'Untouched' }];
  }
  return state;
}

const APP = '55555555-5555-4555-8555-555555555555';
async function service(t, options) {
  const signedIn = await signedInDataverse(t, {
    app: APP,
    secret: 'X_BOUNDED_WORK_SECRET',
    state: inventedState(options),
  });
  return { ...signedIn, request: jsonRequests(signedIn) };
}

/** What `run` adds to the work counters of `store`. */
async function workDelta(store, run) {
  const before = { ...workOf(store) };
  await run();
  await store.queue;
  return Object.fromEntries(Object.entries(workOf(store)).map(([name, count]) => [name, count - before[name]]));
}

test('metadata reads inside one write compare the Solution components and mappings once, and see every change at once', async () => {
  const state = inventedState({ tables: 20 });
  let compared = 0;
  const counted = (row, column, value) =>
    Object.defineProperty(row, column, { enumerable: true, configurable: true, get: () => (compared++, value) });
  state.tables.systemform = [{ formid: 'f-0', name: 'Main' }];
  state.dataverse = { sourceSolutionComponents: { baseline: { 'systemform/f-0': {} } } };
  const store = await new DataStore({ state }).init();
  counted(store.state.tables.systemform[0], 'name', 'Main');
  const tracker = () => store.stateTracker,
    overlay = createSolutionMetadataOverlay({ tracker }),
    mapped = createMappedTables({ tracker }),
    base = { entities: {}, forms: [{ id: 'f-0', entity: 'x_item', name: 'Main' }] },
    read = () => mapped(overlay(base, store.state), store.state);
  read();
  const reads = async (times) => {
    compared = 0;
    await store
      .transact(
        () => {
          for (let n = 0; n < times; n++) {
            store.insertRow('x_item', store.tableRows('x_item'), { x_itemid: guid('b2', n), x_name: 'New' });
            read();
          }
          throw new Error('rolled back');
        },
        { tracked: true },
      )
      .catch((error) => assert.equal(error.message, 'rolled back'));
    return compared;
  };
  const once = await reads(1);
  assert.ok(once > 0, 'the first read of a transaction compares the components');
  assert.equal(await reads(40), once, 'the reads after it compare only what the transaction reached');

  // A change is seen by the next read of the same transaction, and its rollback by the first read after it.
  await assert.rejects(
    store.transact(
      () => {
        read();
        store.state.tables.systemform.push({ formid: 'f-1', name: 'Second' });
        const form = store.state.tables.systemform[0];
        Object.defineProperty(form, 'name', { enumerable: true, configurable: true, writable: true, value: 'Renamed' });
        assert.deepEqual(
          read().forms.map((item) => item.name),
          ['Renamed'],
        );
        form.name = 'Renamed again';
        assert.equal(read().forms[0].name, 'Renamed again', 'a row taken before the last read can still change');
        store.state.mappings.x_new = { logicalName: 'x_new', idColumn: 'x_newid', fields: { x_first: text } };
        assert.ok(read().entities.x_new.fields.x_first);
        store.state.mappings.x_new.fields.x_second = text;
        assert.ok(read().entities.x_new.fields.x_second);
        delete store.state.mappings.x_other3;
        assert.equal(read().entities.x_other3, undefined);
        throw new Error('rolled back');
      },
      { tracked: true },
    ),
    { message: 'rolled back' },
  );
  const after = read();
  assert.equal(after.forms[0].name, 'Main');
  assert.equal(after.entities.x_new, undefined);
  assert.ok(after.entities.x_other3);
});

test('a flow run writes its history without copying the state, and a failed write leaves none of it', async (t) => {
  const store = await new DataStore({ state: inventedState({ tables: 20 }), ids: sequentialIds() }).init(),
    scheduler = createScheduler({ clock: fixedClock(), manual: true });
  ownedFixture(t).add(() => scheduler.close());
  const runs = createFlowRunStore({ store, scheduler, diagnostic: () => {} });
  const work = await workDelta(store, async () => {
    const run = await runs.start({ processId: guid('f1', 1), trigger: 'Automated' });
    assert.equal((await runs.complete(run.id, { status: 'Succeeded' })).status, 'Succeeded');
  });
  assert.equal(work.stateCopies, 0);
  const before = store.snapshot();
  await assert.rejects(
    store.transact(async () => {
      await runs.start({ processId: guid('f1', 2), trigger: 'Automated' });
      throw new Error('rolled back');
    }),
    { message: 'rolled back' },
  );
  assert.deepEqual(store.snapshot(), before);
});

const WRITES = {
  update: (request) => request('PATCH', `x_items(${guid('b1', 0)})`, { x_name: 'Changed' }),
  'create with a bind': (request) =>
    request('POST', 'x_items', { x_name: 'New', 'x_groupid@odata.bind': `/x_groups(${guid('a1', 1)})` }),
  associate: (request, origin) =>
    request('POST', `x_groups(${guid('a1', 2)})/x_group_item/$ref`, {
      '@odata.id': `${origin}/api/data/v9.2/x_items(${guid('b1', 0)})`,
    }),
  changeset: (request, origin) => changesetCreate(request, origin, { x_name: 'In a changeset' }),
};
/** One create as the only request of a changeset. */
function changesetCreate(request, origin, record) {
  return request(
    'POST',
    '$batch',
    [
      '--batch_x',
      'Content-Type: multipart/mixed;boundary=changeset_x',
      '',
      '--changeset_x',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      'Content-ID: 1',
      '',
      `POST ${origin}/api/data/v9.2/x_items HTTP/1.1`,
      'Content-Type: application/json',
      '',
      JSON.stringify(record),
      '--changeset_x--',
      '--batch_x--',
      '',
    ].join('\r\n'),
    { 'content-type': 'multipart/mixed;boundary=batch_x' },
  );
}
test('a write backs up the tables it changes, not every table of the environment', async (t) => {
  const members = async (tables) => {
    const { api, store, request } = await service(t, { tables });
    const counts = {};
    for (const [name, write] of Object.entries(WRITES)) {
      await write(request, api.origin); // what only the first request of a runtime reads
      const work = await workDelta(store, async () => {
        const answer = await write(request, api.origin);
        assert.ok(answer.status < 300, `${name}: ${answer.status} ${answer.text}`);
        assert.doesNotMatch(answer.text, /HTTP\/1\.1 [45]/);
      });
      counts[name] = [work.stateCopies, work.backupMembers];
    }
    return counts;
  };
  assert.deepEqual(await members(60), await members(5));
});

test('a changeset that sets a lookup does not copy the table the lookup refers to', async (t) => {
  const copied = async (groups) => {
    const { api, store, request } = await service(t, { groups });
    const create = (n) =>
      changesetCreate(request, api.origin, { x_name: 'New', 'x_groupid@odata.bind': `/x_groups(${guid('a1', n)})` });
    await create(1);
    const work = await workDelta(store, async () => assert.doesNotMatch((await create(1)).text, /HTTP\/1\.1 [45]/));
    assert.match(
      (await create(9001)).text,
      /HTTP\/1\.1 [45]/,
      'a lookup to a row that does not exist is still refused',
    );
    assert.equal(store.state.tables.x_item.length, 5);
    return work.backupRows;
  };
  assert.equal(await copied(300), await copied(3));
});

/** How often `run` asks `store` for a column definition: a filter asks for each row it reads. */
async function definitionReads(store, run) {
  let read = 0;
  const { fieldDefinition } = store;
  store.fieldDefinition = function (...args) {
    read++;
    return fieldDefinition.apply(this, args);
  };
  try {
    await run();
  } finally {
    store.fieldDefinition = fieldDefinition;
  }
  return read;
}

test('an upsert by primary key asks for its row by key instead of filtering the table', async (t) => {
  const reads = async (rows) => {
    const { store, request } = await service(t, { rows });
    // Registered steps, none of them on this table.
    store.pluginPipeline = () => undefined;
    store.pluginPipelineActive = () => false;
    const upsert = async (n) =>
      assert.equal((await request('PATCH', `x_items(${guid('b1', n)})`, { x_name: 'A' })).status, 204);
    await upsert(1);
    return [await definitionReads(store, () => upsert(1)), await definitionReads(store, () => upsert(9001))];
  };
  assert.deepEqual(await reads(400), await reads(40));
});

test('a read with a synchronous step copies no table, and the step cannot change a stored row through the answer', async () => {
  const store = await new DataStore({ state: inventedState({ rows: 50 }) }).init(),
    before = store.snapshot(),
    stages = [];
  store.pluginPipelineActive = ({ entity }) => entity === 'x_item';
  store.pluginPipeline = (context) => {
    stages.push(`${context.operation} ${context.stage}`);
    if (context.stage !== 40) return;
    const [entity] = context.collection?.entities ?? [context.holder.entity];
    entity.attributes.x_name = 'Changed by the step';
    if (entity.attributes.x_groupid) entity.attributes.x_groupid.name = 'Changed by the step';
  };
  const admin = { admin: true };
  const work = await workDelta(store, async () => {
    const page = await store.readOperation(() => store.query('x_items', { $select: 'x_name', $top: '5' }, admin));
    assert.equal(page.value[0].x_name, 'Changed by the step');
    const row = await store.readOperation(() => store.readRecord('x_item', guid('b1', 7), admin));
    assert.equal(row.x_name, 'Changed by the step');
  });
  assert.deepEqual(
    stages,
    ['retrievemultiple', 'retrieve'].flatMap((name) => [10, 20, 40].map((stage) => `${name} ${stage}`)),
  );
  assert.deepEqual([work.stateCopies, work.backupRows], [0, 0]);
  assert.deepEqual(store.snapshot(), before);
});

test('a read with a synchronous step copies no table it only joins, expands or names', async () => {
  const state = inventedState({ rows: 50 });
  Object.assign(state.mappings, {
    x_link: { logicalName: 'x_link', entitySet: 'x_links', idColumn: 'x_linkid', fields: {} },
    x_bare: { logicalName: 'x_bare', entitySet: 'x_bares', idColumn: 'x_bareid', nameColumn: 'x_name', fields: {} },
  });
  state.mappings.x_item.relationships.x_item_groups = {
    entity: 'x_group',
    from: 'x_itemid',
    to: 'x_groupid',
    many: true,
    intersect: { entity: 'x_link', from: 'x_itemid', to: 'x_groupid' },
  };
  state.tables.x_link = [{ x_linkid: guid('e1', 1), x_itemid: guid('b1', 0), x_groupid: guid('a1', 2) }];
  state.tables.x_bare = [
    { x_bareid: guid('e2', 1), x_name: 'Bare', x_groupid: { id: guid('a1', 1), logical_name: 'x_group' } },
  ];
  const store = await new DataStore({ state }).init(),
    admin = { admin: true };
  store.pluginPipelineActive = () => true;
  store.pluginPipeline = () => undefined;
  const link = '<link-entity name="x_group" from="x_groupid" to="x_groupid" alias="g"><attribute name="x_name"/>';
  const reads = {
    'joined table': () =>
      store.fetchXml(
        `<fetch><entity name="x_item"><attribute name="x_name"/>${link}</link-entity></entity></fetch>`,
        admin,
      ),
    'generated name of a lookup without a definition': () =>
      store.fetchXml('<fetch><entity name="x_bare"><attribute name="x_groupidname"/></entity></fetch>', admin, {
        portalRequest: true,
      }),
    'expanded intersect table': () =>
      store.query('x_items', { $expand: 'x_item_groups($select=x_name)', $top: '1' }, admin),
    'column of a table without definitions': () => store.query('x_bares', { $filter: "x_name eq 'Bare'" }, admin),
  };
  for (const [name, read] of Object.entries(reads)) {
    const work = await workDelta(store, async () => {
      const answer = await store.readOperation(read);
      assert.ok((answer.value ?? answer.entities).length, name);
    });
    assert.deepEqual([work.stateCopies, work.backupRows], [0, 0], name);
  }
});

test('a step that writes during a read still rolls its write back with the failed read', async () => {
  const store = await new DataStore({ state: inventedState() }).init(),
    before = store.snapshot();
  store.pluginPipelineActive = ({ entity, operation }) => entity === 'x_item' && operation === 'retrieve';
  store.pluginPipeline = (context) => {
    if (context.stage !== 40) return;
    store.tableRows('x_item')[7 % 3].x_name = 'Written by the step';
    throw new Error('the step failed');
  };
  await assert.rejects(
    async () => store.transact(() => store.readRecord('x_item', guid('b1', 1), { admin: true }), { tracked: true }),
    { message: 'the step failed' },
  );
  assert.deepEqual(store.snapshot(), before);
});

test('a FetchXML answer resolves the generated name of a lookup once per column, however many rows it has', () => {
  const portal = {
    settings: { 'Webapi/x_item/enabled': 'true', 'Webapi/x_item/fields': 'x_name,x_groupid,x_groupidname' },
    webApiIdentity: {},
    webApiEntities: {},
  };
  const resolutions = (rows) => {
    const state = inventedState({ rows });
    // No definition: only a stored value tells that the column is a lookup, which can take a scan of the table.
    delete state.mappings.x_item.fields.x_groupid;
    state.mappings.x_item.relationships = {};
    const store = new DataStore({ state });
    let asked = 0;
    const resolve = store.fetchLookupDisplayField;
    store.fetchLookupDisplayField = function (...args) {
      asked++;
      return resolve.apply(this, args);
    };
    const policy = webApiPolicy(portal, store, 'x_item'),
      formatter = createWebApiFormatter({ store }),
      columns = ['x_name', 'x_groupidname'].map((name) => ({ key: name, entity: 'x_item', attribute: name })),
      info = { root: 'x_item', idColumn: 'x_itemid', aggregate: false, columns };
    const answered = state.tables.x_item.map((row) => {
      const answer = { x_name: 'Item', x_groupidname: 'Group', 'g.x_name': 'Linked', 'g.x_groupidname': 'Linked' };
      assert.deepEqual(Object.keys(policy.projectFetch(answer)), ['x_name', 'x_groupidname']);
      return formatter.formatFetchRow({ x_itemid: row.x_itemid, x_name: row.x_name, x_groupidname: 'Group' }, info, {
        authoredPortalFetchXml: true,
      });
    });
    assert.ok(answered.every((row) => row.x_groupidname === 'Group'));
    return asked;
  };
  assert.equal(resolutions(200), resolutions(2));
});

// @test-kind security: the generated name of a lookup stays behind the column permission of its lookup
test('remembering a generated lookup name keeps the column permission of the lookup', () => {
  const store = new DataStore({ state: inventedState() });
  const refused = webApiPolicy(
    { settings: { 'Webapi/x_item/enabled': 'true', 'Webapi/x_item/fields': 'x_name' }, webApiEntities: {} },
    store,
    'x_item',
  );
  for (let n = 0; n < 2; n++) {
    const answer = refused.projectFetch({ x_name: 'Item', x_groupidname: 'Group', _x_groupid_value: guid('a1', 1) });
    assert.deepEqual(answer, { x_name: 'Item' });
    assert.throws(() => refused.assertFetch('x_groupidname'), { status: 403 });
  }
});

test('$apply resolves each group column once, and still refuses dates in a column without a definition', () => {
  const evaluate = (rows, definition = { dataverseType: 'nvarchar' }, value = (n) => `Value ${n % 3}`) => {
    let resolved = 0;
    const answer = evaluateApply(
      [
        {
          kind: 'groupby',
          properties: [['x_kind'], ['x_groupid', 'x_name']],
          aggregates: [{ method: '$count', alias: 'total' }],
        },
      ],
      Array.from({ length: rows }, (_, n) => ({ x_kind: value(n), 'x_groupid/x_name': `Group ${n % 2}` })),
      {
        mapping: { nameColumn: 'x_name' },
        pathValue: (row, segments) => row[segments.join('/')],
        pathDefinition: () => (resolved++, definition),
        targetLogicalName: () => 'x_group',
      },
    );
    return { resolved, groups: answer.rows.length };
  };
  assert.equal(evaluate(600).groups, 6);
  assert.equal(evaluate(600).resolved, evaluate(6).resolved);
  assert.throws(() => evaluate(6, null, () => '2031-05-05T10:00:00Z'), /groupby with datetime values/);
  assert.throws(() => evaluate(6, { dataverseType: 'datetime' }), /groupby with datetime values/);
});

test('$apply over the Dataverse Web API reads the column metadata of a table once', async (t) => {
  const reads = async (rows) => {
    const { store, request } = await service(t, { rows });
    const answers = [];
    for (const [apply, groups] of [
      ['groupby((x_kind),aggregate($count as total))', 2],
      ['groupby((x_groupid/x_name),aggregate($count as total))', 3],
      ["filter(x_kind eq 'odd')/groupby((x_groupid/x_name))", 3],
    ])
      answers.push(
        await definitionReads(store, async () => {
          const answer = await request('GET', `x_items?$apply=${encodeURIComponent(apply)}`);
          assert.equal(answer.status, 200, answer.text);
          assert.equal(answer.json.value.length, groups);
        }),
      );
    return answers;
  };
  assert.deepEqual(await reads(300), await reads(30));
});

test('a page render looks for the file of a page copy only where the copy has a script', (t) => {
  const page = (n, html) => ({
    id: guid('d1', n),
    parentId: n ? guid('d1', 0) : null,
    url: n ? `/p${n}/` : '/',
    name: `Page ${n}`,
    title: `Page ${n}`,
    html,
    metadata: { id: guid('d1', n), adx_parentpageid: n ? guid('d1', 0) : undefined, _file: `/invented/Page-${n}.yml` },
  });
  const pages = Array.from({ length: 30 }, (_, n) =>
    page(n, n === 4 ? '<script src="/x.js"></script>' : '<p>Text</p>'),
  );
  const renderer = createPortalRenderer({
    templates: {},
    snippets: {},
    settings: {},
    pages,
    webFiles: [],
    records: [],
    weblinks: {},
    sitemarkers: {},
    website: {},
    pageTemplates: [],
  });
  renderer.contextForPage(pages[5], '/p5/'); // the first render indexes the source files once
  const looked = new Set(),
    exists = fs.existsSync;
  t.mock.method(fs, 'existsSync', (file) => {
    if (String(file).startsWith('/invented/')) looked.add(file);
    return exists(file);
  });
  let find = 0;
  pages.find = function (...args) {
    find++;
    return Array.prototype.find.apply(this, args);
  };
  const context = renderer.contextForPage(pages[5], '/p5/');
  // The copy of a page beside the request is annotated when a template reads it (page-copy-annotation.test.mjs): no
  // file is looked for until then, and reading every copy looks for the file of the copy with a script only.
  assert.deepEqual([...looked], []);
  for (const child of context.sitemap.root.children) assert.equal(typeof child.adx_copy, 'string');
  assert.deepEqual([...looked], ['/invented/Page-4.copy.html']);
  assert.ok(find < pages.length, `the page list was searched ${find} times for ${pages.length} pages`);
  assert.equal(context.page.adx_copy, '<p>Text</p>');
  assert.equal(context.page.adx_parentpageid.name, 'Page 0');
  assert.deepEqual(
    context.page.breadcrumbs.map((crumb) => crumb.name),
    ['Page 0'],
  );
  assert.equal(context.sitemap.root.children.length, 29);
});
