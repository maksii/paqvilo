import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from '../../lense/yaml-lazy.mjs';
import { componentIdentity, componentContent } from '../../lense/portal-model.mjs';
import { portalField } from './portal-field.mjs';
import { pageSnippetRecords } from './page-snippets.mjs';
import { createModelDrivenMetadataIndex } from '../../lense/model-driven-metadata.mjs';
import { readLocalFileSync, realLocalPath, withRootAdmission } from '../../lense/local-file.mjs';
import { runInSteps } from './cooperative.mjs';
import { isPagesModule } from './pages-profile-module.mjs';
import { hasWebFileSource, webFileSourceName } from './web-file-source.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const configurationGuards = new WeakMap();
const trustedProfileFiles = new WeakMap();
// Values a pages module computed, and web files whose bytes a profile holds: the file holds no text to open or edit for them.
const computedValues = new WeakSet();
const norm = (value) =>
  String(value?.id ?? value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const suffixes = {
  source: 'source.html',
  copy: 'copy.html',
  summary: 'summary.html',
  value: 'value.html',
  customcss: 'custom_css.css',
  customjavascript: 'custom_javascript.js',
};
const renderedFields = [
  ...Object.keys(suffixes),
  'name',
  'title',
  'description',
  'meta_description',
  'label',
  'instructions',
  'question',
  'validationregularexpressionerrormessage',
];
const localizedValues = (value) => {
  // Only a JSON array can be localized; skip parsing (and throwing on) markup.
  if (!/^[ \t\n\r]*\[/.test(value)) return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.some((entry) => entry && Number.isSafeInteger(Number(entry.LCID)))
      ? parsed
      : null;
  } catch {
    return null;
  }
};

function sourceFieldOrigin(record, field, { portal, fieldBodies, absent }) {
  if (Object.hasOwn(record?._fieldOrigins ?? {}, field)) return record._fieldOrigins[field];
  const profileFile = record?._profileSourceFiles?.[field],
    file = profileFile ?? record?._file;
  const value = Object.hasOwn(record?._profileFields ?? {}, field)
    ? record._profileFields[field]
    : portalField(record ?? {}, field);
  if (
    !profileFile &&
    !Object.hasOwn(record?._profileFields ?? {}, field) &&
    file &&
    /\.ya?ml$/i.test(file) &&
    suffixes[field]
  ) {
    const sidecar = file.replace(/\.ya?ml$/i, '.' + suffixes[field]);
    if (!fieldBodies.has(sidecar)) {
      try {
        // Most fields have no sidecar: one stat instead of a failing guarded read.
        fieldBodies.set(
          sidecar,
          absent(sidecar)
            ? null
            : readLocalFileSync(sidecar, { root: portal.sourceDir, maxBytes: 8 * 1024 * 1024, encoding: 'utf8' }),
        );
      } catch {
        fieldBodies.set(sidecar, null);
      }
    }
    const body = fieldBodies.get(sidecar);
    if (body) return { value: body, file: sidecar, sidecar: true };
  }
  return { value, file, sidecar: false };
}

// The correction (corrections-records.mjs) that a source holds: that of its field, or for a whole record the first one.
function correctionOf(record, field) {
  const corrections = record._corrections ?? {};
  if (field === '$record') return Object.values(corrections)[0];
  return corrections[field === '$content' ? 'filecontent' : field];
}

function addPortalSource(context, record, field, text, extra = {}) {
  if (typeof text !== 'string' || !record?.id) return null;
  const { portal, profileId, lcid, sources, records, identityDiagnostics, textHash } = context;
  const languageId =
    norm(portalField(record, 'contentsnippetlanguageid') ?? portalField(record, 'webpagelanguageid')) || null;
  const selectedProfile = extra.profileId ?? (record._profileSourceFiles?.[field] ? record._deploymentProfile : null);
  const origin = sourceFieldOrigin(record, field, context);
  const localized = origin.sidecar ? null : localizedValues(origin.value);
  if (localized && extra.lcid === undefined) {
    const selected = localized.findIndex((entry) => Number(entry?.LCID) === Number(lcid));
    const index = Math.max(0, selected);
    extra = { ...extra, lcid: Number(localized[index].LCID), jsonPath: [index, 'Value'] };
    if (text === origin.value) text = localized[index].Value;
  }
  if (typeof text !== 'string') return null;
  const selectedIdentityProfile = selectedProfile ?? profileId ?? null;
  const key = JSON.stringify([
    textHash(String(portal.sourceDir ?? 'memory')),
    record.kind,
    norm(record.id),
    field,
    languageId,
    selectedIdentityProfile,
    extra.layer ?? null,
    extra.lcid ?? null,
  ]);
  const { id, revision } = context.identity(key, text);
  const sourceFile = origin.file;
  const ref = {
    id,
    key,
    kind: record.kind,
    recordId: norm(record.id),
    fieldPath: [field],
    languageId,
    profileId: selectedIdentityProfile,
    layer: extra.layer ?? null,
    contentRevision: revision,
    region: { start: 0, end: text.length, line: 1, column: 1 },
    file: sourceFile ?? null,
    sourceDir: portal.sourceDir,
    text,
    name: record.name ?? '',
    ...extra,
  };
  const correction = correctionOf(record, field);
  if (correction) ref.correction = { ...correction };
  trustProfileSource(ref, selectedProfile, portal, sourceFile);
  reportDuplicateSource(ref, field, sources.get(ref.id), identityDiagnostics);
  sources.set(ref.id, ref);
  if (ref.lcid !== undefined) records.set(`${norm(record.id)}:${field}:lcid:${ref.lcid}`, ref);
  if (extra.lcid === undefined || Number(extra.lcid) === Number(lcid) || !records.has(`${norm(record.id)}:${field}`))
    records.set(`${norm(record.id)}:${field}`, ref);
  return ref;
}

function trustProfileSource(ref, selectedProfile, portal, sourceFile) {
  if (!selectedProfile || !portal.deploymentProfileFile || !sourceFile) return;
  const files = [portal.deploymentProfileFile].flat();
  if (!files.some((file) => path.resolve(sourceFile) === path.resolve(file))) return;
  if (isPagesModule(sourceFile)) computedValues.add(ref);
  else trustedProfileFiles.set(ref, path.resolve(sourceFile));
}

function reportDuplicateSource(ref, field, previous, identityDiagnostics) {
  if (
    previous?.ambiguous ||
    (previous &&
      (previous.file !== ref.file || (ref.lcid !== undefined && previous.jsonPath?.[0] !== ref.jsonPath?.[0])))
  ) {
    ref.ambiguous = true;
    identityDiagnostics.push({
      kind: 'source-identity',
      recordId: ref.recordId,
      field,
      reason: 'duplicate-source-identity',
    });
  }
}

// The first index of a large export hashes every record, so it gives other work a turn between them.
function* indexPortalRecords(portal, fieldOrigin, add) {
  for (const record of portal.records ?? []) {
    indexPortalRecord(record, fieldOrigin, add);
    yield;
  }
}

function indexPortalRecord(record, fieldOrigin, add) {
  const configurationKind = {
    basicform: 'basic-form',
    advancedform: 'advanced-form',
    advancedformstep: 'advanced-form-step',
    list: 'list',
    pagetemplate: 'page-template',
    // Form metadata rows configure one field, section, tab, subgrid, notes or timeline of a basic or advanced form.
    basicformmetadata: 'basic-form-metadata',
    advancedformmetadata: 'advanced-form-metadata',
  }[record.kind];
  if (configurationKind) {
    const text = JSON.stringify(Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith('_'))));
    const ref = add(record, '$record', text, {
      componentKey: `${configurationKind}:${norm(record.id)}`,
      relationship: 'definition',
      semanticConfiguration: true,
      ...(record._deploymentProfile ? { profileId: record._deploymentProfile } : {}),
    });
    if (ref)
      configurationGuards.set(ref, {
        sourceRevision: record._sourceRevision,
        profiles: record._profileRevisions ?? {},
        unbacked: Object.keys(record._profileFields ?? {}).some((field) => !record._profileSourceFiles?.[field]),
      });
  }
  for (const field of renderedFields) addRenderedField(record, field, fieldOrigin, add);
}

