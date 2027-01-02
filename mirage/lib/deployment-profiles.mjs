import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import YAML from '../../lense/yaml-lazy.mjs';
import { jsonErrorLocation } from './json-diagnostics.mjs';
import { isPagesModule, loadPagesModule } from './pages-profile-module.mjs';
import { inheritProfile } from './startup-profiles.mjs';
import { nameChoices } from './close-matches.mjs';
import { appliedSwitch, CORRECTION_SWITCH } from './corrections-settings.mjs';
import { expectedBranches } from './expected-branches.mjs';

const PROFILE_SECTIONS = Object.freeze(['pages', 'environmentVariables', 'connectionReferences']);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const safe = (value) =>
  typeof value === 'string' &&
  /^[a-z0-9][a-z0-9._-]*$/i.test(value) &&
  !['constructor', 'prototype', '__proto__'].includes(value.toLowerCase());
const fail = (message, details) => {
  throw Object.assign(new Error(message), {
    status: 400,
    code: 'InvalidDeploymentProfile',
    ...(details ? { details } : {}),
  });
};
function keys(value, allowed, label) {
  if (!object(value) || Object.keys(value).some((key) => !allowed.includes(key)))
    fail(`${label} must be an object containing only ${allowed.join(', ')}.`);
}
function flags(value = {}, label = 'deploymentProfiles.enabled') {
  keys(value, PROFILE_SECTIONS, label);
  for (const entry of Object.values(value)) if (typeof entry !== 'boolean') fail(`${label} values must be boolean.`);
  return { ...value };
}

// The profiles a resolved profile extends, nearest first. A symbol key: resolved profiles map sections to files, and
// they are resolved again wherever a caller passes them on, which must not add the files of a parent twice.
const ANCESTORS = Symbol('deployment profiles that a profile extends');
/** The ids of the profiles that the profile `id` of a resolved configuration extends, directly or not, nearest first. */
export const extendedProfiles = (config, id) => [...(config?.profiles?.[id]?.[ANCESTORS] ?? [])];

// The branches that the sources of a profile should be on, beside its files for the same reason.
const EXPECTED_BRANCH = Symbol('expected branches of a deployment profile');
/** The branches that the profile `id`, else the nearest profile it extends that says it, expects; null without any. */
export function expectedBranchesOf(config, id) {
  const stated = [id, ...extendedProfiles(config, id)].find((name) => config?.profiles?.[name]?.[EXPECTED_BRANCH]);
  return stated === undefined ? null : config.profiles[stated][EXPECTED_BRANCH];
}

const filesOf = (sources, section) => [sources[section] ?? []].flat();

/** The files of a section: those of the parent, then its own; null drops those of the parent. */
function overParentFiles(inherited, own) {
  const merged = { ...inherited, ...own };
  for (const section of PROFILE_SECTIONS) {
    if (own[section] === null) delete merged[section];
    else if (own[section] && inherited[section])
      merged[section] = [...filesOf(inherited, section), ...filesOf(own, section)];
  }
  return merged;
}

/** The declared profiles with the files of the profiles they extend. */
function withParentFiles(profiles) {
  const inherited = (id) => {
    try {
      return inheritProfile(profiles, id, 'deploymentProfiles.profiles', overParentFiles);
    } catch (error) {
      return fail(error.message);
    }
  };
  return Object.fromEntries(
    Object.entries(profiles).map(([id, declared]) => {
      if (declared.extends === undefined) return [id, declared];
      const sources = inherited(id);
      delete sources[EXPECTED_BRANCH];
      if (declared[EXPECTED_BRANCH]) sources[EXPECTED_BRANCH] = declared[EXPECTED_BRANCH];
      const ancestors = [];
      for (let parent = declared.extends; parent !== undefined; parent = profiles[parent].extends)
        ancestors.push(parent, ...(profiles[parent][ANCESTORS] ?? []));
      return [id, { ...sources, [ANCESTORS]: ancestors }];
    }),
  );
}

