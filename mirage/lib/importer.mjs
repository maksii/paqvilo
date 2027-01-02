import { assertKnownOptions } from './known-options.mjs';
import { stripTrailingCharacter } from './text-scanning.mjs';
import { orderedMap as mapLimit } from '../../lense/async-map.mjs';
import { directoryFiles } from '../../lense/directory-files.mjs';
import {
  componentEnvelope,
  componentIdentity,
  componentPayload,
  enhancedSolutionRoot,
  isEnhancedSiteMetadataSource,
} from '../../lense/portal-model.mjs';
import {
  COMPONENT_KINDS as TYPES,
  COMPONENT_TYPE_OF_KIND,
  componentIdField,
  kindOfTable,
  unprefixedField as profileField,
} from './portal-component-types.mjs';
import { portalField as field, portalRecordId as id, portalRecordName } from './portal-field.mjs';
import { linkId } from './record-links.mjs';
import { contentFileName } from './web-file-content.mjs';
import { pageSnippetRank } from './page-snippets.mjs';
import { normalizePortalPath } from './portal-path.mjs';
import { assertSingleEnhancedSite, enhancedPortalRecords, enhancedSiteLookup } from './portal-solution.mjs';
import { child, childText, parseSolutionXml } from './solution-xml.mjs';
import { codeSiteUploadPages, readCodeSite } from './code-site.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from '../../lense/yaml-lazy.mjs';
import { duplicateYamlDiagnostics } from '../../lense/yaml-diagnostics.mjs';
import { releaseOutputAtExit } from '../../lense/child-output.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { portalLanguage } from './portal-languages.mjs';
import { detectSourceDialect, portalSourceDir, unrecognisedSourceMessage } from './source-dialect.mjs';
import { platformChangeDiagnostics } from './platform-changes.mjs';
import { platformFact } from './platform-facts.mjs';
import { completeFacts, importedFacts } from './portal-facts.mjs';
import { createHash } from 'node:crypto';
import { requiredArgument } from './required-argument.mjs';
import { validatePagesProfile } from './deployment-profiles.mjs';
import { isPagesModule, pagesModulePatches } from './pages-profile-module.mjs';
import { PortalSourceCache } from './portal-source-cache.mjs';
import { DamagedRecords, reportRulesWithoutPage } from './protective-records.mjs';
import { correctedRecords } from './corrections-records.mjs';
const sourceRevisionOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const execFileAsync = promisify(execFile);
// The last character of a commit time that was read whole: a part of the number is another time.
const TIME_END = ';';
async function gitOutput(cwd, args, options) {
  const reading = execFileAsync('git', args, { cwd, windowsHide: true });
  releaseOutputAtExit(reading.child, options);
  return (await reading).stdout.trim();
}
const slugOf = (value) =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
/**
 * Sort key of a GUID in SQL Server uniqueidentifier order (System.Data.SqlTypes.SqlGuid:
 * the last six bytes first, then the fourth group, then the byte-swapped third, second
 * and first groups); null for an ID that is not a GUID.
 */
export function guidOrderKey(value) {
  const hex = String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(hex)) return null;
  const digits = hex.replaceAll('-', '');
  return [10, 11, 12, 13, 14, 15, 8, 9, 7, 6, 5, 4, 3, 2, 1, 0]
    .map((index) => digits.slice(index * 2, index * 2 + 2))
    .join('');
}
// Both git queries are local and read-only, and are waited for until git exits: an answer that a time limit replaced
// with "unknown" would let the speed of the host choose which copy of a record is imported.
/** Last commit time of a file (ms) when it is tracked by git, else null. Read-only. */
async function committedAt(file) {
  try {
    const args = ['log', '-1', `--format=%ct${TIME_END}`, '--', path.basename(file)];
    const time = await gitOutput(path.dirname(file), args, { endMark: TIME_END });
    const seconds = time.endsWith(TIME_END) ? Number(time.slice(0, -TIME_END.length)) : 0;
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch {
    return null;
  }
}
/** The checked-out commit of the repository containing `dir`, else null. Read-only. */
async function checkedOutCommit(dir) {
  try {
    const commit = await gitOutput(dir, ['rev-parse', 'HEAD']);
    return /^[0-9a-f]{40,64}$/.test(commit) ? commit : null;
  } catch {
    return null;
  }
}
/** Read-only git queries for duplicate-copy resolution; tests replace them. */
export const gitQueries = { head: checkedOutCommit, commitTime: committedAt };
/**
 * The copy of a record exported more than once with different content: the one whose
 * file name matches its record name; else the most recently committed file (git); else
 * the most recently modified file; else the first in export order. `commitTime` reads a
 * file's last commit time in milliseconds (null when unknown); tests replace it.
 */
export async function chooseRecordCopy(copies, { commitTime = committedAt } = {}) {
  const matching = copies.filter(
    (copy) => copy._file && slugOf(path.basename(copy._file).split('.')[0]) === slugOf(copy.name),
  );
  if (matching.length === 1) return { record: matching[0], reason: 'its file name matches the record name' };
  const pool = matching.length > 1 ? matching : copies;
  const newest = (times) => {
    const best = Math.max(...times);
    const winners = times.flatMap((time, index) => (time === best ? [index] : []));
    return winners.length === 1 ? pool[winners[0]] : null;
  };
  const commits = await Promise.all(pool.map((copy) => (copy._file ? commitTime(copy._file) : null)));
  if (commits.every((time) => time !== null)) {
    const record = newest(commits);
    if (record) return { record, reason: 'its file was committed most recently' };
  }
  const modified = await Promise.all(
    pool.map(async (copy) => (await fs.stat(copy._file).catch(() => null))?.mtimeMs ?? 0),
  );
  const record = newest(modified);
  if (record) return { record, reason: 'its file was modified most recently' };
  return { record: pool[0], reason: 'it is the first copy in export order' };
}

export { COMPONENT_KINDS } from './portal-component-types.mjs';
export const DATA_MODELS = Object.freeze(['standard', 'enhanced']);
const active = (r) => Number(field(r, 'statecode', 0)) !== 1;
// Shortcut target columns in the documented priority order, and the target kinds Mirage does not host.
const SHORTCUT_TARGET_FIELDS = ['externalurl', 'webpageid', 'surveyid', 'webfileid', 'eventid', 'forumid'];
const SHORTCUT_UNSUPPORTED_TARGETS = Object.freeze({ surveyid: 'survey', eventid: 'event', forumid: 'forum' });
const IO_CONCURRENCY = 32;
// Listing a folder and resolving a path hold no file open between turns of the event loop.
const LOOKUP_CONCURRENCY = 1024;
/** Source files in name order (lense/directory-files.mjs), with the importer's skip policy. */
const walk = (dir) =>
  directoryFiles(dir, { skip: new Set(['.git', '.portalconfig']), concurrency: LOOKUP_CONCURRENCY });
// Text sources are prefetched concurrently; reads fall back to disk for other files.
async function read(file, contents) {
  if (contents?.has(file)) return contents.get(file);
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return '';
  }
}
async function unlistedText(file, absent) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') absent.add(file);
    return '';
  }
}
const TEXT_SOURCE =
  /(?:\.ya?ml|\.(?:copy|summary|source|value)\.html|\.custom_(?:css\.css|javascript\.js)|powerpagecomponent\.xml|powerpagesites\.xml)$/i;
// The text files that can lie beside a record's YAML file, by record kind.
const SIDECARS = {
  webpage: ['copy.html', 'custom_css.css', 'custom_javascript.js', 'summary.html'],
  webtemplate: ['source.html'],
  contentsnippet: ['value.html'],
  weblinkset: ['copy.html'],
  basicform: ['custom_javascript.js'],
  list: ['custom_javascript.js'],
  advancedformstep: ['custom_javascript.js'],
};
const isText = (file) => TEXT_SOURCE.test(file);
async function containedFile(root, file, resolvedRoot = fs.realpath(root)) {
  try {
    const [realRoot, realFile] = await Promise.all([resolvedRoot, fs.realpath(file)]);
    const rel = path.relative(realRoot, realFile);
    return !rel.startsWith('..') && !path.isAbsolute(rel) && (await fs.stat(realFile)).isFile() ? realFile : null;
  } catch {
    return null;
  }
}
/**
 * The title of a page from its records, in order: the first title or name that is not blank, with the spaces the record
 * holds around it (the portal writes them out). `ownTitle` is what `<title>` shows: the same, but nothing for a title that is
 * stored as an empty text (recorded 2026-12-24, two runs). A page without a title shows its name there (live captures of the
 * Search, Page Not Found and Access Denied pages of five sites).
 */
function pageTitles(records, lcid) {
  let empty = false;
  for (const record of records)
    for (const key of ['title', 'name']) {
      const value = field(record, key);
      const title = String(localized(value, lcid) ?? '');
      if (title.trim()) return { title, ownTitle: empty ? '' : title };
      if (key === 'title' && value != null) empty = true;
    }
  return { title: '', ownTitle: '' };
}
const localized = (value, lcid = 1033) => {
  if (typeof value !== 'string') return value ?? '';
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.some((x) => x && 'LCID' in x))
      return (parsed.find((x) => Number(x.LCID) === Number(lcid)) ?? parsed[0])?.Value ?? '';
  } catch {
    /* Optional metadata remains absent when its source cannot be parsed or read. */
  }
  return value;
};

function overlayRecord(previous, patch, kind, recordId, sourceDir) {
  const record = {
    ...previous,
    kind,
    id: recordId,
    _file: previous._file ?? path.join(sourceDir, '.paqvilo-overlay', kind, recordId + '.yml'),
    _profileFields: { ...previous._profileFields },
  };
  for (const [name, value] of Object.entries(patch)) {
    if (name.startsWith('_') || ['kind', 'id'].includes(name)) continue;
    const bare = name.replace(/^(?:adx|mspp)_/, '');
    // A sparse edit replaces this field's source spelling, preserving siblings and language/record identity.
    delete record[`adx_${bare}`];
    delete record[`mspp_${bare}`];
    record[bare] = value;
    record._profileFields[bare] = value;
  }
  record.name = portalRecordName(patch, kind) ?? field(record, 'name', '');
  return record;
}

