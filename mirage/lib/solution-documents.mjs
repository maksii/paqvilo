// Solution document paths and the shared projection of ZIP entries into documents.
import {
  inflateSolutionZipMember,
  SCAN_ARCHIVE_BYTES,
  validateSolutionZipDirectory,
} from './dataverse-solution-assets.mjs';
import { CANVAS_MSAPP_LIMIT, classifyInventoryPath } from './solution-inventory.mjs';

export const XML_LIMIT = 128 * 1024 * 1024;

/** Classify a path inside a solution tree (or loose metadata directory). */
export function classifySolutionPath(relative) {
  const parts = String(relative).replaceAll('\\', '/').split('/');
  const lower = parts.map((part) => part.toLowerCase());
  const file = lower.at(-1),
    parent = lower.at(-2);
  const xml = file.endsWith('.xml');
  const { app, workflow, plugin, form, view } = inspectSolutionPath(parts, lower, file, xml);
  if (app) return { kind: 'app' };
  if (workflow) return { kind: 'workflow' };
  if (plugin) return { kind: 'plugin' };
  return classifyRemainingSolutionPath(parts, lower, file, parent, xml, form, view);
}

function inspectSolutionPath(parts, lower, file, xml) {
  let app = false,
    workflow = false,
    plugin = false,
    form,
    view;
  // Inspect segments once: repeated directory names in an invalid long path
  // cannot cause a suffix regex to retry the entire remaining path.
  for (let index = 0; index < lower.length - 1; index++) {
    const folder = lower[index];
    const descendantXml = xml && (index < lower.length - 2 || file.length > 4);
    if (descendantXml) ({ app, workflow, plugin } = inspectXmlFolder(folder, { app, workflow, plugin }));
    ({ form, view } = inspectEntityFolder(parts, lower, index, folder, file, xml, { form, view }));
  }
  return { app, workflow, plugin, form, view };
}

function inspectXmlFolder(folder, flags) {
  if (folder === 'appmodules' || folder === 'appmodulesitemaps' || folder === 'sitemaps') flags.app = true;
  if (folder === 'workflows') flags.workflow = true;
  if (
    folder === 'pluginassemblies' ||
    folder === 'plugintypes' ||
    folder === 'sdkmessageprocessingsteps' ||
    folder === 'sdkmessages'
  )
    flags.plugin = true;
  return flags;
}

function inspectEntityFolder(parts, lower, index, folder, file, xml, names) {
  if (
    folder === 'entities' &&
    parts[index + 1] &&
    index + 3 < lower.length &&
    xml &&
    (index + 3 < lower.length - 1 || file.length > 4)
  ) {
    if (lower[index + 2] === 'formxml') names.form ??= parts[index + 1];
    if (lower[index + 2] === 'savedqueries') names.view ??= parts[index + 1];
  }
  return names;
}

function classifyRemainingSolutionPath(parts, lower, file, parent, xml, form, view) {
  return (
    classifyMetadataPath(parts, lower, file, parent, xml, form, view) ??
    classifyEnvironmentPath(parts, lower, file) ??
    classifyInventoryPath(parts, lower)
  );
}

function classifyMetadataPath(parts, lower, file, parent, xml, form, view) {
  return (
    classifyEntityMetadataPath(parts, lower, file, parent, xml, form, view) ??
    classifyOtherMetadataPath(parts, file, parent, xml)
  );
}

function classifyEntityMetadataPath(parts, lower, file, parent, xml, form, view) {
  if (parent === 'formulas' && /\.(?:ya?ml|xaml)$/i.test(file) && (parts.length === 2 || lower.at(-4) === 'entities'))
    return { kind: 'formula', formulaFile: parts.at(-1), ...(parts.length > 2 ? { entityDir: parts.at(-3) } : {}) };
  if (lower.at(-3) === 'entities' && parts.at(-2) && file === 'entity.xml')
    return { kind: 'entity', entityDir: parts.at(-2) };
  if (form !== undefined) return { kind: 'form', entityDir: form };
  if (view !== undefined) return { kind: 'view', entityDir: view };
}

