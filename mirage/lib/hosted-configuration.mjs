// Reads the configuration of a hosted site from the Web API of its organisation: the records of the site and the
// environment variables that a deployment profile and the export describe. It sends GET requests to one origin only,
// follows no redirect, and gives a secret back as a hash.
import { literalSecretRule } from '../../lense/analysis/record-rules.mjs';
import { auditText } from './audit-log.mjs';
import { looksSecret } from './companion-redaction.mjs';
import { isRoleField } from './corrections.mjs';
import { casedColumnNames, isHarmless, provenNames } from './harmless-values.mjs';
import { CAPTURE_VERSION } from './hosted-capture-store.mjs';
import { placeOf, renderedPlaces } from './hosted-rendered-texts.mjs';
import { COMPONENT_TYPE_OF_KIND, componentIdField, unprefixedField } from './portal-component-types.mjs';
import { portalField, portalRecordId, portalRecordName } from './portal-field.mjs';
import { canonical } from './profile-comparison.mjs';
import { holdsCredentialAddress } from './profile-suggestions.mjs';
import { secretNameOf } from './record-secret-names.mjs';
import { isSecretDefinition } from './secret-resolver.mjs';
import { valueUses } from './secret-uses.mjs';

const API = '/api/data/v9.2/';
const PAGE_SIZE = 500;
const MAX_PAGES = 200;
const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 60_000;
const NAMES_PER_READ = 20;
/** The annotations of a lookup value: the table of the row, and its name. */
export const LOOKUP_TABLE = 'Microsoft.Dynamics.CRM.lookuplogicalname';
export const FORMATTED_VALUE = 'OData.Community.Display.V1.FormattedValue';
/** Beside the count of a list, which ends at 5,000 rows (500 in an elastic table): whether there are more. */
export const COUNT_EXCEEDED = 'Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const PERMISSION_FIELDS = ['read', 'write', 'create', 'delete', 'append', 'appendto'];
const SITE_RIGHTS = ['managecontentsnippets', 'managesitemarkers', 'manageweblinksets', 'previewunpublishedentities'];
/** Fields that hold true or false, where a missing value means false. */
export const FLAG_FIELDS = new Set([
  ...PERMISSION_FIELDS,
  ...SITE_RIGHTS,
  'anonymoususersrole',
  'authenticatedusersrole',
]);
/** The fields that are compared with the hosted site for each record of a kind, besides those that a profile patches. */
export const HOSTED_FIELDS = new Map([
  ['contentsnippet', ['value', 'statecode']],
  ['sitesetting', ['value', 'statecode']],
  ['sitemarker', ['pageid', 'statecode']],
  ['webfile', ['statecode']],
  ['webtemplate', ['source', 'statecode']],
  ['webpage', ['copy', 'customcss', 'customjavascript', 'statecode']],
  ['webrole', ['anonymoususersrole', 'authenticatedusersrole', 'statecode']],
  ['tablepermission', ['entitylogicalname', 'scope', ...PERMISSION_FIELDS, 'entitypermission_webrole', 'statecode']],
  ['webpageaccesscontrolrule', ['right', 'webpageaccesscontrolrule_webrole', 'statecode']],
  ['websiteaccess', [...SITE_RIGHTS, 'websiteaccess_webrole', 'statecode']],
]);
/**
 * What a record of a kind needs besides, to be created where only the hosted site has it. These fields are captured and not
 * compared. None of them names a person: the author of a page and the contacts of a web role are never read.
 */