function applyRecordOverride(key, patch, state) {
  const [kind, recordId] = key.split('/');
  if (!kind || !recordId || key.split('/').length !== 2) throw new Error('Invalid local record overlay identity.');
  if (kind === 'website' && recordId === String(state.website.id ?? field(state.website, 'websiteid'))) {
    if (patch) state.website = overlayRecord(state.website, patch, kind, recordId, state.sourceDir);
    return;
  }
  const index = state.records.findIndex((record) => record.kind === kind && record.id === recordId);
  if (patch === null) {
    if (index >= 0) state.records.splice(index, 1);
    return;
  }
  const previous = index >= 0 ? state.records[index] : {};
  const record = overlayRecord(previous, patch, kind, recordId, state.sourceDir);
  if (index >= 0) state.records[index] = record;
  else state.records.push(record);
}

function pageUrlFor(pageId, aliases, rootMap, urls, seen = new Set()) {
  pageId = aliases.get(id(pageId)) ?? id(pageId);
  if (!pageId) return '/';
  if (urls.has(pageId)) return urls.get(pageId);
  const record = rootMap.get(pageId);
  if (!record || seen.has(pageId)) return null;
  seen.add(pageId);
  const parent = linkId(record, 'parentpageid');
  const base = parent ? pageUrlFor(parent, aliases, rootMap, urls, seen) : '/';
  if (base === null) return null;
  const partial = stripTrailingCharacter(String(field(record, 'partialurl', '')).replace(/^\/+/, ''), '/');
  const url = partial ? `${base.replace(/\/$/, '')}/${partial}/` : base;
  urls.set(pageId, url);
  return url;
}

/**
 * Why a page has no URL (pageUrlFor answers null), for the diagnostics of a page or web file left out of the site:
 * page(id) for a page's own parents, parent(id) for the parent page a record names. `records` are all exported records,
 * so an inactive parent is not called missing.
 */
function unservedPages({ aliases, rootMap, records }) {
  // Built for the first page or web file that is not served.
  let webpages = null;
  const recordOf = (pageId) => {
    if (!webpages) {
      webpages = new Map();
      for (const item of records) if (item.kind === 'webpage' && !webpages.has(item.id)) webpages.set(item.id, item);
    }
    return webpages.get(pageId);
  };
  const label = (record, pageId) => {
    const name = String(field(record, 'name') ?? '').trim();
    return name ? `'${name}' (${pageId})` : pageId;
  };
  const unavailable = (owner, target, correct = 'the parent page') => {
    const record = recordOf(target);
    if (!record) return `${owner} ${target} is not in the export; download the whole site or correct ${correct}`;
    if (!active(record)) return `${owner} ${label(record, target)} is inactive`;
    return `${owner} ${label(record, target)} is a content page without a root page`;
  };
  const unavailableParent = (pageId) => {
    const root = aliases.get(pageId);
    return root
      ? unavailable(`the root page of its parent page ${pageId},`, root)
      : unavailable('its parent page', pageId);
  };
  // The parents of a root page, up to the one that is not there or repeats.
  const above = (pageId) => {
    const chain = [];
    let current = pageId;
    while (!chain.includes(current)) {
      const record = rootMap.get(current);
      chain.push(current);
      const parent = linkId(record, 'parentpageid');
      const next = aliases.get(parent) ?? parent;
      if (!rootMap.has(next)) {
        const reason = unavailableParent(parent);
        return current === pageId ? reason : `the page ${label(record, current)} above it is not served: ${reason}`;
      }
      current = next;
    }
    if (chain.length === 1) return 'it is its own parent page';
    const cycle = [...chain.slice(chain.indexOf(current)), current].map((item) => label(rootMap.get(item), item));
    return `its parent pages form a cycle (${cycle.join(' > ')})`;
  };
  // A page record that names a root page has the URL of that root, also when the record does not say it is a content page.
  const page = (pageId) => {
    const root = aliases.get(pageId) ?? pageId;
    if (root === pageId) return above(pageId);
    if (!rootMap.has(root)) return unavailable('its root page', root, 'the root page');
    return `its root page ${label(rootMap.get(root), root)} is not served: ${above(root)}`;
  };
  const parent = (value) => {
    const pageId = id(value);
    const root = aliases.get(pageId) ?? pageId;
    if (!rootMap.has(root)) return unavailableParent(pageId);
    return `its parent page ${label(rootMap.get(root), root)} is not served: ${above(root)}`;
  };
  return { label, page, parent };
}

function applyWebRoleDefaultFlag(flag, defaultName, roles, diagnostics, flagOf) {
  const flagged = roles.filter((role) => flagOf(field(role, flag, false)));
  const named = roles.filter(
    (role) =>
      String(role.name ?? '')
        .trim()
        .toLowerCase() === defaultName.toLowerCase(),
  );
  if (flagged.length) {
    const unflagged = named.filter((role) => !flagged.includes(role));
    if (flagged.length > 1 || unflagged.length) {
      const unflaggedText = unflagged.length
        ? '; ' + unflagged.map((role) => '"' + role.name + '"').join(', ') + ' is not flagged'
        : '';
      diagnostics.push({
        code: 'WEB_ROLE_FLAG_AS_EXPORTED',
        flag,
        roles: flagged.map((role) => role.name),
        ...(unflagged.length ? { unflagged: unflagged.map((role) => role.name) } : {}),
        message: `The export flags ${flagged.map((role) => '"' + role.name + '"').join(', ')} as the ${defaultName} role${unflaggedText}. The flags are used as exported.`,
      });
    }
    return;
  }
  if (named.length === 1) {
    named[0][`adx_${flag}`] = true;
    diagnostics.push({
      code: 'WEB_ROLE_FLAG_INFERRED',
      id: named[0].id,
      name: named[0].name,
      flag,
      message: `No active web role is flagged as the ${defaultName} role; the role named "${defaultName}" is used as the documented default.`,
    });
  } else if (named.length > 1)
    diagnostics.push({
      code: 'WEB_ROLE_FLAG_AMBIGUOUS',
      ids: named.map((role) => role.id),
      flag,
      message: `No active web role is flagged as the ${defaultName} role and ${named.length} roles are named "${defaultName}"; none is used.`,
    });
}

function orderUrlClaimants(claimants, kind) {
  const keys = new Map(claimants.map((entry) => [entry, guidOrderKey(entry.id)]));
  const ordered = claimants.every((entry) => keys.get(entry));
  let rule;
  if (!ordered) rule = 'export-order';
  else if (kind === 'webpage') rule = 'id-order';
  else rule = 'id-order-last';
  let sorted;
  if (ordered)
    sorted = [...claimants].sort((a, b) => {
      if (keys.get(a) < keys.get(b)) return -1;
      if (keys.get(a) > keys.get(b)) return 1;
      return 0;
    });
  else sorted = claimants;
  const used = rule === 'id-order-last' ? sorted.at(-1) : sorted[0];
  let servedOrder;
  if (rule === 'id-order') servedOrder = 'first in Dataverse ID';
  else if (rule === 'id-order-last') servedOrder = 'last in Dataverse ID';
  else servedOrder = 'first in export';
  return { used, rule, servedOrder };
}

function reportUrlClaim(entries, kind, key, claimants, diagnostics) {
  if (claimants.length < 2) return;
  const { used, rule, servedOrder } = orderUrlClaimants(claimants, kind);
  if (used !== claimants[0]) {
    entries.splice(entries.indexOf(used), 1);
    entries.splice(entries.indexOf(claimants[0]), 0, used);
  }
  diagnostics.push({
    code: 'URL_CLAIMED_TWICE',
    kind,
    path: key,
    usedId: used.id,
    rule,
    claimants: claimants.map((entry) => ({
      id: entry.id,
      name: entry.name,
      url: entry.url,
      file: entry.metadata?._file ?? null,
    })),
    message:
      claimants.length +
      ' ' +
      (kind === 'webpage' ? 'pages' : 'web files') +
      ' claim ' +
      claimants[0].url +
      ': ' +
      claimants.map((entry) => "'" + entry.name + "'").join(', ') +
      "; '" +
      used.name +
      "' is served (" +
      servedOrder +
      ' order).',
  });
}

function prioritizeUrlClaims(entries, kind, diagnostics) {
  const claims = new Map();
  for (const entry of entries) {
    const key = normalizePortalPath(entry.url);
    if (!claims.has(key)) claims.set(key, []);
    claims.get(key).push(entry);
  }
  for (const [key, claimants] of claims) reportUrlClaim(entries, kind, key, claimants, diagnostics);
}

// A record's name is text, but PAC writes it unquoted: 2026, 1.10 and true parse as a number or a boolean. Such a name
// gets the text of the file back (1.10, not 1.1), so every reader can treat it as the string it is.
function restoreNameText(rows, text) {
  let document;
  rows.forEach((row, index) => {
    for (const key of ['adx_name', 'mspp_name', 'name']) {
      if (!['number', 'boolean'].includes(typeof row?.[key])) continue;
      document ??= YAML.parseDocument(text, { uniqueKeys: false });
      const record = YAML.isSeq(document.contents) ? document.contents.items[index] : document.contents;
      // A repeated key keeps its last value, as parsing the row does.
      const value = YAML.isMap(record) ? record.items.findLast((pair) => pair.key?.value === key)?.value : null;
      row[key] = (YAML.isScalar(value) && value.source) || String(row[key]);
    }
  });
}

function yamlSourceRows(text, file) {
  let rows,
    duplicateKeys = [];
  try {
    rows = YAML.parse(text);
  } catch (error) {
    if (!/Map keys must be unique/.test(error.message)) throw error;
    duplicateKeys = duplicateYamlDiagnostics(text, file);
    rows = YAML.parse(text, { uniqueKeys: false });
  }
  if (!Array.isArray(rows)) rows = [rows];
  restoreNameText(rows, text);
  return { rows, duplicateKeys, sourceRevision: sourceRevisionOf(text) };
}

