// @test-kind contract: a new record names every other record of the portal by the ID of one that the run has (mirage/docs/corrections.md)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { COMPONENT_KINDS, COMPONENT_TYPE_OF_KIND } from '../lib/portal-component-types.mjs';
import { portalField } from '../lib/portal-field.mjs';
import { linkId, tableLinks } from '../lib/record-links.mjs';
import { ID, LAYOUTS, correctionsSite, entry, id, record, siteRecords } from './support/corrections-site.mjs';

// One record of each table that a link can name.
const KNOWN = {
  website: ID.site,
  websitelanguage: ID.english,
  webpage: ID.home,
  pagetemplate: ID.pageTemplate,
  webtemplate: ID.main,
  webfile: ID.theme,
  weblinkset: ID.links,
  tablepermission: ID.permission,
  webrole: id(80),
  publishingstate: id(81),
  basicform: id(82),
  advancedform: id(83),
  advancedformstep: id(84),
  list: id(85),
  weblink: id(86),
  columnpermissionprofile: id(87),
  sitemarker: id(88),
  poll: id(89),
  ad: id(90),
};
const UNKNOWN = id(99);
const place = { partialurl: 'new', parentpageid: ID.home };
// What an entry needs to be read at all.
const NEEDED = {
  contentsnippet: { value: 'x' },
  sitesetting: { value: 'x' },
  webtemplate: { source: 'x' },
  sitemarker: { pageid: ID.home },
  webfile: place,
  webpage: { ...place, pagetemplateid: ID.pageTemplate },
  weblink: { weblinksetid: ID.links },
  redirect: { inboundurl: '/old' },
  shortcut: { parentpage_webpageid: ID.home },
};
// Every table of a portal component, and those that only the standard data model has.
const CREATABLE = [...Object.values(COMPONENT_KINDS), 'urlhistory', 'ad', 'poll', 'polloption'];
const LINKS = CREATABLE.flatMap((kind) =>
  Object.entries(tableLinks(kind)).map(([field, table]) => ({ kind, field, table })),
);
const creating = (key, kind, create) =>
  entry({ id: key, changesAccess: true, target: { [kind]: `New ${key}` }, create });

test('each link of a table leads to a known table, and a table without stated links is refused', () => {
  assert.deepEqual(
    LINKS.filter(({ table }) => !Object.hasOwn(KNOWN, table)),
    [],
  );
  assert.throws(() => tableLinks('newtable'), /links of the table newtable are not stated/);
});

for (const layout of Object.keys(LAYOUTS))
  test(`${layout}: each link of each table refuses a name and an unknown ID, and takes the ID of a record`, async (t) => {
    const isStored = (kind) =>
      layout !== 'solution' ||
      ['website', 'websitelanguage'].includes(kind) ||
      Object.hasOwn(COMPONENT_TYPE_OF_KIND, kind);
    const own = new Set(siteRecords().map((item) => item.id));
    const others = Object.entries(KNOWN).filter(
      ([kind, key]) => !own.has(key) && isStored(kind) && !['website', 'websitelanguage'].includes(kind),
    );
    const records = [...siteRecords(), ...others.map(([kind, key]) => record(kind, key, `The ${kind}`))];
    const site = await correctionsSite(t, { layout, records });
    const entries = [];
    const expected = new Map();
    const add = (key, { kind, field }, value, outcome) => {
      const own = { ...NEEDED[kind] };
      delete own[field.replace(/^(?:adx|mspp)_/, '')];
      entries.push(creating(key, kind, { ...own, [field]: value }));
      expected.set(key, outcome);
    };
    for (const link of LINKS.filter(({ kind }) => isStored(kind))) {
      const { kind, field, table } = link;
      const key = `${kind}.${field}`;
      for (const prefix of ['', 'adx_', 'mspp_']) {
        const prefixed = { kind, field: prefix + field };
        add(`${key}.name${prefix}`, prefixed, 'Some name', `takes the ID of a ${table}, not 'Some name'`);
        add(`${key}.unknown${prefix}`, prefixed, UNKNOWN, `The run has no ${table} ${UNKNOWN}, which create.${field}`);
      }
      if (isStored(table)) add(`${key}.known`, { kind, field }, `{${KNOWN[table].toUpperCase()}}`, null);
    }
    const { rows } = await site.load(entries);
    for (const { id: key, status, message } of rows) {
      const outcome = expected.get(key);
      assert.equal(status, outcome ? 'target-missing' : 'applied', `${key}: ${message}`);
      if (outcome) assert.ok(message.includes(outcome), `${key}: ${message}`);
    }
    assert.equal(rows.length, expected.size);
  });

