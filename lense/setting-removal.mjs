// The configuration of a site without one of its declarations, for `lense doctor --settings`: the documents are edited in
// memory, then resolved and checked as a start does it. Nothing is written.
import path from 'node:path';
import { linkedSettings } from '../mirage/lib/linked-settings.mjs';
import {
  loadProjectConfig,
  observedConfig,
  projectLayers,
  projectResolver,
  readProjectDocuments,
} from '../mirage/lib/project-settings.mjs';
import {
  catalogueRoot,
  inheritedCatalogueSite,
  loadCatalogue,
  mergedCatalogueSite,
  resolveMirageConfig,
  resolveSiteSources,
} from './config.mjs';

const siteOf = (cfg) => cfg.catalogueSite ?? cfg.siteName;

/** `value` without the entry at `names`; the same without names. */
function without(value, [name, ...rest]) {
  const copy = { ...value };
  if (rest.length && Array.isArray(value)) return value.with(name, without(value[name], rest));
  if (rest.length) copy[name] = without(value[name], rest);
  else delete copy[name];
  return copy;
}

const PERSONAL_CATALOGUE = 'paqvilo.config.local.yml';

/**
 * A configuration is the files that the settings of the site come from and what they resolve to: `catalogue`, `configured`
 * (the site of it), `project`, and `inherited`, the catalogue site that a standalone project extends. `edited` has the
 * documents, by file, that differ from the ones on disk.
 */
function catalogueOf(cfg) {
  if (!cfg.configFile || !cfg.siteName) return null;
  const catalogue = loadCatalogue({ config: cfg.configFile, ...(cfg.sourceRoot && { repo: cfg.sourceRoot }) });
  return { ...catalogue, documents: catalogue.documents, worktrees: new Map() };
}

/** The reader of the edited documents, for what reads files itself; undefined without any. */
const editedText = (edited) =>
  edited.size ? (file) => (edited.has(file) ? JSON.stringify(edited.get(file)) : undefined) : undefined;

/** The files of a project: its `documents` as they are written, and the catalogue site that they extend. */
async function projectFiles(project, edited) {
  if (!project) return { project: null, documents: null, inherited: null };
  const documents = await readProjectDocuments(project.configFile);
  const shared = edited.get(project.configFile) ?? documents.shared;
  const personal = edited.get(documents.localFile) ?? documents.personal;
  const current = { ...documents, shared, personal };
  const document = Object.assign({}, ...projectLayers(current).toReversed());
  const inherited = project.inheritedSite
    ? inheritedCatalogueSite(document, path.dirname(project.configFile), { readText: editedText(edited) })
    : null;
  return { project, documents: current, inherited };
}

/** The configuration as it is on disk. */
export async function readConfiguration(cfg, project) {
  const edited = new Map();
  return {
    cfg,
    edited,
    catalogue: catalogueOf(cfg),
    configured: cfg.mirageConfig,
    ...(await projectFiles(project, edited)),
  };
}

/** The two files of a catalogue, the personal one first, as its values lie over those of the shared one. */
const catalogueFiles = ({ configFile, configDir, documents }) => [
  { file: path.join(configDir, PERSONAL_CATALOGUE), document: documents.personal, name: `${PERSONAL_CATALOGUE}: ` },
  { file: configFile, document: documents.shared, name: '' },
];

/** The mappings of a catalogue that reach the settings of `site`, the one that wins first. */
function catalogueLayers(catalogue, site) {
  const organizations = Object.entries(catalogue.root.organizations ?? {})
    .filter(([, { portals }]) => portals.includes(site))
    .map(([id]) => ['organizations', id]);
  // A later organization lies over an earlier one.
  const places = [['sites', site, 'mirage'], ...organizations.toReversed(), ['defaults', 'mirage']];
  return places
    .flatMap((names) =>
      catalogueFiles(catalogue).map(({ file, document, name }) => ({
        at: name + names.join('.'),
        file,
        path: names,
        values: names.reduce((value, key) => value?.[key], document),
      })),
    )
    .filter(({ values }) => values);
}

/** The mappings of a project file and its local file. A list of portals replaces the whole list below it. */
function projectFileLayers({ project, documents }, portal) {
  const files = [
    ...(documents.personal ? [{ file: documents.localFile, name: `${path.basename(documents.localFile)}: ` }] : []),
    { file: project.configFile, name: '' },
  ];
  const stated = projectLayers(documents).map((values, index) => ({ ...files[index], values }));
  const index = project.portals.findIndex(({ id }) => id === portal?.id);
  const holder = stated.find(({ values }) => values.portals !== undefined);
  const entry = holder?.values.portals?.[index];
  return {
    portal:
      entry && typeof entry === 'object'
        ? [{ at: `${holder.name}portals.${portal.id}`, file: holder.file, path: ['portals', index], values: entry }]
        : [],
    project: stated.map(({ file, name, values }) => ({ at: name, file, path: [], values })),
  };
}

/** The catalogue site that a standalone project extends gives what the project does not state. */
function inheritedLayers({ inherited }) {
  if (!inherited) return [];
  const { catalogue, name } = inherited;
  const own = `sites.${name}.mirage`;
  const placeOf = ({ at }) => (at === own ? `extends ${name}` : `extends ${name}: ${at}`);
  return catalogueLayers(catalogue, name).map((layer) => ({ ...layer, at: placeOf(layer), isInherited: true }));
}