function enhancedComponentRecord(file, xml, siteIds) {
  const envelope = componentEnvelope(xml);
  if (!envelope) throw new Error('Malformed Power Pages component XML.');
  siteIds.push(envelope.powerpagesiteid || envelope.websiteid);
  const type = Number(envelope.powerpagecomponenttype);
  const payload = componentPayload(xml, file);
  if (payload.status === 'placeholder') return null;
  if (!['record', 'absent'].includes(payload.status))
    throw new Error('Power Pages component content must contain one JSON object.');
  const content = payload.value ?? {};
  const attachment = xml.includes('<filecontent') ? child(parseSolutionXml(xml), 'filecontent') : null;
  const siteLanguageId = id(envelope.powerpagesitelanguageid?.trim() || null);
  const languageFields = siteLanguageId
    ? {
        powerpagesitelanguageid: siteLanguageId,
        ...(type === 2 && content.webpagelanguageid == null ? { webpagelanguageid: siteLanguageId } : {}),
        ...(type === 7 && content.contentsnippetlanguageid == null ? { contentsnippetlanguageid: siteLanguageId } : {}),
      }
    : {};
  // An outer lifecycle status is distinct from any named status inside the content record.
  const status = envelope.statuscode?.trim();
  return {
    kind: TYPES[type] ?? `component:${type}`,
    powerpagecomponenttype: type,
    id: id(componentIdentity(xml) ?? path.basename(path.dirname(file))),
    name: envelope.name ?? '',
    ...content,
    ...languageFields,
    statecode: Number(envelope.statecode ?? 0),
    ...(status !== undefined ? { _componentEnvelope: { statuscode: status ? Number(status) : null } } : {}),
    _file: file,
    _sourceRevision: sourceRevisionOf(xml),
    _attachment: attachment ? { name: attachment.text.trim(), mimeType: attachment.attrs.mimetype } : null,
  };
}

function enhancedWebsiteRecord(site) {
  const auth = childText(site, 'enhancedauthorization');
  return {
    ...JSON.parse(childText(site, 'content') || '{}'),
    id: id(site.attrs.powerpagesiteid),
    name: child(site, 'name')?.text ?? '',
    // Columns of the site row that are no settings of the site.
    _siteColumns: {
      datamodelversion: childText(site, 'datamodelversion') ?? null,
      primarydomainname: childText(site, 'primarydomainname') ?? null,
    },
    ...(auth && /^\d+$/.test(auth) ? { enhancedauthorization: Number(auth) } : {}),
  };
}

function enhancedLanguageRecord(language, file, damaged) {
  let content = {};
  try {
    content = JSON.parse(childText(language, 'content') || '{}');
  } catch (error) {
    damaged.file('websitelanguage', 'invalid-enhanced-content', file, error);
  }
  const name = childText(language, 'name');
  const displayName = childText(language, 'displayname');
  const languageCode = childText(language, 'languagecode');
  const lcid = childText(language, 'lcid');
  return {
    kind: 'websitelanguage',
    id: id(language.attrs.powerpagesitelanguageid),
    name: name ?? displayName ?? '',
    ...content,
    ...(languageCode ? { languagecode: languageCode } : {}),
    ...(lcid ? { lcid: Number(lcid) } : {}),
    ...(displayName ? { displayname: displayName } : {}),
    statecode: Number(childText(language, 'statecode') ?? 0),
    _file: file,
  };
}

// Reports the site metadata files outside the folders that site metadata is read from.
function reportIgnoredSiteMetadata(sourceDir, ignored, metadataCount, diagnostics) {
  if (!ignored.length) return;
  const list = ignored.map((file) => path.relative(sourceDir, file).replaceAll('\\', '/'));
  diagnostics.push({
    code: 'ENHANCED_SITE_METADATA_IGNORED',
    files: list,
    message:
      `${metadataCount ? 'Site metadata' : 'No site metadata was read; site metadata'} outside Assets/ (or the root) ` +
      `of the folder that holds powerpagecomponents/ is ignored: ${list.join(', ')}.`,
  });
}

// Collects the site IDs of the powerpagesites.xml files and returns the website record of the first site, if any.
async function readEnhancedSites(metadata, contents, siteIds, diagnostics) {
  let website;
  for (const file of metadata.filter((name) => /(?:^|[\\/])powerpagesites\.xml$/i.test(name))) {
    try {
      const sites = enhancedPortalRecords(await read(file, contents), 'powerpagesite');
      for (const site of sites) siteIds.push(site.attrs.powerpagesiteid);
      if (!website && sites[0]) website = enhancedWebsiteRecord(sites[0]);
    } catch (error) {
      diagnostics.push({ code: 'invalid-website', message: error.message });
    }
  }
  return website;
}

// Collects the site IDs and the language records of the powerpagesitelanguages.xml files.
async function readEnhancedSiteLanguages(metadata, contents, siteIds, records, damaged) {
  for (const file of metadata.filter((name) => /(?:^|[\\/])powerpagesitelanguages\.xml$/i.test(name))) {
    try {
      for (const language of enhancedPortalRecords(await read(file, contents), 'powerpagesitelanguage')) {
        siteIds.push(enhancedSiteLookup(language));
        records.push(enhancedLanguageRecord(language, file, damaged));
      }
    } catch (error) {
      damaged.file('websitelanguage', 'invalid-enhanced-content', file, error);
    }
  }
}

async function readEnhancedSiteMetadata(sourceDir, files, contents, siteIds, records, diagnostics, damaged) {
  // Site metadata is read only where Lense reads it: Assets/ (or the root) of each folder that holds
  // powerpagecomponents/, which may sit below sourceDir. Files arrive in name order.
  const roots = [
    ...new Set(
      files
        .filter((file) => path.basename(file) === 'powerpagecomponent.xml')
        .map(enhancedSolutionRoot)
        .filter(Boolean),
    ),
  ];
  const candidates = files.filter((file) => /^powerpagesite(?:s|languages)\.xml$/i.test(path.basename(file)));
  const metadata = candidates.filter((file) => roots.some((root) => isEnhancedSiteMetadataSource(root, file)));
  const ignored = candidates.filter((file) => !metadata.includes(file));
  reportIgnoredSiteMetadata(sourceDir, ignored, metadata.length, diagnostics);
  const website = await readEnhancedSites(metadata, contents, siteIds, diagnostics);
  await readEnhancedSiteLanguages(metadata, contents, siteIds, records, damaged);
  return website ?? {};
}

// The bytes that a patch holds itself, as `{ text }` or `{ base64 }`; null for any other value.
function inlineContent(value) {
  const [[encoding, content] = [], ...others] = Object.entries(value instanceof Object ? value : {});
  if (others.length || typeof content !== 'string') return null;
  if (encoding === 'text') return Buffer.from(content);
  if (encoding !== 'base64') return null;
  const bytes = Buffer.from(content, 'base64');
  // The decoder skips what is not base64.
  return bytes.toString('base64') === content.replace(/\s/g, '') ? bytes : null;
}

async function profileWebFile(recordId, value, file, profileName) {
  const content = inlineContent(value);
  if (content) return { content, source: file, path: null };
  if (value instanceof Object)
    throw new Error(
      `Deployment profile '${profileName}' web file ${recordId} filecontent must be a file path, { text: '...' } or { base64: '...' } with valid base64`,
    );
  // Resolve bytes against the declaring file, even if a later patch changes the URL.
  if (typeof value !== 'string' || !value) {
    const text = /\.json$/i.test(file) ? 'JSON' : 'YAML',
      format = isPagesModule(file) ? 'module' : text;
    throw new Error(
      `Deployment profile '${profileName}' web file filecontent needs a ${format} profile and a file path`,
    );
  }
  const root = path.dirname(file);
  const supplied = await containedFile(root, path.resolve(root, value));
  if (!supplied)
    throw new Error(
      `Deployment profile '${profileName}' web file ${recordId} filecontent ${value} is not a file below the profile's folder`,
    );
  return { file: supplied, root, path: value };
}

async function applyProfilePatch(record, patch, table, { file, profileName, revision, effective }) {
  record._originalName ??= record.name;
  record._profileFields ??= {};
  record._profileSourceFiles ??= {};
  record._profileRevisions ??= {};
  record._profileRevisions[file] = revision;
  record._deploymentProfile = profileName;
  for (const [key, value] of Object.entries(patch)) {
    const bare = profileField(key);
    if (bare.startsWith('_') || ['id', 'kind', table + 'id', 'constructor', 'prototype'].includes(bare)) continue;
    // A later file can use the other spelling of the same portal field.
    for (const alias of [`adx_${bare}`, `mspp_${bare}`, bare])
      if (alias !== key && Object.hasOwn(record, alias)) delete record[alias];
    let shown = value;
    if (record.kind === 'webfile' && key === 'filecontent') {
      delete record.filecontent;
      record._suppliedFile = await profileWebFile(record.id, value, file, profileName);
      shown = record._suppliedFile.path; // The bytes of a web file stay out of its metadata.
    } else record[key] = value;
    record._profileFields[bare] = shown;
    record._profileSourceFiles[bare] = file;
    effective.set(bare, { key, file });
  }
  record.name = portalRecordName(patch, record.kind) ?? field(record, 'name', record.name);
}

function profileRecord(records, kind, targetId, patch, selectedProfileFile) {
  let record = records.find(
    (r) => r.kind === kind && (targetId ? r.id === targetId : r.name === portalRecordName(patch, kind)),
  );
  // Local files can also supply complete web-file records absent from the export.
  if (
    !record &&
    kind === 'webfile' &&
    targetId &&
    Object.hasOwn(patch, 'filecontent') &&
    field(patch, 'name') &&
    field(patch, 'partialurl') &&
    field(patch, 'parentpageid')
  ) {
    record = { kind, id: targetId, _file: selectedProfileFile };
    records.push(record);
  }
  return record;
}

// The patches of one pages profile file and the revision its provenance names.
async function pagesProfileValues(file, profile, computed) {
  // A module's patches can change while its own text does not.
  if (computed) return { values: computed, revision: sourceRevisionOf(JSON.stringify(computed)) };
  const text = await fs.readFile(file, 'utf8');
  const values = /\.json$/i.test(profile) ? JSON.parse(text.replace(/^\uFEFF/, '')) : YAML.parse(text);
  return { values, revision: sourceRevisionOf(text) };
}

