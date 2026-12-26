import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const failure = (message, extra = {}) =>
  Object.assign(new Error(message), { status: 400, code: 'InvalidPagingToken', ...extra });
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const MAX_TOKEN_LENGTH = 2048;
// A keyset cursor binds the path alone: the live paging cookie names the previous page's last row, which the next page
// resumes after under the $filter, $orderby and $top it is sent with (dec17-portal r14-spare-nextlink-prefer-a-1797728866012
// and -b-1797729001291 nextlink-changed: another $filter continued after the cookie's row, $orderby desc answered the row
// before it, an appended $top=3 the one row left of three).
const KEYSET_BOUND = new Set();

// The keyset cursor's own checks: another collection's token is a paging cookie naming the other table's attributes
// (r14 skiptoken-other-collection: 400 cdscode 0x80041103); the page size is the continuation's own (below).
function keysetCursorRefusal(cursor, query, context) {
  if (cursor.query !== query)
    return failure('The paging cookie names attributes of another table.', { otherCollection: true });
  if (cursor.context !== context) return failure('Paging identity changed; restart the query.');
  return null;
}

function signedToken(cursor, sign) {
  const data = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  return data + '.' + sign(data);
}

function pagingToken(cursor, sign) {
  let token = signedToken(cursor, sign);
  // Large order values may exceed the reader's limit. Keep the row id and offset: keysetPage can recover the tuple
  // from that row. If it was deleted or filtered out, only the offset remains and a concurrent change can shift a page.
  if (token.length > MAX_TOKEN_LENGTH && cursor.values) token = signedToken({ ...cursor, values: undefined }, sign);
  if (token.length > MAX_TOKEN_LENGTH) throw failure('Invalid paging token.');
  return token;
}

function readPagingCursor(encoded, sign) {
  if (encoded.length > MAX_TOKEN_LENGTH) throw failure('Invalid paging token.');
  const [data, signature, extra] = encoded.split('.');
  if (!data || !signature || extra !== undefined) throw failure('Invalid paging token.');
  const expected = Buffer.from(sign(data)),
    actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw failure('Invalid paging token.');
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    throw failure('Invalid paging token.');
  }
}

function assertPagingCursor(cursor, query, context, preference, pageSize, keyset) {
  const refused = keyset ? keysetCursorRefusal(cursor, query, context) : null;
  if (refused) throw refused;
  if (
    cursor.query !== query ||
    cursor.context !== context ||
    !Number.isSafeInteger(cursor.offset) ||
    cursor.offset < 0 ||
    !Number.isInteger(cursor.pageSize) ||
    cursor.pageSize < 1 ||
    cursor.pageSize > 5000 ||
    (!keyset && preference && cursor.pageSize !== pageSize)
  )
    throw failure('Paging query, identity or local data changed; restart the query.');
}

// The last row's order values a keyset cursor carries beside its id, as the live paging cookie does (pqpcf_name last="…"):
// the next page resumes after those values under the $filter it is sent with, also when that filter no longer reads the
// cursor row (r14-spare-nextlink-prefer-a-1797728866012 and -b-1797729001291 nextlink-changed:filter-p2, n3 and n4 after
// a first page ending at n2 that the new filter excludes).
function keysetValues(order) {
  const values = Object.fromEntries(
    (order ?? [])
      .filter((spec) => typeof spec?.name === 'string')
      // cursorText uses '' for both null and empty text. Keep the same empty marker as a Dataverse cursor.
      .map((spec) => [spec.name, spec.lastEmpty ? { empty: true } : spec.last]),
  );
  return Object.keys(values).length ? { values } : {};
}
function keysetAfter(cursor) {
  const values = cursor.values;
  // Without $orderby the id is the complete sort key. An empty tuple lets keysetPage compare that id
  // after the row leaves the result. An explicit order still needs its values or the cursor row.
  return { id: cursor.after, values: values && typeof values === 'object' && !Array.isArray(values) ? values : {} };
}

// The page size a read asks for. The unfiltered Global read in PCF session F ignored maxpagesize without $top; the portal
// honoured it without $top for an explicit $filter (2026-12-15) and for a permission predicate (hosted F1 API-02c).
// $top still bounds the whole result across pages. A maxpagesize of 0 is no page size: the read answers as without the
// preference (dec17-portal spare-more2-a-1797640261018 and spare-more2-b-1797640448536 maxpagesize-invalid:
// odata.maxpagesize=0 with an explicit $filter answered 200).
function pagePreference(params, prefer, pageWithoutTop) {
  const paged = pageWithoutTop || params.has('$top') || Boolean(params.get('$filter')?.trim());
  const matched = paged ? /(?:^|,)\s*odata\.maxpagesize\s*=\s*(\d+)\s*(?:,|$)/i.exec(prefer) : null;
  const preference = matched && Number(matched[1]) === 0 ? null : matched;
  const pageSize = preference ? Math.min(Number(preference[1]), 5000) : 5000;
  if (!pageSize || !Number.isSafeInteger(pageSize)) throw failure('Invalid odata.maxpagesize preference.');
  return { preference, pageSize };
}

