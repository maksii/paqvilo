// Request headers the Web API checks on a record write before the write runs: If-Match / If-None-Match forms and the
// MSCRM.SolutionUniqueName of a data create. Observed in the live cov-writes run (writes.if-match-*, writes.solutionuniquename-*).
import { DataError } from './data-error.mjs';
import { DEFAULT_SOLUTION, solutionRowOf } from './dataverse-metadata-relationships.mjs';

const QUERY_CODE = '0x80060888';
// An entity tag: optional weak prefix, then a quoted opaque string (RFC 9110).
const ENTITY_TAG = /^(?:W\/)?"[^"]*"$/;

const headerOf = (headers, name) => {
  const value = headers?.[name];
  return value == null ? undefined : String(value).trim();
};

// A 405 is answered by the service front, with one REQ_ID and no nosniff (live cov-writes writes.if-match-list, cov6-writes
// writes.r6-delete-if-match-malformed.list).
const refusal = (message, status) =>
  new DataError(message, status, status === 405 ? 'MethodNotAllowed' : 'InvalidRequest', {
    innerCode: QUERY_CODE,
    ...(status === 405 ? { httpStatus: 405, nosniff: false, repeatRequestId: false } : {}),
  });

// A data create takes no If-Match, and its solution header names a solution that exists.
function checkCreateHeaders(store, headers, ifMatch) {
  if (ifMatch !== undefined) throw refusal("The specified If-Match condition isn't valid for a POST request.", 400);
  const solution = headerOf(headers, 'mscrm.solutionuniquename');
  if (solution && solution !== DEFAULT_SOLUTION && !solutionRowOf(store, solution))
    throw new DataError(`The given solution unique name (${solution}) is not valid`, 404, 'NotFound', {
      innerCode: '0x80040217',
    });
}

// * on either side of a pair is refused; a version beside an entity tag leaves the If-None-Match aside (live cov7-writes
// writes.r7-if-none-match-null-with-if-match.quoted.patch.etag and .quoted.delete.etag answered 204).
function checkConditionPair(headers, ifMatch, ifNoneMatch) {
  if (ifNoneMatch !== undefined && (ifMatch === '*' || ENTITY_TAG.test(ifMatch))) {
    if (ifMatch !== '*' && ifNoneMatch !== '*') delete headers['if-none-match'];
    else
      throw refusal(
        `The specified combination of If-Match having ${ifMatch === '*' ? '*' : 'a version number'} and If-None-Match having * or a version number isn't valid.`,
        400,
      );
  }
}

// The conditions of a PATCH or DELETE of a record.
function checkRecordConditions(headers, route, method, ifMatch) {
  const ifNoneMatch = headerOf(headers, 'if-none-match');
  // A DELETE takes no If-None-Match of its own (live cov7-writes writes.r7-if-none-match-null-with-if-match.quoted.delete).
  if (ifMatch === undefined) {
    if (method === 'DELETE' && ifNoneMatch !== undefined)
      throw refusal("The specified If-None-Match condition isn't supported for a DELETE request.", 400);
    return;
  }
  checkConditionPair(headers, ifMatch, ifNoneMatch);
  if (ifMatch.split(',').length > 1)
    throw refusal(`Only one ETag is allowed in ${route.set}(${route.key}) action.`, 405);
  if (ifMatch !== '*' && !ENTITY_TAG.test(ifMatch)) delete headers['if-match'];
}

/**
 * Checks the precondition and solution headers of a POST to a collection or a PATCH or DELETE of a record.
 * An If-Match that holds no entity tag is ignored, as the service does (writes.if-match-malformed): it is removed from
 * c.headers. Throws the service's refusal for the forms it does not take.
 */
export function checkWriteHeaders(store, c) {
  const { route, method, headers } = c;
  // An If-None-Match of a bare null, in any case, is no condition: the request runs as without it, on a row or a property
  // (live cov7-writes writes.r7-if-none-match-null-*; a quoted "null" is an entity tag).
  if (headers && /^null$/i.test(headerOf(headers, 'if-none-match') ?? '')) delete headers['if-none-match'];
  if (!headers || (route?.kind !== 'collection' && route?.kind !== 'entity')) return;
  const ifMatch = headerOf(headers, 'if-match');
  if (route.kind === 'collection' && method === 'POST') {
    checkCreateHeaders(store, headers, ifMatch);
    return;
  }
  // A DELETE takes the same forms (live cov6-writes writes.r6-delete-if-match-malformed: a bare version number is ignored and
  // the row deleted, a list is 405, a version with If-None-Match is refused).
  if (route.kind !== 'entity' || (method !== 'PATCH' && method !== 'DELETE')) return;
  checkRecordConditions(headers, route, method, ifMatch);
}
