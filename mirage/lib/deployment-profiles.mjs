import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import YAML from '../../lense/yaml-lazy.mjs';
import { jsonErrorLocation } from './json-diagnostics.mjs';
import { isPagesModule, loadPagesModule } from './pages-profile-module.mjs';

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

/** String paths belong to the config; explicit source bases follow the selected checkout. */
export function resolveDeploymentProfiles(
  value = {},
  base = process.cwd(),
  { sourceDir = base, sourceRoot = sourceDir } = {},
) {
  keys(value, ['default', 'required', 'enabled', 'profiles'], 'deploymentProfiles');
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
  const resolved = Object.fromEntries(
    Object.entries(profiles).map(([id, sources]) => {
      if (!safe(id)) fail('Deployment profile IDs must be safe names.');
      keys(sources, PROFILE_SECTIONS, `deploymentProfiles.profiles.${id}`);
      if (!Object.keys(sources).length) fail(`Deployment profile '${id}' requires at least one file mapping.`);
      return [
        id,
        Object.fromEntries(
          Object.entries(sources).map(([section, input]) => {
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
        ),
      ];
    }),
  );
  const defaultProfile = value.default ?? null;
  if (defaultProfile !== null && !Object.hasOwn(resolved, defaultProfile))
    fail('deploymentProfiles.default must name a configured profile.');
  const result = { default: defaultProfile, required: [...required], enabled, profiles: resolved };
  Object.defineProperty(result, 'configDirectory', { value: base });
  profileSelection(result);
  return result;
}

function unconfiguredProfileMessage(config, profile, pinStateFile) {
  if (!pinStateFile) return 'Select a configured deployment profile.';
  const configured = Object.keys(config.profiles).join(', ') || 'none';
  return `Select a configured deployment profile: the locally pinned profile ${JSON.stringify(String(profile))} is not configured (configured: ${configured}). Remove simulator.deploymentProfilePin from ${pinStateFile}, or restore the profile.`;
}

/**
 * A null pin follows config defaults; {profile:null} explicitly selects no profile. `pinStateFile` names the state file
 * a restored pin came from, so a pin that no longer matches the configuration names its remedy.
 */
export function profileSelection(config, pin = null, { pinStateFile = null } = {}) {
  if (pin !== null) {
    keys(pin, ['profile', 'enabled'], 'Deployment profile pin');
    if (!Object.hasOwn(pin, 'profile')) fail('Deployment profile pin requires profile (an ID or null).');
    flags(pin.enabled, 'Deployment profile pin.enabled');
  }
  const profile = pin === null ? config.default : pin.profile;
  if (profile !== null && (typeof profile !== 'string' || !Object.hasOwn(config.profiles, profile)))
    fail(unconfiguredProfileMessage(config, profile, pin !== null && pinStateFile));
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
  return { profile, enabled, sources, pinned: pin !== null };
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
  return {
    ...selection,
    environmentVariables,
    connectionReferences,
    diagnostics: profileDiagnostics(unset),
    pagesFile: selection.enabled.pages ? selection.sources.pages : undefined,
    // Hash every active file so external settings changes participate in runtime evidence.
    fingerprint: createHash('sha256')
      .update(JSON.stringify({ profile: selection.profile, enabled: selection.enabled, contents }))
      .digest('hex'),
  };
}

/**
 * The active profile with its EnvironmentVariables limited to the Solution's definitions (`{ schemaName }` rows):
 * types and definitions are never invented, so an entry without a definition changes nothing, is not counted, and is
 * a DEPLOYMENT_PROFILE_VARIABLE_UNDEFINED warning naming the profile and the schema name. Repeatable as the
 * definitions change: it always starts from the entries the profile files loaded.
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
    ...active,
    loadedEnvironmentVariables: loaded,
    environmentVariables,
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

/** Status contains file mappings and counts, never environment-variable values. */
export function deploymentProfilesSummary(config, active) {
  return {
    ...profileSelection(config, active.pinned ? { profile: active.profile, enabled: active.enabled } : null),
    default: config.default,
    defaults: config.enabled,
    required: config.required,
    profiles: Object.entries(config.profiles).map(([id, sources]) => ({ id, sources })),
    counts: {
      environmentVariables: Object.keys(active.environmentVariables).length,
      connectionReferences: active.connectionReferences.length,
    },
    diagnostics: active.diagnostics ?? [],
  };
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
      profiles.push({ id, files, valid: true, diagnostics: loaded.diagnostics });
    } catch (cause) {
      profiles.push({ id, files, valid: false, error: { message: cause.message, ...cause.details } });
    }
  }
  return {
    default: config.default,
    profiles,
    ready: config.default === null || profiles.some((profile) => profile.id === config.default && profile.valid),
  };
}
