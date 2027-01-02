// Page code against the Web API field lists: a request that names a column which Webapi/<table>/fields does not name is
// refused with 403 90040101. The list is compared as the portal compares it (mirage/lib/webapi-policy.mjs).
import { booleanValue, isActive, isEnvironmentBacked, tablesWithSettings, textValue } from './record-rules.mjs';
import { pageRequests } from './webapi-requests.mjs';
import { correctedUnits } from './code-corrections.mjs';
import { coveringCorrection, quotedEntries, settingsOfRun } from './settings-corrections.mjs';
import { profileSettings } from './settings-profile.mjs';
import { unreachableText } from './webapi-reachability.mjs';
import { LocalRun } from './webapi-local-run.mjs';
import { webApiTables } from './webapi-tables.mjs';

const webApiReference =
  'https://learn.microsoft.com/power-pages/configure/web-api-overview#site-settings-for-the-web-api';
const RULE = 'PP-API-006';

export const webApiFieldRules = [
  {
    id: RULE,
    title: 'Web API request for a column outside the field list',
    severity: 'warning',
    category: 'reliability',
    confidence: 'medium',
    message:
      'Page code names a column that the Web API field list of its table does not name. The portal refuses the whole request with 403 90040101.',
    remediation:
      "The portal's owner must add the column to the site setting on the site, or the code must stop asking for it. The correction entry changes the local run only, never the site.",
    references: [webApiReference],
  },
];

/** The settings of one site with the values and the state that the selected profile gives them. */
function siteSettings(records, profile) {
  return records.map((record) => {
    const patch = profilePatch(record, profile);
    return {
      name: textValue(record.fields.name),
      id: recordId(record.fields),
      value: patch?.value ?? record.fields.value,
      active: isActive({ fields: { ...record.fields, ...patch } }),
      // A profile's value replaces what an environment variable would give.
      unresolved: patch?.value === undefined && isEnvironmentBacked(record),
      fromProfile: patch?.value !== undefined,
      record,
    };
  });
}

/** The settings by lower-case name: the active ones, and without one that a correction switched off, which has no value. */
function settingsByName(settings) {
  const byName = new Map();
  for (const entry of settings) {
    const key = entry.name.toLowerCase();
    if (entry.active) byName.set(key, byName.has(key) ? { ...entry, unresolved: true } : entry);
  }
  for (const entry of settings) {
    const key = entry.name.toLowerCase();
    if (!entry.active && entry.changedBy?.length && !byName.has(key))
      byName.set(key, { ...entry, value: '', unresolved: false, isOff: true });
  }
  return byName;
}

const recordId = (fields) => textValue(fields.id ?? fields.sitesettingid).toLowerCase();
function profilePatch(record, profile) {
  const id = recordId(record.fields);
  const matches = (profile?.settings ?? []).filter((patch) =>
    patch.id ? patch.id === id : patch.name === textValue(record.fields.name),
  );
  return matches.length ? Object.assign({}, ...matches.map(({ fields }) => fields)) : null;
}

/** What the settings say about a table: `{ reason }` when nothing can be checked, else its list. */
function fieldList(settings, table) {
  const entry = (suffix) => settings.get(`webapi/${table}/${suffix}`);
  const view = entry('usefieldsfromview');
  const fields = entry('fields');
  const value = textValue(fields?.value);
  const names = new Set(value.split(',').map((name) => name.trim()));
  const open = [view, fields].find((item) => item?.unresolved);
  if (open) return { reason: 'setting-not-resolved', from: open };
  if (booleanValue(view?.value) === true) return { reason: 'columns-from-view', from: view, names };
  // A correction that empties the list leaves a table that lets no column through.
  if (!value && !fields?.changedBy?.length) return { reason: 'no-field-list' };
  if (fields.isOff) return { reason: 'list-switched-off', from: fields };
  if (value === '*') return { reason: 'every-column-listed', from: fields };
  return {
    table,
    setting: fields.name,
    id: fields.id,
    value,
    fromProfile: fields.fromProfile,
    record: fields.record,
    names,
  };
}