/** A resolved profile as a configuration file states it: the profile it extends and its own files. */
export function declaredProfile(config, id) {
  const sources = config.profiles[id];
  const [parent] = extendedProfiles(config, id);
  const { [EXPECTED_BRANCH]: expectedBranch } = sources;
  const stated = expectedBranch ? { expectedBranch } : {};
  if (parent === undefined) return { ...stated, ...sources };
  const declared = { extends: parent, ...stated };
  for (const section of PROFILE_SECTIONS) {
    const inherited = filesOf(config.profiles[parent], section);
    const files = filesOf(sources, section);
    const own = files.slice(inherited.length);
    if (own.length) declared[section] = own.length === 1 ? own[0] : own;
    else if (inherited.length && !files.length) declared[section] = null;
  }
  return declared;
}

/** The entries of `differs`: a name or pattern, or `{ key, orMissing }`, by which a profile may also lack the variable. */
function differingKeys(value) {
  const isEntry = (entry) => {
    if (!object(entry)) return typeof entry === 'string' && entry.trim() !== '';
    keys(entry, ['key', 'orMissing'], 'An entry of deploymentProfiles.differs');
    return typeof entry.key === 'string' && entry.key.trim() !== '' && typeof (entry.orMissing ?? false) === 'boolean';
  };
  if (object(value)) keys(value, ['replace'], 'deploymentProfiles.differs');
  const listed = object(value) ? value.replace : value;
  if (!Array.isArray(listed) || !listed.every(isEntry))
    fail(
      'deploymentProfiles.differs must list the names of records or environment variables, each as a text or as { key, orMissing: true }, or hold that list in replace.',
    );
  return [...listed];
}

/**
 * String paths belong to the config; explicit source bases follow the selected checkout. `parents: false` checks one part
 * of a catalogue alone: what a profile extends can stand in another part.
 */
export function resolveDeploymentProfiles(
  value = {},
  base = process.cwd(),
  { sourceDir = base, sourceRoot = sourceDir, parents = true } = {},
) {
  keys(value, ['default', 'required', 'enabled', 'differs', 'profiles'], 'deploymentProfiles');
  const required = value.required ?? [];
  if (
    !Array.isArray(required) ||
    required.some((section) => !PROFILE_SECTIONS.includes(section)) ||
    new Set(required).size !== required.length
  )
    fail('deploymentProfiles.required must list distinct profile sections.');
  const enabled = flags(value.enabled);
  const profiles = value.profiles ?? {};
  if (!object(profiles)) fail('deploymentProfiles.profiles must map IDs to file mappings.');
  const declared = Object.fromEntries(
    Object.entries(profiles).map(([id, declaration]) => {
      if (!safe(id)) fail('Deployment profile IDs must be safe names.');
      const label = `deploymentProfiles.profiles.${id}`;
      keys(declaration, ['extends', 'expectedBranch', ...PROFILE_SECTIONS], label);
      const { extends: parent, expectedBranch, ...sources } = declaration;
      const branches =
        expectedBranch === undefined
          ? declaration[EXPECTED_BRANCH]
          : expectedBranches(expectedBranch, `${label}.expectedBranch`, fail);
      const ancestors = declaration[ANCESTORS];
      return [
        id,
        Object.fromEntries([
          ...(parent === undefined ? [] : [['extends', parent]]),
          ...(ancestors ? [[ANCESTORS, ancestors]] : []),
          ...(branches ? [[EXPECTED_BRANCH, branches]] : []),
          ...Object.entries(sources).map(([section, input]) => {
            if (input === null && parent !== undefined) return [section, null];
            const files = Array.isArray(input) ? input : [input];
            if (!files.length) fail(`Profile '${id}' ${section} requires a nonempty list of files.`);
            const resolvedFiles = files.map((file) => {
              let directory = base;
              if (object(file)) {
                keys(file, ['source', 'sourceRoot'], `Profile '${id}' ${section} source`);
                if (Object.keys(file).length !== 1) fail('A source path requires exactly one base.');
                directory = Object.hasOwn(file, 'source') ? sourceDir : sourceRoot;
                file = file.source ?? file.sourceRoot;
              }
              if (
                typeof file !== 'string' ||
                !file.trim() ||
                // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
                /[\x00-\x1f]/.test(file) ||
                !(/\.(?:json|ya?ml)$/i.test(file) || (section === 'pages' && isPagesModule(file)))
              )
                fail(
                  `Profile '${id}' ${section} requires a JSON or YAML file path${section === 'pages' ? ', or the path of an .mjs module' : ''}.`,
                );
              return path.resolve(directory, file);
            });
            return [section, Array.isArray(input) ? resolvedFiles : resolvedFiles[0]];
          }),
        ]),
      ];
    }),
  );
  const resolved = parents ? withParentFiles(declared) : declared;
  // A profile without files is one that only observed.profiles tells apart; dropping every file of a parent is a mistake.
  for (const [id, sources] of Object.entries(resolved))
    if (!Object.keys(sources).length && PROFILE_SECTIONS.some((section) => declared[id][section] === null))
      fail(`Deployment profile '${id}' requires at least one file mapping.`);
  const defaultProfile = value.default ?? null;
  if (defaultProfile !== null && !Object.hasOwn(resolved, defaultProfile))
    fail('deploymentProfiles.default must name a configured profile.');
  const differs = differingKeys(value.differs ?? []);
  const result = {
    default: defaultProfile,
    required: [...required],
    enabled,
    ...(differs.length ? { differs } : {}),
    profiles: resolved,
  };
  Object.defineProperty(result, 'configDirectory', { value: base });
  // The files of a parent in another part of the catalogue can be the required ones.
  if (parents || !Object.values(resolved).some((sources) => sources.extends)) profileSelection(result);
  return result;
}