function addRenderedField(record, field, fieldOrigin, add) {
  const origin = fieldOrigin(record, field),
    value = origin.value;
  if (typeof value !== 'string') return;
  const relation =
    record.kind === 'advancedformstep' && ['title', 'name'].includes(field)
      ? { componentKey: 'advanced-form-step:' + norm(record.id), relationship: 'label' }
      : {};
  const localized = origin.sidecar ? null : localizedValues(value);
  if (localized)
    localized.forEach((entry, index) =>
      add(record, field, entry.Value, { ...relation, lcid: Number(entry.LCID), jsonPath: [index, 'Value'] }),
    );
  else add(record, field, value, relation);
}

function indexTemplates(portal, add, templates) {
  for (const template of new Set(Object.values(portal.templates ?? {}))) {
    const ref = add(template.metadata ?? { kind: 'webtemplate', ...template }, 'source', template.source);
    if (!ref) continue;
    templates.set(norm(template.id), ref);
    templates.set(String(template.name).toLowerCase(), ref);
  }
}

function indexPageScripts(portal, add) {
  for (const component of [...(portal.forms ?? []), ...(portal.lists ?? [])])
    add(component.metadata, 'customjavascript', component.js);
  for (const step of (portal.records ?? []).filter((record) => record.kind === 'advancedformstep'))
    add(step, 'customjavascript', step.customJavascript);
  for (const page of portal.pages ?? [])
    for (const variant of [page, ...Object.values(page.translations ?? {})]) {
      const record = variant.metadata ?? page.metadata;
      for (const [property, field] of [
        ['html', 'copy'],
        ['css', 'customcss'],
        ['js', 'customjavascript'],
        ['summary', 'summary'],
      ])
        add(record, field, variant[property]);
    }
}

