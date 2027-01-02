// What a correction needs to create a record that only the hosted site has, and what that record grants. The links of the
// record are checked: each must lead to a record of the export or to another one that a correction can create.
import { accessFacts, decidesAccess } from './access-facts.mjs';
import { isRecordId, isRoleField } from './corrections.mjs';
import { UNCLASSIFIED } from './harmless-values.mjs';
import {
  FLAG_FIELDS,
  HOSTED_FIELDS,
  RECORD_FIELDS,
  INCOMPLETE_LINKS,
  isLinkList,
  linkedIds,
} from './hosted-configuration.mjs';
import { tableLinks } from './record-links.mjs';

const ACCESS_FLAGS = {
  managecontentsnippets: 'manage content snippets',
  managesitemarkers: 'manage site markers',
  manageweblinksets: 'manage web link sets',
  previewunpublishedentities: 'preview unpublished content',
};
const FLAGS = new Set([...FLAG_FIELDS, 'isroot', 'hiddenfromsitemap']);
const NUMBERS = new Set(['scope', 'right', 'displayorder']);
// What the record has where the capture states nothing.
const DEFAULTS = {
  contentsnippet: { value: '' },
  sitesetting: { value: '' },
  webtemplate: { source: '' },
  webrole: { anonymoususersrole: false, authenticatedusersrole: false },
  // Without a web role, which the entry states: nobody is named.
  webpageaccesscontrolrule: { webpageaccesscontrolrule_webrole: [] },
  websiteaccess: { websiteaccess_webrole: [] },
};
// Without these fields the record is nowhere, or the importer does not take it.
const NEEDED = {
  sitemarker: ['pageid'],
  webfile: ['partialurl', 'parentpageid'],
  webpage: ['partialurl', 'parentpageid', 'pagetemplateid'],
  tablepermission: ['entitylogicalname', 'scope'],
  webpageaccesscontrolrule: ['webpageid', 'right'],
};
const SCOPES = {
  756150000: { name: 'global', needs: [] },
  756150001: { name: 'contact', needs: ['contactrelationship'] },
  756150002: { name: 'account', needs: ['accountrelationship'] },
  756150003: { name: 'parent', needs: ['parententitypermission', 'parentrelationship'] },
  756150004: { name: 'self', needs: [] },
  756150005: { name: 'custom', needs: ['permissionfetchxml'] },
};

const textOf = ({ values }, field) => values[field]?.text ?? null;
const isOn = (hosted, field) => String(textOf(hosted, field)).toLowerCase() === 'true';
/** The IDs that a field of a hosted record links to. */
const idsOf = (hosted, field) =>
  isRoleField(field) ? (textOf(hosted, field) ?? '').split(',').filter(Boolean) : linkedIds(textOf(hosted, field));
/** Whether a hosted page is the content of another one in one language. */
const isContentPage = (kind, hosted) => kind === 'webpage' && Boolean(textOf(hosted, 'rootwebpageid'));