/** The profile `id` with the profiles it extends before it, the farthest first. Empty without a profile. */
export const deploymentProfileChain = (config, id) =>
  id == null ? [] : [...extendedProfiles(config, id).toReversed(), id];

function unconfiguredProfileMessage(config, profile, pinStateFile) {
  if (!pinStateFile) return 'Select a configured deployment profile.';
  const configured = Object.keys(config.profiles).join(', ') || 'none';
  return `Select a configured deployment profile: the locally pinned profile ${JSON.stringify(String(profile))} is not configured (configured: ${configured}). Remove simulator.deploymentProfilePin from ${pinStateFile}, or restore the profile.`;
}

function checkPin(pin) {
  keys(pin, ['profile', 'enabled', 'corrections'], 'Deployment profile pin');
  if (!Object.hasOwn(pin, 'profile') && (pin.corrections === undefined || pin.enabled !== undefined))
    fail('Deployment profile pin requires profile (an ID or null).');
  flags(pin.enabled, 'Deployment profile pin.enabled');
  if (pin.corrections !== undefined && !CORRECTION_SWITCH.includes(pin.corrections))
    fail(`Deployment profile pin.corrections must be ${CORRECTION_SWITCH.join(', ')}.`);
}

/**
 * A null pin follows config defaults; {profile:null} explicitly selects no profile, and {corrections} alone keeps the
 * default profile with another switch of the corrections. `pinStateFile` names the state file
 * a restored pin came from, so a pin that no longer matches the configuration names its remedy.
 */
export function profileSelection(config, pin = null, { pinStateFile = null } = {}) {
  if (pin !== null) checkPin(pin);
  const pinned = pin !== null && Object.hasOwn(pin, 'profile');
  const profile = pinned ? pin.profile : config.default;
  if (profile !== null && (typeof profile !== 'string' || !Object.hasOwn(config.profiles, profile)))
    fail(unconfiguredProfileMessage(config, profile, pinned && pinStateFile));
  const sources = profile === null ? {} : config.profiles[profile];
  const enabled = Object.fromEntries(
    PROFILE_SECTIONS.map((section) => [
      section,
      (pin?.enabled?.[section] ?? config.enabled[section] ?? true) && Boolean(sources[section]),
    ]),
  );
  for (const section of config.required)
    if (!enabled[section])
      fail(`Deployment profile section '${section}' is required and must have an enabled file mapping.`);
  for (const section of PROFILE_SECTIONS)
    if (pin?.enabled?.[section] === true && !sources[section])
      fail(`Selected profile has no '${section}' file mapping.`);
  return { profile, enabled, sources, pinned };
}

function relativeProfilePath(config, file) {
  return path.relative(config.configDirectory ?? process.cwd(), file).replaceAll('\\', '/');
}