function indexSnippets(portal, language, fieldOrigin, add, records, snippets) {
  const effectiveSnippets = pageSnippetRecords(portal, language);
  for (const record of (portal.records ?? []).filter((r) => r.kind === 'contentsnippet')) {
    const value = fieldOrigin(record, 'value').value;
    const ref = add(record, 'value', typeof value === 'string' ? value : '');
    if (!ref) continue;
    const selected = add(record, 'value', ref.text);
    if (effectiveSnippets.get(String(record.name).toLowerCase()) !== record) continue;
    snippets.set(String(record.name).toLowerCase(), selected);
    if (record._originalName) snippets.set(record._originalName.toLowerCase(), selected);
  }
  for (const [name, record] of effectiveSnippets) snippets.set(name, records.get(`${norm(record.id)}:value`));
  return effectiveSnippets;
}

function indexComponentSchemas(metadata, add) {
  for (const [name, schema] of Object.entries(metadata.componentSchemas ?? {})) {
    if (!schema || typeof schema !== 'object') continue;
    const record = { kind: 'component', id: schema.id ?? name, name, _file: schema.file ?? schema.sourceFile };
    if (typeof schema.xml === 'string') add(record, 'definition', schema.xml);
  }
}

const WEB_FILE_BYTES = 8 * 1024 * 1024;
function webFileText(resource, portal, cache) {
  const decode = (bytes) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (resource.content) {
    if (resource.content.length > WEB_FILE_BYTES) throw new RangeError('The web file is too large to index.');
    return decode(resource.content);
  }
  const root = resource.root ?? portal.sourceDir;
  const read = () => decode(readLocalFileSync(resource.file, { root, maxBytes: WEB_FILE_BYTES }));
  return cache ? cache.derive(resource.file, `text:${root}`, read) : read();
}

function indexWebFiles(portal, add, cache) {
  const diagnostics = [];
  for (const resource of portal.webFiles ?? []) {
    if (!indexableWebFile(resource)) continue;
    try {
      const text = webFileText(resource, portal, cache),
        file = resource.file ?? resource.contentSource;
      const ref = add(
        resource.metadata ?? { id: resource.id, kind: 'webfile', name: resource.name, _file: file },
        '$content',
        text,
        {
          file,
          kind: 'webfile',
          componentKey: `web-file:${norm(resource.id)}`,
          relationship: 'implementation',
          rawBytes: true,
          url: resource.url,
        },
      );
      if (ref && resource.content) computedValues.add(ref);
    } catch {
      diagnostics.push({
        kind: 'resource',
        recordId: norm(resource.id),
        reason: 'resource-unreadable-or-over-limit',
      });
    }
  }
  return diagnostics;
}

// Data records whose values the page shell and Liquid objects render (web links and sets, site markers, website
// languages, web pages, site settings, shortcuts, web roles, ads, polls and their placements and options): each record
// is one source ($record), named by its component key, so a rendered element can name the record it was generated for
// (render provenance recordContexts).
const DATA_RECORD_KINDS = {
  weblink: 'web-link',
  weblinkset: 'web-link-set',
  sitemarker: 'site-marker',
  websitelanguage: 'website-language',
  webpage: 'webpage',
  sitesetting: 'site-setting',
  shortcut: 'shortcut',
  webrole: 'web-role',
  ad: 'ad',
  adplacement: 'ad-placement',
  poll: 'poll',
  pollplacement: 'poll-placement',
  polloption: 'poll-option',
};
function indexDataRecords(portal, add) {
  for (const record of portal.records ?? []) {
    const kind = DATA_RECORD_KINDS[record.kind];
    if (!kind) continue;
    const text = JSON.stringify(Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith('_'))));
    const ref = add(record, '$record', text, {
      componentKey: `${kind}:${norm(record.id)}`,
      relationship: 'data-record',
      semanticConfiguration: true,
      ...(record._deploymentProfile ? { profileId: record._deploymentProfile } : {}),
    });
    if (ref)
      configurationGuards.set(ref, {
        sourceRevision: record._sourceRevision,
        profiles: record._profileRevisions ?? {},
        unbacked: Object.keys(record._profileFields ?? {}).some((field) => !record._profileSourceFiles?.[field]),
      });
  }
}

function indexableWebFile(resource) {
  return Boolean(
    hasWebFileSource(resource) &&
    resource.id &&
    (/\.(?:[cm]?js|css|html?|svg|json|xml|txt)$/i.test(webFileSourceName(resource)) ||
      /^(?:text\/|application\/(?:javascript|ecmascript|json|xml)|image\/svg\+xml)/i.test(resource.mimeType ?? '')),
  );
}

function portalSourceRevision(sourceRevision, portal, profileId, sources) {
  return (
    sourceRevision ??
    hash(
      JSON.stringify([
        portal.deploymentProfile ?? profileId ?? null,
        [...sources.values()]
          .filter((source) => source.kind !== 'component')
          .map((s) => s.key + ':' + s.contentRevision)
          .sort((left, right) => Number(left > right) - Number(left < right)),
        (portal.records ?? [])
          .map((record) => Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith('_'))))
          .sort((a, b) => (String(a.kind) + String(a.id) < String(b.kind) + String(b.id) ? -1 : 1)),
      ]),
    )
  );
}

