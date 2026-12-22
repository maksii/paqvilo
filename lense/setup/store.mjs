import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import YAML from 'yaml';
import { catalogueRoot, loadCatalogue, sourceRootVariable } from '../config.mjs';
import { installedSchemaComment } from '../config-schema-comment.mjs';
import { assertScaffoldPath } from '../scaffold.mjs';
import {
  breakStaleLock,
  createHeld,
  lockHolder,
  lockOwnershipNote,
  lockVerdict,
  releaseHeld,
} from '../commands/mirage.mjs';
import { GIT_HANG_GUARD_MS, GIT_MISSING_MESSAGE, gitAnswered, gitMissing } from '../git.mjs';
import { readLocalFile } from '../local-file.mjs';
import { detectFormat, portalSourceDir } from '../portal-model.mjs';
import {
  defaultedSetting,
  observedConfig,
  readProjectLocal,
  resolveProjectConfig,
  projectOrigin,
  projectPort,
} from '../../mirage/lib/project-config.mjs';
import { detectSourceDialect } from '../../mirage/lib/source-dialect.mjs';
import { hasSolutionMetadata } from '../../mirage/lib/solution-schema.mjs';
import { runtimeSettings } from '../../mirage/lib/runtime-config.mjs';
import { simulationSettings } from '../../mirage/lib/simulation-settings.mjs';
import { projectKeys, runtimeIdentity, runtimeOptions, startupPresetChoice } from '../../mirage/lib/config-keys.mjs';
import { docsLinks } from '../../mirage/lib/docs-links.mjs';
import { waitOutSharingHold } from '../../mirage/lib/record-file-lease.mjs';
import { renderTemplate } from './templates.mjs';
import { runtimeSources, setupSources, sourceChoiceEdit } from './source-profiles.mjs';

const run = promisify(execFile);
const LIMIT = 256 * 1024;
const blocked = new Set(['__proto__', 'prototype', 'constructor']);
export const setupError = (message, status = 400) => Object.assign(new Error(message), { status });
const docs = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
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
// Structural keys of a project file (mirage/lib/project-config.mjs PROJECT_ONLY_KEYS) plus every registered setting.
const PROJECT_KEYS = new Set([
  'version',
  'defaultPortal',
  'default_portal',
  'portals',
  'solutions',
  'references',
  'referenceEnvironments',
  'presets',
  'lcid',
  'watch',
  'stateDirectory',
  'state_directory',
  ...projectKeys(),
]);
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
  if (['no-environments', 'default-env', 'placeholder-origin', 'duplicate-origin'].includes(finding.code))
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
    if (!solution.exists) add('missing-solution', `Solution folder does not exist: ${solution.path}`);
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

function validConfigEdit(edit) {
  return (
    edit &&
    ['set', 'delete'].includes(edit.op) &&
    Array.isArray(edit.path) &&
    edit.path.length > 0 &&
    edit.path.length <= 12 &&
    !edit.path.some(
      (key) => !((typeof key === 'string' && key && !blocked.has(key)) || (Number.isInteger(key) && key >= 0)),
    )
  );
}

function editValue(edit) {
  let value = edit.value;
  if (edit.yaml !== undefined) {
    if (typeof edit.yaml !== 'string' || edit.value !== undefined)
      throw setupError('A YAML field edit must contain only YAML text.');
    const parsed = YAML.parseDocument(edit.yaml, { merge: true });
    if (parsed.errors.length) throw setupError(parsed.errors[0].message);
    value = parsed.toJS({ maxAliasCount: 50 });
  }
  return value;
}

function applyConfigEdit(doc, edit, kind, linkedSite) {
  if (edit.op === 'delete') {
    doc.deleteIn(edit.path);
    return;
  }
  const value = editValue(edit);
  // Environment shorthand remains usable through guided nested field edits.
  if (
    kind === 'catalogue' &&
    !linkedSite &&
    edit.path[0] === 'sites' &&
    edit.path[2] === 'environments' &&
    edit.path.length > 4
  ) {
    const at = edit.path.slice(0, 4),
      previous = doc.getIn(at);
    if (typeof previous === 'string') doc.setIn(at, doc.createNode({ url: previous }));
  }
  doc.setIn(edit.path, doc.createNode(value));
}

