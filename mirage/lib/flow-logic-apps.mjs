// Azure Logic Apps managed actions, not triggers. The static connection alias selects an explicitly
// registered local pack operation. No evaluation of Azure connection IDs, authentication or host URLs.
// https://learn.microsoft.com/azure/logic-apps/logic-apps-workflow-actions-triggers#apiconnection-action
// https://learn.microsoft.com/troubleshoot/azure/logic-apps/troubleshoot-connector-configuration-permission-failures
import { DataError } from './data-error.mjs';

const allowed = new Set(['host', 'method', 'path', 'body', 'queries', 'retryPolicy']);
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const consumption = /^@parameters\('\$connections'\)\['([\w.-]{1,240})'\]\['connectionId'\]$/;
function aliasOf(host) {
  const connection = host?.connection;
  if (!connection || Object.keys(host).length !== 1 || Object.keys(connection).length !== 1) return null;
  if (typeof connection.name === 'string') return consumption.exec(connection.name)?.[1];
  const alias = connection.referenceName;
  return typeof alias === 'string' && /^[\w.-]{1,240}$/.test(alias) ? alias : null;
}
const relative = (path) =>
  typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && !path.includes('\\');

export function logicAppsCall(inputs) {
  const alias = aliasOf(inputs?.host);
  if (!alias || Object.keys(inputs).some((key) => !allowed.has(key))) return null;
  const operationId = typeof inputs.method === 'string' ? inputs.method.toUpperCase() : '';
  const expression = typeof inputs.path === 'string' && inputs.path.startsWith('@') && !inputs.path.startsWith('@@');
  if (!methods.has(operationId) || !(relative(inputs.path) || expression)) return null;
  return { connectorId: 'logicapps.' + alias, operationId, connectionName: null };
}

export function logicAppsInputs(inputs) {
  const result = {};
  for (const field of ['path', 'queries', 'body', 'retryPolicy']) {
    if (inputs && Object.hasOwn(inputs, field)) result[field] = inputs[field];
  }
  return result;
}

export function logicAppsParameters(inputs, connection) {
  if (!connection.provider?.startsWith('pack:'))
    throw new DataError('ApiConnection requires a local pack connector.', 501, 'LocalFlowUnsupported');
  if (!relative(inputs.path) || /[?#\r\n]/.test(inputs.path))
    throw new DataError('ApiConnection requires a relative path without a query or fragment.', 400, 'InvalidRequest');
  if (
    Object.hasOwn(inputs, 'queries') &&
    (!inputs.queries || typeof inputs.queries !== 'object' || Array.isArray(inputs.queries))
  )
    throw new DataError('ApiConnection queries must be an object.', 400, 'InvalidRequest');
  return inputs;
}
