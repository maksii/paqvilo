// The role privileges that links between rows, and the owner of a row, ask of a Dataverse user. The record pipeline and the local backend service check
// them in a run (dataverse-records.mjs, local-organization-service.mjs), and the list of what a flow needs names them
// (flow-grants.mjs).

const BIND = '@odata.bind';
const OWNER_BIND = `ownerid${BIND}`;

/** Whether a column of a body binds the owner. */
export const isOwnerBind = (column) => column === OWNER_BIND;

/** Whether a column of a body binds a lookup that asks for the privileges of BOUND. The owner asks for neither (recorded). */
export const isLinkBind = (column) => column.endsWith(BIND) && !isOwnerBind(column);

/** What a bind asks: on the table that is written, and on the row that is bound. */
export const BOUND = Object.freeze({ written: 'append', bound: 'appendto' });

/**
 * What another owner asks on a stored row. The owner a row already has asks nothing, and neither does the one of a new row: its
 * Create has to reach a row of that owner. In both cases the new owner has to read the table.
 */
export const OWNER_CHANGE = 'assign';

/** What a related row of a create asks beside Create on its own table: on the row it belongs to, and on its own table. */
export const RELATED = Object.freeze({ parent: 'appendto', child: 'append' });

const ASSOCIATION = { associate: 'appendto', disassociate: 'appendto' };
/**
 * The privileges an operation of a local backend service asks on a row. An association asks what the Web API's $ref routes do;
 * `pair`: the row is one end of a many-to-many link whose table has no privileges of its own.
 */
export const rolePrivileges = (operation, { pair = false } = {}) =>
  pair ? ['append', 'appendto'] : [ASSOCIATION[operation] ?? operation];
