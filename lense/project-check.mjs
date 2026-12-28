import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  catalogueFolders,
  loadCatalogue,
  mirageOnlySite,
  resolveMirageConfig,
  resolveConfig,
  resolveSiteSources,
} from './config.mjs';
import { hasSourceProfiles, reportEnvironments } from './source-reports.mjs';
import YAML from 'yaml';
import { readLocalFileSync, readPackageManifest } from './local-file.mjs';
import { detectSourceDialect } from '../mirage/lib/source-dialect.mjs';
import { hasSolutionMetadata } from '../mirage/lib/solution-schema.mjs';
import { solutionRootKind, SOLUTION_ROOT_KINDS } from '../mirage/solution-root-path.mjs';
import {
  cataloguePortalSites,
  developmentScriptDrift,
  catalogueStartupProfiles,
  sharedProjectBrowsers,
} from './project-workflows.mjs';
import { GIT_HANG_GUARD_MS, GIT_MISSING_MESSAGE, gitMissing } from './git.mjs';
import { paqviloCommand } from './command-hint.mjs';

const MARKER = 'TODO(paqvilo-init):';
const ignored = new Set(['.git', 'node_modules', '.paqvilo', 'paqvilo.config.local.yml', 'coverage']);
const localName = (name) => (process.platform === 'win32' ? name.toLowerCase() : name);
const privateLocalName = (value) => {
  const name = localName(value);
  return (
    ['.paqvilo', 'node_modules', 'paqvilo.config.local.yml'].includes(name) ||
    (name.startsWith('.env') && name !== '.env.example')
  );
};
const privateName = (value) => ignored.has(localName(value)) || privateLocalName(value);
const textFile = (name) =>
  /\.(?:[cm]?js|json|md|ya?ml|txt|html|css|xml|template)$/.test(name) || localName(name) === '.env.example';
const slash = (value) => value.replaceAll('\\', '/');
function safeTextFile(directory, name) {
  const parts = name.split('/');
  if (parts.some(privateName) || !textFile(parts.at(-1))) return false;
  for (let index = 1; index <= parts.length; index++) {
    try {
      if (fs.lstatSync(path.join(directory, ...parts.slice(0, index))).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return fs.statSync(path.join(directory, name)).isFile();
}
// A Git command that could not start, was killed or outlasted its hang guard gave no answer: it has no exit status.
// One that exited has answered, also when it exited before reading its input and the write to it failed (EPIPE, EOF).
const unanswered = (git) => !Number.isInteger(git.status);
// Why: Git was not found, or the error code or signal that ended it.
const noAnswer = (git) => `(${gitMissing(git.error) ? GIT_MISSING_MESSAGE : (git.error?.code ?? git.signal)})`;
// Room for a file list of a large repository, as in git.mjs; a list cut off at this limit is reported as no answer.
const FILE_LIST_BUFFER = 256 * 1024 * 1024;
const runGit = (args, options = {}) =>
  spawnSync('git', args, { encoding: 'utf8', windowsHide: true, timeout: GIT_HANG_GUARD_MS, ...options }); // NOSONAR: fixed tool name resolved through PATH by developer tooling

function projectFiles(directory) {
  // Include untracked starter files, and honor project ignores once Git is initialized.
  const git = runGit(['-C', directory, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    maxBuffer: FILE_LIST_BUFFER,
  });
  // Walking the folder instead would ignore the project's ignore rules, so no answer is an error.
  if (unanswered(git)) throw new Error(`Git did not answer which project files to check ${noAnswer(git)}`);
  if (git.status === 0)
    return [...new Set(git.stdout.split('\0').filter(Boolean))]
      .filter((name) => safeTextFile(directory, name))
      .sort(/* NOSONAR: preserve default string coercion */);
  const names = [];
  const walk = (folder, prefix = '') => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (privateName(entry.name) || entry.isSymbolicLink()) continue;
      const name = prefix + entry.name;
      if (entry.isDirectory()) walk(path.join(folder, entry.name), name + '/');
      else if (entry.isFile() && textFile(entry.name)) names.push(name);
    }
  };
  walk(directory);
  return names.sort(/* NOSONAR: preserve default string coercion */);
}

export function scaffoldMarkers(directory) {
  const todo = [];
  for (const file of projectFiles(directory)) {
    const filename = path.join(directory, file);
    let text;
    try {
      text = readLocalFileSync(filename, { root: directory, maxBytes: 1024 * 1024, encoding: 'utf8' });
    } catch (error) {
      if (error.code === 'ENOENT' || error.message === 'Local file is not regular or exceeds its read limit') continue;
      throw error;
    }
    const lines = text.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const at = line.indexOf(MARKER);
      if (at >= 0) todo.push({ file, line: index + 1, kind: 'marker', text: line.slice(at) });
    }
  }
  return todo;
}