async function applyPagesProfile(profile, { profileName, computed, records, diagnostics, changes }) {
  const selectedProfileFile = await fs.realpath(profile);
  const { values, revision } = await pagesProfileValues(selectedProfileFile, profile, computed);
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new Error('Deployment profile must map tables to record patches');
  for (const [entity, rows] of Object.entries(values ?? {})) {
    const raw = profileField(entity);
    const kind = kindOfTable(raw);
    for (const patch of Array.isArray(rows) ? rows : [rows]) {
      const targetId = id(patch?.[`${entity}id`] ?? field(patch, raw + 'id', patch.id));
      const record = profileRecord(records, kind, targetId, patch, selectedProfileFile);
      if (!record) {
        diagnostics.push({
          code: 'DEPLOYMENT_PROFILE_TARGET_UNRESOLVED',
          profile: profileName,
          entity,
          id: targetId,
          name: portalRecordName(patch, kind),
          file: selectedProfileFile,
          severity: 'error',
          message: `Profile override has no matching exported record: ${entity} ${targetId ?? portalRecordName(patch, kind) ?? 'without an ID and a name'} is not in the export, so these fields change nothing. Export the record, or remove it from the profile.`,
        });
        continue;
      }
      const effective = changes.get(record) ?? new Map();
      await applyProfilePatch(record, patch, raw, { file: selectedProfileFile, profileName, revision, effective });
      changes.set(record, effective);
    }
  }
  return selectedProfileFile;
}

/**
 * The records of an import without a profile as the pages files of the profile `profileName` change them, with the
 * diagnostics of the patches. It imports nothing and leaves `exported` as it is. A pages module needs an import.
 */
export async function profileRecords(exported, files, profileName) {
  const records = exported.map((record) => ({ ...record }));
  const diagnostics = [];
  for (const file of files)
    await applyPagesProfile(file, { profileName, computed: null, records, diagnostics, changes: new Map() });
  return { records, diagnostics };
}

function effectiveProfileChanges(changes, profile) {
  const result = [];
  for (const [{ id: recordId, kind }, fields] of changes) {
    const byFile = new Map();
    for (const { key, file } of fields.values()) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(key);
    }
    for (const [file, names] of byFile) {
      // A pages module computes its values, so unlike a correction nothing states what it expects to find.
      const computed = /\.mjs$/i.test(file) ? { computed: true } : {};
      result.push({ recordId, kind, fields: names, profile, file, ...computed });
    }
  }
  return result;
}

/** Reads the text that the portal serves for a field of a record: a profile's value, the side file, or the record's own. */
function servedTextReader({ contents, enhanced, lcid }) {
  // Rows of one multi-record file share their sidecar names; read each name once.
  const sidecars = new Map();
  const source = async (record, suffix, fallbackField) => {
    const origins = (record._fieldOrigins ??= {});
    const fallback = Object.hasOwn(record._profileFields ?? {}, fallbackField)
      ? record._profileFields[fallbackField]
      : field(record, fallbackField, '');
    const file = record._profileSourceFiles?.[fallbackField] ?? record._file;
    origins[fallbackField] = { value: fallback, file, sidecar: false };
    if (Object.hasOwn(record._profileFields ?? {}, fallbackField) || enhanced) return String(localized(fallback, lcid));
    const stem = String(record._file ?? '').replace(/\.ya?ml$/i, '');
    const sidecar = `${stem}.${suffix}`;
    if (!sidecars.has(sidecar)) sidecars.set(sidecar, read(sidecar, contents));
    const value = await sidecars.get(sidecar);
    if (value) origins[fallbackField] = { value, file: sidecar, sidecar: true };
    return value || String(localized(fallback, lcid));
  };
  return { sidecars, source };
}

/** The exported file with the bytes of a web file, or null. */
async function exportedAttachment(record, { enhanced, containedSource }) {
  if (record._created) return null;
  const folder = path.dirname(record._file);
  if (enhanced)
    return record._attachment?.name ? containedSource(path.join(folder, 'filecontent', record._attachment.name)) : null;
  const named = path.basename(record._file).replace(/\.webfile\.ya?ml$/i, '');
  for (const candidate of [named, record.filename, record.name].filter(Boolean)) {
    const found = await containedSource(path.join(folder, String(candidate)));
    if (found) return found;
  }
  return null;
}

/** The exported file with the bytes of a web file, or the one a deployment profile names; null without either. */
const webFileAttachment = async (record, sources) =>
  record._suppliedFile ? (record._suppliedFile.file ?? null) : exportedAttachment(record, sources);

/**
 * The correction that supplies the content of a web file which the export lacks, as `{ id, file, empty }`, or null. `empty`
 * says that the export has the file with 0 bytes.
 */
async function supplyingCorrection(record, sources) {
  const correction = record._corrections?.filecontent;
  if (!correction) return null;
  const file = await exportedAttachment(record, sources);
  const size = file && (await fs.stat(file)).size;
  return size ? null : { ...correction, empty: size === 0 };
}

// Portal languages of a short-key export (.portalconfig/*.portallanguage.yml): the language
// code and LCID that its site languages link to through portallanguageid.
async function readPortalLanguages(sourceDir, diagnostics) {
  const portalLanguages = [];
  const portalConfig = path.join(sourceDir, '.portalconfig');
  let configEntries = [];
  try {
    configEntries = await fs.readdir(portalConfig, { withFileTypes: true });
  } catch {
    /* Optional metadata remains absent when its source cannot be parsed or read. */
  }
  // One record per file (short-key exports: *.portallanguage.yml) or a list of records (PAC YAML:
  // portallanguage.yml, whose enhanced-data-model website languages share their portal
  // language's ID).
  for (const entry of configEntries
    .filter((item) => item.isFile() && /(?:^|\.)portallanguage\.ya?ml$/i.test(item.name))
    .sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name))) {
    const file = path.join(portalConfig, entry.name);
    try {
      const parsed = YAML.parse(await fs.readFile(file, 'utf8')) ?? {};
      for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!row || typeof row !== 'object') continue;
        portalLanguages.push({
          id: id(field(row, 'portallanguageid') ?? row.id),
          name: String(field(row, 'name', '')),
          code: String(field(row, 'languagecode', '')).trim() || null,
          lcid: Number(field(row, 'lcid', field(row, 'systemlanguage'))) || null,
          displayName: String(field(row, 'displayname', '')).trim() || null,
          file,
        });
      }
    } catch (error) {
      diagnostics.push({ code: 'invalid-yaml', file, message: error.message });
    }
  }
  return portalLanguages;
}

/** The code and LCID of a site language: what the export or its portal language states, else what its name tells. */
function websiteLanguageFacts(record, { linked, isDefault, baseLcid }) {
  const exportedCode = String(field(record, 'languagecode') ?? linked?.code ?? '').trim();
  if (exportedCode)
    return {
      code: exportedCode,
      lcid: Number(field(record, 'lcid')) || linked?.lcid || portalLanguage({ name: exportedCode })?.lcid || null,
    };
  return portalLanguage({ name: record.name }) ?? (isDefault ? portalLanguage({ lcid: baseLcid }) : undefined);
}

/**
 * Read a portal source; no source mutation. Layouts: PAC YAML with adx_ keys, YAML with mspp_ keys
 * (a layout PAC 2.13.1 does not write), the short-key .powerpages-site YAML (unprefixed keys, record IDs in id:, language folders under
 * content-pages/ and content-snippets/, one folder per web file, language codes in
 * .portalconfig/*.portallanguage.yml), and an unpacked Solution with powerpagecomponents/.
 * A code-site project folder is read through its .powerpages-site/ folder.
 *
 * `dataModel` ("standard" or "enhanced") selects the site's data model for a YAML layout. The
 * unpacked or mspp_ layout is always the enhanced data model; adx_ YAML defaults to the standard data
 * model (PAC 2.13.1 also downloads enhanced data model sites with adx_ keys, so set dataModel for
 * them), and short-key YAML, which does not record it, defaults to the enhanced data model with
 * a DATA_MODEL_ASSUMED diagnostic (code sites require it).
 *
 * `authorizationModel` ("standard" or "enhanced") and `bootstrapVersion` (3 or 5) complete an export that records
 * neither: a site record without enhancedauthorization, no site setting Site/BootstrapV5Enabled. `platformFacts` of the
 * result has each fact and its source (platform-facts.mjs).
 *
 * `sources` (a PortalSourceCache) keeps what this import read and parsed for the next one.
 *
 * `corrections` is the loaded plan of the site's corrections (deployment-profiles.mjs). They apply after the deployment
 * profile and before `recordOverrides`; `corrections` of the result has what became of each entry.
 *
 * `deploymentProfileFile` can name .mjs modules (pages-profile-module.mjs). They run project code: pass only files that
 * the project's configuration registers.
 */