function valueAt(value, at) {
  return at.reduce((parent, key) => parent?.[key], value);
}

function collectPreservedYamlTokens(
  node,
  at,
  serialized,
  originalDocument,
  serializedDocument,
  originalText,
  replacements,
) {
  const next = serialized.getIn(at, true);
  if (
    (YAML.isMap(node) || YAML.isSeq(node)) &&
    node.flow &&
    node.range &&
    next?.range &&
    isDeepStrictEqual(valueAt(originalDocument.raw, at), valueAt(serializedDocument.raw, at))
  ) {
    replacements.push({
      start: next.range[0],
      end: next.range[1],
      value: originalText.slice(node.range[0], node.range[1]),
    });
    return; // Whole-collection replacement must not overlap restored child tokens.
  }
  if (YAML.isMap(node)) {
    for (const pair of node.items)
      collectPreservedYamlTokens(
        pair.value,
        [...at, pair.key.value],
        serialized,
        originalDocument,
        serializedDocument,
        originalText,
        replacements,
      );
  } else if (YAML.isSeq(node)) {
    node.items.forEach((item, index) =>
      collectPreservedYamlTokens(
        item,
        [...at, index],
        serialized,
        originalDocument,
        serializedDocument,
        originalText,
        replacements,
      ),
    );
  } else if (
    YAML.isScalar(node) &&
    node.range &&
    YAML.isScalar(next) &&
    next.range &&
    Object.is(node.value, next.value)
  ) {
    replacements.push({
      start: next.range[0],
      end: next.range[1],
      value: originalText.slice(node.range[0], node.range[1]),
    });
  }
}

function preserveYamlText(rendered, originalText, originalDocument) {
  const serializedDocument = document(rendered, 'Configuration');
  const serialized = serializedDocument.doc;
  const replacements = [];
  collectPreservedYamlTokens(
    originalDocument.doc.contents,
    [],
    serialized,
    originalDocument,
    serializedDocument,
    originalText,
    replacements,
  );
  replacements.sort((a, b) => b.start - a.start);
  return replacements.reduce(
    (value, edit) => value.slice(0, edit.start) + edit.value + value.slice(edit.end),
    rendered,
  );
}