/** Why the Web API of a table cannot be used or judged, as fieldList gives it, or null. */
function notEnabled(settings, table) {
  const from = settings.get(`webapi/${table}/enabled`);
  if (from?.unresolved) return { reason: 'setting-not-resolved', from };
  return booleanValue(from?.value) === true ? null : { reason: 'table-not-enabled', from };
}

const isWrite = (method) => ['post', 'patch', 'put', 'delete'].includes(method);
const isRead = ({ methods, readsByDefault: byDefault }) =>
  byDefault || methods.includes('get') || !methods.some((method) => isWrite(method));
const isSent = ({ option }) => option === 'body' || option === '$ref';

// A read finds a lookup's logical name through its listed _x_value; that name itself, and a name that is written, must be
// listed as they are. FetchXML asks for the logical name of a lookup, also when the query names it _x_value.
function isListed({ names }, { column, option }) {
  if (names.has(column)) return true;
  if (option === 'body' || option === '$ref') return false;
  if (option !== 'fetchXml') return names.has(`_${column}_value`);
  const logical = /^_(.+)_value$/.exec(column)?.[1];
  return logical !== undefined && names.has(logical);
}

class SiteCheck {
  /**
   * `caseFindings` has the bound names that PP-API-005 reports, by the record of the field list. `readsWildcard` is for the
   * site of a local run: whether it answers reads of a table whose field list is `*`.
   */
  constructor(settings, tables, caseFindings, { readsWildcard = false } = {}) {
    Object.assign(this, { settings, tables, caseFindings, readsWildcard });
  }

  /** The same site with another value of one of its field lists. */
  withList({ setting: name, id, record }, value) {
    const settings = new Map(this.settings);
    const key = name.toLowerCase();
    const changedBy = this.settings.get(key)?.changedBy ?? [];
    settings.set(key, { name, id, record, value, changedBy: changedBy.length ? changedBy : [null] });
    return new SiteCheck(settings, this.tables, this.caseFindings, this);
  }

  /** The entries that changed a setting. */
  changedBy(name) {
    return this.settings.get(name.toLowerCase())?.changedBy ?? [];
  }

  /**
   * What a run refuses of a table, or leaves open, because a correction changed the setting `from`, as an item beside the
   * missing columns; nothing when the source has it so. Without a `use` it is the whole request.
   */
  refusal(table, { reason, from }, { at, ...use }) {
    if (!from?.changedBy?.length) return [];
    const setting = this.settings.get(`webapi/${table}/fields`)?.name ?? `Webapi/${table}/fields`;
    const refused = { reason, setting: from.name, entries: from.changedBy };
    return [{ column: null, option: null, ...use, at, table, list: { table, setting }, refused }];
  }

  /** Whether a run refuses a table because its field list is `*`: only when it reads the table itself, not by $expand. */
  refusesWildcard(request, { table, root, option, path = [] }) {
    if (this.readsWildcard || isSent({ option }) || !isRead(request)) return false;
    return option === 'fetchXml' || (table === root && !path.length);
  }

  /** The table a query option's column belongs to, through the navigation properties before it. */
  owner(table, path) {
    let owner = table;
    for (const step of path) owner = owner && this.tables.target(owner, step);
    return owner;
  }

  // A write asks the list of the table itself for every column (mirage/lib/webapi-policy.mjs assertWriteListed).
  listFor({ table, column, option }) {
    return fieldList(this.settings, isSent({ option }) ? table : this.tables.listedBy(table, column));
  }