for (const layout of Object.keys(LAYOUTS))
  // @test-kind observation: no key and an empty list are the same on an enhanced site, and both name nobody (two recordings of 2027-01-01, rec-privilege-depth-and-links)
  test(`${layout}: a page rule and a website access can be made without web roles, and get them later`, async (t) => {
    const STAFF = id(80);
    const rule = { webpageid: ID.home, right: 2, scope: 1 };
    const bare = [
      record('webpageaccesscontrolrule', id(170), 'Exported rule', rule),
      record('websiteaccess', id(171), 'Exported access', { manageweblinksets: true }),
    ];
    const site = await correctionsSite(t, {
      layout,
      records: [...siteRecords(), record('webrole', STAFF, 'Staff'), ...bare],
    });
    const making = (key, kind, create) => ({
      ...creating(key, kind, { id: id(Number(key)), ...create }),
      id: `e${key}`,
    });
    const including = (key, kind, name) =>
      entry({
        id: key,
        changesAccess: true,
        target: { [kind]: name },
        field: `${kind}_webrole`,
        include: ['Staff'],
      });
    const { portal, rows } = await site.load([
      making('172', 'webpageaccesscontrolrule', rule),
      making('173', 'webpageaccesscontrolrule', { ...rule, webpageaccesscontrolrule_webrole: [] }),
      making('174', 'websiteaccess', { manageweblinksets: true }),
      making('175', 'websiteaccess', { manageweblinksets: true, websiteaccess_webrole: [] }),
      including('rule-role', 'webpageaccesscontrolrule', 'Exported rule'),
      including('access-role', 'websiteaccess', 'Exported access'),
    ]);
    assert.deepEqual(
      rows.map(({ id: key, status, message }) => [key, status, message]).filter(([, status]) => status !== 'applied'),
      [],
    );
    const rolesOf = (key) =>
      portalField(
        portal.records.find((item) => item.id === key),
        'webpageaccesscontrolrule_webrole',
        [],
      );
    assert.deepEqual(
      [170, 172, 173].map((key) => rolesOf(id(key))),
      [[STAFF], [], []],
    );
    const accessOf = (key) => portal.websiteAccess.find((item) => item.id === key).roleIds;
    assert.deepEqual(
      [171, 174, 175].map((key) => accessOf(id(key))),
      [[STAFF], [], []],
    );
  });

test('a column that only the export shows to be a link is one too, and an ID in a text is none', async (t) => {
  const records = siteRecords().map((item) =>
    item.id === ID.home ? { ...item, fields: { ...item.fields, x_related: ID.home, x_notes: ID.links } } : item,
  );
  const english = records.find((item) => item.id === ID.homeEnglish);
  english.fields = { ...english.fields, x_related: ID.home, x_notes: 'plain' };
  const site = await correctionsSite(t, { records });
  const status = async (fields) =>
    (await site.load([creating('sample', 'webpage', { ...NEEDED.webpage, ...fields })])).row('sample').status;
  assert.equal(await status({ x_related: 'Home' }), 'target-missing');
  assert.equal(await status({ x_related: UNKNOWN }), 'target-missing');
  assert.equal(await status({ x_related: ID.home }), 'applied');
  assert.equal(await status({ x_notes: 'Home' }), 'applied');
  assert.equal(await status({ x_notes: UNKNOWN }), 'applied');
});

