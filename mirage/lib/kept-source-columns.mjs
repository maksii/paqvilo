// Plug-in registrations, connection references and the descriptions of processes are written again from the Solution source at
// each start. A column that a person changed stays until the source says something else of it. For this the row holds what the
// source said last, without the columns that it left empty.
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
const notedRow = (row) =>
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
    const group = TOGETHER.find((columns) => columns.includes(column)) ?? [column];
    if (!group.some(isChanged)) continue;
    if (Object.hasOwn(row, column)) kept[column] = row[column];
    else delete kept[column];
  }
  return { ...kept, ...mark };
}

/** The same for the description alone, of a row whose other columns are always the source's. */
export const withKeptDescription = ({ description = null }, stored) => {
  const kept = withKeptChanges(
    { description },
    stored && { description: stored.description ?? null, [FROM_SOURCE]: stored[FROM_SOURCE] },
  );
  return kept.description === null && !kept[FROM_SOURCE] ? {} : kept;
};
