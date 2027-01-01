// @test-kind compatibility: Microsoft Learn canvas reference (Select, Gallery control, Date Picker control, "Create named formulas in an app", Refresh, Notify)
// What the user did in a gallery row follows the row's record, Select reaches the right row, dates are date values, and
// a connector call inside a formula neither repeats a write nor leaves an old answer behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from '../../test/helpers/yaml.mjs';
import { createPowerFxEvaluator } from '../lib/canvas-power-fx.mjs';
import { createCanvasApp } from '../lib/canvas-runtime.mjs';
import { fixtureApp, organization } from './canvas-runtime-fixture.mjs';

const BUTTON = 'Classic/Button@2.2.0',
  LABEL = 'Label@2.5.1',
  GALLERY = 'Gallery@2.15.0',
  INPUT = 'Classic/TextInput@2.3.2',
  CHECK = 'Classic/CheckBox@2.1.0',
  DATE = 'Classic/DatePicker@2.6.0';

const control = (name, type, Properties = {}, Children = [], extra = {}) => ({
  [name]: { Control: type, ...extra, Properties, ...(Children.length ? { Children } : {}) },
});
const gallery = (name, properties, children = []) =>
  control(name, GALLERY, properties, children, { Variant: 'Vertical' });
const button = (name, OnSelect) => control(name, BUTTON, { OnSelect });
const label = (name, Text) => control(name, LABEL, { Text });

/** Starts an invented app of one screen. `connector` answers the operations of the data source Svc. */
async function start(t, { app = {}, children, rows, columns, connector }) {
  const org = await organization(t, { rows });
  Object.assign(org.store.state.mappings.fx_widget.fields, columns);
  const calls = [];
  const instance = createCanvasApp({
    app: await fixtureApp({
      'Src/App.pa.yaml': stringify({
        App: { Properties: app },
        DataSources: {
          Widgets: { Type: 'Table', Parameters: { TableLogicalName: 'fx_widget' } },
          ...(connector ? { Svc: { Type: 'Actions', ConnectorId: 'shared_fxinvented' } } : {}),
        },
      }),
      'Src/HomeScreen.pa.yaml': stringify({ Screens: { HomeScreen: { Children: children } } }),
    }),
    evaluator: createPowerFxEvaluator(),
    principal: org.admin,
    api: org.api,
    caller: org.caller,
    connectors: async ({ operationId, body }) => {
      calls.push([operationId, body]);
      return connector(body, calls.length);
    },
  });
  let last = await instance.start();
  const errors = [...last.errors.map((error) => error.message)];
  const act = async (request) => {
    const outcome = await instance.act(request);
    last = outcome.snapshot;
    errors.push(...outcome.errors.map((error) => error.message));
    return outcome.result;
  };
  const find = (name) => last.screens.flatMap((screen) => screen.controls).find((item) => item.name === name);
  return {
    org,
    calls,
    errors,
    instance,
    snapshot: () => last,
    select: (name, item) => act({ action: 'select', control: name, ...(item === undefined ? {} : { item }) }),
    input: (name, value, item) =>
      act({ action: 'input', control: name, value, ...(item === undefined ? {} : { item }) }),
    evaluate: (formula) => act({ action: 'evaluate', formula }),
    text: (name) => find(name).properties.Text,
    find,
    widgets: () => org.store.state.tables.fx_widget,
  };
}
const ITEMS = '=ClearCollect(items, {id: 1, n: "a"}, {id: 2, n: "b"}, {id: 3, n: "c"})';
const rowGallery = (Items = '=items', properties = {}) =>
  gallery('Rows', { Items, ...properties }, [
    control('Note', INPUT, { Default: '=ThisItem.n' }),
    control('Tick', CHECK, {}),
    button('Drop', '=Remove(items, ThisItem)'),
    button('ResetNote', '=Reset(Note)'),
  ]);
const notes = 'Concat(Rows.AllItems, Note.Text, ",")',
  ticks = 'Concat(Rows.AllItems, If(Tick.Value, n, "-"))';

