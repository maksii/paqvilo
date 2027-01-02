// @test-kind contract: compare-hosted tells a kind that the hosted site no longer has from one that cannot be read, reports website access, and judges the fields of a page apart from its name (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { hostedSite, HOME, recordId } from './support/hosted-site.mjs';

const PUBLISHED = recordId(3);
const MEMBERS = recordId(4);
const REVIEWERS = recordId(10);
const RULE = recordId(17);
const EDITORS = recordId(18);
const SNIPPET = recordId(21);
const PAGE = recordId(13);
const TEMPLATE = recordId(2);

const member = ['webrole', MEMBERS, 'Members', {}];
const access = (fields = {}) => [
  'websiteaccess',
  EDITORS,
  'Editors',
  { manageweblinksets: true, adx_websiteaccess_webrole: [REVIEWERS], ...fields },
];
const rule = [
  'webpageaccesscontrolrule',
  RULE,
  'Reviewers only',
  {
    webpageid: HOME,
    right: 2,
    scope: 1,
    adx_webpageaccesscontrolrule_webrole: [REVIEWERS],
    adx_accesscontrolrule_publishingstate: [PUBLISHED],
  },
];
const reviewers = ['webrole', REVIEWERS, 'Reviewers', {}];

function site(t, records, options) {
  const portal = hostedSite(t, { records, ...options });
  const write = (name, fields) => portal.write(`portal/${name}`, YAML.stringify(fields));
  write('publishingstate.yml', [{ adx_publishingstateid: PUBLISHED, adx_name: 'Published', adx_isdefault: true }]);
  write('web-roles/Members.webrole.yml', { adx_webroleid: MEMBERS, adx_name: 'Members' });
  return { ...portal, writeSource: write };
}
const exportAccess = (portal, fields = {}) =>
  portal.writeSource('websiteaccess.yml', [
    {
      adx_websiteaccessid: EDITORS,
      adx_name: 'Editors',
      adx_manageweblinksets: true,
      adx_websiteaccess_webrole: [MEMBERS],
      ...fields,
    },
  ]);
const exportSnippet = (portal) =>
  portal.writeSource('content-snippets/Greeting.contentsnippet.yml', {
    adx_contentsnippetid: SNIPPET,
    adx_name: 'Greeting',
    adx_value: 'Hello',
  });
async function drafted(portal) {
  const { capture } = await portal.capture();
  const result = await portal.compare('--draft', 'draft.yml');
  assert.equal(result.status, 0, result.stdout);
  const text = fs.readFileSync(portal.file('draft.yml'), 'utf8');
  return { ...result, capture, text, entries: YAML.parse(text).corrections ?? [] };
}
const resultsOf = ({ comparison }, kind) =>
  comparison.rows.filter((row) => row.kind === kind).map(({ field, result }) => [field, result]);

// @test-kind observation: two GET captures of 2027-01-01 on a demo site of the standard data model gave the sets adx_webpageaccesscontrolrules and adx_websiteaccesses, and each asked list under the name of its relationship, [] when empty and always with a next link
test('the standard data model drafts a page rule and a website access with their web roles', async (t) => {
  const withoutStates = [...rule.slice(0, 3), { ...rule[3], adx_accesscontrolrule_publishingstate: [] }];
  const portal = site(t, [access(), withoutStates, reviewers, member], { standard: {} });
  const { entries, capture } = await drafted(portal);
  assert.equal(capture.dataModel, 'standard');
  const byId = (id) => entries.find(({ create }) => create?.id === id);
  const roles = { webpageaccesscontrolrule_webrole: [REVIEWERS] };
  assert.deepEqual(byId(RULE).create, { id: RULE, webpageid: HOME, scope: 1, right: 2, ...roles });
  assert.deepEqual(byId(EDITORS).create, {
    id: EDITORS,
    manageweblinksets: true,
    websiteaccess_webrole: [REVIEWERS],
  });
  assert.ok(byId(RULE).changesAccess && byId(EDITORS).changesAccess);
});

// @test-kind unproven: no recorded rule had a publishing state, so a filled list is assumed to look like that of the web roles
test('the publishing states of a page rule in the standard data model are drafted', async (t) => {
  const { entries } = await drafted(site(t, [rule, reviewers, member], { standard: {} }));
  const { create } = entries.find((entry) => entry.create?.id === RULE);
  assert.deepEqual(create.accesscontrolrule_publishingstate, [PUBLISHED]);
});

const without = ({ adx_webpageaccesscontrolrule_webrole: _rule, adx_websiteaccess_webrole: _access, ...fields }) =>
  fields;
const rolesIn = ({ comparison }, kind = 'websiteaccess') =>
  comparison.rows.filter(({ field }) => field === `${kind}_webrole`).map(({ result, why }) => [result, why]);