// What a source's editor reference depends on besides the bytes of its file. A record a deployment profile patched also
// depends on the profile's files, so its reference is computed in every build (null).
function editorRefKey(source) {
  if (!source.file || !source.sourceDir || source.correction || trustedProfileFiles.has(source)) return null;
  const guard = configurationGuards.get(source);
  if (Object.keys(guard?.profiles ?? {}).length) return null;
  return `ref:${source.id}:${source.contentRevision}:${guard?.sourceRevision ?? ''}:${guard?.unbacked ?? ''}`;
}

// The files one step of an index build opens before it can hand control back (buildPortalSourceIndexInSteps).
const FILES_PER_STEP = 25;

/**
 * The editor reference of each source (`ref`): where the file that holds its text is, from the source folder. It is
 * worked out here, while the index is built, from the files as they are now: the answer does not follow what happens to a
 * file afterwards, and a source either has the reference as a plain property or has no such property, so every copy of
 * a source and every build of the same files, with a cache or without, has the same properties. A cache answers for the
 * files that are unchanged since it last saw them.
 */
function* updateSourceEditorRefs(sources, revision, portal, cache) {
  const unknown = new Map();
  for (const source of sources.values()) {
    source.sourceRevision = revision;
    const key = cache && editorRefKey(source);
    const known = key ? cache.recall(source.file, key) : undefined;
    if (known === undefined) {
      if (!unknown.has(source.file)) unknown.set(source.file, []);
      unknown.get(source.file).push([source, key]);
    } else if (known !== null) source.ref = known;
  }
  const files = [...unknown.values()];
  for (let start = 0; start < files.length; start += FILES_PER_STEP) {
    setSourceEditorRefs(files.slice(start, start + FILES_PER_STEP).flat(), portal, cache);
    yield;
  }
}

function setSourceEditorRefs(entries, portal, cache) {
  const targets = sourceEditorTargets(entries.map(([source]) => source));
  for (const [source, key] of entries) {
    const target = targets.get(source);
    if (target)
      source.ref = target.externalProfile
        ? '_profiles/' + hash(target.file).slice(0, 24) + '/' + path.basename(target.file)
        : path.relative(portal.sourceDir, target.file).replaceAll('\\', '/');
    if (key) cache.remember(source.file, key, source.ref ?? null);
  }
}

function componentSourceKeys(metadata, pcf) {
  const componentKeys = [];
  for (const [entity, table] of Object.entries(metadata.entities ?? {})) {
    componentKeys.push(`table:${entity}`);
    for (const field of Object.keys(table.fields ?? {})) componentKeys.push(`column:${entity}:${field}`);
  }
  for (const form of metadata.forms ?? []) componentKeys.push(`form:${norm(form.id)}`);
  for (const view of metadata.views ?? []) componentKeys.push(`view:${norm(view.id)}`);
  for (const control of pcf?.controls ?? []) componentKeys.push('pcf:' + control.name.toLowerCase());
  return componentKeys;
}

// Rendering only needs the Solution definitions it actually names. Keep the full inventory in export
// order for inspection, including placements that a render may have loaded first.
function solutionSources(metadataIndex, keys, sources, portal) {
  let pending = new Set(keys);
  const store = (ref) => ({ ...ref, file: ref.ref, sourceDir: portal.sourceDir });
  return {
    componentSourceIds(key) {
      const refs = metadataIndex.sourceRefsFor([key]);
      if (pending?.has(key)) {
        for (const ref of refs) if (!sources.has(ref.id)) sources.set(ref.id, store(ref));
        pending.delete(key);
      }
      return refs.map((ref) => ref.id).filter((id) => sources.has(id));
    },
    complete() {
      if (!pending) return sources;
      const refs = metadataIndex.sourceRefsFor(keys);
      const loaded = new Map();
      for (const [id, source] of sources) {
        if (!id.startsWith('model-source:')) continue;
        loaded.set(id, source);
        sources.delete(id);
      }
      for (const ref of refs) sources.set(ref.id, loaded.get(ref.id) ?? store(ref));
      for (const [id, source] of loaded) sources.set(id, source);
      pending = null;
      return sources;
    },
  };
}

function collectSnapshotReferences(value, depth, references) {
  if (!value || typeof value !== 'object' || depth > 10) return;
  if (Array.isArray(value)) {
    for (const item of value) collectSnapshotReferences(item, depth + 1, references);
    return;
  }
  collectSnapshotFields(value, references);
  for (const [key, child] of Object.entries(value))
    if (key !== 'portalSources') collectSnapshotReferences(child, depth + 1, references);
}

function collectSnapshotFields(value, { files, ids, componentKeys, refIds }) {
  for (const key of ['file', 'sourceFile', 'path'])
    if (typeof value[key] === 'string') files.add(value[key].toLowerCase());
  for (const key of ['id', 'recordId', 'formId', 'viewId', 'systemFormId'])
    if (typeof value[key] === 'string') ids.add(norm(value[key]));
  if (value.componentKey) componentKeys.add(value.componentKey);
  if (typeof value.schemaName === 'string') componentKeys.add('pcf:' + value.schemaName.toLowerCase());
  if (value.sourceRefId) refIds.add(value.sourceRefId);
  if (typeof value.logicalName === 'string') componentKeys.add('table:' + norm(value.logicalName));
  if (value.entity && (value.field ?? value.name))
    componentKeys.add(`column:${norm(value.entity)}:${norm(value.field ?? value.name)}`);
}

