// @test-kind observation: recorded 2027-01-02 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, all four equal: which row every step of a multistep form shows and saves
// The case numbers are those of the recording. The tables, the names and the rows are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketSite, rowId } from './support/ticket-forms-site.mjs';

const OTHER = rowId('d', 91);
const SHUT_ROW = rowId('d', 92);
const NOWHERE = rowId('d', 999);
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
const SITES = [
  ['standard, Bootstrap 3', { options: { dataModel: 'standard' } }, 'col-sm-6', (html) => html],
  [
    'enhanced, Bootstrap 5',
    { options: { dataModel: 'enhanced' }, settings: { 'Site/BootstrapV5Enabled': 'true' } },
    'col-md-6',
    (html) => `<div class="row">${html}</div>`,
  ],
];
const COLUMNS = ['x_name', 'x_text', 'x_more'];
const TEXT = { dataverseType: 'nvarchar', maxLength: 100 };

// The steps: an insert, a Query String step with the parameter `id`, a Result From Previous Step step. Nobody has a
// permission on x_shut.
const insert = (entity = 'x_one', metadata = {}) => ({ mode: 100000000, entity, metadata });
const query = (entity = 'x_one', mode = 100000001) => ({
  mode,
  entity,
  metadata: { adx_entitysourcetype: 100000001, adx_primarykeyquerystringparametername: 'id' },
});
const readOnly = (entity) => query(entity, 100000002);
const previous = (step, entity = 'x_one') => ({
  mode: 100000001,
  entity,
  metadata: { adx_entitysourcetype: 100000003, adx_entitysourcestep: `step${step}` },
});

// The visitor's role with the right Manage Content Snippets.
const SNIPPET_EDITOR = {
  'webrole.yml': '- adx_webroleid: member\n  adx_name: Member',
  'websiteaccess.yml':
    '- adx_websiteaccessid: access\n  adx_name: Access\n  adx_managecontentsnippets: true\n  adx_websiteaccess_webrole:\n  - member',
  'websitelanguage.yml': '- adx_websitelanguageid: lang-en\n  adx_name: English',
};

const UNESCAPED = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
const attributeText = (value) => value.replaceAll(/&(amp|lt|gt|quot|#39);/g, (_, name) => UNESCAPED[name]);

const input = (html, id) => new RegExp(`<input[^>]* id="${id}"[^>]*>`).exec(html)?.[0];
const valueOf = (tag) => / value="([^"]*)"/.exec(tag)?.[1] ?? '';

async function openForm(t, site, steps, address = '/', files = {}) {
  const made = await ticketSite(t, {
    ...site,
    liquid: '{% webform name: "wizard" %}',
    files: {
      'wizard.advancedform.yml':
        'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: step1\nadx_authenticationrequired: false\nadx_startnewsessiononload: true\nadx_multiplerecordsperuserpermitted: true\nadx_editexistingrecordpermitted: true',
      ...files,
    },
    schemas: {
      wizard: {
        initialStepId: 'step1',
        steps: steps.map((step, index) => ({
          ...step,
          stepId: `step${index + 1}`,
          nextStepId: index + 1 < steps.length ? `step${index + 2}` : null,
          title: `Step ${index + 1}`,
          fields: COLUMNS.map((name) => ({ name, label: name, type: 'text', dataverseType: 'nvarchar' })),
        })),
      },
    },
    mutate: (initial) => {
      for (const table of ['x_one', 'x_two', 'x_shut']) {
        initial.mappings[table] = {
          entitySet: `${table}s`,
          idColumn: `${table}id`,
          nameColumn: 'x_name',
          fields: Object.fromEntries(COLUMNS.map((name) => [name, TEXT])),
        };
        initial.tables[table] = [];
      }
      initial.tables.x_one.push({ x_oneid: OTHER, x_name: 'Other', x_text: 'kept', x_more: 'kept' });
      initial.tables.x_shut.push({ x_shutid: SHUT_ROW, x_name: 'Shut', x_text: 'kept', x_more: 'kept' });
      for (const entity of ['x_one', 'x_two'])
        initial.permissions.push({
          id: `member-${entity}`,
          entity,
          scope: 'global',
          roles: ['Member'],
          operations: ['read', 'create', 'update', 'append', 'appendTo'],
        });
    },
  });
  const form = { route: address, html: await made.page(address) };
  const rowsOf = (table) => made.rows(table).map((row) => COLUMNS.map((name) => row[name] ?? '').join(' | '));
  return {
    ...made,
    form,
    rowsOf,
    /** The ID of the new row of a table, or the ID that is given. */
    idOf(row) {
      if (!row.startsWith('x_')) return row;
      const ids = made.rows(row).map((item) => item[`${row}id`]);
      return ids.find((id) => ![OTHER, SHUT_ROW].includes(id));
    },
    async open(route) {
      form.route = route;
      form.html = await made.page(route);
    },
    /** Presses a button with the page's values, `typed` over them, and follows the redirect. */
    async press(button, typed = {}) {
      assert.ok(input(form.html, `${button}Button`), `the page has the button ${button}`);
      const shown = COLUMNS.filter((name) => input(form.html, name)).map((name) => [
        name,
        valueOf(input(form.html, name)),
      ]);
      const values = { ...Object.fromEntries(shown), ...typed };
      const answer = await made.submit('wizard', `${button}Button`, values, { kind: 'webform', route: form.route });
      if (answer.location) {
        form.route = answer.location;
        form.html = await made.page(answer.location);
      }
      return answer;
    },
    /** The ID and the values that the page shows, and its buttons. */
    shows: () => ({
      id: valueOf(input(form.html, 'EntityFormView_EntityID')),
      values: COLUMNS.map((name) => valueOf(input(form.html, name))).join(' | '),
      buttons: ['PreviousButton', 'NextButton']
        .map((id) => input(form.html, id))
        .filter(Boolean)
        .map(valueOf)
        .join(', '),
    }),
  };
}

