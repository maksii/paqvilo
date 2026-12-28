// Connection shapes shared by the Prism server and every tool host. No DOM and no Node APIs: this module runs in
// Prism's process, in Prism's browser UI and inside a PPTB tool.

export const ENVIRONMENTS = Object.freeze(['local', 'dev', 'test', 'uat', 'prod']);
export const ENVIRONMENT_LABELS = Object.freeze({
  local: 'Local',
  dev: 'Development',
  test: 'Test',
  uat: 'UAT',
  prod: 'Production',
  unknown: 'Unknown',
});
const FROM_PPTB = Object.freeze({ Dev: 'dev', Test: 'test', UAT: 'uat', Production: 'prod' });

/**
 * What a tool view may know about a connection: identity, address and environment, never a credential. `refract`
 * names the Refract connection profile that a session binds to in the current host.
 */
export function toolConnection(connection) {
  if (!connection) return null;
  return {
    id: connection.id,
    name: connection.name,
    url: connection.url,
    kind: connection.kind ?? 'dataverse',
    environment: ENVIRONMENTS.includes(connection.environment) ? connection.environment : 'unknown',
    color: connection.color ?? null,
    refractConnectionId: connection.refract?.connectionId ?? connection.refractConnectionId ?? null,
  };
}

export const toolConnections = (connections) => connections.map((connection) => toolConnection(connection));

/** A PPTB tool-safe connection as the tool connection a Prism view expects; Refract binding is resolved separately. */
export function fromPptbConnection(connection) {
  if (!connection) return null;
  let url;
  try {
    url = new URL(connection.url).origin;
  } catch {
    return null;
  }
  return {
    id: connection.id,
    name: connection.name,
    url,
    kind: connection.category === 'Mirage' ? 'mirage' : 'dataverse',
    environment: FROM_PPTB[connection.environment] ?? 'unknown',
    color: connection.environmentColor ?? null,
    refractConnectionId: null,
  };
}

/** True when a write to this connection deserves an explicit confirmation. */
export const isProtected = (connection) => ['prod', 'unknown'].includes(toolConnection(connection)?.environment);
