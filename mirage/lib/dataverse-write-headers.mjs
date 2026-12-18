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

const refusal = (message, status) =>
  new DataError(message, status, status === 405 ? 'MethodNotAllowed' : 'InvalidRequest', {
    innerCode: QUERY_CODE,
    ...(status === 405 ? { httpStatus: 405 } : {}),
  });

/**
 * Checks the precondition and solution headers of a POST to a collection or a PATCH of a record.
 * An If-Match that holds no entity tag is ignored, as the service does (writes.if-match-malformed): it is removed from
 * c.headers. Throws the service's refusal for the forms it does not take.
 */
export function checkWriteHeaders(store, c) {
  const { route, method, headers } = c;
  if (!headers || (route?.kind !== 'collection' && route?.kind !== 'entity')) return;
  const ifMatch = headerOf(headers, 'if-match');
  if (route.kind === 'collection' && method === 'POST') {
    if (ifMatch !== undefined) throw refusal("The specified If-Match condition isn't valid for a POST request.", 400);
    const solution = headerOf(headers, 'mscrm.solutionuniquename');
    if (solution && solution !== DEFAULT_SOLUTION && !solutionRowOf(store, solution))
      throw new DataError(`The given solution unique name (${solution}) is not valid`, 404, 'NotFound', {
        innerCode: '0x80040217',
      });
    return;
  }
  if (route.kind !== 'entity' || ifMatch === undefined || method !== 'PATCH') return;
  if (ifMatch === '*' && headerOf(headers, 'if-none-match') !== undefined)
    throw refusal(
      "The specified combination of If-Match having * and If-None-Match having * or a version number isn't valid.",
      400,
    );
  if (ifMatch.split(',').length > 1)
    throw refusal(`Only one ETag is allowed in ${route.set}(${route.key}) action.`, 405);
  if (ifMatch !== '*' && !ENTITY_TAG.test(ifMatch)) delete headers['if-match'];
}