// @test-kind observation: on an enhanced site a rule without the key adx_webpageaccesscontrolrule_webrole, one with an empty list and one that is only linked to the role answered 403 to a visitor with the role, and with the key 200 (two recordings of 2027-01-01, rec-privilege-depth-and-links)
test('a record of the enhanced data model without the key of the web roles, or with an empty list, names nobody', async (t) => {
  const silent = [
    ['webpageaccesscontrolrule', recordId(40), 'Rule without key', without(rule[3])],
    [
      'webpageaccesscontrolrule',
      recordId(41),
      'Rule with none',
      { ...rule[3], adx_webpageaccesscontrolrule_webrole: [] },
    ],
    ['websiteaccess', recordId(42), 'Access without key', without(access()[3])],
    ['websiteaccess', recordId(43), 'Access with none', access({ adx_websiteaccess_webrole: [] })[3]],
  ];
  const portal = site(t, [...silent, member]);
  const { capture, entries } = await drafted(portal);
  for (const [kind, id] of silent) {
    const { values } = capture.records[kind].find((record) => record.id === id);
    assert.deepEqual(values[`${kind}_webrole`], { text: '' });
    const entry = entries.find(({ create }) => create?.id === id);
    assert.deepEqual(entry.create[`${kind}_webrole`], []);
    assert.equal(entry.changesAccess, true);
    assert.match(entry.reason, /no web role/);
  }
  // The links between components give no role, and neither do the mspp_ tables: nothing asks for them.
  assert.ok(!portal.requests.some(({ url }) => /mspp_|powerpagecomponent_powerpagecomponent/.test(url.href)));
});

// @test-kind observation: the recordings of the test above
test('web roles that the hosted record does not name are taken away here', async (t) => {
  const portal = site(t, [['websiteaccess', EDITORS, 'Editors', without(access()[3])], member]);
  exportAccess(portal);
  const first = await drafted(portal);
  assert.deepEqual(rolesIn(first), [['local-only', undefined]]);
  const [{ exclude, changesAccess }] = first.entries;
  assert.deepEqual([exclude, changesAccess], [['Members'], true]);
  exportAccess(portal, { adx_websiteaccess_webrole: [] });
  assert.deepEqual(rolesIn(await portal.compare()), [['equal', undefined]]);
});

test('a component whose content cannot be read is not taken for one without web roles', async (t) => {
  const portal = site(t, [
    ['websiteaccess', EDITORS, 'Editors', '{"manageweblinksets":'],
    ['webpageaccesscontrolrule', RULE, 'Damaged rule', 'null'],
    member,
  ]);
  exportAccess(portal);
  const { entries, text, ...result } = await drafted(portal);
  const why = 'the content of the hosted record could not be read, so its links are not known';
  assert.deepEqual(rolesIn(result), [['not-readable', why]]);
  assert.ok(!entries.some(({ exclude, create }) => exclude || create));
  assert.ok(text.includes(`webpageaccesscontrolrule Damaged rule (${why})`), text);
});

// A standard row lists the linked records that the person may read and does not say that it leaves out others.
async function roleLists(t, options) {
  const records = [access(), rule, reviewers, member];
  const portal = site(t, records, { ...options, mirage: { corrections: 'corrections.yml' } });
  exportAccess(portal);
  const about = { purpose: 'matches-live', evidence: 'the hosted site', reason: 'An invented reason.' };
  const change = { target: { websiteaccess: 'Editors' }, field: 'websiteaccess_webrole', changesAccess: true };
  portal.write('corrections.yml', { corrections: [{ id: 'none', ...about, ...change, exclude: ['Members'] }] });
  return drafted(portal);
}
const narrowerRead = (depth) => async (t) => {
  const { entries, text, comparison } = await roleLists(t, { standard: {}, depth });
  const why = 'the signed-in person may not read every record that it can be linked to, so links can be missing';
  assert.deepEqual(
    rolesIn({ comparison }).filter(([result]) => result !== 'hosted-only'),
    [['not-readable', why]],
  );
  assert.equal(comparison.corrections[0].outcome, 'not-readable');
  assert.ok(text.includes(`webpageaccesscontrolrule Reviewers only (${why})`), text);
  assert.ok(!entries.some(({ exclude }) => exclude));
};
const ROLES_LEFT_OUT = 'web roles that the person may not read are not taken for missing ones, for the read depth';
// @test-kind observation: recorded 2027-01-01 in a hosted environment between tables with the same kind of many-to-many relationship, two runs: with Read at User level an expanded list lacks the linked rows of others, and nothing says so
test(`${ROLES_LEFT_OUT} Basic`, narrowerRead('Basic'));
// Local is the depth of a business unit, and Deep that of a business unit with its child units.
for (const depth of ['Local', 'Deep', '', null])
  // @test-kind compatibility: the depth Global is documented as every row of the organisation
  test(`${ROLES_LEFT_OUT} ${depth || depth === null ? depth : 'of no role'}`, narrowerRead(depth));