function createSaveText(store, input, before, file, linkedSite, layerText) {
  if (input.template !== undefined) {
    if (before.shared !== null)
      throw setupError('A template creates a new configuration; edit the existing file instead.', 409);
    const created = renderTemplate(store.kind, input.template, input.values);
    if (/\.json$/i.test(file)) return JSON.stringify(created, null, 2) + '\n';
    const schema = installedSchemaComment(store.kind, path.dirname(file));
    return (schema ? `#${schema}\n` : '') + YAML.stringify(created);
  }
  if (typeof input.text === 'string') return input.text;
  // A new layer starts as an empty block mapping, so guided edits write block-style YAML.
  const { doc } =
    layerText(before) === null ? { doc: new YAML.Document({}) } : document(layerText(before), 'Configuration');
  if (!Array.isArray(input.operations) || input.operations.length > 100)
    throw setupError('Send at most 100 configuration edits.');
  for (const edit of input.operations) {
    if (!validConfigEdit(edit)) throw setupError('Invalid configuration field path.');
    applyConfigEdit(doc, edit, store.kind, linkedSite);
  }
  const originalText = layerText(before) ?? '{}\n';
  const originalDocument = document(originalText, 'Configuration');
  const rendered = doc.toString({ lineWidth: 0 });
  return preserveYamlText(rendered, originalText, originalDocument);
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

/** The ignore rule for the local files of a project file, given relative to the ignore file. */
function projectLocalRule(file) {
  const name = file.slice(0, -path.extname(file).length).replaceAll(path.sep, '/');
  return name.replace(/[\\*?[\]]/g, String.raw`\$&`) + '.local.*';
}

const SAVE_LOCK_STALE_MS = 30_000;

// The save lock has the record and the rule of the Mirage ownership lock (lense/commands/mirage.mjs): it is removed
// when its process has gone, and a live save holds it however long its work takes. A save does not wait, it answers
// busy at once, so the stale window decides only when the holder is checked, never whether a live holder is
// overridden: a lock older than the window has its live holder checked, and is removed when the number now names
// another program; the holder itself, or a start that cannot be read, keeps it. A lock without a record (its creator
// may still be writing it) is removed once older than the window. That age is this machine's wall clock less the
// file's modification time, which on a network share is the server's clock: a wrong server clock only moves the moment
// such a lock, which no process can be shown to hold, is removed. One remover at a time re-reads the lock first, so a
// lock another save has just created is never removed. A lock taken on another host (another operating system or
// machine sharing the folder) is never judged here and answers busy, naming that host.
async function openSaveLock(lockFile, options) {
  if (await createHeld(lockFile, options)) return;
  const holder = await lockHolder(lockFile, options);
  const longHeld = (lock) => lock.ageMs > SAVE_LOCK_STALE_MS;
  const verdict = await lockVerdict(holder, longHeld(holder), options);
  if (holder.missing) {
    let refusal;
    const refused = (error) => {
      refusal = error;
    };
    if (await createHeld(lockFile, { ...options, refused })) return;
    if ((await lockHolder(lockFile, options)).missing)
      throw new Error(`Could not create ${lockFile}: the folder refuses new files. Make it writable and save again.`, {
        cause: refusal,
      });
  } else if (verdict === 'gone') {
    const breakerVerdict = (busy) => lockVerdict(busy, longHeld(busy), options);
    const broken = await breakStaleLock(lockFile, holder.key, { ...options, breakerVerdict });
    if (broken.removed && (await createHeld(lockFile, options))) return;
  }
  throw setupError(
    `Configuration is being saved.${lockOwnershipNote(verdict, holder)} Retry shortly; if no save is running, remove ${lockFile}.`,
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
function document(text, label) {
  const doc = YAML.parseDocument(text ?? '{}\n', { uniqueKeys: true, merge: true });
  if (doc.errors.length) throw setupError(`${label}: ${doc.errors[0].message}`);
  const raw = doc.toJS({ maxAliasCount: 50 });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw setupError(`${label} must be a mapping`);
  return { doc, raw };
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
function resolveStoredProject(raw, file, { local = null, localError } = {}) {
  if (localError) throw localError;
  return resolveProjectConfig(raw, file, { checkSources: false, local });
}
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
    status.exists = (await fs.stat(directory)).isDirectory();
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
  return inspectGit(directory, status, { runGit, gitDeadlineMs, gitQueues });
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
const placeholder = (value) => {
  try {
    return /(?:^|\.)example\.test$/.test(new URL(value).hostname);
  } catch {
    return true;
  }
};

/** Fixed configuration destinations. No arbitrary filesystem read/write endpoint. */
export class SetupStore {
  constructor({ directory = process.cwd(), config, project, processEnv = process.env, runGit = run, lock = {} } = {}) {
    this.runGit = runGit;
    // How the save lock reads other processes and reports a lock it could not remove (see openSaveLock).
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
    const env = this.kind === 'catalogue' ? await textFile(envFile) : null;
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
        refused[site] = { file, code: 'project-invalid' };
        continue;
      }
      projects[site] = { file, text, raw, ...(await projectLocal(file, this.directory)) };
    }
    const linked = Object.keys(projects)
      .sort(/* NOSONAR: preserve default string coercion */)
      .map((site) => [site, projects[site].file, projects[site].text, localText(projects[site])]);
    const refusals = Object.keys(refused)
      .sort(/* NOSONAR: preserve default string coercion */)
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
   * Digest of what a running preview loaded from this configuration: the registered identity settings
   * (runtimeIdentity, as lense/commands/mirage.mjs compares them) plus sources, Solutions, packs, port and
   * startup preset. Edits elsewhere (.gitignore, comments, other sites) leave it unchanged. A Lense runtime also
   * loaded the site's environments, start page, scope and routes and the catalogue browser.
   */
  async runtimeIdentity(siteId = null, product = 'Mirage', runtime = {}) {
    const files = await this.files();
    if (files.shared === null) return null;
    let value;
    if (this.kind === 'project') {
      const project = await this.validate(files.shared, null, files.own);
      const portal = project.portals.find((item) => item.id === project.defaultPortal) ?? null;
      value = {
        settings: runtimeIdentity(runtimeOptions({ project, portal })),
        startup: startupPresetChoice({}, { project }),
        sourceDir: portal?.sourceDir ?? null,
        solutionRoots: portal?.solutionRoots ?? project.solutionRoots,
        solutionOrder: project.solutionOrder,
        dataPacks: project.dataPacks,
        environmentVariables: project.environmentVariables,
        port: projectPort(project),
      };
    } else {
      const catalogue = loadCatalogue({ config: this.file, repo: runtime?.explicitRepo }, this.processEnv);
      let id = Object.keys(catalogue.sites)[0];
      if (siteId && catalogue.sites[siteId]) id = siteId;
      else if (catalogue.root.defaultSite && catalogue.sites[catalogue.root.defaultSite])
        id = catalogue.root.defaultSite;
      if (!catalogue.sites[id]) return null;
      const { site, mirage, sourceSelection } = runtimeSources(catalogue, id, runtime);
      const linked = files.projects[id]?.text
        ? await resolveStoredProject(
            document(files.projects[id].text, 'Project configuration').raw,
            files.projects[id].file,
            files.projects[id],
          )
        : null;
      const portal = linked?.portals.find((item) => item.id === linked.defaultPortal) ?? null;
      const { port, preset, presetMode, presetConfiguration, solutionRoots, solutionOrder, dataPacks, project } =
        mirage;
      value = {
        site: id,
        sourceProfile: sourceSelection?.name,
        settings: runtimeIdentity(runtimeOptions({ project: linked, portal, catalogue: mirage })),
        sourceDir: site.sourceDir,
        solutionRoots,
        solutionOrder,
        dataPacks,
        port,
        preset,
        presetMode,
        presetConfiguration,
        project,
        linked: linked && {
          startup: startupPresetChoice({}, { project: linked }),
          solutionRoots: linked.solutionRoots,
          dataPacks: linked.dataPacks,
          environmentVariables: linked.environmentVariables,
          port: linked.port,
        },
        ...(product === 'Lense'
          ? {
              lense: {
                environments: site.environments,
                startPath: site.startPath,
                scope: site.scope,
                routes: site.routes,
                browser: catalogue.root.browser,
              },
            }
          : {}),
      };
    }
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  }
  async validate(shared, personal, own) {
    const base = document(shared, 'Shared configuration').raw;
    if (this.kind === 'project') return resolveStoredProject(base, this.file, own);
    // Validate both the shared document and the effective merge. Overrides cannot hide schema errors.
    catalogueRoot(base);
    const root = catalogueRoot(base, document(personal, 'Personal configuration').raw);
    for (const [name, site] of Object.entries(root.sites ?? {}))
      observedConfig(site.mirage?.observed, `sites.${name}.mirage.observed`);
    observedConfig(root.defaults?.mirage?.observed, 'defaults.mirage.observed');
    return root;
  }
  /* NOSONAR: preserve snapshot inspection and callback timing */ async snapshot() {
    const gitQueues = new Map();
    // Portal and Solution status can carry different Git selections. Only the filesystem layout is shared.
    const solutionChecks = new Map();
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
          exists: files.shared !== null,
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
    if (files.shared === null)
      result.findings.push({
        code: 'missing-config',
        section: '#overview',
        message:
          this.kind === 'project'
            ? 'Create the project file above: choose what to run, then Create project file.'
            : 'Create the settings file above: choose what to run, then Create settings file.',
      });
    try {
      if (files.shared === null) return result;
      const valid = await this.validate(files.shared, files.personal, files.own);
      if (this.kind === 'project') {
        const authored = document(result.layers.shared.text, 'Project configuration').raw;
        result.layers.shared.values = redactSettings(authored);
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
            return {
              id: site.id,
              source: site.sourcePath,
              packs,
              sourceStatus: await inspectSource(site.sourceDir, { portal: true }),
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
        const catalogue = loadCatalogue({ config: this.file }, this.processEnv);
        const shared = files.personal === null ? catalogue.root : document(files.shared, 'Shared configuration').raw;
        const personal = files.personal === null ? {} : document(files.personal, 'Personal configuration').raw;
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
            // `mirage` stays the site mapping merged over defaults.mirage (the current form values); `authoredMirage`
            // is the site's own mapping and `inherited` marks keys that only defaults.mirage sets (form placeholders).
            const authored = catalogue.root.sites?.[id]?.mirage ?? {};
            const inherited = Object.fromEntries(
              Object.keys(catalogue.root.defaults?.mirage ?? {})
                .filter((key) => !Object.hasOwn(authored, key))
                .map((key) => [key, true]),
            );
            const own = catalogue.root.sites?.[id] ?? {};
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
              sourceStatus: await inspectSource(sourceDir, { portal: true, selection: sourceSelection?.portal }),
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
          );
          const row = result.sites.find((item) => item.id === site);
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
        else {
          const reason = item.reason ? ` (${item.reason})` : '';
          message = `${path.basename(item.file)} is not a Mirage project document (version 1 or 2 with project keys only)${reason}. Setup neither shows nor edits it; change sites.${site}.mirage.project or repair the file outside setup.`;
        }
        result.findings.push({ code: item.code, site, message });
      }

      addDuplicateFindings(result);
    } catch (error) {
      result.findings.push({ code: 'configuration', message: error.message });
    }
    for (const finding of result.findings) finding.section = sectionOf(finding, this.kind); // NOSONAR: extra argument kept as originally written
    result.ready = files.shared !== null && result.findings.length === 0;
    return result;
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
    const lockFile = this.file + '.setup.lock';
    await assertScaffoldPath(lockFile);
    await openSaveLock(lockFile, this.lock);
    let temporary;
    try {
      const before = await this.files();
      if (before.revision !== input.revision)
        throw setupError('Configuration changed outside this page. Reload before saving.', 409);
      if (linkedSite && before.projects[linkedSite]?.file !== file)
        throw setupError('Configuration changed outside this page. Reload before saving.', 409);
      let text = createSaveText(this, input, before, file, linkedSite, layerText);
      if (Buffer.byteLength(text) > LIMIT) throw setupError('Configuration exceeds 256 KiB', 413);

      if (linkedSite) {
        const raw = document(text, 'Project configuration').raw;
        await resolveStoredProject(raw, file, before.projects[linkedSite]);
        if (!projectDocument(raw))
          throw setupError('A linked project file holds version 1 or 2 and project keys only.');
      } else {
        await this.validate(
          input.layer === 'shared' ? text : before.shared,
          input.layer === 'personal' ? text : before.personal,
          before.own,
        );
      }
      // JSON projects keep their original encoding.
      if (projectFile && /\.json$/i.test(file)) text = JSON.stringify(document(text, 'Project').raw, null, 2) + '\n';

      if ((await this.files()).revision !== before.revision)
        throw setupError('Configuration changed while saving. Reload before saving.', 409);
      temporary = file + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
      await assertScaffoldPath(file);
      // Make personal files and future local runtime state safe in a newly configured folder.

      const ignores = (await textFile(ignoreFile)) ?? '';
      const lines = new Set(ignores.split(/\r?\n/).map((line) => line.trim()));
      const rules = [
        '.paqvilo/',
        '.env',
        'paqvilo.config.local.yml',
        '*.setup.lock',
        ...(projectFile ? [projectLocalRule(path.relative(this.directory, file))] : []),
      ].filter((rule) => !lines.has(rule) && !lines.has('/' + rule));
      if (rules.length)
        await fs.appendFile(
          ignoreFile,
          `\n# Paqvilo local settings and state\n${rules.map((rule) => '/' + rule).join('\n')}\n`,
        );

      let known;
      await waitOutSharingHold(file, async () => {
        // An editor may have saved the file while another program kept it open.
        const current = await textFile(file);
        if (known !== undefined && current !== known)
          throw setupError('Configuration changed while saving. Reload before saving.', 409);
        known = current;
        await fs.rename(temporary, file);
      });
    } finally {
      if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
      await releaseHeld(lockFile, this.lock.warn);
    }
    return this.snapshot();
  }
}