test('new records that name each other are made together or not at all', async (t) => {
  const site = await correctionsSite(t);
  const form = creating('form', 'advancedform', { id: id(101), startstep: id(102) });
  const first = creating('first', 'advancedformstep', { id: id(102), webform: id(101), nextstep: id(103) });
  const last = (fields) =>
    creating('last', 'advancedformstep', { id: id(103), webform: id(101), previousstep: id(102), ...fields });
  const made = async (...entries) => {
    const { portal, rows } = await site.load(entries);
    const created = portal.records.filter((item) => item._created).length;
    return [...rows.map(({ status }) => status), created];
  };
  const [applied, missing] = ['applied', 'target-missing'];
  assert.deepEqual(await made(form, first, last()), [applied, applied, applied, 3]);
  assert.deepEqual(await made(last(), first, form), [applied, applied, applied, 3]);
  assert.deepEqual(await made(form, first, last({ redirectwebpage: UNKNOWN })), [missing, missing, missing, 0]);
  assert.deepEqual(await made(form, first), [missing, missing, 0]);
  // A record of another table does not stand for the one that is named.
  assert.deepEqual(await made(creating('form', 'advancedform', { id: id(101), startstep: id(101) })), [missing, 0]);
  const page = (number, fields) =>
    creating(`page${number}`, 'webpage', { ...NEEDED.webpage, id: id(number), ...fields });
  assert.deepEqual(await made(page(104, { masterwebpageid: id(104) })), [applied, 1]);
  // No record stands above itself.
  assert.deepEqual(await made(page(104, { parentpageid: id(104) })), [missing, 0]);
  assert.deepEqual(await made(page(104, { parentpageid: id(105) }), page(105, { parentpageid: id(104) })), [
    missing,
    missing,
    0,
  ]);
});

test('a new cloud flow has the web roles that it names', async (t) => {
  const site = await correctionsSite(t, { records: [...siteRecords(), record('webrole', KNOWN.webrole, 'Readers')] });
  const roles = { adx_CloudFlowConsumer_adx_webrole: [KNOWN.webrole] };
  const { portal } = await site.load([creating('flow', 'cloudflowconsumer', roles)]);
  assert.deepEqual(
    portal.cloudFlows.map(({ roleIds }) => roleIds),
    [[KNOWN.webrole]],
  );
});

test('no module resolves a link that the tables do not state', () => {
  // IDs that lead to no record of the portal, or that are the record's own.
  const others = new Set(['defaultlanguage', 'environmentvariable', 'formid', 'portallanguageid', 'processid']);
  // The names of columns, tabs and views.
  const names = /logicalname$|^(?:odata_)?view$|^(?:tabname|onsavefromattribute)$/;
  const stated = new Set(LINKS.map(({ field }) => field));
  const folder = new URL('../lib/', import.meta.url);
  const unstated = [];
  for (const name of fs.readdirSync(folder, { recursive: true }).filter((item) => item.endsWith('.mjs'))) {
    const text = fs.readFileSync(new URL(name.replaceAll('\\', '/'), folder), 'utf8');
    for (const [, field] of text.matchAll(
      /\b(?:id|norm|canonical|\w+Id|\w*[iI]dOf|idList|idText|canonicalStepId|guidOf)\((?:field|fieldOf|portalField)\([^()]*?, '(\w+)'/g,
    ))
      if (!stated.has(field) && !others.has(field) && !names.test(field)) unstated.push(`${name}: ${field}`);
  }
  assert.deepEqual(unstated, []);
  assert.throws(() => linkId({ kind: 'webpage' }, 'nolink'), /nolink is no link of a webpage/);
  assert.throws(() => linkId({ kind: 'webpage' }, 'webpageid'), /is no link/, 'its own ID is no link');
});