  /** The columns of a request that its table's list does not name; what cannot be told is added to `reasons`. */
  missing(request, reasons) {
    const root = this.tables.ofSet(request.entitySet);
    if (!root) return reasons.add('table-not-known') && [];
    const whole = { at: request.index };
    const disabled = notEnabled(this.settings, root);
    if (disabled) return reasons.add(disabled.reason) && this.refusal(root, disabled, whole);
    const own = fieldList(this.settings, root);
    if (own.reason === 'every-column-listed' && this.refusesWildcard(request, { table: root, root })) {
      const refused = this.refusal(root, own, whole);
      if (refused.length) return refused;
    }
    const uses = [
      ...request.columns.map((use) => ({ ...use, table: use.table ?? this.owner(root, use.path) })),
      ...request.sent.map((use) => ({ ...use, table: root, option: use.reference ? '$ref' : 'body' })),
      ...this.unnamedLookups(request, root),
    ];
    if (!uses.length && own.reason) reasons.add(own.reason);
    return uses.flatMap((use) => {
      if (!use.table) return reasons.add('related-table-not-known') && [];
      const list = this.listFor(use);
      if (list.reason) return reasons.add(list.reason) && this.unjudged(request, use, list, root);
      if (isListed(list, use) || this.isCaseFinding(list, use)) return [];
      if (this.isDisplayName(use)) return reasons.add('display-name-column') && [];
      return [{ ...use, list }];
    });
  }

  /** The refusal of a use whose column no list judges: none for one that the corrected setting lets through. */
  unjudged(request, use, list, root) {
    if (list.reason === 'every-column-listed' && !this.refusesWildcard(request, { ...use, root })) return [];
    if (list.reason === 'columns-from-view' && isListed(list, use)) return [];
    return this.refusal(use.table, list, { at: request.index, ...use });
  }

  // FetchXML may name the text of a choice or a lookup (x_statusname). The portal leaves such a name of the first table out
  // instead of refusing it, so only a column that the sources declare counts as one.
  isDisplayName({ table, column, attribute }) {
    return attribute === true && column.endsWith('name') && this.tables.hasColumn(table, column) !== true;
  }

  /** A read without $select asks for _x_value of each listed lookup. */
  unnamedLookups(request, root) {
    if (!request.selectLess) return [];
    return [...(fieldList(this.settings, root).names ?? [])]
      .filter((name) => this.tables.isLookup(root, name))
      .map((name) => ({ table: root, column: `_${name}_value`, option: 'a read without $select' }));
  }

  // A bound name that the list holds only in another letter case, when PP-API-005 reports it for this list.
  isCaseFinding({ names, record }, { column, bind }) {
    if (!bind || !this.caseFindings?.get(record)?.has(column)) return false;
    return [...names].some((name) => name.toLowerCase() === column.toLowerCase());
  }
}

/** Where a request names a column, for the line of the finding; the request itself when a constant holds the name. */
function placeOf(unit, request, { at, column }) {
  if (at !== undefined) return at;
  const found = new RegExp(String.raw`(?<!\w)${column}(?!\w)`).exec(unit.text.slice(request.index, request.end));
  return found ? request.index + found.index : request.index;
}

const slug = (text) => text.toLowerCase().replaceAll(/[^a-z\d]+/g, '-');
const both = (names) => names.join(' and ');
const isRelationship = ({ option }) => option === '$ref';
const distinct = (values) => [...new Set(values)];
const columnsOf = (uses) => distinct(uses.filter((use) => !isRelationship(use)).map(({ column }) => column));
const relationshipsOf = (uses) => distinct(uses.filter(isRelationship).map(({ column }) => column));

/** The one correction entry that a table needs: every column that its requests lack, then the relationships. */
function correctionEntry({ setting, table }, uses) {
  const [columns, relationships] = [columnsOf(uses), relationshipsOf(uses)];
  const asked = [
    ...(columns.length ? [both(columns)] : []),
    ...(relationships.length ? [`the relationship ${both(relationships)}`] : []),
  ].join(', and for ');
  const reason = `Page code asks for ${asked}, and the field list does not name it.`;
  return `- { id: ${slug(table)}-fields, purpose: fixes-defect, reason: '${reason}', defect: '', changesAccess: true, target: { sitesetting: ${setting} }, include: [${distinct([...columns, ...relationships]).join(', ')}] }`;
}

