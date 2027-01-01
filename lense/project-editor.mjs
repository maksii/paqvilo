import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DEV_PROBLEM_MATCHER, STANDALONE_PROBLEM_MATCHER } from './dev-messages.mjs';
import { assertScaffoldPath } from './scaffold.mjs';
import { readPackageManifest, stripByteOrderMark } from './local-file.mjs';
import { catalogueFolders, loadCatalogue, resolveMirageConfig } from './config.mjs';
import { resolveCatalogue } from './resolved-catalogue.mjs';
import { loadProjectConfig } from '../mirage/lib/project-settings.mjs';
import {
  developmentScriptDrift,
  generatedDevelopmentScripts,
  developmentWorkflows,
  siteWorkflowName,
  standaloneWorkflow,
  startupProfileWorkflows,
  cataloguePortalSites,
  catalogueStartupProfiles,
  sharedProjectBrowsers,
} from './project-workflows.mjs';

const json = (value) => JSON.stringify(value, null, 2) + '\n';
const digest = (value) => createHash('sha256').update(json(value)).digest('hex');
function owned(value) {
  return json({ ...value, paqvilo: { scaffold: 1, generatedHash: digest(value) } });
}
function unedited(body) {
  try {
    const { paqvilo, ...value } = JSON.parse(stripByteOrderMark(body));
    return paqvilo?.scaffold === 1 && paqvilo.generatedHash === digest(value);
  } catch {
    return false;
  }
}

/** A task running the installed CLI; a background one reports readiness through its matcher. */
const cliTask = (label, workflow, matcher) => ({
  label,
  type: 'process',
  command: 'node',
  args: ['${workspaceFolder}/node_modules/paqvilo/bin/paqvilo.mjs', ...workflow.args],
  options: { cwd: '${workspaceFolder}' },
  ...(workflow.background ? { isBackground: true, problemMatcher: matcher } : { problemMatcher: [] }),
});

/** The launch entries that attach the browser debugger to each development task. */
function browserLaunches({ sites, portalSites, browser, label, sourceRoot, siteRoots }) {
  const products = [
    { product: 'dev', port: 9222, targets: portalSites },
    { product: 'mirage:dev', port: 9223, targets: sites },
  ].filter(({ targets }) => targets.length || !sites.length);
  return products.flatMap(({ product, port, targets }) =>
    [null, ...targets].map((site) => {
      const script = site ? `${siteWorkflowName(product, site)}:debug` : `${product}:debug`;
      return {
        name: label(script),
        type: browser === 'msedge' ? 'msedge' : 'chrome',
        request: 'attach',
        port,
        webRoot: siteRoots.get(site) ?? sourceRoot,
        timeout: 60000,
        preLaunchTask: label(script),
        skipFiles: [
          '**/bootstrap*.js',
          '**/jquery*.js',
          '**/preform*.bundle*.js',
          '**/postform*.bundle*.js',
          '**/*.min.js',
        ],
      };
    }),
  );
}

/** A `pre` or `post` hook of an existing script: npm runs it with that script, so it needs no task of its own. */
const runsWithAnother = (scripts, script) =>
  [/^pre/, /^post/].some((hook) => hook.test(script) && Object.hasOwn(scripts, script.replace(hook, '')));

