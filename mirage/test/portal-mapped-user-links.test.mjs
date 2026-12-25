// @test-kind observation: online-behaviour-parity list-bh-notelinks enhanced-listed and standard-listed (2026-12-25, a site with enhanced authorization off and on): what each missing Append or Append To answers for a note, a many-to-many link from both sides and a lookup.
// Tables and people are invented: a case (Contact scope) with notes (Parent scope) and items (Global), linked many-to-many.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const G = (n) => '66666666-6666-4666-8666-' + String(n).padStart(12, '0');
const base = { read: true, create: true, write: true, delete: true, append: true, appendto: true };
const col = (name, type) => `<attribute PhysicalName="${name}"><Name>${name}</Name><Type>${type}</Type></attribute>`;

async function start(t, enhanced, state) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-mapped-links-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const portal = path.join(root, 'portal'),
    solution = path.join(root, 'solution');
  await fs.mkdir(portal, { recursive: true });
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  const w = (f, v) => fs.writeFile(path.join(portal, f), typeof v === 'string' ? v : JSON.stringify(v));
  await w('website.yml', `adx_name: Invented\nadx_websiteid: ${G(90)}\nadx_enhancedauthorization: ${enhanced}\n`);
  await w('webrole.yml', [{ adx_webroleid: G(1), adx_name: 'Member' }]);
  const perm = (id, table, scope, k, extra = {}) => ({
    adx_entitypermissionid: id,
    adx_entityname: k,
    adx_entitylogicalname: table,
    adx_scope: scope,
    adx_entitypermission_webrole: [G(1)],
    ...Object.fromEntries(Object.entries({ ...base, ...state[k] }).map(([r, v]) => ['adx_' + r, v])),
    ...extra,
  });
  await w('tablepermission.yml', [
    perm(G(10), 'x_case', 756150001, 'case', { adx_contactrelationship: 'x_contact_case' }),
    perm(G(11), 'annotation', 756150003, 'note', {
      adx_parententitypermission: G(10),
      adx_parentrelationship: 'x_case_Annotations',
    }),
    perm(G(12), 'x_item', 756150000, 'item'),
  ]);
  await w(
    'sitesetting.yml',
    [
      ['error/innererror', 'true'],
      ...Object.entries({
        x_case: `x_caseid,x_name,x_visitor,x_item${state.unlisted ? '' : ',x_item_case'}`,
        x_item: `x_itemid,x_name${state.unlisted ? '' : ',x_item_case'}`,
        annotation: 'annotationid,subject,notetext,objectid,objectid_x_case',
      }).flatMap(([e, f]) => [
        [e + '/enabled', 'true'],
        [e + '/fields', f],
      ]),
    ].map(([n, v]) => ({ adx_name: 'Webapi/' + n, adx_value: v })),
  );
  for (const [e, more, notes] of [
    ['x_case', col('x_visitor', 'lookup') + col('x_item', 'lookup'), 1],
    ['x_item', '', 0],
  ]) {
    await fs.mkdir(path.join(solution, 'Entities', e), { recursive: true });
    await fs.writeFile(
      path.join(solution, 'Entities', e, 'Entity.xml'),
      `<Entity><Name>${e}</Name><EntityInfo><entity Name="${e}"><EntitySetName>${e}s</EntitySetName><HasNotes>${notes}</HasNotes><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes>${col(e + 'id', 'primarykey')}${col('x_name', 'nvarchar')}${more}</attributes></entity></EntityInfo></Entity>`,
    );
  }
  const one = (n, from, to, c) =>
    `<EntityRelationship Name="${n}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${from}</ReferencingEntityName><ReferencedEntityName>${to}</ReferencedEntityName><ReferencingAttributeName>${c}</ReferencingAttributeName></EntityRelationship>`;
  await fs.writeFile(
    path.join(solution, 'Other/Relationships.xml'),
    `<EntityRelationships>${one('x_contact_case', 'x_case', 'contact', 'x_visitor')}${one('x_item_x_case', 'x_case', 'x_item', 'x_item')}${one('x_case_Annotations', 'annotation', 'x_case', 'objectid')}<EntityRelationship Name="x_item_case"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>x_item</FirstEntityName><SecondEntityName>x_case</SecondEntityName><IntersectEntityName>x_item_case</IntersectEntityName><Entity1IntersectAttribute>x_itemid</Entity1IntersectAttribute><Entity2IntersectAttribute>x_caseid</Entity2IntersectAttribute></EntityRelationship></EntityRelationships>`,
  );
  const sim = await createSimulator({
    sourceDir: portal,
    solutionRoots: [solution],
    solutionOrder: 'explicit',
    watch: false,
    port: 0,
    observed: null,
  });
  ownedFixture(t).add(() => sim.close());
  await sim.store.transact(() => {
    const T = sim.store.state.tables;
    T.contact = [{ contactid: G(4), fullname: 'Member', statecode: 0 }];
    T.x_case = [
      { x_caseid: G(5), x_name: 'own', x_visitor: { id: G(4), logical_name: 'contact' } },
      { x_caseid: G(6), x_name: 'foreign' },
    ];
    T.x_item = [{ x_itemid: G(7), x_name: 'item' }];
    T.annotation = [];
  });
  const cookie = sim.signIn(G(4), { roles: ['Member'] }).cookieHeader;
  const call = async (method, route, value) => {
    const response = await fetch(sim.url + route, {
      method,
      headers: {
        cookie,
        __RequestVerificationToken: sim.csrf,
        ...(value ? { 'content-type': 'application/json' } : {}),
      },
      ...(value ? { body: JSON.stringify(value) } : {}),
    });
    const text = await response.text();
    if (response.status === 204) return 'ok';
    const { error } = JSON.parse(text);
    assert.equal(response.status, 403, text);
    if (error.code === '90040106') {
      const [, related, table] = /table (\S+) to (\S+)$/.exec(error.message);
      return `portal: ${related} to ${table}`;
    }
    if (error.code !== '9004010D') return `portal: ${error.code}`;
    assert.equal(error.message, 'Common Data Service error occurred.');
    assert.equal(error.innererror.code, '0x80040220');
    return `organization: ${/is missing (prvAppend(?:To)?)\S* .* for entity '(\w+)'/.exec(error.innererror.message).slice(1).join(' ')}`;
  };
  return { sim, call };
}