/** `x_total ($select, body), x_code ($filter)`: every name once, with all the ways in which the requests use it. */
function shownNames(uses) {
  const options = Map.groupBy(uses, ({ column }) => column);
  return [...options]
    .map(([name, own]) => `${name} (${distinct(own.map(({ option }) => option)).join(', ')})`)
    .join(', ');
}

/** The value of a setting in the export or in another profile, for a correction that takes it from there. */
const settingLookup =
  ({ record }, profiles) =>
  ({ profile }) => {
    if (profile === undefined) return record.fields.value;
    if (!profiles?.profiles?.[profile]) return undefined;
    const own = profileSettings(profiles, profile);
    return own.unread.length ? undefined : (profilePatch(record, own)?.value ?? record.fields.value);
  };

/** What corrected code asks for beyond what the finding reports, and what the run lacks in the lists of other tables. */
function brokenText({ list, uses }, asked, elsewhere) {
  const known = new Set(uses.map(({ column }) => column));
  const added = distinct(asked.map(({ column }) => column)).filter((column) => !known.has(column));
  const others = Map.groupBy(elsewhere, (use) => use.list.setting);
  return [
    ...(added.length
      ? [`The corrected code asks for ${both(added)}, which ${list.setting} does not name either. `]
      : []),
    ...[...others].map(
      ([setting, own]) =>
        `The corrected request still fails: ${setting} does not name ${both(distinct(own.map(({ column }) => column)))}. `,
    ),
  ].join('');
}

const REFUSED = {
  'table-not-enabled': ({ table }, setting) =>
    `so ${setting} does not enable the table and the local run refuses every request to ${table} (404 9004010C)`,
  'every-column-listed': ({ table }, setting) =>
    `so ${setting} is * and the local run refuses every read of ${table} (403 90040122, WebApiWildcardDeprecated). Name the columns instead`,
  'list-switched-off': ({ table }, setting) =>
    `so ${setting} is not active and the local run lets no column of ${table} through (403 90040101)`,
  'columns-from-view': ({ table }, setting, columns) =>
    `so ${setting} adds the columns of the view Power Pages Web API Columns of ${table}, which is not read here: check that it has ${columns}`,
  'setting-not-resolved': (_list, setting) =>
    `and what ${setting} has then cannot be told here: check that the requests are let through`,
};

/** What the corrected settings of a run refuse, or leave open, one sentence for each of them. */
function refusedText(uses) {
  const settings = Map.groupBy(uses, ({ refused }) => `${refused.reason} ${refused.setting}`);
  return [...settings.values()]
    .map((own) => {
      const [{ refused, list }] = own;
      const columns = both(distinct(own.map(({ column }) => column)));
      return `The project's correction ${quotedEntries(refused.entries)} applies, ${REFUSED[refused.reason](list, refused.setting, columns)}.`;
    })
    .join(' ');
}

const swappedText = ({ setting }, entries) =>
  `The project's correction ${quotedEntries(entries)} gives the local run another ${setting}, which has every name (status: applied).`;

/**
 * What the local run already corrects of a finding: `{ entries, text }`, with `entries` only when its corrected requests
 * lack nothing in the corrected lists. Without corrections there is no `run`.
 */