const NAME = { x_name: 'New' };
const TEXTS = [NAME, { x_text: 'two' }, { x_more: 'three' }];
/** The address with `changes`: a value sets a parameter in its place or at the end, null takes it out. */
function addressWith(route, changes) {
  const url = new URL(route, 'http://localhost');
  for (const [key, value] of Object.entries(changes))
    if (value === null) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  return url.pathname + url.search;
}

// Each case: the steps, what is typed on each, the row (created in its table, or the other one) and the values that steps
// two and three show, the rows at the end. `id` changes the parameter in the address of a step before anything is typed.
const NEW = 'x_one';
const KEPT = 'Other | kept | kept';
const CASES = [
  ...[
    ['1: Query String, Query String', [insert(), query(), query()]],
    ['2: Result From Previous Step, Query String', [insert(), previous(1), query()]],
    ['3a: Query String, Result From Previous Step of step two', [insert(), query(), previous(2)]],
    ['3b: Query String, Result From Previous Step of step one', [insert(), query(), previous(1)]],
  ].map(([name, steps]) => ({
    name,
    steps,
    shows: [
      [NEW, 'New |  | '],
      [NEW, 'New | two | '],
    ],
    rows: { x_one: [KEPT, 'New | two | three'] },
  })),
  {
    name: '4a: an ID added to the address of step three wins there',
    steps: [insert(), query(), query()],
    id: { 3: OTHER },
    shows: [
      [NEW, 'New |  | '],
      [OTHER, KEPT],
    ],
    rows: { x_one: ['Other | kept | three', 'New | two | '] },
  },
  {
    name: '4b: an ID in the address of the first page wins on both later steps',
    steps: [insert(), query(), query()],
    address: `/?id=${OTHER}`,
    shows: [
      [OTHER, KEPT],
      [OTHER, 'Other | two | kept'],
    ],
    rows: { x_one: ['Other | two | three', 'New |  | '] },
  },
  {
    name: '6a: insert A, insert B, Query String on A',
    steps: [insert(), insert('x_two'), query()],
    typed: [NAME, { x_name: 'In B' }, { x_more: 'three' }],
    shows: [
      [EMPTY_GUID, ' |  | '],
      [NEW, 'New |  | '],
    ],
    rows: { x_one: [KEPT, 'New |  | three'], x_two: ['In B |  | '] },
  },
  {
    name: '6b: insert A, insert B, Result From Previous Step on B',
    steps: [insert(), insert('x_two'), previous(2, 'x_two')],
    typed: [NAME, { x_name: 'In B' }, { x_more: 'three' }],
    shows: [
      [EMPTY_GUID, ' |  | '],
      ['x_two', 'In B |  | '],
    ],
    rows: { x_one: [KEPT, 'New |  | '], x_two: ['In B |  | three'] },
  },
  {
    name: 'x1: Result From Previous Step takes the row that its source step used',
    steps: [insert(), query(), previous(2)],
    id: { 2: OTHER },
    shows: [
      [OTHER, KEPT],
      [OTHER, 'Other | two | kept'],
    ],
    rows: { x_one: ['Other | two | three', 'New |  | '] },
  },
  {
    name: 'x2: Result From Previous Step of step one ignores the ID in the address',
    steps: [insert(), query(), previous(1)],
    id: { 2: OTHER },
    shows: [
      [OTHER, KEPT],
      [NEW, 'New |  | '],
    ],
    rows: { x_one: ['Other | two | kept', 'New |  | three'] },
  },
  {
    name: 'x4: a second insert step on the same table edits the first row',
    steps: [insert(), insert(), query()],
    typed: [NAME, { x_name: 'Second' }, { x_more: 'three' }],
    shows: [
      [NEW, 'New |  | '],
      [NEW, 'Second |  | '],
    ],
    rows: { x_one: [KEPT, 'Second |  | three'] },
  },
  {
    name: 'x5: without the ID that step two had, step three takes the row of step one',
    steps: [insert(), query(), query()],
    id: { 2: OTHER, 3: null },
    shows: [
      [OTHER, KEPT],
      [NEW, 'New |  | '],
    ],
    rows: { x_one: ['Other | two | kept', 'New |  | three'] },
  },
];

