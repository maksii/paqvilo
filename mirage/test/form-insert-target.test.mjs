// @test-kind observation: recorded 2027-01-01 on a hosted site with the standard data model, two runs: an own plug-in step in PreValidation and in PreOperation of the Create of a basic form insert and of the first step of a multistep form in insert mode, which shows one tab of a model form, everything unanswered and everything answered
// The sources, the tables, the names and the rows are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ticketSite, basicForm, formMetadata, rowId } from './support/ticket-forms-site.mjs';
import { assemblyXml, pluginId, stepXml } from './plugin-fixture.mjs';
import { clientCredentialsToken, gateState, startGate } from '../test-sdk/harness.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const SEEN = Symbol.for('paqvilo.test.form-insert-target');
const PACK = 'invented-form-insert-target';
const CUSTOMER = rowId('a', 1);
const TYPES = {
  text: '<Type>nvarchar</Type><Format>text</Format><MaxLength>100</MaxLength>',
  memo: '<Type>ntext</Type><MaxLength>100</MaxLength>',
  choice: '<Type>picklist</Type><optionset><options><option value="1"/><option value="2"/></options></optionset>',
  no: '<Type>bit</Type><AppDefaultValue>0</AppDefaultValue>',
  yes: '<Type>bit</Type><AppDefaultValue>1</AppDefaultValue>',
  number: '<Type>int</Type>',
  date: '<Type>datetime</Type><Format>date</Format><Behavior>1</Behavior>',
  lookup: '<Type>lookup</Type>',
};
const COLUMNS = {
  x_radio: 'choice',
  x_drop: 'choice',
  x_no: 'no',
  x_yes: 'yes',
  x_nobox: 'no',
  x_yesbox: 'yes',
  x_text: 'text',
  x_number: 'number',
  x_date: 'date',
  x_link: 'lookup',
};
// Each of them has one of the same kind that is not on the form.
const OFF_FORM = Object.fromEntries(Object.entries(COLUMNS).map(([name, kind]) => [name.replace('x_', 'x_off'), kind]));
const options = [1, 2].map((value) => ({ value, label: `Option ${value}` }));
const choice = { type: 'select', dataverseType: 'picklist', options };
// The control of a two-option column: radio buttons by their class, else a checkbox.
const checkbox = { type: 'boolean', dataverseType: 'boolean' };
const radio = { ...checkbox, controlClassId: '67fac785-cd58-4f9f-abb3-4b7ddc6ed5ed' };
const text = { type: 'text', dataverseType: 'nvarchar', format: 'text' };
const FIELDS = [
  { name: 'x_name', ...text },
  { name: 'x_radio', ...choice },
  { name: 'x_drop', ...choice },
  { name: 'x_no', ...radio },
  { name: 'x_yes', ...radio, default: true },
  { name: 'x_nobox', ...checkbox },
  { name: 'x_yesbox', ...checkbox, default: true },
  { name: 'x_text', ...text },
  { name: 'x_number', type: 'number', dataverseType: 'int' },
  { name: 'x_date', type: 'date', dataverseType: 'datetime', format: 'date' },
  { name: 'x_link', type: 'lookup', dataverseType: 'lookup', targets: ['x_customer'] },
].map((field) => ({ label: field.name, ...field }));

