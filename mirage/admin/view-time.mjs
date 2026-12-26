// `#time` view module: the server's time and the dates of records from /__sim/api/time. Every change can be looked at first
// (dry run). DOM-free at module scope; the runtime checks each request and words its own refusals.
import * as kit from './ui-kit.mjs';
import { HELP } from './help-content.mjs';
import { viewCommon } from './view-common.mjs';

const ID = 'time';
const { e, list, heading, panel, fieldHelp, renderCurrent, pending } = viewCommon({
  id: ID,
  label: 'Time',
  kit,
  help: HELP,
});
const SOURCES = {
  default: 'The time of this computer',
  setting: 'The setting time',
  state: 'Changed here or by a command; kept with the state',
  caller: 'A clock of the program that started the runtime',
};
const STEPS = ['+1h', '+1d', '+1mo', '+1y'];
const count = (number, word) => `${number} ${word}${number === 1 ? '' : 's'}`;

/** What the page header says while the time is moved, or null. */
export function movedTimeText(status) {
  if (!status?.moved) return null;
  return `Server time ${status.server.slice(0, 16).replace('T', ' ')} UTC${status.frozen ? ', frozen' : ''}`;
}

const button = (label, attributes, kind = '') =>
  `<button type="submit" class="ui-button ui-small${kind}" ${attributes}>${e(label)}</button>`;
const action = (label, request) =>
  `<button type="button" class="ui-button ui-small" data-time-action="${e(JSON.stringify(request))}">${e(label)}</button>`;
const APPLIES = { start: 'moved at each start', seed: 'moved once when stored', never: 'not moved' };
const asOfText = ({ date, apply }) => `${date}, ${APPLIES[apply] ?? apply}`;
/** The two buttons of a form: look first, then change. */
const formButtons = (label) =>
  `<p>${button('Preview', 'data-time-preview')} ${button(label, 'data-time-apply', ' ui-primary')}</p>`;

function input(ctx, form, name, label, attributes = '') {
  const id = `time-${form}-${name}`,
    help = fieldHelp(ctx, id, `${ID}.${form}`, name);
  return `<div><label for="${id}">${e(label)}</label><input id="${id}" name="${name}" ${attributes} aria-describedby="${id}-help">${help}</div>`;
}
const checkbox = (form, name, label, checked = false) =>
  `<div><label class="checkbox-label"><input id="time-${form}-${name}" name="${name}" type="checkbox"${checked ? ' checked' : ''}> ${e(label)}</label></div>`;

function timeRow({ tables = [] }) {
  return tables.flatMap(({ table, rows, columns }) => columns.map((column) => ({ table, rows, ...column })));
}

/** What a change did, or would do. */
function outcome(ctx, answer) {
  if (!answer) return '';
  const { status, change } = answer;
  const facts = [
    ['Server time', `${e(change.previous)} → ${e(change.server)}`],
    ...(change.due
      ? [
          [
            'Due until then (of a recurrence only the next time)',
            e(change.due.map(({ name, at }) => `${name} (${at})`).join(', ') || 'nothing'),
          ],
        ]
      : []),
    ...(change.ran === undefined ? [] : [['Tasks run', e(change.ran)]]),
    ...(change.skipped?.length ? [['More were due than allowed, skipped', e(change.skipped.join(', '))]] : []),
    ...(change.records
      ? [['Records', e(`${count(change.records.values, 'value')} in ${count(change.records.rows, 'record')}`)]]
      : []),
    ...(change.records?.never ? [['Left as is', e(`${count(change.records.never, 'date')} of 9999-12-31`)]] : []),
    ...(change.again
      ? [
          [
            'Situation applied again',
            e(`${count(change.again.values, 'value')} in ${count(change.again.rows, 'record')}`),
          ],
        ]
      : []),
  ];
  const span = (values) => `${e(values.before)} → ${e(values.after)}`;
  const tables = change.records?.tables?.length
    ? list(
        ctx,
        'time-effect',
        timeRow(change.records),
        [
          { label: 'Table', render: (item) => `<code>${e(item.table)}</code>` },
          { label: 'Column', render: (item) => `<code>${e(item.name)}</code>` },
          { label: 'Values', render: (item) => e(item.values) },
          { label: 'Oldest', render: (item) => span(item.oldest) },
          { label: 'Newest', render: (item) => span(item.newest) },
        ],
        'No value changes.',
        'Changed dates',
      )
    : '';
  const title = change.dryRun ? 'Preview: nothing changed' : `Done. The server time is ${status.server}`;
  return `<section class="panel" data-time-outcome role="status"><h2>${e(title)}</h2>${kit.kv(facts)}${tables}</section>`;
}

