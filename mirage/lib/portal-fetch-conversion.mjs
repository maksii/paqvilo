import { DataError } from './data-error.mjs';
import { dataverseFetchOperator, HIERARCHY_OPERATORS, UNSUPPORTED_FETCH_OPERATORS } from './dataverse-conditions.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { assertNativeFetchXml, nativeFetchSchema } from './fetchxml-native.mjs';

// The portal converts an authored FetchXML query to a query expression itself, before its column checks: a fault of that
// conversion (an unknown condition operator, a literal the column's type does not read, descending="yes", an
// aggregate attribute without alias, between with one value, a date that does not parse) fails the portal with 500
// 9004010A, also for a column the site does not list (dec17-portal r6-spare-fetch-a-1797654827444 and
// r6-spare-fetch-b-1797654899301, every fetchxml-portal-* case but next-x-days-zero and the paging cookie). A fault
// Dataverse finds when it runs the query the portal sends on (a paging cookie that does not parse or does not match the
// order: 400 9004010D cdscode 0x80040201 and 0x80041129 in the same runs) comes after the portal's column checks. An
// unknown column fails the portal's column check the same way (webapi-handler.mjs unreadableFetch).

const knownOperator = (operator) =>
  operator === 'neq' ||
  dataverseFetchOperator(operator) ||
  UNSUPPORTED_FETCH_OPERATORS.has(operator) ||
  HIERARCHY_OPERATORS.has(operator);

function unknownOperator(node) {
  if (node.name === 'condition' && node.attrs.operator != null && !knownOperator(node.attrs.operator))
    return node.attrs.operator;
  for (const child of node.children ?? []) {
    const found = unknownOperator(child);
    if (found != null) return found;
  }
  return null;
}

// The link types that Dataverse reads inside a filter. Another one fails the portal, also to a table that is not enabled for
// the Web API (recorded live 2026-12-24, two runs: inner, exists, in, matchfirstrowusingcrossapply and outer; to an enabled
// table this is not recorded).
const FILTER_LINK_TYPES = new Set(['any', 'not any', 'all', 'not all']);
const holdsJoinInFilter = (node) =>
  (node.children ?? []).some(
    (child) =>
      (node.name === 'filter' &&
        child.name === 'link-entity' &&
        !FILTER_LINK_TYPES.has(child.attrs['link-type'] ?? 'inner')) ||
      holdsJoinInFilter(child),
  );

const readFetch = (xml) => {
  try {
    return parseXmlDocument(xml, { root: 'fetch' });
  } catch {
    // An unreadable text keeps its own answer (webapi-handler.mjs unreadableFetch).
    return null;
  }
};

// The native refusals over the store's schema. Whether a column exists is the portal's own column check
// (webApiFetchPolicy, which also knows a lookup's display name column), so every column passes here.
function portalSchema(store, metadata) {
  return { ...nativeFetchSchema(store, metadata, { now: () => store.clock.now() }), column: () => 'known' };
}

function nativeFault(store, fetch, metadata) {
  try {
    assertNativeFetchXml(fetch, portalSchema(store, metadata));
  } catch (error) {
    if (error?.code === 'InvalidFetchXml' || error?.code === 'InvalidQuery') return error;
  }
  return null;
}

// The portal's own failure carries no inner error, also with Webapi/error/innererror on (r6-spare-fetch-config-ab-1797657358485
// after.a and after.b, every conversion fault).
const portalConversionFault = (message) => new DataError(message, 500, 'WebApiFetchXmlUnreadable', { hideInner: true });

/** A conversion fault of the authored query fails the portal: 500 WebApiFetchXmlUnreadable. */
export function assertPortalFetchConvertible(store, xml, metadata) {
  const fetch = readFetch(xml);
  if (!fetch) return;
  const operator = unknownOperator(fetch);
  if (operator != null) throw portalConversionFault(`Unknown Condition Operator: ${operator}`);
  if (holdsJoinInFilter(fetch))
    throw portalConversionFault('A link-entity inside a filter needs any, not any, all or not all.');
  const fault = nativeFault(store, fetch, metadata);
  if (fault?.details?.unannotated) throw portalConversionFault(fault.message);
}

// The recorded Dataverse faults of the query the portal sends on: a paging cookie fault (r6-spare-fetch a and b) and a
// condition value fault, 0x80040203 (r6-spare-fetch-config-ab-1797657358485 after.a and after.b: next-x-days 0 on a
// listed date column, "The condition value should be greater than zero."). Other faults of the native validator keep
// the portal's own answers.
const RECORDED_QUERY_FAULT = (fault) =>
  /Paging Cookie/i.test(fault.message) || fault.details?.innerCode === '0x80040203';

/**
 * The fault Dataverse answers for the query the portal sends on (400 9004010D with cdscode and, with
 * Webapi/error/innererror on, its own message), or null.
 */
export function portalFetchQueryFault(store, xml, metadata) {
  const fetch = readFetch(xml);
  if (!fetch) return null;
  const fault = nativeFault(store, fetch, metadata);
  return fault && !fault.details?.unannotated && RECORDED_QUERY_FAULT(fault) ? fault : null;
}