function localCorrection(group, hasUsedCode, { profile, corrections, run }) {
  const { list, uses } = group;
  const isOwn = (use) => use.list.setting === list.setting;
  // What is asked with the corrected code and the list as it is, then what is left with the corrected list too.
  const lacking = run?.lacks(group, list.value) ?? uses;
  const asked = lacking.filter(isOwn);
  const left = run?.lacks(group) ?? uses;
  const code = distinct(uses.flatMap((use) => run?.codeEntries(use, lacking) ?? []));
  const codeText = code.length ? `The project's correction ${quotedEntries(code)} changes the code that asks. ` : '';
  if (code.length && !asked.length && !left.length)
    return { entries: code, text: `${codeText.trimEnd().slice(0, -1)} (status: applied).` };
  const elsewhere = left.filter((use) => !isOwn(use));
  const intro = codeText + brokenText(group, asked, elsewhere);
  const setting = {
    ...list,
    lookup: settingLookup(list, corrections?.profiles),
    lacks: (value) => distinct((run?.lacks(group, value) ?? uses).filter(isOwn).map(({ column }) => column)),
  };
  const columns = distinct(asked.map(({ column }) => column));
  const isOpen = asked.length > 0 || left.some(isOwn);
  const refused = left.filter((use) => use.refused);
  if (refused.length) return { text: codeText + refusedText(refused) };
  const covering = isOpen ? coveringCorrection(corrections, setting, columns, profile?.profile ?? null) : null;
  if (covering?.entries && !elsewhere.length)
    return { entries: [...code, ...covering.entries], text: intro + covering.text };
  const swapped = run && !left.length ? run.local.changedBy(list.setting) : [];
  if (!covering && swapped.length) return { entries: [...code, ...swapped], text: intro + swappedText(list, swapped) };
  if (covering || !asked.length) return { text: (intro + (covering?.text ?? '')).trimEnd() };
  // One table has one entry: that of the requests in code that is used.
  const suggestion = hasUsedCode
    ? `The entry ${slug(list.table)}-fields of the other finding for this table does not need these names.`
    : `Local correction (fill in defect): ${correctionEntry(list, asked)}`;
  return { text: intro + suggestion };
}

const STILL_A_DEFECT =
  "The defect stays in the portal's source: a correction does not change the site, which goes on refusing these requests.";

function messageOf({ list, uses, unused }, local, profile) {
  const byKind = (label, own) => (own.length ? [`${label}: ${shownNames(own)}`] : []);
  const source = list.fromProfile ? `, value of deployment profile ${profile.profile}` : '';
  const parts = [
    `Table: ${list.table}`,
    ...byKind(
      'column',
      uses.filter((use) => !isRelationship(use)),
    ),
    ...byKind('relationship', uses.filter(isRelationship)),
    `setting: ${list.setting}${source}`,
  ];
  const ids = local.entries?.map(({ id }) => id).join(' and ');
  const text = local.entries ? `Corrected locally by ${ids}. ${local.text} ${STILL_A_DEFECT}` : local.text;
  return [`${parts.join('; ')}.`, text, ...(unused.length ? [unreachableText(unused)] : [])].join(' ');
}

const methodsOf = ({ methods, readsByDefault }) =>
  distinct([...methods, ...(readsByDefault ? ['get'] : [])]).map((method) => method.toUpperCase());

/** The requests of a finding in the order of the code, each with its place and the names that it lacks. */
function requestsOf(uses, locate) {
  const byRequest = Map.groupBy(uses, ({ request }) => request);
  return [...byRequest.values()].map((own) => ({
    ...locate(own[0].unit, own[0].place),
    methods: methodsOf(own[0].request),
    columns: columnsOf(own),
    relationships: relationshipsOf(own),
    ...(own[0].unused ? { reachable: false, unreachable: own[0].unused } : {}),
  }));
}

/**
 * One finding for each field list that lacks something, at the first request that lacks it. The requests in code that
 * nothing uses have their own, so that they neither fail a check nor widen the correction of the others.
 */