/* NOSONAR: single-pass routine, splitting it would change shared state */ export async function importPortal(
  sourceDir = requiredArgument('importPortal(sourceDir, options)', 'a portal source directory'),
  {
    languageId,
    lcid = 1033,
    deploymentProfile,
    deploymentProfileFile,
    dataModel: requestedDataModel,
    authorizationModel,
    bootstrapVersion,
    cache = null,
    sources = null,
    git = gitQueries,
    recordOverrides = {},
    corrections = null,
    // Internal: the patches the pages modules of this import have computed, by file.
    modulePatches = new Map(),
    ...unknown
  } = {},
) {
  assertKnownOptions('importPortal(sourceDir, options)', unknown, [
    'languageId',
    'lcid',
    'deploymentProfile',
    'deploymentProfileFile',
    'dataModel',
    'authorizationModel',
    'bootstrapVersion',
    'cache',
    'git',
    'recordOverrides',
    'corrections',
  ]);
  // A pages module sees the portal as the export and the profile files before it make it. Each module runs once per import.
  const options = {
    languageId,
    lcid,
    dataModel: requestedDataModel,
    authorizationModel,
    bootstrapVersion,
    cache,
    sources,
    git,
    modulePatches,
  };
  const requestedDir = sourceDir;
  const computedPatches = async (file, profile, files = [deploymentProfileFile].flat()) => {
    if (!isPagesModule(file)) return null;
    const key = `${profile}\0${file}`;
    if (!modulePatches.has(key)) {
      const before = files.slice(0, files.indexOf(file));
      // Without the corrections: they come after the profile, so a module must not see them.
      const portal = await importPortal(requestedDir, {
        ...options,
        ...(before.length ? { deploymentProfile: profile, deploymentProfileFile: before } : {}),
      });
      modulePatches.set(key, await pagesModulePatches(file, { profile, portal, validate: validatePagesProfile }));
    }
    return modulePatches.get(key);
  };
  // What another profile makes of the exported records, for a correction that takes a value from it.
  const applyBorrowedProfile = async (profileName, files, borrowed) => {
    for (const file of files)
      await applyPagesProfile(file, {
        profileName,
        computed: await computedPatches(file, profileName, files),
        records: borrowed,
        diagnostics: [],
        changes: new Map(),
      });
  };
  if (requestedDataModel != null && !DATA_MODELS.includes(requestedDataModel))
    throw new Error(`dataModel must be standard or enhanced, not ${JSON.stringify(requestedDataModel)}`);
  platformFact('authorizationModel', authorizationModel);
  platformFact('bootstrapVersion', bootstrapVersion);
  sourceDir = await fs.realpath(path.resolve(sourceDir));
  let layout = detectSourceDialect(sourceDir);
  const layoutNotes = [];
  if (layout.dialect === 'code-site-project') {
    // A code-site project keeps its site records in .powerpages-site/ beside the app sources.
    const nested = portalSourceDir(sourceDir);
    if (nested !== sourceDir) {
      const siteDir = await fs.realpath(nested);
      layoutNotes.push({
        code: 'CODE_SITE_PROJECT_SOURCE',
        projectDir: sourceDir,
        sourceDir: siteDir,
        message: `${sourceDir} is a code-site project; its site records are read from ${siteDir}.`,
      });
      sourceDir = siteDir;
      layout = detectSourceDialect(sourceDir);
    }
  }
  const shortKey = layout.dialect === 'short-key-yaml';
  const enhancedYaml = layout.dialect === 'enhanced-yaml';
  const compiledOnly = layout.dialect === 'code-site-project';
  // Commit times for differing duplicate copies: one HEAD lookup per import, then each
  // file's last commit time, kept in `cache` (a SolutionFileCache: by file path and
  // content, re-validated when the file's stamp changes, and only for the same HEAD).
  let headLookup = null;
  const commitTime = async (file) => {
    headLookup ??= git.head(sourceDir);
    const head = await headLookup;
    if (!head) return null;
    return cache ? cache.remember(file, 'git-commit@1', head, () => git.commitTime(file)) : git.commitTime(file);
  };
  const { files, contents, absent } = await (sources ?? new PortalSourceCache()).folder(
    sourceDir,
    compiledOnly ? () => [] : walk,
    isText,
  );
  // Resolved once for all files. Without a real folder no file is inside it (path.relative refuses null).
  const realSourceDir = fs.realpath(sourceDir).catch(() => null);
  const containedSource = (file) => containedFile(sourceDir, file, realSourceDir);
  const derive = (file, text, key, compute) => (sources ? sources.derive(file, text, key, compute) : compute());
  const enhanced = files.some((f) => path.basename(f) === 'powerpagecomponent.xml');
  const records = [];
  const diagnostics = [...layoutNotes];
  const damaged = new DamagedRecords(diagnostics);
  const codeSite = await readCodeSite(sourceDir, diagnostics);
  let website = compiledOnly && codeSite?.siteName ? { name: codeSite.siteName } : {};
  // The data model: the enhanced layout is the enhanced data model; a YAML layout uses the
  // requested model, else standard (adx_ keys) or enhanced (short keys, assumed).
  let dataModel, dataModelSource;
  const recordsDataModel = enhanced || enhancedYaml;
  if (recordsDataModel) {
    dataModel = 'enhanced';
    dataModelSource = 'export';
  } else {
    if (requestedDataModel != null) dataModel = requestedDataModel;
    else if (shortKey || compiledOnly) dataModel = 'enhanced';
    else dataModel = 'standard';
    if (requestedDataModel) dataModelSource = 'configured';
    else if (shortKey || compiledOnly) dataModelSource = 'assumed';
    else dataModelSource = 'export';
  }
  if (recordsDataModel && requestedDataModel === 'standard')
    diagnostics.push({
      code: 'DATA_MODEL_OVERRIDE_IGNORED',
      requested: requestedDataModel,
      message: enhanced
        ? 'An unpacked Solution with powerpagecomponents/ is the enhanced data model; the requested standard data model is ignored.'
        : 'Portal YAML with mspp_ keys uses the enhanced data model; the requested standard data model is ignored.',
    });
  if (dataModelSource === 'assumed')
    diagnostics.push({
      code: 'DATA_MODEL_ASSUMED',
      dataModel,
      message: compiledOnly
        ? 'Code-site build output does not contain Dataverse site metadata; the enhanced data model is used.'
        : "The .powerpages-site layout does not record the site's data model; the enhanced data model is assumed (code sites require it). For a standard data model site set dataModel: standard (serve and inspect --data-model standard, the project portal's dataModel, or the catalogue site's mirage.dataModel).",
    });
  if (enhanced) {
    const siteIds = [];
    for (const file of files.filter((f) => path.basename(f) === 'powerpagecomponent.xml')) {
      const xml = await read(file, contents);
      try {
        const component = derive(file, xml, 'component', () => {
          const ids = [];
          return { record: enhancedComponentRecord(file, xml, ids), ids };
        });
        siteIds.push(...component.ids);
        if (component.record) records.push(component.record);
      } catch (error) {
        damaged.component(file, xml, error);
      }
    }
    website = await readEnhancedSiteMetadata(sourceDir, files, contents, siteIds, records, diagnostics, damaged);
    assertSingleEnhancedSite(sourceDir, siteIds);
  } else {
    for (const file of files.filter((f) => /\.ya?ml$/i.test(f) && !/[\\/]deployment-profiles[\\/]/i.test(f))) {
      const originalKind = path
        .basename(file)
        .replace(/\.ya?ml$/i, '')
        .split('.')
        .at(-1)
        .toLowerCase();
      const kind = originalKind === 'webpagerule' ? 'webpageaccesscontrolrule' : originalKind;
      try {
        const text = await read(file, contents);
        // Every row of a multi-record file shares the file's revision.
        const { rows, duplicateKeys, sourceRevision } = derive(file, text, 'rows', () => yamlSourceRows(text, file));
        diagnostics.push(...duplicateKeys);
        damaged.rows(kind, file, rows);
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const record = {
            ...row,
            kind,
            id: id(field(row, componentIdField(kind)) ?? (shortKey ? row.id : undefined)),
            name: portalRecordName(row, kind) ?? '',
            // PAC can export enhanced sites with adx_ keys. The selected data model,
            // rather than the YAML key dialect, determines their component tables.
            ...(dataModel === 'enhanced' && COMPONENT_TYPE_OF_KIND[kind]
              ? { powerpagecomponenttype: COMPONENT_TYPE_OF_KIND[kind] }
              : {}),
            _file: file,
            _sourceRevision: sourceRevision,
          };
          records.push(record);
          if (kind === 'website') website = record;
        }
      } catch (error) {
        damaged.file(kind, 'invalid-yaml', file, error);
      }
    }
  }
  damaged.assertNoneProtective();
  reportRulesWithoutPage(records, field, diagnostics);
  // NOSONAR: keep deduplication and profile reads on their original await boundaries.
  // A record exported twice with identical content is one record (the first copy).
  // Differing copies of one record ID are resolved deterministically: the copy whose file
  // name matches its record name, else the most recently committed file (git), else the
  // most recently modified file, else the first in export order; ignored copies are
  // reported with the copy that is used.
  const groups = new Map();
  for (const record of records) {
    if (!record.id) continue;
    const key = `${record.kind}\0${record.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  const dropped = new Set();
  const signatureOf = (record) => {
    const { _file, ...content } = record;
    return JSON.stringify(content);
  };
  for (const copies of groups.values()) {
    if (copies.length < 2) continue;
    const distinct = [];
    for (const copy of copies) {
      const same = distinct.find((item) => item.signature === signatureOf(copy));
      if (!same) {
        distinct.push({ record: copy, signature: signatureOf(copy) });
        continue;
      }
      dropped.add(copy);
      diagnostics.push({
        code: 'DUPLICATE_RECORD_IDENTICAL',
        kind: copy.kind,
        id: copy.id,
        file: copy._file,
        firstFile: same.record._file,
        message: 'The export contains the same record twice with identical content; the first copy is used.',
      });
    }
    if (distinct.length < 2) continue;
    const { record: used, reason } = await chooseRecordCopy(
      distinct.map((item) => item.record),
      { commitTime },
    );
    for (const { record: copy } of distinct) {
      if (copy === used) continue;
      for (const twin of copies) if (signatureOf(twin) === signatureOf(copy)) dropped.add(twin);
      diagnostics.push({
        code: 'DUPLICATE_RECORD_RESOLVED',
        kind: copy.kind,
        id: copy.id,
        file: copy._file,
        usedFile: used._file,
        reason,
        message: `The export contains different records with the same ID; the copy in ${used._file} is used (${reason}) and this copy is ignored.`,
      });
    }
  }
  if (dropped.size) records.splice(0, records.length, ...records.filter((record) => !dropped.has(record)));
  // The records before any profile, for the corrections that take a value of the export or of another profile.
  const exported = corrections?.entries.length
    ? { records: records.map((record) => ({ ...record })), website: { ...website } }
    : null;
  let profileChanges = [];
  let selectedProfileFile = null;
  if (deploymentProfile) {
    if (!/^[\w.-]+$/.test(deploymentProfile)) throw new Error('Select a deployment profile by its exported name');
    const profileName = deploymentProfile.replace(/\.deployment\.ya?ml$/i, '');
    const profile =
      deploymentProfileFile ??
      files.find(
        (f) =>
          /[\\/]deployment-profiles[\\/]/i.test(f) &&
          path
            .basename(f)
            .replace(/\.deployment\.ya?ml$/i, '')
            .toLowerCase() === profileName.toLowerCase(),
      );
    if (!profile) throw new Error(`Deployment profile '${deploymentProfile}' is absent in the export`);
    const changes = new Map();
    const selected = [];
    for (const file of Array.isArray(profile) ? profile : [profile])
      selected.push(
        await applyPagesProfile(file, {
          profileName,
          computed: await computedPatches(file, profileName),
          records,
          diagnostics,
          changes,
        }),
      );
    selectedProfileFile = Array.isArray(profile) ? selected : selected[0];
    profileChanges = effectiveProfileChanges(changes, profileName);
  }
  let languagesRead;
  const portalLanguagesOnce = () => (languagesRead ??= readPortalLanguages(sourceDir, diagnostics));
  const linkedLanguages = async () =>
    new Map((await portalLanguagesOnce()).filter((item) => item.id).map((item) => [item.id, item]));
  const siteLanguages = async () => {
    const linked = await linkedLanguages();
    return records
      .filter((record) => record.kind === 'websitelanguage')
      .map((record) => ({
        id: record.id,
        name: record.name,
        ...websiteLanguageFacts(record, {
          linked: linked.get(id(field(record, 'portallanguageid'))),
          isDefault: record.id === id(field(website, 'defaultlanguage')),
          baseLcid: Number(field(website, 'website_language')) || null,
        }),
      }));
  };
  const { sidecars, source } = servedTextReader({ contents, enhanced, lcid });
  const corrected = await correctedRecords(corrections, {
    records,
    website,
    exported,
    lcid,
    enhanced: dataModel === 'enhanced',
    source,
    localized: (value) => (typeof value === 'string' ? localized(value, lcid) : value),
    languages: siteLanguages,
    webFile: (record) => webFileAttachment(record, { enhanced, containedSource }),
    applyProfile: applyBorrowedProfile,
  });
  // Local model-driven edits are record overlays. Reuse the normal compiler so page
  // hierarchy, language, forms and templates stay consistent without rewriting exports.
  const overlayState = { sourceDir, records, website };
  for (const [key, patch] of Object.entries(recordOverrides)) applyRecordOverride(key, patch, overlayState);
  website = overlayState.website;
  const live = records.filter(active);
  const byKind = (kind) => live.filter((r) => r.kind === kind);
  const language = id(languageId ?? field(website, 'defaultlanguage'));
  // A page record without an ID (adx_webpageid, or id: in a .powerpages-site export) cannot be
  // placed in the page tree: it is skipped and reported.
  const rawPages = byKind('webpage').filter((r) => r.id);
  const unidentifiedPages = byKind('webpage').filter((r) => !r.id);
  if (unidentifiedPages.length)
    diagnostics.push({
      code: 'RECORD_ID_MISSING',
      kind: 'webpage',
      count: unidentifiedPages.length,
      files: unidentifiedPages.slice(0, 5).map((r) => r._file),
      message: `${unidentifiedPages.length} web page record${unidentifiedPages.length === 1 ? ' has' : 's have'} no ID (adx_webpageid, or id: in a .powerpages-site export) and cannot be placed in the page tree.`,
    });
  const roots = rawPages.filter((r) => field(r, 'isroot', true) !== false);
  const aliases = new Map();
  for (const r of rawPages) {
    const root = linkId(r, 'rootwebpageid');
    if (root) aliases.set(r.id, root);
  }
  const rootMap = new Map(roots.map((r) => [r.id, r]));
  const urls = new Map();
  const pageUrl = (pageId, seen) => pageUrlFor(pageId, aliases, rootMap, urls, seen);
  const unserved = unservedPages({ aliases, rootMap, records });
  // Preserve the exact imported field origin for lazy provenance indexes. Later disk
  // edits must not relabel already imported/rendered bytes with a newer revision.
  for (const record of records) record._fieldOrigins = {};
  // A sidecar the listing lacks (most records have none) is looked up on disk. All those lookups start together: one after
  // the other, each would take a turn of a process that also answers requests.
  const unlisted = enhanced
    ? []
    : records.flatMap((record) =>
        (SIDECARS[record.kind] ?? [])
          .map((suffix) => `${String(record._file ?? '').replace(/\.ya?ml$/i, '')}.${suffix}`)
          .filter((sidecar) => !contents.has(sidecar)),
      );
  await mapLimit([...new Set(unlisted)], LOOKUP_CONCURRENCY, async (sidecar) => {
    sidecars.set(sidecar, absent.has(sidecar) ? '' : await unlistedText(sidecar, absent));
  });
  const pageBindings = (record) => ({
    pageTemplateId: linkId(record, 'pagetemplateid'),
    formId: linkId(record, 'entityformid', 'entityform'),
    advancedFormId: linkId(record, 'webformid', 'webform'),
    listId: linkId(record, 'entitylistid', 'entitylist'),
  });
  const pages = [];
  // The language content pages of each root page, in export order.
  const copiesOf = Map.groupBy(rawPages, (record) => linkId(record, 'rootwebpageid'));
  for (const r of roots) {
    const copies = copiesOf.get(r.id) ?? [];
    const copy =
      copies.find((c) => linkId(c, 'webpagelanguageid') === language) ??
      copies.find((c) => /en-US/i.test(c._file)) ??
      copies[0] ??
      r;
    const merged = { ...r, ...copy };
    // Every language content page by its website language; the renderer selects one per
    // request (website.selected_language).
    const translations = {};
    for (const variant of copies) {
      const variantLanguage = linkId(variant, 'webpagelanguageid');
      if (!variantLanguage || Object.hasOwn(translations, variantLanguage)) continue;
      const metadata = { ...r, ...variant };
      translations[variantLanguage] = {
        ...pageBindings(metadata),
        ...pageTitles([variant, r], lcid),
        html: await source(variant, 'copy.html', 'copy'),
        css: await source(variant, 'custom_css.css', 'customcss'),
        js: await source(variant, 'custom_javascript.js', 'customjavascript'),
        summary: await source(variant, 'summary.html', 'summary'),
        metadata,
      };
    }
    const url = pageUrl(r.id);
    if (url === null) {
      diagnostics.push({
        code: 'page-hierarchy',
        pageId: r.id,
        file: r._file,
        message: `Web page ${unserved.label(r, r.id)} is not served: ${unserved.page(r.id)}.`,
      });
      continue;
    }
    pages.push({
      id: r.id,
      name: field(r, 'name', ''),
      // The language content page comes first.
      ...pageTitles([copy, r], lcid),
      url,
      parentId: linkId(r, 'parentpageid'),
      ...pageBindings(merged),
      html: await source(copy, 'copy.html', 'copy'),
      css: await source(copy, 'custom_css.css', 'customcss'),
      js: await source(copy, 'custom_javascript.js', 'customjavascript'),
      summary: await source(copy, 'summary.html', 'summary'),
      metadata: merged,
      translations,
    });
  }
  if (codeSite?.entryFile && !pages.some((page) => page.url === '/')) {
    const name = website.name || codeSite.siteName || 'Home';
    const root = { id: 'local-code-site-entry', name, isroot: true, partialurl: '/' };
    pages.push({
      id: root.id,
      name,
      title: name,
      url: '/',
      parentId: null,
      html: '',
      metadata: root,
      translations: {},
    });
    diagnostics.push({
      code: 'CODE_SITE_LOCAL_ENTRY',
      message: 'The compiled app uses a local entry page because the project has no exported home-page record.',
    });
  }
  // The local build as pac pages upload-code-site would store it: the landing page in the Home page copy and one web
  // page per build folder (lib/code-site.mjs codeSiteUploadPages).
  if (codeSite?.entryFile) await codeSiteUploadPages(codeSite, pages, diagnostics);
  const templates = {};
  for (const r of byKind('webtemplate')) {
    const t = {
      id: r.id,
      name: r.name,
      source: await source(r, 'source.html', 'source'),
      metadata: r,
    };
    templates[t.id] = t;
    templates[t.name] = t;
  }
  const snippetRank = pageSnippetRank(language, field(website, 'defaultlanguage'));
  const snippetRows = byKind('contentsnippet').sort((a, b) => snippetRank(a) - snippetRank(b));
  // The preferred record's name comes first: a lookup that ignores letter case takes the first name (snippetNames).
  const snippets = Object.fromEntries(
    snippetRows
      .toSorted((a, b) => snippetRank(b) - snippetRank(a))
      .flatMap((r) => [r.name, r._originalName ?? r.name].map((name) => [name, undefined])),
  );
  const snippetTranslations = {};
  for (const r of snippetRows) {
    const value = await source(r, 'value.html', 'value');
    snippets[r.name] = value;
    const snippetLanguage = linkId(r, 'contentsnippetlanguageid');
    if (snippetLanguage) {
      snippetTranslations[snippetLanguage] ??= {};
      snippetTranslations[snippetLanguage][r.name] = value;
    }
    if (r._originalName && r._originalName !== r.name) {
      snippets[r._originalName] = value;
      if (snippetLanguage) snippetTranslations[snippetLanguage][r._originalName] = value;
      diagnostics.push({
        code: 'DEPLOYMENT_PROFILE_SNIPPET_NAME_ALIAS',
        recordId: r.id,
        sourceName: r._originalName,
        profileName: r.name,
        message:
          'Profile renames a content snippet; its exported source name remains available for template references',
      });
    }
  }
  let settings = {};
  // Enhanced data model: a site setting can name an environment variable instead of a static value. The binding is
  // recorded here (no environment variable state exists at import time); secret-resolver.mjs bindSiteSettings applies
  // the effective value. The mspp_sitesetting table defines source 0 (Table) and 1 (Environment Variable).
  // Keep the schema name too, as Solution seeding generates local definition IDs.
  const settingEnvironmentVariables = {};
  for (const r of byKind('sitesetting')) {
    settings[r.name] = String(field(r, 'value', ''));
    if (Number(field(r, 'source', 0)) !== 1) continue;
    const lookup = id(field(r, 'environmentvariable', r._mspp_environmentvariable_value));
    const schemaName = String(field(r, 'envvar_schema', '')).trim();
    settingEnvironmentVariables[r.name] = lookup && schemaName ? { id: lookup, schemaName } : lookup || schemaName;
  }
  // Every later step reads the site record and the site settings, so a declared fact is applied to them.
  const facts = completeFacts({
    website,
    settings,
    boundSettings: settingEnvironmentVariables,
    authorizationModel,
    bootstrapVersion,
  });
  ({ website, settings } = facts);
  diagnostics.push(...facts.diagnostics);
  const webFiles = [];
  // Active web files that nothing is served for: the platform still links a bootstrap.min.css among them (liquid.mjs).
  const webFilesWithoutContent = [];
  const webFileRecords = byKind('webfile');
  // Attachment lookups are independent; resolve them concurrently, then keep record order.
  const attachments = await mapLimit(webFileRecords, LOOKUP_CONCURRENCY, (r) =>
    webFileAttachment(r, { enhanced, containedSource }),
  );
  const webFileUrl = (parent, partial) => `${parent.replace(/\/$/, '')}/${partial}`;
  for (const [index, r] of webFileRecords.entries()) {
    const parent = pageUrl(field(r, 'parentpageid'));
    const file = attachments[index];
    // Partial URLs are relative to the parent page; leading slashes are dropped as for pages.
    const partial = field(r, 'partialurl') == null ? null : String(field(r, 'partialurl')).replace(/^\/+/, '');
    // A Cloud Blob Address can be the entire content reference. Keep its route even if PAC exported no attachment.
    const hasBlob = Boolean(String(field(r, 'cloudblobaddress', '')).trim());
    const content = r._suppliedFile?.content;
    const hasSource = Boolean(file || content || hasBlob);
    if (!hasSource || parent === null || partial == null) {
      const reasons = [
        !hasSource && 'its attachment file is not in the export',
        parent === null && unserved.parent(field(r, 'parentpageid')),
        partial == null && 'it has no partial URL',
      ].filter(Boolean);
      const onlyContent = reasons.length === 1 && !hasSource;
      diagnostics.push({
        code: 'webfile-missing',
        file: r._file,
        recordId: r.id,
        message:
          `Web file ${unserved.label(r, r.id)} is not served: ${reasons.join('; ')}.` +
          (onlyContent ? ' paqvilo mirage capture-web-files can copy it from the reference site.' : ''),
      });
      if (onlyContent)
        webFilesWithoutContent.push({ id: r.id, name: r.name, url: webFileUrl(parent, partial), metadata: r });
      continue;
    }
    const suppliedBy = await supplyingCorrection(r, { enhanced, containedSource });
    webFiles.push({
      id: r.id,
      name: r.name,
      url: webFileUrl(parent, partial),
      ...(suppliedBy ? { suppliedBy } : {}),
      file,
      // The folder a profile-supplied file is served from instead of the export (see the deployment profile loop).
      ...(r._suppliedFile?.root ? { root: r._suppliedFile.root } : {}),
      // Bytes that the profile holds itself, the name that tells their type, and the profile's file.
      ...(content ? { content, fileName: contentFileName(r, partial), contentSource: r._suppliedFile.source } : {}),
      mimeType: field(r, 'mimetype', r._attachment?.mimeType ?? null),
      metadata: r,
    });
  }
  // The served claimant is moved ahead of the others so every lookup by URL finds it first.
  prioritizeUrlClaims(pages, 'webpage', diagnostics);
  prioritizeUrlClaims(webFiles, 'webfile', diagnostics);
  const pageTemplates = byKind('pagetemplate').map((r) => ({
    id: r.id,
    name: r.name,
    webTemplateId: linkId(r, 'webtemplateid'),
    useHeaderFooter: field(r, 'usewebsiteheaderandfooter', true) !== false,
    rewriteUrl: field(r, 'rewriteurl'),
    metadata: r,
  }));
  // A page bound to an inactive page template (statecode 1) is not found on the hosted site, signed in and anonymous
  // (hosted capture 2026-12-05): its URL answers the site's 404 page (pageTemplateInactive).
  const inactivePageTemplates = records
    .filter((r) => r.kind === 'pagetemplate' && r.id && !active(r))
    .map((r) => ({ id: id(r.id), name: r.name ?? null }));
  for (const template of inactivePageTemplates)
    for (const page of pages)
      for (const copy of [page, ...Object.values(page.translations ?? {})])
        if (copy.pageTemplateId === template.id) {
          diagnostics.push({
            code: 'PAGE_TEMPLATE_INACTIVE',
            pageId: page.id,
            pageTemplateId: template.id,
            pageTemplate: template.name,
            message: `Page '${page.name}' (${page.url}) uses the inactive page template '${template.name ?? template.id}'; its URL answers the Page Not Found page.`,
          });
          break;
        }
  const links = byKind('weblink')
    .map((r) => ({
      id: r.id,
      name: r.name,
      title: field(r, 'title', r.name),
      url: field(r, 'externalurl', pageUrl(field(r, 'pageid'))),
      pageId: linkId(r, 'pageid'),
      parentId: linkId(r, 'parentweblinkid'),
      setId: linkId(r, 'weblinksetid'),
      displayOrder: Number(field(r, 'displayorder', 0)),
      display_page_child_links: field(r, 'displaypagechildlinks', false),
      open_in_new_window: field(r, 'openinnewwindow', false),
      Open_In_New_Window: field(r, 'openinnewwindow', false),
      disable_page_validation: field(r, 'disablepagevalidation', false),
      description: localized(field(r, 'description', ''), lcid),
      metadata: r,
    }))
    .sort((a, b) => a.displayOrder - b.displayOrder);
  for (const link of links) link.weblinks = links.filter((c) => c.parentId === link.id);
  // Web link sets: every active set stays reachable by ID (weblinkSets, export order); the
  // name map holds the FIRST active set per exact name, as the platform's name lookup
  // (first active set in retrieval order). Shared names are reported.
  const weblinkSets = await mapLimit(byKind('weblinkset'), IO_CONCURRENCY, async (r) => {
    const copy = await source(r, 'copy.html', 'copy');
    return {
      id: r.id,
      name: r.name,
      title: field(r, 'title') == null ? null : localized(field(r, 'title'), lcid),
      copy: copy || (field(r, 'copy') == null ? null : copy),
      metadata: r,
      weblinks: links.filter((c) => c.setId === r.id && !c.parentId),
    };
  });
  const weblinks = {};
  for (const set of weblinkSets) {
    if (!Object.hasOwn(weblinks, set.name)) {
      weblinks[set.name] = set;
      continue;
    }
    diagnostics.push({
      code: 'WEBLINK_SET_NAME_SHARED',
      name: set.name,
      id: set.id,
      usedId: weblinks[set.name].id,
      message: `Another active web link set is also named "${set.name}"; lookups by name use the first set (${weblinks[set.name].id}); this set (${set.id}) is reachable by its ID.`,
    });
  }
  // Site markers resolve to the first active record with the exact name (legacy
  // name lookup is case-sensitive and takes the first match).
  const sitemarkers = {};
  const siteMarkers = [];
  for (const r of byKind('sitemarker')) {
    const pageId = linkId(r, 'pageid');
    siteMarkers.push({ id: r.id, name: r.name, pageId });
    if (Object.hasOwn(sitemarkers, r.name)) {
      diagnostics.push({
        code: 'SITE_MARKER_DUPLICATE',
        id: r.id,
        name: r.name,
        message: 'Another active site marker has the same name; the first exported marker is used.',
      });
      continue;
    }
    sitemarkers[r.name] = pages.find((p) => p.id === pageId) ?? { url: null };
  }
  const all = (kind) => records.filter((r) => r.kind === kind);
  const flagOf = (value) =>
    value === true || value === 1 || (typeof value === 'string' && value.toLowerCase() === 'true');
  const idList = (value) => {
    let values;
    if (Array.isArray(value)) values = value;
    else if (value == null) values = [];
    else values = [value];
    return values.map((item) => id(item)).filter(Boolean);
  };
  // The special web roles are identified by their Authenticated/Anonymous Users Role
  // flags. An export without an active flagged role falls back to the documented default
  // role name, with a diagnostic (an enhanced export can leave "Authenticated Users"
  // unflagged).
  for (const [flag, defaultName] of [
    ['authenticatedusersrole', 'Authenticated Users'],
    ['anonymoususersrole', 'Anonymous Users'],
  ]) {
    const roles = byKind('webrole');
    applyWebRoleDefaultFlag(flag, defaultName, roles, diagnostics, flagOf);
  }
  // Publishing states are evaluated by their Is Visible flag; the legacy content map
  // loads them without a statecode filter, so inactive state records keep applying.
  const publishingStates = all('publishingstate').map((r) => ({
    id: r.id,
    name: r.name,
    isVisible: flagOf(field(r, 'isvisible', false)),
    isDefault: flagOf(field(r, 'isdefault', false)),
    displayOrder: Number(field(r, 'displayorder', 0)),
    active: active(r),
  }));
  // adx_redirect matching has no statecode filter in the legacy provider.
  const redirects = all('redirect').map((r) => ({
    id: r.id,
    name: r.name,
    inboundUrl: field(r, 'inboundurl'),
    statusCode: field(r, 'statuscode') == null ? null : Number(field(r, 'statuscode')),
    redirectUrl: field(r, 'redirecturl') ?? null,
    webPageId: linkId(r, 'webpageid') || null,
    siteMarkerId: linkId(r, 'sitemarkerid') || null,
    active: active(r),
    file: r._file,
  }));
  const urlHistory = byKind('urlhistory').map((r) => ({
    id: r.id,
    path: field(r, 'name', r.name),
    webPageId: linkId(r, 'webpageid') || null,
    changedDate: field(r, 'changeddate') ?? null,
  }));
  const websiteAccess = byKind('websiteaccess').map((r) => ({
    id: r.id,
    name: r.name,
    roleIds: idList(field(r, 'websiteaccess_webrole', [])),
    manageContentSnippets: flagOf(field(r, 'managecontentsnippets', false)),
    manageSiteMarkers: flagOf(field(r, 'managesitemarkers', false)),
    manageWebLinkSets: flagOf(field(r, 'manageweblinksets', false)),
    previewUnpublishedEntities: flagOf(field(r, 'previewunpublishedentities', false)),
  }));
  const portalLanguages = await portalLanguagesOnce();
  const portalLanguageById = await linkedLanguages();
  // URL language codes: the exported code (enhanced site languages, or the linked portal
  // language of a short-key export), else the documented portal-language catalogue by the
  // website language name, else (default language) by the website's base LCID.
  const baseLcid = Number(field(website, 'website_language')) || null;
  const websiteLanguages = byKind('websitelanguage').map((r) => {
    const stateId = linkId(r, 'publishingstate', 'publishingstateid');
    const state = publishingStates.find((s) => s.id === stateId);
    const isDefault = Boolean(language) && r.id === language;
    const linked = portalLanguageById.get(id(field(r, 'portallanguageid')));
    const known = websiteLanguageFacts(r, { linked, isDefault, baseLcid });
    if (!known)
      diagnostics.push({
        code: 'WEBSITE_LANGUAGE_CODE_UNKNOWN',
        id: r.id,
        name: r.name,
        message: 'The website language name matches no documented portal language; its URL language code is unknown.',
      });
    return {
      id: r.id,
      name: r.name,
      portalLanguageId: id(field(r, 'portallanguageid')) || null,
      publishingStateId: stateId || null,
      published: state ? state.isVisible : true,
      isDefault,
      ...(known ? { code: known.code, lcid: known.lcid } : {}),
      ...(linked?.displayName ? { displayName: linked.displayName } : {}),
    };
  });
  const normalizeComponent = (r) => ({
    id: r.id,
    name: r.name,
    entityName: field(r, 'entitylogicalname', field(r, 'entityname')),
    formName: field(r, 'formname'),
    mode: field(r, 'mode', r.kind === 'basicform' ? 100000000 : undefined),
    js: field(r, 'customjavascript', ''),
    metadata: r,
  });
  const forms = byKind('basicform').map(normalizeComponent);
  for (const f of forms) f.js = await source(f.metadata, 'custom_javascript.js', 'customjavascript');
  const lists = byKind('list').map(normalizeComponent);
  for (const list of lists) list.js = await source(list.metadata, 'custom_javascript.js', 'customjavascript');
  for (const step of byKind('advancedformstep'))
    step.customJavascript = await source(step, 'custom_javascript.js', 'customjavascript');
  const shortcuts = byKind('shortcut').map((record) => {
    // A shortcut has one target: the first set of external URL, web page, survey, web file, event and forum
    // (https://learn.microsoft.com/power-pages/configure/place-child-nodes#manage-shortcuts). Enhanced mspp_shortcut
    // offers only the external URL, web page and web file columns, so a standard export's survey, event or forum
    // target is reported and leaves the shortcut without a URL; a lower-priority web file is not used in its place.
    const selected = SHORTCUT_TARGET_FIELDS.find((name) => field(record, name));
    const unsupported = SHORTCUT_UNSUPPORTED_TARGETS[selected];
    if (unsupported)
      diagnostics.push({
        code: 'SHORTCUT_TARGET_UNSUPPORTED',
        shortcutId: record.id,
        targetId: id(field(record, selected)),
        targetKind: unsupported,
        message: `The shortcut targets a ${unsupported}, which the enhanced shortcut table (mspp_shortcut) does not offer and Mirage does not host; the shortcut has no URL.`,
      });
    const externalUrl = selected === 'externalurl' ? field(record, 'externalurl') : null;
    const targetPageId = selected === 'webpageid' ? linkId(record, 'webpageid') : null;
    const targetFileId = selected === 'webfileid' ? linkId(record, 'webfileid') : null;
    const target = pages.find((page) => page.id === targetPageId) ?? webFiles.find((file) => file.id === targetFileId);
    if (!target && (targetPageId || targetFileId))
      diagnostics.push({
        code: 'SHORTCUT_TARGET_UNRESOLVED',
        shortcutId: record.id,
        targetId: targetPageId ?? targetFileId,
        targetKind: targetPageId ? 'webpage' : 'webfile',
        message: 'The selected shortcut target does not resolve to an exported page or web file attachment.',
      });
    return {
      id: record.id,
      name: record.name,
      title: localized(field(record, 'title') || target?.title || target?.name || record.name, lcid),
      description: field(record, 'description'),
      url: externalUrl ?? target?.url ?? null,
      parentId: linkId(record, 'parentpage_webpageid'),
      targetPageId,
      targetFileId,
      displayOrder: Number(field(record, 'displayorder', 0)),
      disableTargetValidation: field(record, 'disabletargetvalidation', false),
      metadata: record,
    };
  });
  // Server logic (component type 35, adx_serverlogic): the record, its web roles and its code
  // file. Execution requires an explicit trusted pack registration; imports alone
  // keep /_api/serverlogics/<name> unsupported (lib/server-logic.mjs).
  const serverLogics = await mapLimit(byKind('serverlogic'), IO_CONCURRENCY, async (record) => {
    const folder = path.dirname(record._file);
    const stem = path.basename(record._file).replace(/\.serverlogic\.ya?ml$/i, '');
    const candidates = enhanced
      ? [record._attachment?.name ? path.join(folder, 'filecontent', record._attachment.name) : null]
      : [
          path.join(folder, `${stem}.js`),
          path.join(folder, `${record.name}.js`),
          `${record._file.replace(/\.ya?ml$/i, '')}.js`,
        ];
    let file = null;
    for (const candidate of candidates.filter(Boolean)) {
      const contained = await containedSource(candidate);
      if (contained) {
        file = contained;
        break;
      }
    }
    if (!file)
      diagnostics.push({
        code: 'SERVER_LOGIC_CODE_MISSING',
        id: record.id,
        name: record.name,
        file: record._file,
        message: `Server logic "${record.name}" has no code file in the export.`,
      });
    return {
      id: record.id,
      name: record.name,
      displayName: field(record, 'display_name', null),
      description: field(record, 'description', null),
      roleIds: idList(field(record, 'serverlogic_adx_webrole', [])),
      file,
    };
  });
  // A deactivated server logic is not found on the hosted site (recorded, two runs), also when a Solution layer has an
  // active copy of it (operation-catalogue.mjs withSolutionOperations).
  const inactiveServerLogicIds = records
    .filter((record) => record.kind === 'serverlogic' && !active(record))
    .map((record) => record.id);
  // Cloud flows (component type 33, adx_cloudflowconsumer): the trigger URL path, the flow and
  // its web roles. Local execution requires a trusted pack registration; otherwise a trigger is 501.
  const relationshipOf = (record, name) => {
    const found = Object.keys(record).find((key) => profileField(key.toLowerCase()) === name);
    return idList(found ? record[found] : []);
  };
  const cloudFlows = byKind('cloudflowconsumer').map((record) => {
    const apiUrl = field(record, 'flowapiurl');
    let triggerPath = null;
    try {
      triggerPath = apiUrl ? new URL(String(apiUrl), 'http://local.invalid').pathname : null; // NOSONAR: reserved or loopback placeholder host, not a real transport
    } catch {
      /* Optional metadata remains absent when its source cannot be parsed or read. */
    }
    return {
      id: record.id,
      name: record.name,
      path: triggerPath,
      processId: id(field(record, 'processid') ?? record._adx_processid_value) || null,
      roleIds: relationshipOf(record, 'cloudflowconsumer_adx_webrole'),
    };
  });
  // Platform changes the runtime reports instead of modelling (lib/platform-changes.mjs).
  diagnostics.push(
    ...platformChangeDiagnostics({ website, lists, forms, records, pages, templates, settings, dataModel }),
  );
  const codeSiteSetting = Object.keys(settings).find((name) => name.toLowerCase() === 'codesite/enabled');
  const codeSiteEnabled =
    codeSiteSetting !== undefined && flagOf(settings['CodeSite/Enabled'] ?? settings[codeSiteSetting]);
  // A source with zero recognised pages is not a portal (serve, inspect and bootstrap-report
  // refuse it through assertPortalSource, lib/source-dialect.mjs).
  if (!pages.length)
    diagnostics.push({
      code: 'PORTAL_SOURCE_EMPTY',
      dialect: layout.dialect,
      message: unrecognisedSourceMessage(sourceDir, layout, {
        pageRecords: records.filter((record) => record.kind === 'webpage').length,
      }),
    });
  return {
    sourceDir,
    source: layout,
    selectedLanguageId: language,
    selectedLcid: lcid,
    // The site's data model (the runtime's adx_ or powerpagecomponent tables and relationships).
    format: dataModel,
    dataModel,
    dataModelSource,
    platformFacts: importedFacts({
      dataModel,
      // An export with adx_ or short keys does not record its data model.
      dataModelSource: recordsDataModel || dataModelSource === 'configured' ? dataModelSource : 'default',
      website,
      settings,
      sources: facts.sources,
    }),
    codeSite,
    isSpaSite: Boolean(codeSite?.entryFile) || flagOf(field(website, 'isspasite', false)) || codeSiteEnabled,
    website,
    pages,
    templates,
    snippets,
    snippetTranslations,
    settings,
    settingEnvironmentVariables,
    webFiles,
    webFilesWithoutContent,
    pageTemplates,
    inactivePageTemplates,
    weblinks,
    weblinkSets,
    sitemarkers,
    siteMarkers,
    shortcuts,
    redirects,
    urlHistory,
    publishingStates,
    websiteAccess,
    websiteLanguages,
    portalLanguages,
    serverLogics,
    inactiveServerLogicIds,
    cloudFlows,
    language: language
      ? (websiteLanguages.find((entry) => entry.id === language) ?? {
          id: language,
          published: true,
          ...(portalLanguage({ lcid: baseLcid })
            ? { code: portalLanguage({ lcid: baseLcid }).code, lcid: baseLcid }
            : {}),
        })
      : null,
    forms,
    lists,
    advancedForms: byKind('advancedform').map(normalizeComponent),
    records,
    diagnostics,
    deploymentProfile: deploymentProfile ?? null,
    deploymentProfileFile: selectedProfileFile,
    ...(modulePatches.size
      ? { computedProfileRevision: sourceRevisionOf(JSON.stringify([...modulePatches.values()])) }
      : {}),
    profileChanges,
    corrections: corrected,
  };
}

export { field as portalField, normalizePortalPath };
