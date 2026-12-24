// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: an insert form of a table with a Parent permission below a Contact, an Account, a Self or a Global permission or below an inactive one, its lookup left empty, and (not below Self) set to an own and to a foreign parent, and the create dialog of a subgrid; the JSON transport is Mirage's own way to send the same save
// The sources, tables, names and rows are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ticketSite, basicForm, rowId, CONTACT, OTHER_CONTACT } from './support/ticket-forms-site.mjs';
import { DataError } from '../lib/data.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const OWN = rowId('a', 1),
  FOREIGN = rowId('a', 2),
  ACCOUNT = rowId('e', 1),
  OTHER_ACCOUNT = rowId('e', 2),
  ROLE = rowId('f', 1),
  PARENT = rowId('f', 2),
  LEAF = rowId('f', 3);
const REFUSAL = "You don't have the appropriate permissions.";
const MODAL = '/_portal/modal-form-template-path/site?entityformid=new';
const SCOPE = { global: 756150000, contact: 756150001, account: 756150002, parent: 756150003, self: 756150004 };
const FIELDS = [
  { name: 'x_name', type: 'text', label: 'Name' },
  { name: 'x_customerref', type: 'lookup', dataverseType: 'lookup', label: 'Customer', targets: ['x_customer'] },
];

const relationship = (name, from, column, to) =>
  `<EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${from}</ReferencingEntityName><ReferencedEntityName>${to}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`;
const SOLUTION = {
  'Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'Relationships.xml': `<EntityRelationships>${relationship('x_contact_customer', 'x_customer', 'x_owner', 'contact')}${relationship('x_account_customer', 'x_customer', 'x_company', 'account')}${relationship('x_customer_tickets', 'x_ticket', 'x_customerref', 'x_customer')}${relationship('x_contact_tickets', 'x_ticket', 'x_requester', 'contact')}</EntityRelationships>`,
};
const permission = (id, table, scope, rights, extra = {}) =>
  Object.entries({
    adx_entitypermissionid: id,
    adx_entityname: table,
    adx_entitylogicalname: table,
    adx_scope: SCOPE[scope],
    adx_entitypermission_webrole: `[${ROLE}]`,
    ...Object.fromEntries(rights.map((right) => [`adx_${right}`, true])),
    ...extra,
  })
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');

/** The insert form of x_ticket, whose Parent permission is below the permission that `root` describes: Self on contact, or on x_customer. */
async function insertSite(t, { scope, inactive = false }) {
  const [table, above] = scope === 'self' ? ['contact', 'x_contact_tickets'] : ['x_customer', 'x_customer_tickets'];
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'insert-form-solution-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'Other'));
  for (const [name, text] of Object.entries(SOLUTION)) await fs.writeFile(path.join(directory, 'Other', name), text);
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: {
      'new.basicform.yml': basicForm('new', 'insert'),
      'webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member\n`,
      'customers.tablepermission.yml': permission(PARENT, table, scope, ['read', 'append', 'appendto'], {
        ...(scope === 'contact' ? { adx_contactrelationship: 'x_contact_customer' } : {}),
        ...(scope === 'account' ? { adx_accountrelationship: 'x_account_customer' } : {}),
        ...(inactive ? { statecode: 1, statuscode: 2 } : {}),
      }),
      'tickets.tablepermission.yml': permission(
        LEAF,
        'x_ticket',
        'parent',
        ['read', 'create', 'write', 'delete', 'append', 'appendto'],
        { adx_parententitypermission: PARENT, adx_parentrelationship: above },
      ),
    },
    schemas: { new: { entity: 'x_ticket', mode: 100000000, fields: FIELDS } },
    options: { solutionRoots: [directory] },
    mutate: (initial) => {
      initial.permissions = [];
      Object.assign(initial.simulator, {
        permissionSource: 'exported',
        contactRoles: [{ contactId: CONTACT, roleId: ROLE }],
      });
      initial.mappings.account = { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' };
      initial.mappings.contact.fields.parentcustomerid = { dataverseType: 'lookup', targets: ['account'] };
      initial.mappings.x_ticket.fields.x_requester = { dataverseType: 'lookup', targets: ['contact'] };
      Object.assign(initial.mappings.x_customer.fields, {
        x_owner: { dataverseType: 'lookup', targets: ['contact'] },
        x_company: { dataverseType: 'lookup', targets: ['account'] },
      });
      initial.tables.account = [
        { accountid: ACCOUNT, name: 'Contoso' },
        { accountid: OTHER_ACCOUNT, name: 'Fabrikam' },
      ];
      initial.tables.contact[0].parentcustomerid = { id: ACCOUNT, logical_name: 'account' };
      initial.tables.x_customer = [
        [OWN, 'Own', CONTACT, ACCOUNT],
        [FOREIGN, 'Foreign', OTHER_CONTACT, OTHER_ACCOUNT],
      ].map(([id, x_name, contact, account]) => ({
        x_customerid: id,
        x_name,
        x_owner: { id: contact, logical_name: 'contact' },
        x_company: { id: account, logical_name: 'account' },
      }));
    },
  });
  const sent = [];
  site.app.store.setPluginPipeline(
    ({ stage, operation, entity, query, target }) => {
      if (stage === 10)
        sent.push({
          operation,
          entity,
          xml: query?.query?.replace(/>\s+</g, '><').trim(),
          target: structuredClone(target ?? null),
        });
    },
    () => true,
  );
  return { ...site, sent };
}