function addFormSourceRefs(ids, refIds, sources, metadataIndex, portal) {
  for (const id of ids) {
    const key = 'form:' + id;
    if (!metadataIndex.component(key)) continue;
    for (const ref of metadataIndex.sourceRefsForForm(key)) {
      sources.set(ref.id, { ...ref, file: ref.ref, sourceDir: portal.sourceDir });
      refIds.add(ref.id);
    }
  }
}

function sourceFileRecords(sources) {
  const fileRecords = new Map();
  for (const source of sources.values())
    if (source.file) {
      const key = source.file.toLowerCase();
      if (!fileRecords.has(key)) fileRecords.set(key, new Set());
      fileRecords.get(key).add(source.recordId ?? source.id);
    }
  return fileRecords;
}

function includeSnapshotSource(source, report, refIds, componentKeys, ids, files, fileRecords) {
  if (!report || refIds.has(source.id)) return true;
  if (source.componentKey?.startsWith('column:')) return componentKeys.has(source.componentKey);
  return (
    componentKeys.has(source.componentKey) ||
    ids.has(source.recordId) ||
    (source.file && files.has(source.file.toLowerCase()) && fileRecords.get(source.file.toLowerCase()).size === 1)
  );
}

function portalSourceSnapshot({ report, sources, metadataIndex, portal }) {
  const files = new Set(),
    ids = new Set(),
    componentKeys = new Set(),
    refIds = new Set();
  if (report) collectSnapshotReferences(report, 0, { files, ids, componentKeys, refIds });
  if (report) addFormSourceRefs(ids, refIds, sources, metadataIndex, portal);
  const fileRecords = sourceFileRecords(sources);
  return [...sources.values()]
    .filter((source) => !source.ambiguous)
    .filter((source) => includeSnapshotSource(source, report, refIds, componentKeys, ids, files, fileRecords))
    .map(({ text: _text, file, sourceDir: _root, ...ref }) => ({ ...ref, ...(file ? { sourceFile: file } : {}) }));
}

/** The language an index is built for: `languageId`, else the one the import selected, else the website's default. */
export const sourceIndexLanguage = (portal, languageId) =>
  norm(languageId ?? portal.selectedLanguageId ?? portalField(portal.website ?? {}, 'defaultlanguage'));

/**
 * Effective exported identities. Paths and array positions are locators, never record identity.
 * `cache` (a SourceIndexCache) keeps what this build read from unchanged files for the next one.
 */
export function buildPortalSourceIndex(options) {
  // A build without a pause is one admission: its reads resolve the source folder once, not once for every file.
  return withRootAdmission(() => {
    const steps = sourceIndexSteps(options);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  });
}

/** The same index, built in short steps: other work of this process runs between them. */
export const buildPortalSourceIndexInSteps = (options) => runInSteps(admittedSteps(sourceIndexSteps(options)));

// Other work runs between two steps, so each step is an admission of its own.
function* admittedSteps(steps) {
  for (;;) {
    const step = withRootAdmission(() => steps.next());
    if (step.done) return step.value;
    yield step.value;
  }
}

