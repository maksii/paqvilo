// Built-in data operations of the flow interpreter (flow-runtime.mjs) and the pack `flowActions` seam.
// Each FLOW_ACTIONS entry is (action, ctx) => outputs, run synchronously with
//   ctx = { name, resolve(value), resolveItem(expression), each(values, fn), maxIterations, validate(value, schema, name) }.
// Native definitions: https://learn.microsoft.com/azure/logic-apps/logic-apps-workflow-actions-triggers#action-types-list
// (ParseJson, Select, Query, Join, Table) and https://learn.microsoft.com/azure/logic-apps/logic-apps-perform-data-operations.
// A pack `flowActions` export maps an action type to async (request: { type, inputs }, context) => outputs; the inputs are
// resolved, the call is journalled like a connector action, and an outputs.statusCode of 400 or above fails the action.
// Pack actions are a contract seam: the interpreter does not know their native semantics.
import { DataError } from './data-error.mjs';
import { parseExactJson, stringifyExactJson, isExactNumeric } from './exact-numeric.mjs';
import { schemaErrors } from './flow-input-schema.mjs';
import { columnsFailure, fromFailure, joinFailure } from './flow-template-errors.mjs';
import { htmlEncode } from './liquid-dotnet.mjs';
import { registerPackExport } from './pack-exports.mjs';