const RECORD_KINDS = [
  ['shift', 'Shift by a duration'],
  ['newest', 'Newest record at a time, the others keep their distance'],
  ['at', 'Every chosen record at one time'],
  ['spread', 'Spread over a window'],
];
const words = (text) =>
  String(text ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
const defined = (entries) =>
  Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined && value !== '' && value?.length !== 0),
  );

/** The record move of the form's fields, as POST /_sim/api/time takes it. */
function recordMove({ kind, table, filter, ids, columns, exclude, value, column, history, keep }) {
  const text = String(value ?? '').trim();
  // "10m" is an age; anything else is a time.
  const landing = /^\d[\da-z]*[a-z]$/i.test(text) || /^P/i.test(text) ? { ago: text } : { at: text };
  const [from, to] = text.split(/\sto\s/i).map((part) => part.trim());
  const placed = {
    shift: () => text,
    newest: () => ({ column, ...landing }),
    at: () => ({ column, ...landing, ...(keep ? { keep: true } : {}) }),
    spread: () => ({ ...(to ? { from, to } : { last: text }), ...(column ? { column } : {}) }),
  }[kind]();
  return {
    ...defined({
      tables: words(table),
      ids: words(ids),
      filter: filter?.trim(),
      columns: words(columns),
      exclude: words(exclude),
    }),
    ...(history ? {} : { history: false }),
    [kind]: placed,
  };
}

const REQUESTS = {
  set: ({ at, frozen }) => ({ action: 'set', at, ...(frozen ? { frozen: true } : {}) }),
  advance: ({ by, runs }) => ({ action: 'advance', by, ...(runs ? { maxRuns: Number(runs) } : {}) }),
  situation: ({ situation }) => ({ action: 'apply', situation }),
  records: (fields) => ({ action: 'records', moves: [recordMove(fields)], ...defined({ label: fields.label }) }),
};

function serverPanel(ctx, status) {
  if (!status.controlled)
    return kit.notice(
      'The program that started this runtime gave it a clock of its own, so its time cannot be changed here.',
      'info',
    );
  return (
    `<p>${STEPS.map((by) => action(by, { action: 'shift', by })).join(' ')} ${
      status.frozen ? action('Let it run', { action: 'resume' }) : action('Freeze', { action: 'freeze' })
    }</p>` +
    `<form id="time-set-form" class="form-grid" data-time-form="set">${input(ctx, 'set', 'at', 'Server time', 'required placeholder="2026-12-31T22:00:00Z"')}${checkbox('set', 'frozen', 'Freeze it there', status.frozen)}${formButtons('Set the time')}</form>` +
    `<h3>Let time pass</h3><form id="time-advance-form" class="form-grid" data-time-form="advance">${input(ctx, 'advance', 'by', 'Duration', 'required placeholder="2h"')}${input(ctx, 'advance', 'runs', 'Most runs of one recurrence', 'type="number" min="0" max="10000" placeholder="100"')}${formButtons('Advance')}</form>`
  );
}

function situationPanel(ctx, status) {
  if (!status.situations.length) return '';
  const options = status.situations
    .map((name) => `<option${name === status.situation ? ' selected' : ''}>${e(name)}</option>`)
    .join('');
  return panel(
    ctx,
    'situation',
    'Situations',
    status.situation ? `${status.situation} is applied` : count(status.situations.length, 'situation'),
    `<form id="time-situation-form" class="form-grid" data-time-form="situation"><div><label for="time-situation-name">Situation</label><select id="time-situation-name" name="situation">${options}</select></div>${formButtons('Apply')}</form>`,
    true,
  );
}

function recordsPanel(ctx) {
  const kinds = RECORD_KINDS.map(([kind, label]) => `<option value="${kind}">${e(label)}</option>`).join('');
  return (
    `<form id="time-records-form" class="form-grid" data-time-form="records"><div><label for="time-records-kind">Move</label><select id="time-records-kind" name="kind">${kinds}</select></div>` +
    input(ctx, 'records', 'value', 'Duration, time or window', 'required placeholder="+3d"') +
    input(ctx, 'records', 'table', 'Tables', 'placeholder="x_request"') +
    input(ctx, 'records', 'column', 'Column that is placed', 'placeholder="createdon"') +
    input(ctx, 'records', 'filter', 'Filter', 'placeholder="statecode eq 0"') +
    input(ctx, 'records', 'ids', 'Record IDs') +
    input(ctx, 'records', 'columns', 'Move only these columns') +
    input(ctx, 'records', 'exclude', 'Leave these columns') +
    input(ctx, 'records', 'label', 'Name of this move') +
    checkbox('records', 'history', 'Move audit rows, notes and activities with their record', true) +
    checkbox('records', 'keep', 'Every record at one time: the other dates keep their distance') +
    `${formButtons('Move the dates')}</form>`
  );
}