// Each state takes one right away from one table; the answers as recorded.
const CASES = [
  [{}, { note: 'ok', fromCase: 'ok', fromItem: 'ok', setLookup: 'ok', emptyLookup: 'ok' }],
  [
    { note: { appendto: false }, item: { appendto: false } },
    {
      note: 'portal: x_case to annotation',
      fromCase: 'organization: prvAppendTo x_item',
      fromItem: 'portal: x_case to x_item',
      setLookup: 'organization: prvAppendTo x_item',
      emptyLookup: 'ok',
    },
  ],
  [
    { note: { append: false }, item: { append: false } },
    {
      note: 'organization: prvAppend annotation',
      fromCase: 'portal: x_item to x_case',
      fromItem: 'organization: prvAppend x_item',
      setLookup: 'portal: x_item to x_case',
      emptyLookup: 'portal: x_item to x_case',
    },
  ],
  [
    { case: { append: false } },
    {
      note: 'portal: x_case to annotation',
      fromCase: 'organization: prvAppend x_case',
      fromItem: 'portal: x_case to x_item',
      setLookup: 'organization: prvAppend x_case',
      emptyLookup: 'ok',
    },
  ],
  [
    { case: { appendto: false } },
    {
      note: 'organization: prvAppendTo x_case',
      fromCase: 'portal: x_item to x_case',
      fromItem: 'organization: prvAppendTo x_case',
      setLookup: 'portal: x_item to x_case',
      emptyLookup: 'portal: x_item to x_case',
    },
  ],
];
const OWN = `/_api/x_cases(${G(5)})`,
  ITEM = `/_api/x_items(${G(7)})`;