// The role that the hosted record does not name is proven to be gone from it: the correction that takes it away is right.
const completeLists = (options) => async (t) => {
  const { entries, text, capture, comparison } = await roleLists(t, options);
  assert.ok(!rolesIn({ comparison }).some(([result]) => result === 'not-readable'));
  assert.equal(comparison.corrections[0].outcome, 'confirmed');
  assert.deepEqual(capture.records.websiteaccess[0].values.websiteaccess_webrole, { text: REVIEWERS });
  const created = entries.find(({ create }) => create?.id === RULE).create;
  assert.deepEqual(created.webpageaccesscontrolrule_webrole, [REVIEWERS]);
  assert.ok(!text.includes('links can be missing'), text);
};
// @test-kind compatibility: the depth Global is documented as every row of the organisation
test('web role lists are complete for the read depth Global', completeLists({ standard: {}, depth: 'Global' }));

// In the enhanced data model the roles are IDs in the JSON of the component itself (`content`), which comes whole or not at
// all, and no request expands a link (INCOMPLETE_LINKS and readKind, lib/hosted-configuration.mjs). So how far the person may
// read web roles cannot shorten the list of a component that was read.
for (const depth of ['Basic', 'Local', 'Deep', '', null])
  test(
    `web role lists of the enhanced data model are complete for the read depth ${depth || depth === null ? depth : 'of no role'}`,
    completeLists({ depth }),
  );

// @test-kind observation: recorded 2027-01-01 in a hosted environment between tables with the same kind of many-to-many relationship, two runs: without Read on the linked table the whole request answers 403 0x80040220 with a message that names that table
test('without the right to read web roles, records that link to them are not readable, and the reason names that table', async (t) => {
  const portal = site(t, [access(), rule, reviewers, member], { standard: { unreadable: 'adx_webrole' }, depth: '' });
  exportAccess(portal);
  const { capture, entries, comparison } = await drafted(portal);
  const why = 'the signed-in person may not read the table adx_webrole';
  for (const kind of ['webrole', 'websiteaccess', 'webpageaccesscontrolrule']) {
    assert.equal(capture.notReadable[kind], why, kind);
    assert.ok(!Object.hasOwn(capture.records, kind), kind);
    assert.ok(!capture.completeKinds.includes(kind), kind);
  }
  assert.ok(!JSON.stringify(capture).includes(REVIEWERS));
  assert.deepEqual(entries, []);
  const rows = comparison.rows.filter(({ kind }) => kind === 'websiteaccess');
  assert.ok(rows.length);
  for (const row of rows) assert.deepEqual([row.result, row.why], ['not-readable', why]);
});

// @test-kind observation: the recording of the test above
test('without the right to read snippets, none is taken for gone', async (t) => {
  const records = [['contentsnippet', SNIPPET, 'Greeting', { value: 'Good morning' }], member];
  const portal = site(t, records, { standard: { unreadable: 'adx_contentsnippet' }, depth: '' });
  exportSnippet(portal);
  const { capture, entries, comparison } = await drafted(portal);
  const why = 'the signed-in person may not read the table adx_contentsnippet';
  assert.equal(capture.notReadable.contentsnippet, why);
  assert.ok(!Object.hasOwn(capture.records, 'contentsnippet'));
  assert.ok(!capture.completeKinds.includes('contentsnippet'));
  const rows = comparison.rows.filter(({ kind }) => kind === 'contentsnippet');
  assert.ok(rows.length);
  for (const row of rows) assert.deepEqual([row.result, row.why], ['not-readable', why]);
  assert.ok(!entries.some(({ target }) => target?.contentsnippet));
});

test('a relationship that the organisation does not have leaves the record out and not the capture', async (t) => {
  const unknown = ['adx_accesscontrolrule_publishingstate', 'adx_websiteaccess_webrole'];
  const portal = site(t, [access(), rule, reviewers, member], { standard: { unknown } });
  const { capture, entries, text } = await drafted(portal);
  const [{ values }] = capture.records.webpageaccesscontrolrule;
  assert.equal(values.webpageaccesscontrolrule_webrole.text, REVIEWERS);
  assert.ok(!Object.hasOwn(values, 'accesscontrolrule_publishingstate'));
  assert.deepEqual(
    entries.map(({ create }) => create.id),
    [REVIEWERS],
  );
  assert.match(text, /Reviewers only \(the capture could not read the publishingstate records that it is linked to\)/);
  assert.match(text, /websiteaccess Editors \(the capture could not read the webrole records that it is linked to\)/);

  exportAccess(portal);
  const roles = (await portal.compare()).comparison.rows.find(({ field }) => field === 'websiteaccess_webrole');
  assert.deepEqual(
    [roles.result, roles.why],
    ['not-readable', 'the organisation did not give the capture these links'],
  );
});

