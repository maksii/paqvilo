// Select declared local sources without loading a project module, provider or data pack.
import fs from 'node:fs';
import path from 'node:path';
import YAML from '../yaml-lazy.mjs';
import { nameChoices } from '../../mirage/lib/close-matches.mjs';
import { loadCatalogue } from '../config.mjs';
import { readLocalFileSync, stripByteOrderMark } from '../local-file.mjs';
import { portalSourceDir } from '../portal-model.mjs';
import { ANALYSIS_LIMITS } from './inventory.mjs';
import { ANALYSIS_LIMIT_MAXIMUMS } from './limits.mjs';

function readMetadata(file) {
  // Opening a pipe would block before the descriptor-based reader could inspect its type.
  if (!fs.statSync(file).isFile()) throw new Error('Analysis metadata must be a local file');
  return stripByteOrderMark(readLocalFileSync(file, { maxBytes: ANALYSIS_LIMITS.fileBytes, encoding: 'utf8' }));
}

function localProject(file) {
  try {
    const text = readMetadata(file);
    const document = /\.json$/i.test(file) ? null : YAML.parseDocument(text, { uniqueKeys: true });
    if (document?.errors.length) throw new Error('Invalid project metadata');
    const value = document ? document.toJS({ maxAliasCount: 0 }) : JSON.parse(text);
    if (![1, 2].includes(value?.version)) throw new Error('Invalid project metadata');
    return value;
  } catch {
    throw new Error(`Project metadata could not be read as a supported local project configuration: ${file}`);
  }
}

export function analysisSiteName(catalogue, site) {
  return (
    site ?? catalogue.settings.values.PAQVILO_SITE ?? catalogue.root.defaultSite ?? Object.keys(catalogue.sites)[0]
  );
}

function projectLayer({ portals, solutions, codeApps, canvas }, file) {
  return { base: path.dirname(file), portals, solutions, codeApps, canvas: canvas?.sources };
}

// Keep the catalogue's personal settings and checkout anchors, without loading a runtime or following a
// project -> catalogue -> project cycle. A linked project contributes only its own declared sources.
function inheritedSources(project, file, cfg) {
  if (project.catalogue !== undefined && project.extends !== undefined)
    throw new Error('Use either catalogue or extends in a project');
  if (project.catalogue === undefined && project.extends === undefined) return null;
  const link = project.catalogue ?? project.extends;
  if (typeof link !== 'string' || !link.trim() || /^(?:[a-z][a-z+.-]*:\/\/|[\\/]{2})/i.test(link.trim()))
    throw new Error('Project catalogue must be a local file path');
  const config = path.resolve(path.dirname(file), link);
  // An explicitly selected checkout applies when this is the same catalogue that selected the project.
  const repo = cfg.configFile && path.relative(cfg.configFile, config) === '' ? cfg.sourceRoot : undefined;
  const catalogue = loadCatalogue({ config, repo }, process.env, readMetadata);
  const name = analysisSiteName(catalogue, project.site);
  if (typeof name !== 'string' || !Object.hasOwn(catalogue.sites, name))
    throw new Error(
      `Unknown site "${name}" in project catalogue ${catalogue.configFile}. ${nameChoices(name, Object.keys(catalogue.sites), 'sites')}`,
    );
  const { sourceDir, mirage, analysis } = catalogue.sites[name];
  const layers = [];
  if (sourceDir) layers.push({ base: catalogue.sourceRoot, portals: [portalSourceDir(sourceDir)] });
  if (mirage?.project) {
    const linked = path.resolve(catalogue.configDir, mirage.project);
    if (path.relative(file, linked)) layers.push(projectLayer(localProject(linked), linked));
  }
  layers.push(
    { base: catalogue.sourceRoot, solutions: mirage?.solutionRoots },
    { base: catalogue.configDir, codeApps: mirage?.codeApps, canvas: mirage?.canvas?.sources },
  );
  return { layers, site: { name, analysis } };
}

function declaredPaths(layers, field, kind, select, add) {
  const layer = layers.find((item) => item[field] !== undefined);
  if (!layer) return;
  const values = layer[field];
  if (!Array.isArray(values)) throw new Error('Invalid source selection');
  for (const value of values) {
    const entry = select(value);
    if (typeof entry !== 'string' || !entry.trim()) throw new Error('Invalid source selection');
    add(entry, kind, layer.base);
  }
}

/** Each kind uses its first declared list, including an explicit empty list, anchored at the declaring file. */
export function configuredAnalysisSources(cfg) {
  const roots = [];
  const seen = new Set();
  const config = cfg.mirageConfig ?? {};
  const base = cfg.configDir;
  const add = (value, kind, relativeTo = base) => {
    const source = path.resolve(relativeTo, value);
    const key = process.platform === 'win32' ? source.toLowerCase() : source;
    if (seen.has(key)) return;
    if (roots.length >= ANALYSIS_LIMIT_MAXIMUMS.roots) throw new Error('Too many configured source roots');
    seen.add(key);
    roots.push({ path: source, kind, id: kind + '-' + (roots.length + 1) });
  };
  if (cfg.sourceDir) add(cfg.sourceDir, cfg.analysisSourceKind ?? 'portal');
  const layers = [];
  let inherited;
  if (config.project) {
    const project = localProject(config.project);
    inherited = inheritedSources(project, config.project, cfg);
    layers.push(projectLayer(project, config.project), ...(inherited?.layers ?? []));
    add(config.project, 'project');
  }
  layers.push({ base, solutions: config.solutionRoots, codeApps: config.codeApps, canvas: config.canvas?.sources });
  if (!cfg.sourceDir || cfg.analysisWholeProject)
    declaredPaths(
      layers,
      'portals',
      'portal',
      (entry) => (typeof entry === 'string' ? entry : (entry?.path ?? entry?.source ?? entry?.sourceDir)),
      add,
    );
  declaredPaths(
    layers,
    'solutions',
    'solution',
    (entry) => (typeof entry === 'string' ? entry : (entry?.path ?? entry?.source ?? entry?.root)),
    add,
  );
  declaredPaths(layers, 'codeApps', 'code-app', (entry) => entry?.dir, add);
  declaredPaths(layers, 'canvas', 'canvas', (entry) => entry, add);
  return { sourceRoots: roots, site: inherited?.site };
}
