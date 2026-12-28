// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: an insert form of a table with a Parent permission below a Contact, an Account, a Self or a Global permission or below an inactive one, its lookup left empty, and (not below Self) set to an own and to a foreign parent, and the create dialog of a subgrid; the JSON transport is Mirage's own way to send the same save
// The sources, tables, names and rows are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ticketSite, basicForm, rowId, CONTACT, OTHER_CONTACT } from './support/ticket-forms-site.mjs';
import { createFlowTriggerRunner } from '../lib/flow-triggers.mjs';
import { operationCatalogue } from '../lib/operation-catalogue.mjs';
import { DataError } from '../lib/data.mjs';
import { pluginCatalogue, pluginPhaseRequiresCheckpoint, runPluginPhase } from '../lib/exported-plugins.mjs';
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

const MANY = 'x_customer_ticket';
const relationship = (name, from, column, to) =>
  `<EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${from}</ReferencingEntityName><ReferencedEntityName>${to}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName></EntityRelationship>`;
const SOLUTION = {
  'Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'Relationships.xml': `<EntityRelationships>${relationship('x_contact_customer', 'x_customer', 'x_owner', 'contact')}${relationship('x_account_customer', 'x_customer', 'x_company', 'account')}${relationship('x_customer_tickets', 'x_ticket', 'x_customerref', 'x_customer')}${relationship('x_contact_tickets', 'x_ticket', 'x_requester', 'contact')}<EntityRelationship Name="${MANY}"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>x_customer</FirstEntityName><SecondEntityName>x_ticket</SecondEntityName><IntersectEntityName>x_customer_x_ticket</IntersectEntityName><Entity1IntersectAttribute>x_customerid</Entity1IntersectAttribute><Entity2IntersectAttribute>x_ticketid</Entity2IntersectAttribute></EntityRelationship></EntityRelationships>`,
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

/**
 * The insert form of x_ticket, whose Parent permission is below the permission that `root` describes: Self on contact, or on
 * x_customer. With `own` it is a Contact permission of its own (or one with the scope `ownScope`) with these rights instead.
 */
async function insertSite(
  t,
  { scope, inactive = false, own = null, ownScope = 'contact', form = '', files = {}, rights = [], extend = () => {} },
) {
  const [table, above] = scope === 'self' ? ['contact', 'x_contact_tickets'] : ['x_customer', 'x_customer_tickets'];
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'insert-form-solution-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, 'Other'));
  for (const [name, text] of Object.entries(SOLUTION)) await fs.writeFile(path.join(directory, 'Other', name), text);
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: {
      'new.basicform.yml': basicForm('new', 'insert', form),
      ...files,
      'webrole.yml': `- adx_webroleid: ${ROLE}\n  adx_name: Member\n`,
      'customers.tablepermission.yml': permission(PARENT, table, scope, ['read', 'append', 'appendto', ...rights], {
        ...(scope === 'contact' ? { adx_contactrelationship: 'x_contact_customer' } : {}),
        ...(scope === 'account' ? { adx_accountrelationship: 'x_account_customer' } : {}),
        ...(inactive ? { statecode: 1, statuscode: 2 } : {}),
      }),
      'tickets.tablepermission.yml': permission(
        LEAF,
        'x_ticket',
        own ? ownScope : 'parent',
        own ?? ['read', 'create', 'write', 'delete', 'append', 'appendto'],
        own
          ? ownScope === 'contact' && { adx_contactrelationship: above }
          : { adx_parententitypermission: PARENT, adx_parentrelationship: above },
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
      extend(initial);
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
    /<div id="ValidationSummary\w*_EntityFormView" class="validation-summary alert alert-error alert-danger alert-block"\s+role="alert"><h2 class="validation-header"><span role="presentation" class="fa fa-info-circle"><\/span> The form could not be submitted for the following reasons:<\/h2><ul><li>You don't have the appropriate permissions\.<\/li><\/ul><\/div>/,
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

// @test-kind observation: recorded on a Power Pages site, two runs: the insert form of a table with one Contact permission that has every right but Delete, saved with a name only, and Self with Read, Append and Append To on contact
test('an insert form of a Contact permission without Delete creates a row without the contact', async (t) => {
  const site = await insertSite(t, { scope: 'self', own: ['read', 'create', 'write', 'append', 'appendto'] });
  for (const [way, save] of Object.entries(WAYS)) {
    assertSaved(await save(site, `empty ${way}`, null), way);
    assert.equal(site.ticket(`empty ${way}`).x_requester ?? null, null);
  }
  const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
  const hidden = diagnostics.filter(({ code }) => code === 'WEBAPI_CREATED_ROW_HIDDEN');
  assert.deepEqual(
    hidden.map(({ table, column }) => [table, column]),
    [['x_ticket', 'x_requester']],
  );
});

// @test-kind contract: a form with other rights on its Contact permission, and a create dialog, are recorded in one run or not at all: they are refused, and the finding says so
test('an insert form of a Contact permission with other rights, or in a create dialog, asks for the contact', async (t) => {
  const saves = { page: {}, dialog: { route: `${MODAL}&languagecode=1033`, modal: true } };
  for (const [place, own, reason] of [
    ['page', ['read', 'create'], 'a basic form saves the row with these rights'],
    [
      'page',
      ['read', 'create', 'write', 'delete', 'append', 'appendto'],
      'a basic form saves the row with these rights',
    ],
    ['dialog', ['read', 'create', 'write', 'append', 'appendto'], 'the create is no Web API request and no basic form'],
  ]) {
    const site = await insertSite(t, { scope: 'self', own });
    await site.submit('new', 'InsertButton', { x_name: 'Refused', ...posted(null) }, saves[place]);
    assert.equal(site.ticket('Refused'), undefined);
    const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
    const messages = diagnostics.map(({ message }) => message);
    assert.ok(
      messages.some(
        (message) => message.includes('leaves its contact column x_requester empty') && message.includes(reason),
      ),
      `${place} ${own}: ${messages.join('\n')}`,
    );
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

const RECORDER = 'Invented.Recorder';
const recorderStep = (message, stage, filtered = false) => ({
  name: `Recorder of ${message} ${stage}`,
  id: rowId('9', stage + (filtered ? 1 : 0) + { Create: 100, Associate: 200, Update: 300 }[message]),
  enabled: true,
  entity: message === 'Associate' ? null : 'x_ticket',
  unfiltered: message === 'Associate',
  message,
  stage,
  rank: filtered ? 2 : 1,
  mode: 0,
  supportedDeployment: 0,
  filteringAttributes: filtered ? ['x_customerref'] : [],
  images:
    message === 'Update'
      ? [
          { alias: 'pre', type: 0, attributes: [] },
          ...(stage === 40 ? [{ alias: 'post', type: 1, attributes: [] }] : []),
        ]
      : [],
  typeName: RECORDER,
  assemblyId: 'invented',
});
/**
 * Runs recorder steps on the messages of the create dialog: what each step sees, the caller of each phase and the reads.
 * `refuses` names the message whose first step in PreOperation throws.
 */
function recordSteps(site, { refuses = null } = {}) {
  const seen = [],
    calls = [],
    reads = [];
  const handlers = new Map([
    [
      RECORDER,
      ({ context, step, preImage, postImage }) => {
        const plain = { context, stepId: step.id, preImage: { ...preImage }, postImage: { ...postImage } };
        seen.push(JSON.parse(JSON.stringify(plain)));
        if (context.MessageName === refuses && context.Stage === 20) throw new Error('Refused by a step');
      },
    ],
  ]);
  const steps = [10, 20, 40].flatMap((stage) => [
    recorderStep('Create', stage),
    recorderStep('Associate', stage),
    recorderStep('Update', stage),
    recorderStep('Update', stage, true),
  ]);
  const { store } = site.app;
  const items = pluginCatalogue({ plugins: { steps }, handlers });
  const run = async (phase) => {
    if (phase.stage === 10 && phase.query?.query) reads.push(phase.query.query.replace(/>\s+</g, '><').trim());
    const frame = await runPluginPhase({ ...phase, store, items, handlers });
    if (['create', 'associate', 'update'].includes(phase.operation) && phase.stage === 10)
      calls.push([phase.operation, frame?.portalCallContactId]);
    return frame;
  };
  run.steps = () => items;
  store.setPluginPipeline(
    run,
    () => true,
    (phase) => pluginPhaseRequiresCheckpoint(items, phase),
  );
  const clear = () => [seen, calls, reads].forEach((list) => (list.length = 0));
  return { seen, calls, reads, clear };
}

const SECOND = rowId('a', 3);
const SUBGRID = `${MODAL}&languagecode=1033&refentity=x_customer&refid=${OWN}&refrel=x_customer_tickets`;
const guid = (value) => value?.value ?? value;
const addSecondCustomer = (site) =>
  site.app.store.create(
    'x_customer',
    { x_customerid: SECOND, x_name: 'Second', x_owner: { id: CONTACT, logical_name: 'contact' } },
    { admin: true },
  );

const PAGE = `/?refentity=x_customer&refid=${OWN}&refrel=x_customer_tickets`;
// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a basic insert form whose address names a one-to-many parent, in the create dialog of a subgrid and on an ordinary page, as it opens, and its save with the lookup left empty, set to the parent of the address, to another own parent and to a foreign one
for (const [place, options] of Object.entries({
  'the create dialog of a subgrid': { route: SUBGRID, modal: true },
  'a page with a parent in its address': { route: PAGE },
}))
  test(`${place} saves the parent of its address and associates the new row with it`, async (t) => {
    const site = await insertSite(t, { scope: 'contact' });
    await addSecondCustomer(site);
    const html = await site.page(options.route);
    const box = (id) => /\bvalue="([^"]*)"/.exec(new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)[0])?.[1] ?? '';
    assert.deepEqual(['x_customerref', 'x_customerref_name', 'x_customerref_entityname'].map(box), [
      '',
      '',
      'x_customer',
    ]);
    const { seen, calls, reads, clear } = recordSteps(site);
    for (const [name, id] of Object.entries({ empty: null, 'of the page': OWN, 'another own one': SECOND }))
      await t.test(name, async () => {
        clear();
        const answer = await site.submit('new', 'InsertButton', { x_name: name, ...posted(id) }, options);
        assertSaved(answer, 'posted');
        const row = site.ticket(name);
        assert.equal(row.x_customerref.id, OWN);
        assert.deepEqual(reads, [...(id ? [byId(id), byId(id, CONTACT_FILTER)] : []), byId(OWN)]);
        assert.deepEqual(
          seen.map(({ context: c, stepId }) => [c.MessageName, c.Stage, c.Depth, c.IsInTransaction, stepId]),
          [
            ...[10, 20, 40].map((stage) => ['Create', stage, 1, stage !== 10, recorderStep('Create', stage).id]),
            ...[10, 20].map((stage) => ['Associate', stage, 1, stage !== 10, recorderStep('Associate', stage).id]),
            ...[10, 20, 40].flatMap((stage) =>
              [false, true].map((filtered) => ['Update', stage, 2, true, recorderStep('Update', stage, filtered).id]),
            ),
            ['Associate', 40, 1, true, recorderStep('Associate', 40).id],
          ],
        );
        const of = (message) => seen.filter(({ context }) => context.MessageName === message);
        const [create, associate, update] = ['Create', 'Associate', 'Update'].map(of);
        const target = ({ context }) => context.InputParameters.Target;
        assert.deepEqual(Object.keys(target(create[0])).sort(), ['x_customerref', 'x_name']);
        assert.equal(target(create[0]).x_customerref.id, OWN);
        const { Target, Relationship, RelatedEntities } = associate[0].context.InputParameters;
        assert.deepEqual([Target.logical_name, Target.id], ['x_customer', OWN]);
        assert.equal(Relationship.schemaName, 'x_customer_tickets');
        assert.deepEqual(
          RelatedEntities.values.map((related) => [related.logicalName, related.id]),
          [['x_ticket', row.x_ticketid]],
        );
        const stamps = ['modifiedby', 'modifiedon', 'modifiedonbehalfby'];
        for (const step of update) {
          const early = step.context.Stage === 10;
          assert.deepEqual(
            Object.keys(target(step)).sort(),
            [...(early ? [] : stamps), 'x_customerref', 'x_ticketid'].sort(),
          );
          assert.equal(target(step).x_customerref.id, OWN);
          for (const image of [step.preImage, ...(step.context.Stage === 40 ? [step.postImage] : [])]) {
            assert.equal(image.x_customerref.id, OWN);
            assert.equal(image.x_name, name, 'an image holds the whole row');
          }
        }
        const ids = (steps, key) => [...new Set(steps.map(({ context }) => guid(context[key])))];
        for (const key of ['CorrelationId', 'OperationId']) {
          assert.equal(ids(create, key).length, 1);
          assert.deepEqual(ids(update, key), ids(associate, key), 'the Update belongs to the Associate');
          assert.notDeepEqual(ids(associate, key), ids(create, key));
        }
        const users = [...new Set([...ids(seen, 'UserId'), ...ids(seen, 'InitiatingUserId')])];
        assert.equal(users.length, 1, 'one calling and initiating user, the application user');
        assert.notEqual(users[0], CONTACT);
        assert.deepEqual(calls, [
          ['create', CONTACT],
          ['associate', CONTACT],
          ['update', CONTACT],
        ]);
      });
    await t.test('a foreign one', async () => {
      clear();
      const answer = await site.submit('new', 'InsertButton', { x_name: 'foreign', ...posted(FOREIGN) }, options);
      assertRefused(answer, 'posted', { name: 'foreign', id: FOREIGN });
      assert.equal(site.ticket('foreign'), undefined);
      assert.deepEqual(seen, []);
      assert.deepEqual(reads, [byId(FOREIGN), byId(FOREIGN, CONTACT_FILTER)]);
    });
  });

/** Every save of a form below a parent of its address that the visitor may not use is refused without a message. */
async function refusesForeignParent(t, options) {
  const site = await insertSite(t, { scope: 'contact' });
  await addSecondCustomer(site);
  const { seen, clear } = recordSteps(site);
  const html = await site.page(options.route);
  assert.doesNotMatch(/<input[^>]*id="x_customerref"[^>]*>/.exec(html)[0], /\bvalue="[^"]/);
  assert.match(html, /InsertButton/);
  for (const id of [null, OWN, SECOND, FOREIGN]) {
    clear();
    const name = `below a foreign parent ${id}`;
    const answer = await site.submit('new', 'InsertButton', { x_name: name, ...posted(id) }, options);
    assert.equal(answer.status, 200, name);
    assert.doesNotMatch(answer.html, /id="MessagePanel"/, name);
    assert.match(answer.html, /<li>You don't have the appropriate permissions\.<\/li>/, name);
    assert.match(/<input[^>]*id="x_name"[^>]*>/.exec(answer.html)[0], new RegExp(`value="${name}"`));
    assert.equal(site.ticket(name), undefined, name);
    assert.deepEqual(seen, [], name);
  }
}

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: an ordinary page whose address names a parent that the visitor may not use opens as usual and refuses every save without a Create or a step
test('a page saves nothing below a parent of its address that the visitor may not use', (t) =>
  refusesForeignParent(t, { route: PAGE.replace(OWN, FOREIGN) }));

// @test-kind security: the create dialog with a parent in its address that the visitor may not use is not recorded; it saves no row and sends no message
test('the create dialog of a subgrid saves nothing below a parent that the visitor may not use', (t) =>
  refusesForeignParent(t, { route: SUBGRID.replace(OWN, FOREIGN), modal: true }));

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: a synchronous step in PreOperation refuses only the Update inside the Associate; the lookup left empty (page and dialog) or set to another own parent (dialog). The finding is Mirage's own
test('a step that refuses the Update inside the Associate leaves the row and the success of the form', async (t) => {
  const site = await insertSite(t, { scope: 'contact' });
  await addSecondCustomer(site);
  const { seen, clear } = recordSteps(site, { refuses: 'Update' });
  for (const [name, id, options] of [
    ['page', null, { route: PAGE }],
    ['dialog', null, { route: SUBGRID, modal: true }],
    ['dialog, another own one', SECOND, { route: SUBGRID, modal: true }],
  ]) {
    clear();
    assertSaved(await site.submit('new', 'InsertButton', { x_name: name, ...posted(id) }, options), 'posted');
    assert.equal(site.ticket(name)?.x_customerref.id, OWN, name);
    assert.deepEqual(
      seen.map(({ context: c, stepId }) => [c.MessageName, c.Stage, c.Depth, stepId]),
      [
        ...[10, 20, 40].map((stage) => ['Create', stage, 1, recorderStep('Create', stage).id]),
        ...[10, 20].map((stage) => ['Associate', stage, 1, recorderStep('Associate', stage).id]),
        ...[false, true].map((filtered) => ['Update', 10, 2, recorderStep('Update', 10, filtered).id]),
        ['Update', 20, 2, recorderStep('Update', 20).id],
      ],
      name,
    );
  }
  const { json } = await site.api('/_sim/api/diagnostics', 'GET');
  const findings = (json.diagnostics ?? json).filter(({ code }) => code === 'FORM_ASSOCIATE_REFUSED');
  assert.ok(findings.length);
  for (const finding of findings) {
    assert.equal(finding.stepId, recorderStep('Update', 20).id);
    assert.equal(finding.relationship, 'x_customer_tickets');
    assert.match(finding.message, /'Recorder of Update 20' .*'x_customer_tickets'.*Refused by a step/);
  }
});

// @test-kind unproven: a step that refuses the Associate itself is not recorded; Mirage saves the row and its link as one unit
test('a step that refuses the Associate of the create dialog leaves no row', async (t) => {
  const site = await insertSite(t, { scope: 'contact' });
  recordSteps(site, { refuses: 'Associate' });
  const fields = { x_name: 'associate', ...posted(null) };
  const answer = await site.submit('new', 'InsertButton', fields, { route: SUBGRID, modal: true });
  assert.doesNotMatch(answer.html, /id="MessageLabel"[^>]*>Saved</);
  assert.equal(site.ticket('associate'), undefined);
});

/** A many-to-many relationship of x_customer and x_ticket beside the one-to-many one, with its own Parent permission. */
const manyToMany = {
  rights: ['create', 'write', 'delete'],
  files: {
    'linked.tablepermission.yml': permission(
      rowId('f', 4),
      'x_ticket',
      'parent',
      ['read', 'create', 'write', 'delete', 'append', 'appendto'],
      { adx_parententitypermission: PARENT, adx_parentrelationship: MANY },
    ),
  },
  extend: ({ mappings, tables }) => {
    mappings.x_customer.relationships[MANY] = {
      entity: 'x_ticket',
      from: 'x_customerid',
      to: 'x_ticketid',
      many: true,
      type: 'many-to-many',
      schemaName: MANY,
      intersect: { entity: 'x_customer_x_ticket', from: 'x_customerid', to: 'x_ticketid' },
    };
    mappings.x_customer_x_ticket = {
      entitySet: 'x_customer_x_ticketset',
      idColumn: 'x_customer_x_ticketid',
      intersect: true,
      fields: {
        x_customerid: { dataverseType: 'uniqueidentifier' },
        x_ticketid: { dataverseType: 'uniqueidentifier' },
      },
    };
    tables.x_customer_x_ticket = [];
  },
};

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs: the create dialog of a many-to-many subgrid with the lookup left empty, set to the parent of the page and to another own parent; also while a step refuses every Update
test('the create dialog of a many-to-many subgrid keeps the posted lookup and sends an Associate without an Update', async (t) => {
  const site = await insertSite(t, { scope: 'contact', ...manyToMany });
  await addSecondCustomer(site);
  const { seen, calls, clear } = recordSteps(site, { refuses: 'Update' });
  const route = SUBGRID.replace('x_customer_tickets', MANY);
  for (const [name, id] of Object.entries({ empty: null, 'of the page': OWN, 'another own one': SECOND })) {
    clear();
    const fields = { x_name: name, ...posted(id) };
    assertSaved(await site.submit('new', 'InsertButton', fields, { route, modal: true }), 'posted');
    const row = site.ticket(name);
    assert.equal(row.x_customerref?.id ?? null, id);
    const links = site.app.store.state.tables.x_customer_x_ticket.filter((link) => link.x_ticketid === row.x_ticketid);
    assert.deepEqual(
      links.map((link) => link.x_customerid),
      [OWN],
    );
    assert.deepEqual(
      seen.map(({ context: c }) => [c.MessageName, c.Stage, c.Depth]),
      ['Create', 'Associate'].flatMap((message) => [10, 20, 40].map((stage) => [message, stage, 1])),
    );
    const [create, , , associate] = seen.map(({ context }) => context);
    assert.equal(create.InputParameters.Target.x_customerref?.id ?? null, id);
    const { Target, Relationship, RelatedEntities } = associate.InputParameters;
    assert.deepEqual([Target.logical_name, Target.id, Relationship.schemaName], ['x_customer', OWN, MANY]);
    assert.deepEqual(
      RelatedEntities.values.map((related) => [related.logicalName, related.id]),
      [['x_ticket', row.x_ticketid]],
    );
    assert.notEqual(guid(associate.CorrelationId), guid(create.CorrelationId));
    assert.deepEqual(calls, [
      ['create', CONTACT],
      ['associate', CONTACT],
    ]);
  }
});

// @test-kind security: the Append that a new row has through the Parent scope of its many-to-many link is recorded for a create dialog and a parent permission with Contact scope; an ordinary page, another scope and a foreign parent keep the refusal
test('a many-to-many parent refuses a new row where its Append is not recorded', async (t) => {
  const link = (parent) => `refentity=x_customer&refid=${parent}&refrel=${MANY}`;
  for (const [name, scope, options] of [
    ['page', 'contact', { route: `/?${link(OWN)}` }],
    ['account scope', 'account', { route: `${MODAL}&${link(OWN)}`, modal: true }],
    ['foreign parent', 'contact', { route: `${MODAL}&${link(FOREIGN)}`, modal: true }],
  ]) {
    const site = await insertSite(t, { scope, ...manyToMany });
    const { calls } = recordSteps(site);
    const answer = await site.submit('new', 'InsertButton', { x_name: name, ...posted(null) }, options);
    assert.match(answer.html, /You don't have the appropriate permissions/, name);
    assert.equal(site.ticket(name), undefined, name);
    assert.deepEqual(site.app.store.state.tables.x_customer_x_ticket, [], name);
    assert.ok(!calls.some(([message]) => message === 'associate'), name);
  }
});

const REFERENCE = [
  'adx_setentityreference: true',
  'adx_referenceentitylogicalname: x_customer',
  'adx_referencequerystringname: parent',
  'adx_referencequerystringisprimarykey: true',
  'adx_referencetargetlookupattributelogicalname: x_customerref',
].join('\n');
const ENHANCED = { 'website.yml': 'adx_websiteid: site\nadx_name: Contoso\nadx_enhancedauthorization: 3' };

// @test-kind unproven: the messages of the create dialog are recorded with standard authorization and without Set Entity Reference; with one of the two Mirage sends the Create alone until a recording shows more
test('the create dialog of a subgrid sends no Associate where that is not recorded', async (t) => {
  for (const [label, options, route, parent] of [
    ['enhanced authorization', { files: ENHANCED }, SUBGRID, OWN],
    ['Set Entity Reference', { form: REFERENCE }, `${SUBGRID}&parent=${SECOND}`, SECOND],
  ])
    await t.test(label, async (t) => {
      const site = await insertSite(t, { scope: 'contact', ...options });
      await addSecondCustomer(site);
      assert.equal(site.app.store.enhancedAuthorization(), label === 'enhanced authorization');
      const { calls } = recordSteps(site);
      const fields = { x_name: label, ...posted(null) };
      const answer = await site.submit('new', 'InsertButton', fields, { route, modal: true });
      assertSaved(answer, 'posted in the dialog of the subgrid');
      assert.equal(site.ticket(label).x_customerref.id, parent);
      assert.deepEqual(
        calls.map(([message]) => message),
        ['create'],
      );
    });
});

// @test-kind observation: online-behaviour-parity list-bk-enhancedread (2026-12-26, a site with enhanced authorization, two runs): an insert form of a table with a Global permission saves with every right, and without Read it shows itself again with the text of Dataverse
test('an insert form shows why Dataverse refuses a visitor without Read on the table', async (t) => {
  const rights = ['read', 'create', 'write', 'delete', 'append', 'appendto'];
  for (const [own, files, saved] of [
    [rights, ENHANCED, true],
    [rights.slice(1), ENHANCED, false],
    [['create', 'write'], ENHANCED, false],
    [['create'], ENHANCED, false],
    [['create'], {}, true],
  ]) {
    const site = await insertSite(t, { scope: 'contact', own, ownScope: 'global', files });
    const label = `${Object.keys(files)} ${own}`;
    const answer = await site.submit('new', 'InsertButton', { x_name: 'new', ...posted(null) });
    assert.equal(answer.status, 200, label);
    assert.equal(Boolean(site.ticket('new')), saved, label);
    if (saved) assertSaved(answer, 'posted on a page');
    else {
      assert.match(answer.html, /class="entity-form/, label);
      assert.match(
        answer.html,
        /id="MessagePanel"[^]*Read Privilege Check For Owner failed with exception: Principal user \(Id=[^,]+, type=8, [^)]*\), is missing prvReadx_ticket privilege/i,
        label,
      );
    }
  }
});

// @test-kind unproven: Set Entity Reference over a many-to-many relationship beside the one-to-many parent of the address is not recorded; Mirage links that parent through the Create alone and sends no Associate for it
test('a many-to-many Set Entity Reference beside the parent of the address sends its own Associate only', async (t) => {
  const form = [
    'adx_setentityreference: true',
    'adx_referenceentitylogicalname: x_customer',
    'adx_referencequerystringname: parent',
    'adx_referencequerystringisprimarykey: true',
    `adx_referenceentityrelationshipname: ${MANY}`,
  ].join('\n');
  const rights = ['appendto', 'write', 'create'];
  const global = permission(rowId('f', 5), 'x_ticket', 'global', ['read', 'create', 'write', 'append', 'appendto']);
  const files = { ...manyToMany.files, 'all-tickets.tablepermission.yml': global };
  const site = await insertSite(t, { scope: 'contact', ...manyToMany, form, files, rights });
  await addSecondCustomer(site);
  const { seen } = recordSteps(site);
  const route = `${PAGE}&parent=${SECOND}`;
  assertSaved(await site.submit('new', 'InsertButton', { x_name: 'Both', ...posted(null) }, { route }), 'posted');
  assert.equal(site.ticket('Both').x_customerref.id, OWN);
  assert.deepEqual(
    site.app.store.state.tables.x_customer_x_ticket.map((link) => link.x_customerid),
    [SECOND],
  );
  assert.deepEqual(
    seen.filter(({ context }) => context.Stage === 20).map(({ context }) => context.MessageName),
    ['Create', 'Associate'],
  );
  const associate = seen.find(({ context }) => context.MessageName === 'Associate').context;
  assert.equal(associate.InputParameters.Relationship.schemaName, MANY);
});

/** A cloud flow on x_ticket: Dataverse's message number is 1 for added, 3 for modified and 4 for both. */
const rowFlow = (message) => ({
  file: `/invented/flow-${message}.json`,
  active: true,
  activation: { sourceValue: 1 },
  definition: {
    properties: {
      definition: {
        triggers: {
          row: {
            type: 'OpenApiConnectionWebhook',
            inputs: {
              host: { apiId: '/apis/shared_commondataserviceforapps', operationId: 'SubscribeWebhookTrigger' },
              parameters: {
                'subscriptionRequest/message': message,
                'subscriptionRequest/entityname': 'x_ticket',
                'subscriptionRequest/scope': 4,
              },
            },
          },
        },
        actions: { note: { type: 'Compose', inputs: "@triggerOutputs()['body/SdkMessage']" } },
      },
    },
  },
});

// @test-kind unproven: the Update inside the Associate of the create dialog is recorded, a cloud flow that listens to it is not; Mirage starts the flow for this Update as for every other one
test('a flow for a modified row also starts for a row that the create dialog of a subgrid creates', async (t) => {
  const site = await insertSite(t, { scope: 'contact' });
  const flows = { added: 1, modified: 3, 'added or modified': 4 };
  const names = new Map(Object.keys(flows).map((name, index) => [rowId('8', index + 1), name]));
  const workflows = new Map([...names].map(([id, name]) => [id, { name, ...rowFlow(flows[name]) }]));
  const profile = {
    userId: rowId('7', 1),
    evidence: 'Invented flow owner',
    grants: [{ entity: 'x_ticket', operations: ['read'] }],
  };
  const identities = new Map([...names.keys()].map((id) => [id, profile]));
  const notes = [];
  const runner = createFlowTriggerRunner({
    store: site.app.store,
    workflows: () => workflows,
    identities: () => identities,
    items: () => operationCatalogue({ portal: {}, workflows, handlers: { flowIdentities: identities }, overrides: {} }),
    diagnostic: (note) => notes.push(note),
  });
  t.after(() => runner.close());
  const runs = async (name, options) => {
    notes.length = 0;
    const answer = await site.submit('new', 'InsertButton', { x_name: name, ...posted(OWN) }, options);
    assertSaved(answer, 'posted');
    await runner.drain();
    const started = notes.filter(({ code }) => code === 'FLOW_TRIGGER_COMPLETED').map((note) => note.name);
    return started.sort();
  };
  assert.deepEqual(await runs('page', {}), ['added', 'added or modified']);
  assert.deepEqual(await runs('dialog', { route: SUBGRID, modal: true }), [
    'added',
    'added or modified',
    'added or modified',
    'modified',
  ]);
});