const attribute = ([name, kind]) => `<attribute><LogicalName>${name}</LogicalName>${TYPES[kind]}</attribute>`;
const attributes = Object.entries({ x_name: 'text', x_memo: 'memo', ...COLUMNS, ...OFF_FORM }).map(attribute);
const SOLUTION = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'Entities/x_ticket/Entity.xml': `<Entity><Name>x_ticket</Name><EntityInfo><entity Name="x_ticket"><EntitySetName>x_tickets</EntitySetName><attributes><attribute><LogicalName>x_ticketid</LogicalName><Type>primarykey</Type></attribute>${attributes.join('')}</attributes></entity></EntityInfo></Entity>`,
  'PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
  [`SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, { entity: 'x_ticket' }),
  [`SdkMessageProcessingSteps/${pluginId(4)}.xml`]: stepXml(4, { entity: 'x_ticket', stage: 20 }),
};
const PACK_MODULE = `const keep = (stage) => ({ target }) => {
  const seen = globalThis[Symbol.for('paqvilo.test.form-insert-target')];
  seen[stage] = structuredClone(target);
  return seen.change?.[stage] && { target: seen.change[stage] };
};
export default {
  id: '${PACK}',
  name: 'Invented Targets',
  description: 'Keeps the Target of each stage',
  matches: () => true,
  presets: () => ({}),
  pluginSteps: { '${pluginId(3)}': keep(10), '${pluginId(4)}': keep(20) },
};
`;

/** A site whose home page shows the insert form and whose two steps keep the Target of the last Create by stage. */
async function site(
  t,
  { fields = FIELDS, liquid = '{% entityform name: "new" %}', files, schemas, solution, row, ...simulator } = {},
) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'form-insert-target-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries({ ...SOLUTION, ...solution, 'pack.mjs': PACK_MODULE })) {
    await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await fs.writeFile(path.join(directory, name), content);
  }
  const seen = (globalThis[SEEN] = {});
  t.after(() => delete globalThis[SEEN]);
  const made = await ticketSite(t, {
    liquid,
    files: {
      'new.basicform.yml': basicForm('new', 'insert'),
      // A vertical radio list.
      'radio.basicformmetadata.yml': formMetadata('radio', 'new', 'x_radio', 'adx_controlstyle: 100000000'),
      ...files,
    },
    schemas: schemas ?? { new: { entity: 'x_ticket', mode: 100000000, fields } },
    mutate: (initial) => {
      if (row) initial.tables.x_ticket.push(row);
      for (const from of ['x_link', 'x_offlink'])
        initial.mappings.x_ticket.relationships[from] = { entity: 'x_customer', from, to: 'x_customerid', many: false };
      for (const name of ['x_text', 'x_radio', 'x_number', 'x_offnumber']) initial.mappings.x_ticket.fields[name] = {};
    },
    options: {
      solutionRoots: [directory],
      dataPacks: [{ id: PACK, module: path.join(directory, 'pack.mjs') }],
      ...simulator,
    },
  });
  return { ...made, seen };
}

// What a browser posts from the untouched form: no radio list without a choice and no unchecked checkbox.
const UNTOUCHED = {
  x_name: '',
  x_drop: '',
  x_no: '0',
  x_yes: '1',
  x_yesbox: 'on',
  x_text: '',
  x_number: '',
  x_date: '',
  x_link: '',
  x_link_name: '',
  x_link_entityname: '',
};
const TWO_OPTIONS = {
  x_no: false,
  x_yes: true,
  x_nobox: false,
  x_yesbox: true,
  x_offno: false,
  x_offyes: true,
  x_offnobox: false,
  x_offyesbox: true,
};
const NULLS = { x_radio: null, x_drop: null, x_number: null, x_date: null, x_link: null };
/** The columns of the table's own in a Target: PreOperation has the system columns beside them. */
const own = (target) => Object.fromEntries(Object.entries(target).filter(([name]) => /^x_(?!ticketid)/.test(name)));
const assertSaved = (answer) => {
  assert.equal(answer.status, 200);
  assert.match(answer.html, />Saved</);
};
const newTicket = (made) => made.rows('x_ticket').at(-1);

test('the Create of an untouched insert form names each shown column, and an empty text is null from PreOperation', async (t) => {
  const made = await site(t);
  assertSaved(await made.submit('new', 'InsertButton', UNTOUCHED));
  assert.deepEqual(own(made.seen[10]), { x_name: '', x_text: '', ...NULLS, ...TWO_OPTIONS });
  assert.deepEqual(own(made.seen[20]), { x_name: null, x_text: null, ...NULLS, ...TWO_OPTIONS });
  const row = newTicket(made);
  for (const name of ['x_name', 'x_text', ...Object.keys(NULLS)]) assert.equal(row[name], null, name);
  const columns = ['x_name', 'x_text', 'x_radio', 'x_number', 'x_offnumber'];
  const read = await made.api(`/_api/x_tickets(${row.x_ticketid})?$select=${columns}`);
  assert.equal(read.status, 200, read.text);
  for (const name of columns) assert.equal(read.json[name], null, name);
});

const ANSWERED = {
  x_name: 'Answered',
  x_radio: '2',
  x_drop: '2',
  x_no: '1',
  x_yes: '0',
  x_nobox: 'on',
  x_text: 'some text',
  x_number: '7',
  x_date: '2026-07-04T00:00:00.0000000Z',
  x_link: CUSTOMER,
  x_link_name: 'Contoso',
  x_link_entityname: 'x_customer',
};
/** Both stages hold the answers of ANSWERED, and of the columns that are not shown the two-option ones. */
function assertAnswers(seen) {
  for (const stage of [10, 20]) {
    const { x_link: link, x_date: date, ...target } = own(seen[stage]);
    assert.equal(link.id, CUSTOMER);
    assert.match(date, /^2026-07-04/);
    const answers = { x_name: 'Answered', x_radio: 2, x_drop: 2, x_text: 'some text', x_number: 7 };
    const turned = { x_no: true, x_yes: false, x_nobox: true, x_yesbox: false };
    assert.deepEqual(target, { ...TWO_OPTIONS, ...answers, ...turned }, `stage ${stage}`);
  }
}

test('the Create of an answered insert form names the answers, and of the other columns the two-option ones', async (t) => {
  const made = await site(t);
  assertSaved(await made.submit('new', 'InsertButton', ANSWERED));
  assertAnswers(made.seen);
});

test('a create that names one column has every two-option column in its Target, through the portal and Dataverse', async (t) => {
  const made = await site(t);
  const answer = await made.api('/_api/x_tickets', 'POST', { x_name: 'One column' });
  assert.equal(answer.status, 204, answer.text);
  for (const stage of [10, 20]) assert.deepEqual(own(made.seen[stage]), { x_name: 'One column', ...TWO_OPTIONS });

  const state = gateState();
  for (const name of ['x_no', 'x_yes']) state.mappings.widget.fields[name] = { dataverseType: 'boolean' };
  state.mappings.widget.recordDefaults = { ...state.mappings.widget.recordDefaults, x_no: false, x_yes: true };
  const gate = await startGate({ state });
  t.after(() => gate.close());
  const seen = {};
  gate.store.setPluginPipeline(
    ({ stage, entity, target }) => {
      if (entity === 'widget') seen[stage] = structuredClone(target);
    },
    () => true,
  );
  const created = await fetch(`${gate.origin}/api/data/v9.2/widgets`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await clientCredentialsToken(gate)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'One column' }),
  });
  assert.equal(created.status, 204, await created.text());
  for (const stage of [10, 20]) assert.deepEqual(own(seen[stage]), { x_no: false, x_yes: true });
});

// @test-kind contract: what a step writes over the empty text is the step's value
test('a text that a PreValidation step writes over the empty text stays', async (t) => {
  const made = await site(t);
  made.seen.change = { 10: { x_text: 'By the step' } };
  assertSaved(await made.submit('new', 'InsertButton', UNTOUCHED));
  assert.equal(made.seen[20].x_text, 'By the step');
  assert.equal(made.seen[20].x_name, null);
  assert.equal(newTicket(made).x_text, 'By the step');
});

// @test-kind unproven: no recording of the enhanced data model, of a multiline text or of a hidden field; Mirage names what the browser posts
test('the enhanced data model, a multiline text and a hidden field name what the browser posts', async (t) => {
  const { x_radio: _unposted, ...posted } = NULLS;
  const enhanced = await site(t, { dataModel: 'enhanced' });
  assertSaved(await enhanced.submit('new', 'InsertButton', UNTOUCHED));
  for (const stage of [10, 20])
    assert.deepEqual(own(enhanced.seen[stage]), { x_name: null, x_text: null, ...posted, ...TWO_OPTIONS });

  const memo = { name: 'x_memo', label: 'Memo', type: 'textarea', dataverseType: 'ntext' };
  const fields = [...FIELDS.map((field) => (field.name === 'x_radio' ? { ...field, hidden: true } : field)), memo];
  const standard = await site(t, { fields });
  assertSaved(await standard.submit('new', 'InsertButton', { ...UNTOUCHED, x_memo: '' }));
  assert.deepEqual(own(standard.seen[10]), { x_name: '', x_text: '', x_memo: null, ...posted, ...TWO_OPTIONS });
});

const FORM = rowId('f', 1);
// A vertical radio list on the first step.
const stepRadio = (column) =>
  `adx_webformmetadataid: ${column}\nadx_webformstep: one\nadx_type: 100000000\nadx_attributelogicalname: ${column}\nadx_controlstyle: 100000000`;
/** A multistep form whose first step inserts a ticket; `step` adds settings to the step, `files` adds sources. */
const wizard = (step = '', files = {}) => ({
  liquid: '{% webform name: "wizard" %}',
  files: {
    'wizard.advancedform.yml':
      'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: one\nadx_authenticationrequired: false',
    'one.advancedformstep.yml': `adx_webformstepid: one\nadx_name: one\nadx_webform: wizard\nadx_type: 100000001\nadx_mode: 100000000\nadx_targetentitylogicalname: x_ticket${step}`,
    'radio.advancedformmetadata.yml': stepRadio('x_radio'),
    ...files,
  },
});
const STEP = { stepId: 'one', nextStepId: null, entity: 'x_ticket', title: 'One', mode: 100000000, fields: FIELDS };
const STEPS = { wizard: { initialStepId: 'one', steps: [STEP] } };
/** Opens the page, which starts the session, and presses the button of the first step. */
async function saveStep(made, values) {
  const page = await made.page();
  const answer = await made.submit('wizard', 'NextButton', values, { kind: 'webform' });
  assert.ok([200, 302].includes(answer.status), answer.html);
  return page;
}

test('the Create of an untouched multistep insert step names each shown column as a basic form does', async (t) => {
  const made = await site(t, { ...wizard(), schemas: STEPS });
  await saveStep(made, UNTOUCHED);
  assert.deepEqual(own(made.seen[10]), { x_name: '', x_text: '', ...NULLS, ...TWO_OPTIONS });
  assert.deepEqual(own(made.seen[20]), { x_name: null, x_text: null, ...NULLS, ...TWO_OPTIONS });
  const row = newTicket(made);
  for (const name of ['x_name', 'x_text', ...Object.keys(NULLS)]) assert.equal(row[name], null, name);
});

test('the Create of an answered multistep insert step names the answers', async (t) => {
  const made = await site(t, { ...wizard(), schemas: STEPS });
  await saveStep(made, ANSWERED);
  assertAnswers(made.seen);
});

test('the Create of a step that shows one tab of a model form names the unanswered radio lists of that tab alone', async (t) => {
  const row = (column) => `<row><cell><control id="${column}" datafieldname="${column}"/></cell></row>`;
  const tab = (name, columns) =>
    `<tab name="${name}"><columns><column><sections><section name="${name}_section"><rows>${columns.map(row).join('')}</rows></section></sections></column></columns></tab>`;
  const tabs = tab('first', ['x_name', 'x_radio', 'x_drop']) + tab('second', ['x_offradio', 'x_number', 'x_text']);
  const made = await site(t, {
    ...wizard(`\nadx_formid: ${FORM}\nadx_tabname: first`, { 'drop.advancedformmetadata.yml': stepRadio('x_drop') }),
    schemas: {},
    solution: {
      [`Entities/x_ticket/FormXml/main/{${FORM}}.xml`]: `<systemform><formid>{${FORM}}</formid><type>2</type><FormActivationState>1</FormActivationState><LocalizedNames><LocalizedName description="Main" languagecode="1033"/></LocalizedNames><form><tabs>${tabs}</tabs></form></systemform>`,
    },
  });
  const page = await saveStep(made, { x_name: 'By a tab' });
  for (const column of ['x_radio', 'x_drop']) assert.match(page, new RegExp(`type="radio"[^>]*\\$${column}"`), column);
  for (const stage of [10, 20])
    assert.deepEqual(own(made.seen[stage]), { x_name: 'By a tab', x_radio: null, x_drop: null, ...TWO_OPTIONS });
  assert.equal(newTicket(made).x_radio, null);
});