test('Select(Parent) runs the gallery action for the row of the calling control', async (t) => {
  const app = await start(t, {
    children: [
      gallery('Rows', { Items: '=Widgets', OnSelect: '=Set(picked, ThisItem.fx_name)' }, [
        button('Open', '=Select(Parent)'),
        button('Chain', '=Select(Open)'),
        control('Box', 'GroupContainer@1.3.0', {}, [button('Deep', '=Select(Rows)')], { Variant: 'ManualLayout' }),
      ]),
    ],
  });
  for (const [name, item, expected] of [
    ['Open', 1, 'Beta'],
    ['Chain', 0, 'Alpha'],
    ['Deep', 1, 'Beta'],
  ]) {
    await app.select(name, item);
    assert.equal(app.snapshot().variables.picked, expected, name);
    assert.equal(await app.evaluate('Rows.Selected.fx_name'), expected, name);
  }
  assert.deepEqual(app.errors, []);
});

test('Select from outside a gallery takes the selected row, or the row and child it names', async (t) => {
  const app = await start(t, {
    children: [
      gallery('Rows', { Items: '=Widgets', OnSelect: '=Set(picked, ThisItem.fx_name)' }, [
        button('Open', '=Set(opened, ThisItem.fx_name)'),
      ]),
      button('Current', '=Select(Rows)'),
      button('Second', '=Select(Rows, 2)'),
      button('SecondChild', '=Select(Rows, 2, Open)'),
      button('Missing', '=Select(Rows, 9)'),
      button('Stranger', '=Select(Rows, 1, Current)'),
    ],
  });
  await app.select('Current');
  assert.equal(app.snapshot().variables.picked, 'Alpha');
  await app.select('SecondChild');
  assert.deepEqual([app.snapshot().variables.picked, app.snapshot().variables.opened], ['Alpha', 'Beta']);
  assert.equal(await app.evaluate('Rows.Selected.fx_name'), 'Beta');
  await app.select('Second');
  assert.equal(app.snapshot().variables.picked, 'Beta');
  assert.deepEqual(app.errors, []);
  await app.select('Missing');
  await app.select('Stranger');
  assert.match(app.errors[0], /has no row 9/);
  assert.match(app.errors[1], /Current is not a control of gallery Rows/);
});

test('input, ticks and the selection of a row follow its record when rows are removed, sorted or filtered', async (t) => {
  const app = await start(t, {
    app: { OnStart: `${ITEMS}; Set(least, 0); Set(down, false)` },
    children: [
      rowGallery('=Sort(Filter(items, id > least), id, If(down, SortOrder.Descending, SortOrder.Ascending))'),
      button('Hide', '=Set(least, 2)'),
      button('Show', '=Set(least, 0)'),
      button('Flip', '=Set(down, !down)'),
    ],
  });
  await app.input('Note', 'typed', 1);
  await app.input('Tick', true, 1);
  await app.select('Rows', 1);
  await app.select('Drop', 0);
  assert.equal(await app.evaluate(notes), 'typed,c', 'the input stays with record b after a was removed');
  assert.equal(await app.evaluate(ticks), 'b-');
  await app.select('Rows', 0);
  await app.select('Flip');
  assert.equal(await app.evaluate(notes), 'c,typed');
  assert.equal(await app.evaluate('Rows.Selected.n'), 'b');
  await app.select('Hide');
  assert.equal(await app.evaluate(notes), 'c');
  assert.equal(await app.evaluate('Rows.Selected.n'), 'c', 'without its record the selection is the first row');
  await app.select('Show');
  assert.equal(await app.evaluate(notes), 'c,typed', 'the record is back with its input');
  assert.deepEqual(app.errors, []);
});