function parseProfileFile(source, file, config, selection, section) {
  // A pages module computes its patches from the portal, when the export is imported (importer.mjs).
  if (section === 'pages' && isPagesModule(file)) return { source, parsed: {} };
  let parsed;
  const jsonSource = source.replace(/^\uFEFF/, '');
  try {
    parsed = /\.json$/i.test(file) ? JSON.parse(jsonSource) : YAML.parse(source);
  } catch (cause) {
    const relative = relativeProfilePath(config, file);
    const location = /\.json$/i.test(file)
      ? jsonErrorLocation(jsonSource)
      : { line: cause.linePos?.[0]?.line ?? 1, column: cause.linePos?.[0]?.col ?? 1 };
    const { line, column } = location;
    const parserCode = cause.code ?? 'JSON_SYNTAX_ERROR';
    fail(
      `Deployment profile '${selection.profile}' ${section} file '${relative}' is invalid JSON/YAML (${parserCode}, line ${line}, column ${column}).`,
      { file: relative, section, parserCode, line, column },
    );
  }
  if (!object(parsed)) fail(`Deployment profile '${selection.profile}' ${section} file must contain an object.`);
  return { source, parsed };
}

export function validatePagesProfile(parsed) {
  for (const [table, rows] of Object.entries(parsed))
    if (
      !safe(table) ||
      !Array.isArray(rows) ||
      rows.some((row) => !object(row) || Object.keys(row).some((key) => !safe(key)))
    )
      fail('Pages profiles must map table names to arrays of record patches.');
}

function mergeEnvironmentRows(rows, seen, environmentVariables) {
  for (const row of rows) {
    const name = row?.SchemaName;
    if (!safe(name) || seen.has(name.toLowerCase()))
      fail('EnvironmentVariables requires distinct valid schema/logical names.');
    seen.add(name.toLowerCase());
    if (!['string', 'number', 'boolean'].includes(typeof row.Value))
      fail('EnvironmentVariables requires scalar Value fields.');
    for (const previous of Object.keys(environmentVariables))
      if (previous.toLowerCase() === name.toLowerCase()) delete environmentVariables[previous];
    environmentVariables[name] = String(row.Value);
  }
}

function mergeConnectionRow(row, file, config, seen, connectionReferences, unset) {
  const logicalName = row?.LogicalName;
  if (!safe(logicalName) || seen.has(logicalName.toLowerCase()))
    fail('ConnectionReferences requires distinct valid schema/logical names.');
  seen.add(logicalName.toLowerCase());
  for (const field of ['ConnectionId', 'ConnectorId'])
    // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
    if (typeof row[field] !== 'string' || /[\x00-\x1f]/.test(row[field]))
      fail(`ConnectionReferences requires valid ${field} fields.`);
  if (!row.ConnectionId.trim()) {
    unset.push({ logicalName, file: relativeProfilePath(config, file) });
    return;
  }
  if (!row.ConnectorId.trim()) fail('ConnectionReferences requires non-empty ConnectorId fields.');
  const existing = connectionReferences.findIndex(
    (item) => item.logicalName.toLowerCase() === logicalName.toLowerCase(),
  );
  const entry = { logicalName, connectionId: row.ConnectionId, connectorId: row.ConnectorId };
  if (existing >= 0) connectionReferences[existing] = entry;
  else connectionReferences.push(entry);
}

function mergeConnectionRows(rows, file, config, seen, connectionReferences, unset) {
  for (const row of rows) mergeConnectionRow(row, file, config, seen, connectionReferences, unset);
}

function applyProfileFile(
  section,
  file,
  source,
  parsed,
  { selection, contents, config, environmentVariables, connectionReferences, unset },
) {
  contents[section].push(source);
  if (section === 'pages') {
    validatePagesProfile(parsed);
    return;
  }
  const key = section === 'environmentVariables' ? 'EnvironmentVariables' : 'ConnectionReferences';
  const rows = parsed[key];
  if (!Array.isArray(rows)) fail(`Profile '${selection.profile}' requires a ${key} array.`);
  const seen = new Set();
  if (section === 'environmentVariables') mergeEnvironmentRows(rows, seen, environmentVariables);
  else mergeConnectionRows(rows, file, config, seen, connectionReferences, unset);
}

function profileDiagnostics(unset) {
  if (!unset.length) return [];
  return [
    {
      code: 'DEPLOYMENT_PROFILE_CONNECTION_UNSET',
      severity: 'warning',
      count: unset.length,
      logicalNames: unset.map((item) => item.logicalName),
      files: [...new Set(unset.map((item) => item.file))],
      message:
        unset.length === 1
          ? '1 connection reference entry has no ConnectionId and was not seeded.'
          : `${unset.length} connection reference entries have no ConnectionId and were not seeded.`,
    },
  ];
}