export function scaffoldWarning(directory, cwd = process.cwd()) {
  try {
    const manifest = readPackageManifest(directory);
    if (manifest.paqvilo?.scaffold && scaffoldMarkers(directory).length) {
      const here = path.relative(cwd, directory) === '';
      const check = paqviloCommand(['init', '--check'], {
        script: here ? 'check:scaffold' : undefined,
        extra: here ? [] : [directory],
        cwd,
      });
      return `Project scaffold has unfinished markers; run ${check}.`;
    }
  } catch {
    /* Optional guidance must not change doctor readiness. */
  }
  return null;
}

function checkCatalogueSite(name, site, catalogue, folder, origin, add) {
  const mirageOnly = mirageOnlySite(site);
  if (!mirageOnly && !Object.keys(site.environments).length)
    add('selection', `sites.${name}: configure at least one environment`, `sites.${name}.environments`);
  if (site.defaultEnv && !Object.hasOwn(site.environments, site.defaultEnv))
    add('selection', `sites.${name}.defaultEnv does not name a configured environment`, `sites.${name}.defaultEnv`);
  for (const [env, settings] of Object.entries(site.environments))
    origin(settings.url, `sites.${name}.environments.${env}`);
  for (const env of reportEnvironments(site)) {
    try {
      const effective = resolveSiteSources(catalogue, name, env, { site: name });
      checkCatalogueSources(name, effective.site, { ...catalogue, sourceRoot: effective.sourceRoot }, folder, add);
    } catch (error) {
      const field = env ? `sites.${name}.environments.${env}` : `sites.${name}`;
      add('source-selection', `${field}: ${error.message}`, field);
    }
  }
}

function checkCatalogueSolutionRoots(roots, field, folder, add) {
  for (const root of roots) {
    const kind = solutionRootKind(root);
    if (kind === 'missing') folder(root, field);
    else if (kind === 'unsupported')
      add('missing-source', `${field}: not ${SOLUTION_ROOT_KINDS}: ${root}`, field, 'warning');
  }
}

function checkCatalogueSources(name, site, catalogue, folder, add) {
  if (site.sourceDir) folder(site.sourceDir, `sites.${name}.source`);
  else if (!mirageOnlySite(site))
    add('missing-source', `sites.${name}.source: select a portal export folder`, `sites.${name}.source`, 'warning');
  const mirage = resolveMirageConfig(site.mirage, { ...catalogueFolders(catalogue), sourceDir: site.sourceDir });
  checkCatalogueSolutionRoots(mirage.solutionRoots, `sites.${name}.mirage.solutionRoots`, folder, add);
  if (mirage.selectedPluginRoot) folder(mirage.pluginAssemblyBuilds, `sites.${name}.mirage.pluginAssemblyBuilds`);
  for (const { file } of mirage.localResources ?? [])
    if (file && !fs.existsSync(file))
      add(
        'missing-local-resource',
        `sites.${name}.mirage.localResources: file does not exist: ${file}`,
        `sites.${name}.mirage.localResources`,
        'warning',
      );
  for (const pack of mirage.dataPacks) {
    try {
      if (fs.statSync(pack.module).isFile()) continue;
    } catch {
      /* diagnostic below */
    }
    add(
      'missing-pack',
      `sites.${name}.mirage.dataPacks: module does not exist: ${pack.module}`,
      `sites.${name}.mirage.dataPacks`,
    );
  }
}

