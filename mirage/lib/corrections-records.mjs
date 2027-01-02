// How a correction reads and writes the records of one import (importer.mjs): it sees the text that the portal serves,
// side files and profile values included, and what it writes names the corrections file as its source.
import fs from 'node:fs/promises';
import { applyCorrections } from './corrections-apply.mjs';
import { COMPONENT_TYPE_OF_KIND } from './portal-component-types.mjs';
import { portalField, portalRecordId } from './portal-field.mjs';

// The fields whose text can lie in a side file, by the name of that file.
const SIDE_FILES = {
  copy: 'copy.html',
  summary: 'summary.html',
  source: 'source.html',
  value: 'value.html',
  customcss: 'custom_css.css',
  customjavascript: 'custom_javascript.js',
};
const WITH_SIDE_FILES = new Set([
  'webpage',
  'webtemplate',
  'contentsnippet',
  'weblinkset',
  'basicform',
  'list',
  'advancedformstep',
]);
const isContent = (record, field) => record.kind === 'webfile' && field === 'filecontent';

/** A stored value that holds one text for each language, with the one for `lcid` replaced; else just the new value. */
function withLanguageText(stored, lcid, value) {
  if (typeof stored !== 'string' || !stored.trimStart().startsWith('[')) return value;
  try {
    const entries = JSON.parse(stored);
    const selected = entries.find((entry) => Number(entry?.LCID) === Number(lcid)) ?? entries[0];
    if (!selected || !('LCID' in selected)) return value;
    selected.Value = String(value);
    return JSON.stringify(entries);
  } catch {
    return value; // A plain text that starts with a bracket.
  }
}

function reader({ source, webFile, localized }) {
  const hasSideFile = (record, field) => WITH_SIDE_FILES.has(record.kind) && Object.hasOwn(SIDE_FILES, field);
  const read = async (record, field) => {
    if (isContent(record, field)) {
      if (record._suppliedFile?.content) return record._suppliedFile.content;
      const file = await webFile(record);
      return file ? fs.readFile(file) : null;
    }
    return hasSideFile(record, field)
      ? source(record, SIDE_FILES[field], field)
      : localized(portalField(record, field));
  };
  const origin = async (record, field) => {
    if (isContent(record, field)) return (await webFile(record)) ?? record._suppliedFile?.source ?? record._file;
    if (hasSideFile(record, field)) {
      await source(record, SIDE_FILES[field], field);
      return record._fieldOrigins[field].file;
    }
    return record._profileSourceFiles?.[field] ?? record._file ?? null;
  };
  return { read, origin };
}

function writer({ lcid, revisions }) {
  return (record, field, given, entry) => {
    const fromSideFile = record._fieldOrigins?.[field]?.sidecar;
    if (field === 'name') record._originalName ??= record.name;
    const value = fromSideFile ? given : withLanguageText(portalField(record, field), lcid, given);
    for (const alias of [`adx_${field}`, `mspp_${field}`]) delete record[alias];
    if (isContent(record, field)) {
      record._suppliedFile = { content: Buffer.from(given), source: entry.file, path: null };
      delete record.filecontent; // The bytes of a web file stay out of its metadata.
    } else record[field] = value;
    record._profileFields = { ...record._profileFields, [field]: isContent(record, field) ? null : value };
    record._profileSourceFiles = { ...record._profileSourceFiles, [field]: entry.file };
    record._profileRevisions = { ...record._profileRevisions, [entry.file]: revisions.get(entry.file) };
    record._corrections = { ...record._corrections, [field]: { id: entry.id, file: entry.file } };
  };
}

const newRecord = (enhanced) => (kind, id, name, entry) => ({
  kind,
  id,
  name,
  _file: entry.file,
  // No file of the export lies beside it.
  _created: true,
  ...(kind === 'webpage' ? { isroot: true } : {}),
  ...(enhanced && COMPONENT_TYPE_OF_KIND[kind] ? { powerpagecomponenttype: COMPONENT_TYPE_OF_KIND[kind] } : {}),
});

/** The record of a snapshot that is `record`; one without an id is found by its name. */
const recordIn = ({ records, website }, record, current) =>
  record === current
    ? website
    : records.find(
        (item) => item.kind === record.kind && (record.id ? item.id === record.id : item.name === record.name),
      );

/**
 * Applies the plan's entries to `records` and `website` and returns `{ apply, configured, profile, rows }`, or null
 * without a plan. `exported` holds the records before the deployment profile, `applyProfile` puts the files of another
 * one over a copy of them, and the other members are how the importer reads a text, a web file and the languages.
 */
export async function correctedRecords(plan, deps) {
  if (!plan) return null;
  const { records, website, exported, applyProfile, languages, enhanced } = deps;
  const { read, origin } = reader(deps);
  const profiles = new Map();
  const profile = (id) => {
    if (!profiles.has(id)) profiles.set(id, borrowedRecords(id));
    return profiles.get(id);
  };
  const borrowedRecords = async (id) => {
    const copies = exported.records.map((record) => ({ ...record }));
    await applyProfile(id, plan.borrowed.get(id).pagesFiles, copies);
    return { records: copies, website: copies.find((record) => record.kind === 'website') ?? exported.website, read };
  };
  const create = newRecord(enhanced);
  const rows = await applyCorrections(plan, {
    records,
    website: () => website,
    websiteId: () => portalRecordId(website.id ?? portalField(website, 'websiteid')),
    read,
    write: writer({ lcid: deps.lcid, revisions: plan.revisions }),
    origin,
    languages,
    exported: async () => ({ ...exported, read }),
    profile,
    recordIn: (snapshot, record) => recordIn(snapshot, record, website),
    create: (...given) => {
      const record = create(...given);
      records.push(record);
      return record;
    },
  });
  return { apply: plan.apply, configured: plan.entries.length, profile: plan.profile, rows };
}