/** The pages files of a loaded profile as a list. */
export const pagesFilesOf = (active) => [active?.pagesFile ?? []].flat();

const profileFiles = (sources) => Object.values(sources).flat();

/** What a profile gives to a correction that takes a value from it, with the files and the fingerprint of that. */
async function borrowedProfile(config, profile) {
  const loaded = await loadDeploymentProfiles(config, { profile });
  return {
    pagesFiles: pagesFilesOf(loaded),
    environmentVariables: loaded.environmentVariables,
    connectionReferences: loaded.connectionReferences,
    files: profileFiles(loaded.sources),
    fingerprint: loaded.fingerprint,
  };
}

/**
 * The corrections that a run with the selected profile applies, read and checked (corrections.mjs), for importPortal and
 * withDefinedVariables: `entries`, the switch value `apply`, and the profiles that entries take values from.
 */
async function correctionPlan(config, corrections, { profile, pin }) {
  if (!corrections) return null;
  // Loaded here, so that reading a configuration without corrections does not load them.
  const [
    { readCorrections, selectsProfile },
    { applyVariableCorrections, checkVariableCorrections },
    { correctSolution, solutionCorrectionsKey },
  ] = await Promise.all([
    import('./corrections.mjs'),
    import('./corrections-apply.mjs'),
    import('./corrections-solution.mjs'),
  ]);
  const { entries, files, revisions } = await readCorrections(corrections, { profileConfig: config });
  const names = entries.flatMap(({ set, expect }) => [set?.profile, expect?.profile]);
  const borrowed = new Map();
  for (const name of new Set(names.filter((item) => item !== undefined)))
    borrowed.set(name, await borrowedProfile(config, name));
  const apply = appliedSwitch(corrections, pin);
  const taken = [...borrowed.values()];
  return {
    entries,
    selected: entries.filter((entry) => selectsProfile(entry, config, profile)).length,
    applyVariables: applyVariableCorrections,
    applySolution: correctSolution,
    solutionKey: solutionCorrectionsKey({ entries, profileConfig: config, profile, apply }),
    checkVariables: checkVariableCorrections,
    revisions,
    profileConfig: config,
    profile,
    apply,
    borrowed,
    files: [...new Set([...files, ...taken.flatMap((item) => item.files)])],
    // An empty file changes nothing, so it leaves the fingerprint of the profile as it is.
    fingerprint: entries.length
      ? JSON.stringify([apply, profile, [...revisions], taken.map((item) => item.fingerprint)])
      : '',
  };
}

/**
 * Loads the files of the selected profile. With `options.corrections` (resolveCorrections) the result carries the plan
 * of the site's corrections too; `options.profileName` is the profile of the export that `deploymentProfile` names.
 */
export async function loadDeploymentProfiles(config, pin = null, options = {}) {
  const selection = profileSelection(config, pin, options);
  const loaded = new Map(),
    environmentVariables = {},
    connectionReferences = [];
  const contents = {},
    unset = [];
  for (const section of PROFILE_SECTIONS) {
    if (!selection.enabled[section]) continue;
    const files = [].concat(selection.sources[section]); /* NOSONAR: preserve concat spreadability semantics */
    contents[section] = [];
    for (const file of files) {
      if (!loaded.has(file)) {
        let source;
        try {
          source = await fs.readFile(file, 'utf8');
        } catch (cause) {
          const relative = relativeProfilePath(config, file);
          fail(
            `Cannot read deployment profile '${selection.profile}' ${section} file '${relative}' (${cause.code ?? 'IO_ERROR'}).`,
            { file: relative, section, parserCode: cause.code ?? 'IO_ERROR' },
          );
        }
        loaded.set(file, parseProfileFile(source, file, config, selection, section));
      }
      const { source, parsed } = loaded.get(file);
      applyProfileFile(section, file, source, parsed, {
        selection,
        contents,
        config,
        environmentVariables,
        connectionReferences,
        unset,
      });
    }
  }
  const plan = await correctionPlan(config, options.corrections, {
    profile: selection.profile ?? options.profileName ?? null,
    pin,
  });
  const contentHash = createHash('sha256').update(
    JSON.stringify({ profile: selection.profile, enabled: selection.enabled, contents }),
  );
  if (plan) contentHash.update(plan.fingerprint);
  return {
    ...selection,
    environmentVariables,
    ...(plan ? { corrections: plan } : {}),
    connectionReferences,
    diagnostics: profileDiagnostics(unset),
    pagesFile: selection.enabled.pages ? selection.sources.pages : undefined,
    // Hash every active file so external settings changes participate in runtime evidence.
    fingerprint: contentHash.digest('hex'),
  };
}

