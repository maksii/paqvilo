import { dataverse401Response, dataverseJson, dataverseJsonResponse } from './dataverse-json-response.mjs';

// The organization keeps the answers of table definitions that are read again and again (live December 2026, read-only probes of
// 34 addresses, open29 *.000 and q17w-s7 s.metadata.header.*):
// - One read is one path, without its percent escapes, and one query as it was written.
// - The sixth read answered 200 carries an ETag, the organization's language and the metadata version in one number, and no
//   Expires. Its body is kept and answers every later one, whatever the request accepts or prefers, without the OData headers;
//   one of a single table has no nosniff either, the list and its count keep it.
// - A request that names the ETag answers 304 at any time and is not counted.
// - The table list, one table, its type cast and everything below a child named by its key take part. A child list, a
//   property of the table and the other definition sets never do.
// A metadata change starts again.
// Kept: EntityDefinitions, EntityDefinitions/$count or a keyed table, alone, cast or with a keyed child and what follows,
// each with any trailing slashes.
const KEPT_TABLE = /^EntityDefinitions\([^()]*\)/;
const KEPT_BELOW_TABLE = /^(?:\/Microsoft\.Dynamics\.CRM\.\w+|\/\w+\([^()]*\).*)?$/;
const READS_BEFORE_KEPT = 6;
const LIMIT = 500;
const KEPT_TYPE = 'application/json; charset=utf-8';

/** Whether a definition read of `address` takes part in the kept answers. */
function isKept(address) {
  let end = address.length;
  while (end && address[end - 1] === '/') end--;
  const path = address.slice(0, end);
  if (path === 'EntityDefinitions' || path === 'EntityDefinitions/$count') return true;
  const table = KEPT_TABLE.exec(path);
  return table !== null && KEPT_BELOW_TABLE.test(path.slice(table[0].length));
}

const decoded = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const namesTag = (header, etag) =>
  String(header ?? '')
    .split(',')
    .some((item) => item.trim().replace(/^W\//, '') === etag);

/**
 * The kept answers of one organization: `read(request, answer, permit)` gives the answer of a definition read. `permit` refuses
 * a caller who may not have it: an answer that another caller's reads kept skips the checks of `answer`.
 */
export function createDefinitionReads({ store, metadata, typeLayout, notModified }) {
  let version;
  let reads = new Map();
  return async function read({ origin, apiVersion, odata401, path, search, headers }, answer, permit = () => {}) {
    const address = decoded(path.replace(/^\/api\/data\/v[\d.]+\//i, ''));
    if (!isKept(address)) return answer();
    const current = metadata.etag().slice(1, -1);
    if (current !== version) {
      version = current;
      reads = new Map();
    }
    const etag = `"${store.state.settings?.languageCode ?? 1033}${version}"`;
    // @odata.context names the listener and API version. OData 4.01 spells it @context.
    const key = `${odata401 ? '4.01' : '4.0'} ${origin}/api/data/${apiVersion}/${address}${search}`;
    const entry = reads.get(key) ?? { count: 0 };
    if (entry.body !== undefined) {
      permit();
      if (namesTag(headers['if-none-match'], etag)) return notModified(etag);
      return {
        status: 200,
        kept: true,
        headers: {
          ETag: etag,
          expires: undefined,
          'OData-Version': undefined,
          ...(KEPT_TABLE.test(address) ? { 'x-content-type-options': null } : {}),
          'Preference-Applied': undefined,
          'Content-Type': KEPT_TYPE,
        },
        body: entry.body,
      };
    }
    const result = await answer();
    if ((result.status ?? 200) !== 200) return result;
    if (namesTag(headers['if-none-match'], etag)) return notModified(etag);
    // The oldest address makes room for a new one.
    if (!reads.has(key) && reads.size >= LIMIT) reads.delete(reads.keys().next().value);
    reads.set(key, entry);
    entry.count += 1;
    if (entry.count < READS_BEFORE_KEPT) return result;
    const negotiated = dataverseJsonResponse(result, headers.accept, typeLayout);
    const shaped = odata401 ? dataverse401Response(negotiated, headers) : negotiated;
    const type = shaped.headers?.['Content-Type'] ?? shaped.headers?.['content-type'];
    entry.body = typeof shaped.body === 'string' ? shaped.body : dataverseJson(shaped.body, type);
    return { ...result, headers: { ...result.headers, ETag: etag, expires: undefined } };
  };
}
