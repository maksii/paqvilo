// @test-kind security: the permissions of a joined table decide which of its rows a query returns: a row outside the visitor's scope never appears, in Liquid and in the portal Web API, in both permission pipelines
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';

const guid = (number) => `20000000-0000-4000-8000-0000000000${String(number).padStart(2, '0')}`;
const [me, other, mine, theirs] = [1, 2, 10, 11].map(guid);
const ref = (id, logicalName) => ({ id, logical_name: logicalName });
const text = { dataverseType: 'nvarchar' };
const lookup = (table) => ({ dataverseType: 'lookup', targets: [table] });
const toOne = (entity, from, to) => ({ entity, from, to, many: false });
const grant = (id, entity, scope, extra = {}) => ({
  id,
  entity,
  scope,
  roles: ['Member', 'Anonymous Users'],
  operations: ['read'],
  ...extra,
});
const toBox = toOne('x_box', 'x_box', 'x_boxid');
const teams = {
  entity: 'x_team',
  from: 'x_partid',
  to: 'x_teamid',
  many: true,
  intersect: { entity: 'x_part_team', from: 'x_partid', to: 'x_teamid' },
};
const contact = grant('contact', 'x_part', 'contact', { field: 'x_owner' });
const account = grant('account', 'x_part', 'account', { field: 'x_account' });
const child = (parentPermissionId, relationship) =>
  grant('child', 'x_part', 'parent', { parentPermissionId, relationship });
const custom = grant('custom', 'x_part', 'custom', {
  imported: true,
  permissionFetchXml:
    '<fetch><entity name="x_part"><filter><condition attribute="x_name" operator="eq" value="Loose"/></filter></entity></fetch>',
});

/** The permissions on the joined table and the names of its rows that the visitor may see. */
const scopes = {
  contact: [[contact], ['Mine']],
  account: [[account], ['Mine', 'Colleague']],
  'contact or account': [
    [grant('own', 'x_part', 'contact', { field: 'x_creator' }), account],
    ['Mine', 'Loose', 'Colleague'],
  ],
  'parent of an account': [[child('box', toBox), grant('box', 'x_box', 'account', { field: 'x_account' })], ['Mine']],
  'parent of a contact': [[child('box', toBox), grant('box', 'x_box', 'contact', { field: 'x_owner' })], ['Mine']],
  'parent of the visitor': [
    [child('self', toOne('contact', 'x_owner', 'contactid')), grant('self', 'contact', 'self')],
    ['Mine'],
  ],
  'parent of a Global table': [
    [child('box', toBox), grant('box', 'x_box', 'global')],
    ['Mine', 'Theirs'],
  ],
  'parent through a many-to-many relationship': [
    [child('team', teams), grant('team', 'x_team', 'account', { field: 'x_account' })],
    ['Mine'],
  ],
  'custom access': [[custom], ['Loose']],
  'custom access or contact': [
    [custom, contact],
    ['Mine', 'Loose'],
  ],
  'Global beside account': [
    [grant('all', 'x_part', 'global'), account],
    ['Mine', 'Theirs', 'Loose', 'Colleague'],
  ],
};
const names = ['Mine', 'Theirs', 'Loose', 'Colleague'];