function* sourceIndexSteps({
  portal,
  metadata = {},
  codeCatalogue,
  sourceRevision,
  languageId,
  profileId,
  cache = null,
} = {}) {
  const pass = cache?.begin() ?? null;
  const sources = new Map(),
    records = new Map(),
    snippets = new Map(),
    templates = new Map();
  const identityDiagnostics = [];
  const language = sourceIndexLanguage(portal, languageId);
  const lcid = portal.selectedLcid ?? 1033;
  const fieldBodies = new Map();
  const textHash = pass ? (text) => pass.hash(text) : hash;
  const identity = pass
    ? (key, text) => pass.identity(key, text)
    : (key, text) => ({ id: hash(key), revision: hash(text) });
  const addContext = {
    portal,
    profileId,
    lcid,
    sources,
    records,
    identityDiagnostics,
    fieldBodies,
    textHash,
    identity,
    absent: (file) => (pass ? pass.absent(file) : !fs.existsSync(file)),
  };
  const fieldOrigin = (record, field) => sourceFieldOrigin(record, field, addContext);
  const add = (record, field, text, extra = {}) => addPortalSource(addContext, record, field, text, extra);
  yield* indexPortalRecords(portal, fieldOrigin, add);
  indexTemplates(portal, add, templates);
  indexPageScripts(portal, add);
  const effectiveSnippets = indexSnippets(portal, language, fieldOrigin, add, records, snippets);
  indexComponentSchemas(metadata, add);
  const resourceDiagnostics = indexWebFiles(portal, add, pass);
  indexDataRecords(portal, add);
  const revision = portalSourceRevision(sourceRevision, portal, profileId, sources);
  yield* updateSourceEditorRefs(sources, revision, portal, pass);
  pass?.finish();
  const pcf = codeCatalogue
    ? {
        controls: [...codeCatalogue.controls].map(([name, control]) => ({
          ...control,
          name,
          resources: {
            code: (control.resources ?? [])
              .filter((resource) => resource.kind === 'code')
              .map((resource) => resource.url),
            css: (control.resources ?? [])
              .filter((resource) => resource.kind === 'css')
              .map((resource) => resource.url),
          },
        })),
      }
    : undefined;
  const metadataIndex = createModelDrivenMetadataIndex(
    { metadata, pcf, assets: codeCatalogue?.assets },
    // A runtime replaces its metadata object when a definition changes and never edits it.
    { sourceRevision: revision, reuseDefinitions: cache !== null },
  );
  const definitions = solutionSources(metadataIndex, componentSourceKeys(metadata, pcf), sources, portal);
  const formSourceEntries = new Map();
  // The placements of one form: its refs (added to `sources`), controls and structure, from the metadata index.
  const loadFormSources = (key) => {
    const refs = new Map();
    const known = Boolean(metadataIndex.component(key));
    for (const ref of known ? metadataIndex.sourceRefsForForm(key) : []) {
      if (!sources.has(ref.id)) sources.set(ref.id, { ...ref, file: ref.ref, sourceDir: portal.sourceDir });
      if (!refs.has(ref.componentKey)) refs.set(ref.componentKey, ref.id);
    }
    return {
      refs,
      controls: known ? metadataIndex.formControls(key) : [],
      structure: known ? (metadataIndex.formStructure?.(key) ?? []) : [],
    };
  };
  return {
    sourceRevision: revision,
    get sources() {
      return definitions.complete();
    },
    renderSources: sources,
    sourceById(id) {
      // Only Solution references can be absent from the render index until full inspection.
      if (id.startsWith('model-source:') && !sources.has(id)) definitions.complete();
      return sources.get(id);
    },
    componentSourceIds: definitions.componentSourceIds,
    records,
    snippets,
    templates,
    metadataIndex,
    languageId: language,
    snippet(name) {
      const record = effectiveSnippets.resolve(name);
      return record ? (records.get(`${norm(record.id)}:value`) ?? null) : null;
    },
    source(record, field, selection = {}) {
      return (
        records.get(`${norm(record?.id)}:${field}` + (selection.lcid === undefined ? '' : `:lcid:${selection.lcid}`)) ??
        null
      );
    },
    /**
     * The FormXml placements of one exported form, loaded once per form when a rendered form first names it: every
     * control, tab and section the Solution metadata index locates in the form's FormXml becomes a source of this
     * index (its own ref with the element's region), so render provenance can name where in the FormXml a rendered
     * field, tab or section is configured. `controls` and `structure` are the compiled form's (formControls and
     * formStructure of lense/model-driven-metadata.mjs), `refs` maps their component keys to source ids.
     */
    formSources(formId) {
      const key = 'form:' + norm(formId);
      if (!norm(formId)) return null;
      if (!formSourceEntries.has(key)) formSourceEntries.set(key, loadFormSources(key));
      return formSourceEntries.get(key);
    },
    snapshot(report = null) {
      return portalSourceSnapshot({ report, sources: definitions.complete(), metadataIndex, portal });
    },
    diagnostics: [...identityDiagnostics, ...resourceDiagnostics],
    portal,
    metadata,
  };
}

// One index build resolves each root/file once. Windows realpath costs one
// lstat per path component, and a JSON-array export shares one file per row.
const realpathCaches = new WeakMap();
const cachedRealpath = (value, cache) => {
  if (!cache) return realLocalPath(value);
  let paths = realpathCaches.get(cache);
  if (!paths) {
    paths = new Map();
    realpathCaches.set(cache, paths);
  }
  if (!paths.has(value)) paths.set(value, realLocalPath(value));
  return paths.get(value);
};

// Store one position per short block of UTF-16 code units. Search for breaks
// natively so looking up a position in minified or single-line text stays cheap.
const POSITION_STRIDE = 256;
function indexPositions(text) {
  const blocks = [];
  const pattern = /\r\n?|\n/g;
  let line = 1,
    last = -1;
  while (pattern.test(text)) {
    const end = pattern.lastIndex - 1;
    if (blocks.length * POSITION_STRIDE <= end) {
      const position = { line, last };
      while (blocks.length * POSITION_STRIDE <= end) blocks.push(position);
    }
    line++;
    last = end;
  }
  return { blocks, end: { line, last } };
}

function textPosition(snapshot, text, offset) {
  if (!offset) return { line: 1, last: -1 };
  const key = text === snapshot.bytes ? 'rawPositions' : 'normalizedPositions';
  const { blocks, end } = (snapshot[key] ??= indexPositions(text));
  if (offset > end.last) return end;
  const block = Math.floor(offset / POSITION_STRIDE);
  let { line, last } = blocks[block];
  for (let i = block * POSITION_STRIDE; i < offset; i++) {
    const character = text[i];
    if (character === '\n' || (character === '\r' && text[i + 1] !== '\n')) {
      line++;
      last = i;
    }
  }
  // Between CR and LF, count the CR even though the index records the final LF.
  if (text[offset - 1] === '\r' && text[offset] === '\n') return { line: line + 1, last: offset - 1 };
  return { line, last };
}