// Where a continuation resumes. Only a signed child continuation treats $top as a per-page bound instead of a limit on
// the whole set. A keyset continuation takes the page size of its own request, a signed one the first page's.
function continuationOf(cursor, { query, context, preference, pageSize, keyset }) {
  if (!cursor) return { offset: 0, after: null, relatedTop: false, size: pageSize };
  assertPagingCursor(cursor, query, context, preference, pageSize, keyset);
  return {
    offset: cursor.offset,
    after: keyset && typeof cursor.after === 'string' ? keysetAfter(cursor) : null,
    relatedTop: cursor.relatedTop === true,
    size: keyset ? pageSize : cursor.pageSize,
  };
}

// Next links write the comma of a list of columns as it is and encode any other (portal capture
// paging-skiptoken-success-global, and the Dataverse Web API's links).
const LISTED_OPTIONS = new Set(['$select', '$orderby', '$expand']);
function encodeLinkPart(value, key) {
  const text = encodeURIComponent(value).replaceAll('%24', '$');
  return LISTED_OPTIONS.has(key) ? text.replaceAll('%2C', ',').replaceAll('%2F', '/') : text;
}

/**
 * Simulator cursors bind query, persona and data; they never grant record access.
 * `revision` is the store's data revision (DataStore#dataRevision), which advances with
 * every committed change, so a request doesn't digest the whole state.
 *
 * keyset (observed webApiPagingCursor keyset): the cursor names the previous page's last row and binds the read's path
 * and the persona, not the data revision, the query options or the page size; the next page resumes after that row
 * under the options and the odata.maxpagesize it is sent with, 5000 without one (dec17-portal
 * spare-more2-a-1797640261018 and spare-more2-b-1797640448536: paging-next-after-write page2 answered the rows after the
 * first page's last row though a row was created between the pages, and skiptoken-reused-with-other-query answered the
 * same rows with another $select; r14-spare-nextlink-prefer-a-1797728866012 and -b-1797729001291 nextlink-prefer: the
 * link followed with no Prefer, maxpagesize=5000 or the annotations alone answered every row left, with maxpagesize=1
 * pages of one).
 */
export function prepareODataPage({
  url,
  prefer = '',
  identity,
  revision,
  secret,
  pageWithoutTop = false,
  keyset: useKeyset = false,
}) {
  if (revision == null) throw new TypeError('prepareODataPage requires the data revision');
  const params = new URLSearchParams(url.searchParams);
  if (params.has('$skip'))
    throw Object.assign(new Error('The portal Web API does not support $skip; follow @odata.nextLink.'), {
      status: 400,
      code: 'QueryParamNotSupported',
    });
  const { preference, pageSize } = pagePreference(params, prefer, pageWithoutTop);
  const encoded = params.get('$skiptoken');
  params.delete('$skiptoken');
  const sign = (data) => createHmac('sha256', secret).update(data).digest('base64url');
  const cursor = encoded ? readPagingCursor(encoded, sign) : null;
  // linkChildPages always signs an expansion's exact query and data revision. Keep that binding for the entire
  // child walk even on sites that use keyset paging for their regular collections.
  const keyset = useKeyset && cursor?.relatedTop !== true;
  const bound = keyset ? KEYSET_BOUND : null;
  const query = digest({
    path: url.pathname,
    params: [...params.entries()].filter(([key]) => !bound || bound.has(key)).sort((a, b) => a[0].localeCompare(b[0])),
  });
  // The link belongs to the persona. The part of the portal that reads it (inactive-parent.mjs) may differ: a summary follows
  // a link of the Web API. Each page asks the permissions again as its own request.
  const persona = identity && { ...identity, requestPart: undefined };
  const context = digest(keyset ? { identity: persona } : { identity: persona, revision: String(revision) });
  const { offset, after, relatedTop, size } = continuationOf(cursor, {
    query,
    context,
    preference,
    pageSize,
    keyset,
  });
  return {
    params,
    offset,
    ...(after ? { after } : {}),
    relatedTop,
    pageSize: size,
    preferenceApplied: preference ? `odata.maxpagesize=${size}` : null,
    nextLink(nextOffset, childPage = false, lastId = null, order = null) {
      const token = pagingToken(
        {
          query,
          context,
          offset: nextOffset,
          ...(keyset && lastId != null ? { after: String(lastId), ...keysetValues(order) } : {}),
          pageSize: size,
          ...(childPage || relatedTop ? { relatedTop: true } : {}),
        },
        sign,
      );
      const search = [...params.entries(), ['$skiptoken', token]]
        .map(([key, value]) => encodeLinkPart(key) + '=' + encodeLinkPart(value, key))
        .join('&');
      return url.origin + url.pathname + '?' + search;
    },
  };
}
