// Environment variables and connection references that a Solution declares and no source of a profile gives a value: what
// inspect, preflight and compare-profiles say of them, for every configured profile, with what reads each one.
import fs from 'node:fs/promises';
import path from 'node:path';
import { readLocalFileSync } from '../../lense/local-file.mjs';
import { notSelected } from './corrections-apply.mjs';
import { VARIABLE } from './corrections.mjs';
import { loadPortalProfile, withCorrectedVariables } from './deployment-profiles.mjs';
import { importOperationWorkflows } from './exported-operations.mjs';
import { stepConstructorSettings } from './plugin-constructor-configuration.mjs';
import { portalField } from './portal-field.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const SHOWN = 5;

const sourceOf = ({ file, id }) => `${file}#${id}`;
const createsVariable = ({ change, target }) => change === 'create' && target.table === VARIABLE;

/**
 * The variables that exist with each profile, as `(active) => definitions`: those of the Solutions, and those that a
 * correction creates for this profile. `definitions` are the ones of the profile `current`, with what it creates.
 */
function definitionsByProfile(definitions, current) {
  const own = new Set((current?.corrections?.entries ?? []).filter(createsVariable).map(sourceOf));
  const exported = definitions.filter(({ source }) => !own.has(source));
  const known = new Set(exported.map(({ schemaName }) => lower(schemaName)));
  return (active) => {
    const plan = active?.corrections;
    const created = (plan?.entries ?? [])
      .filter((entry) => createsVariable(entry) && !notSelected(entry, plan) && !known.has(lower(entry.target.record)))
      .map((entry) => ({ schemaName: entry.target.record, value: entry.create.value, source: sourceOf(entry) }));
    return [...exported, ...created];
  };
}

/** Every profile that a start can have, corrected; one that cannot be read is reported where it is loaded. */
async function selectableProfiles(source, active, definitionsOf, ids) {
  const { deploymentProfiles: config, deploymentProfile } = source;
  const names = Object.keys(config?.profiles ?? {});
  if (deploymentProfile || !names.length)
    return [{ id: active?.profile ?? deploymentProfile ?? null, active, definitions: definitionsOf(active) }];
  const every = config.default == null ? [null, ...names] : names;
  const profiles = [];
  for (const id of ids ?? every) {
    const loaded = await loadPortalProfile(source, { profile: id }).catch(() => null);
    // The declared connections are those of the same Solutions.
    if (loaded?.corrections) loaded.corrections.solution = active?.corrections?.solution;
    if (!loaded) continue;
    const definitions = definitionsOf(loaded);
    profiles.push({ id, active: withCorrectedVariables(loaded, definitions), definitions });
  }
  return profiles;
}

const hasValue = (values, name) =>
  Object.entries(values ?? {}).some(
    ([key, value]) => lower(key) === lower(name) && value !== null && value !== undefined,
  );
/** Whether the variable exists with a profile and neither its definition nor the profile gives it a value. */
const lacksVariable = (name, { definitions, active }) =>
  definitions.some(
    (item) => lower(item.schemaName) === lower(name) && (item.value ?? '') === '' && (item.defaultValue ?? '') === '',
  ) && !hasValue(active?.environmentVariables, name);

/** The bindings without a value: `{ kind, name, profiles }`, with the profiles that lack it. */
function withoutValue({ references, environmentVariables, profiles }) {
  const lacking = (test) => profiles.filter(test).map(({ id }) => id);
  const declared = profiles.flatMap(({ definitions }) => definitions.map(({ schemaName }) => schemaName));
  const variables = [...new Map(declared.map((name) => [lower(name), name])).values()]
    .filter((name) => !hasValue(environmentVariables, name))
    .map((name) => ({ kind: 'variable', name, profiles: lacking((profile) => lacksVariable(name, profile)) }));
  const connections = references.map(({ logicalName }) => ({
    kind: 'connection',
    name: logicalName,
    profiles: lacking(
      ({ active }) =>
        !(active?.connectionReferences ?? []).some(
          (item) => lower(item.logicalName) === lower(logicalName) && item.connectionId,
        ),
    ),
  }));
  return [...variables, ...connections].filter((binding) => binding.profiles.length);
}