const mapping = (entitySet, idColumn, fields = {}, relationships = {}) => ({
  entitySet,
  idColumn,
  nameColumn: 'x_name',
  fields: { x_name: text, ...fields },
  relationships,
});
const owned = { x_owner: lookup('contact'), x_account: lookup('account') };
function state(permissions, { withoutPeople = false } = {}) {
  const row = (number, name, owner, accountId, box, creator) => ({
    x_partid: guid(number),
    x_name: name,
    x_owner: owner && ref(owner, 'contact'),
    x_account: accountId && ref(accountId, 'account'),
    x_box: box && ref(guid(box), 'x_box'),
    x_creator: creator && ref(creator, 'contact'),
  });
  const box = (number, owner, accountId) => ({
    x_boxid: guid(number),
    x_name: `Box ${number}`,
    x_owner: ref(owner, 'contact'),
    x_account: ref(accountId, 'account'),
  });
  return {
    version: 1,
    settings: { permissionMode: 'enforce' },
    plugins: [],
    permissions: [grant('item', 'x_item', 'global'), ...permissions],
    mappings: {
      account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { name: text } },
      contact: {
        entitySet: 'contacts',
        idColumn: 'contactid',
        nameColumn: 'fullname',
        fields: { fullname: text, parentcustomerid: lookup('account') },
      },
      x_item: mapping(
        'x_items',
        'x_itemid',
        { x_part: lookup('x_part') },
        { x_part: toOne('x_part', 'x_part', 'x_partid') },
      ),
      x_part: mapping(
        'x_parts',
        'x_partid',
        { ...owned, x_box: lookup('x_box'), x_creator: lookup('contact') },
        { x_box: toBox, x_teams: teams },
      ),
      x_box: mapping('x_boxes', 'x_boxid', owned),
      x_team: mapping('x_teams', 'x_teamid', { x_account: lookup('account') }),
      x_part_team: { entitySet: 'x_part_teams', idColumn: 'x_part_teamid', isIntersect: true, fields: {} },
    },
    tables: {
      account: withoutPeople
        ? []
        : [
            { accountid: mine, name: 'Contoso' },
            { accountid: theirs, name: 'Fabrikam' },
          ],
      contact: withoutPeople
        ? []
        : [
            { contactid: me, fullname: 'Ada', parentcustomerid: ref(mine, 'account'), statecode: 0 },
            { contactid: other, fullname: 'Ben', parentcustomerid: ref(theirs, 'account'), statecode: 0 },
          ],
      x_box: [box(40, me, mine), box(41, other, theirs)],
      x_team: [
        { x_teamid: guid(45), x_name: 'Red', x_account: ref(mine, 'account') },
        { x_teamid: guid(46), x_name: 'Blue', x_account: ref(theirs, 'account') },
      ],
      x_part_team: [
        { x_part_teamid: guid(47), x_partid: guid(20), x_teamid: guid(45) },
        { x_part_teamid: guid(48), x_partid: guid(21), x_teamid: guid(46) },
      ],
      x_part: [
        row(20, 'Mine', me, mine, 40, null),
        row(21, 'Theirs', other, theirs, 41, null),
        row(22, 'Loose', null, null, null, me),
        row(23, 'Colleague', other, mine, null, null),
      ],
      x_item: names.map((name, index) => ({
        x_itemid: guid(30 + index),
        x_name: `Item ${name}`,
        x_part: ref(guid(20 + index), 'x_part'),
      })),
    },
  };
}

const visitor = { id: me, contactId: me, accountId: mine, roles: ['Member'] };
const native = { tablePermissionQueryPipeline: 'native-classic', evidence: 'Invented joins of scoped tables' };
const pipelines = { default: undefined, 'native-classic': native };
const documentedLinkTypes = {
  webApiFetchXmlLinkTypes: 'dataverse',
  liquidFetchXmlLinkTypes: 'dataverse',
  evidence: 'Invented site with the documented link types',
};
const lanes = { Liquid: { liquidTag: true }, 'Web API': { profile: 'webapi', authoredPortalFetchXml: true } };
function open(permissions, observed, options) {
  const store = new DataStore({ state: state(permissions, options) });
  if (observed) store.setObserved(observed);
  if (permissions.some(({ scope }) => scope === 'custom'))
    store.portalAuthorization = {
      customAccessEnabled: () => true,
      describe: () => ({ model: 'standard' }),
      filterRules: (granted) => granted,
      assertOperands() {},
      maskRow: (_identity, _table, row) => row,
      canReadRawColumn: () => true,
      rowMasker: () => null,
      rowReader: () => (_table, row) => row,
    };
  return store;
}
function each(run) {
  for (const [pipeline, observed] of Object.entries(pipelines))
    for (const [lane, options] of Object.entries(lanes)) run(`${pipeline}, ${lane}`, observed, options);
}
const read = (store, xml, options, identity = visitor) =>
  store.fetchXml(xml, identity, { portalRequest: true, ...options });

const name = '<attribute name="x_name"/>';
const part = (attributes, body = name) =>
  `<link-entity name="x_part" from="x_partid" to="x_part" ${attributes}>${body}</link-entity>`;
const items = (body, attributes = '') => `<fetch${attributes}><entity name="x_item">${body}</entity></fetch>`;
const joined = (result) => result.entities.map((row) => [row.x_name, row['p.x_name'] ?? null]);