function classifyOtherMetadataPath(parts, file, parent, xml) {
  if (parent === 'optionsets' && xml && file.length > 4) return { kind: 'optionset' };
  if ((parent === 'relationships' && xml && file.length > 4) || file === 'relationships.xml')
    return { kind: 'relationships' };
  // SolutionPackager keeps this one part of customizations.xml, every profile included, in a file of its own.
  if (file === 'customizations.xml' || (parent === 'other' && file === 'fieldsecurityprofiles.xml'))
    return { kind: 'customizations' };
  if ((parent === 'other' || parts.length === 1) && file === 'solution.xml') return { kind: 'solution' };
  // An unpacked web resource: its definition next to the file. The file itself is read when its content is asked for.
  if (file.endsWith('.data.xml') && parts.some((part) => part.toLowerCase() === 'webresources'))
    return { kind: 'webresource' };
}

function classifyEnvironmentPath(parts, lower, file) {
  // As `pac solution pack` writes the values of a YAML repository.
  if (lower.at(-4) === 'environmentvariabledefinitions' && /^environmentvariablevalues?\.xml$/.test(file))
    return { kind: 'envvalue', envDir: parts.at(-3) };
  if (lower.at(-3) === 'environmentvariabledefinitions' && parts.at(-2)) {
    if (file === 'environmentvariabledefinition.xml') return { kind: 'envdef', envDir: parts.at(-2) };
    if (
      [
        'environmentvariablevalue.json',
        'environmentvariablevalues.json',
        'environmentvariablevalue.xml',
        'environmentvariablevalues.xml',
      ].includes(file)
    )
      return { kind: 'envvalue', envDir: parts.at(-2) };
  }
  // The YAML source-control format names the values file environment_variable_values.json:
  // https://learn.microsoft.com/power-platform/alm/solution-source-control-yaml-format#component-type-support
  if (file === 'environment_variable_values.json' && lower.length > 1)
    return { kind: 'envvalue', envDir: parts.at(-2) };
}
const SCHEMA_KINDS = new Set([
  'app',
  'form',
  'view',
  'workflow',
  'entity',
  'formula',
  'relationships',
  'customizations',
  'optionset',
  'solution',
  'envdef',
  'envvalue',
  'xml',
  'plugin',
  'webresource',
  'inventory',
]);

export const isSchemaFile = (file) => SCHEMA_KINDS.has(file.kind) || file.kind === 'zip' || file.kind === 'yaml';

// ---- ZIP (in memory; no archive path is written to disk)

// The entries the scan keeps; the others are skipped unread, so only traversal and header checks apply to them.
const zipClassification = (name) => {
  const classified = classifySolutionPath(name);
  return SCHEMA_KINDS.has(classified?.kind) ? classified : null;
};

/**
 * Walks the central directory through the shared asset-reader checks before any payload is inflated: entry count, declared
 * sizes against the budget, offsets inside the archive and no shared local header. Refusals throw SolutionArchiveError.
 * A local header whose content disagrees with its directory fails only the payload that needs it: an XML document throws,
 * and a binary inventory payload reports its failure when it is read. The archive ceiling is SCAN_ARCHIVE_BYTES.
 */
export function readSolutionZip(buffer) {
  const { bytes, members } = validateSolutionZipDirectory(buffer, {
    archiveBytes: SCAN_ARCHIVE_BYTES,
    deferLocalHeaders: true,
    strictNames: (name) => Boolean(zipClassification(name)),
  });
  const documents = [];
  for (const member of members) {
    const document = zipDocument(
      member.name,
      member.info.unpacked,
      (options) => inflateSolutionZipMember(bytes, member, options),
      member.error,
    );
    if (document) documents.push(document);
  }
  return documents;
}

/** Import has already validated every header, size and CRC through readSolutionAssetEntries. */
export function solutionAssetDocuments(entries) {
  return entries.map(({ name, data }) => zipDocument(name, data.length, () => data)).filter(Boolean);
}

function zipDocument(name, size, read, error) {
  const classified = zipClassification(name);
  if (!classified) return null;
  // Binary inventory payloads (.msapp) and oversized component files keep name and size until requested.
  if (classified.kind === 'inventory' && (!/\.(?:xml|json|ya?ml)$/i.test(name) || size > XML_LIMIT)) {
    return {
      name,
      size,
      ...classified,
      read: (limit = CANVAS_MSAPP_LIMIT) => {
        if (size > limit) throw new Error('Solution archive entry exceeds its read limit.');
        if (error) throw error;
        return read({ maxBytes: limit });
      },
    };
  }
  if (error) throw error;
  if (size > XML_LIMIT) throw new Error('Invalid or oversized solution XML entry.');
  const xml = read({ maxBytes: XML_LIMIT, verifyCrc: false }).toString('utf8');
  return { name, xml, ...classified };
}
