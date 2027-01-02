// The rows of a Solution source are written again at each start. A column that a person changed stays until the source says
// something else of it. For this Mirage keeps what the source said last, without the columns that it left empty: in the row
// itself for plug-in registrations, connection references and processes, and beside the changes of a person for the
// components of dataverse-source-components.mjs.
import { createHash } from 'node:crypto';
import { untrackedMember } from './state-tracking.mjs';

const FROM_SOURCE = '__simSource';
// Columns that have a meaning only together: when the source changes one, it writes all of them.
const TOGETHER = [
  ['content', 'version', 'culture', 'publickeytoken'],
  ['sdkmessageid', 'sdkmessagefilterid'],
  ['eventhandler', 'plugintypeid'],
  ['statecode', 'statuscode'],
];
const LONG = 200;

function noted(value) {
  const plain = value?.id ?? value;
  const text = plain !== null && typeof plain === 'object' ? JSON.stringify(plain) : plain;
  return typeof text === 'string' && text.length > LONG
    ? `sha256:${createHash('sha256').update(text).digest('hex')}`
    : text;
}
/** Whether a Solution source wrote the row, which then notes what the source said. */
export const isFromSource = (row) => Boolean(row?.[FROM_SOURCE]);
/** The `columns` that go together with `column`, itself included. */
export const togetherWith = (column) => TOGETHER.find((columns) => columns.includes(column)) ?? [column];
/** What a source says in its `row`: each column that is not empty, a long text as its hash. */
export const notedRow = (row) =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([, value]) => value != null)
      .map(([column, value]) => [column, noted(value)]),
  );

/** Whether a stored row differs from what its source said last. */
export const isChangedSinceSource = (row) =>
  Object.entries(row[FROM_SOURCE] ?? {}).some(([column, said]) => noted(row[column]) !== said);

/** The `row` that the source defines, with the columns that a person changed in the `stored` row of an earlier start. */
export function withKeptChanges(row, stored) {
  const now = notedRow(row);
  const mark = Object.keys(now).length ? { [FROM_SOURCE]: now } : {};
  if (!stored) return { ...row, ...mark };
  const { [FROM_SOURCE]: last = {}, ...kept } = stored;
  const isChanged = (column) => last[column] !== now[column];
  for (const column of new Set([...Object.keys(last), ...Object.keys(row)])) {
    if (!togetherWith(column).some(isChanged)) continue;
    if (Object.hasOwn(row, column)) kept[column] = row[column];
    else delete kept[column];
  }
  return { ...kept, ...mark };
}

const bareId = (id) => String(id ?? '').replace(/[{}\s]/g, '').toLowerCase(); // prettier-ignore
/** The key of a process beside the changes of the other components of a source; null there says that a person deleted it. */
export const processKey = (id) => `workflow/${bareId(id)}`;
/** Whether a person deleted the process `id` of a source. A row that an import or a request brought back counts again. */
export const isDeletedProcess = (state, id) =>
  untrackedMember(state.dataverse, 'sourceSolutionComponents')?.overlays?.[processKey(id)] === null &&
  !(state.tables?.workflow ?? []).some((row) => bareId(row.workflowid) === bareId(id));