// @test-kind security+unproven: no joined row outside the scope appears; the contact and account scopes, both together, a parent of either and a Global permission beside another are recorded, a parent of the visitor or of a Global table and custom access are inferred
for (const [scope, [permissions, visible]] of Object.entries(scopes))
  test(`a join from a Global table returns only rows in the scope of the joined table: ${scope}`, () => {
    const pairs = names.map((row) => [`Item ${row}`, visible.includes(row) ? row : null]);
    const matched = pairs.filter(([, row]) => row);
    each((label, observed, options) => {
      const store = open(permissions, observed);
      const rows = (xml) => joined(read(store, xml, options));
      assert.deepEqual(rows(items(name + part('alias="p" link-type="inner"'))), matched, `${label}: inner`);
      assert.deepEqual(rows(items(name + part('alias="p" link-type="outer"'))), pairs, `${label}: outer`);
      const alone = matched.map(([item]) => [item, null]);
      assert.deepEqual(rows(items(name + part('alias="p" link-type="exists"', ''))), alone, `${label}: exists`);
      // The portal checks no permission on a link with link-type="any" in a filter (recorded 2026-12-23, two runs, for
      // the standard permission model): each item has a part, whoever may read it.
      const custom = permissions.some(({ scope: held }) => held === 'custom');
      assert.deepEqual(
        rows(items(`${name}<filter>${part('link-type="any"', '')}</filter>`)),
        custom ? alone : pairs.map(([item]) => [item, null]),
        `${label}: any`,
      );
      // Only a site that keeps the documented link types answers the next two.
      store.setObserved({ ...observed, ...documentedLinkTypes });
      assert.deepEqual(
        rows(items(`${name}<filter>${part('link-type="not any"', '')}</filter>`)),
        pairs.filter(([, row]) => !row),
        `${label}: not any`,
      );
      const none = '<filter><condition attribute="x_name" operator="eq" value="Nothing"/></filter>';
      assert.deepEqual(
        rows(items(`${name}<filter>${part('link-type="all"', none)}</filter>`)),
        alone,
        `${label}: all does not tell that a hidden row exists`,
      );
      const count = '<attribute name="x_itemid" alias="n" aggregate="count"/>';
      const counted = read(store, items(count + part('alias="p"', ''), ' aggregate="true"'), options);
      assert.deepEqual(counted.entities, [{ n: matched.length }], `${label}: count`);
      store.close();
    });
  });

// @test-kind security: no row of another account appears; the filter of an account scope in a join is recorded, also through a many-to-many table (2026-12-23, two runs, portal-dataverse-query/upstream-scoped-joins)
test('each of several nested links keeps its own scope, also through a many-to-many table', () => {
  const nested = (type) =>
    part(
      `alias="p" link-type="${type}"`,
      `${name}<link-entity name="x_box" from="x_boxid" to="x_box" alias="b" link-type="${type}">${name}</link-entity>
       <link-entity name="x_part_team" from="x_partid" to="x_partid" intersect="true" link-type="${type}">
         <link-entity name="x_team" from="x_teamid" to="x_teamid" alias="t" link-type="${type}">${name}</link-entity>
       </link-entity>`,
    );
  const links = grant('links', 'x_part_team', 'global');
  const box = grant('box', 'x_box', 'account', { field: 'x_account' });
  const team = grant('team', 'x_team', 'account', { field: 'x_account' });
  // The part is Global, so that only the scopes of the nested tables hide the rows of the other account.
  const inside = [grant('part', 'x_part', 'global'), box, team, links];
  // The box and the team are Global, so that only the scope of the first link does.
  const first = [account, grant('box', 'x_box', 'global'), grant('team', 'x_team', 'global'), links];
  each((label, observed, options) => {
    for (const permissions of [inside, first]) {
      const store = open(permissions, observed);
      const rows = read(store, items(name + nested('inner')), options).entities;
      assert.deepEqual(
        rows.map((row) => [row['p.x_name'], row['b.x_name'], row['t.x_name']]),
        [['Mine', 'Box 40', 'Red']],
        label,
      );
      const seen = JSON.stringify(read(store, items(name + nested('outer')), options).entities);
      assert.ok(!/Box 41|Blue/.test(seen), `${label}: ${seen}`);
      store.close();
    }
  });
});

// @test-kind security+unproven: a visitor who meets no permission gets no row; what the hosted site answers is not recorded
test('a visitor who meets no permission of the joined table gets none of its rows', () => {
  const inner = items(name + part('alias="p"'));
  const people = {
    'without an account': [{ ...visitor, accountId: undefined }, [[account], scopes['parent of an account'][0]]],
    'not signed in': [{ roles: [] }, [[contact], [account], scopes['parent of a contact'][0]]],
    'with an unresolved parent permission': [visitor, [[child('missing', toBox)]]],
  };
  for (const [who, [identity, sets]] of Object.entries(people))
    for (const permissions of sets)
      each((label, observed, options) => {
        const store = open(permissions, observed);
        let rows = [];
        try {
          rows = read(store, inner, options, identity).entities;
        } catch (error) {
          assert.equal(error.code, 'PermissionDenied', `${who}, ${label}`);
        }
        assert.deepEqual(rows, [], `${who}, ${label}`);
        store.close();
      });
});

