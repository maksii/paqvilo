// Checks of a batch before any of its statements runs, as the endpoint refuses the whole batch for them: unknown functions
// and tables, the number of a function's arguments, and derived tables whose columns have no name or one name twice. An
// empty table or a branch of IF that does not run therefore hides none of them.
import { scalarFunction } from './dataverse-tds-sql-functions.mjs';
import { fail } from './dataverse-tds-refusals.mjs';
import { placedText, queryNames, sourceNames, TABLE_FUNCTIONS, tableOf } from './dataverse-tds-sql-sources.mjs';
import { WINDOW_FUNCTIONS } from './dataverse-tds-sql-window.mjs';

const lower = (value) => String(value).toLowerCase();

/**
 * Checks the statements of one batch and returns its table variables. known: the names the evaluator answers itself
 * (aggregates, window functions, CONTAINS). variableTable(statement) -> the table of a DECLARE @t TABLE.
 */
export function checkBatch(statements, st, { known, variableTable }) {
  const scope = { ...st, tableVariables: new Map() };
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (node.kind === 'Expr') checkIsNullAlias(node);
    if (node.type === 'FunctionCall') checkFunction(node, known);
    if (node.type === 'TableRef') tableOf(node, scope);
    if (node.type === 'TableFunction') checkTableFunction(node);
    if (node.type === 'DeclareTable') declareTable(scope, node, variableTable(node));
    Object.values(node).forEach(visit);
    if (node.type === 'Derived') checkDerivedNames(queryNames(node.query, scope), node.alias);
    if (node.type === 'Unpivot') checkDerivedNames(sourceNames(node, scope), node.alias);
  };
  statements.forEach(visit);
  return scope.tableVariables;
}

function declareTable({ tableVariables }, { name }, table) {
  if (tableVariables.has(lower(name)))
    fail(
      134,
      `The variable name '${name}' has already been declared. Variable names must be unique within a query batch or stored procedure.`,
    );
  tableVariables.set(lower(name), table);
}

function checkFunction(node, known) {
  if (WINDOW_FUNCTIONS.has(node.name.toUpperCase()) && !node.over)
    fail(10753, `The function '${node.name.toUpperCase()}' must have an OVER clause.`);
  if (node.schema === undefined && known.has(node.name.toUpperCase())) return;
  checkChecksum(node);
  try {
    scalarFunction(
      node.schema === undefined ? node.name : `${node.schema}.${node.name}`,
      node.star ? 1 : node.args.length,
    );
  } catch (error) {
    if (error.number !== 195) throw error;
    fail(195, error.message, placedText(`Unsupported sql function ${node.name}.`, node));
  }
}

// A checksum takes no bare NULL. BINARY_CHECKSUM is recorded with it as the only argument.
function checkChecksum({ name, args }) {
  if (!['CHECKSUM', 'BINARY_CHECKSUM'].includes(name.toUpperCase())) return;
  const index = args.findIndex((arg) => arg.type === 'Literal' && arg.kind === 'null');
  if (index < 0) return;
  if (name.toUpperCase() === 'BINARY_CHECKSUM')
    fail(8184, 'Error in binarychecksum. There are no comparable columns in the binarychecksum input.');
  fail(8116, `Argument data type NULL is invalid for argument ${index + 1} of checksum function.`);
}

// ISNULL with a wrong number of arguments and an alias after AS answers a second error, for the keyword (recorded; LEFT
// answers one).
function checkIsNullAlias({ expr, aliasKeyword }) {
  if (!aliasKeyword || expr.type !== 'FunctionCall' || expr.name.toUpperCase() !== 'ISNULL') return;
  try {
    scalarFunction(expr.name, expr.args.length);
  } catch (error) {
    fail(error.number, error.message, `${error.message}\r\nIncorrect syntax near the keyword 'AS'.`);
  }
}

function checkTableFunction({ name, args }) {
  const expected = TABLE_FUNCTIONS.get(name).args;
  if (args.length !== expected) fail(174, `The ${lower(name)} function requires ${expected} argument(s).`);
}

function checkDerivedNames(names, alias) {
  const seen = new Set();
  for (const [i, name] of names.entries()) {
    if (name === '') fail(8155, `No column name was specified for column ${i + 1} of '${alias}'.`);
    if (seen.has(lower(name))) fail(8156, `The column '${name}' was specified multiple times for '${alias}'.`);
    seen.add(lower(name));
  }
}