function report(missing, { profile, corrections, runOf }, { emit, locate, reachability }) {
  const keyOf = ({ root, list }, isUnused) => JSON.stringify([root, list.setting.toLowerCase(), list.table, isUnused]);
  const groups = Map.groupBy(missing, (use) => keyOf(use, Boolean(use.unused)));
  for (const uses of groups.values()) {
    const [{ unit, place, list, root }] = uses;
    const unused = uses.flatMap((use) => use.unused ?? []);
    const hasUsedCode = unused.length > 0 && groups.has(keyOf(uses[0], false));
    const group = { list, uses, isUnused: unused.length > 0 };
    const local = localCorrection(group, hasUsedCode, { profile, corrections, run: runOf(root) });
    const finding = emit(RULE, unit, undefined, place, messageOf({ list, uses, unused }, local, profile), {
      identity: [list.setting, unused.length > 0],
    });
    if (!finding) continue;
    reachability.count(unused[0]);
    Object.assign(finding, {
      table: list.table,
      setting: list.setting,
      columns: columnsOf(uses),
      relationships: relationshipsOf(uses),
      requests: requestsOf(uses, locate),
      ...(local.entries ? { correctedBy: local.entries.map(({ id }) => id) } : {}),
      ...(unused.length ? { reachable: false, unreachable: unused[0] } : {}),
    });
  }
}

/** The settings of the one site of a source root; null when the root holds several. */
function rootSettings(records) {
  const roots = new Map();
  for (const record of records) {
    if (record.kind !== 'sitesetting') continue;
    const root = record.rootId ?? 'source';
    if (!roots.has(root)) roots.set(root, []);
    roots.get(root).push(record);
  }
  const website = ({ fields }) => textValue(fields.websiteid?.id ?? fields.websiteid).toLowerCase();
  for (const [root, group] of roots) if (new Set(group.map(website)).size > 1) roots.set(root, null);
  return roots;
}

/** What the requests of a unit lack, one item for each use of a name, in the order of the code. */
function missingOf(unit, site, { onRequest = () => {}, sentTo = () => null } = {}) {
  const missing = [];
  for (const request of pageRequests(unit) ?? []) {
    // An address that no call here uses can be read by another source.
    const isHeld = request.entitySet && !request.methods.length;
    const target = request.sentTo ?? (isHeld ? sentTo(unit, request) : null);
    if (target) {
      onRequest({ sentTo: target });
      continue;
    }
    const checked = checkRequest(request, site);
    onRequest(request, checked);
    missing.push(...checked.found.map((use) => ({ ...use, request, unit, place: placeOf(unit, request, use) })));
  }
  return missing.toSorted((a, b) => a.place - b.place);
}

/** Marks each request with what nothing uses at its first place for a table, as all its names lie in one piece of code. */
function markUnused(missing, reachability) {
  for (const own of Map.groupBy(missing, ({ request, list }) => `${request.index} ${list.setting}`).values()) {
    const unused = reachability.unused(own[0].unit, own[0].place);
    if (unused) for (const use of own) use.unused = unused;
  }
}

/**
 * Checks the requests of `units`, the content that the portal serves. `profile` is the selected deployment profile's
 * `{ profile, settings, unread }` or null, `corrections` what siteCorrections read. `emit` makes a finding, `locate` gives
 * the place of an offset and `reachability` tells the code that nothing uses. Returns what was read and what was skipped,
 * by reason. `caseFindings` are the names that PP-API-005 reports, which this rule leaves out.
 */