function checkCatalogueCompletion(catalogue, document, folder, add) {
  if (!Object.keys(catalogue.sites).length)
    add('selection', 'Configure at least one site before completing the scaffold', 'sites');
  if (catalogue.root.defaultSite && !Object.hasOwn(catalogue.sites, catalogue.root.defaultSite))
    add('selection', 'defaultSite does not name a configured site', 'defaultSite');
  const originFields = new Set();
  const origin = (value, field) => {
    let url;
    try {
      url = new URL(value);
    } catch {
      return;
    } // The effective catalogue validator reports malformed URLs.
    if ((url.hostname === 'example.test' || url.hostname.endsWith('.example.test')) && !originFields.has(field)) {
      originFields.add(field);
      add('placeholder-origin', `${field}: replace the placeholder origin`, field);
    }
  };
  // A personal environment must not hide an unfinished shared placeholder.
  for (const [name, site] of Object.entries(document?.toJS()?.sites ?? {}))
    for (const [env, settings] of Object.entries(site?.environments ?? {}))
      origin(typeof settings === 'string' ? settings : settings?.url, `sites.${name}.environments.${env}`);
  folder(catalogue.sourceRoot, 'sourceRoot');
  for (const [name, site] of Object.entries(catalogue.sites))
    checkCatalogueSite(name, site, catalogue, folder, origin, add);
}

export function checkProject(directory, { config, processEnv = process.env } = {}) {
  const target = path.resolve(directory);
  const todo = scaffoldMarkers(target);
  const configFile = path.resolve(target, config ?? 'paqvilo.config.yml');
  const relative = slash(path.relative(target, configFile));
  let document;
  const lineCounter = new YAML.LineCounter();
  try {
    document = YAML.parseDocument(fs.readFileSync(configFile, 'utf8'), { lineCounter });
  } catch {
    /* loadCatalogue reports it */
  }
  // The line of the key that sets the field: the site's own, else the defaults it inherits; none when no key sets it.
  const lineOf = (field) => {
    const inherited = /^sites\.[^.]+\.(.+)$/.exec(field)?.[1];
    for (const key of [field, ...(inherited ? [`defaults.${inherited}`] : [])]) {
      const names = key.split('.');
      try {
        const parent = names.length > 1 ? document?.getIn(names.slice(0, -1), true) : document?.contents;
        const pair = parent?.items?.find((item) => (item.key?.value ?? item.key) === names.at(-1));
        if (pair?.key?.range) return lineCounter.linePos(pair.key.range[0]).line;
      } catch {
        /* not a path in this document */
      }
    }
    return undefined;
  };
  const add = (kind, text, field, severity = 'error') => {
    const line = lineOf(field);
    todo.push({ file: relative, ...(line ? { line } : {}), kind, severity, text });
  };
  let catalogue;
  try {
    catalogue = loadCatalogue({ config: configFile }, processEnv);
  } catch (error) {
    add(
      'schema',
      error.message,
      error.message
        .match(/(?:Unknown setting )?(?<![\w.-])([\w.-]+)(?: must| is|;|$)/)?.[1]
        ?.replace(/^config\./, '') ?? '',
    );
  }
  if (catalogue) {
    const folder = (value, field) => {
      try {
        if (fs.statSync(value).isDirectory()) return;
      } catch {
        /* diagnostic below */
      }
      add('missing-source', `${field}: folder does not exist: ${value}`, field, 'warning');
    };
    checkCatalogueCompletion(catalogue, document, folder, add);
  }
  return { schemaVersion: 1, ok: todo.length === 0, directory: target, todo };
}

function checkManifestScripts(target, manifest, add) {
  if (
    !['dependencies', 'devDependencies'].some(
      (key) => typeof manifest[key]?.paqvilo === 'string' && manifest[key].paqvilo.trim(),
    )
  )
    add(
      'PAQVILO_DEPENDENCY_MISSING',
      'package.json',
      'Add the intended installed Paqvilo release to devDependencies and update the lockfile deliberately.',
    );
  const required = ['check:setup', 'check:scaffold', 'check:project', 'configure', 'validate', 'validate:configured'];
  if (manifest.paqvilo?.vscode || fs.existsSync(path.join(target, '.vscode'))) required.push('editor:refresh');
  for (const name of required)
    if (
      !Object.hasOwn(manifest.scripts ?? {}, name) ||
      typeof manifest.scripts[name] !== 'string' ||
      !manifest.scripts[name].trim()
    )
      add(
        'PROJECT_SCRIPT_MISSING',
        'package.json',
        `Add the ${name} script; review the generated project workflow guide for its command.`,
      );
}

