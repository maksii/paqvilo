// The right that a fetchxml tag asks for with right:'…': which table permissions its query uses, and what the developer has
// to know about it.
import { grantsRight, opensEveryRow } from './permission-query.mjs';

const OPERATIONS = {
  read: 'read',
  write: 'update',
  create: 'create',
  delete: 'delete',
  append: 'append',
  appendto: 'appendTo',
};
/** The operation of a right, in any case of its letters; an unknown word asks for Read, as no right does. */
export function rightOperation(right) {
  const word = String(right ?? 'read').toLowerCase();
  return Object.hasOwn(OPERATIONS, word) ? OPERATIONS[word] : 'read';
}
const operationsOf = (grant) => Object.values(OPERATIONS).filter((operation) => grantsRight(grant, operation));

const SIGNED_IN_ONLY = 'only a signed-in contact was recorded';
/** Why no recording tells that Create opens the table to a visitor with these permissions, null when one does. */
function unrecordedOpening(holders, { aggregate, grants }) {
  if (holders.some((grant) => operationsOf(grant).length > 1))
    return 'only a permission with Create alone was recorded';
  if (!grants.some((grant) => grantsRight(grant, 'read'))) return 'only a visitor who may read rows too was recorded';
  return aggregate ? 'only a query without aggregate was recorded' : null;
}
/** Why no recording tells what the portal does with this right, null when one does. */
function unrecorded(operation, { signedIn, joins, enhanced, grants, aggregate }) {
  if (!['update', 'create'].includes(operation)) return 'only Read, Write and Create were recorded';
  if (enhanced) return 'enhanced authorization was not recorded';
  if (!signedIn) return SIGNED_IN_ONLY;
  if (joins) return 'only a query of one table was recorded';
  if (grants.some((grant) => grant.scope !== 'contact')) return 'only permissions with Contact scope were recorded';
  const holders = grants.filter((grant) => grantsRight(grant, operation));
  if (operation === 'create') return holders.length ? unrecordedOpening(holders, { aggregate, grants }) : null;
  if (holders.some((grant) => !grantsRight(grant, 'read'))) return 'only a permission with Read and Write was recorded';
  return null;
}
const ignoredRight = (right, table, reason) => ({
  code: 'LIQUID_FETCH_RIGHT_UNRECORDED',
  severity: 'info',
  table,
  message: `A fetchxml tag reads ${table} with right:'${rightOperation(right)}'. What a hosted site does here is not recorded (${reason}), so Mirage returns the rows that the visitor may read.`,
});
const everyRow = (table) => ({
  code: 'LIQUID_FETCH_CREATE_OPENS_TABLE',
  severity: 'warning',
  table,
  message: `A fetchxml tag reads ${table} with right:'create'. For a visitor who may create rows of ${table}, the portal then applies no table permission to the query, so the page can show every row of ${table}, also those that the visitor may not read. Leave the right out, or use right:'read'.`,
});

/**
 * How a query of `table` uses its right. `grants` are all table permissions of the visitor on the table. With `native` (the
 * observed setting native-classic) every right selects its own permissions; otherwise only what was recorded on two sites
 * (2026-12-24, two runs each) does, and any other right reads as Read.
 */
export function fetchRight(right, { table, grants, native, ...query }) {
  const operation = rightOperation(right);
  if (operation === 'read') return { operation };
  const reason = native || !grants.length ? null : unrecorded(operation, { ...query, grants });
  if (reason) return { operation: 'read', findings: [ignoredRight(right, table, reason)] };
  const opens = operation === 'create' && grants.some((grant) => grantsRight(grant, 'create'));
  const readsAll = grants.some((grant) => grantsRight(grant, 'read') && opensEveryRow(grant));
  const opening = query.signedIn ? everyRow(table) : ignoredRight(right, table, SIGNED_IN_ONLY);
  return { operation, unscopedCreate: operation === 'create', findings: opens && !readsAll ? [opening] : [] };
}