function sourceContainerTarget(source, file, snapshot, text, externalProfile) {
  const located = loadChangedSourceRecord(source, file, snapshot, text);
  if (!located || !matchesChangedSource(source, located.record)) return null;
  const astTarget = yamlAstSourceTarget(source, snapshot, text, located.primary, externalProfile, file);
  return (
    astTarget ?? {
      file,
      line: 1,
      column: 1,
      mapped: false,
      container: true,
      ...(externalProfile ? { externalProfile: true } : {}),
    }
  );
}

function loadChangedSourceRecord(source, file, snapshot, text) {
  const primary =
    {
      basicform: 'entityform',
      basicformmetadata: 'entityformmetadata',
      advancedform: 'webform',
      advancedformstep: 'webformstep',
      advancedformmetadata: 'webformmetadata',
      list: 'entitylist',
      tablepermission: 'entitypermission',
    }[source.kind] ?? source.kind;
  if (/\.(?:ya?ml|json)$/i.test(file)) return loadChangedStructuredRecord(source, file, snapshot, text, primary);
  if (!/\.xml$/i.test(file)) return null;
  if (componentIdentity(text) !== source.recordId) return null;
  return { record: componentContent(text), primary };
}

function loadChangedStructuredRecord(source, file, snapshot, text, primary) {
  let parsed;
  if (/\.json$/i.test(file)) parsed = snapshot.json ??= JSON.parse(text);
  else {
    if (!snapshot.document) snapshot.document = YAML.parseDocument(text, { keepSourceTokens: true });
    if (snapshot.document.errors.length) return null;
    parsed = snapshot.yaml ??= snapshot.document.toJS();
  }
  const profileTable = (key) =>
    [primary, source.kind].includes(
      String(key)
        .replace(/^(?:adx|mspp)_/i, '')
        .toLowerCase(),
    );
  let rows;
  if (Array.isArray(parsed)) rows = parsed;
  else if (source.profileId && !norm(parsed?.id ?? portalField(parsed ?? {}, primary + 'id')))
    rows = Object.entries(parsed ?? {})
      .filter(([key]) => profileTable(key))
      .flatMap(([, value]) => (Array.isArray(value) ? value : [value]));
  else rows = [parsed];
  if (!snapshot.rows.has(primary)) snapshot.rows.set(primary, indexStructuredRows(rows, primary));
  const matches = snapshot.rows.get(primary).get(source.recordId) ?? [];
  if (matches.length !== 1) return null;
  return { record: matches[0], primary };
}

function indexStructuredRows(rows, primary) {
  const identities = new Map();
  for (const row of rows)
    if (row && typeof row === 'object') {
      const id = norm(row.id ?? portalField(row, primary + 'id'));
      if (!identities.has(id)) identities.set(id, []);
      identities.get(id).push(row);
    }
  return identities;
}

function matchesChangedSource(source, record) {
  if (!record) return false;
  if (source.languageId) {
    const language = norm(
      portalField(record, source.kind === 'contentsnippet' ? 'contentsnippetlanguageid' : 'webpagelanguageid'),
    );
    if (language !== source.languageId && (!source.profileId || language)) return false;
  }
  if (source.semanticConfiguration) return true;
  let value = portalField(record, source.fieldPath.at(-1));
  if (source.lcid !== undefined) {
    const rows = localizedValues(value)?.filter((entry) => Number(entry?.LCID) === Number(source.lcid));
    if (rows?.length !== 1) return false;
    value = rows[0].Value;
  }
  return typeof value === 'string' && hash(value) === source.contentRevision;
}

function yamlAstField(row, document, field) {
  // Match portalField's nullish alias precedence, independent of the export's key order.
  for (const name of [`adx_${field}`, `mspp_${field}`, field]) {
    const node = row.items.find((pair) => pair.key?.value === name)?.value;
    const value = YAML.isAlias(node) ? node.resolve(document) : node;
    if (value && (!YAML.isScalar(value) || value.value != null)) return node;
  }
  return null;
}

function yamlAstSourceTarget(source, snapshot, text, primary, externalProfile, file) {
  if (!snapshot.document) return null;
  snapshot.astRecords ??= new Map();
  if (!snapshot.astRecords.has(primary)) snapshot.astRecords.set(primary, indexYamlRecords(source, snapshot, primary));
  const matches = snapshot.astRecords.get(primary).get(source.recordId) ?? [];
  if (matches.length !== 1) return null;
  const field = source.fieldPath.at(-1);
  const node = source.semanticConfiguration ? matches[0] : yamlAstField(matches[0], snapshot.document, field);
  if (!node?.range) return null;
  const { line, last } = textPosition(snapshot, text, node.range[0]);
  return {
    file,
    line,
    column: node.range[0] - last,
    mapped: false,
    container: true,
    ...(externalProfile ? { externalProfile: true } : {}),
  };
}

