// Local view of Power Pages server diagnostics. No SDK, ingestion endpoint, external requests or credentials.
import { insightsCategories, validInsightsConnection } from '../../lense/app-insights-settings.mjs';
import { siteSetting } from './redirects.mjs';

const settingsCache = new WeakMap();

// Settings are replaced when a source or an override changes. Retain only the effective categories on the
// originating request so reloading settings never reclassifies earlier requests or a sibling website's traffic.
export function appInsightsAttributes(portal) {
  if (settingsCache.has(portal)) return settingsCache.get(portal);
  const enabled = insightsCategories(siteSetting(portal, 'AppInsights/EnabledTelemetryTypes'));
  const attributes = {};
  if (enabled.length && validInsightsConnection(siteSetting(portal, 'AppInsights/ConnectionString'))) {
    attributes.appInsightsTypes = enabled.join(',');
    attributes.portalId = portal.website?.id ?? portal.website?.adx_websiteid ?? portal.website?.mspp_websiteid;
  }
  settingsCache.set(portal, attributes);
  return attributes;
}

function dependency(span) {
  const { kind, module, operation, attributes } = span;
  if (kind === 'dataverse' || (kind === 'read' && module === 'liquid'))
    return { type: 'Dataverse', name: operation, EntityLogicalName: span.entity };
  if (kind === 'native-service' && module === 'sharepoint') return { type: 'SharePoint', name: operation };
  if (module === 'storage' && ['native-service', 'http-out'].includes(kind))
    return { type: 'Azure Blob', name: operation };
  if (kind === 'flow-run') return { type: 'Power Automate', name: span.name };
  if (kind === 'connector') return { type: 'Connector', name: attributes.operationId ?? operation };
  if (kind === 'http-out' && attributes.client === 'HttpClient') return { type: 'HTTP', name: attributes.method };
  return null;
}

function addLogs(tables, span, row) {
  const source = span.kind === 'server-logic' ? 'ServerLogic' : 'Liquid';
  for (const event of span.events) {
    if (event.type !== 'trace' || (source === 'Liquid' && event.attributes?.source !== 'Liquid')) continue;
    const level = String(event.attributes?.level ?? 'info').toLowerCase();
    const nonErrorLevel = ['warn', 'warning'].includes(level) ? 2 : 1;
    const severityLevel = level === 'error' ? 3 : nonErrorLevel;
    tables.traces.push({
      ...row(
        { Source: source, Message: event.message, LogLevel: ['Verbose', 'Info', 'Warning', 'Error'][severityLevel] },
        event,
      ),
      message: event.message,
      severityLevel,
    });
  }
}

function addAuthEvents(tables, root, row) {
  for (const event of root.events) {
    if (!['signIn', 'signOut'].includes(event.type)) continue;
    tables.customEvents.push({
      ...row({ Action: event.type === 'signIn' ? 'SignIn' : 'logOut', Provider: event.attributes?.provider }, event),
      name: 'PortalAuthenticationEvent',
    });
  }
}

function addException(tables, span, row) {
  const type = span.error.code ?? 'Error';
  const message = span.error.message
    .split(/\r?\n[^\S\r\n]*at\s/, 1)[0]
    .replaceAll(/[\r\n]+/g, ' ')
    .slice(0, 1024);
  tables.exceptions.push({
    ...row({ ExceptionType: type, ErrorMessage: message }),
    type,
    outerMessage: type + ': ' + message,
  });
}

function requestContext(span, hex) {
  const { statusCode, appInsightsTypes, portalId, correlationId, auditId, requestPath } = span.attributes;
  if (span.origin?.host !== 'power-pages' || !appInsightsTypes || !statusCode) return null;
  const method = span.operation?.toUpperCase() ?? 'UNKNOWN';
  return {
    enabled: new Set(appInsightsTypes.split(',')),
    dimensions: {
      PortalId: portalId,
      CorrelationId: correlationId ?? auditId,
      RequestPath: requestPath,
      Method: method,
    },
    operationName: method + ' ' + requestPath,
    requestId: hex(span.spanId, 16),
    operationId: hex(span.traceId, 32),
  };
}