export const RECORD_FIELDS = new Map([
  [
    'webpage',
    [
      'isroot',
      'rootwebpageid',
      'partialurl',
      'parentpageid',
      'pagetemplateid',
      'publishingstateid',
      'title',
      'summary',
      'displayorder',
      'hiddenfromsitemap',
      'entityform',
      'webform',
      'entitylist',
    ],
  ],
  // The content comes from capture-web-files.
  [
    'webfile',
    [
      'partialurl',
      'parentpageid',
      'mimetype',
      'publishingstateid',
      'displayorder',
      'hiddenfromsitemap',
      'releasedate',
      'expirationdate',
    ],
  ],
  [
    'tablepermission',
    [
      'entityname',
      'parententitypermission',
      'parentrelationship',
      'contactrelationship',
      'accountrelationship',
      'permissionfetchxml',
    ],
  ],
  ['webpageaccesscontrolrule', ['webpageid', 'scope', 'accesscontrolrule_publishingstate']],
]);
// The sets of the standard data model whose rows name their website.
const STANDARD_SETS = new Map([
  ['contentsnippet', 'adx_contentsnippets'],
  ['sitesetting', 'adx_sitesettings'],
  ['sitemarker', 'adx_sitemarkers'],
  ['webfile', 'adx_webfiles'],
  ['webtemplate', 'adx_webtemplates'],
  ['webpage', 'adx_webpages'],
  ['webrole', 'adx_webroles'],
  ['tablepermission', 'adx_entitypermissions'],
  ['webpageaccesscontrolrule', 'adx_webpageaccesscontrolrules'],
  ['websiteaccess', 'adx_websiteaccesses'],
  ['pagetemplate', 'adx_pagetemplates'],
  ['weblinkset', 'adx_weblinksets'],
  ['redirect', 'adx_redirects'],
  ['shortcut', 'adx_shortcuts'],
  ['basicform', 'adx_entityforms'],
  ['list', 'adx_entitylists'],
  ['advancedform', 'adx_webforms'],
]);

// The navigation properties to the records that a record is linked to many times, with the ID column of those. A standard
// row does not hold them itself. An organisation with the standard data model gave all of them under these names, each list
// under the name of its relationship, also an empty one (2027-01-01). One that does not know a name answers HTTP 400, and
// the capture then goes on without it.
const STANDARD_LINKS = new Map([
  ['tablepermission', [['adx_entitypermission_webrole', 'adx_webroleid']]],
  [
    'webpageaccesscontrolrule',
    [
      ['adx_webpageaccesscontrolrule_webrole', 'adx_webroleid'],
      ['adx_accesscontrolrule_publishingstate', 'adx_publishingstateid'],
    ],
  ],
  ['websiteaccess', [['adx_websiteaccess_webrole', 'adx_webroleid']]],
]);
/** Whether a field of a record links to a list of others. */
export const isLinkList = (field) => isRoleField(field) || field === 'accesscontrolrule_publishingstate';

const GET = Object.freeze({
  method: 'GET',
  maxRedirects: 0,
  timeout: TIMEOUT_MS,
  failOnStatusCode: false,
  headers: {
    accept: 'application/json',
    'odata-maxversion': '4.0',
    'odata-version': '4.0',
    prefer: `odata.maxpagesize=${PAGE_SIZE}`,
  },
});

// The same request, for rows whose lookups name their table and the row behind them.
const GET_ROWS = Object.freeze({
  ...GET,
  headers: {
    ...GET.headers,
    prefer: `${GET.headers.prefer},odata.include-annotations="${LOOKUP_TABLE},${FORMATTED_VALUE},${COUNT_EXCEEDED}"`,
  },
});

export const refused = (code, message) => Object.assign(new Error(message), { code });
const quoted = (text) => `'${text.replaceAll("'", "''")}'`;

