import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const failure = (message) => Object.assign(new Error(message), { status: 400, code: 'InvalidPagingToken' });
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// The parameters a keyset cursor binds: those that choose and order the rows, not the columns read.
const KEYSET_BOUND = new Set(['$filter', '$orderby', '$top', '$apply', '$search', 'fetchXml']);

function readPagingCursor(encoded, sign, query, context, preference, pageSize) {
  if (encoded.length > 2048) throw failure('Invalid paging token.');
  const [data, signature, extra] = encoded.split('.');
  if (!data || !signature || extra !== undefined) throw failure('Invalid paging token.');
  const expected = Buffer.from(sign(data)),
    actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw failure('Invalid paging token.');
  let cursor;
  try {
    cursor = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    throw failure('Invalid paging token.');
  }
  if (
    cursor.query !== query ||
    cursor.context !== context ||
    !Number.isSafeInteger(cursor.offset) ||
    cursor.offset < 0 ||
    !Number.isInteger(cursor.pageSize) ||
    cursor.pageSize < 1 ||
    cursor.pageSize > 5000 ||
    (preference && cursor.pageSize !== pageSize)
  )
    throw failure('Paging query, identity or local data changed; restart the query.');
  return cursor;
}

/**
 * Simulator cursors bind query, persona and data; they never grant record access.
 * `revision` is the store's data revision (DataStore#dataRevision), which advances with
 * every committed change, so a request doesn't digest the whole state.
 */
/**
 * keyset (observed webApiPagingCursor keyset): the cursor names the previous page's last row and binds the read's
 * path, $filter, $orderby and $top and the persona, not the data revision or the columns read; the next page resumes
 * after that row (dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536: paging-next-after-write page2
 * answered the rows after the first page's last row though a row was created between the pages, and
 * skiptoken-reused-with-other-query answered the same rows with another $select).
 */
export function prepareODataPage({
  url,
  prefer = '',
  identity,
  revision,
  secret,
  pageWithoutTop = false,
  keyset = false,
}) {
  if (revision == null) throw new TypeError('prepareODataPage requires the data revision');
  const params = new URLSearchParams(url.searchParams);
  if (params.has('$skip'))
    throw Object.assign(new Error('The portal Web API does not support $skip; follow @odata.nextLink.'), {
      status: 400,
      code: 'QueryParamNotSupported',
    });
  // The unfiltered Global read in PCF session F ignored maxpagesize without $top. The portal honoured
  // it without $top for an explicit $filter (2026-12-15) and for a permission predicate (hosted F1 API-02c).
  // $top still bounds the whole result across pages.
  const paged = pageWithoutTop || params.has('$top') || Boolean(params.get('$filter')?.trim());
  // A maxpagesize of 0 is no page size: the read answers as without the preference (dec17-portal spare-more2-a-1797640261018
  // and spare-more2-b-1797640448536 maxpagesize-invalid: odata.maxpagesize=0 with an explicit $filter answered 200).
  const matched = paged ? /(?:^|,)\s*odata\.maxpagesize\s*=\s*(\d+)\s*(?:,|$)/i.exec(prefer) : null;
  const preference = matched && Number(matched[1]) === 0 ? null : matched;
  const pageSize = preference ? Math.min(Number(preference[1]), 5000) : 5000;
  if (!pageSize || !Number.isSafeInteger(pageSize)) throw failure('Invalid odata.maxpagesize preference.');
  const encoded = params.get('$skiptoken');
  params.delete('$skiptoken');
  const bound = keyset ? KEYSET_BOUND : null;
  const query = digest({
    path: url.pathname,
    params: [...params.entries()].filter(([key]) => !bound || bound.has(key)).sort((a, b) => a[0].localeCompare(b[0])),
  });
  const context = digest(keyset ? { identity } : { identity, revision: String(revision) });
  // Only a signed child continuation treats $top as a per-page bound instead of a limit on the whole set.
  let relatedTop = false,
    offset = 0,
    after = null,
    size = pageSize;
  const sign = (data) => createHmac('sha256', secret).update(data).digest('base64url');
  if (encoded) {
    const cursor = readPagingCursor(encoded, sign, query, context, preference, pageSize);
    offset = cursor.offset;
    if (keyset && typeof cursor.after === 'string') after = { id: cursor.after };
    relatedTop = cursor.relatedTop === true;
    size = cursor.pageSize;
  }
  return {
    params,
    offset,
    ...(after ? { after } : {}),
    relatedTop,
    pageSize: size,
    preferenceApplied: preference ? `odata.maxpagesize=${size}` : null,
    nextLink(nextOffset, childPage = false, lastId = null) {
      const data = Buffer.from(
        JSON.stringify({
          query,
          context,
          offset: nextOffset,
          ...(keyset && lastId != null ? { after: String(lastId) } : {}),
          pageSize: size,
          ...(childPage || relatedTop ? { relatedTop: true } : {}),
        }),
      ).toString('base64url');
      // Next links write the comma of a list of columns as it is and encode any other (portal capture
      // paging-skiptoken-success-global, and the Dataverse Web API's links).
      const listed = new Set(['$select', '$orderby', '$expand']);
      const encode = (value, key) => {
        const text = encodeURIComponent(value).replaceAll('%24', '$');
        return listed.has(key) ? text.replaceAll('%2C', ',').replaceAll('%2F', '/') : text;
      };
      const search = [...params.entries(), ['$skiptoken', data + '.' + sign(data)]]
        .map(([key, value]) => encode(key) + '=' + encode(value, key))
        .join('&');
      return url.origin + url.pathname + '?' + search;
    },
  };
}
