import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import YAML from '../yaml-lazy.mjs';
import { catalogueRoot, layeredCatalogue, loadCatalogue, mergedCatalogueSite, sourceRootVariable } from '../config.mjs';
import { installedSchemaComment } from '../config-schema-comment.mjs';
import { assertScaffoldPath } from '../scaffold.mjs';
import {
  breakStaleLock,
  createHeld,
  lockHolder,
  lockOwnershipNote,
  lockVerdict,
  releaseHeld,
} from '../mirage-ownership.mjs';
import { GIT_HANG_GUARD_MS, GIT_MISSING_MESSAGE, gitAnswered, gitMissing } from '../git.mjs';
import { assertProcessFolder, keepPermissions, NO_LINKS, readLocalFile } from '../local-file.mjs';
import { detectFormat, portalSourceDir } from '../portal-model.mjs';
import {
  defaultedSetting,
  observedConfig,
  observedForProfile,
  readProjectLocal,
  resolveProjectConfig,
  projectOrigin,
  projectPort,
  PROJECT_ONLY_KEYS,
} from '../../mirage/lib/project-settings.mjs';
import { removedProjectKey } from '../../mirage/lib/removed-project-keys.mjs';
import { resolveDeploymentProfiles } from '../../mirage/lib/deployment-profiles.mjs';
import { observedDifferences, observedProfilesReport } from '../../mirage/lib/observed-profiles.mjs';
import { observedValue } from '../../mirage/lib/observed-settings.mjs';
import { PortalSourceCache } from '../../mirage/lib/portal-source-cache.mjs';
import { observedProfilesText } from '../../mirage/admin/observed-text.mjs';
import { detectSourceDialect } from '../../mirage/lib/source-dialect.mjs';
import { GENERAL_DEFAULTS, selectedBy } from '../../mirage/lib/platform-facts.mjs';
import { hasSolutionMetadata } from '../../mirage/lib/solution-schema.mjs';
import { isSolutionRoot, SOLUTION_ROOT_KINDS, solutionRootKind } from '../../mirage/solution-root-path.mjs';
import { linkedSettings, readPortalFacts } from '../../mirage/lib/linked-settings.mjs';
import { runtimeSettings } from '../../mirage/lib/runtime-config.mjs';
import { simulationSettings } from '../../mirage/lib/simulation-settings.mjs';
import { projectKeys } from '../../mirage/lib/config-keys.mjs';
import { docsLinks } from '../../mirage/lib/docs-links.mjs';
import { startedDigest, startedProject, startedSite } from '../../mirage/lib/started-configuration.mjs';
import { waitOutSharingHold } from '../../mirage/lib/record-file-lease.mjs';
import { undeclaredEnvironmentProfiles } from '../environment-profiles.mjs';
import { isWarning } from './quick.mjs';
import { renderTemplate } from './templates.mjs';
import { runtimeSources, setupSources, sourceChoiceEdit } from './source-profiles.mjs';
import { personalCopies } from './layers.mjs';
import {
  blankConfiguration,
  configDocument as document,
  editConfiguration,
  jsonText,
  setupError,
  withLineEndingsOf,
  withStyleOf,
} from './config-edit.mjs';

export { setupError } from './config-edit.mjs';