/**
 * What `--deployment-profile` selects for one run: `{ pin }` for a configured profile, `{ deploymentProfile }` for one in
 * the export of a site that configures none, and nothing without the option. An unknown id is refused with the known ones.
 */
export function requestedProfile(profiles, id) {
  if (id === undefined) return {};
  const known = Object.keys(profiles?.profiles ?? {});
  if (!known.length) return { deploymentProfile: id };
  if (!known.includes(id))
    throw new Error(
      `Unknown deployment profile ${JSON.stringify(id)}. ${nameChoices(id, known, 'deployment profiles')}`,
    );
  return { pin: { profile: id } };
}

/** The refusal of `deploymentProfile`, which names a profile file of the export, beside the mapped `deploymentProfiles`. */
export const bothProfileKinds = (deploymentProfile) =>
  'Use deploymentProfiles or deploymentProfile (a profile file of the export), not both. To start with one of deploymentProfiles, name it as ' +
  `their default: deploymentProfiles: { default: ${JSON.stringify(deploymentProfile)}, profiles: … }.`;

/** Loads the profile and corrections of a portal entry or site: `deploymentProfiles`, `corrections`, `deploymentProfile`. */
export function loadPortalProfile({ deploymentProfiles, corrections, deploymentProfile }, pin = null, options = {}) {
  if (deploymentProfile && Object.keys(deploymentProfiles?.profiles ?? {}).length)
    throw new Error(bothProfileKinds(deploymentProfile));
  return loadDeploymentProfiles(deploymentProfiles ?? resolveDeploymentProfiles(), pin, {
    ...options,
    corrections,
    profileName: exportedProfileName(deploymentProfile),
  });
}

const exportedProfileName = (name) => name?.replace(/\.deployment\.ya?ml$/i, '');

/**
 * The pin after a selection in `/_sim/` or by its API. A body that names only the profile keeps the pinned switch of the
 * corrections, and one that names only the switch keeps the pinned profile. Null removes both.
 */
export function selectedPin(previous, body) {
  if (body === null) return null;
  const { corrections: pinned, ...pinnedProfile } = previous ?? {};
  const { corrections = pinned, ...given } = body;
  return {
    ...(Object.keys(given).length ? given : pinnedProfile),
    ...(corrections === undefined ? {} : { corrections }),
  };
}

/**
 * The active profile with its EnvironmentVariables limited to the Solution's definitions (`{ schemaName }` rows):
 * types and definitions are never invented, so an entry without a definition changes nothing, is not counted, and is
 * a DEPLOYMENT_PROFILE_VARIABLE_UNDEFINED warning naming the profile and the schema name. Repeatable as the
 * definitions change: it always starts from the entries the profile files loaded. The site's corrections of variables
 * apply to what is left.
 */
export function withDefinedVariables(active, definitions = []) {
  const loaded = active.loadedEnvironmentVariables ?? active.environmentVariables ?? {};
  const defined = new Set(definitions.map((definition) => String(definition.schemaName).toLowerCase()));
  const environmentVariables = {},
    undefinedNames = [];
  for (const [name, value] of Object.entries(loaded))
    if (defined.has(name.toLowerCase())) environmentVariables[name] = value;
    else undefinedNames.push(name);
  return {
    ...withCorrectedVariables({ ...active, environmentVariables, loadedEnvironmentVariables: loaded }, definitions),
    diagnostics: [
      ...(active.diagnostics ?? []).filter((entry) => entry.code !== 'DEPLOYMENT_PROFILE_VARIABLE_UNDEFINED'),
      ...undefinedNames.map((schemaName) => ({
        code: 'DEPLOYMENT_PROFILE_VARIABLE_UNDEFINED',
        severity: 'warning',
        profile: active.profile ?? null,
        schemaName,
        message: `Deployment profile ${active.profile} sets environment variable ${schemaName}, which no Solution defines; it changes nothing. Export its definition with the Solution or remove the entry.`,
      })),
    ],
  };
}

