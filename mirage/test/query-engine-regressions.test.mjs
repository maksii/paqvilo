// @test-kind contract: reproduced defects of the FetchXML engine, the Web API policy and their value rules, over invented tables
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { parseDataverseRoute } from '../lib/dataverse-odata.mjs';
import {
  compareSortKeys,
  dateOperatorPredicate,
  formattedValue,
  likeMatcher,
  makeSortKey,
} from '../lib/dataverse-values.mjs';

import { exactNumeric } from '../lib/exact-numeric.mjs';
import { executeFetch, parseXmlDocument, planFetch } from '../lib/fetchxml-engine.mjs';
import { zoneOffsetFunction } from '../lib/portal-query-time-zone.mjs';
import { SolutionFileCache } from '../lib/solution-cache.mjs';
import { parseWebApiRoute } from '../lib/webapi-handler.mjs';
import { webApiPolicy } from '../lib/webapi-policy.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';

const G = (n) => `00100000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VISITOR = G(2);
const text = { dataverseType: 'nvarchar' };

/** A loopback portal over invented tables; every table is readable by the signed-in visitor. */
async function portal(t, { webApi, mappings, tables, observed }) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-query-regressions-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), 'adx_websiteid: site\nadx_name: Query regressions\n');
  await fs.writeFile(
    path.join(directory, 'sitesetting.yml'),
    Object.entries(webApi)
      .flatMap(([table, fields]) => [
        `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'`,
        `- adx_name: Webapi/${table}/fields\n  adx_value: '${fields}'`,
      ])
      .join('\n'),
  );
  const app = await createSimulator({
    sourceDir: directory,
    watch: false,
    ...(observed ? { observed: { evidence: 'invented fixture', ...observed } } : {}),
    initial: {
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' }, ...mappings },
      tables: { contact: [{ contactid: VISITOR, fullname: 'Visitor' }], ...tables },
      permissions: Object.keys(webApi).map((entity) => ({
        id: entity,
        entity,
        scope: 'global',
        roles: ['Reader'],
        operations: ['read', 'create'],
      })),
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  ownedFixture(t).add(() => app.close());
  const headers = signInHeaders(app, VISITOR, { roles: ['Reader'] });
  const get = async (route, extra = {}) => {
    const response = await fetch(app.url + route, { headers: { ...headers, ...extra } });
    return { status: response.status, body: await response.json() };
  };
  return { app, get, fetchXml: (set, xml) => get(`/_api/${set}?fetchXml=${encodeURIComponent(xml)}`) };
}

/** The query engine over plain rows, with no store in between. */
const run = (xml, data, { idColumns = {}, definitions = {} } = {}) =>
  executeFetch(planFetch(parseXmlDocument(xml, { root: 'fetch' }), { profile: 'portal' }), {
    mapping: (name) => ({ logicalName: name, idColumn: idColumns[name] ?? `${name}id`, relationships: {} }),
    readableRows: (name) => data[name],
    tableRows: (name) => data[name],
    definition: (_table, attribute) => definitions[attribute],
    identity: {},
    settings: {},
    now: 0,
  });

const things = () => ({
  webApi: { thing: 'thingid,title', other: 'otherid,name,secret,thingid' },
  mappings: {
    thing: { entitySet: 'things', idColumn: 'thingid', nameColumn: 'title', fields: { title: text, secret: text } },
    other: {
      entitySet: 'others',
      idColumn: 'otherid',
      nameColumn: 'name',
      fields: { name: text, secret: text, thingid: { dataverseType: 'uniqueidentifier' } },
    },
  },
  tables: {
    thing: [{ thingid: G(10), title: 'A', secret: 'PRIVATE' }],
    other: [{ otherid: G(20), name: 'linked', thingid: G(10) }],
  },
});

// @test-kind security: a FetchXML alias inside a semi-join link must not admit a column the site did not enable
test('an alias inside a semi-join link admits no column of the root table', async (t) => {
  const { fetchXml: portalFetch } = await portal(t, things());
  // Only a site that keeps the documented link types answers all and not any; an all link needs a filter.
  const { fetchXml: documentedFetch } = await portal(t, {
    ...things(),
    observed: { webApiFetchXmlLinkTypes: 'dataverse' },
  });
  const link = (type) =>
    `<link-entity name="other" from="thingid" to="thingid" link-type="${type}"><attribute name="name" alias="secret"/>${type === 'all' ? '<filter><condition attribute="name" operator="eq" value="linked"/></filter>' : ''}</link-entity>`;
  for (const [type, fetchXml] of [
    ['any', portalFetch],
    ['any', documentedFetch],
    ['all', documentedFetch],
    ['not any', documentedFetch],
  ]) {
    const condition = `<filter type="or"><condition attribute="title" operator="not-null"/>${link(type)}</filter>`;
    const read = (attributes) =>
      fetchXml('things', `<fetch><entity name="thing">${attributes}${condition}</entity></fetch>`);
    // Neither all columns nor the hidden column itself: the alias enables nothing.
    for (const attributes of ['<all-attributes/>', '<attribute name="title"/><attribute name="secret"/>']) {
      const refused = await read(attributes);
      assert.deepEqual([refused.status, refused.body.error?.code, refused.body.value], [403, '90040101', undefined]);
    }
    const { status, body } = await read('<attribute name="title"/>');
    assert.equal(status, 200, `${type}: ${JSON.stringify(body.error)}`);
    assert.equal(body.value.length, 1, type);
    assert.equal(body.value[0].title, 'A');
    assert.equal(Object.hasOwn(body.value[0], 'secret'), false, type);
  }
});

test('an enabled column of a matchfirstrowusingcrossapply link is returned', async (t) => {
  const { fetchXml } = await portal(t, { ...things(), observed: { webApiFetchXmlLinkTypes: 'dataverse' } });
  const { body } = await fetchXml(
    'things',
    '<fetch><entity name="thing"><attribute name="title"/><link-entity name="other" from="thingid" to="thingid" alias="o" link-type="matchfirstrowusingcrossapply"><attribute name="name"/></link-entity></entity></fetch>',
  );
  assert.equal(body.value[0].title, 'A');
  assert.equal(body.value[0].name, 'linked');
});

// @test-kind security: a link column that shares its name with a column the site did not enable must not admit that column
test('an empty matchfirstrowusingcrossapply column does not uncover the root column of the same name', async (t) => {
  for (const observed of [undefined, { webApiFetchXmlLinkTypes: 'dataverse' }]) {
    const { fetchXml } = await portal(t, { ...things(), observed });
    const read = (attributes) =>
      fetchXml(
        'things',
        `<fetch><entity name="thing">${attributes}<link-entity name="other" from="thingid" to="thingid" alias="o" link-type="matchfirstrowusingcrossapply"><attribute name="secret"/></link-entity></entity></fetch>`,
      );
    for (const attributes of ['<all-attributes/>', '<attribute name="title"/><attribute name="secret"/>']) {
      const refused = await read(attributes);
      assert.deepEqual([refused.status, refused.body.error?.code, refused.body.value], [403, '90040101', undefined]);
    }
    const { status, body } = await read('<attribute name="title"/>');
    assert.equal(status, 200);
    assert.equal(body.value[0].title, 'A');
    assert.equal(Object.hasOwn(body.value[0], 'secret'), false);
  }
});

// 60 doubled quotes: an ambiguous key pattern needs 2^60 steps here and never returns, so the runner stops the file.
// @test-kind security: one request path must not pin the event loop with backtracking
test('a path with many doubled quotes is parsed without backtracking', () => {
  const key = `name='${"a''".repeat(60)}'`;
  assert.throws(() => parseWebApiRoute(`/_api/accounts(${key})/x/y/z`));
  assert.equal(parseWebApiRoute(`/_api/accounts(${key})`).kind, 'entity');
  assert.equal(parseDataverseRoute(`/api/data/v9.2/accounts(${key})`).kind, 'entity');
  assert.equal(parseDataverseRoute(`/api/data/v9.2/accounts(${key})x`).kind, 'unknown');
});

test('a paging cookie loses no joined row of the root at the page boundary', () => {
  const data = {
    parent: [1, 2].map((n) => ({ parentid: G(n), name: `P${n}` })),
    child: [1, 2, 3, 4, 5, 6].map((n) => ({ childid: G(100 + n), label: `C${n}`, parentid: G(n <= 4 ? 1 : 2) })),
  };
  const page = (attributes) =>
    run(
      `<fetch ${attributes}><entity name="parent"><attribute name="name"/><link-entity name="child" from="parentid" to="parentid" alias="c"><attribute name="label"/></link-entity></entity></fetch>`,
      data,
    );
  const escape = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const labels = [];
  let result = page('count="3" page="1"');
  labels.push(...result.entities.map((row) => row['c.label']));
  for (let number = 2; result.more_records; number++) {
    result = page(`count="3" page="${number}" paging-cookie="${escape(result.paging_cookie ?? '')}"`);
    labels.push(...result.entities.map((row) => row['c.label']));
  }
  assert.deepEqual(labels.sort(), ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']);
});

test('column permissions are resolved once per column, not once per row', () => {
  const mapping = { logicalName: 'thing', idColumn: 'thingid', entitySet: 'things', relationships: {} };
  const related = { logicalName: 'other', idColumn: 'otherid', entitySet: 'others', relationships: {} };
  mapping.relationships.other = { entity: 'other', from: 'otherid', to: 'otherid', many: false };
  const records = [
    {
      id: 'profile',
      kind: 'columnpermissionprofile',
      adx_tablename: 'thing',
      adx_columnpermissionprofile_webrole: ['reader'],
      adx_allcolumnpermissions: [746610001],
    },
  ];
  let scans = 0;
  records.filter = (...parameters) => {
    scans++;
    return Array.prototype.filter.apply(records, parameters);
  };
  const portalOf = {
    settings: {
      'Webapi/thing/enabled': 'true',
      'Webapi/thing/fields': 'thingid,title,otherid,other',
      'Webapi/other/enabled': 'true',
      'Webapi/other/fields': 'otherid,name',
    },
    webApiIdentity: { roleSource: 'memberships', roleIds: ['reader'] },
    records,
  };
  const store = { resolveMapping: (name) => (name === 'other' ? related : mapping) };
  const scansFor = (count) => {
    scans = 0;
    const rows = Array.from({ length: count }, () => ({
      thingid: 't',
      title: 'x',
      other: { otherid: 'o', name: 'n' },
    }));
    const projected = webApiPolicy(portalOf, store, 'thing').project(rows);
    assert.deepEqual(projected, rows);
    return scans;
  };
  assert.equal(scansFor(200), scansFor(1));
});

test('text that looks like a date or a GUID sorts as text', () => {
  const key = (value) => makeSortKey(value, { definition: text });
  const values = ['Zed', '2024-01-05', '1 apple', '2023-12-31 notes', G(99), '0000 start'];
  const sorted = [...values].sort((a, b) => compareSortKeys(key(a), key(b)));
  assert.deepEqual(sorted, ['0000 start', G(99), '1 apple', '2023-12-31 notes', '2024-01-05', 'Zed']);
});

test('LIKE matches a Hangul syllable as one character and not by its parts', () => {
  assert.equal(likeMatcher('_국')('한국'), true);
  assert.equal(likeMatcher('%하%')('한국'), false);
  assert.equal(likeMatcher('%CAFE%')('Un café'), true);
});

// @test-kind unproven: the portal Web API is assumed to relay the negative money text recorded for the Dataverse Web API (dataverse-records.test.mjs)
test('negative money reads in parentheses with the currency symbol inside them', () => {
  const money = { dataverseType: 'money', precision: 2 };
  const settings = { currencySymbol: '$' };
  assert.equal(formattedValue(-1234.5, money, settings), '($1,234.50)');
  assert.equal(formattedValue(exactNumeric('-3', 'Decimal'), money, settings), '($3.00)');
  assert.equal(formattedValue(3, money, settings), '$3.00');
  assert.equal(formattedValue(-3, { dataverseType: 'decimal', precision: 2 }, settings), '-3.00');
});

test('a condition nested in a semi-join reads the alias of an outer table', () => {
  const data = {
    a: [{ aid: G(1), title: 'red' }],
    b: [{ bid: G(2), aid: G(1), title: 'b' }],
    c: [{ cid: G(3), bid: G(2), title: 'red' }],
  };
  const count = (condition) =>
    run(
      `<fetch><entity name="a"><attribute name="title"/><link-entity name="b" from="aid" to="aid" alias="b"><filter><link-entity name="c" from="bid" to="bid" alias="c" link-type="any"><filter><condition ${condition}/></filter></link-entity></filter></link-entity></entity></fetch>`,
      data,
      { definitions: { title: text } },
    ).entities.length;
  assert.equal(count('attribute="title" operator="eq" value="red"'), 1);
  assert.equal(count('entityname="a" attribute="title" operator="eq" value="red"'), 1);
  assert.equal(count('entityname="a" attribute="title" operator="eq" value="blue"'), 0);
  assert.equal(count('attribute="title" operator="eq" valueof="a.title"'), 1);
});

// @test-kind compatibility: Microsoft Learn, Order rows using FetchXml: an order element is valid in a link-entity and applies after those of the entity
test('an order inside a link-entity sorts the groups of an aggregate query', () => {
  const data = {
    thing: [1, 2, 3].map((n) => ({ thingid: G(n), otherid: G(10 + n) })),
    other: ['b', 'c', 'a'].map((name, index) => ({ otherid: G(11 + index), name })),
  };
  const names = (order) =>
    run(
      `<fetch aggregate="true"><entity name="thing"><attribute name="thingid" aggregate="count" alias="n"/><link-entity name="other" from="otherid" to="otherid" alias="o"><attribute name="name" alias="group" groupby="true"/>${order}</link-entity></entity></fetch>`,
      data,
      { definitions: { name: text } },
    ).entities.map((row) => row.group);
  assert.deepEqual(names('<order alias="group"/>'), ['a', 'b', 'c']);
  assert.deepEqual(names('<order alias="group" descending="true"/>'), ['c', 'b', 'a']);
  assert.deepEqual(names('<order attribute="name"/>'), ['a', 'b', 'c']);
});

test('relative years, months and fiscal periods end at local midnight across a daylight saving change', () => {
  const offset = zoneOffsetFunction('Europe/London');
  const at = (value) => Date.parse(value);
  const holds = (operator, values, now, instant) =>
    dateOperatorPredicate(operator, values, { now: at(now), timeZoneOffsetMinutes: offset, fiscal: {} })(at(instant));
  // Local 25 October 2026 is 25 hours long and ends at 00:00Z.
  assert.equal(holds('next-x-months', ['1'], '2026-09-25T12:00:00Z', '2026-10-25T23:30:00Z'), true);
  assert.equal(holds('next-x-months', ['1'], '2026-09-25T12:00:00Z', '2026-10-26T00:00:00Z'), false);
  assert.equal(holds('next-x-years', ['1'], '2025-10-25T12:00:00Z', '2026-10-25T23:30:00Z'), true);
  // Asked in summer time, the fiscal year still starts and ends at winter midnight.
  const summer = '2026-07-15T12:00:00Z';
  assert.equal(holds('this-fiscal-year', [], summer, '2025-12-31T23:30:00Z'), false);
  assert.equal(holds('this-fiscal-year', [], summer, '2026-01-01T00:00:00Z'), true);
  assert.equal(holds('this-fiscal-year', [], summer, '2026-12-31T23:30:00Z'), true);
  assert.equal(holds('in-fiscal-period', ['1'], summer, '2026-03-31T23:30:00Z'), false);
});

test('an existence test stops at the first matching row', () => {
  const count = 60;
  let reads = 0;
  const rows = Array.from({ length: count }, (_, n) =>
    Object.defineProperty({ thingid: G(n), groupid: G(1) }, 'level', {
      enumerable: true,
      get() {
        reads++;
        return 1;
      },
    }),
  );
  const result = run(
    '<fetch><entity name="thing"><attribute name="groupid"/><filter><link-entity name="thing" from="groupid" to="groupid" alias="s" link-type="any"><filter><condition attribute="level" operator="eq" valueof="thing.level"/></filter></link-entity></filter></entity></fetch>',
    { thing: rows },
    { definitions: { level: { dataverseType: 'int' } } },
  );
  assert.equal(result.entities.length, count);
  assert.ok(reads <= count * 6, `${reads} reads for ${count} rows`);
});

test('the observed read cache separates code component requests from page requests', async (t) => {
  const { get } = await portal(t, { ...things(), observed: { webApiReadCache: { seconds: 300 } } });
  const route = '/_api/things?$select=title';
  assert.equal((await get(route)).status, 200);
  // A code component names the table in the path, so the entity set name is unknown there.
  assert.equal((await get(route, { 'pcf-entity-logical-name': 'thing' })).status, 400);
});

test('a value computed while its file changes is not remembered for the new content', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'pp-remember-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'source.txt');
  await fs.writeFile(file, 'one');
  const cache = new SolutionFileCache(null);
  const read = () => fs.readFile(file, 'utf8');
  const first = await cache.remember(file, 'text', 'key', async () => {
    const value = await read();
    await fs.writeFile(file, 'second');
    return value;
  });
  assert.equal(first, 'one');
  assert.equal(await cache.remember(file, 'text', 'key', read), 'second');
});

// @test-kind observation: hosted demo portal, 2026-12-03, signed-in read-only GETs of /_api/accounts: no $select, ?$select= and ?$select=&$top=1 answered alike (200, the same 46 columns); ?$select=%20 answered 403 90040101 "Attribute All Columns in table account is not enabled for Web Api."
test('an empty $select counts as none and a blank one as All Columns', async (t) => {
  const { app, get } = await portal(t, {
    webApi: {
      open: 'openid,title,secret,parentid,_parentid_value',
      listed: 'listedid,title,parentid,_parentid_value',
    },
    mappings: Object.fromEntries(
      ['open', 'listed'].map((name) => [
        name,
        {
          entitySet: `${name}s`,
          idColumn: `${name}id`,
          nameColumn: 'title',
          fields: { title: text, secret: text, parentid: { dataverseType: 'lookup' } },
          relationships: { parentid: { entity: name, from: 'parentid', to: `${name}id`, many: false } },
        },
      ]),
    ),
    tables: Object.fromEntries(
      ['open', 'listed'].map((name) => [
        name,
        [1, 2].map((n) => ({
          [`${name}id`]: G(n),
          title: `Row ${n}`,
          secret: 'PRIVATE',
          ...(n === 2 ? { parentid: { id: G(1), logical_name: name } } : {}),
        })),
      ]),
    ),
  });
  const create = async (name, query) => {
    const response = await fetch(`${app.url}/_api/${name}s${query}`, {
      method: 'POST',
      headers: {
        ...signInHeaders(app, VISITOR, { roles: ['Reader'] }),
        __RequestVerificationToken: app.portalToken,
        'content-type': 'application/json',
      },
      body: '{"title":"New"}',
    });
    return [response.status, await response.text()];
  };
  const statuses = {};
  for (const name of ['open', 'listed']) {
    for (const route of [`${name}s`, `${name}s(${G(1)})`, `${name}s(${G(2)})/parentid`]) {
      const absent = await get(`/_api/${route}`);
      statuses[route] = absent.status;
      assert.deepEqual(await get(`/_api/${route}?$select=`), absent, route);
      const blank = await get(`/_api/${route}?$select=%20`);
      assert.deepEqual([blank.status, blank.body.error?.code], [403, '90040101'], route);
      assert.equal(blank.body.error.message, `Attribute All Columns in table ${name} is not enabled for Web Api.`);
    }
    assert.deepEqual(await get(`/_api/${name}s?$select=&$top=1`), await get(`/_api/${name}s?$top=1`));
    for (const query of ['', '?$select=']) assert.deepEqual(await create(name, query), [204, ''], query);
  }
  // A select-less read of a list that leaves a column out is served the listed columns only
  // (webapi-select-less-projection.test.mjs).
  assert.deepEqual([statuses.opens, statuses.listeds], [200, 200]);
  for (const row of (await get('/_api/listeds')).body.value) assert.equal(Object.hasOwn(row, 'secret'), false);
});

// @test-kind observation: hosted Power Pages site, 2026-12-04, signed-in read-only collection GETs on three tables with a Contact-scope read permission, each shape once: $select=<listed scalar>,<lookup logical name> answered 200 with only the scalar and the key; $select=<lookup logical name> alone answered 403 90040101 "Attribute All Columns in table <table> is not enabled for Web Api."; a name that is no column answered 400 9004010A; listed or unlisted lookup alike
test('a lookup logical name in $select is dropped; a selection of only lookups reads as All Columns', async (t) => {
  const { get } = await portal(t, {
    webApi: { pqx_item: 'pqx_rank,pqx_owner', pqx_person: 'pqx_personid,title' },
    mappings: {
      pqx_person: { entitySet: 'pqx_persons', idColumn: 'pqx_personid', nameColumn: 'title', fields: { title: text } },
      pqx_item: {
        entitySet: 'pqx_items',
        idColumn: 'pqx_itemid',
        nameColumn: 'pqx_rank',
        fields: {
          pqx_rank: { dataverseType: 'int' },
          pqx_owner: { dataverseType: 'lookup' },
          pqx_other: { dataverseType: 'lookup' },
        },
        relationships: {
          pqx_owner: { entity: 'pqx_person', from: 'pqx_owner', to: 'pqx_personid', many: false },
          pqx_other: { entity: 'pqx_person', from: 'pqx_other', to: 'pqx_personid', many: false },
        },
      },
    },
    tables: {
      pqx_person: [{ pqx_personid: G(10), title: 'Owner' }],
      pqx_item: [{ pqx_itemid: G(11), pqx_rank: 3, pqx_owner: { id: G(10), logical_name: 'pqx_person' } }],
    },
  });
  // Shape 1: listed (pqx_owner) or unlisted (pqx_other) lookup beside a listed scalar.
  for (const lookup of ['pqx_owner', 'pqx_other']) {
    for (const $select of [`pqx_rank,${lookup}`, `${lookup},pqx_rank`]) {
      const read = await get(`/_api/pqx_items?$select=${$select}`);
      assert.equal(read.status, 200, $select);
      assert.deepEqual(
        read.body.value.map((row) =>
          Object.keys(row)
            .filter((key) => !key.includes('@'))
            .sort(),
        ),
        [['pqx_itemid', 'pqx_rank']],
        $select,
      );
    }
    // Shape 2: only lookup logical names.
    const only = await get(`/_api/pqx_items?$select=${lookup}`);
    assert.deepEqual([only.status, only.body.error?.code], [403, '90040101'], lookup);
    assert.equal(only.body.error.message, 'Attribute All Columns in table pqx_item is not enabled for Web Api.');
  }
  // Shape 4: a name that is no column keeps its 400, alone and beside a listed scalar.
  for (const $select of ['pqx_missing', 'pqx_missing,pqx_rank', 'pqx_owner,pqx_missing']) {
    const unknown = await get(`/_api/pqx_items?$select=${$select}`);
    assert.deepEqual([unknown.status, unknown.body.error?.code], [400, '9004010A'], $select);
  }
});

const lookupSpelling = (relationships) => ({
  webApi: { x_item: 'x_name,x_cat,_x_cat_value' },
  mappings: {
    x_kind: { entitySet: 'x_kinds', idColumn: 'x_kindid', nameColumn: 'title', fields: { title: text } },
    x_item: {
      entitySet: 'x_items',
      idColumn: 'x_itemid',
      nameColumn: 'x_name',
      fields: { x_name: text, x_cat: { dataverseType: 'lookup' } },
      relationships,
    },
  },
  tables: {
    x_kind: [{ x_kindid: G(10), title: 'Kind' }],
    x_item: [{ x_itemid: G(11), x_name: 'Item', x_cat: { id: G(10), logical_name: 'x_kind' } }],
  },
});
const toKind = { entity: 'x_kind', from: 'x_cat', to: 'x_kindid', many: false };
const selected = async (get, $select) => {
  const { status, body } = await get(`/_api/x_items?$select=${$select}`);
  return [status, body.error?.code, body.error?.message];
};
const UNEXPECTED = [400, '9004010A', 'An unexpected error occurred while processing the request'];
const ALL_COLUMNS = [403, '90040101', 'Attribute All Columns in table x_item is not enabled for Web Api.'];

// @test-kind observation: hosted site on the standard data model, 2026-12-31, signed-in collection GETs, each request once: a listed lookup's logical name answered 400 9004010A on three tables whose navigation property has capitals, as a name that does not exist did, and the exact navigation property answered 403 90040101 All Columns; on four tables whose navigation property equals the logical name that name answered 403; _<name>_value answered 200 on all seven
test('the spelling of the navigation property decides what a lookup name alone in $select answers', async (t) => {
  const capitals = await portal(t, lookupSpelling({ x_Cat: toKind }));
  assert.deepEqual(await selected(capitals.get, 'x_cat'), UNEXPECTED);
  assert.deepEqual(await selected(capitals.get, 'x_nosuch'), UNEXPECTED);
  assert.deepEqual(await selected(capitals.get, 'x_Cat'), ALL_COLUMNS);
  assert.equal((await selected(capitals.get, '_x_cat_value'))[0], 200);

  const same = await portal(t, lookupSpelling({ x_cat: toKind }));
  assert.deepEqual(await selected(same.get, 'x_cat'), ALL_COLUMNS);
  assert.equal((await selected(same.get, 'x_name,x_cat'))[0], 200);
  assert.equal((await selected(same.get, '_x_cat_value'))[0], 200);
});

// The other shapes of a lookup in $select are replay cases: portal-webapi/upstream-lookup-selects.
// @test-kind unproven: not recorded are $count with such a name, and a mapping without the relationship, which keeps the answer of an equal spelling
test('a lookup name without a known navigation property is read as the navigation property', async (t) => {
  const capitals = await portal(t, lookupSpelling({ x_Cat: toKind }));
  const count = async ($select) => (await capitals.get(`/_api/x_items/$count?$select=${$select}`)).status;
  assert.equal(await count('x_cat'), await count('x_nosuch'));
  const unknown = await portal(t, lookupSpelling({}));
  assert.deepEqual(await selected(unknown.get, 'x_cat'), ALL_COLUMNS);
  assert.equal((await selected(unknown.get, 'x_name,x_cat'))[0], 200);
});

// @test-kind unproven: no recording has a Webapi/<table>/fields list that itself holds the navigation property in its capital spelling (x_Cat); the one recorded for such a lookup names x_cat and _x_cat_value. Mirage answers $select=x_Cat and x_cat as recorded for that list
test('a column list that holds the capital spelling of a navigation property does not change $select', async (t) => {
  const site = lookupSpelling({ x_Cat: toKind });
  const { get } = await portal(t, { ...site, webApi: { x_item: 'x_name,x_Cat' } });
  assert.deepEqual(await selected(get, 'x_Cat'), ALL_COLUMNS);
  assert.deepEqual(await selected(get, 'x_cat'), UNEXPECTED);
  assert.deepEqual(await selected(get, 'x_name,x_cat'), UNEXPECTED);
  assert.equal((await selected(get, 'x_name,x_Cat'))[0], 200);
  assert.deepEqual((await selected(get, '_x_cat_value')).slice(0, 2), [403, '90040101']);
});