for (const [model, site, column, inRow] of SITES) {
  for (const { name, steps, address = '/', id = {}, typed = TEXTS, shows, rows } of CASES)
    test(`${model}: case ${name}`, async (t) => {
      const made = await openForm(t, site, steps, address);
      assert.deepEqual(made.shows(), { id: '', values: ' |  | ', buttons: 'Next' });
      for (const [index, values] of typed.entries()) {
        const step = index + 1;
        if (id[step] !== undefined) await made.open(addressWith(made.form.route, { id: id[step] }));
        if (index) {
          const [row, text] = shows[index - 1];
          assert.deepEqual(made.shows(), {
            id: made.idOf(row),
            values: text,
            buttons: step === steps.length ? 'Previous, Submit' : 'Previous, Next',
          });
        }
        const from = made.form.route;
        const answer = await made.press('Next', values);
        assert.equal(answer.status, 302, answer.html);
        // Only the step, the session and the result join the address: never the ID of a row.
        const sessionid = new URL(answer.location, 'http://localhost').searchParams.get('sessionid');
        const added = step === steps.length ? { msg: 'success' } : { stepid: `step${step + 1}`, sessionid };
        assert.equal(answer.location, addressWith(from, added));
      }
      assert.match(made.form.html, /<span id="MessageLabel">Submission completed successfully\.<\/span>/);
      for (const [table, expected] of Object.entries(rows)) assert.deepEqual(made.rowsOf(table), expected);
    });

  for (const [name, added, second, rows] of [
    ['5a: Previous, then Next', null, [NEW, 'Again |  | '], [KEPT, 'Again | two | ']],
    ['5b: Previous with an ID added at step two', OTHER, [OTHER, KEPT], ['Other | two | kept', 'Again |  | ']],
  ])
    test(`${model}: case ${name}: step one shows and updates the new row`, async (t) => {
      const made = await openForm(t, site, [insert(), query()]);
      await made.press('Next', NAME);
      if (added) await made.open(addressWith(made.form.route, { id: added }));
      const atTwo = made.form.route;
      const back = await made.press('Previous');
      assert.equal(back.location, addressWith(atTwo, { stepid: 'step1' }));
      assert.deepEqual(made.shows(), { id: made.idOf(NEW), values: 'New |  | ', buttons: 'Next' });
      assert.equal((await made.press('Next', { x_name: 'Again' })).location, atTwo);
      const [row, values] = second;
      assert.deepEqual(made.shows(), { id: made.idOf(row), values, buttons: 'Previous, Submit' });
      await made.press('Next', { x_text: 'two' });
      assert.deepEqual(made.rowsOf('x_one'), rows);
    });

  test(`${model}: case 7a: a first edit step without an ID shows only the message`, async (t) => {
    const made = await openForm(t, site, [query(), query()]);
    const first = await fetch(made.app.url, { headers: made.headers, redirect: 'manual' });
    assert.equal(first.status, 302);
    assert.equal(first.headers.get('location'), '/?msg=source-invalid&stepid=step1');
    const second = await fetch(made.app.url + first.headers.get('location'), { headers: made.headers });
    assert.equal(second.status, 200);
    const html = await second.text();
    assert.ok(
      html.includes(
        '<div id="WebFormControl_wizard"><div id="MessagePanel" class="message error alert alert-danger" role="alert"><span id="MessageLabel">The record you are looking for couldn&#39;t be found.</span></div></div>',
      ),
    );
    assert.equal(input(html, 'NextButton'), undefined);
  });

  test(`${model}: case 7b: a first edit step with an ID: both steps edit its row`, async (t) => {
    const made = await openForm(t, site, [query(), query()], `/?id=${OTHER}`);
    assert.deepEqual(made.shows(), { id: OTHER, values: KEPT, buttons: 'Next' });
    await made.press('Next', { x_text: 'two' });
    assert.deepEqual(made.shows(), { id: OTHER, values: 'Other | two | kept', buttons: 'Previous, Submit' });
    await made.press('Next', { x_more: 'three' });
    assert.deepEqual(made.rowsOf('x_one'), ['Other | two | three']);
  });

  test(`${model}: case 8: a read-only last step shows the new row and has Previous only`, async (t) => {
    const made = await openForm(t, site, [insert(), readOnly()]);
    await made.press('Next', NAME);
    assert.deepEqual(made.shows(), { id: made.idOf(NEW), values: 'New |  | ', buttons: 'Previous' });
    for (const name of COLUMNS) assert.match(input(made.form.html, name), / readonly="readonly"/);
    assert.match(made.form.html, /<div id="EntityFormView" class="form-readonly entity-form" readonly="readonly">/);
    assert.match(made.form.html, /<div id="WebFormPanel" class="crmEntityFormView" data-form-name="wizard">/);
  });

  for (const [name, id] of [
    ['9a: an ID of no row', NOWHERE],
    ['9b: the ID of a row in another table', SHUT_ROW],
  ])
    test(`${model}: case ${name}: step one inserts, step two is an empty form control`, async (t) => {
      const made = await openForm(t, site, [insert(), query()], `/?id=${id}`);
      assert.deepEqual(made.shows(), { id: '', values: ' |  | ', buttons: 'Next' });
      await made.press('Next', NAME);
      assert.deepEqual(made.rowsOf('x_one'), [KEPT, 'New |  | ']);
      assert.ok(made.form.html.includes(`<div id="WebFormControl_wizard">${inRow('')}</div>`));
      assert.doesNotMatch(made.form.html, /MessagePanel|Does Not Exist/);
      assert.equal(made.shows().buttons, '');
    });

  test(`${model}: case 9c: a step on a table without a permission shows the refusal and Previous`, async (t) => {
    const made = await openForm(t, site, [insert(), query('x_shut')], `/?id=${SHUT_ROW}`);
    await made.press('Next', NAME);
    const panel = `<div id="WebFormPanel" class="crmEntityFormView" data-form-name="wizard"><div id="EntityFormView" class="form-readonly entity-form" readonly="readonly"><div><div class="xrm-editable-html xrm-attribute"><div class="xrm-attribute-value"><div class='alert alert-block alert-danger'><span class='fa fa-lock' aria-hidden='true'></span>You don't have the appropriate permissions.</div></div></div></div></div><div class="actions"><div class="${column} clearfix"><div role="group" class="btn-group entity-action-button">${input(made.form.html, 'PreviousButton')}</div></div></div></div>`;
    assert.ok(made.form.html.includes(`<div id="WebFormControl_wizard">${inRow(panel)}</div>`));
    assert.equal(made.shows().buttons, 'Previous');
    await made.press('Previous');
    assert.equal(made.shows().id, made.idOf(NEW), 'Previous leads back to step one');
  });

  test(`${model}: case 9c: the refusal shows a visitor who edits content snippets the editor's attributes`, async (t) => {
    const made = await openForm(t, site, [insert(), query('x_shut')], `/?id=${SHUT_ROW}`, SNIPPET_EDITOR);
    await made.press('Next', NAME);
    const message =
      "<div class='alert alert-block alert-danger'><span class='fa fa-lock' aria-hidden='true'></span>You don't have the appropriate permissions.</div>";
    const [, attributes, shown] =
      /<div class="xrm-editable-html xrm-attribute"([^>]*)><div class="xrm-attribute-value">(.*?<\/div>)<\/div><\/div>/.exec(
        made.form.html,
      );
    assert.equal(shown, message);
    assert.deepEqual(
      [...attributes.matchAll(/ ([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, attributeText(value)]),
      [
        ['data-default', message],
        ['data-encoded', 'false'],
        ['data-languageContext', 'English'],
        ['data-liquid', 'true'],
      ],
    );
  });

  test(`${model}: the layout settings of every step hold the empty GUID and no permission flag`, async (t) => {
    const made = await openForm(t, site, [insert(), query()]);
    const layout = () => JSON.parse(attributeText(/ data-form-layout="([^"]*)"/.exec(made.form.html)[1]));
    const link = { Type: 0, Enabled: false, ShowModal: 0 };
    // The recorded FilterCriteriaId of every link is a new random GUID on each page.
    const withoutCriteria = (settings) =>
      Object.fromEntries(
        Object.entries(settings).map(([name, value]) => {
          if (!name.endsWith('ActionLink')) return [name, value];
          const { FilterCriteriaId, ...rest } = value;
          assert.match(FilterCriteriaId, /^[0-9a-f-]{36}$/);
          return [name, rest];
        }),
      );
    const expected = {
      EntityName: 'x_one',
      Id: EMPTY_GUID,
      SubmitActionLink: { Modal: {}, ...link },
      PreviousActionLink: link,
      NextActionLink: link,
      CreateRelatedRecordActionLink: { Modal: {}, ...link },
      EnableEntityPermissions: false,
      LanguageCode: 0,
      EnableActions: false,
      ShowActionButtonContainer: 0,
      AutoGenerateSteps: false,
    };
    assert.deepEqual(withoutCriteria(layout()), expected);
    await made.press('Next', NAME);
    assert.deepEqual(withoutCriteria(layout()), expected);
  });

  for (const [name, steps, typed, rows] of [
    ['9d: on a table without a permission', [insert(), query('x_shut')], [NAME], { x_shut: ['Shut | kept | kept'] }],
    [
      'x3: after an insert in its own table',
      [insert(), insert('x_two'), query('x_two')],
      [NAME, { x_name: 'In B' }],
      { x_two: ['In B |  | '] },
    ],
  ])
    test(`${model}: case ${name}: the last step shows the row of step one and its submit answers 500`, async (t) => {
      const made = await openForm(t, site, steps);
      for (const values of typed) await made.press('Next', values);
      assert.deepEqual(made.shows(), { id: made.idOf(NEW), values: 'New |  | ', buttons: 'Previous, Submit' });
      assert.doesNotMatch(input(made.form.html, 'x_text'), /readonly/);
      const answer = await made.press('Next', { x_text: 'two' });
      assert.equal(answer.status, 500);
      assert.equal(answer.location, null);
      assert.match(
        answer.html,
        /<div class='dialog' role='main'><h1>We're sorry, but something went wrong\. Please try again, and if this persists, contact the website administrator\.<\/h1><h1>Error ID # \[[0-9a-f-]{36}\]<\/h1><p><small>[^<]*&nbsp;UTC<\/small><\/p><\/div>/,
      );
      assert.deepEqual(made.rowsOf('x_one'), [KEPT, 'New |  | ']);
      for (const [table, expected] of Object.entries(rows)) assert.deepEqual(made.rowsOf(table), expected);
      const findings = await (await fetch(`${made.app.url}/__sim/api/diagnostics`, { headers: made.headers })).json();
      assert.ok(JSON.stringify(findings).includes('FORM_STEP_ROW_OF_ANOTHER_TABLE'));
    });
}

// @test-kind unproven: the recorded forms permit to edit the existing record and insert in the first step; otherwise a second insert step keeps making its own row
test('a second insert step makes a row without the permission to edit, and after a first edit step', async (t) => {
  const refused = await openForm(t, {}, [insert(), insert(NEW, { adx_editexistingrecordpermitted: false })]);
  await refused.press('Next', NAME);
  await refused.press('Next', { x_name: 'Second' });
  assert.deepEqual(refused.rowsOf('x_one'), [KEPT, 'New |  | ', 'Second |  | ']);
  const edited = await openForm(t, {}, [query(), insert()], `/?id=${OTHER}`);
  await edited.press('Next', { x_text: 'one' });
  await edited.press('Next', { x_name: 'Second' });
  assert.deepEqual(edited.rowsOf('x_one'), ['Other | one | kept', 'Second |  | ']);
});

// @test-kind unproven: returning to a read-only step on another table was not recorded. The session keeps the table of the row it showed.
test('Previous returns to the same row on a read-only step that showed another table', async (t) => {
  const made = await openForm(t, {}, [insert(), readOnly('x_two'), previous(2)]);
  await made.press('Next', NAME);
  const shown = made.shows();
  assert.deepEqual(shown, { id: made.idOf(NEW), values: 'New |  | ', buttons: 'Previous, Next' });
  await made.press('Next');
  await made.press('Previous');
  assert.deepEqual(made.shows(), shown);
});

// @test-kind unproven: Next on a read-only step that shows a row of another table was not recorded; the session keeps the row with its own table
test('a step after a read-only step on another table edits the row that it showed', async (t) => {
  const made = await openForm(t, {}, [insert(), readOnly('x_two'), previous(2)]);
  await made.press('Next', NAME);
  assert.equal(made.shows().id, made.idOf(NEW));
  await made.press('Next');
  await made.press('Next', { x_more: 'three' });
  assert.deepEqual(made.rowsOf('x_one'), [KEPT, 'New |  | three']);
});