function indexYamlRecords(source, snapshot, primary) {
  const maps = new Map();
  const scopedProfile =
    source.profileId && !norm(snapshot.yaml?.id ?? portalField(snapshot.yaml ?? {}, primary + 'id'));
  const roots = scopedProfile
    ? (snapshot.document.contents?.items ?? [])
        .filter((pair) => yamlProfileTable(pair.key?.value, primary, source.kind))
        .map((pair) => pair.value)
    : [snapshot.document];
  for (const root of roots)
    YAML.visit(root, {
      Map(_key, node) {
        const pair = node.items.find((pair) =>
          ['id', primary + 'id', 'adx_' + primary + 'id', 'mspp_' + primary + 'id'].includes(pair.key?.value),
        );
        const id = norm(pair?.value?.value);
        if (!id) return;
        if (!maps.has(id)) maps.set(id, []);
        maps.get(id).push(node);
      },
    });
  return maps;
}

function yamlProfileTable(key, primary, kind) {
  return [primary, kind].includes(
    String(key)
      .replace(/^(?:adx|mspp)_/i, '')
      .toLowerCase(),
  );
}

function configurationRevisionMatches(source, rawRevision) {
  const guard = configurationGuards.get(source);
  if (!guard?.sourceRevision || guard.unbacked || rawRevision !== guard.sourceRevision) return false;
  for (const [profile, revision] of Object.entries(guard.profiles))
    if (hash(readLocalFileSync(profile, { maxBytes: 8 * 1024 * 1024, encoding: 'utf8' })) !== revision) return false;
  return true;
}

function sourceSnapshotText(snapshot, source, bytes, rawRevision) {
  let text;
  if (source.rawBytes || rawRevision === source.contentRevision) text = bytes;
  else {
    if (snapshot.normalizedText == null) snapshot.normalizedText = bytes.replace(/^\uFEFF/, '');
    text = snapshot.normalizedText;
  }
  let revision;
  if (text === bytes) revision = rawRevision;
  else {
    if (snapshot.normalizedRevision == null) snapshot.normalizedRevision = hash(text);
    revision = snapshot.normalizedRevision;
  }
  return { text, revision };
}

// A full index or a trace can span many large files. Share one checked snapshot across all
// references to a file, then release its bytes, parsed records and line index before the next.
export function sourceEditorTargets(sources) {
  const cache = new Map();
  const targets = new Map();
  const groups = Map.groupBy(sources, (source) => {
    if (!source?.file || !source.sourceDir) return null;
    try {
      return cachedRealpath(source.file, cache);
    } catch {
      return null;
    }
  });
  for (const [file, group] of groups) {
    if (!file) continue;
    for (const source of group) {
      const target = sourceEditorTarget(source, source.region, cache);
      if (target) targets.set(source, target);
    }
    cache.clear();
  }
  return targets;
}

// The export does not hold a corrected value, so its source opens the entry that gives it.
function correctionTarget({ id, file }) {
  try {
    return correctionPlace(id, file);
  } catch {
    return null; // The file was changed or removed since the import.
  }
}

function correctionPlace(id, file) {
  const text = readLocalFileSync(file, { root: path.dirname(file), maxBytes: 8 * 1024 * 1024, encoding: 'utf8' });
  const lines = new YAML.LineCounter();
  const document = YAML.parseDocument(text, { lineCounter: lines });
  const entries = document.get('corrections')?.items ?? [];
  const node = entries.find((entry) => entry.get?.('id') === id)?.get('id', true);
  const { line, col } = node?.range ? lines.linePos(node.range[0]) : { line: 1, col: 1 };
  return { file: realLocalPath(file), line, column: col, mapped: false, container: true, externalProfile: true };
}

/** Recompute a physical location only for an actual unchanged standalone source file. */
export function sourceEditorTarget(source, region = source.region, cache = null) {
  if (source.correction) return correctionTarget(source.correction);
  if (!source.file || !source.sourceDir || computedValues.has(source)) return null;
  try {
    const root = cachedRealpath(source.sourceDir, cache),
      file = cachedRealpath(source.file, cache);
    const relative = path.relative(root, file);
    const outside = !relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
    const externalProfile = outside && trustedProfileFiles.get(source) === file;
    if (outside && !externalProfile) return null;
    let snapshot = cache?.get(file);
    if (!snapshot) {
      snapshot = {
        bytes: readLocalFileSync(file, {
          root: externalProfile ? path.dirname(file) : root,
          maxBytes: 8 * 1024 * 1024,
          encoding: 'utf8',
        }),
        rows: new Map(),
      };
      cache?.set(file, snapshot);
    }
    const bytes = snapshot.bytes;
    const rawRevision = (snapshot.rawRevision ??= hash(bytes));
    if (source.semanticConfiguration && !configurationRevisionMatches(source, rawRevision)) return null;
    const { text, revision } = sourceSnapshotText(snapshot, source, bytes, rawRevision);
    if (revision !== source.contentRevision)
      return sourceContainerTarget(source, file, snapshot, text, externalProfile);
    const start = Math.min(text.length, Math.max(0, region?.start ?? 0));
    const { line, last } = textPosition(snapshot, text, start);
    return {
      file,
      line,
      column: Math.max(1, start - last - (line === 1 && text.startsWith('\uFEFF') ? 1 : 0)),
      mapped: true,
      ...(externalProfile ? { externalProfile: true } : {}),
    };
  } catch {
    return null;
  }
}
