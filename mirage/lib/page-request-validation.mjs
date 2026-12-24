// What a hosted site refuses in the address of a page request, for every visitor (captures of 2026-12-22, two equal
// runs; ASP.NET request validation, System.Web.CrossSiteScriptingValidation.IsDangerousString and the invalid path
// characters). A parameter name and a form post are not checked.
import { httpUtilityUrlDecode } from './liquid-dotnet.mjs';

const DANGEROUS_VALUE = /<[a-z!?/]|&#/i;
const DANGEROUS_PATH = /[<>&]/;

const refusal = (code, collection) => ({
  status: 500,
  code,
  // Names no parameter and no value.
  message: `A potentially dangerous Request.${collection} value was detected from the client.`,
});

function decodedPath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/** `observed.requestValidation: diagnostic` renders the page as if the site accepted the address. */
const validates = (observed) => observed?.requestValidation !== 'diagnostic';

export const pagePathRefusal = (url, observed) =>
  validates(observed) && DANGEROUS_PATH.test(decodedPath(url.pathname))
    ? refusal('PAGE_PATH_REQUEST_VALIDATION', 'Path')
    : null;

const API_WRITES = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
// The part after /_api/ begins with a name, so a refused character comes after the table name.
const NAMED_API_PATH = /^\/_api\/[^/<>&]/;

/**
 * The path rule for a portal Web API request. GET takes the rule of a page. HEAD and the writes are refused as recorded,
 * with the character after the table name: the same page, and nothing changes. `tokenAccepted` keeps the token refusal of a
 * write without its token.
 */
export function apiPathRefusal(method, url, observed, tokenAccepted) {
  const refused = pagePathRefusal(url, observed);
  if (!refused || method === 'GET') return refused;
  if (!NAMED_API_PATH.test(decodedPath(url.pathname))) return null;
  if (method === 'HEAD') return refused;
  return API_WRITES.has(method) && tokenAccepted() ? refused : null;
}

/**
 * The values of a query as ASP.NET decodes them: it reads %u003c as a less-than sign too (recorded for a value; a name is
 * not checked).
 */
const queryValues = (search) =>
  search
    .slice(1)
    .split('&')
    .filter((pair) => pair.includes('='))
    .map((pair) => httpUtilityUrlDecode(pair.slice(pair.indexOf('=') + 1)));

/** Inspects every decoded value, including earlier duplicate values that a dictionary would overwrite. */
export const pageQueryRefusal = (url, observed) =>
  validates(observed) && queryValues(url.search).some((value) => DANGEROUS_VALUE.test(value))
    ? refusal('PAGE_QUERY_REQUEST_VALIDATION', 'QueryString')
    : null;