/** The captured text in the type that an export has for it. */
function typed(field, text) {
  if (FLAGS.has(field) && /^(?:true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  return NUMBERS.has(field) && /^-?\d{1,10}$/.test(text) ? Number(text) : text;
}

/** Why no correction can stand for a record, whatever its links are, or null. */
function unfit({ kind, hosted, twice, hasName, holdsSecret, unclassified, language }, { hasLanguage }) {
  const { name, variable, values } = hosted;
  if (!HOSTED_FIELDS.has(kind) && !RECORD_FIELDS.has(kind))
    return `a capture does not hold all that a new ${kind} needs`;
  if (twice) return `twice on the hosted site: ${twice.join(' and ')}; one of them has to go there`;
  if (hasName) return 'the export has this name on a record with another ID';
  if (variable) return `the hosted setting takes its value from the variable ${variable}`;
  const hidden = Object.values(values).filter((value) => value?.secret);
  if (holdsSecret || hidden.some((value) => !value.unclassified)) return 'secret';
  if (unclassified || hidden.length) return UNCLASSIFIED;
  if (!name.trim() || name.includes('*') || isRecordId(name)) return 'its name cannot stand in a correction';
  const lists = [...(HOSTED_FIELDS.get(kind) ?? []), ...(RECORD_FIELDS.get(kind) ?? [])].filter(isLinkList);
  const unread = lists.find((field) => !Object.hasOwn(values, field));
  if (unread) return `the capture could not read the ${tableLinks(kind)[unread]} records that it is linked to`;
  const incomplete = lists.map((field) => values[field]?.incomplete).find(Boolean);
  if (incomplete) return INCOMPLETE_LINKS[incomplete];
  if (isContentPage(kind, hosted) && !language) return 'it is the content of a page and names no language';
  if (language && !hasLanguage(hosted.languageId)) return `the export does not have its language ${language}`;
  return null;
}

/** What the record lacks, or null. */
function lacking(kind, hosted, fields) {
  const scope = kind === 'tablepermission' && Object.hasOwn(fields, 'scope') ? SCOPES[fields.scope] : null;
  if (scope === undefined) return 'its scope is not a known one';
  const needed = isContentPage(kind, hosted) ? [] : (NEEDED[kind] ?? []);
  const missing = [...needed, ...(scope?.needs ?? [])].filter((field) => !Object.hasOwn(fields, field));
  if (missing.length) return `the hosted record has no ${missing.join(' and no ')}`;
  return Object.keys(fields).length ? null : 'the hosted record states nothing';
}

/**
 * How each record that only the hosted site has is created, by its ID: `{ fields, needs, access }` with the fields of
 * `create`, the IDs of the other new records that it names and whether it decides who may read or write; or `{ why }`: why
 * no correction can state it. `rows` are those of the hosted-only records. `localId(table, id)` gives the local ID of a
 * hosted record, or null, `nameOf(table, id)` its name and `hasLanguage(id)` whether the export has a language.
 */
export function creationPlans(rows, context) {
  const byId = new Map(rows.map((row) => [row.recordId, row]));
  const plans = new Map();
  const linked = (table, id) => {
    const local = context.localId(table, id);
    if (local) return { id: local };
    const name = `${table} ${context.nameOf(table, id)}`;
    if (byId.get(id)?.kind !== table) return { why: `it names the ${name}, which the export does not have` };
    return planOf(byId.get(id)).why ? { why: `it names the ${name}, which is left out too` } : { id, isNew: true };
  };
  function planOf(row) {
    if (!plans.has(row.recordId)) {
      // A record above itself would ask for its own plan.
      plans.set(row.recordId, { why: 'it is above itself' });
      plans.set(row.recordId, builtPlan(row));
    }
    return plans.get(row.recordId);
  }
  function builtPlan(row) {
    const { kind, hosted } = row;
    const why = unfit(row, context);
    if (why) return { why };
    const fields = { ...DEFAULTS[kind] };
    const needs = [];
    const known = new Set([...(RECORD_FIELDS.get(kind) ?? []), ...(HOSTED_FIELDS.get(kind) ?? [])]);
    known.delete('statecode');
    for (const field of known) {
      const text = textOf(hosted, field);
      if (!text) continue;
      const table = tableLinks(kind)[field];
      if (!table) {
        fields[field] = typed(field, text);
        continue;
      }
      // A list of links can be empty.
      if (text === '[]') continue;
      const links = idsOf(hosted, field).map((id) => linked(table, id));
      const broken = links.find((link) => link.why);
      if (broken) return broken;
      needs.push(...links.filter(({ isNew }) => isNew).map(({ id }) => id));
      const isList = isRoleField(field) || text.startsWith('[');
      fields[field] = isList ? links.map(({ id }) => id) : links[0].id;
    }
    if (isContentPage(kind, hosted)) fields.isroot = false;
    const incomplete = lacking(kind, hosted, fields);
    if (incomplete) return { why: incomplete };
    return { fields, needs: [...new Set(needs)], access: isAccess(kind, hosted, fields) };
  }
  for (const row of rows) planOf(row);
  return plans;
}

/** Whether the corrections ask for `changesAccess` on such a new record (corrections-apply.mjs). */
function isAccess(kind, { id, name }, fields) {
  const isNew = { isNew: true };
  const record = { kind, id, name, ...(kind === 'webpage' ? { isroot: true } : {}), ...fields };
  return decidesAccess(kind, name, Object.keys(fields), isNew) || accessFacts(kind, record, isNew) !== '';
}

const PERMISSIONS = { read: 'read', write: 'write', create: 'create', delete: 'delete', append: 'append' };

function permissionGrant(hosted, { names }) {
  const rights = Object.entries({ ...PERMISSIONS, appendto: 'append to' }).filter(([field]) => isOn(hosted, field));
  const scope = SCOPES[textOf(hosted, 'scope')]?.name ?? 'unknown';
  const table = textOf(hosted, 'entitylogicalname') ?? 'an unnamed table';
  const parent = names('parententitypermission');
  const below = parent && scope === 'parent' ? ` below ${parent}` : '';
  return (
    `${rights.map(([, word]) => word).join(', ') || 'no right'} on ${table} in the scope ${scope}` +
    `${below}, for ${names('entitypermission_webrole') || 'no web role of its own'}`
  );
}

function grantedRoles({ values }, field, names) {
  if (!Object.hasOwn(values, field) || values[field]?.incomplete) return 'web roles that were not all read';
  return names(field) || 'no web role';
}

function ruleGrant(hosted, { names }) {
  const right =
    { 1: 'the right to change', 2: 'the only right to read' }[textOf(hosted, 'right')] ?? 'an unknown right on';
  const roles = grantedRoles(hosted, 'webpageaccesscontrolrule_webrole', names);
  const files = textOf(hosted, 'scope') === '2' ? ', without the files directly below it' : '';
  return `${right} the page ${names('webpageid') || 'that it does not name'} and the pages below it${files}, for ${roles}`;
}

function roleGrant(hosted) {
  if (isOn(hosted, 'anonymoususersrole')) return 'its rights to every visitor who is not signed in';
  if (isOn(hosted, 'authenticatedusersrole')) return 'its rights to every signed-in visitor';
  return 'its rights to its members, whom a capture never reads';
}

function pageGrant(hosted, { names, language }) {
  const state = names('publishingstateid');
  const shown = state ? `, in the publishing state ${state}` : '';
  if (isContentPage('webpage', hosted))
    return `the ${language ?? ''} text of the page ${names('rootwebpageid')}${shown}`;
  return `a page at ${textOf(hosted, 'partialurl') ?? 'no address'} below ${names('parentpageid') || 'no page'}${shown}`;
}

const GRANTS = {
  tablepermission: permissionGrant,
  webpageaccesscontrolrule: ruleGrant,
  webrole: roleGrant,
  webpage: pageGrant,
  webfile: (hosted, { names }) =>
    `a file at ${textOf(hosted, 'partialurl') ?? 'no address'} below ${names('parentpageid') || 'no page'}`,
  websiteaccess(hosted, { names }) {
    const rights = Object.entries(ACCESS_FLAGS).filter(([field]) => isOn(hosted, field));
    const roles = grantedRoles(hosted, 'websiteaccess_webrole', names);
    return `${rights.map(([, word]) => word).join(', ') || 'no right'}, for ${roles}`;
  },
};

/** What a record that only the hosted site has gives to a visitor, in words, or null where that is not to be shown. */
export function grantOf({ kind, hosted, language, holdsSecret, unclassified }, { nameOf }) {
  const isHidden = holdsSecret || unclassified || Object.values(hosted.values).some((value) => value?.secret);
  if (isHidden || !Object.hasOwn(GRANTS, kind)) return null;
  const names = (field) =>
    idsOf(hosted, field)
      .map((id) => nameOf(tableLinks(kind)[field], id))
      .toSorted((a, b) => a.localeCompare(b, 'en'))
      .join(', ');
  return GRANTS[kind](hosted, { names, language });
}
