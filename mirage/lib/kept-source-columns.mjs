// The rows of a Solution source are written again at each start. A column that a person changed stays until the source says
// something else of it. For this Mirage keeps what the source said last, without the columns that it left empty: in the row
// itself for plug-in registrations, connection references and processes, and beside the changes of a person for the
// components of dataverse-source-components.mjs.
import { createHash } from 'node:crypto';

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
/** The `columns` that go together with `column`, itself included. */
export const togetherWith = (column) => TOGETHER.find((columns) => columns.includes(column)) ?? [column];
/** What a source says in its `row`: each column that is not empty, a long text as its hash. */
export const notedRow = (row) =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([, value]) => value != null)
      .map(([column, value]) => [column, noted(value)]),
  );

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
