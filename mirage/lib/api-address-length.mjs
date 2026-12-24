// The portal Web API address that a hosted site refuses for its length (recorded 2026-12-24, two agreeing runs): the path
// has at most 4,096 characters, and the query string without "?" at most 4,096, each counted as sent (%2B is three). One
// more character is answered 404 without a content type and a body: GET of lists, $filter, a read by ID, fetchXml and an
// unknown table, and also HEAD and DELETE. The application never sees the request, so the answer has none of its headers.
const LIMIT = 4096;
const REPORTED_PATH = 200;
const API_ADDRESS = /^\/_api(?=[/?])/i;

const characters = (count) => count.toLocaleString('en-US');
// The correlation id that only the answer to a GET names, always empty.
const NO_CORRELATION = ', correlationId; desc=00000000-0000-0000-0000-000000000000';

/** The headers of the 404 (recorded 2026-12-24, two runs): no x-ms-request-id and no header of the site. */
export const longApiAddressHeaders = (method) => ({
  'cache-control': 'no-cache, no-store, must-revalidate',
  pragma: 'no-cache',
  expires: '-1',
  'content-length': '0',
  'server-timing': `response-code; desc=404${method === 'GET' ? NO_CORRELATION : ''}`,
});

/** The path for the finding: the same for every row, and never as long as the address. */
function reportedPath(path) {
  const named = path.replaceAll(/\([^()]*\)/g, '(<id>)');
  return named.length > REPORTED_PATH ? `${named.slice(0, REPORTED_PATH)}…` : named;
}

/** The address as the live bridge sends it: URL parsing encodes characters such as ' in a query string. */
function sentToSite(address) {
  const { pathname, search } = new URL(address, 'https://site.invalid');
  return pathname + search;
}

/**
 * The finding for an address (path and query string as sent) that is too long for a hosted site, else null. `live`: the
 * request goes to the connected site. The finding holds no value of the query string.
 */
export function longApiAddress(address, { live = false } = {}) {
  if (!API_ADDRESS.test(address)) return null;
  const sent = live ? sentToSite(address) : address;
  const mark = sent.indexOf('?');
  const path = mark < 0 ? sent : sent.slice(0, mark);
  const pathLength = path.length;
  const queryLength = mark < 0 ? 0 : sent.length - mark - 1;
  const tooLong = [
    ['path', pathLength],
    ['query string', queryLength],
  ].filter(([, length]) => length > LIMIT);
  if (!tooLong.length) return null;
  const measured = tooLong.map(([part, length]) => `a ${part} of ${characters(length)} characters`).join(' and ');
  const answered = live
    ? 'Mirage sends this request to the connected site, which answers it with 404 without a body.'
    : 'A hosted site answers it with 404 without a body, and so does Mirage.';
  return {
    code: 'WEBAPI_ADDRESS_TOO_LONG',
    severity: 'warning',
    path: reportedPath(path),
    pathLength,
    queryLength,
    limit: LIMIT,
    message:
      `A portal Web API request has ${measured}. The limit is ${characters(LIMIT)} characters for the path and for ` +
      `the query string, each as sent. ${answered} Make the address shorter: select fewer columns, show the rows of a ` +
      'saved view with a list or an entityview, or send several requests.',
  };
}