const run = promisify(execFile);
const LIMIT = 256 * 1024;
// Read synchronously: an awaited read at the top level costs every importer a turn of the event loop.
const docs = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const setupVersion = docs.version;
/** `{ key: { href, path, label } }`, pinned to the installed release tag (mirage/lib/docs-links.mjs). */
export const setupDocs = docsLinks(docs.version, docs.repository.url);
const LINKED = /^project:([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const exists = (file, kind = 'isFile') =>
  fs.stat(file).then(
    (stat) => stat[kind](),
    () => false,
  );
const packStatus = (pack) =>
  exists(pack.module).then((found) => ({ id: pack.id, module: pack.module, path: pack.module, exists: found }));
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// Only the row names are needed to distinguish a rename from copying values between catalogue layers.
const rowNames = (site) => ({
  profiles: Object.keys(site?.mirage?.deploymentProfiles?.profiles ?? {}),
  services: Object.keys(site?.mirage?.localServices ?? {}),
  environments: Object.keys(site?.environments ?? {}),
});
const PROJECT_KEYS = new Set([...PROJECT_ONLY_KEYS, ...projectKeys()]);
/** A linked file is shown and editable only when it is a Mirage project document: version 1 or 2 with project keys only. */
const projectDocument = (raw) =>
  plain(raw) && [1, 2].includes(raw.version) && Object.keys(raw).every((key) => PROJECT_KEYS.has(key));
/**
 * Settings as the structured status carries them: secrets become { kind } markers and connection settings
 * their key names. The verbatim YAML editor (layers.*.text) is the only place a secret reference appears.
 */
function redactSettings(mirage) {
  if (!plain(mirage)) return mirage;
  const result = { ...mirage };
  if (plain(mirage.secrets))
    result.secrets = Object.fromEntries(
      Object.entries(mirage.secrets).map(([name, entry]) => [
        name,
        { kind: entry?.source === 'protected' || entry?.protectedValue !== undefined ? 'protected' : 'variable' },
      ]),
    );
  if (plain(mirage.connections))
    result.connections = Object.fromEntries(
      Object.entries(mirage.connections).map(([id, entry]) => [
        id,
        plain(entry) && entry.settings !== undefined
          ? { ...entry, settings: plain(entry.settings) ? Object.keys(entry.settings) : [] }
          : entry,
      ]),
    );
  return result;
}
const redactDefaults = (defaults) =>
  plain(defaults)
    ? { ...defaults, ...(plain(defaults.mirage) ? { mirage: redactSettings(defaults.mirage) } : {}) }
    : defaults;

/** What one catalogue file says, for the setting editor of its layer: secrets as references only. */
function redactDocument(root) {
  const each = (map, change) => Object.fromEntries(Object.entries(map).map(([key, value]) => [key, change(value)]));
  return {
    ...root,
    ...(plain(root.defaults) ? { defaults: redactDefaults(root.defaults) } : {}),
    ...(plain(root.organizations) ? { organizations: each(root.organizations, redactSettings) } : {}),
    ...(plain(root.sites) ? { sites: each(root.sites, redactDefaults) } : {}),
  };
}
/** The settings of a project's local file, to name what it overrides; none when it cannot be read. */
function localValues(local) {
  if (!local) return {};
  try {
    return { localValues: redactSettings(document(local.source, 'Project configuration').raw) };
  } catch {
    return {};
  }
}

/** The section of /_setup/ that fixes a finding. */
function sectionOf(finding) {
  // A missing file is created in the project status strip; linked-project documents and the catalogue's mirage.project are
  // edited in the Settings file.
  if (finding.code === 'missing-config') return '#overview';
  if (
    finding.layer ||
    ['configuration', 'project-outside', 'project-invalid', 'missing-project'].includes(finding.code)
  )
    return '#advanced';
  if (finding.code === 'missing-pack') return '#packs';
  if (
    [
      'no-environments',
      'default-env',
      'placeholder-origin',
      'duplicate-origin',
      'ENVIRONMENT_PROFILE_UNDECLARED',
    ].includes(finding.code)
  )
    return '#environments';
  return '#portals';
}

const STAGES = [
  { id: 1, title: 'Project', anchor: '#overview', codes: ['missing-config', 'configuration'], required: true },
  { id: 2, title: 'What to run', anchor: '#runtime-configuration', codes: [], required: true },
  {
    id: 3,
    title: 'Exported files',
    anchor: '#portals',
    codes: [
      'no-sites',
      'default-site',
      'missing-source',
      'source-profile',
      'source-layout',
      'missing-solution',
      'solution-layout',
      'missing-project',
      'project-outside',
      'project-invalid',
    ],
    required: true,
  },
  // Shown in this order (the rail numbers them by position); ids are stable keys of settings-catalogue.mjs stages.
  {
    id: 5,
    title: 'Sample data',
    anchor: '#packs',
    codes: ['missing-pack'],
    configured: (mirages, snapshot) => packsOf(snapshot).length > 0,
  },
  {
    id: 4,
    title: 'Live environments',
    anchor: '#environments',
    codes: ['no-environments', 'default-env', 'placeholder-origin', 'duplicate-origin'],
  },
  {
    id: 6,
    title: 'Test people & sign-in',
    anchor: '#personas',
    codes: [],
    configured: (mirages) => mirages.some((item) => item.personaContexts || item.identityProvider),
  },
  {
    id: 8,
    title: 'Outside services',
    anchor: '#providers',
    codes: [],
    configured: (mirages) =>
      mirages.some((item) =>
        ['providers', 'connections', 'secrets', 'localServices', 'environmentVariables', 'connectorScripts'].some(
          (key) => item[key] && Object.keys(item[key]).length,
        ),
      ),
  },
  {
    id: 9,
    title: 'Web API access',
    anchor: '#identity',
    codes: [],
    configured: (mirages) => mirages.some((item) => item.dataverse?.enabled === true),
  },
  { id: 10, title: 'Start & check', anchor: '#guidance', codes: ['duplicate-port'], required: true },
];
const packsOf = (snapshot) => snapshot.packs ?? (snapshot.sites ?? []).flatMap((site) => site.packs ?? []);

function stageStatus(stage, { findings, snapshot, runtime, mirages, portal, created, pending }) {
  if (findings.length && stage.id === 4 && findings.every((code) => code === 'placeholder-origin')) return 'optional';
  if (findings.length) return pending();
  if (stage.id === 10) {
    if (!snapshot.ready) return 'blocked';
    return runtime?.restartRequired === false ? 'done' : pending();
  }
  if (stage.required || (stage.id === 4 && portal)) return created ? 'done' : pending();
  return created && stage.configured?.(mirages, snapshot) ? 'done' : 'optional';
}

function addPortalSiteFindings(store, site, add) {
  if (!site.sourceChoices?.rows.some((row) => row.active && row.error)) {
    if (!site.sourceStatus.exists) add('missing-source', 'Select an existing local export folder.');
    else if (!site.sourceStatus.format)
      add('source-layout', 'This folder is not a recognized portal export. Select the export inside the checkout.');
  }
  if (store.kind === 'catalogue' && !Object.keys(site.environments).length)
    add(
      'no-environments',
      'Add an environment for catalogue workflows. Local Mirage targets can use a loopback origin.',
    );
  if (site.defaultEnv && !site.environments[site.defaultEnv])
    add('default-env', 'Choose a default environment that exists.');
  for (const [env, setting] of Object.entries(site.environments))
    if (placeholder(setting.url))
      add(
        'placeholder-origin',
        `Live environment ${env} still has an example address. Only Lense uses it; the local preview runs without it.`,
      );
}

function addSiteResourceFindings(site, add) {
  for (const row of site.sourceChoices?.rows ?? [])
    if (row.error) add('source-profile', `${row.environment ?? site.id} · ${row.current}: ${row.error}`);
  for (const solution of site.solutions)
    if (!solution.exists)
      add(
        'missing-solution',
        solutionRootKind(solution.path) === 'unsupported'
          ? `Solution is not ${SOLUTION_ROOT_KINDS}: ${solution.path}`
          : `Solution folder does not exist: ${solution.path}`,
      );
    else if (solution.recognized === false)
      add(
        'solution-layout',
        `No Solution found in ${solution.path}. Choose the folder containing Other/Solution.xml, solutions/<name>/solution.yml or exported metadata.`,
      );
  for (const pack of site.packs ?? [])
    if (!pack.exists) add('missing-pack', `Pack module does not exist: ${pack.path}`);
}

function addSiteFindings(store, result) {
  const standalone = store.kind === 'project' && result.settings.runtime?.kind !== 'power-pages';
  if (!result.sites.length && !standalone)
    result.findings.push({ code: 'no-sites', message: 'Add a target and select its local sources.' });
  if (result.settings.defaultSite && !result.sites.some((site) => site.id === result.settings.defaultSite))
    result.findings.push({ code: 'default-site', message: 'Choose a default portal that exists.' });
  for (const site of result.sites) {
    const add = (code, message) => result.findings.push({ code, site: site.id, message });
    if ((site.runtime?.kind ?? 'power-pages') === 'power-pages') addPortalSiteFindings(store, site, add);
    addSiteResourceFindings(site, add);
  }
  if (standalone) addSiteResourceFindings(result, (code, message) => result.findings.push({ code, message }));
}

/** What Doctor warns about as well. A finding with the severity `warning` leaves the project ready. */
function addWarnings(result, catalogue) {
  for (const { id } of result.sites)
    for (const { code, severity, message } of undeclaredEnvironmentProfiles(catalogue, id))
      result.findings.push({ code, severity, site: id, message });
}

function addDuplicateFindings(result) {
  if (result.settings.portals !== 'all') return;
  const origins = new Map(),
    ports = new Map();
  for (const site of result.sites) {
    for (const [env, setting] of Object.entries(site.environments)) {
      const origin = new URL(setting.url).origin,
        label = `${site.id}@${env}`;
      if (origins.has(origin))
        result.findings.push({
          code: 'duplicate-origin',
          site: site.id,
          message: `${label} shares an origin with ${origins.get(origin)}. Choose distinct origins or selected development targets for Lense.`,
        });
      else origins.set(origin, label);
    }
    const port = site.projectPort ?? site.mirage.port;
    if (!Number.isInteger(port) || port <= 0) continue;
    if (ports.has(port))
      result.findings.push({
        code: 'duplicate-port',
        site: site.id,
        message: `Mirage port ${port} is also selected by ${ports.get(port)}. Choose distinct ports or 0 for free ports.`,
      });
    else ports.set(port, site.id);
  }
}

/** The settings of a template below the comments that an otherwise empty file already has. */
function templateText(store, input, before, file) {
  if (before.shared !== null && !blankConfiguration(before.shared))
    throw setupError('A template creates a new configuration; edit the existing file instead.', 409);
  const created = renderTemplate(store.kind, input.template, input.values);
  if (/\.json$/i.test(file)) return jsonText(created, before.shared);
  const comments = before.shared?.trim() ? before.shared.trimEnd() + '\n' : '';
  const schema = installedSchemaComment(store.kind, path.dirname(file));
  return withStyleOf(before.shared, comments + (schema ? `#${schema}\n` : '') + YAML.stringify(created));
}

/** The text a save writes, and the settings that change with it through a YAML anchor. */
function createSaveText(store, input, before, file, linkedSite, original) {
  if (input.template !== undefined) return { text: templateText(store, input, before, file), sharedChanges: [] };
  // JSON projects keep their original encoding.
  const json = (linkedSite || store.kind === 'project') && /\.json$/i.test(file);
  if (typeof input.text !== 'string')
    return editConfiguration(original, input.operations, {
      environmentShorthand: store.kind === 'catalogue' && !linkedSite,
      json,
    });
  if (json) return { text: jsonText(document(input.text, 'Project').raw, original), sharedChanges: [] };
  // A browser gives the text of its editor with plain line feeds, whatever the file has.
  const text = input.text.includes('\r') ? input.text : withStyleOf(original, input.text);
  return { text, sharedChanges: [] };
}

function assertSaveInput(input, linkedSite, localFile) {
  if (
    !input ||
    !(['shared', 'personal'].includes(input.layer) || linkedSite) ||
    (input.layer === 'personal' && !localFile)
  )
    throw setupError('Choose an available configuration layer.');
  if (typeof input.revision !== 'string') throw setupError('A configuration revision is required.');
  if (input.template !== undefined && (input.layer !== 'shared' || typeof input.template !== 'string'))
    throw setupError('A template creates the shared configuration.');
}

/** The locks of a save, in the order they are taken: the session's main file, then the file that is written. */
function saveLocks(main, file) {
  const locks = [main + '.setup.lock'];
  // Another session writes the same file under its own main file: two catalogues share the personal file of their
  // folder, and a project file is edited on its own and as a layer of a catalogue.
  if (path.relative(main, file) !== '') locks.push(file + '.setup.lock');
  return locks;
}

/** The ignore rules a save needs that `ignores` does not have. */
function missingIgnoreRules(ignores, directory, file, projectFile) {
  const lines = new Set(ignores.split(/\r?\n/).map((line) => line.trim()));
  const rules = [
    '.paqvilo/',
    '.env',
    'paqvilo.config.local.yml',
    '*.setup.lock',
    ...(projectFile ? [projectLocalRule(path.relative(directory, file))] : []),
  ]
    .filter((rule) => !lines.has(rule) && !lines.has('/' + rule))
    .map((rule) => '/' + rule);
  // The lock of a project file in a folder below: only a rule without a slash reaches it.
  if (path.relative(directory, path.dirname(file)) !== '' && !lines.has('*.setup.lock'))
    return [...rules.filter((rule) => rule !== '/*.setup.lock'), '*.setup.lock'];
  return rules;
}

/** A first save must not replace a file that appeared after validation. A link publishes the complete staged
 * file, including its permissions. On volumes without hard links, keep the checked rename used for updates. */
async function publishConfiguration(temporary, file, original) {
  const conflict = () => setupError('Configuration changed while saving. Reload before saving.', 409);
  if (original === null) {
    await assertScaffoldPath(file);
    try {
      return await fs.link(temporary, file);
    } catch (error) {
      if (error.code === 'EEXIST') throw conflict();
      if (!NO_LINKS.has(error.code)) throw error;
    }
  }
  // An editor may have changed the file while the replacement was prepared or between attempts.
  if ((await textFile(file)) !== original) throw conflict();
  await fs.rename(temporary, file);
}

/** The ignore rule for the local files of a project file, given relative to the ignore file. */
function projectLocalRule(file) {
  const name = file.slice(0, -path.extname(file).length).replaceAll(path.sep, '/');
  return name.replace(/[\\*?[\]]/g, String.raw`\$&`) + '.local.*';
}

const SAVE_LOCK_STALE_MS = 30_000;
const SAVING = { state: 'Configuration is being saved.', work: 'save', again: 'save again' };

// The save lock has the record and the rule of the Mirage ownership lock (lense/mirage-ownership.mjs): it is removed
// when its process has gone, and a live save holds it however long its work takes. A save does not wait, it answers
// busy at once, so the stale window decides only when the holder is checked, never whether a live holder is
// overridden: a lock older than the window has its live holder checked, and is removed when the number now names
// another program; the holder itself, or a start that cannot be read, keeps it. A lock without a record (its creator
// may still be writing it) is removed once older than the window. That age is this machine's wall clock less the
// file's modification time, which on a network share is the server's clock: a wrong server clock only moves the moment
// such a lock, which no process can be shown to hold, is removed. One remover at a time re-reads the lock first, so a
// lock another save has just created is never removed. A lock taken on another host (another operating system or
// machine sharing the folder) is never judged here and answers busy, naming that host.
// A preview operation takes the same lock while it begins (preview.mjs). With `checkHolderAtOnce` a live holder is
// checked whatever the age of its lock.
export async function openSetupLock(lockFile, options, { state, work, again } = SAVING) {
  if (await createHeld(lockFile, options)) return;
  const holder = await lockHolder(lockFile, options);
  const longHeld = (lock) => (options.checkHolderAtOnce && lock.pid !== null) || lock.ageMs > SAVE_LOCK_STALE_MS;
  const verdict = await lockVerdict(holder, longHeld(holder), options);
  if (holder.missing) {
    let refusal;
    const refused = (error) => {
      refusal = error;
    };
    if (await createHeld(lockFile, { ...options, refused })) return;
    if ((await lockHolder(lockFile, options)).missing)
      throw new Error(`Could not create ${lockFile}: the folder refuses new files. Make it writable and ${again}.`, {
        cause: refusal,
      });
  } else if (verdict === 'gone') {
    const breakerVerdict = (busy) => lockVerdict(busy, longHeld(busy), options);
    const broken = await breakStaleLock(lockFile, holder.key, { ...options, breakerVerdict });
    if (broken.removed && (await createHeld(lockFile, options))) return;
  }
  throw setupError(
    `${state}${lockOwnershipNote(verdict, holder)} Retry shortly; if no ${work} is running, remove ${lockFile}.`,
    409,
  );
}

/** Journey stages (docs/setup.md): done, next (the first open stage), blocked (open behind it) or optional. */
export function setupStages(snapshot, runtime = null) {
  const mirages =
    snapshot.kind === 'project'
      ? [
          {
            ...snapshot.settings?.mirage,
            simulation: snapshot.settings?.simulation,
            dataverse: snapshot.settings?.dataverse,
          },
        ]
      : (snapshot.sites ?? []).map((site) => site.effectiveMirage ?? site.mirage ?? {});
  const portal =
    snapshot.kind === 'catalogue' &&
    (snapshot.sites ?? []).some((site) => (site.runtime?.kind ?? 'power-pages') === 'power-pages');
  const created = snapshot.layers?.shared?.exists === true;
  let open = false;
  const pending = () => {
    const status = open ? 'blocked' : 'next';
    open = true;
    return status;
  };
  return STAGES.map((stage) => {
    const findings = [
      ...new Set((snapshot.findings ?? []).filter((item) => stage.codes.includes(item.code)).map((item) => item.code)),
    ];
    // An example live address matters to Lense only; the local preview runs without it.
    const status = stageStatus(stage, { findings, snapshot, runtime, mirages, portal, created, pending });
    return { id: stage.id, title: stage.title, status, findings, anchor: stage.anchor };
  });
}

async function textFile(file, root = path.dirname(file)) {
  await assertScaffoldPath(file);
  try {
    return await readLocalFile(file, { root, maxBytes: LIMIT, encoding: 'utf8' });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.message === 'Local file is not regular or exceeds its read limit')
      throw setupError('Configuration exceeds 256 KiB', 413);
    throw error;
  }
}
/**
 * The text of .env, which Setup only compares: as on the command line it may be a symbolic link, and one that leads
 * nowhere counts as missing.
 */
async function envText(file) {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
  if (!stat.isFile()) throw setupError(`${file} must be a regular file.`);
  if (stat.size > LIMIT) throw setupError(`${file} exceeds 256 KiB.`, 413);
  return readLocalFile(file, { maxBytes: LIMIT, encoding: 'utf8' });
}
/** The local file beside a project file; the error of one that cannot be read is kept for the page that shows it. */
async function projectLocal(file, root) {
  try {
    return { local: await readProjectLocal(file, (name) => textFile(name, root)) };
  } catch (error) {
    return { localError: error };
  }
}
const localText = ({ local, localError }) => local?.source ?? localError?.message ?? null;
/** The project that a document and its local file give together. */
function resolveStoredProject(raw, file, { local = null, localError } = {}, processEnv = process.env) {
  if (localError) throw localError;
  return resolveProjectConfig(raw, file, { checkSources: false, local, processEnv });
}
const configured = (text) => text !== null && !blankConfiguration(text);

const without = (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/** What Lense read from the site and the shared settings. The first environment is the default one. */
const launchedLense = ({ root }, site) => ({
  // The Mirage settings are compared as they resolve; the other settings left out belong to other sites or are resolved.
  site: without(site, 'mirage'),
  environmentOrder: Object.keys(site.environments),
  shared: without(root, 'sites', 'defaults', 'defaultSite', 'sourceRoot'),
});

// The setup page shows a folder's Git state within this deadline; a later answer is shown as a timeout.
const SOURCE_STATUS_GIT_DEADLINE_MS = 3000;
export async function sourceStatus(
  directory,
  {
    portal = false,
    selection,
    runGit = run,
    gitQueues = new Map(),
    gitDeadlineMs = SOURCE_STATUS_GIT_DEADLINE_MS,
  } = {},
) {
  const status = { path: directory, exists: false, format: null, git: null };
  if (!directory) return status;
  try {
    status.exists = portal ? (await fs.stat(directory)).isDirectory() : isSolutionRoot(directory);
  } catch {
    return status;
  }
  if (!status.exists) return status;
  if (portal) {
    status.exportPath = portalSourceDir(directory);
    status.layout = detectSourceDialect(directory);
    status.format = status.layout.imported ? detectFormat(status.exportPath) : null;
  }
  if (selection) {
    status.git = { branch: selection.branch, commit: selection.commit.slice(0, 12), changed: selection.dirty };
    status.gitState = 'ready';
    return status;
  }
  // Git runs in the folder of a Solution ZIP.
  const folder = (await fs.stat(directory)).isDirectory() ? directory : path.dirname(directory);
  return inspectGit(folder, status, { runGit, gitDeadlineMs, gitQueues });
}

async function inspectGit(directory, status, { runGit, gitDeadlineMs, gitQueues }) {
  const opts = {
    cwd: directory,
    windowsHide: true,
    timeout: gitDeadlineMs,
    maxBuffer: 1024 * 1024,
    // Git's message is read below to recognise a folder outside any repository; C keeps it the same in every locale.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
  };
  const git = (args) => runGit('git', ['-c', 'core.fsmonitor=false', ...args], opts);
  // A command Git did not answer is no statement about the folder.
  const failure = (error) => (error.killed || error.code === 'ETIMEDOUT' ? 'timeout' : 'unavailable');
  let repository, commit;
  try {
    assertProcessFolder(directory);
    repository = (await git(['rev-parse', '--show-toplevel'])).stdout.trim();
  } catch (error) {
    status.gitState =
      gitAnswered(error) && /not a git repository/i.test(error.stderr ?? '') ? 'not-checkout' : failure(error);
    return status;
  }
  try {
    commit = (await git(['rev-parse', '--verify', '--quiet', '--short', 'HEAD'])).stdout.trim();
  } catch (error) {
    // `--verify --quiet` exits with 1, and no message, when HEAD names no commit yet.
    status.gitState = error.code === 1 ? 'uncommitted' : failure(error);
    return status;
  }
  try {
    status.git = { branch: (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(), commit, changed: null };
  } catch (error) {
    status.gitState = failure(error);
    return status;
  }
  // Serialize expensive status calls sharing a checkout and scope each label to its folder.
  const previous = gitQueues.get(repository) ?? Promise.resolve();
  const changes = previous.catch(() => {}).then(() => git(['status', '--porcelain', '-uno', '--', '.']));
  gitQueues.set(repository, changes);
  try {
    status.git.changed = Boolean((await changes).stdout.trim());
    status.gitState = 'ready';
  } catch (error) {
    status.gitState = failure(error);
  }
  return status;
}
/** The observed settings that a start with the default deployment profile has. */
const startObserved = ({ observed, deploymentProfiles }) =>
  observedForProfile(observed, deploymentProfiles, deploymentProfiles?.default ?? null);
/**
 * The observed settings of each deployment profile for the page, which cannot import the runtime's text of them.
 * `changes` lists profiles whose observed settings change how the site answers. Compare them as the runtime does.
 * Without a readable portal, use the defaults of the data model we know (`selects`) and the general defaults.
 */
function siteObservedProfiles({ observed, deploymentProfiles }, selects = {}, facts = null) {
  const profile = deploymentProfiles?.default ?? null;
  const inForce = (id) => observedForProfile(observed, deploymentProfiles, id);
  const report = observedProfilesReport(observed, inForce(profile), profile);
  if (!report) return null;
  const site = inForce(null);
  const fallback = (name) => selects[name]?.value ?? observedValue(null, name);
  const changes = Object.keys(deploymentProfiles?.profiles ?? {}).filter((id) => {
    const values = inForce(id);
    if (facts) return facts.observedChanges(site, values).length > 0;
    return observedDifferences(site, values).some(
      (name) => !isDeepStrictEqual(site?.[name] ?? fallback(name), values?.[name] ?? fallback(name)),
    );
  });
  return { profile, text: observedProfilesText(report), changes };
}
/**
 * The data model of a website export as the importer reads it (mirage/lib/importer.mjs), its source (export, configured
 * or default), the model without a declaration, the observed defaults it selects, and the general `defaults` in force where
 * the model is only assumed. Null for a folder that is no website export. `declaredIn` is the linked project file when
 * that declares the model: a declaration of the catalogue then has no effect.
 */
function siteDataModel(status, settings, { declaredIn, layers } = {}) {
  if (!status.layout?.imported) return null;
  const { dataModel: declared = null } = settings.facts;
  const observed = startObserved(settings);
  const { dialect } = status.layout;
  const recorded = ['enhanced-solution', 'enhanced-yaml'].includes(dialect);
  const assumed = dialect === 'standard-yaml' ? 'standard' : 'enhanced';
  const value = recorded ? 'enhanced' : (declared ?? assumed);
  let source = 'default';
  if (recorded) source = 'export';
  else if (declared) source = 'configured';
  const withObserved = (entries) =>
    Object.fromEntries(
      entries.map(([setting, row]) => [setting, { value: row, observed: observed?.[setting] ?? null }]),
    );
  const known = source !== 'default';
  const selected = Object.entries(selectedBy('dataModel', known ? value : null));
  const selects = withObserved(selected.map(([setting, row]) => [setting, row.value]));
  const defaults = known ? {} : withObserved(Object.entries(GENERAL_DEFAULTS));
  return {
    value,
    source,
    declared,
    assumed,
    selects,
    defaults,
    ...(declaredIn && { declaredIn }),
    ...(layers && { layers }),
  };
}
/**
 * For the shared and the personal file of a catalogue: whether the site states its data model there, and the value that it
 * takes from below once that file says nothing about it.
 */
function dataModelLayers(id, shared, personal) {
  const key = 'dataModel';
  const states = ({ sites }) => Object.hasOwn(sites?.[id]?.mirage ?? {}, key);
  const silent = (layer) => {
    if (!states(layer)) return layer;
    const site = layer.sites[id];
    return { ...layer, sites: { ...layer.sites, [id]: { ...site, mirage: without(site.mirage, key) } } };
  };
  const inherited = (base, local) => {
    const root = layeredCatalogue(base, local);
    return mergedCatalogueSite(id, root.sites[id], root).mirage?.[key] ?? null;
  };
  return {
    shared: { states: states(shared), inherited: inherited(silent(shared), silent(personal)) },
    personal: { states: states(personal), inherited: inherited(shared, silent(personal)) },
  };
}
/** The deployment profile of a start, unless one of its files is a module: Setup runs no code of the project. */
const dataOnlyPin = ({ deploymentProfiles }) => {
  const active = deploymentProfiles?.profiles?.[deploymentProfiles.default];
  return [active?.pages ?? []].flat().some((file) => /\.mjs$/i.test(file)) ? { profile: null } : null;
};
const placeholder = (value) => {
  try {
    return /(?:^|\.)example\.test$/.test(new URL(value).hostname);
  } catch {
    return true;
  }
};

// Site IDs in a revision use UTF-16 code unit order, independent of the host locale.
function compareSiteIds(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Fixed configuration destinations. No arbitrary filesystem read/write endpoint. */
export class SetupStore {
  constructor({ directory = process.cwd(), config, project, processEnv = process.env, runGit = run, lock = {} } = {}) {
    this.runGit = runGit;
    // The website exports read for their platform facts, by folder: a later snapshot reads only what changed.
    this.portalSources = new Map();
    // How the save lock reads other processes and reports a lock it could not remove (see openSetupLock).
    this.lock = { warn: (message) => console.error(message), ...lock };
    this.kind = config || !project ? 'catalogue' : 'project';
    this.file = path.resolve(directory, config ?? project ?? 'paqvilo.config.yml');
    this.directory = path.dirname(this.file);
    this.localFile = this.kind === 'catalogue' ? path.join(this.directory, 'paqvilo.config.local.yml') : null;
    if (this.localFile === this.file)
      throw setupError('Select the shared catalogue with --config; personal settings are a separate layer.');
    this.processEnv = processEnv;
  }
  /* NOSONAR: preserve linked-project read and refusal ordering */ async files() {
    const shared = await textFile(this.file);
    const personal = this.localFile ? await textFile(this.localFile) : null;
    const own = this.kind === 'project' ? await projectLocal(this.file) : {};
    // Hash .env for conflicts only. Its content never leaves the store.
    const envFile = path.join(this.directory, '.env');
    const env = this.kind === 'catalogue' ? await envText(envFile) : null;
    const ignores = await textFile(path.join(this.directory, '.gitignore'));
    // Linked project files (sites.<id>.mirage.project) are layers of the same session and revision.
    // Only files inside the catalogue folder, outside .paqvilo/, that are project documents become layers;
    // any other linked file is refused with a finding and its text never leaves the store.
    const projects = {},
      refused = {};
    for (const [site, file] of Object.entries(this.linkedProjects(shared, personal))) {
      const relative = path.relative(this.directory, file);
      if (
        !relative ||
        relative === '..' ||
        relative.startsWith('..' + path.sep) ||
        path.isAbsolute(relative) ||
        relative.split(/[\\/]/).some((part) => part.toLowerCase() === '.paqvilo')
      ) {
        refused[site] = { file, code: 'project-outside' };
        continue;
      }
      let text;
      try {
        text = await textFile(file, this.directory);
      } catch (error) {
        refused[site] = {
          file,
          code: /outside|symbolic/i.test(error.message) ? 'project-outside' : 'project-invalid',
          reason: error.message,
        };
        continue;
      }
      let raw = null;
      if (text !== null)
        try {
          raw = document(text, 'Project configuration').raw;
        } catch {
          raw = null;
        }
      if (text !== null && !projectDocument(raw)) {
        refused[site] = {
          file,
          code: 'project-invalid',
          reason: raw && !raw.version ? 'version is missing' : undefined,
          removedKey: removedProjectKey(raw, path.basename(file)),
        };
        continue;
      }
      projects[site] = { file, text, raw, ...(await projectLocal(file, this.directory)) };
    }
    const linked = Object.keys(projects)
      .sort(compareSiteIds)
      .map((site) => [site, projects[site].file, projects[site].text, localText(projects[site])]);
    const refusals = Object.keys(refused)
      .sort(compareSiteIds)
      .map((site) => [site, refused[site].file, refused[site].code]);
    const revision = createHash('sha256')
      .update(JSON.stringify([shared, personal, env, ignores, localText(own), ...linked, ...refusals]))
      .digest('hex');
    return { shared, personal, own, projects, refused, revision };
  }
  /** Resolved `mirage.project` file of each catalogue site (a site value wins over defaults; null clears). */
  linkedProjects(shared, personal) {
    if (this.kind !== 'catalogue' || shared === null) return {};
    let root;
    try {
      root = catalogueRoot(
        document(shared, 'Shared configuration').raw,
        document(personal, 'Personal configuration').raw,
      );
    } catch {
      return {};
    }
    const result = {};
    for (const [site, value] of Object.entries(root.sites ?? {})) {
      const project =
        value?.mirage && Object.hasOwn(value.mirage, 'project') ? value.mirage.project : root.defaults?.mirage?.project;
      // Only YAML or JSON project files become editable layers.
      if (typeof project === 'string' && /\.(?:ya?ml|json)$/i.test(project.trim()))
        result[site] = path.resolve(this.directory, project.trim());
    }
    return result;
  }
  /**
   * Digest of what a running preview loaded from this configuration (startedSite): every setting of the target as it acts,
   * its sources, reference origin, port, state file and startup preset. Only settings of the start command itself are left
   * out. Edits elsewhere (.gitignore, comments, other sites) leave it unchanged. A Lense runtime also loaded the site and
   * the shared settings of the catalogue.
   */
  async runtimeIdentity(siteId = null, product = 'Mirage', runtime = {}) {
    const files = await this.files();
    if (!configured(files.shared)) return null;
    if (this.kind === 'project') {
      const project = await this.validate(files.shared, null, files.own);
      return startedDigest(startedProject(project));
    }
    const catalogue = loadCatalogue({ config: this.file, repo: runtime?.explicitRepo }, this.processEnv);
    let id = Object.keys(catalogue.sites)[0];
    if (siteId && catalogue.sites[siteId]) id = siteId;
    else if (catalogue.root.defaultSite && catalogue.sites[catalogue.root.defaultSite]) id = catalogue.root.defaultSite;
    if (!catalogue.sites[id]) return null;
    const linked = files.projects[id]?.text
      ? await resolveStoredProject(
          document(files.projects[id].text, 'Project configuration').raw,
          files.projects[id].file,
          files.projects[id],
          this.processEnv,
        )
      : null;
    return startedDigest({
      ...startedSite(catalogue, id, { project: linked, selection: runtime }),
      ...(product === 'Lense' ? { lense: launchedLense(catalogue, runtimeSources(catalogue, id, runtime).site) } : {}),
    });
  }
  /** The deployment profiles that a start of the site reads, or undefined while a linked project cannot be read for them. */
  async startProfiles(sourceDir, mirage, linked) {
    const declared = mirage.deploymentProfiles && resolveDeploymentProfiles(mirage.deploymentProfiles, this.directory);
    if (!mirage.project) return declared ?? {};
    if (!linked?.raw) return declared;
    const project = await resolveStoredProject(linked.raw, linked.file, linked, this.processEnv).catch(() => null);
    if (!project) return declared;
    const catalogue = { ...mirage, deploymentProfiles: declared };
    const settings = linkedSettings({ project, catalogue, sourceDir });
    // The values of the project file replace those of the catalogue.
    return settings.observedSource === 'project' ? undefined : settings.deploymentProfiles;
  }
  async validate(shared, personal, own, projects = {}) {
    const base = document(shared, 'Shared configuration').raw;
    if (this.kind === 'project') return resolveStoredProject(base, this.file, own, this.processEnv);
    // Validate both the shared document and the effective merge. Overrides cannot hide schema errors.
    catalogueRoot(base);
    const root = catalogueRoot(base, document(personal, 'Personal configuration').raw);
    let catalogue;
    for (const [name, site] of Object.entries(root.sites ?? {})) {
      const { mirage } = mergedCatalogueSite(name, site, root, this.directory);
      if (!mirage?.observed) continue;
      // Enter a linked project at the same portal as a start, including edits to either layer still awaiting save.
      if (mirage.project && projects[name]?.raw)
        catalogue ??= loadCatalogue({ config: this.file }, this.processEnv, (file) => {
          if (file === this.file) return shared;
          if (file === this.localFile) return personal ?? '{}';
        });
      const deploymentProfiles = await this.startProfiles(catalogue?.sites[name]?.sourceDir, mirage, projects[name]);
      observedConfig(mirage.observed, `sites.${name}.mirage.observed`, { deploymentProfiles });
    }
    observedConfig(root.defaults?.mirage?.observed, 'defaults.mirage.observed', { complete: false });
    return root;
  }
  /**
   * What the page says about the settings that a start of one website has (linkedSettings): its data model, the values of
   * each deployment profile, the other platform facts with their sources, and the declarations that the export contradicts.
   */
  async startSettings(settings, sourceStatus, stated) {
    const dataModel = siteDataModel(sourceStatus, settings, stated);
    const known = (facts) => ({
      dataModel,
      observedProfiles: siteObservedProfiles(settings, dataModel?.selects, facts),
    });
    if (!dataModel) return known();
    const { sourceDir } = settings;
    if (!this.portalSources.has(sourceDir)) this.portalSources.set(sourceDir, new PortalSourceCache());
    const sourceCache = this.portalSources.get(sourceDir);
    const pin = dataOnlyPin(settings);
    const facts = await readPortalFacts(settings, { sourceCache, pin });
    if (!facts) return known();
    const shown = ({ value, source }) => ({ value, source });
    const { authorizationModel, bootstrapVersion } = facts.platformFacts;
    return {
      ...known(facts),
      facts: {
        authorizationModel: shown(authorizationModel),
        bootstrapVersion: shown(bootstrapVersion),
        // The profile of a start, where the facts were read without its module.
        ...(pin ? { withoutProfile: settings.deploymentProfiles.default } : {}),
      },
      ignoredFacts: facts.ignored.map(({ message }) => message),
    };
  }
  /* NOSONAR: preserve snapshot inspection and callback timing */ async snapshot() {
    const gitQueues = new Map();
    // Portal and Solution status can carry different Git selections. Only the filesystem layout is shared.
    const solutionChecks = new Map();
    // The resolved settings and the website folder of each catalogue site.
    const sources = new Map();
    const inspectSource = async (directory, options = {}) => {
      const status = await sourceStatus(directory, { ...options, gitQueues });
      if (!options.portal && status.exists) {
        if (!solutionChecks.has(directory)) solutionChecks.set(directory, hasSolutionMetadata(directory));
        status.recognized = await solutionChecks.get(directory);
      }
      return status;
    };
    const files = await this.files();
    const result = {
      schemaVersion: 1,
      kind: this.kind,
      directory: this.directory,
      version: docs.version,
      docs: setupDocs,
      revision: files.revision,
      ready: false,
      layers: {
        shared: {
          file: this.file,
          // A file with comments only has no settings yet: the page offers to create them.
          exists: configured(files.shared),
          text: files.shared ?? '',
          ...(files.own.local ? { localFile: files.own.local.file } : {}),
        },
        ...(this.localFile
          ? { personal: { file: this.localFile, exists: files.personal !== null, text: files.personal ?? '' } }
          : {}),
        // values: the parsed linked document with secrets reduced to references, for the setting editor.
        ...Object.fromEntries(
          Object.entries(files.projects).map(([site, item]) => [
            `project:${site}`,
            {
              file: item.file,
              exists: item.text !== null,
              text: item.text ?? '',
              ...(item.local ? { localFile: item.local.file } : {}),
              ...localValues(item.local),
              site,
              values: redactSettings(item.raw ?? {}),
            },
          ]),
        ),
      },
      sites: [],
      findings: [],
      settings: {},
    };
    if (!configured(files.shared))
      result.findings.push({
        code: 'missing-config',
        section: '#overview',
        message:
          this.kind === 'project'
            ? 'Create the project file above: choose what to run, then Create project file.'
            : 'Create the settings file above: choose what to run, then Create settings file.',
      });
    try {
      if (!configured(files.shared)) return result;
      const valid = await this.validate(files.shared, files.personal, files.own, files.projects);
      let catalogue;
      if (this.kind === 'project') {
        const authored = document(result.layers.shared.text, 'Project configuration').raw;
        result.layers.shared.values = redactSettings(authored);
        Object.assign(result.layers.shared, localValues(files.own.local));
        result.settings = {
          defaultSite: valid.defaultPortal,
          sourceRoot: this.directory,
          runtime: valid.runtime,
          simulation: defaultedSetting(valid, 'simulation'),
          modelDriven: defaultedSetting(valid, 'modelDriven'),
          dataverse: defaultedSetting(valid, 'dataverse'),
          solutions: valid.solutions.map((item) => ({ id: item.id, path: item.sourcePath })),
          solutionEntries: authored.solutions ?? [],
          dataPackEntries: authored.dataPacks ?? authored.presets ?? [],
          dataPacks: valid.dataPacks,
          solutionRoots: valid.solutionRoots,
          mirage: redactSettings(
            Object.fromEntries(
              projectKeys()
                .filter((key) => valid[key] !== undefined)
                .map((key) => [key, valid[key]]),
            ),
          ),
          lcid: authored.lcid,
          watch: authored.watch,
          stateDirectory: authored.stateDirectory ?? authored.state_directory,
          references: authored.references ?? authored.referenceEnvironments,
          presets: authored.presets,
          portals: authored.portals,
        };
        result.solutions = await Promise.all(valid.solutionRoots.map((folder) => inspectSource(folder)));
        const packs = (result.packs = await Promise.all(valid.dataPacks.map(packStatus)));
        result.sites = await Promise.all(
          valid.portals.map(async (site) => {
            const origin = projectOrigin(valid, site);
            const sourceStatus = await inspectSource(site.sourceDir, { portal: true });
            return {
              id: site.id,
              source: site.sourcePath,
              packs,
              sourceStatus,
              ...(await this.startSettings(
                linkedSettings({ project: valid, sourceDir: site.sourceDir, at: site }),
                sourceStatus,
              )),
              environments: origin ? { reference: { url: origin } } : {},
              runtime: valid.runtime,
              mirage: {
                runtime: valid.runtime,
                simulation: defaultedSetting(valid, 'simulation'),
                modelDriven: defaultedSetting(valid, 'modelDriven'),
                dataverse: defaultedSetting(valid, 'dataverse'),
                solutionRoots: site.solutionRoots,
                dataPacks: valid.dataPacks,
              },
              solutions: await Promise.all(site.solutionRoots.map((folder) => inspectSource(folder))),
            };
          }),
        );
      } else {
        catalogue = loadCatalogue({ config: this.file }, this.processEnv);
        // Each file as it is written: nothing of the personal file or the environment counts as shared.
        const shared = document(files.shared, 'Shared configuration').raw;
        const personal = document(files.personal, 'Personal configuration').raw;
        result.layers.shared.values = redactDocument(shared);
        result.layers.personal.values = redactDocument(personal);
        const { values, origin } = catalogue.settings;
        const rootVariable = sourceRootVariable(catalogue.settings);
        result.settings = {
          sourceRoot: catalogue.root.sourceRoot ?? '.',
          resolvedSourceRoot: catalogue.sourceRoot,
          defaultSite: catalogue.root.defaultSite ?? '',
          browser: catalogue.root.browser,
          portals: catalogue.root.portals,
          liveReload: catalogue.root.liveReload,
          panel: catalogue.root.panel,
          includeCaution: catalogue.root.includeCaution,
          agent: catalogue.root.agent ?? {},
          editor: catalogue.root.editor,
          sourceMaps: catalogue.root.sourceMaps,
          defaults: redactDefaults(catalogue.root.defaults ?? {}),
          solutionRoots: catalogue.root.defaults?.mirage?.solutionRoots ?? [],
          runtime: runtimeSettings(catalogue.root.defaults?.mirage?.runtime),
          simulation: simulationSettings(catalogue.root.defaults?.mirage?.simulation),
          dataverse: catalogue.root.defaults?.mirage?.dataverse ?? {},
          modelDriven: catalogue.root.defaults?.mirage?.modelDriven ?? {},
          effective: Object.fromEntries(
            ['PAQVILO_SITE', 'PAQVILO_ENV', 'PAQVILO_BROWSER', rootVariable, 'PAQVILO_SCOPE', 'PAQVILO_BASELINE']
              .filter((key) => values[key])
              .map((key) => [key, { value: values[key], origin: origin[key] }]),
          ),
          provenance: catalogue.provenance,
        };
        result.sites = await Promise.all(
          Object.entries(catalogue.sites).map(async ([id, site]) => {
            const { mirage, sourceDir, sourceSelection, sourceChoices } = await setupSources(
              catalogue,
              id,
              personal.sites?.[id],
              shared.sites?.[id],
            );
            const layers = dataModelLayers(id, shared, personal);
            sources.set(id, { catalogue: mirage, sourceDir, layers });
            // `mirage` stays the site mapping merged over defaults.mirage (the current form values); `authoredMirage`
            // is the site's own mapping and `inherited` marks keys that only defaults.mirage sets (form placeholders).
            const authored = catalogue.root.sites?.[id]?.mirage ?? {};
            const inherited = Object.fromEntries(
              Object.keys(catalogue.root.defaults?.mirage ?? {})
                .filter((key) => !Object.hasOwn(authored, key))
                .map((key) => [key, true]),
            );
            const own = catalogue.root.sites?.[id] ?? {};
            const organization = Object.entries(catalogue.root.organizations ?? {}).find(([, item]) =>
              item.portals.includes(id),
            )?.[0];
            const sourceStatus = await inspectSource(sourceDir, { portal: true, selection: sourceSelection?.portal });
            return {
              id,
              source: site.source ?? '',
              defaultEnv: site.defaultEnv ?? '',
              environments: site.environments,
              startPath: site.startPath,
              scope: site.scope,
              routes: site.routes,
              webFiles: own.webFiles,
              inline: own.inline,
              markup: own.markup,
              ...(organization ? { organization } : {}),
              mirage: redactSettings(site.mirage ?? {}),
              authoredMirage: redactSettings(authored),
              rowNames: {
                shared: rowNames(shared.sites?.[id]),
                personal: rowNames(personal.sites?.[id]),
                overrides: Object.keys(site.environments).filter((name) =>
                  Object.hasOwn(values, `PAQVILO_${id}_ENV_${name}`.toUpperCase().replaceAll('-', '_')),
                ),
              },
              personalStartup: ['preset', 'presetMode', 'presetConfiguration'].filter((key) =>
                Object.hasOwn(personal.sites?.[id]?.mirage ?? {}, key),
              ),
              inherited,
              runtime: mirage.runtime ?? runtimeSettings(),
              effectiveMirage: redactSettings(mirage),
              ...(sourceChoices ? { sourceChoices } : {}),
              sourceStatus,
              ...(await this.startSettings(linkedSettings({ catalogue: mirage, sourceDir }), sourceStatus, { layers })),
              solutions: await Promise.all(
                mirage.solutionRoots.map((folder) => inspectSource(folder, { selection: sourceSelection?.solutions })),
              ),
              packs: await Promise.all(mirage.dataPacks.map(packStatus)),
            };
          }),
        );
      }
      addSiteFindings(this, result);

      for (const [site, linked] of Object.entries(files.projects)) {
        const add = (code, message) => result.findings.push({ code, site, layer: `project:${site}`, message });
        if (linked.text === null) {
          add('missing-project', `Project file does not exist: ${linked.file}`);
          continue;
        }
        try {
          const project = await resolveStoredProject(
            document(linked.text, 'Project configuration').raw,
            linked.file,
            linked,
            this.processEnv,
          );
          const row = result.sites.find((item) => item.id === site);
          if (row?.sourceStatus && sources.has(site)) {
            // A start enters the project: what the page says about the settings has to be true for it.
            const { layers, ...own } = sources.get(site);
            const settings = linkedSettings({ project, ...own });
            const isOwn = settings.sourceDir === own.sourceDir;
            const status = isOwn ? row.sourceStatus : await inspectSource(settings.sourceDir, { portal: true });
            const declaredIn = settings.portal?.dataModel ? path.basename(linked.file) : undefined;
            if (settings.portal) Object.assign(row, await this.startSettings(settings, status, { declaredIn, layers }));
          }
          const port = projectPort(project, row?.mirage?.port);
          if (row && port != null) row.projectPort = port;
          const solutions = await Promise.all(project.solutions.map((solution) => inspectSource(solution.root)));
          addSiteResourceFindings({ solutions }, add);
          for (const pack of project.dataPacks)
            if (!(await exists(pack.module))) add('missing-pack', `Pack module does not exist: ${pack.module}`);
        } catch (error) {
          add('configuration', `${path.basename(linked.file)}: ${error.message}`);
        }
      }
      for (const [site, item] of Object.entries(files.refused)) {
        let message;
        if (item.code === 'project-outside')
          message = `Linked project file ${item.file} must be inside the catalogue folder and outside .paqvilo/. Setup neither shows nor edits it; change sites.${site}.mirage.project.`;
        else if (item.removedKey) message = `${item.removedKey} Setup neither shows nor edits the file until then.`;
        else {
          const reason = item.reason ? ` (${item.reason})` : '';
          message = `${path.basename(item.file)} is not a Mirage project document (version 1 or 2 with project keys only)${reason}. Setup neither shows nor edits it; change sites.${site}.mirage.project or repair the file outside setup.`;
        }
        result.findings.push({ code: item.code, site, message });
      }

      addDuplicateFindings(result);
      if (catalogue) addWarnings(result, catalogue);
    } catch (error) {
      result.findings.push({ code: 'configuration', message: error.message });
    }
    for (const finding of result.findings) finding.section = sectionOf(finding, this.kind); // NOSONAR: extra argument kept as originally written
    result.ready = configured(files.shared) && result.findings.every(isWarning);
    return result;
  }
  /**
   * The personal settings that reach the shared document `file`: the file that holds them, the settings, and the shared
   * settings of a catalogue that reach the same place.
   */
  async personalSettings(before, file, raw, linkedSite) {
    const read = (text) => (text ? document(text, 'Personal configuration').raw : {});
    if (this.kind === 'catalogue' && !linkedSite) return [[this.localFile, read(before.personal)]];
    const local = linkedSite ? before.projects[linkedSite]?.local : before.own.local;
    const found = local ? [[local.file, read(local.source)]] : [];
    // A project that extends a catalogue also shows what that catalogue's personal file sets for the site.
    const catalogue = raw.extends;
    if (typeof catalogue !== 'string') return found;
    const personalFile = path.join(
      path.dirname(path.resolve(path.dirname(file), catalogue)),
      'paqvilo.config.local.yml',
    );
    const reaching = (catalogueRaw) =>
      [
        catalogueRaw.defaults,
        ...(raw.site ? [catalogueRaw.sites?.[raw.site]] : Object.values(catalogueRaw.sites ?? {})),
      ]
        // A project file calls the Solution folders `solutions`.
        .flatMap((site) => (site?.mirage ? [{ ...site.mirage, solutions: site.mirage.solutionRoots }] : []));
    const folder = path.dirname(personalFile);
    // A catalogue that cannot be read has its own finding; here it only knows no shared value.
    const shared = await textFile(path.resolve(path.dirname(file), catalogue))
      .then(read)
      .catch(() => ({}));
    const known = reaching(shared).map((value) => ({ value, folder }));
    for (const value of reaching(read(await textFile(personalFile)))) found.push([personalFile, value, known]);
    return found;
  }
  /** Refuses a guided edit of a shared file that would write a value of a personal file into it. */
  async keepPersonalOut(operations, before, file, original, text, linkedSite) {
    const parse = (value) => (value ? document(value, 'Configuration').raw : {});
    const folder = path.dirname(file);
    const [old, after] = [parse(original), parse(text)].map((value) => ({ value, folder }));
    for (const [source, value, known] of await this.personalSettings(before, file, after.value, linkedSite)) {
      const personal = { value, folder: path.dirname(source) };
      const [copy] = personalCopies({ before: old, after, personal, known, operations });
      if (copy)
        throw setupError(
          `${copy} would copy a value of your personal file ${path.basename(source)} into ${path.basename(file)}, which the team shares. Save it under personal instead, or change ${path.basename(file)} in the Settings file.`,
        );
    }
  }
  /* NOSONAR: preserve configuration validation, revision and atomic-rename await ordering */ async save(input) {
    const linkedSite = typeof input?.layer === 'string' ? LINKED.exec(input.layer)?.[1] : undefined;
    assertSaveInput(input, linkedSite, this.localFile);
    let file;
    if (linkedSite) file = (await this.files()).projects[linkedSite]?.file;
    else if (input.layer === 'shared') file = this.file;
    else file = this.localFile;
    if (!file) throw setupError('Choose an available configuration layer.');
    const layerText = (files) => (linkedSite ? (files.projects[linkedSite]?.text ?? null) : files[input.layer]);
    const projectFile = linkedSite || this.kind === 'project';
    await assertScaffoldPath(file);
    const ignoreFile = path.join(this.directory, '.gitignore');
    await assertScaffoldPath(ignoreFile);
    if (input.sourceChoice !== undefined) {
      if ((await this.files()).revision !== input.revision)
        throw setupError('Configuration changed outside this page. Reload before saving.', 409);
      input = { ...input, operations: [await sourceChoiceEdit(this, input)] };
    }
    await fs.mkdir(this.directory, { recursive: true });
    if (linkedSite) await fs.mkdir(path.dirname(file), { recursive: true });
    // Whether Git tracks the file depends on the index, not on the configuration the lock guards, so it is asked
    // before the lock is taken and a slow Git never holds the lock.
    if (input.layer === 'personal') {
      assertProcessFolder(this.directory);
      // Exit 0: tracked; 1: not tracked; 128: no repository. Without an answer from Git the save cannot be safe.
      const tracked = await this.runGit('git', ['ls-files', '--error-unmatch', '--', path.basename(file)], {
        cwd: this.directory,
        windowsHide: true,
        timeout: GIT_HANG_GUARD_MS,
      }).then(
        () => true,
        (error) => {
          if (gitAnswered(error)) return false;
          if (gitMissing(error)) throw setupError(GIT_MISSING_MESSAGE, 503);
          throw setupError(
            `Git did not answer whether the personal configuration is tracked (${error.code ?? error.signal}). Retry the save.`,
            503,
          );
        },
      );
      if (tracked)
        throw setupError(
          'Personal configuration is already tracked by Git. Untrack it before saving private overrides.',
        );
    }
    const locks = saveLocks(this.file, file),
      held = [];
    for (const lockFile of locks) await assertScaffoldPath(lockFile);
    let temporary, sharedChanges;
    try {
      for (const lockFile of locks) {
        await openSetupLock(lockFile, this.lock);
        held.push(lockFile);
      }
      const before = await this.files();
      if (before.revision !== input.revision)
        throw setupError('Configuration changed outside this page. Reload before saving.', 409);
      if (linkedSite && before.projects[linkedSite]?.file !== file)
        throw setupError('Configuration changed outside this page. Reload before saving.', 409);
      const original = layerText(before);
      const created = createSaveText(this, input, before, file, linkedSite, original);
      const { text } = created;
      ({ sharedChanges } = created);
      if (input.operations && input.layer !== 'personal')
        await this.keepPersonalOut(input.operations, before, file, original, text, linkedSite);
      if (Buffer.byteLength(text) > LIMIT) throw setupError('Configuration exceeds 256 KiB', 413);

      if (linkedSite) {
        const raw = document(text, 'Project configuration').raw;
        await resolveStoredProject(raw, file, before.projects[linkedSite], this.processEnv);
        if (!projectDocument(raw))
          throw setupError('A linked project file holds version 1 or 2 and project keys only.');
      } else {
        await this.validate(
          input.layer === 'shared' ? text : before.shared,
          input.layer === 'personal' ? text : before.personal,
          before.own,
          before.projects,
        );
      }

      if ((await this.files()).revision !== before.revision)
        throw setupError('Configuration changed while saving. Reload before saving.', 409);
      temporary = file + '.' + randomUUID() + '.tmp';
      const existing = await fs.stat(file).catch(() => null);
      // A new shared file gets the ordinary permissions; the personal file is for its owner only.
      const mode = existing || input.layer === 'personal' ? 0o600 : 0o666;
      await fs.writeFile(temporary, text, { flag: 'wx', mode });
      await keepPermissions(temporary, existing, input.layer === 'personal');
      await assertScaffoldPath(file);
      // Make personal files and future local runtime state safe in a newly configured folder.

      const ignores = (await textFile(ignoreFile)) ?? '';
      const rules = missingIgnoreRules(ignores, this.directory, file, projectFile);
      if (rules.length)
        await fs.appendFile(
          ignoreFile,
          withLineEndingsOf(ignores, `\n# Paqvilo local settings and state\n${rules.join('\n')}\n`),
        );

      await waitOutSharingHold(file, () => publishConfiguration(temporary, file, original));
    } finally {
      if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
      for (const lockFile of held.toReversed()) await releaseHeld(lockFile, this.lock.warn);
    }
    return { ...(await this.snapshot()), ...(sharedChanges.length ? { sharedChanges } : {}) };
  }
}