// @test-kind security+unproven: Mirage's own rules for a signed-in visitor without an account; the hosted answer is not recorded, so the native-classic profile refuses the join in the Web API
test('a visitor without an account gets no row of a join to a table under an Account permission', () => {
  const nobody = { ...visitor, accountId: undefined };
  const count = `<fetch aggregate="true"><entity name="x_item"><attribute name="x_itemid" alias="n" aggregate="count"/>${part('alias="p"', '')}</entity></fetch>`;
  const queries = ['inner', 'outer'].map((type) => items(name + part(`alias="p" link-type="${type}"`)));
  for (const scope of ['account', 'parent of an account'])
    each((label, observed, options) => {
      const store = open(scopes[scope][0], observed);
      const run = (xml) => read(store, xml, options, nobody);
      if (observed && !options.liquidTag)
        for (const xml of [...queries, count])
          assert.throws(
            () => run(xml),
            (error) => error.status === 403 && error.code === 'PermissionDenied',
            `${scope}, ${label}`,
          );
      else {
        const outer = names.map((row) => [`Item ${row}`, null]);
        assert.deepEqual(
          queries.map((xml) => joined(run(xml))),
          [[], outer],
          `${scope}, ${label}`,
        );
        assert.equal(run(count).entities[0].n, 0, `${scope}, ${label}`);
      }
      store.close();
    });
});

// @test-kind security: the entity set name opens no table
test('a joined table named by its entity set keeps its permissions', () => {
  for (const observed of Object.values(pipelines)) {
    const store = open([account], observed);
    const xml = items(name + part('alias="p"')).replace('"x_part" from', '"x_parts" from');
    assert.deepEqual(
      joined(read(store, xml, lanes.Liquid)).map(([, row]) => row),
      ['Mine', 'Colleague'],
    );
    store.close();
  }
});

// @test-kind contract: local data may lack the contact or account row of the visitor; the scope then compares the id and loses no permitted row
test('a scope selects the same rows when the local data has no row for the visitor', () => {
  for (const scope of ['contact', 'account', 'contact or account', 'parent of an account'])
    each((label, observed, options) => {
      const [permissions, visible] = scopes[scope];
      const store = open(permissions, observed, { withoutPeople: true });
      assert.deepEqual(
        joined(read(store, items(name + part('alias="p"')), options)).map(([, row]) => row),
        visible,
        `${scope}, ${label}`,
      );
      store.close();
    });
});

// @test-kind observation: recorded 2026-12-23, two runs: a link without an alias is numbered by its position in the query that the site sends, where the links of the table permissions count too
test('a link without an alias is numbered with the links that permissions add', () => {
  const box = `<link-entity name="x_box" from="x_boxid" to="x_box">${name}</link-entity>`;
  const twice = items(name + part('') + part(''));
  const named = items(
    `${name}<filter><condition entityname="x_box" attribute="x_name" operator="eq" value="Box 40"/></filter>${part('alias="p"', name + box)}`,
  );
  each((label, observed, options) => {
    const store = open(scopes['parent of an account'][0], observed);
    const [row] = read(store, twice, options).entities;
    assert.deepEqual(
      Object.keys(row).filter((key) => key.includes('.')),
      ['x_part1.x_name', 'x_part4.x_name'],
      label,
    );
    assert.deepEqual(joined(read(store, named, options)), [['Item Mine', 'Mine']], label);
    store.close();
  });
});

const links = (node) =>
  node.children.flatMap((item) => [...(item.name === 'link-entity' ? [item] : []), ...links(item)]);
const shape = ({ name: element, attrs, children }) => [element, { ...attrs }, ...children.map(shape)];
const ownContact = (from, type) => [
  'link-entity',
  { name: 'contact', from: 'contactid', to: from, 'link-type': type },
  ['filter', {}, ['condition', { attribute: 'contactid', operator: 'eq', value: me }]],
];
const written = (path) => ['filter', { type: 'and' }, ['filter', { type: 'or' }, path]];