const fail = (message, status = 400, code = 'LocalFlowExpression') => {
  throw new DataError(message, status, code);
};
const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const flowValueText = (value) => {
  if (value == null) return '';
  if (isExactNumeric(value)) return value.value;
  if (typeof value === 'string') return value;
  return stringifyExactJson(value);
};
/** The items that a list may have in a run, when its host sets no other limit. */
export const LOCAL_ITERATIONS = 100;
/** Refuses a list of more items than the action `type` goes through locally. */
export function assertIterations(type, length, limit) {
  if (length <= limit) return;
  const message =
    type === 'Foreach'
      ? 'Foreach requires an array within the iteration limit.'
      : `${type} 'from' exceeds the local iteration limit.`;
  fail(message, 501, 'LocalFlowUnsupported');
}
const array = (value, ctx, type) => {
  if (!Array.isArray(value)) {
    if (type === 'Join') throw joinFailure(ctx.name, value);
    if (type === 'Query') fail("Query requires a 'from' array.");
    throw fromFailure(type.toLowerCase(), value);
  }
  assertIterations(type, value.length, ctx.maxIterations);
  return value;
};
// ---- The tables of a Table action (recorded 2026-12-24, two runs). A yes/no value is recorded for CSV; HTML writes it the same.
const cellText = (value) => {
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return flowValueText(value);
};
const csvCell = (value) => {
  const text = cellText(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
};
// A row without columns, as for an empty array, writes nothing.
const csvTable = (headers, rows) =>
  headers.length ? [headers, ...rows].map((row) => row.map(csvCell).join(',') + '\r\n').join('') : '';
const htmlRow = (tag, cells) =>
  '<tr>' + cells.map((cell) => `<${tag}>${htmlEncode(cellText(cell))}</${tag}>`).join('') + '</tr>';
const htmlTable = (headers, rows) =>
  '<table>' +
  (headers.length ? '<thead>' + htmlRow('th', headers) + '</thead>' : '') +
  '<tbody>' +
  rows.map((row) => htmlRow('td', row)).join('') +
  '</tbody></table>';
// The header and the rows: of `columns` [{ header, value }], whose value is resolved per item, or of every key of the items in
// the order of its first appearance.
function tableCells(columns, from, ctx) {
  if (columns !== undefined) {
    if (!Array.isArray(columns) || columns.some((column) => !isMap(column) || typeof column.header !== 'string'))
      fail("Table 'columns' must be [{ header, value }].");
    return [columns.map(({ header }) => header), ctx.each(from, () => columns.map(({ value }) => ctx.resolve(value)))];
  }
  if (from.some((item) => !isMap(item) || isExactNumeric(item))) throw columnsFailure();
  const keys = [...new Set(from.flatMap((item) => Object.keys(item)))];
  return [keys, from.map((item) => keys.map((key) => (Object.hasOwn(item, key) ? item[key] : null)))];
}

/** The interpreter's own action types (flow-runtime.mjs runs them); the data operations are in FLOW_ACTIONS. */
export const CONTROL_ACTIONS = Object.freeze([
  'Compose',
  'InitializeVariable',
  'SetVariable',
  'IncrementVariable',
  'DecrementVariable',
  'AppendToArrayVariable',
  'AppendToStringVariable',
  'If',
  'Scope',
  'Foreach',
  'Until',
  'Switch',
  'Response',
  'Terminate',
  'Wait',
  'ChangeSet',
]);
// Provider-backed and workflow-language types a pack action type cannot take.
const RESERVED = new Set([
  ...CONTROL_ACTIONS,
  'OpenApiConnection',
  'OpenApiConnectionWebhook',
  'ApiConnection',
  'ApiConnectionWebhook',
  'Http',
  'HttpWebhook',
  'Workflow',
  'Function',
]);

export const FLOW_ACTIONS = Object.freeze({
  // A content that does not match its schema has the errors as its outputs (recorded 2026-12-23).
  ParseJson(action, ctx) {
    const inputs = action.inputs ?? {},
      content = ctx.resolve(inputs.content);
    let body = content;
    if (typeof content === 'string') {
      try {
        body = parseExactJson(content);
      } catch {
        fail('ParseJson content is not valid JSON.', 400, 'InvalidJSON');
      }
    }
    if (inputs.schema !== undefined) {
      if (!isMap(inputs.schema)) fail('ParseJson schema must be a JSON schema object.');
      try {
        ctx.validate(body, inputs.schema, 'content');
      } catch (error) {
        if (error.code === 'LocalFlowUnsupported') throw error;
        throw Object.assign(new DataError('The schema validation failed.', 400, 'ValidationFailed'), {
          actionOutputs: { errors: schemaErrors(error, inputs.schema) },
        });
      }
    }
    return { body };
  },
  Select(action, ctx) {
    const inputs = action.inputs ?? {};
    if (inputs.select === undefined) fail("Select requires a 'select' map or expression.");
    return { body: ctx.each(array(ctx.resolve(inputs.from), ctx, 'Select'), () => ctx.resolveItem(inputs.select)) };
  },
  Query(action, ctx) {
    const inputs = action.inputs ?? {},
      from = array(ctx.resolve(inputs.from), ctx, 'Query');
    const keep = ctx.each(from, () => {
      const test = ctx.resolveItem(inputs.where);
      if (typeof test !== 'boolean') fail("Query 'where' must be a boolean expression.");
      return test;
    });
    return { body: from.filter((_, i) => keep[i]) };
  },
  Join(action, ctx) {
    const inputs = action.inputs ?? {},
      from = array(ctx.resolve(inputs.from), ctx, 'Join'),
      joinWith = ctx.resolve(inputs.joinWith);
    if (typeof joinWith !== 'string') fail("Join requires a 'joinWith' string.");
    return { body: from.map(flowValueText).join(joinWith) };
  },
  Table(action, ctx) {
    const inputs = action.inputs ?? {},
      from = array(ctx.resolve(inputs.from), ctx, 'Table'),
      format = String(inputs.format ?? '').toUpperCase();
    if (!['CSV', 'HTML'].includes(format)) fail("Table 'format' must be CSV or HTML.");
    const [headers, rows] = tableCells(inputs.columns, from, ctx);
    return { body: format === 'CSV' ? csvTable(headers, rows) : htmlTable(headers, rows) };
  },
});

const reserved = (type) => RESERVED.has(type) || Object.hasOwn(FLOW_ACTIONS, type);
/** Pack flowActions entries of every pack: { [actionType]: handler }. A built-in type cannot be replaced. */
export function packFlowActions(packs = []) {
  const result = {};
  for (const pack of packs)
    for (const [type, handler] of Object.entries(pack.flowActions ?? {})) {
      if (reserved(type)) throw new Error(`Data pack ${pack.id}: flowActions.${type} replaces a built-in flow action`);
      if (Object.hasOwn(result, type))
        throw new Error(`Data pack ${pack.id}: flowActions.${type} is declared by more than one pack`);
      result[type] = handler;
    }
  return result;
}

registerPackExport('flowActions', {
  check(value, packId) {
    if (!isMap(value)) throw new Error(`Data pack ${packId}: flowActions must map action types to functions`);
    for (const [type, handler] of Object.entries(value))
      if (!/^[A-Za-z]\w{0,99}$/.test(type) || reserved(type) || typeof handler !== 'function')
        throw new Error(`Data pack ${packId}: flowActions.${type} must be a function under a new action type`);
  },
});