/**
 * The mappings that can declare a setting of the site, by scope, the one that wins first: `values`, the place `at` which a
 * report names, and the `file` and `path` that hold them.
 */
export function settingLayers(configuration, portal) {
  const { cfg, catalogue, project } = configuration;
  const own = project ? projectFileLayers(configuration, portal) : { portal: [], project: [] };
  return {
    portal: own.portal,
    project: [...own.project, ...inheritedLayers(configuration)],
    catalogue: catalogue ? catalogueLayers(catalogue, siteOf(cfg)) : [],
  };
}

const isCatalogueFile = (catalogue, file) =>
  Boolean(catalogue) && catalogueFiles(catalogue).some((entry) => entry.file === file);

/** The catalogue of the site, and the settings of the site in it, from edited files. */
function editedCatalogue({ cfg, catalogue, edited }) {
  const site = siteOf(cfg);
  const [personal, shared] = catalogueFiles(catalogue).map(({ file, document }) => edited.get(file) ?? document);
  const root = catalogueRoot(shared, personal, catalogue.settings.values);
  const { mirage } = mergedCatalogueSite(site, root.sites[site], root);
  const { sites } = catalogue;
  const changed = {
    ...catalogue,
    root,
    documents: { shared, personal },
    sites: { ...sites, [site]: { ...sites[site], mirage } },
  };
  const selected = resolveSiteSources(changed, site, cfg.envName, {
    'source-profile': cfg.sourceSelection?.name ?? 'default',
  });
  const configured = resolveMirageConfig(selected.site.mirage, {
    configDir: catalogue.configDir,
    sourceRoot: catalogue.sourceRoot,
    sourceDir: cfg.sourceDir ?? undefined,
    analysis: selected.site.analysis,
  });
  observedConfig(configured.observed, `sites.${site}.mirage.observed`, {
    // Those of a linked project are known once its file is read as well.
    deploymentProfiles: configured.deploymentProfiles ?? (configured.project ? undefined : {}),
  });
  return { catalogue: changed, configured };
}

/** The project of the site from edited files. */
async function editedProject({ project, documents, edited }) {
  const { configFile } = project;
  const resolve = projectResolver(configFile, documents.localFile, { readText: editedText(edited) });
  const { resolved } = await resolve(
    edited.get(configFile) ?? documents.shared,
    edited.get(documents.localFile) ?? documents.personal,
  );
  return projectFiles(resolved, edited);
}

/** The configuration without the entry at `names` in `file`, resolved and checked again. One catalogue can be read twice. */
async function withoutEntry(configuration, { file, document, names }) {
  const { catalogue, project, inherited } = configuration;
  const edited = new Map(configuration.edited).set(file, without(document, names));
  const result = { ...configuration, edited };
  if (isCatalogueFile(catalogue, file)) Object.assign(result, editedCatalogue(result));
  if (result.configured?.project !== configuration.configured?.project) {
    const linked = result.configured.project
      ? await loadProjectConfig(result.configured.project, { allowMissingSolutions: true })
      : null;
    return { ...result, ...(await projectFiles(linked, edited)) };
  }
  const isOfProject = project && [project.configFile, configuration.documents.localFile].includes(file);
  if (isOfProject || isCatalogueFile(inherited?.catalogue, file)) Object.assign(result, await editedProject(result));
  return result;
}

/** The document that holds a layer, as it is now. */
function documentOf({ catalogue, project, documents, inherited }, { file }) {
  for (const source of [catalogue, inherited?.catalogue])
    if (isCatalogueFile(source, file)) return catalogueFiles(source).find((entry) => entry.file === file).document;
  return file === project.configFile ? documents.shared : documents.personal;
}

/** The place to delete for the entry at `names`: a mapping with nothing else in it goes too, as an empty one has a meaning. */
function removedPlace(values, names) {
  const holder = names.slice(0, -1).reduce((value, name) => value?.[name], values);
  return names.length > 1 && Object.keys(holder ?? {}).length === 1 ? removedPlace(values, names.slice(0, -1)) : names;
}

/** What a start refuses about the configuration as it is, or null: a removal is not the reason for that. */
export async function refusalOf({ configuration }, layer) {
  try {
    await withoutEntry(configuration, { file: layer.file, document: documentOf(configuration, layer), names: [] });
    return null;
  } catch (error) {
    return error.message;
  }
}

/**
 * The configuration and the settings of a start without the entry at `names` in `layer` (settingLayers). Throws what a
 * start would refuse about the rest.
 */
export async function settingsWithout({ configuration }, layer, names) {
  const document = documentOf(configuration, layer);
  const values = layer.path.reduce((value, name) => value?.[name], document);
  const edited = await withoutEntry(configuration, {
    file: layer.file,
    document,
    names: [...layer.path, ...removedPlace(values, names)],
  });
  const { cfg, project, configured } = edited;
  return {
    configuration: edited,
    settings: linkedSettings({ project, catalogue: configured, sourceDir: cfg.sourceDir }),
  };
}