test('a row keeps its input when its record is patched and loses it when the collection is built anew', async (t) => {
  const app = await start(t, {
    app: { OnStart: ITEMS },
    children: [
      rowGallery(),
      button('Rename', '=Patch(items, Last(items), {n: "z"}); UpdateIf(items, id = 1, {n: "y"})'),
      button('Rebuild', ITEMS),
    ],
  });
  await app.input('Tick', true, 2);
  await app.select('Rename');
  assert.equal(await app.evaluate(ticks), '--z');
  await app.select('Rebuild');
  assert.equal(await app.evaluate(ticks), '---');
  assert.deepEqual(app.errors, []);
});

test('equal rows keep separate input and Reset inside a row clears that row only', async (t) => {
  const app = await start(t, {
    app: { OnStart: '=ClearCollect(items, {n: "same"}, {n: "same"})' },
    children: [rowGallery(), rowGallery2(), button('ResetAll', '=Reset(Rows)')],
  });
  await app.input('Note', 'one', 0);
  await app.input('Note', 'two', 1);
  assert.equal(await app.evaluate(notes), 'one,two');
  await app.input('Plain', 'p', 1);
  assert.equal(await app.evaluate('Concat(Built.AllItems, Plain.Text, ",")'), 'k,p', 'rows a formula builds, too');
  await app.select('ResetNote', 0);
  assert.equal(await app.evaluate(notes), 'same,two');
  await app.select('ResetAll');
  assert.equal(await app.evaluate(notes), 'same,same');
  assert.deepEqual(app.errors, []);
});
function rowGallery2() {
  return gallery('Built', { Items: '=Table({k: "k"}, {k: "k"})' }, [
    control('Plain', INPUT, { Default: '=ThisItem.k' }),
  ]);
}

test('rows a formula writes out keep the selection and input when the formula answers other values in them', async (t) => {
  const note = (name, Default) => control(name, INPUT, { Default });
  const app = await start(t, {
    app: { OnStart: '=Set(tab, "a")' },
    children: [
      gallery(
        'Menu',
        { Items: '=Table({n: "a", on: tab = "a"}, {n: "b", on: tab = "b"})', OnSelect: '=Set(tab, ThisItem.n)' },
        [note('MenuNote', '=ThisItem.n')],
      ),
      gallery('Bracketed', { Items: '=[{n: "a", on: tab = "a"}, {n: "b", on: tab = "b"}]' }, [
        note('BracketNote', '=ThisItem.n'),
      ]),
      gallery('Counted', { Items: '=ForAll(Sequence(4), {n: Value, t: tab})' }, [note('CountNote', '=ThisItem.n')]),
      gallery('Other', { Items: '=If(tab = "a", Table({n: "a"}, {n: "b"}), Table({n: "c"}, {n: "d"}))' }, [
        note('OtherNote', '=ThisItem.n'),
      ]),
    ],
  });
  for (const name of ['MenuNote', 'BracketNote', 'CountNote', 'OtherNote']) await app.input(name, 'typed', 1);
  await app.select('Menu', 1);
  assert.equal(await app.evaluate('Menu.Selected.n & Menu.Selected.on'), 'btrue');
  assert.equal(await app.evaluate('Concat(Menu.AllItems, MenuNote.Text, ",")'), 'a,typed');
  assert.equal(await app.evaluate('Concat(Bracketed.AllItems, BracketNote.Text, ",")'), 'a,typed');
  assert.equal(await app.evaluate('Concat(Counted.AllItems, CountNote.Text, ",")'), '1,typed,3,4');
  assert.equal(await app.evaluate('Concat(Other.AllItems, OtherNote.Text, ",")'), 'c,d', 'other records, other input');
  assert.deepEqual(app.errors, []);
});

test('input in a gallery over a table follows the row through a delete', async (t) => {
  const app = await start(t, {
    children: [
      gallery('Rows', { Items: '=Widgets' }, [
        control('Note', INPUT, { Default: '=ThisItem.fx_name' }),
        button('Drop', '=Remove(Widgets, ThisItem)'),
      ]),
    ],
  });
  await app.input('Note', 'typed', 1);
  await app.select('Drop', 0);
  assert.equal(await app.evaluate(notes), 'typed');
  assert.deepEqual(app.errors, []);
});