for (const [state, expected] of CASES)
  test(`links with ${JSON.stringify(state)}: the portal's pair of rights, then the mapped user's`, async (t) => {
    for (const enhanced of [0, 3]) {
      // Without enhanced authorization the organization checks nothing.
      const answers = Object.fromEntries(
        Object.entries(expected).map(([name, answer]) => [
          name,
          enhanced ? answer : answer.replace(/^organization.*/, 'ok'),
        ]),
      );
      const { sim, call } = await start(t, enhanced, state);
      const { store } = sim;
      const links = () => (store.state.tables.x_item_case ?? []).length;
      const setLink = (on) =>
        store.transact(() => {
          store.state.tables.x_item_case = on ? [{ x_item_caseid: G(8), x_itemid: G(7), x_caseid: G(5) }] : [];
        });
      const own = () => store.state.tables.x_case.find((row) => row.x_caseid === G(5));
      const setLookup = (on) =>
        store.transact(() => {
          own().x_item = on ? { id: G(7), logical_name: 'x_item' } : null;
        });
      const note = { subject: 's', 'objectid_x_case@odata.bind': `/x_cases(${G(5)})` };
      assert.equal(await call('POST', '/_api/annotations', note), answers.note);
      assert.equal(store.tableRows('annotation').length, answers.note === 'ok' ? 1 : 0);
      for (const [name, link, other, key] of [
        ['fromCase', `${OWN}/x_item_case`, ITEM, G(7)],
        ['fromItem', `${ITEM}/x_item_case`, OWN, G(5)],
      ]) {
        const allowed = answers[name] === 'ok';
        await setLink(false);
        assert.equal(await call('POST', `${link}/$ref`, { '@odata.id': sim.url + other }), answers[name], name);
        assert.equal(links(), allowed ? 1 : 0, name);
        await setLink(true);
        assert.equal(await call('DELETE', `${link}(${key})/$ref`), answers[name], `${name} removed`);
        assert.equal(links(), allowed ? 0 : 1, `${name} removed`);
      }
      for (const [method, route, value] of [
        ['PATCH', OWN, { 'x_item@odata.bind': `/x_items(${G(7)})` }],
        ['PUT', `${OWN}/x_item/$ref`, { '@odata.id': sim.url + ITEM }],
      ]) {
        await setLookup(false);
        assert.equal(await call(method, route, value), answers.setLookup, method);
        assert.equal(own().x_item?.id ?? null, answers.setLookup === 'ok' ? G(7) : null, method);
      }
      await setLookup(true);
      assert.equal(await call('DELETE', `${OWN}/x_item/$ref`), answers.emptyLookup);
      assert.equal(own().x_item?.id ?? null, answers.emptyLookup === 'ok' ? null : G(7));
      const foreign = `/_api/x_cases(${G(6)})/x_item_case/$ref`;
      assert.equal(await call('POST', foreign, { '@odata.id': sim.url + ITEM }), 'portal: x_item to x_case');
    }
  });

// Recorded with the relationship in neither column list and without Write on the item: enhanced-plain, two runs.
test('the portal ends its own checks before Dataverse asks the mapped user', async (t) => {
  const { sim, call } = await start(t, 3, { unlisted: true, item: { append: false, appendto: false, write: false } });
  const link = (from, to) => call('POST', `${from}/x_item_case/$ref`, { '@odata.id': sim.url + to });
  assert.equal(await link(ITEM, OWN), 'portal: x_case to x_item');
  await sim.close();
  for (const [state, from, to, answer] of [
    [{ item: { appendto: false } }, OWN, ITEM, 'portal: 90040101'],
    [{ item: { append: false, write: false } }, ITEM, OWN, 'portal: 90040103'],
  ]) {
    const next = await start(t, 3, { ...state, unlisted: true });
    const reply = await next.call('POST', `${from}/x_item_case/$ref`, { '@odata.id': next.sim.url + to });
    assert.equal(reply, answer);
    assert.equal((next.sim.store.state.tables.x_item_case ?? []).length, 0);
  }
});