export function editorFiles({
  name,
  sites,
  portalSites = sites,
  browser,
  sourceRoot,
  siteRoots = new Map(),
  scripts,
  folders = ['.'],
  config = '${workspaceFolder}/paqvilo.config.yml',
  startupProfiles = {},
  standaloneProjects = [],
  projectBrowsers = {},
  standaloneBrowsers = {},
  defaultSite,
}) {
  const prefix = name[0].toUpperCase() + name.slice(1);
  const label = (script) => `${prefix}: ${script}`;
  const options = { sites, portalSites, browser, config, startupProfiles, projectBrowsers, defaultSite };
  const workflows = { ...developmentWorkflows(options), ...startupProfileWorkflows(options) };
  // Remove stale generated site tasks while keeping project-authored shortcuts.
  const generated = generatedDevelopmentScripts(scripts, sites);
  const tasks = Object.entries(scripts)
    .filter(([script]) => !generated.has(script) && !runsWithAnother(scripts, script))
    .map(([script]) => ({
      label: label(script) + (workflows[script] ? ' (project script)' : ''),
      // VS Code runs a task of type npm in the default terminal; there Windows PowerShell may refuse npm.ps1.
      type: 'process',
      command: 'npm',
      windows: { command: 'npm.cmd' },
      args: ['run', script],
      options: { cwd: '${workspaceFolder}' },
      problemMatcher: [],
    }));
  for (const [script, workflow] of Object.entries(workflows))
    tasks.push(cliTask(label(script), workflow, DEV_PROBLEM_MATCHER));
  for (const file of standaloneProjects) {
    const workflow = standaloneWorkflow({ file, browser, own: standaloneBrowsers[file] });
    tasks.push(cliTask(label(`mirage:dev (${file})`), workflow, STANDALONE_PROBLEM_MATCHER));
  }
  const configurations = browserLaunches({ sites, portalSites, browser, label, sourceRoot, siteRoots });
  // Plug-ins run on the .NET Framework on Windows and on .NET on macOS and Linux; a project may be opened on any of them.
  const plugInDebuggers = { '.NET Framework': 'clr', '.NET (macOS, Linux)': 'coreclr' };
  configurations.push(
    ...Object.entries(plugInDebuggers).map(([runtime, type]) => ({
      name: label(`Mirage plug-in: attach ${runtime}`),
      type,
      request: 'attach',
      processId: '${command:pickProcess}',
      justMyCode: true,
      requireExactSource: true,
    })),
  );
  return {
    '.vscode/tasks.json': owned({ version: '2.0.0', tasks }),
    '.vscode/launch.json': owned({ version: '0.2.0', configurations }),
    '.vscode/extensions.json': owned({ recommendations: ['ms-dotnettools.csharp'] }),
    [`${name}.code-workspace`]: owned({ folders: folders.map((folder) => ({ path: folder })) }),
  };
}

const nested = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};
const editorPath = (target, file) => {
  const relative = path.relative(target, file);
  if (path.isAbsolute(relative)) return file.replaceAll('\\', '/');
  return '${workspaceFolder}' + (relative ? '/' + relative.replaceAll('\\', '/') : '');
};