/** The texts of a portal in which a name can stand, as [kind, name, text]. */
export function* portalTexts(portal) {
  // A template is listed by its id and by its name.
  for (const template of new Set(Object.values(portal.templates ?? {})))
    yield ['web template', template.name, template.source];
  for (const [name, value] of Object.entries(portal.snippets ?? {})) yield ['content snippet', name, value];
  for (const page of portal.pages ?? []) yield ['page', page.name, `${page.html ?? ''}\n${page.js ?? ''}`];
  for (const form of portal.forms ?? []) yield ['form', form.name, form.js];
  for (const list of portal.lists ?? []) yield ['list', list.name, list.js];
}

/** The text that the string literals of a DLL hold: a literal is UTF-16, and can start at an even or an odd offset. */
const literalsOf = (bytes) => `${bytes.toString('utf16le')}\n${bytes.subarray(1).toString('utf16le')}`;

/** The DLL that a start would run for a registered assembly: the local build, else the exported file; else null. */
async function assemblyBytes(assembly, { layers, builds, layerFiles }) {
  if (assembly.content) return Buffer.from(assembly.content, 'base64');
  const { assemblyBuildProblem } = await import('./solution-metadata.mjs');
  const { ASSEMBLY_LIMIT, assemblyFileName, readExportedAssembly } = await import('./solution-assembly-content.mjs');
  if (builds && !assemblyBuildProblem(builds, assembly))
    return readLocalFileSync(path.join(builds, `${assembly.name.trim()}.dll`), {
      root: builds,
      maxBytes: ASSEMBLY_LIMIT,
    });
  const name = assemblyFileName(assembly);
  return name ? (readExportedAssembly(layers, layerFiles, assembly, name).bytes ?? null) : null;
}

/** The literals of a DLL do not show which of them its code reads. */
const NEVER_SHOWN = () => false;

/** Plug-in code as readers: the configured C# sources and the DLLs. `unsearched` gets the assemblies without either. */
async function* pluginCode({ assemblies, layers, builds, sources, unsearched }) {
  if (!assemblies.length) return;
  const { exportedAssemblyFiles } = await import('./solution-metadata.mjs');
  const codeOf = sources ? (await import('./plugin-build-sources.mjs')).pluginCodeOf(sources) : () => [];
  const layerFiles = exportedAssemblyFiles();
  for (const assembly of assemblies) {
    const files = codeOf(assembly.name);
    if (files.length) {
      const { csharpReads } = await import('./csharp-name-use.mjs');
      const texts = await Promise.all(files.map(({ file }) => fs.readFile(file, 'utf8').catch(() => '')));
      const readsIn = csharpReads(texts);
      for (const [index, { name }] of files.entries())
        yield ['plug-in source', `${assembly.name}/${name}`, texts[index], readsIn(texts[index])];
    }
    const bytes = await assemblyBytes(assembly, { layers, builds, layerFiles });
    if (bytes) yield ['plug-in assembly', assembly.name, literalsOf(bytes), NEVER_SHOWN];
    else if (!files.length) unsearched.push(assembly.name);
  }
}

async function* readers({ portal, steps, layers, ...code }) {
  for (const record of portal?.records ?? [])
    if (record.kind === 'sitesetting' && Number(portalField(record, 'source', 0)) === 1)
      yield ['site setting', record.name, portalField(record, 'envvar_schema')];
  for (const [, flow] of await importOperationWorkflows(layers))
    yield ['cloud flow', flow.name ?? flow.file, JSON.stringify(flow.definition)];
  for (const step of steps) yield ['plug-in step', step.name, stepConstructorSettings(step).unsecureConfiguration];
  yield* pluginCode({ layers, ...code });
  if (!portal) return;
  yield* portalTexts(portal);
  for (const { name, file } of portal.serverLogics ?? [])
    if (file) yield ['server logic', name, await fs.readFile(file, 'utf8').catch(() => null)];
}

const escaped = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/**
 * What reads each binding and what only names it, by its lower-case name: `{ readBy, namedIn }`. A reader without a test
 * of its own reads what it names.
 */
async function readersOf(names, sources) {
  const found = new Map(names.map((name) => [lower(name), { readBy: [], namedIn: [] }]));
  const pattern = new RegExp(String.raw`(?<![\w-])(?:${names.map(escaped).join('|')})(?![\w-])`, 'gi');
  for await (const [kind, name, text, reads] of readers(sources)) {
    if (typeof text !== 'string') continue;
    for (const key of new Set([...text.matchAll(pattern)].map(([match]) => lower(match)))) {
      const list = found.get(key)[!reads || reads(key) ? 'readBy' : 'namedIn'];
      if (!list.some((item) => item.kind === kind && item.name === name)) list.push({ kind, name });
    }
  }
  return found;
}