for (const [model, standard] of [['enhanced'], ['standard', {}]])
  test(`a website access of the ${model} data model is compared, and one that only the export has is reported`, async (t) => {
    const records = [access({ managesitemarkers: true }), reviewers, member];
    const portal = site(t, records, { standard });
    exportAccess(portal);
    const both = await drafted(portal);
    const open = resultsOf(both, 'websiteaccess').filter(([, result]) => result !== 'equal');
    assert.deepEqual(open.toSorted(), [
      ['managesitemarkers', 'differs'],
      ['websiteaccess_webrole', 'hosted-only'],
      ['websiteaccess_webrole', 'local-only'],
    ]);
    assert.ok(both.entries.filter(({ target }) => target.websiteaccess).every(({ changesAccess }) => changesAccess));

    records.shift();
    fs.rmSync(portal.file('draft.yml'));
    const gone = await drafted(portal);
    assert.deepEqual(resultsOf(gone, 'websiteaccess'), [[undefined, 'local-only']]);
    const entry = gone.entries.find(({ target }) => target.websiteaccess);
    assert.deepEqual([entry.active, entry.changesAccess], [false, true]);
  });

// Only a right to every row of the organisation proves that an empty list is complete.
for (const [model, standard] of [['enhanced'], ['standard', {}]])
  for (const [depth, expected] of [
    ['Global', 'contradicted'],
    ['Deep', 'not-readable'],
    ['Local', 'not-readable'],
    ['Basic', 'not-readable'],
    ['RecordFilter', 'not-readable'],
    ['', 'not-readable'],
    [null, 'not-readable'],
  ])
    // @test-kind compatibility: Microsoft documents RetrieveUserPrivilegeByPrivilegeName as a GET that gives the depth of a privilege with that of the teams, and the depth Global as every row of the organisation
    test(`the last record of a kind is ${expected} once it is deleted, for the read depth ${depth || depth === null ? depth : 'of no role'} in the ${model} data model`, async (t) => {
      const records = [['contentsnippet', SNIPPET, 'Greeting', { value: 'Good morning' }], member];
      const portal = site(t, records, { standard, depth, mirage: { corrections: 'corrections.yml' } });
      exportSnippet(portal);
      const change = { target: { contentsnippet: 'Greeting' }, field: 'value', expect: 'Hello', set: 'Good morning' };
      const about = { purpose: 'matches-live', evidence: 'the hosted site', reason: 'An invented reason.' };
      portal.write('corrections.yml', { corrections: [{ id: 'greeting', ...about, ...change }] });
      await portal.capture();
      assert.equal((await portal.compare()).comparison.corrections[0].outcome, 'confirmed');
      records.shift();
      await portal.capture();
      const after = await portal.compare();
      assert.equal(after.comparison.corrections[0].outcome, expected);
      const results = new Set(resultsOf(after, 'contentsnippet').map(([, result]) => result));
      assert.deepEqual([...results], [expected === 'contradicted' ? 'local-only' : 'not-readable']);
    });

// @test-kind security: a secret in a page stays a hash under any name, and so does the value of a setting whose name marks one, while the name alone hides no field of a page (mirage/docs/hosted-comparison.md)
test('a page is no secret because of its name, and a secret in it is still none to read', async (t) => {
  const key = 'AccountKey=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA';
  const lone = 'invented-value-of-a-key-0001';
  const fields = { partialurl: 'reset', parentpageid: HOME, pagetemplateid: TEMPLATE, isroot: true };
  const page = (id, name, copy) => ['webpage', id, name, { ...fields, partialurl: `reset-${id.at(-1)}`, copy }];
  const portal = site(t, [
    page(PAGE, 'Reset password', '<p>Choose a new one.</p>'),
    page(recordId(14), 'Reset password by mail', `<p>${key}</p>`),
    page(recordId(15), 'Reset token', lone),
    ['sitesetting', recordId(30), 'Reset/Password', { value: lone }],
    ['contentsnippet', recordId(31), 'Reset/Password', { value: lone }],
    member,
  ]);
  portal.writeSource('page-templates/Plain.pagetemplate.yml', { adx_pagetemplateid: TEMPLATE, adx_name: 'Plain' });
  const { entries, capture, text, stdout } = await drafted(portal);
  assert.deepEqual(
    entries.map(({ create }) => [create.id, create.copy]),
    [[PAGE, '<p>Choose a new one.</p>']],
  );
  for (const output of [JSON.stringify(capture), text, stdout])
    assert.ok(!output.includes(key) && !output.includes(lone));
});