/** The origin of an organisation address: HTTPS, except on this machine, and nothing but the origin. */
export function organisationOrigin(value) {
  const url = URL.parse(value);
  const isAllowed = url?.protocol === 'https:' || (url?.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (!isAllowed || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw refused(
      'invalid_argument',
      '--organisation must be the HTTPS origin of the Dataverse organisation, such as https://contoso-dev.crm4.dynamics.com.',
    );
  return url.origin;
}

/** The error in the body of a refused request, or null. */
function refusalOf(body) {
  try {
    return JSON.parse(body.toString('utf8')).error ?? null;
  } catch {
    return null;
  }
}

/**
 * The table that a refused request lacks the right to read, or null. It can be one that the request expands, and not the
 * one that it asks for. The rest of the message names the person.
 */
const unreadTable = (body) =>
  / is missing prvRead\w+ privilege [^']*for entity '(\w+)'/.exec(refusalOf(body)?.message)?.[1] ?? null;

/** The reader of one organisation, which can send GET requests only. `reads` lists what was asked, without the query. */
export function organisationReader(origin, request) {
  const reads = [];
  const signIn = (status) =>
    refused(
      'sign_in_required',
      `${origin} asked for a sign-in (HTTP ${status}). Sign in to the organisation in the browser of --cdp, then run the capture again. Nothing was stored.`,
    );
  /**
   * The JSON of an answer, or `{ status, table }` for a table or record that cannot be read (unreadTable). With
   * `optional`, any other refusal of the request is no failure either: `refusal` is then the code that the organisation
   * gives. With `unknownNames`, that holds for HTTP 400 alone, the answer to a name that the organisation does not know.
   */
  async function read(address, options = GET, { optional = false, unknownNames = false } = {}) {
    const url = new URL(address, origin + API);
    if (url.origin !== origin || !url.pathname.startsWith(API))
      throw refused('unexpected_address', `${origin} named a next page outside its Web API. Nothing was stored.`);
    const response = await request.fetch(url.href, options).catch(() => {
      // The text of the failure can hold the whole address.
      throw refused('capture_failed', `${origin}${url.pathname} did not answer. Nothing was stored.`);
    });
    const status = response.status();
    reads.push({ method: 'GET', path: url.pathname.replace(/systemusers\(.*/, 'systemusers(id)'), status });
    const type = String(response.headers()['content-type'] ?? '');
    if ((status >= 300 && status < 400) || status === 401 || /html/i.test(type)) throw signIn(status);
    if (status === 403 || status === 404) return { status, table: unreadTable(await response.body()) };
    if (status !== 200 && (optional || (unknownNames && status === 400)))
      return { status, refusal: refusalOf(await response.body())?.code ?? null };
    if (status !== 200)
      throw refused('capture_failed', `${origin}${url.pathname} answered HTTP ${status}. Nothing was stored.`);
    const body = await response.body();
    if (body.length > MAX_BYTES)
      throw refused('capture_failed', `${origin}${url.pathname} answered with more than 64 MiB. Nothing was stored.`);
    try {
      return { status, value: JSON.parse(body.toString('utf8')) };
    } catch {
      throw refused('capture_failed', `${origin}${url.pathname} answered with something other than JSON.`);
    }
  }
  /**
   * All rows of a set, or `{ status, table }` when it cannot be read. With `limit`, it stops after the page that exceeds
   * it, and `refuse` can end it after the first page: what it answers for that page is `refused`.
   */
  async function list(
    address,
    { limit = Infinity, lookups = false, refuse = async () => null, unknownNames = false } = {},
  ) {
    const rows = [];
    let next = address;
    let pages = 0;
    while (next && rows.length <= limit) {
      if (pages++ === MAX_PAGES) throw refused('capture_failed', `${origin} did not end its list. Nothing was stored.`);
      const { status, value, table } = await read(next, lookups ? GET_ROWS : GET, { unknownNames });
      if (!value) return { status, table };
      const isRefused = pages === 1 ? await refuse(value) : null;
      if (isRefused) return { status, refused: isRefused };
      rows.push(...(Array.isArray(value.value) ? value.value : []));
      next = value['@odata.nextLink'];
    }
    return { status: 200, rows };
  }
  return { origin, read, list, reads };
}

const SITE_SETS = {
  enhanced: { set: 'powerpagesites', id: 'powerpagesiteid', name: 'name', domain: 'primarydomainname' },
  standard: { set: 'adx_websites', id: 'adx_websiteid', name: 'adx_name', domain: 'adx_primarydomainname' },
};

/** The signed-in person: `{ id, name }`, where the name can be null. */
export async function readIdentity({ read, origin }) {
  const { value: who } = await read('WhoAmI');
  if (!who?.UserId) throw refused('capture_failed', `${origin} did not say who is signed in. Nothing was stored.`);
  const id = portalRecordId(who.UserId);
  const { value: user } = await read(`systemusers(${id})?$select=fullname`);
  return { id, name: user?.fullname ?? null };
}

/** The site with this ID and its data model, which the export may not state. */
export async function readSite({ read, list }, id, dataModel) {
  const models = dataModel === 'enhanced' ? ['enhanced', 'standard'] : ['standard', 'enhanced'];
  for (const model of models) {
    const { set, name, domain } = SITE_SETS[model];
    const { value } = await read(`${set}(${id})`);
    if (value) return { dataModel: model, id, name: value[name] ?? '', domain: value[domain] ?? null };
  }
  const found = [];
  for (const model of models) {
    const { set, id: key, name } = SITE_SETS[model];
    const { rows = [] } = await list(`${set}?$select=${key},${name}`);
    found.push(...rows.map((row) => `${row[name]} (${row[key]})`));
  }
  throw refused(
    'site_not_found',
    `The organisation has no readable website ${id}, the ID in the export. ` +
      (found.length ? `It has ${found.join(', ')}; name one with --website.` : 'This identity can read no website.'),
  );
}

function enhancedRecord(row) {
  let content = null;
  try {
    content = JSON.parse(row.content);
  } catch {
    // Reads as a record without fields, which says nothing about its links.
  }
  const isRead = content !== null && typeof content === 'object';
  return {
    ...(isRead ? content : { contentUnread: true }),
    id: portalRecordId(row.powerpagecomponentid),
    name: row.name ?? '',
    statecode: row.statecode ?? 0,
    languageId: portalRecordId(row._powerpagesitelanguageid_value),
  };
}

/** A row of the standard model under its column names; a lookup stands there as `_adx_x_value`. */
function standardRecord(row, kind, links) {
  const lookups = Object.entries(row)
    .map(([key, value]) => [/^_(\w+)_value$/.exec(key)?.[1], value])
    .filter(([name]) => name);
  const lists = links.map(([name, id]) => [name, row[name].map((linked) => portalRecordId(linked[id]))]);
  const fields = { ...row, ...Object.fromEntries([...lookups, ...lists]) };
  return {
    ...fields,
    id: portalRecordId(row[`adx_${componentIdField(kind)}`]),
    name: portalRecordName(row, kind) ?? '',
    languageId: portalRecordId(fields[`adx_${kind}languageid`]),
  };
}

/**
 * The rows of one kind in the standard data model with `links`, those of STANDARD_LINKS that the organisation gave. One
 * that it does not know is left out, the last one first.
 */
async function standardRows({ list }, id, kind) {
  const filter = encodeURIComponent(`_adx_websiteid_value eq ${id}`);
  let links = STANDARD_LINKS.get(kind) ?? [];
  for (;;) {
    const expand = links.map(([name, column]) => `${name}($select=${column})`).join(',');
    const expansion = expand ? `&$expand=${expand}` : '';
    const address = `${STANDARD_SETS.get(kind)}?$filter=${filter}${expansion}`;
    const answer = await list(address, { unknownNames: links.length > 0 });
    // A row names each list that was asked for, also an empty one. Without its name nothing was said about the links.
    const given = links.filter(([name]) => answer.rows?.every((row) => Array.isArray(row[name])));
    if (answer.status !== 400) return { ...answer, links: given };
    links = links.slice(0, -1);
  }
}

/**
 * The records of one kind on the site, or `{ status, table }` when they cannot be read. `linkLists` names the fields with
 * a list of links that were read, or is null when every record holds its own.
 */
async function readKind({ list }, { dataModel, id }, kind) {
  if (dataModel === 'enhanced') {
    const type = COMPONENT_TYPE_OF_KIND[kind];
    if (!type) return { status: null };
    const columns = 'powerpagecomponentid,name,content,statecode,_powerpagesitelanguageid_value';
    const filter = `_powerpagesiteid_value eq ${id} and powerpagecomponenttype eq ${type}`;
    const { status, rows, table } = await list(
      `powerpagecomponents?$select=${columns}&$filter=${encodeURIComponent(filter)}`,
    );
    return { status, table, records: rows?.map(enhancedRecord), linkLists: null };
  }
  if (!STANDARD_SETS.has(kind)) return { status: null };
  const { status, table, rows, links } = await standardRows({ list }, id, kind);
  return {
    status,
    table,
    records: rows?.map((row) => standardRecord(row, kind, links)),
    linkLists: links.map(([name]) => unprefixedField(name)),
  };
}

const ONE_TABLE = 'powerpagecomponent';
/** The table that holds a kind: one for all of them in the enhanced data model. */
const tableOf = ({ dataModel }, kind) =>
  dataModel === 'enhanced' ? ONE_TABLE : `adx_${componentIdField(kind).slice(0, -2)}`;

/**
 * Whether the person may read every row of a table, so that a list has all there are. These tables are owned by users:
 * with a right to some rows only, Dataverse leaves out the others and says nothing. The function gives the depth of
 * a privilege with that of the person's teams, and Global is every row of the organisation. Any refusal proves nothing.
 */
async function readsEveryRow({ read }, userId, table) {
  const optional = { optional: true };
  const definition = await read(
    `EntityDefinitions(LogicalName='${table}')?$select=LogicalName,Privileges`,
    GET,
    optional,
  );
  const name = definition.value?.Privileges?.find(({ PrivilegeType }) => PrivilegeType === 'Read')?.Name;
  if (!/^\w+$/.test(name ?? '')) return false;
  const depth = 'Microsoft.Dynamics.CRM.RetrieveUserPrivilegeByPrivilegeName';
  const { value } = await read(`systemusers(${userId})/${depth}(PrivilegeName='${name}')`, GET, optional);
  return Boolean(value?.RolePrivileges?.some(({ Depth }) => Depth === 'Global'));
}

/** The kinds of which the capture has every record, as far as the organisation can tell. */
async function provenComplete(site, kinds, readsAll) {
  const complete = [];
  for (const kind of kinds) if (await readsAll(tableOf(site, kind))) complete.push(kind);
  return complete;
}

/**
 * The fields with a list of links (without prefix) that can lack some: a standard list has only the records that the
 * person may read, and says nothing about the others.
 */
async function incompleteLists(read, linkLists, readsAll) {
  const incomplete = new Set();
  for (const [kind, rows] of read)
    for (const [name, column] of rows.length ? (STANDARD_LINKS.get(kind) ?? []) : []) {
      const field = unprefixedField(name);
      if (linkLists.get(kind)?.includes(field) && !(await readsAll(column.slice(0, -2)))) incomplete.add(field);
    }
  return incomplete;
}

const VALUES = 'environmentvariabledefinition_environmentvariablevalue';

/** The definitions of these variables, or `{ status, table }` when they cannot be read. */
async function readVariables({ list }, names) {
  const found = [];
  for (let start = 0; start < names.length; start += NAMES_PER_READ) {
    const filter = names
      .slice(start, start + NAMES_PER_READ)
      .map((name) => `schemaname eq ${quoted(name)}`)
      .join(' or ');
    const { status, table, rows } = await list(
      `environmentvariabledefinitions?$select=schemaname,type,secretstore,defaultvalue&$expand=${VALUES}($select=value)&$filter=${encodeURIComponent(filter)}`,
    );
    if (!rows) return { status, table };
    found.push(...rows);
  }
  return { status: 200, rows: found };
}

/**
 * Whether a value may never be stored or shown: by what the toolkit masks in logs, settings and corrections, and by the
 * names of what it is used for (secret-uses.mjs).
 */
export const isSecretValue = (kind, name, field, value, usedFor = []) =>
  Boolean(value) &&
  // Whether a record is active is no secret, whatever its name says.
  field !== 'statecode' &&
  (looksSecret(secretNameOf(kind, name, field, value), value) ||
    [...usedFor].some((use) => looksSecret(use, value) || literalSecretRule(use, value) !== null) ||
    literalSecretRule(kind === 'sitesetting' ? name : '', value) !== null ||
    holdsCredentialAddress(value) ||
    auditText(value, value.length) !== value);

/** What a capture holds of a value: null, the text, or a hash for the `reason` 'secret' or 'unclassified'. */
const stored = (value, reason, hash) => {
  if (value === null || value === '') return null;
  if (!reason) return { text: value };
  return { secret: true, ...(reason === 'unclassified' ? { unclassified: true } : {}), hash: hash(value) };
};

/**
 * Why a list of links in a capture can lack some, by its `incomplete`. In the enhanced data model the content of a component
 * names its web roles: without the key, or with an empty list, a page rule or website access has none, and a link between
 * two components gives none (recorded 2027-01-01, test/hosted-access-records.test.mjs).
 */
export const INCOMPLETE_LINKS = {
  rights: 'the signed-in person may not read every record that it can be linked to, so links can be missing',
  content: 'the content of the hosted record could not be read, so its links are not known',
};

/** The IDs of the web roles in a list of a record, sorted. */
export const roleIds = (value) =>
  [
    ...new Set(
      [value ?? []]
        .flat()
        .filter(Boolean)
        .map((role) => portalRecordId(role.adx_webroleid ?? role.mspp_webroleid ?? role)),
    ),
  ].toSorted((a, b) => (a < b ? -1 : 1));

/** The record IDs in the captured text of a link: one, or a list as JSON. */
export const linkedIds = (text) => {
  if (!text) return [];
  return (text.startsWith('[') ? JSON.parse(text) : [text]).map(portalRecordId);
};

function fieldText(record, field) {
  if (field === 'statecode') return Number(record.statecode) === 1 ? 'inactive' : 'active';
  return canonical(portalField(record, field));
}

const isBound = (record) => Number(portalField(record, 'source', 0)) === 1;
/** The variable that gives a site setting its value, or null. */
export const boundVariable = (record) => (isBound(record) ? portalField(record, 'envvar_schema') : null);

/** Why a table cannot be read, by the HTTP status of its answer. */
export const NOT_READABLE = {
  403: 'the signed-in person may not read this table',
  404: 'the organisation has no such table',
};
/** The same for an answer that can name the `table`. */
const whyUnread = ({ status, table }) =>
  status === 403 && table ? `the signed-in person may not read the table ${table}` : NOT_READABLE[status];

const variableOf = ({ schemaname }) => ({ name: schemaname });
const hasValueRow = (row) => Boolean(row[VALUES]?.length);
const variableText = (row) => canonical(row[VALUES]?.[0]?.value ?? row.defaultvalue);

// A text of the site that holds a shorter value holds it by chance.
export const MIN_REPEATED = 12;

const isNamedValue = (kind, field) => kind === 'environmentvariable' || (kind === 'sitesetting' && field === 'value');
// The fields that the site writes as markup. Any other text with the name of a value is code or data.
const MARKUP_FIELDS = new Set(['contentsnippet.value', 'webtemplate.source', 'webpage.copy']);
const PAGE_CODE = new Set([...MARKUP_FIELDS, 'webpage.customjavascript']);

/** What the sources here and the texts of the hosted site prove of the variables and settings (provenNames), and the
 * names of columns with capital letters that they use (casedColumnNames). */
async function provenHere({ read, rows, names, bindings, scope }) {
  const markup = [];
  const code = rows.map(variableText);
  for (const [kind, records] of read)
    for (const record of records)
      for (const field of scope.fields[kind].filter((name) => !isRoleField(name)))
        if (MARKUP_FIELDS.has(`${kind}.${field}`))
          markup.push({ place: placeOf(kind, record), text: fieldText(record, field) });
        else code.push(fieldText(record, field));
  const folders = scope.folders ?? [];
  const proven = await provenNames({
    names: [...names, ...(read.get('sitesetting') ?? []).map(({ name }) => name)],
    bindings: [...bindings, ...(scope.bindings ?? [])],
    folders,
    markup: markup.filter(({ text }) => text),
    code: code.filter(Boolean),
    renderedOf: (places) => renderedPlaces(scope.portal, read, places),
  });
  const pageCode = [...read].flatMap(([kind, records]) =>
    records.flatMap((record) =>
      scope.fields[kind].filter((field) => PAGE_CODE.has(`${kind}.${field}`)).map((field) => fieldText(record, field)),
    ),
  );
  return { proven, columnNames: await casedColumnNames({ folders, texts: pageCode.filter(Boolean) }) };
}

/**
 * Why a hosted value is kept as a hash, as `(kind, record, field, value)`: 'secret' by its own name, type and text, by what
 * uses it here or on the hosted site, or because it repeats a value that is one. 'unclassified' is a variable or a setting
 * that nothing proves harmless (`proven`, harmless-values.mjs) and that nobody named as plain, and a text that repeats it.
 */
function secrecy({ read, rows, names, bindings, scope, proven, columnNames }) {
  const settings = (read.get('sitesetting') ?? []).map(({ name }) => name);
  const uses = valueUses([...names, ...settings], {
    bindings,
    texts: [...read].flatMap(([kind, records]) =>
      records.flatMap((record) => scope.fields[kind].map((field) => fieldText(record, field))),
    ),
    secrets: rows.filter(isSecretDefinition).map(({ schemaname }) => schemaname),
    known: scope.uses,
  });
  const defined = new Set(rows.map(({ schemaname }) => schemaname.toLowerCase()));
  // The value that a setting keeps beside a variable that cannot be read may be that of a secret one.
  const isUnknown = (record) => isBound(record) && !defined.has(String(boundVariable(record)).toLowerCase());
  const judged = (kind, record, field, value) => {
    const isSetting = kind === 'sitesetting' && field === 'value';
    if (isSetting && isUnknown(record)) return true;
    const usedFor = isSetting || kind === 'environmentvariable' ? uses.get(String(record.name).toLowerCase()) : [];
    return isSecretValue(kind, record.name, field, value, usedFor) || scope.isSecret(kind, record, field);
  };
  const plain = new Set((scope.plain ?? []).map((name) => name.toLowerCase()));
  const recordIds = new Set([...(scope.recordIds ?? []), ...[...read.values()].flat().map(({ id }) => id)]);
  const isPlain = (kind, { name }, value) =>
    plain.has(String(name).toLowerCase()) || isHarmless({ kind, name }, value, { proven, recordIds, columnNames });
  const repeated = { secret: new Set(), unclassified: new Set() };
  const reasonOf = (kind, record, field, value) => {
    if (judged(kind, record, field, value)) return 'secret';
    return value && isNamedValue(kind, field) && !isPlain(kind, record, value) ? 'unclassified' : null;
  };
  const collect = (kind, record, value) => {
    if (value?.length >= MIN_REPEATED) repeated[reasonOf(kind, record, 'value', value)]?.add(value);
  };
  for (const record of read.get('sitesetting') ?? []) collect('sitesetting', record, fieldText(record, 'value'));
  for (const row of rows) collect('environmentvariable', variableOf(row), variableText(row));
  const repeats = (reason, value) => Boolean(value) && [...repeated[reason]].some((text) => value.includes(text));
  return (kind, record, field, value) => {
    if (field === 'statecode') return null;
    const own = reasonOf(kind, record, field, value);
    if (own === 'secret' || repeats('secret', value)) return 'secret';
    return own ?? (!isNamedValue(kind, field) && repeats('unclassified', value) ? 'unclassified' : null);
  };
}

function capturedRecord(kind, record, { linkLists, incomplete, fields, reasonFor, hash }) {
  const { id, name, languageId } = record;
  const variable = kind === 'sitesetting' ? boundVariable(record) : null;
  const readable = fields.filter((field) => !isLinkList(field) || !linkLists || linkLists.includes(field));
  const lacks = (field) => {
    if (record.contentUnread) return { incomplete: 'content' };
    return incomplete.has(field) ? { incomplete: 'rights' } : {};
  };
  const values = readable.map((field) => {
    if (isRoleField(field)) return [field, { text: roleIds(portalField(record, field)).join(','), ...lacks(field) }];
    const value = fieldText(record, field);
    const held = stored(value, reasonFor(kind, record, field, value), hash);
    return [field, isLinkList(field) ? { text: null, ...held, ...lacks(field) } : held];
  });
  return {
    id,
    name,
    ...(languageId ? { languageId } : {}),
    ...(variable ? { variable } : {}),
    values: Object.fromEntries(values),
  };
}

/**
 * The configuration of the hosted site as a capture, which holds no secret. `scope` says what to read: `fields` (kind to
 * a list of fields) and `variables` (names), and what is known here: `isSecret(kind, record, field)`, in `uses` what each
 * variable and setting is used for, and for the proof that a value is harmless the source `folders`, the `bindings` of
 * settings to variables, the `recordIds`, the names that a person marked as `plain`
 * and the imported `portal`, whose pages tell which hosted texts are written.
 * `reader` is that of the organisation (organisationReader), `website` what readSite gives of the site and `key` the one
 * that hashes a secret (valueHash).
 */
export async function readHostedConfiguration({ reader, website: site, key, scope, now = new Date() }) {
  const { hash } = key;
  const identity = await readIdentity(reader);
  const read = new Map();
  const notReadable = {};
  const linkLists = new Map();
  for (const kind of Object.keys(scope.fields)) {
    const { status, table, records: rows, linkLists: lists } = await readKind(reader, site, kind);
    linkLists.set(kind, lists);
    if (rows) read.set(kind, rows);
    else notReadable[kind] = whyUnread({ status, table }) ?? 'this kind of record cannot be read from this data model';
  }
  const asked = new Map();
  const readsAll = async (table) => {
    if (!asked.has(table)) asked.set(table, await readsEveryRow(reader, identity.id, table));
    return asked.get(table);
  };
  const completeKinds = await provenComplete(site, read.keys(), readsAll);
  const incomplete = await incompleteLists(read, linkLists, readsAll);
  const settings = read.get('sitesetting') ?? [];
  const bindings = settings.flatMap((record) => {
    const variable = boundVariable(record);
    return variable ? [[record.name, variable]] : [];
  });
  const bound = bindings.map(([, name]) => name);
  const names = [...new Map([...scope.variables, ...bound].map((name) => [name.toLowerCase(), name])).values()];
  const { status, table, rows } = await readVariables(reader, names);
  if (!rows) notReadable.environmentvariable = whyUnread({ status, table });
  else if (await readsAll('environmentvariabledefinition')) completeKinds.push('environmentvariable');
  // A variable shows its default when the row with its value is left out.
  const isValueKnown = (row) => hasValueRow(row) || readsAll('environmentvariablevalue');
  // Every value is judged once all that can use it is known, here and on the hosted site.
  const known = { read, rows: rows ?? [], names, bindings, scope };
  const { proven, columnNames } = await provenHere(known);
  const reasonFor = secrecy({ ...known, proven, columnNames });
  const records = Object.fromEntries(
    [...read].map(([kind, found]) => [
      kind,
      found.map((record) =>
        capturedRecord(kind, record, {
          linkLists: linkLists.get(kind),
          incomplete,
          fields: scope.fields[kind],
          reasonFor,
          hash,
        }),
      ),
    ]),
  );
  const variables = [];
  for (const row of rows ?? []) {
    const value = variableText(row);
    const reason = reasonFor('environmentvariable', variableOf(row), 'value', value);
    const unread = (await isValueKnown(row)) ? {} : { valueUnread: true };
    variables.push({ name: row.schemaname, type: row.type ?? null, value: stored(value, reason, hash), ...unread });
  }
  return {
    version: CAPTURE_VERSION,
    capturedAt: now.toISOString(),
    organisation: reader.origin,
    dataModel: site.dataModel,
    website: { id: site.id, name: site.name, domain: site.domain },
    identity: identity.name,
    fields: scope.fields,
    records,
    // The kinds of which a record that is not here is not on the site either. Of any other the person may lack a right.
    completeKinds,
    hashKey: key.id,
    variables: { asked: names, found: variables },
    proven: Object.fromEntries([...proven].toSorted(([a], [b]) => a.localeCompare(b, 'en'))),
    columnNames: [...columnNames].toSorted((a, b) => a.localeCompare(b, 'en')),
    notReadable,
    reads: reader.reads,
  };
}