function checkDevelopmentScripts(target, config, processEnv, manifest, diagnostics) {
  try {
    const catalogue = loadCatalogue({ config: path.resolve(target, config) }, processEnv);
    for (const change of developmentScriptDrift({
      scripts: manifest.scripts,
      sites: Object.keys(catalogue.sites),
      portalSites: cataloguePortalSites(catalogue),
      config: slash(config.startsWith('.') || path.isAbsolute(config) ? config : './' + config),
      startupProfiles: catalogueStartupProfiles(catalogue),
      projectBrowsers: sharedProjectBrowsers(catalogue),
      defaultSite: catalogue.root.defaultSite,
    }))
      diagnostics.push({
        code: 'DEVELOPMENT_SCRIPT_DRIFT',
        file: 'package.json',
        script: change.name,
        severity: change.custom ? 'warning' : (change.severity ?? 'error'),
        action: `${change.action === 'remove' ? 'Remove the obsolete shortcut' : 'Review the proposed shortcut'} ${change.name}. ${change.reason}`,
        ...(change.proposed ? { proposed: change.proposed } : {}),
        requiresReview: change.requiresReview,
      });
  } catch {
    /* Completion/path diagnostics explain catalogue failures. */
  }
}

function checkManifestAdoption(target, config, processEnv, manifest, diagnostics) {
  const add = (code, file, action) => diagnostics.push({ code, file, action });
  checkManifestScripts(target, manifest, add);
  checkDevelopmentScripts(target, config, processEnv, manifest, diagnostics);
}

function checkProbeExclusions(probes, excluded, diagnostics) {
  for (const file of probes)
    if (!excluded.has(file))
      diagnostics.push({
        code: 'PRIVATE_IGNORE_REVIEW',
        file: '.gitignore',
        action: `Ensure ${file.split('/')[0]} is ignored; Git reports that its representative private path is not excluded.`,
      });
}

function checkTrackedPrivatePaths(target, diagnostics) {
  const index = runGit(['--no-optional-locks', '-C', target, 'ls-files', '--cached', '-z', '--', '.'], {
    maxBuffer: FILE_LIST_BUFFER,
  });
  if (index.status !== 0) {
    diagnostics.push({
      code: 'PRIVATE_INDEX_REVIEW',
      file: '.gitignore',
      action: 'Git index path inspection failed; review tracked private paths before declaring adoption complete.',
    });
    return;
  }
  for (const file of new Set(index.stdout.split('\0').filter(Boolean)))
    if (file.split('/').some(privateLocalName))
      diagnostics.push({
        code: 'PRIVATE_FILE_TRACKED',
        file,
        action:
          'This private local path is already tracked. Preserve needed evidence and deliberately remove it from the index; ignore rules alone do not untrack it.',
      });
}

function checkGitIgnore(target, rules, diagnostics) {
  const probes = [
    '.paqvilo/readiness-private-probe',
    'node_modules/readiness-private-probe',
    '.env',
    '.env.local',
    'paqvilo.config.local.yml',
  ];
  const git = runGit(['--no-optional-locks', '-C', target, 'check-ignore', '--no-index', '-z', '--stdin'], {
    input: probes.join('\0') + '\0',
    maxBuffer: 64 * 1024,
  });
  // Any other exit means no repository; no answer at all says nothing about the ignore rules.
  if (unanswered(git))
    diagnostics.push({
      code: 'PRIVATE_IGNORE_REVIEW',
      file: '.gitignore',
      action: `Git did not answer the ignore check ${noAnswer(git)}; review that private paths are ignored before declaring adoption complete.`,
    });
  else if (git.status === 0 || git.status === 1) {
    checkProbeExclusions(probes, new Set(git.stdout.split('\0').filter(Boolean)), diagnostics);
    // Ignore rules do not remove files already present in Git's index. Inspect only
    // indexed path names, never their contents, and leave removal to the project owner.
    checkTrackedPrivatePaths(target, diagnostics);
  } else if ([...rules].some((rule) => rule.startsWith('!') && rule !== '!.env.example')) {
    diagnostics.push({
      code: 'PRIVATE_IGNORE_REVIEW',
      file: '.gitignore',
      action:
        'Review custom ignore exceptions after initializing Git; documented patterns alone cannot establish that private paths remain excluded.',
    });
  }
}