export function analyzeWebApiFields(
  { records, inputs },
  units,
  { profile = null, corrections = null, caseFindings = new Map() },
  tools,
) {
  const counts = new Map();
  const totals = { requests: 0, checked: 0, partlyChecked: 0, skipped: 0, sentToFlow: 0, sentAsData: 0 };
  const rootOf = new Map(inputs.map((input) => [input.file, input.rootId ?? 'source']));
  const checkOf = siteChecks({ records, inputs }, profile, caseFindings);
  const count = (request, checked) => {
    if (!checked) {
      totals[request.sentTo === 'flow' ? 'sentToFlow' : 'sentAsData']++;
      return;
    }
    const { own, unknown } = checked;
    for (const reason of new Set([...own, ...unknown])) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    totals.requests++;
    totals[outcome(request, own, unknown)]++;
  };
  const all = [];
  const rootOfUnit = ({ file }) => rootOf.get(file) ?? 'source';
  for (const unit of units) {
    const root = rootOfUnit(unit);
    const missing = missingOf(unit, checkOf(root), { onRequest: count, sentTo: tools.reachability.sentTo });
    markUnused(missing, tools.reachability);
    for (const use of missing) all.push({ ...use, root });
  }
  const changed = correctedUnits(records, units, corrections, profile?.profile ?? null);
  const runOf = localRuns(all, { units, rootOfUnit, checkOf, changed, corrections }, tools.reachability);
  report(all, { profile, corrections, runOf }, tools);
  return {
    ...totals,
    reasons: Object.fromEntries([...counts].toSorted(([, a], [, b]) => b - a)),
    deploymentProfile: profile?.profile ?? null,
    profileFilesNotRead: profile?.unread ?? [],
    correctionsNotRead: corrections?.unread ?? null,
  };
}

/** The local run of the site of a source root, made when a finding of that root first needs it; null without corrections. */
function localRuns(all, { units, rootOfUnit, checkOf, changed, corrections }, reachability) {
  const runs = new Map();
  const create = (root) => {
    const { site, corrected } = checkOf(root);
    return new LocalRun({
      units: units.filter((unit) => rootOfUnit(unit) === root),
      changed,
      found: all.filter((use) => use.root === root),
      site,
      local: corrected(corrections),
      // A corrected text is none of the sources that the references know.
      lacking: (unit, check) => missingOf(unit, { site: check }, { sentTo: changed.has(unit) ? undefined : sentTo }),
      isUnused: (unit, place) => reachability.unused(unit, place) !== null,
    });
  };
  // The requests of the sources are asked about again for each finding.
  const targets = new Map();
  const sentTo = (unit, request) => {
    if (!targets.has(request)) targets.set(request, reachability.sentTo(unit, request));
    return targets.get(request);
  };
  return (root) => {
    if (!corrections?.settings?.length && !changed.size) return null;
    if (!runs.has(root)) runs.set(root, create(root));
    return runs.get(root);
  };
}

/**
 * The check of the site of a source root, made when page code of that root first needs it: `{ site, corrected }`, the latter
 * for the check of a run with corrections, or `{ reason }`.
 */
function siteChecks({ records, inputs }, profile, caseFindings) {
  const sites = rootSettings(records);
  const checks = new Map();
  let tables = null;
  const create = (group) => {
    if (!group) return { reason: group === null ? 'several-sites' : 'no-site-settings' };
    tables ??= webApiTables(inputs, tablesWithSettings(records));
    const settings = siteSettings(group, profile);
    const selected = profile?.profile ?? null;
    return {
      site: new SiteCheck(settingsByName(settings), tables, caseFindings),
      corrected(corrections) {
        const run = settingsOfRun(corrections, settings, selected, (setting) =>
          settingLookup(setting, corrections.profiles),
        );
        const readsWildcard = corrections.readsWildcard?.(selected);
        return new SiteCheck(settingsByName(run), tables, caseFindings, { readsWildcard });
      },
    };
  };
  return (root) => {
    if (!checks.has(root)) checks.set(root, create(sites.get(root)));
    return checks.get(root);
  };
}

/** What a request misses, with the reasons that lie in its own text and those that lie in the site's sources. */
function checkRequest(request, { site, reason }) {
  const own = new Set(request.reasons);
  const unknown = new Set(reason ? [reason] : []);
  if (!request.entitySet && !own.size) own.add('table-built-at-run-time');
  const found = site && request.entitySet ? site.missing(request, unknown) : [];
  return { found, own, unknown };
}

function outcome(request, own, unknown) {
  if (!own.size && !unknown.size) return 'checked';
  const named = request.columns.length + request.sent.length > 0;
  return named && !unknown.size ? 'partlyChecked' : 'skipped';
}