const PLUGIN_CODE = new Set(['plug-in assembly', 'plug-in source']);
/** The group of `readByKind` that each kind of reader belongs to; every other kind is a page or a script. */
const GROUPS = {
  'site setting': 'setting',
  'cloud flow': 'cloud flow',
  'plug-in step': 'plug-in',
  'plug-in assembly': 'plug-in',
  'plug-in source': 'plug-in',
};

function byKind(items) {
  const groups = {};
  for (const { kind, name } of items) {
    const group = GROUPS[kind] ?? 'page or script';
    groups[group] ??= [];
    groups[group].push(name);
  }
  return groups;
}

const listed = (items) => {
  const more = items.length > SHOWN ? ` and ${items.length - SHOWN} more` : '';
  return `${items.slice(0, SHOWN).join(', ')}${more}`;
};

const described = (items) => listed(items.map(({ kind, name }) => `${kind} ${name}`));

function readByText({ readBy, namedIn }, unsearched) {
  const named = namedIn.length
    ? ` It is named in ${described(namedIn)}, which does not show that the code reads it.`
    : '';
  if (readBy.length) {
    const only = readBy.every(({ kind }) => PLUGIN_CODE.has(kind));
    return `${only ? 'Only plug-in code reads it:' : 'Read by'} ${described(readBy)}.${named}`;
  }
  const skipped = unsearched.length
    ? ` The code of these plug-in assemblies was not searched, because there is no DLL or source of them: ${listed(unsearched)}.`
    : '';
  return `Nothing in the sources was found that reads it.${named}${skipped}`;
}

const TEXTS = {
  variable: {
    code: 'ENVIRONMENT_VARIABLE_UNDEFINED',
    message: (name, where) =>
      `No default, Solution or profile gives the environment variable ${name} a value ${where}.`,
  },
  connection: {
    code: 'CONNECTION_REFERENCE_UNDEFINED',
    message: (name, where) => `Nothing gives the connection reference ${name} a connection ${where}.`,
  },
};

function finding({ kind, name, profiles }, { use, unsearched, hasProfiles }) {
  const { readBy, namedIn } = use;
  const named = profiles.map((id) => id ?? 'no profile').join(', ');
  const { code, message } = TEXTS[kind];
  const where = hasProfiles ? `with ${named}` : 'here';
  return {
    code,
    // One that nothing reads changes nothing, so it does not fail a check of the warnings.
    severity: readBy.length ? 'warning' : 'info',
    key: name,
    profiles,
    readBy,
    readByKind: byKind(readBy),
    namedIn,
    message: `${message(name, where)} ${readByText(use, unsearched)}`,
  };
}

/**
 * One finding for each declared environment variable without a value and each connection reference without a connection.
 * `source` selects the profiles as loadPortalProfile does and `active` is the loaded one; `solutionData`, `steps` and
 * `assemblies` come from the Solutions, `builds` and `sources` are pluginAssemblyBuilds and pluginAssemblySources,
 * `layers` are those of the scan, `environmentVariables` the values of the project; `ids` limits the
 * profiles.
 */
export async function undefinedBindings({
  source,
  active,
  solutionData,
  steps = [],
  assemblies = [],
  builds = null,
  sources = null,
  layers = [],
  portal = null,
  environmentVariables = {},
  ids,
}) {
  const references = solutionData.schema?.connectionReferences ?? [];
  if (!references.length && !solutionData.environmentVariables?.length && !active?.corrections) return [];
  const definitionsOf = definitionsByProfile(solutionData.environmentVariables ?? [], active);
  const profiles = await selectableProfiles(source, active, definitionsOf, ids);
  const bindings = withoutValue({ references, environmentVariables, profiles });
  if (!bindings.length) return [];
  const unsearched = [];
  const uses = await readersOf(
    bindings.map(({ name }) => name),
    { portal, steps, layers, assemblies, builds, sources, unsearched },
  );
  const hasProfiles = profiles.some(({ id }) => id !== null);
  return bindings.map((binding) => finding(binding, { use: uses.get(lower(binding.name)), unsearched, hasProfiles }));
}