function checkIgnoreRules(rules, diagnostics) {
  // A representative probe cannot certify every private filename: e.g. excluding
  // .paqvilo/* and then unignoring one discovery file still excludes the probe.
  // Require review for private-targeted or wildcard exceptions, even inside Git.
  const privateException = [...rules].some((rule) => {
    if (!rule.startsWith('!')) return false;
    const exception = rule.slice(1).replace(/^\//, '');
    if (exception === '.env.example') return false;
    return (
      /(?:^|\/)(?:\.paqvilo|node_modules|\.env[^/]*|paqvilo\.config\.local\.yml)(?:\/|$)/i.test(exception) ||
      /[*?[]/.test(exception)
    );
  });
  if (privateException)
    diagnostics.push({
      code: 'PRIVATE_IGNORE_REVIEW',
      file: '.gitignore',
      action:
        'Review private-path or wildcard ignore exceptions; representative probes cannot establish that every private evidence or environment file remains excluded.',
    });
  for (const rule of ['.paqvilo/', 'node_modules/', 'paqvilo.config.local.yml'])
    if (!rules.has(rule))
      diagnostics.push({
        code: 'PRIVATE_IGNORE_REVIEW',
        file: '.gitignore',
        action: `Ensure ${rule} is ignored; preserve existing project rules.`,
      });
  if (!rules.has('.env*') && !(rules.has('.env') && rules.has('.env.*')))
    diagnostics.push({
      code: 'PRIVATE_IGNORE_REVIEW',
      file: '.gitignore',
      action: 'Ignore personal .env files while allowing .env.example.',
    });
}

/** Read-only adoption guidance. Existing manifests, scripts and ignores are never rewritten. */
export function inspectProjectAdoption(directory, { config = 'paqvilo.config.yml', processEnv = process.env } = {}) {
  const diagnostics = [],
    target = path.resolve(directory);
  const add = (code, file, action) => diagnostics.push({ code, file, action });
  let manifest;
  try {
    manifest = readPackageManifest(target);
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
      throw new Error('Invalid package manifest');
  } catch {
    manifest = null;
    add('PACKAGE_MANIFEST_INVALID', 'package.json', 'Create or repair the project package manifest.');
  }
  if (manifest) checkManifestAdoption(target, config, processEnv, manifest, diagnostics);
  if (!fs.existsSync(path.resolve(target, config)))
    add('CATALOGUE_MISSING', slash(config), 'Create a project catalogue or select it with --config.');
  let ignore = '';
  try {
    ignore = fs.readFileSync(path.join(target, '.gitignore'), 'utf8');
  } catch {
    /* diagnostics below */
  }
  const rules = new Set(ignore.split(/\r?\n/).map((line) => line.trim().replace(/^\//, '')));
  checkIgnoreRules(rules, diagnostics);
  checkGitIgnore(target, rules, diagnostics);
  return { ok: diagnostics.every((item) => item.severity === 'warning'), diagnostics };
}

const pathExists = (file, kind) => {
  try {
    return fs.statSync(file)[kind]();
  } catch {
    return false;
  }
};

/** Whether Git would track one of these files; false outside a repository and when Git does not answer. */
function trackable(files) {
  let folder = path.dirname(files[0]);
  // The state folder may not exist before the first start.
  while (!fs.existsSync(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder);
  return files.some(
    (file) =>
      runGit(['--no-optional-locks', '-C', folder, 'check-ignore', '-q', '--', path.relative(folder, file)]).status ===
      1,
  );
}

/** The folders a project file chooses for its state: the default one lies in `.paqvilo/`. */
function chosenStateFolders(project, projectStateFile) {
  if (!project.stateFile && !project.stateDirectory) return [];
  const portals = project.runtime.kind === 'power-pages' ? project.portals.map(({ id }) => id) : ['organization'];
  return portals.map((id) => path.dirname(projectStateFile(project, id)));
}

/** The personal file beside a project file and its state must stay out of Git. */
function checkProjectIgnored(name, project, projectStateFile, add) {
  // The state file and what a runtime keeps beside it: a rule such as *.json covers only part of them.
  const kept = ['state.json', 'mirage-vault.key', 'blobs/index.json'];
  if (project.runtime.kind === 'power-pages') kept.push('implicit-grant/site.pem');
  for (const folder of chosenStateFolders(project, projectStateFile))
    if (trackable(kept.map((file) => path.join(folder, file))))
      add(
        name,
        'PROJECT_STATE_FOLDER_NOT_IGNORED',
        folder,
        'Add this state folder to .gitignore: it holds local data, file bytes and keys. Or give the state a folder under .paqvilo/.',
      );
  if (project.localFile && trackable([project.localFile]))
    add(
      name,
      'PROJECT_LOCAL_FILE_NOT_IGNORED',
      project.localFile,
      'Add the personal project file to .gitignore, and untrack it if Git already tracks it.',
    );
}

async function configuredProject(name, configured, add, checked) {
  if (!configured.project) return undefined;
  if (!pathExists(configured.project, 'isFile')) {
    add(
      name,
      'PROJECT_FILE_MISSING',
      configured.project,
      'Create the configured Mirage project file or correct its path.',
    );
    return undefined;
  }
  try {
    const { loadProjectConfig, projectStateFile } = await import('../mirage/lib/project-config.mjs');
    checked.add(path.resolve(configured.project));
    const project = await loadProjectConfig(configured.project, { checkSources: false });
    checkProjectIgnored(name, project, projectStateFile, add);
    return project;
  } catch {
    add(
      name,
      'PROJECT_FILE_INVALID',
      configured.project,
      'Repair the configured Mirage project file or the .local file beside it.',
    );
    return undefined;
  }
}

/** The ignore rules of the project files that no site links, as `mirage start --project` runs them. */
async function checkUnlinkedProjects(target, checked, add) {
  const { loadProjectConfig, projectStateFile } = await import('../mirage/lib/project-config.mjs');
  let names = [];
  try {
    names = projectFiles(target).filter((name) => /\.(?:ya?ml|json)$/i.test(name));
  } catch {
    /* scaffoldMarkers reports that Git did not answer */
  }
  for (const name of names) {
    const file = path.join(target, name);
    if (checked.has(file)) continue;
    try {
      const text = readLocalFileSync(file, { root: target, maxBytes: 1024 * 1024, encoding: 'utf8' });
      // Only version 2 has these settings. Most files here are portal exports, which are not parsed.
      if (!/^[ \t{]*["']?version["']?[ \t]*:[ \t]*2\b/m.test(text)) continue;
      const project = await loadProjectConfig(file, { checkSources: false });
      checkProjectIgnored(undefined, project, projectStateFile, add);
    } catch {
      /* another kind of file, or a project file that the command using it reports */
    }
  }
}

async function checkSolutionRoots(name, roots, add) {
  // The rule of setup: a root with no unpacked tree may hold loose metadata files. A partial scan is inconclusive (null).
  for (const root of roots)
    if ((await hasSolutionMetadata(root)) === false)
      add(
        name,
        'SOLUTION_LAYOUT_MISSING',
        root,
        'Select a Solution ZIP, an unpacked Solution root (Other/Solution.xml, directly or one directory below) or a folder of Solution metadata files.',
      );
}

function checkProjectPortals(name, project, diagnostics) {
  for (const portal of project?.portals ?? [])
    if (!detectSourceDialect(portal.sourceDir).imported)
      diagnostics.push({
        site: name,
        portal: portal.id,
        code: 'PROJECT_PORTAL_LAYOUT_UNSUPPORTED',
        file: portal.sourceDir,
        action: 'Select a supported portal export for this project portal.',
      });
}

function checkPackModules(name, packs, add) {
  for (const pack of packs)
    if (!pathExists(pack.module, 'isFile'))
      add(
        name,
        'PACK_MODULE_MISSING',
        pack.module,
        'Create the registered pack module or correct its registration. No pack code was executed.',
      );
}

function checkMappedFiles(name, profile, section, files, seen, diagnostics) {
  for (const file of /* NOSONAR */ [].concat(files)) {
    // NOSONAR: concat preserves spreadability and sparse input behavior
    // NOSONAR: preserve concat spreading semantics
    const key = JSON.stringify([profile, section, file]);
    if (!seen.has(key) && !pathExists(file, 'isFile'))
      diagnostics.push({
        site: name,
        code: 'PROFILE_FILE_MISSING',
        profile,
        section,
        file,
        action: 'Create the mapped deployment file or correct its mapping, including nonselected profiles.',
      });
    seen.add(key);
  }
}

function checkProfileFiles(name, profileGroups, diagnostics) {
  const seen = new Set();
  for (const profiles of profileGroups)
    for (const [profile, sections] of Object.entries(profiles.profiles))
      for (const [section, files] of Object.entries(sections))
        checkMappedFiles(name, profile, section, files, seen, diagnostics);
}

function checkPortalPath(cfg, name, sites, add) {
  const layout = detectSourceDialect(cfg.sourceDir);
  sites.push({
    site: name,
    source: cfg.sourceDir,
    dialect: layout.dialect,
    imported: layout.imported,
    ...(cfg.sourceSelection && { environment: cfg.envName, sourceSelection: cfg.sourceSelection }),
  });
  if (!pathExists(cfg.sourceDir, 'isDirectory'))
    add(
      name,
      'PORTAL_SOURCE_MISSING',
      cfg.sourceDir,
      `The portal source folder does not exist: create or clone the portal export there, or point sites.${name}.source (or sourceRoot) at an existing export.`,
    );
  else if (!layout.imported)
    add(
      name,
      'PORTAL_LAYOUT_UNSUPPORTED',
      cfg.sourceDir,
      'Select a supported portal export containing pages; an existing empty directory is insufficient.',
    );
}

async function inspectSitePaths(name, env, catalogue, sites, diagnostics, add, checked) {
  const { configFile } = catalogue;
  try {
    const site = catalogue.sites[name];
    const standalone = mirageOnlySite(site);
    const cfg = standalone
      ? (await import('./standalone-mirage.mjs')).standaloneCatalogueConfiguration(catalogue, name)
      : resolveConfig(catalogue, { site: name, env }, { checkSource: false });
    if (standalone)
      sites.push({
        site: name,
        runtime: cfg.runtime.kind,
        solutionRoots: cfg.mirageConfig.solutionRoots,
        sourceSelection: cfg.sourceSelection,
      });
    else checkPortalPath(cfg, name, sites, add);
    const configured = cfg.mirageConfig;
    const project = await configuredProject(name, configured, add, checked);
    await checkSolutionRoots(name, project?.solutionRoots ?? configured.solutionRoots, add);
    checkProjectPortals(name, project, diagnostics);
    checkPackModules(name, [...configured.dataPacks, ...(project?.dataPacks ?? [])], add);
    if (configured.selectedPluginRoot && !pathExists(configured.pluginAssemblyBuilds, 'isDirectory'))
      add(
        name,
        'PLUGIN_BUILD_MISSING',
        configured.pluginAssemblyBuilds,
        'Select a checkout with the configured plug-in build folder.',
      );
    const profileGroups = [
      configured.deploymentProfiles,
      ...(project?.portals.map((portal) => portal.deploymentProfiles) ?? []),
    ].filter(Boolean);
    checkProfileFiles(name, profileGroups, diagnostics);
  } catch {
    add(
      name,
      'SITE_CONFIGURATION_INVALID',
      configFile,
      'Repair this site configuration; init --check supplies completion diagnostics.',
    );
  }
}

/** Cheap layout/path checks share the runtime's dialect and Solution discovery rules. */
export async function inspectProjectPaths(directory, { config, processEnv = process.env } = {}) {
  const diagnostics = [],
    sites = [],
    target = path.resolve(directory);
  const configFile = path.resolve(target, config ?? 'paqvilo.config.yml');
  const add = (site, code, file, action) => diagnostics.push({ site, code, file, action });
  let catalogue;
  try {
    catalogue = loadCatalogue({ config: configFile }, processEnv);
  } catch {
    diagnostics.push({
      code: 'CATALOGUE_INVALID',
      file: configFile,
      action: 'Repair the catalogue using init --check or the local configuration workspace.',
    });
    // Project files run without a catalogue, so what Git would take is reported for them all the same.
    await checkUnlinkedProjects(target, new Set(), add);
    return { ok: false, sites, diagnostics };
  }
  const checked = new Set();
  for (const name of Object.keys(catalogue.sites)) {
    const site = catalogue.sites[name];
    const profiled = hasSourceProfiles(site);
    for (const env of reportEnvironments(site)) {
      const before = diagnostics.length;
      await inspectSitePaths(name, env, catalogue, sites, diagnostics, add, checked);
      if (profiled && env) for (const item of diagnostics.slice(before)) item.environment = env;
    }
  }
  await checkUnlinkedProjects(target, checked, add);
  return { ok: sites.length > 0 && diagnostics.length === 0, sites, diagnostics };
}

const IGNORE_FINDINGS = new Set(['PROJECT_STATE_FOLDER_NOT_IGNORED', 'PROJECT_LOCAL_FILE_NOT_IGNORED']);

/** `init --check`: what the scaffold still lacks, and the personal files that Git would take. */
export async function completionReport(directory, options = {}) {
  const report = checkProject(directory, options);
  const { diagnostics } = await inspectProjectPaths(directory, options);
  const found = new Map();
  for (const { code, file, action } of diagnostics)
    if (IGNORE_FINDINGS.has(code))
      found.set(`${code} ${file}`, {
        file: slash(path.relative(report.directory, file)) || '.',
        kind: code,
        severity: 'error',
        text: action,
      });
  report.todo.push(...found.values());
  report.ok = report.todo.length === 0;
  return report;
}

// Only standalone Mirage reports have a runtime kind instead of portal counts.
const hasRequiredPages = (item) => Boolean(item.runtime) || (item.counts?.pages ?? 0) > 0;

/** Offline configured-project gate. Adoption/path inspection never imports registered packs.
 * Doctor may create its normal ignored state/cache probes, but launches no browser or portal request.
 * Deliberately project only status/path metadata: neither arbitrary error text nor runtime/profile values.
 */
export async function readyProject(directory, { config, processEnv = process.env } = {}) {
  const target = path.resolve(directory),
    configFile = path.resolve(target, config ?? 'paqvilo.config.yml');
  let checked;
  try {
    checked = checkProject(target, { config, processEnv });
  } catch {
    checked = { ok: false, todo: [{ kind: 'project-unreadable', file: '.', line: 1 }] };
  }
  const completion = {
    ok: checked.ok,
    diagnostics: checked.todo.map((item) => ({
      code: `COMPLETION_${item.kind.toUpperCase().replaceAll('-', '_')}`,
      file: item.file,
      line: item.line,
      severity: item.severity ?? 'error',
    })),
  };
  const adoption = inspectProjectAdoption(target, { config, processEnv });
  const paths = await inspectProjectPaths(target, { config, processEnv });
  let doctor;
  try {
    const { baselineError, collectDoctor } = await import('./commands/doctor.mjs');
    const { report } = await collectDoctor({ config: configFile, all: true, mirage: true }, { processEnv });
    doctor = {
      ok: report.ready,
      sites: report.reports.map((item) => ({
        site: item.site,
        ...(item.sourceSelection && { environment: item.environment }),
        ready: item.ready && hasRequiredPages(item),
        lenseReady: item.lenseReady ?? false,
        sourcesReady: (item.sourcesReady ?? false) && hasRequiredPages(item),
        mirageReady: item.mirage?.ready ?? false,
        source: item.source,
        diagnostics: [
          ...(item.errors ?? []).map((error) => {
            const baseline = item.baseline?.unavailable && baselineError(item.baseline);
            if (baseline && error === baseline.message)
              return { code: 'BASELINE_UNAVAILABLE', reason: item.baseline.unavailable, action: baseline.action };
            return { code: typeof error === 'object' ? error.code : 'LENSE_CHECK_FAILED' };
          }),
          ...(item.mirage?.errors ?? []).map(() => ({ code: 'MIRAGE_CHECK_FAILED' })),
          ...(item.counts?.pages === 0 ? [{ code: 'PORTAL_PAGES_MISSING' }] : []),
        ],
        profiles: (item.mirage?.deploymentProfiles?.profiles ?? []).map((profile) => ({
          id: profile.id,
          valid: profile.valid,
          files: profile.files,
          ...(!profile.valid ? { code: 'PROFILE_INVALID' } : {}),
        })),
      })),
    };
    // Doctor intentionally gates only its default profile. Require every profile in each
    // site's effective runtime mapping; dormant project mappings receive path-only checks.
    for (const site of doctor.sites) site.ready &&= site.profiles.every((profile) => profile.valid);
    doctor.ok &&= doctor.sites.every((site) => site.ready && site.profiles.every((profile) => profile.valid));
  } catch {
    doctor = { ok: false, sites: [], diagnostics: [{ code: 'DOCTOR_CONFIGURATION_FAILED' }] };
  }
  return {
    schemaVersion: 1,
    ok: completion.ok && adoption.ok && paths.ok && doctor.ok,
    offline: true,
    directory: target,
    checks: ['completion', 'adoption', 'paths', 'lense', 'sources', 'mirage'],
    completion,
    adoption,
    paths,
    doctor,
  };
}