// @test-kind unproven: no recording of a multistep form on the enhanced data model; Mirage names what the browser posts
test('a multistep insert step on the enhanced data model names what the browser posts', async (t) => {
  const made = await site(t, { ...wizard(), schemas: STEPS, dataModel: 'enhanced' });
  await saveStep(made, UNTOUCHED);
  assert.deepEqual(own(made.seen[10]), {
    x_name: null,
    x_text: null,
    x_drop: null,
    x_number: null,
    x_date: null,
    ...TWO_OPTIONS,
  });
});

// The recorded rule of an edit step: two runs on each of two sites.
const EDIT_STEPS = { wizard: { initialStepId: 'one', steps: [{ ...STEP, mode: 100000001 }] } };
const UPDATE_STEPS = {
  [`SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, { message: 'Update', entity: 'x_ticket' }),
  [`SdkMessageProcessingSteps/${pluginId(4)}.xml`]: stepXml(4, { message: 'Update', entity: 'x_ticket', stage: 20 }),
};
const FILLED_ROW = {
  x_name: 'Filled',
  x_radio: 1,
  x_drop: 1,
  x_no: true,
  x_yes: false,
  x_nobox: true,
  x_yesbox: false,
  x_text: 'before',
  x_number: 5,
  x_date: '2026-07-04T00:00:00Z',
  x_link: { id: CUSTOMER, logical_name: 'x_customer' },
};
// What a browser posts from the unchanged step of that row, and of a row with a name alone.
const FILLED = {
  ...ANSWERED,
  x_name: 'Filled',
  x_radio: '1',
  x_drop: '1',
  x_text: 'before',
  x_number: '5',
};
const BARE = { ...UNTOUCHED, x_name: 'Bare' };
/** A multistep form whose one step edits the row of `values`, in the data model; its two steps keep the Target of Update. */
async function editStep(t, dataModel, values, schemas = EDIT_STEPS) {
  const form = wizard();
  form.files['one.advancedformstep.yml'] = form.files['one.advancedformstep.yml'].replace(
    'adx_mode: 100000000',
    'adx_mode: 100000001\nadx_entitysourcetype: 100000001\nadx_primarykeyquerystringparametername: id',
  );
  const id = rowId('d', 9);
  const row = { x_ticketid: id, ...values };
  const made = await site(t, { ...form, schemas, solution: UPDATE_STEPS, dataModel, row });
  const route = `/?id=${id}`;
  await made.page(route);
  assert.deepEqual(made.seen, {}, 'opening the step sends no Update');
  const next = async (posted) => {
    for (const stage of [10, 20]) delete made.seen[stage];
    const saved = await made.submit('wizard', 'NextButton', posted, { kind: 'webform', route });
    assert.ok([200, 302].includes(saved.status), saved.html);
    assert.ok(made.seen[10] && made.seen[20], saved.html);
    return [own(made.seen[10]), own(made.seen[20])];
  };
  return { ...made, id, next, row: () => made.rows('x_ticket').find((row) => row.x_ticketid === id) };
}

for (const dataModel of ['standard', 'enhanced']) {
  // @test-kind observation: recorded 2027-01-01 and 02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each: an own plug-in step in PreValidation and PreOperation of the Update of a multistep edit step
  test(`the Update of a multistep edit step names only the changed columns (${dataModel} data model)`, async (t) => {
    const made = await editStep(t, dataModel, FILLED_ROW);
    const before = made.row();
    assert.deepEqual(await made.next(FILLED), [{}, {}], 'an unchanged step still sends its Update');
    assert.deepEqual(own(made.row()), own(before));
    assert.deepEqual(await made.next({ ...FILLED, x_number: '42' }), [{ x_number: 42 }, { x_number: 42 }]);

    const { x_nobox: _unchecked, ...rest } = FILLED;
    const other = rowId('a', 2);
    const posted = { ...rest, x_name: 'Changed', x_radio: '2', x_drop: '2', x_no: '0', x_yes: '1', x_yesbox: 'on' };
    const targets = await made.next({
      ...posted,
      x_text: 'after',
      x_number: '7',
      x_date: '2026-07-20T00:00:00.0000000Z',
      x_link: other,
    });
    for (const { x_link: link, x_date: date, ...target } of targets) {
      assert.equal(link.id, other);
      assert.match(date, /^2026-07-20/);
      const answers = { x_name: 'Changed', x_radio: 2, x_drop: 2, x_text: 'after', x_number: 7 };
      assert.deepEqual(target, { ...answers, x_no: false, x_yes: true, x_nobox: false, x_yesbox: true });
    }
  });

  // @test-kind observation: recorded 2027-01-01 and 02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each: an emptied text stays an empty text in PreOperation of the Update, the row has null
  test(`the Update of a multistep edit step names an emptied text as an empty text (${dataModel} data model)`, async (t) => {
    const made = await editStep(t, dataModel, FILLED_ROW);
    const links = { x_link: '', x_link_name: '', x_link_entityname: '' };
    const emptied = { x_drop: null, x_number: null, x_date: null, x_link: null };
    const targets = await made.next({
      ...FILLED,
      x_name: '',
      x_text: '',
      x_drop: '',
      x_number: '',
      x_date: '',
      ...links,
    });
    for (const target of targets) assert.deepEqual(target, { x_name: '', x_text: '', ...emptied });
    const row = made.row();
    for (const name of ['x_name', 'x_text', ...Object.keys(emptied)]) assert.equal(row[name], null, name);
    assert.equal(row.x_radio, 1);
  });

  // @test-kind observation: recorded 2027-01-01 and 02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each: a row with a name alone, and a page that shows an older copy of the row
  test(`an unanswered field is no change, and an older page is compared with the row of now (${dataModel} data model)`, async (t) => {
    const made = await editStep(t, dataModel, { x_name: 'Bare', ...TWO_OPTIONS });
    assert.deepEqual(await made.next(BARE), [{}, {}]);
    assert.deepEqual(await made.next({ ...BARE, x_number: '42' }), [{ x_number: 42 }, { x_number: 42 }]);
    await made.page(`/?id=${made.id}`);
    const answer = await made.api(`/_api/x_tickets(${made.id})`, 'PATCH', { x_number: 5 });
    assert.equal(answer.status, 204, answer.text);
    assert.deepEqual(await made.next({ ...BARE, x_number: '42' }), [{ x_number: 42 }, { x_number: 42 }]);
  });
}

// @test-kind unproven: no recording of an unchanged multiline text or of a hidden field in an Update; Mirage names what the browser posts
test('the Update of a multistep edit step names an unchanged multiline text and hidden number', async (t) => {
  const memo = { name: 'x_memo', label: 'Memo', type: 'textarea', dataverseType: 'ntext' };
  const fields = [...FIELDS.map((field) => (field.name === 'x_number' ? { ...field, hidden: true } : field)), memo];
  const steps = [{ ...STEP, mode: 100000001, fields }];
  const values = { ...FILLED_ROW, x_memo: 'Two lines' };
  const made = await editStep(t, 'standard', values, { wizard: { initialStepId: 'one', steps } });
  const expected = { x_number: 5, x_memo: 'Two lines' };
  assert.deepEqual(await made.next({ ...FILLED, x_memo: 'Two lines' }), [expected, expected]);
});