// @test-kind observation: recorded 2026-12-22 on a Power Pages site, two runs that agree: a Global table joined to a table with a Contact permission and on to one with a Parent permission; the site writes each filter into its link, for inner and outer joins, in q.xml and in the portal Web API, and adds no distinct
test('the query holds the permissions of every joined table inside its link', () => {
  const permissions = [
    contact,
    grant('box', 'x_box', 'parent', {
      parentPermissionId: 'contact',
      relationship: { entity: 'x_part', from: 'x_boxid', to: 'x_box', many: true },
    }),
  ];
  const box = `<link-entity name="x_box" from="x_boxid" to="x_box" alias="b" link-type="inner">${name}</link-entity>`;
  each((label, observed, options) => {
    // Without the native-classic profile, the Web API checks the rows and leaves the query as written.
    if (!observed && options.profile === 'webapi') return;
    for (const type of ['inner', 'outer']) {
      const store = open(permissions, observed);
      const result = read(store, items(name + part(`alias="p" link-type="${type}"`, name + box)), options);
      const fetch = parseXmlDocument(result.xml, { root: 'fetch' });
      const [first, , second] = links(fetch).filter(({ attrs }) => attrs.alias || attrs['link-type'] === 'any');
      assert.equal(fetch.attrs.distinct, undefined, label);
      assert.deepEqual(shape(first)[3], written(ownContact('x_owner', 'any')), `${label}, ${type}: first link`);
      assert.deepEqual(
        shape(second).at(-1),
        written([
          'link-entity',
          { name: 'x_part', from: 'x_box', to: 'x_boxid', 'link-type': 'any' },
          ownContact('x_owner', 'inner'),
        ]),
        `${label}, ${type}: nested link`,
      );
      store.close();
    }
  });
});

// @test-kind security: no row of another account appears, as recorded (2026-12-23, two runs, portal-dataverse-query/upstream-scoped-joins)
test('a page and the portal Web API hide the rows of another account', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'joined-scopes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const xml = items(name + part('alias="p"'));
  const write = (file, values) =>
    fs.writeFile(
      path.join(root, file),
      Object.entries(values)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
        .join(''),
    );
  await write('website.yml', { adx_websiteid: guid(90), adx_name: 'Contoso' });
  await write('Home.webpage.yml', {
    adx_webpageid: 'home',
    adx_name: 'Home',
    adx_partialurl: '/',
    adx_isroot: true,
    adx_pagetemplateid: 'home',
  });
  await write('home.pagetemplate.yml', {
    adx_pagetemplateid: 'home',
    adx_webtemplateid: 'home',
    adx_usewebsiteheaderandfooter: false,
  });
  await write('home.webtemplate.yml', { adx_webtemplateid: 'home', adx_name: 'home' });
  await fs.writeFile(
    path.join(root, 'home.webtemplate.source.html'),
    `{% fetchxml q %}${xml}{% endfetchxml %}{% for r in q.results.entities %}{{ r['p.x_name'] }};{% endfor %}`,
  );
  await fs.writeFile(
    path.join(root, 'sitesetting.yml'),
    ['x_item', 'x_part']
      .flatMap((table) => [
        [`Webapi/${table}/enabled`, 'true'],
        [`Webapi/${table}/fields`, `${table}id,x_name,x_part`],
      ])
      .map(([setting, value]) => `- adx_name: ${setting}\n  adx_value: ${JSON.stringify(value)}\n`)
      .join(''),
  );
  for (const [pipeline, observed] of Object.entries(pipelines)) {
    const simulator = await createSimulator({
      sourceDir: root,
      port: 0,
      watch: false,
      observed,
      initial: state([account]),
      stateFile: path.join(root, `${pipeline}.json`),
    });
    try {
      const { cookieHeader: cookie } = simulator.signIn(me, { roles: ['Member'] });
      const get = async (url) => {
        const response = await fetch(simulator.url + url, { headers: { cookie } });
        const body = await response.text();
        assert.equal(response.status, 200, `${pipeline} ${url}: ${body}`);
        return body;
      };
      assert.equal((await get('/')).trim(), 'Mine;Colleague;', pipeline);
      const fetched = JSON.parse(await get(`/_api/x_items?fetchXml=${encodeURIComponent(xml)}`)).value;
      assert.deepEqual(
        fetched.map((row) => row['p.x_name']),
        ['Mine', 'Colleague'],
        pipeline,
      );
      // The answer names the joins as the columns of its rows do.
      const unnamed = JSON.parse(
        await get(`/_api/x_items?fetchXml=${encodeURIComponent(items(name + part('') + part('')))}`),
      );
      assert.deepEqual(
        Object.keys(unnamed).filter((key) => key.endsWith('.CurrentEntityField')),
        ['x_part1', 'x_part3'].map((alias) => `@${alias}.OData.Community.Display.V1.CurrentEntityField`),
        pipeline,
      );
      const expanded = JSON.parse(await get('/_api/x_items?$select=x_name&$expand=x_part($select=x_name)')).value;
      assert.deepEqual(
        expanded.map((row) => row.x_part?.x_name ?? null),
        ['Mine', null, null, 'Colleague'],
        pipeline,
      );
    } finally {
      await simulator.close();
    }
  }
});