test('formulas over AllItems and Selected read the controls of each row', async (t) => {
  const app = await start(t, {
    app: { OnStart: ITEMS },
    children: [
      rowGallery(),
      label('Count', '=CountRows(Filter(Rows.AllItems, Tick.Value))'),
      label('Chosen', '=Rows.Selected.Note.Text'),
      label('Outside', '="[" & Note.Text & "]"'),
      button('Keep', '=ClearCollect(kept, Filter(Rows.AllItems, Tick.Value)); Set(json, JSON(First(kept)))'),
    ],
  });
  await app.input('Tick', true, 0);
  await app.input('Tick', true, 2);
  await app.input('Note', 'typed', 2);
  await app.select('Rows', 2);
  assert.equal(String(app.text('Count')), '2');
  assert.equal(app.text('Chosen'), 'typed');
  assert.equal(app.text('Outside'), '[]', 'a control of a row read without a row is blank, not an error');
  await app.select('Keep');
  assert.deepEqual(app.snapshot().collections.kept, [
    { id: 1, n: 'a' },
    { id: 3, n: 'c' },
  ]);
  assert.equal(app.snapshot().variables.json, '{"id":1,"n":"a"}', 'the controls are no columns of the row');
  assert.deepEqual(app.errors, []);
});

test('a choice control inside a gallery reads its options for its own row', async (t) => {
  const app = await start(t, {
    app: {
      OnStart: '=ClearCollect(items, {n: "a", kids: Table({k: "a1"}, {k: "a2"})}, {n: "b", kids: Table({k: "b1"})})',
    },
    children: [
      gallery('Rows', { Items: '=items' }, [control('Kid', 'Classic/DropDown@2.3.1', { Items: '=ThisItem.kids' })]),
    ],
  });
  await app.input('Kid', 1, 0);
  assert.equal(await app.evaluate('Concat(Rows.AllItems, Kid.Selected.k, ",")'), 'a2,b1');
  assert.deepEqual(app.errors, []);
});

test('a gallery inside a gallery is reported as not hosted, with the reason', async (t) => {
  const app = await start(t, {
    app: { OnStart: '=ClearCollect(items, {n: "a", kids: Table({k: 1})})' },
    children: [
      gallery('Outer', { Items: '=items' }, [
        label('Name', '=ThisItem.n'),
        gallery('Inner', { Items: '=ThisItem.kids' }, [label('Kid', '=ThisItem.k')]),
      ]),
    ],
  });
  const [entry, ...others] = app.snapshot().unsupported;
  assert.deepEqual([entry.name, others], ['Inner', []]);
  assert.match(entry.reason, /gallery inside a gallery is not hosted/);
  assert.equal(app.find('Outer').items[0].controls.Name.Text, 'a');
  assert.deepEqual(app.errors, [], 'no formula of the inner gallery fails with an unknown ThisItem');
});

test('a picked date is a date value in every formula', async (t) => {
  const app = await start(t, {
    children: [
      control('Day', DATE, { DefaultDate: '=Date(2026, 1, 2)' }),
      label('Shown', '=Text(Day.SelectedDate, "yyyy-mm-dd")'),
      button('ResetDay', '=Reset(Day)'),
    ],
  });
  await app.input('Day', '2026-03-05');
  assert.equal(app.text('Shown'), '2026-03-05');
  for (const [formula, expected] of [
    ['Day.SelectedDate = Date(2026, 3, 5)', true],
    ['DateDiff(Day.SelectedDate, Date(2026, 3, 10))', 5],
    ['Day.SelectedDate > Date(2026, 3, 4)', true],
    ['Year(Day.SelectedDate) & "-" & Day(Day.SelectedDate)', '2026-5'],
    ['Text(DateAdd(Day.SelectedDate, 1), "yyyy-mm-dd")', '2026-03-06'],
  ])
    assert.equal(await app.evaluate(formula), expected, formula);
  await app.input('Day', '2026-03-05T22:30:00.000Z');
  assert.equal(app.text('Shown'), '2026-03-05');
  await app.input('Day', null);
  assert.equal(await app.evaluate('IsBlank(Day.SelectedDate)'), true);
  await app.select('ResetDay');
  assert.equal(app.text('Shown'), '2026-01-02');
  assert.deepEqual(app.errors, []);
  for (const value of ['2026-02-31', 'no date'])
    await assert.rejects(app.input('Day', value), /The date is not valid/, value);
});

