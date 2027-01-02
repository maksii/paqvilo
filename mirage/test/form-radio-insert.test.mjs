// @test-kind observation: radio lists of a basic form in Insert mode, recorded twice on a standard and an enhanced site, 2027-01-01 (untouched, chosen and required-empty cases), with the server answers of both sites, two runs each, as the source of the markup; restated on an invented table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { COLUMNS, REQUIRED_COLUMNS, radioInsertSite } from './support/radio-insert-site.mjs';

/** One radio cell as both sites answer it: the versions differ only in two class names. */
function expectedCell(column, { info, hidden }) {
  const { name, label, kind, options, checked, required } = column;
  const two = kind === 'boolean-radio';
  const radios = options.map(([value, text]) => {
    const id = `${name}_${two ? value : value - 1}`;
    const mark = value === checked ? ' checked="checked"' : '';
    return `<input id="${id}" type="radio" name="${name}" value="${value}"${mark}><label for="${id}"><span class='${hidden}'>${label} </span>${text}</label>`;
  });
  const attributes = [
    `id="${name}"`,
    `class="${kind} "`,
    ...(two ? [] : ['role="presentation"']),
    'onchange="setIsDirty(this.id);"',
    ...(required ? ['data-required="true"', `aria-invalid="${two}"`] : []),
    ...(required && !two ? ['title="Please select an item in this list"'] : []),
  ].join(' ');
  const validator = required ? `<span id="RequiredFieldValidator${name}" style="display:none;">*</span>` : '';
  return `<td colspan="1" rowspan="1" class="clearfix cell ${two ? 'boolean-radio' : 'picklist'}-cell"><div class="${info}${required ? ' required' : ''}"><label id="${name}_label" class="field-label">${label}</label><div class="validators">${validator}</div></div><div class="control" data-logical-name="${name}"><span ${attributes}>${radios.join(kind === 'picklist vertical' ? '<br>' : '')}</span></div></td>`;
}

const LEVELS = [
  [1, 'Low'],
  [2, 'Middle'],
  [3, 'High'],
];
const YES_NO = [
  [0, 'No'],
  [1, 'Yes'],
];
const vertical = (name, label, extra) => ({ name, label, kind: 'picklist vertical', options: LEVELS, ...extra });
const twoOption = (name, label, checked, extra) => ({
  name,
  label,
  kind: 'boolean-radio',
  options: YES_NO,
  checked,
  ...extra,
});
const OPTIONAL_CELLS = [
  vertical('x_priority', 'Priority'),
  vertical('x_impact', 'Impact', { checked: 2 }),
  { name: 'x_channel', label: 'Channel', kind: 'picklist horizontal', options: LEVELS },
  twoOption('x_urgent', 'Urgent', 0),
  twoOption('x_express', 'Express', 1),
  twoOption('x_billable', 'Billable', 0),
];
const REQUIRED_CELLS = [
  vertical('x_reason', 'Reason', { required: true }),
  vertical('x_queue', 'Queue', { required: true, checked: 2 }),
  twoOption('x_confirmed', 'Confirmed', 0, { required: true }),
];

/** The cells of the served page, with each control name shortened to its column. */
const radioCells = async (t, bootstrap5, columns) => {
  const { app } = await radioInsertSite(t, { bootstrap5, columns });
  const html = await (await fetch(app.url + '/')).text();
  const cells =
    /<td colspan="1" rowspan="1" class="clearfix cell (?:picklist|boolean-radio)-cell">.*?<\/span><\/div><\/td>/gs;
  return [...html.matchAll(cells)].map(([cell]) => cell.replace(/name="[^"]*\$/g, 'name="'));
};

for (const version of [
  { title: 'Bootstrap 3', bootstrap5: false, info: 'info', hidden: 'sr-only' },
  { title: 'Bootstrap 5', bootstrap5: true, info: 'table-info', hidden: 'visually-hidden' },
]) {
  test(`${version.title}: the server answer of radio lists, with and without a value`, async (t) => {
    assert.deepEqual(
      await radioCells(t, version.bootstrap5, COLUMNS),
      OPTIONAL_CELLS.map((column) => expectedCell(column, version)),
    );
  });

  test(`${version.title}: the server answer of required radio lists`, async (t) => {
    assert.deepEqual(
      await radioCells(t, version.bootstrap5, REQUIRED_COLUMNS),
      REQUIRED_CELLS.map((column) => expectedCell(column, version)),
    );
  });
}