// A server logic collection read has its own timing within the enclosing request.
// Multiple store calls may implement a single operation, so only use an unambiguous
// direct read. Keep the request estimate for older or incomplete traces.
function serverReadTimings(spans) {
  const requests = new Map();
  const reads = new Map();
  for (const span of spans) {
    if (span.async || span.status === 'running') continue;
    if (span.kind === 'server-logic') requests.set(span.spanId, span.parentSpanId);
    if (span.kind !== 'store' && span.kind !== 'dataverse') continue;
    const request = requests.get(span.parentSpanId);
    if (!request) continue;
    const collection = span.kind === 'store' && span.module === 'dataverse' && span.operation === 'retrievemultiple';
    reads.set(request, collection && !reads.has(request) ? span : null);
  }
  return reads;
}

function addRequest(tables, span, row, context, read) {
  const { enabled, dimensions, requestId, operationName } = context;
  const status = span.attributes.statusCode;
  if (enabled.has('Requests'))
    tables.requests.push({
      ...row(),
      id: requestId,
      name: operationName,
      url: dimensions.RequestPath,
      resultCode: String(status),
      duration: span.durationMs,
      success: status < 400,
    });
  if (enabled.has('Dependencies') && /^\/_api\/serverlogics\/[^/]+\/?$/i.test(dimensions.RequestPath)) {
    const type = 'PowerPagesWebApi';
    const name = type + ' ' + dimensions.Method;
    const timing = read ?? span;
    tables.dependencies.push({
      ...row({ RequestName: operationName, Operation: name, ResourceType: type, ResourceName: dimensions.Method }),
      timestamp: timing.startedAt,
      operation_ParentId: requestId,
      type,
      target: type,
      name,
      resultCode: String(status),
      duration: timing.durationMs,
      success: status < 400,
    });
  }
  if (enabled.has('AuthEvents')) addAuthEvents(tables, span, row);
}

function addDependency(tables, span, row, call, enabled) {
  if (!enabled.has('Dependencies')) return;
  const { type, name, ...details } = call;
  const ok = span.status === 'ok';
  const result = type === 'Dataverse' && ok ? '0' : (span.attributes.status ?? span.error?.code ?? span.status);
  tables.dependencies.push({
    ...row({ ...details, RequestName: name }),
    type,
    name,
    duration: span.durationMs,
    success: ok,
    resultCode: String(result),
  });
}

function telemetryRow(span, { dimensions, requestId, operationId, operationName }) {
  return (extra, event) => ({
    timestamp: event ? new Date(Date.parse(span.startedAt) + event.offsetMs).toISOString() : span.startedAt,
    cloud_RoleName: 'PowerPages Data Export',
    cloud_RoleInstance: 'PowerPages Data Export',
    operation_Name: operationName,
    operation_Id: operationId,
    ...(span.kind === 'http' && !event ? {} : { operation_ParentId: requestId }),
    customDimensions: { ...dimensions, ...extra },
  });
}

// Spans are in start order. A joined trace may have multiple requests, including non-portal hosts.
// Stop at service boundaries. A flow's internal steps and a Dataverse plug-in's calls aren't website dependencies.
export function appInsightsTables(spans, hex) {
  const tables = { requests: [], dependencies: [], traces: [], exceptions: [], customEvents: [] };
  const contexts = new Map();
  const reads = serverReadTimings(spans);
  for (const span of spans) {
    const context = span.kind === 'http' ? requestContext(span, hex) : contexts.get(span.parentSpanId);
    if (!context || span.async || span.status === 'running') continue;
    const { enabled } = context;
    const row = telemetryRow(span, context);
    const call = dependency(span);
    if (call) {
      addDependency(tables, span, row, call, enabled);
      continue;
    }
    contexts.set(span.spanId, context);
    if (span.kind === 'http') addRequest(tables, span, row, context, reads.get(span.spanId));
    if (enabled.has('Traces')) addLogs(tables, span, row);
    if (enabled.has('Exceptions') && span.error && ['server-logic', 'render'].includes(span.kind))
      addException(tables, span, row);
  }
  return { localOnly: true, tables };
}