test('a picked date is saved as the picked day and filters a table by it', async (t) => {
  const id = (n) => `77777777-7777-4777-8777-7777777777${n}`;
  const app = await start(t, {
    rows: [
      { fx_widgetid: id('01'), fx_name: 'Alpha', fx_due: '2026-01-02' },
      { fx_widgetid: id('02'), fx_name: 'Beta', fx_due: '2026-03-05' },
    ],
    columns: { fx_due: { dataverseType: 'datetime', behavior: 'dateonly', format: 'date' } },
    children: [
      control('Day', DATE, {}),
      button('Save', '=Patch(Widgets, First(Widgets), {fx_due: Day.SelectedDate})'),
      label('Found', '=Concat(Filter(Widgets, fx_due = Day.SelectedDate), fx_name)'),
    ],
  });
  await app.input('Day', '2026-03-05');
  assert.equal(app.text('Found'), 'Beta');
  await app.select('Save');
  assert.deepEqual(
    app.widgets().map((row) => row.fx_due),
    ['2026-03-05', '2026-03-05'],
  );
  assert.equal(app.text('Found'), 'AlphaBeta');
  assert.deepEqual(app.errors, []);
});

const RANKED = [
  ['01', 'Beta', 2],
  ['02', 'Alpha', 2],
  ['03', 'Gamma', 1],
].map(([n, fx_name, fx_rank]) => ({ fx_widgetid: `77777777-7777-4777-8777-7777777777${n}`, fx_name, fx_rank }));
const startRanked = (t) =>
  start(t, { rows: structuredClone(RANKED), columns: { fx_rank: { dataverseType: 'int' } }, children: [] });

test('a later Sort over a table is the leading order', async (t) => {
  const app = await startRanked(t);
  assert.equal(await app.evaluate('Concat(Sort(Sort(Widgets, fx_name), fx_rank), fx_name, ",")'), 'Gamma,Alpha,Beta');
  assert.equal(
    await app.evaluate('Concat(Sort(Sort(Widgets, fx_name), fx_name, SortOrder.Descending), fx_name, ",")'),
    'Gamma,Beta,Alpha',
  );
  assert.deepEqual(app.errors, []);
});

test('Patch and Remove take the rows of a table source as a table', async (t) => {
  const app = await startRanked(t);
  const names = 'Concat(Sort(Widgets, fx_name), fx_name, ",")';
  await app.evaluate('Patch(Widgets, Filter(Widgets, fx_rank = 2), ForAll(Sequence(2), {fx_rank: 5}))');
  assert.equal(await app.evaluate('Sum(Widgets, fx_rank)'), 11);
  await app.evaluate('Patch(Widgets, Filter(Widgets, fx_rank = 5), Filter(Widgets, fx_rank = 5))');
  assert.equal(await app.evaluate(names), 'Alpha,Beta,Gamma');
  await app.evaluate('Remove(Widgets, Filter(Widgets, fx_rank = 5))');
  assert.equal(await app.evaluate(names), 'Gamma');
  assert.equal(
    await app.evaluate('IfError(Text(Patch(Widgets, First(Widgets), {fx_name: Widgets})), FirstError.Message)'),
    'A column of the record holds a value the data source cannot store.',
  );
  assert.deepEqual(app.errors, []);
});