/** What a report says about a profile that extends others: their ids, nearest first. */
function extendsEntry(config, id) {
  const ancestors = extendedProfiles(config, id);
  return ancestors.length ? { extends: ancestors } : {};
}

/**
 * The scan of the Solutions with the corrections of the active profile: call it after every scan, before anything reads it.
 * Without such a correction it is the given scan. What became of each entry is in `active.corrections.solution`.
 */
export const withCorrectedSolution = (active, scan) =>
  active?.corrections ? active.corrections.applySolution(active, scan) : scan;

/** The active profile with the site's corrections of environment variables and connections applied, and what became of each of them. */
export function withCorrectedVariables(active, definitions = []) {
  if (!active?.corrections) return active;
  // Repeatable: a reload corrects what the profile files loaded, not what an earlier pass made of it.
  const loaded = active.loadedConnectionReferences ?? active.connectionReferences;
  const { environmentVariables, connectionReferences, rows } = active.corrections.applyVariables(
    active.corrections,
    { ...active, connectionReferences: loaded },
    definitions,
  );
  return {
    ...active,
    environmentVariables,
    connectionReferences,
    loadedConnectionReferences: loaded,
    variableCorrections: rows,
  };
}

/** Status contains file mappings and counts, never environment-variable values. */
export function deploymentProfilesSummary(config, active) {
  return {
    ...profileSelection(config, active.pinned ? { profile: active.profile, enabled: active.enabled } : null),
    default: config.default,
    defaults: config.enabled,
    required: config.required,
    profiles: Object.entries(config.profiles).map(([id, sources]) => ({ id, ...extendsEntry(config, id), sources })),
    counts: {
      environmentVariables: Object.keys(active.environmentVariables).length,
      connectionReferences: active.connectionReferences.length,
    },
    diagnostics: active.diagnostics ?? [],
  };
}

/**
 * Whether the corrections of a site can be used with each of its profiles: `{ files, configured, profiles, errors }`,
 * null without any. Doctor reports it. No source is read, so it does not say which entries apply.
 */
export async function correctionsStatus({ deploymentProfiles, corrections, deploymentProfile }) {
  if (!corrections?.files.length) return null;
  const configured = deploymentProfiles ?? resolveDeploymentProfiles();
  const ids = Object.keys(configured.profiles);
  const errors = new Set();
  const profiles = [];
  let entries = [];
  for (const id of ids.length ? ids : [null]) {
    try {
      const { corrections: plan } = await loadPortalProfile(
        { deploymentProfiles: configured, corrections, deploymentProfile: ids.length ? null : deploymentProfile },
        id === null ? null : { profile: id },
      );
      entries = plan.entries;
      profiles.push({ id, valid: true, selected: plan.selected });
    } catch (error) {
      profiles.push({ id, valid: false, selected: 0 });
      // The profile's own files are reported with the profile.
      if (error.code === 'InvalidCorrections') errors.add(error.message);
    }
  }
  return { files: corrections.files, configured: entries.length, profiles, errors: [...errors] };
}

// A profile as a start loads it, with its pages modules imported but not run.
async function loadCheckedProfile(config, id) {
  const loaded = await loadDeploymentProfiles(config, { profile: id });
  for (const file of [loaded.pagesFile ?? []].flat()) if (isPagesModule(file)) await loadPagesModule(file, id);
  return loaded;
}

export async function deploymentProfilesStatus(config) {
  const profiles = [];
  for (const [id, sources] of Object.entries(config.profiles)) {
    const files = [];
    for (const [section, paths] of Object.entries(sources))
      for (const file of [].concat(paths) /* NOSONAR: preserve concat spreadability semantics */) {
        try {
          await fs.access(file);
          files.push({ section, file, exists: true });
        } catch {
          files.push({ section, file, exists: false });
        }
      }
    try {
      const loaded = await loadCheckedProfile(config, id);
      profiles.push({ id, ...extendsEntry(config, id), files, valid: true, diagnostics: loaded.diagnostics });
    } catch (cause) {
      profiles.push({
        id,
        ...extendsEntry(config, id),
        files,
        valid: false,
        error: { message: cause.message, ...cause.details },
      });
    }
  }
  return {
    default: config.default,
    profiles,
    ready: config.default === null || profiles.some((profile) => profile.id === config.default && profile.valid),
  };
}