/** Locate repository boundaries from path metadata only; deployment file bodies are never read. */
async function mappedRepository(file) {
  const directory = path.dirname(file);
  for (let current = directory; ; current = path.dirname(current)) {
    try {
      if (await fs.stat(path.join(current, '.git'))) return current;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
    if (path.dirname(current) === current) return directory;
  }
}

async function deploymentFolders(catalogue, resolved) {
  const files = new Set(),
    projects = new Map();
  const add = (profiles) => {
    for (const sections of Object.values(profiles?.profiles ?? {}))
      for (const paths of Object.values(sections)) for (const file of [].concat(paths)) files.add(file); // NOSONAR: preserve concat spreading semantics
  };
  for (const site of resolved.sites) {
    const mirage = resolveMirageConfig(catalogue.sites[site.name].mirage, {
      ...catalogueFolders(catalogue),
      sourceDir: site.sourceDir,
    });
    add(mirage.deploymentProfiles);
    if (mirage.project) {
      if (!projects.has(mirage.project)) projects.set(mirage.project, loadProjectConfig(mirage.project));
      for (const portal of (await projects.get(mirage.project)).portals) add(portal.deploymentProfiles);
    }
  }
  return Promise.all([...files].map(mappedRepository));
}

const SCAFFOLD_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A file name for the workspace of a hand-written project, from its package or folder name. */
function workspaceName(manifest, target) {
  const names = [manifest.name, path.basename(target)].map((value) =>
    String(value ?? '')
      .replace(/^@[^/]*\//, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .join('-')
      .slice(0, 64),
  );
  return names.find(Boolean) ?? 'workspace';
}

/**
 * Whether this project opted into the generated editor files, and the name they carry. The ignored workspace file needs
 * no opt-in, so a hand-written project can have it.
 */
function editorProject(manifest, target, workspaceOnly) {
  const scaffolded = manifest.paqvilo?.scaffold === 1;
  if (!scaffolded && !workspaceOnly)
    throw new Error(
      'Editor refresh requires a package generated by paqvilo init (scaffold 1). In a hand-written project add --workspace-only, or set "paqvilo": { "scaffold": 1 } in package.json to opt into the generated editor files.',
    );
  if (scaffolded && !SCAFFOLD_NAME.test(manifest.name))
    throw new Error('Editor refresh requires a portable scaffold package name.');
  if (scaffolded && manifest.paqvilo.vscode === false && !workspaceOnly)
    throw new Error('This scaffold disabled VS Code generation.');
  return { scaffolded, name: SCAFFOLD_NAME.test(manifest.name) ? manifest.name : workspaceName(manifest, target) };
}

const PROJECT_FILE = /\.project\.(?:ya?ml|json)$/i;

/** Standalone Mirage project files of the project folder: they run without a portal, so no site's task starts them. */
async function standaloneProjectFiles(target) {
  const entries = await fs.readdir(target, { withFileTypes: true });
  const candidates = entries.filter((entry) => entry.isFile() && PROJECT_FILE.test(entry.name)).map(({ name }) => name);
  const files = [],
    browsers = {},
    warnings = [];
  for (const file of candidates.sort(/* NOSONAR: preserve default string coercion */)) {
    try {
      const { runtime, browser } = await loadProjectConfig(path.join(target, file), { checkSources: false });
      if (runtime?.kind && runtime.kind !== 'power-pages') {
        files.push(file);
        if (browser) browsers[file] = browser;
      }
    } catch (error) {
      // Other tools use the same suffix, so only a file named for Mirage is reported.
      if (file.toLowerCase().startsWith('mirage'))
        warnings.push({
          code: 'EDITOR_PROJECT_UNREADABLE',
          file,
          field: 'project',
          requiresReview: true,
          action: `No editor task was added: ${error.message.split('\n')[0]}`,
        });
    }
  }
  return { files, browsers, warnings };
}

/** The `browser` mapping of each site's linked project file, its personal `.local` file over it. */
async function linkedProjectBrowsers(catalogue) {
  const browsers = sharedProjectBrowsers(catalogue);
  for (const [name, site] of Object.entries(catalogue.sites)) {
    const where = { ...catalogueFolders(catalogue), sourceDir: site.sourceDir };
    const { project } = resolveMirageConfig(site.mirage, where);
    if (!project) continue;
    try {
      const { browser } = await loadProjectConfig(project, { checkSources: false });
      if (browser) browsers[name] = browser;
    } catch {
      /* the shared file stands: the command that reads the project reports it */
    }
  }
  return browsers;
}

/* NOSONAR */ export async function refreshEditor(
  directory,
  { config, workspaceOnly = false, processEnv = process.env } = {},
) {
  const target = await assertScaffoldPath(directory, { directory: true });
  const manifest = readPackageManifest(target);
  const { scaffolded, name } = editorProject(manifest, target, workspaceOnly);
  const configFile = path.resolve(target, config ?? 'paqvilo.config.yml');
  const relativeConfig = path.relative(target, configFile).split(path.sep).join('/');
  const scriptConfig =
    path.isAbsolute(relativeConfig) || relativeConfig.startsWith('.') ? relativeConfig : './' + relativeConfig;
  const catalogue = loadCatalogue({ config: configFile }, processEnv);
  const resolved = await resolveCatalogue({ config: configFile }, processEnv);
  const candidates = [
    target,
    resolved.sourceRoot,
    ...resolved.sites.flatMap((site) => [site.sourceSelection?.portal?.root, site.sourceDir, ...site.solutionRoots]),
    ...(await deploymentFolders(catalogue, resolved)),
  ];
  const folders = [],
    realFolders = new Set();
  for (const folder of candidates.filter(Boolean)) {
    try {
      if (!(await fs.stat(folder)).isDirectory()) continue;
      const real = await fs.realpath(folder);
      if (realFolders.has(real) || [...realFolders].some((parent) => nested(parent, real))) continue;
      // Keep the project folder first; a broader external dependency supersedes
      // any narrower dependency already selected under it.
      for (let index = folders.length - 1; index > 0; index--) {
        const existing = await fs.realpath(folders[index]);
        if (nested(real, existing)) {
          realFolders.delete(existing);
          folders.splice(index, 1);
        }
      }
      realFolders.add(real);
      folders.push(folder);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const siteRoots = new Map(
    resolved.sites.map((site) => [
      site.name,
      editorPath(target, site.sourceSelection?.portal?.root ?? resolved.sourceRoot),
    ]),
  );
  const defaultSite = catalogue.settings.values.PAQVILO_SITE ?? catalogue.root.defaultSite ?? resolved.sites[0]?.name;
  const webRoot = siteRoots.get(defaultSite) ?? editorPath(target, resolved.sourceRoot),
    editorConfig = editorPath(target, configFile);
  const pathWarnings = editorPathWarnings(
    workspaceOnly,
    [...siteRoots.values()].find((root) => path.isAbsolute(root)) ?? webRoot,
    editorConfig,
  );
  const startupProfiles = catalogueStartupProfiles(catalogue);
  const portalSites = cataloguePortalSites(catalogue);
  const standalone = workspaceOnly ? { files: [], warnings: [] } : await standaloneProjectFiles(target);
  const projectBrowsers = await linkedProjectBrowsers(catalogue);
  const files = editorFiles({
    startupProfiles,
    standaloneProjects: standalone.files,
    standaloneBrowsers: standalone.browsers,
    projectBrowsers,
    defaultSite,
    name,
    sites: resolved.sites.map((site) => site.name),
    portalSites,
    browser: catalogue.settings.values.PAQVILO_BROWSER ?? catalogue.root.browser.channel,
    sourceRoot: webRoot,
    siteRoots,
    scripts: manifest.scripts ?? {},
    folders,
    config: editorConfig,
  });
  // Refuse unsafe output paths before updating any editor document.
  const outputs = Object.keys(files).filter((name) => !workspaceOnly || name.endsWith('.code-workspace'));
  for (const name of outputs) {
    await assertScaffoldPath(path.join(target, name));
    const alternate = name.endsWith('.json')
      ? name.replace(/\.json$/, '.generated.json')
      : name.replace(/\.code-workspace$/, '.generated.code-workspace');
    await assertScaffoldPath(path.join(target, alternate));
  }
  const created = [],
    updated = [],
    skipped = [],
    conflicts = [];
  for (const [name, body] of Object.entries(files)) {
    if (workspaceOnly && !name.endsWith('.code-workspace')) continue;
    const file = path.join(target, name);
    await assertScaffoldPath(file);
    let existing;
    try {
      existing = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (existing === body) {
      skipped.push(name);
      continue;
    }
    let destination = file;
    let destinationExists = existing !== undefined;
    if (existing !== undefined && !unedited(existing)) {
      destination = name.endsWith('.json')
        ? file.replace(/\.json$/, '.generated.json')
        : file.replace(/\.code-workspace$/, '.generated.code-workspace');
      conflicts.push({ file: name, generated: path.relative(target, destination).replaceAll('\\', '/') });
      await assertScaffoldPath(destination);
      let alternate;
      try {
        alternate = await fs.readFile(destination, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      destinationExists = alternate !== undefined;
      if (alternate !== undefined && !unedited(alternate)) {
        skipped.push(path.relative(target, destination).replaceAll('\\', '/'));
        continue;
      }
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, body, { flag: destinationExists ? 'w' : 'wx' });
    (destinationExists ? updated : created).push(path.relative(target, destination).replaceAll('\\', '/'));
  }
  return {
    schemaVersion: 1,
    ok: true,
    directory: target,
    created,
    updated,
    skipped,
    conflicts,
    pathWarnings: [...pathWarnings, ...standalone.warnings],
    scriptChanges: developmentScriptDrift({
      scripts: manifest.scripts ?? {},
      sites: resolved.sites.map((site) => site.name),
      portalSites,
      config: scriptConfig,
      startupProfiles,
      projectBrowsers: sharedProjectBrowsers(catalogue),
      defaultSite: catalogue.root.defaultSite,
      // A hand-written project keeps its own scripts: only commands that were generated are proposed for change.
    }).filter((change) => scaffolded || (!change.custom && change.action !== 'add')),
  };
}
function editorPathWarnings(workspaceOnly, webRoot, editorConfig) {
  const pathWarnings = [];
  if (!workspaceOnly) {
    for (const [file, field, value] of [
      ['.vscode/launch.json', 'configurations[].webRoot', webRoot],
      ['.vscode/tasks.json', 'tasks[].args --config', editorConfig],
    ]) {
      if (path.isAbsolute(value))
        pathWarnings.push({
          code: 'EDITOR_ABSOLUTE_PATH',
          file,
          field,
          requiresReview: true,
          action:
            'A path on another volume cannot use a relative workspace reference. The working absolute path is retained; review it before committing this editor file, or select paths on the project volume.',
        });
    }
  }
  return pathWarnings;
}