test('a condition that is the same for every row does not keep a table filter from being delegated', async (t) => {
  const rows = Array.from({ length: 510 }, (_, index) => ({
    fx_widgetid: `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
    fx_name: `W${String(index).padStart(3, '0')}`,
  }));
  const app = await start(t, {
    rows,
    children: [
      control('Search', INPUT, { Default: '=""' }),
      gallery('Rows', { Items: '=Filter(Widgets, IsBlank(Search.Text) || StartsWith(fx_name, Search.Text))' }),
      gallery('Both', { Items: '=Filter(Widgets, !IsBlank(Search.Text) && StartsWith(fx_name, Search.Text))' }),
      // Now() and Today() are not delegable, so this one still stops at the row limit with a warning.
      gallery('Dated', { Items: '=Filter(Widgets, Year(Today()) > 2000 && fx_name <> "none")' }),
    ],
  });
  const counts = async () => [
    await app.evaluate('CountRows(Rows.AllItems)'),
    await app.evaluate('CountRows(Both.AllItems)'),
  ];
  const warned = () =>
    app
      .snapshot()
      .diagnostics.filter((entry) => entry.code === 'POWERFX_DELEGATION')
      .map((entry) => entry.source);
  assert.deepEqual(await counts(), [510, 0], 'an empty search shows every row, past the row limit');
  await app.input('Search', 'W50');
  assert.deepEqual(await counts(), [10, 10], 'rows past the row limit are found');
  assert.deepEqual([...new Set(warned())], ['Dated.Items']);
  assert.deepEqual(app.errors, []);
});

test('a write before a connector call happens once, whatever the formula had already read', async (t) => {
  const app = await start(t, {
    connector: (_body, count) => ({ text: `r${count}` }),
    children: [
      gallery('Rows', { Items: '=Filter(Widgets, fx_name <> "none")' }),
      button(
        'Add',
        '=Set(before, CountRows(Rows.AllItems)); Patch(Widgets, Defaults(Widgets), {fx_name: "New"}); Set(first, Svc.Echo({a: 1}).text); Set(after, CountRows(Rows.AllItems)); Set(second, Svc.Echo({a: 2}).text)',
      ),
      button(
        'Read',
        '=Set(before, CountRows(Rows.AllItems)); Set(one, LookUp(Widgets, fx_name = "Beta").fx_name); Set(first, Svc.Echo({a: 3}).text)',
      ),
    ],
  });
  await app.select('Add');
  assert.deepEqual(app.errors, []);
  assert.deepEqual(app.snapshot().variables, { before: 2, first: 'r1', after: 3, second: 'r2' });
  assert.equal(app.widgets().length, 3);
  assert.deepEqual(app.calls.length, 2);
  await app.select('Read');
  assert.deepEqual(app.errors, []);
  assert.equal(app.snapshot().variables.one, 'Beta');
  assert.equal(app.snapshot().variables.before, 3);
  assert.equal(app.snapshot().variables.first, 'r3');
});

test('a connector answer in a property is asked again when its input changed, and only then', async (t) => {
  const app = await start(t, {
    app: { OnStart: '=ClearCollect(items, {A: 1})' },
    connector: ({ n, w }) => ({ text: n === undefined ? `w=${w}` : `n=${n}` }),
    children: [
      label('Count', '=Svc.Get({n: CountRows(items)}).text'),
      label('Rows', '=Svc.Get({w: CountRows(Widgets)}).text'),
      button('More', '=Collect(items, {A: 2})'),
      button('Add', '=Patch(Widgets, Defaults(Widgets), {fx_name: "New"})'),
      button('Other', '=Set(unrelated, 1)'),
      button('Again', '=Refresh(Widgets)'),
    ],
  });
  assert.deepEqual([app.text('Count'), app.text('Rows')], ['n=1', 'w=2']);
  await app.select('More');
  assert.equal(app.text('Count'), 'n=2');
  await app.select('Add');
  assert.equal(app.text('Rows'), 'w=3', 'a write to the table invalidates the answer');
  const asked = app.calls.length;
  await app.select('Other');
  assert.equal(app.calls.length, asked, 'an unrelated change asks nothing');
  app.widgets().push({ fx_widgetid: '77777777-7777-4777-8777-777777777799', fx_name: 'Elsewhere' });
  await app.select('Again');
  assert.equal(app.text('Rows'), 'w=4', 'Refresh reads the table again');
  assert.deepEqual(app.errors, []);
});

test('a connector answer in a gallery row is asked again when its record was changed', async (t) => {
  const app = await start(t, {
    connector: ({ n }) => ({ text: `<${n}>` }),
    children: [
      gallery('Rows', { Items: '=Widgets' }, [label('Answer', '=Svc.Get({n: ThisItem.fx_name}).text')]),
      button('Rename', '=Patch(Widgets, First(Widgets), {fx_name: "Renamed"})'),
    ],
  });
  const answers = () => app.find('Rows').items.map((row) => row.controls.Answer.Text);
  assert.deepEqual(answers(), ['<Alpha>', '<Beta>']);
  await app.select('Rename');
  assert.deepEqual(answers(), ['<Renamed>', '<Beta>']);
  assert.deepEqual(app.errors, []);
});

test('named formulas may carry comments anywhere', async (t) => {
  const formulas = `=// Theme; first = 0
fxA = 1;
/* a comment; with = and "quotes" and it's */ fxB = fxA + 1;
fxC = 3; // trailing; note = x
fxD /* between */ = "// text";
'fx E' = {a: 5 /* five */, b: 6}; // last`;
  const app = await start(t, {
    app: { Formulas: formulas },
    children: [label('All', `=fxA & fxB & fxC & fxD & 'fx E'.a & 'fx E'.b`)],
  });
  assert.equal(app.text('All'), '123// text56');
  assert.deepEqual(app.errors, []);
});

test('a long session keeps the latest notifications and still reports each new error', async (t) => {
  const app = await start(t, {
    children: [button('Tell', '=Set(n, n + 1); Notify("note " & n)'), button('Bad', '=1 +')],
  });
  for (let index = 0; index < 230; index++) await app.select('Tell');
  const { notifications } = app.snapshot();
  assert.equal(notifications.length, 200);
  assert.equal(notifications.at(-1).message, 'note 230');
  assert.equal(new Set(notifications.map((entry) => entry.id)).size, 200);
  for (let index = 0; index < 205; index++) await app.select('Bad');
  assert.equal(app.errors.length >= 205, true, `each failing action reports its error, got ${app.errors.length}`);
});

// @test-kind contract: gallery edit tokens resolve a moved record and reject stale or foreign records before mutation
test('text and input with a gallery item token follow only that record', async (t) => {
  const app = await start(t, {
    app: { OnStart: ITEMS },
    children: [rowGallery(), gallery('Other', { Items: '=items' }), button('Rebuild', ITEMS)],
  });
  const { itemToken } = app.find('Rows').items[1];
  assert.equal(typeof itemToken, 'string');
  const edit = { action: 'text', control: 'Note', item: 1, itemToken, value: 'typed' };
  await assert.rejects(app.instance.act({ ...edit, itemToken: app.find('Other').items[1].itemToken }), {
    code: 'CanvasItemNotFound',
  });
  await assert.rejects(app.instance.act({ ...edit, itemToken: null }), { code: 'CanvasActionInvalid' });
  assert.equal(await app.evaluate(notes), 'a,b,c');
  await app.select('Drop', 0);
  assert.equal(app.find('Rows').items[0].itemToken, itemToken);
  await app.instance.act(edit);
  assert.equal(await app.evaluate(notes), 'typed,c');
  await app.select('Drop', 1);
  await app.instance.act({ ...edit, action: 'input', value: 'committed' });
  assert.equal(await app.evaluate(notes), 'committed');
  await app.select('Rebuild');
  await assert.rejects(app.instance.act(edit), { code: 'CanvasItemNotFound' });
  assert.equal(await app.evaluate(notes), 'a,b,c');
});