const posted = (id) => ({
  x_customerref: id ?? '',
  x_customerref_name: id ? 'Shown <as> chosen' : '',
  x_customerref_entityname: id ? 'x_customer' : '',
});
/** The two ways a save reaches Mirage; each answers what the visitor sees. */
const WAYS = {
  'posted on a page': (site, name, id) => site.submit('new', 'InsertButton', { x_name: name, ...posted(id) }),
  json: async (site, name, id) =>
    site.api('/__sim/forms/entityform/new/submit', 'POST', {
      values: { x_name: name, ...(id ? { 'x_customerref@odata.bind': `/x_customers(${id})` } : {}) },
    }),
};
const byId = (id, filter = '') =>
  filter
    ? `<fetch mapping="logical" distinct="true"><entity name="x_customer"><filter><condition attribute="x_customerid" operator="eq" value="${id}" /></filter><filter type="and"><filter type="or" hint="union">${filter}</filter></filter></entity></fetch>`
    : `<fetch><entity name="x_customer"><filter><condition attribute="x_customerid" operator="eq" value="${id}" /></filter></entity></fetch>`;

function assertSaved(answer, way) {
  if (way === 'json') {
    assert.equal(answer.status, 201);
    assert.deepEqual(answer.json.outcome, { type: 'message', message: 'Saved', hideForm: true });
    return;
  }
  assert.equal(answer.status, 200);
  assert.match(answer.html, /<div id="MessagePanel" [^>]*role="alert"><span id="MessageLabel"[^>]*>Saved<\/span>/);
  assert.doesNotMatch(answer.html, /id="EntityFormPanel|validation-summary/);
}

function assertRefused(answer, way, { name, id }) {
  if (way === 'json') {
    assert.equal(answer.status, 403);
    assert.deepEqual(answer.json.error.validationErrors, [{ code: 'PermissionDenied', message: REFUSAL }]);
    assert.equal(answer.json.postback, undefined, 'the browser shows the summary, not the message panel');
    return;
  }
  assert.equal(answer.status, 200);
  assert.doesNotMatch(answer.html, /id="MessagePanel"/);
  assert.match(
    answer.html,
    /<div id="ValidationSummary\w*_EntityFormView" class="validation-summary alert alert-error alert-danger alert-block"\s+tabindex="0"><h2 class="validation-header" role="none"><span role="presentation" class="fa fa-info-circle"><\/span> The form could not be submitted for the following reasons:<\/h2><ul role="presentation"><li>You don't have the appropriate permissions\.<\/li><\/ul><\/div>/,
  );
  const [form, summary, field] = ['class="entity-form', 'id="ValidationSummary', 'id="x_name"'].map((text) =>
    answer.html.indexOf(text),
  );
  assert.ok(form > 0 && form < summary && summary < field, 'the summary is in the form, above the fields');
  const box = (column) => new RegExp(`<input name="[^"]*\\$${column}"[^>]*>`).exec(answer.html)?.[0] ?? '';
  assert.match(box('x_name'), new RegExp(`value="${name}"`));
  assert.match(box('x_customerref'), new RegExp(`value="${id}"`));
  assert.match(box('x_customerref_name'), /value="Shown &lt;as&gt; chosen"/);
  assert.match(box('x_customerref_entityname'), /value="x_customer"/);
}

const CONTACT_FILTER = `<condition attribute="x_owner" operator="eq" value="${CONTACT}" />`;
const ACCOUNT_FILTER = `<condition attribute="x_company" operator="eq" value="${ACCOUNT}" />`;
for (const [title, root, cases] of [
  ['a Contact permission', { scope: 'contact' }, { own: CONTACT_FILTER, foreign: CONTACT_FILTER }],
  ['an Account permission', { scope: 'account' }, { own: ACCOUNT_FILTER, foreign: ACCOUNT_FILTER }],
  ['a Global permission', { scope: 'global' }, { own: '' }],
  ['an inactive Contact permission', { scope: 'contact', inactive: true }, { refused: '' }],
  ['an inactive Account permission', { scope: 'account', inactive: true }, { refused: '' }],
])
  test(`an insert form below ${title} creates a row without a parent and checks the parent it names`, async (t) => {
    const site = await insertSite(t, root);
    for (const [way, save] of Object.entries(WAYS)) {
      await t.test(way, async () => {
        site.sent.length = 0;
        assertSaved(await save(site, `empty ${way}`, null), way);
        assert.equal(site.ticket(`empty ${way}`).x_customerref, null);
        assert.deepEqual(
          site.sent.map(({ operation, entity, target }) => [operation, entity, target]),
          [['create', 'x_ticket', { x_name: `empty ${way}`, x_customerref: null }]],
          'no query goes out for an empty lookup, and the create names it',
        );
        for (const [label, filter] of Object.entries(cases)) {
          const name = `${label} ${way}`,
            id = label === 'foreign' ? FOREIGN : OWN;
          site.sent.length = 0;
          const answer = await save(site, name, id);
          if (label === 'own') {
            assertSaved(answer, way);
            assert.equal(site.ticket(name).x_customerref.id, OWN);
          } else {
            assertRefused(answer, way, { name, id });
            assert.equal(site.ticket(name), undefined);
          }
          assert.deepEqual(
            site.sent
              .filter(({ entity }) => ['x_customer', 'x_ticket'].includes(entity))
              .map((item) => item.xml ?? item.operation),
            [byId(id), ...(filter ? [byId(id, filter)] : []), ...(label === 'own' ? ['create'] : [])],
            name,
          );
        }
      });
    }
  });

test('an insert form below a Self permission creates a row without the contact', async (t) => {
  const site = await insertSite(t, { scope: 'self' });
  for (const [way, save] of Object.entries(WAYS)) {
    assertSaved(await save(site, `empty ${way}`, null), way);
    assert.equal(site.ticket(`empty ${way}`).x_requester ?? null, null);
  }
});

test('the create dialog of a subgrid shows an empty lookup and creates the row below the record of the page', async (t) => {
  const site = await insertSite(t, { scope: 'contact' });
  const route = `${MODAL}&languagecode=1033&refentity=x_customer&refid=${OWN}&refrel=x_customer_tickets`;
  assert.doesNotMatch(/<input[^>]*id="x_customerref_name"[^>]*>/.exec(await site.page(route))[0], /\bvalue="[^"]/);
  site.sent.length = 0;
  assertSaved(
    await site.submit('new', 'InsertButton', { x_name: 'Child', ...posted(null) }, { route, modal: true }),
    'posted in the dialog of the subgrid',
  );
  assert.equal(site.ticket('Child').x_customerref.id, OWN);
  assert.equal(site.sent.find(({ operation }) => operation === 'create').target.x_customerref.id, OWN);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the create dialog of a list and of a subgrid below a Contact permission, its lookup left empty, set to an own parent (the list's dialog) and to a foreign one; the JSON transport is Mirage's own way to send the same save
test('a create dialog keeps the chosen parent and refuses a foreign one in the validation summary', async (t) => {
  const site = await insertSite(t, { scope: 'contact' });
  const subgrid = { refentity: 'x_customer', refid: OWN, refrel: 'x_customer_tickets' };
  const save = {
    posted: (name, id, query) =>
      site.submit(
        'new',
        'InsertButton',
        { x_name: name, ...posted(id) },
        { route: `${MODAL}&${new URLSearchParams({ languagecode: '1033', ...query })}`, modal: true },
      ),
    json: (name, id, query) =>
      site.api('/__sim/forms/entityform/new/submit', 'POST', {
        values: { x_name: name, ...(id ? { 'x_customerref@odata.bind': `/x_customers(${id})` } : {}) },
        pageUrl: MODAL,
        query,
      }),
  };
  for (const [way, send] of Object.entries(save)) {
    assertSaved(await send(`list empty ${way}`, null, {}), way);
    assert.equal(site.ticket(`list empty ${way}`).x_customerref, null);
    assertSaved(await send(`list own ${way}`, OWN, {}), way);
    assert.equal(site.ticket(`list own ${way}`).x_customerref.id, OWN);
    for (const [dialog, query] of Object.entries({ list: {}, subgrid })) {
      const name = `${dialog} foreign ${way}`;
      site.sent.length = 0;
      const answer = await send(name, FOREIGN, query);
      assertRefused(answer, way, { name, id: FOREIGN });
      assert.equal(site.ticket(name), undefined);
      assert.deepEqual(
        site.sent.filter(({ entity }) => entity === 'x_customer').map(({ xml }) => xml),
        [byId(FOREIGN), byId(FOREIGN, CONTACT_FILTER)],
        name,
      );
      if (way === 'json') continue;
      const at = [
        /<form [^>]*id="content_form"/,
        /<div id="EntityFormPanel" class="crmEntityFormView"/,
        /<div id="EntityFormControl_EntityFormView" class="entity-form/,
        /<div id="ValidationSummaryEntityFormControl_EntityFormView"/,
        /id="x_name"/,
      ].map((part) => answer.html.search(part));
      assert.ok(at[0] > 0 && at.every((place, index) => !index || place > at[index - 1]), `${name}: ${at}`);
    }
  }
});

// @test-kind unproven: how a hosted form shows a plug-in step that fails the read of its lookup is not recorded; Mirage shows it as a failure of the Create
test('a plug-in step that fails the read of the lookup brings the form back', async (t) => {
  const site = await insertSite(t, { scope: 'contact' });
  site.app.store.setPluginPipeline(
    ({ stage, operation, entity }) => {
      if (stage === 10 && operation === 'retrievemultiple' && entity === 'x_customer')
        throw new DataError('Invented step failure', 400, 'PluginValidation');
    },
    () => true,
  );
  const shown = await WAYS['posted on a page'](site, 'Typed', OWN);
  assert.equal(shown.status, 200);
  assert.match(shown.html, /<div id="MessagePanel" class="message alert alert-danger"/);
  assert.match(shown.html, /value="Typed"/);
  const answer = await WAYS.json(site, 'Typed', OWN);
  assert.equal(answer.json.postback.type, 'error');
  assert.equal(site.ticket('Typed'), undefined);
});