function movesPanel(ctx, status) {
  const { moves, active } = status.records;
  return panel(
    ctx,
    'moves',
    'Active moves',
    active ? count(active, 'move') : 'none',
    list(
      ctx,
      'time-moves',
      moves,
      [
        { label: 'Move', render: (item) => `<code>${e(item.id)}</code>${item.label ? ' ' + e(item.label) : ''}` },
        { label: 'Made at', render: (item) => e(item.at) },
        { label: 'Tables', render: (item) => e(item.tables.join(', ')) },
        { label: 'Records', render: (item) => e(item.rows) },
        { label: 'Dates', render: (item) => e(item.values) },
        { label: 'Undo', render: (item) => action(`Undo ${item.id}`, { action: 'undo', id: item.id }) },
      ],
      'No date is moved.',
      'Active moves',
    ) + (active > 1 ? `<p>${action('Undo all', { action: 'undo', all: true })}</p>` : ''),
    active > 0,
  );
}

const fieldsOf = (form) =>
  Object.fromEntries(
    [...form.elements]
      .filter(({ name }) => name)
      .map((control) => [control.name, control.type === 'checkbox' ? control.checked : control.value.trim()]),
  );

async function send(ctx, request) {
  const d = (ctx.data[ID] ??= {});
  d.outcome = await ctx.request('/time', { method: 'POST', body: JSON.stringify(request) });
  if (request.dryRun) return renderCurrent(ctx);
  // Lists, badges and the header all read the time.
  await ctx.refresh();
  ctx.notify(`The server time is ${d.outcome.status.server}.`);
}

export const view = {
  id: ID,
  label: 'Time',
  icon: '◷',
  hosts: ['power-pages', 'standalone'],
  requires: ['/__sim/api/time'],

  async load(ctx) {
    const d = (ctx.data[ID] ??= {});
    d.status = await ctx.request('/time');
  },

  render(ctx) {
    const { status, outcome: last } = ctx.data[ID] ?? {};
    if (!status) return heading(ctx);
    const facts = kit.kv([
      ['Server time', `<code>${e(status.server)}</code> ${status.frozen ? kit.badge('frozen', 'warn') : ''}`],
      ['Distance from the real time', e(status.moved ? status.offset : 'none')],
      ['Comes from', e(SOURCES[status.source] ?? status.source)],
      ['Time zone', e(status.zone)],
      ...(status.tokens === 'real' ? [['Tokens', 'dated with the real time']] : []),
      ...(status.pages === 'server' ? [['Pages', 'the browser reads the server time']] : []),
      ...(status.asOf ? [['Data as of', e(asOfText(status.asOf))]] : []),
      ...(status.asOfPacks ?? []).map((item) => [`Data of ${e(item.pack)} as of`, e(asOfText(item))]),
    ]);
    const changed = status.source === 'state' || status.records.active > 0;
    return (
      heading(ctx) +
      outcome(ctx, last) +
      panel(
        ctx,
        'server',
        'Server time',
        movedTimeText(status) ?? 'the real time',
        facts +
          (changed ? `<p>${action('Back to the settings', { action: 'reset' })}</p>` : '') +
          serverPanel(ctx, status),
        true,
      ) +
      situationPanel(ctx, status) +
      panel(ctx, 'records', 'Dates of records', '', recordsPanel(ctx), true) +
      movesPanel(ctx, status)
    );
  },

  handle(ctx, event) {
    if (event.type === 'click') {
      const made = event.target?.closest?.('[data-time-action]');
      return made ? pending(ctx, made, () => send(ctx, JSON.parse(made.dataset.timeAction))) : false;
    }
    const form = event.type === 'submit' && event.target?.closest?.('[data-time-form]');
    if (!form) return false;
    event.preventDefault();
    const pressed = event.submitter ?? form.querySelector('[data-time-preview]');
    const dryRun = pressed.dataset.timeApply === undefined;
    return pending(ctx, pressed, () =>
      send(ctx, { ...REQUESTS[form.dataset.timeForm](fieldsOf(form)), ...(dryRun ? { dryRun } : {}) }),
    );
  },
};
