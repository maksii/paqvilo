// The corrections of the Solutions of a run: a column or an environment variable that no Solution exports, the type of a
// plug-in step, a new step, and a value inside the definition of a cloud flow. They change the scanned facts and never a
// source file, before anything reads the scan, so tables, Web API, plug-ins, flows and reports all see one organization.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  COLUMN_TYPES,
  IMAGE_TYPES,
  STEP_MODES,
  STEP_STAGES,
  VARIABLE_TYPES,
  correctionStage,
} from './corrections-targets.mjs';
import { notSelected, replacedText, resultRow } from './corrections-apply.mjs';
import { entryRefusal, isRecordId } from './corrections.mjs';
import { standardTableDef } from './dataverse-standard.mjs';
import { parseExactJson, stringifyExactJson } from './exact-numeric.mjs';
import { importOperationWorkflows } from './exported-operations.mjs';
import { copyStepConstructorSettings, recordStepConstructorSettings } from './plugin-constructor-configuration.mjs';
import { isManagedLayer } from './solution-managed-source.mjs';
import { canonicalPluginKey as canonical } from './solution-plugin-document.mjs';
import { uuidV5 } from './uuid-v5.mjs';

const NAMESPACE = 'a37c1f52-6b0e-4d8f-9c11-5e2f7b9d4a60';
const LCID = 1033;
const lower = (value) => String(value ?? '').toLowerCase();
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const localId = (...parts) => uuidV5(NAMESPACE, parts.map(lower).join(':'));
const changed = (message, detail) => ({ status: 'source-changed', message, detail });
const unneeded = (message, detail) => ({ status: 'not-needed', message, detail });
const DECLARED = 'Declared by a correction, not in the export.';

/** Every fact of one kind in layer order, each with its document. */
const factsOf = (scan, read) =>
  scan.layers.flatMap((layer) =>
    layer.documents.flatMap((document) => (read(document.facts) ?? []).map((fact) => ({ fact, document }))),
  );

/** The scan with `edit` on one layer; the layers of the given scan stay as they are. */
const withLayer = (scan, index, edit) => ({
  ...scan,
  layers: scan.layers.map((layer, at) => (at === index ? edit(layer) : layer)),
});

/** The scan with facts of its own document. A managed Solution would make what the correction declares managed. */
function withFacts(scan, entry, facts) {
  const unmanaged = scan.layers.findLastIndex((layer) => !isManagedLayer(layer));
  const index = unmanaged === -1 ? scan.layers.length - 1 : unmanaged;
  const document = { file: `${entry.file}#${entry.id}`, kind: 'correction', facts, hash: digest(facts) };
  return withLayer(scan, index, (layer) => ({ ...layer, documents: [...layer.documents, document] }));
}

// ---- Columns

const entitiesOf = (scan) => factsOf(scan, (facts) => facts.entities);
const relationshipsOf = (scan) => factsOf(scan, (facts) => facts.relationships).map(({ fact }) => fact);

const hasTable = (scan, table) =>
  Boolean(standardTableDef(table)) ||
  entitiesOf(scan).some(({ fact }) => fact.logicalName === table) ||
  relationshipsOf(scan).some((item) =>
    [item.referencingEntity, item.referencedEntity, item.entity1, item.entity2].includes(table),
  );

function exportedColumn(scan, table, name) {
  const found = entitiesOf(scan)
    .filter(({ fact }) => fact.logicalName === table)
    .flatMap(({ fact, document }) =>
      fact.attributes.filter((item) => item.name === name).map((item) => ({ type: item.type, file: document.file })),
    )
    .at(-1);
  const standard = standardTableDef(table)?.attributes?.[name];
  return found ?? (standard ? { type: standard.type, file: null } : null);
}

function columnFacts(create, table, name) {
  const { type, label, schemaName, required, maxLength, precision, options, optionSet } = create;
  return Object.fromEntries(
    Object.entries({
      name,
      schemaName: schemaName ?? name,
      type: COLUMN_TYPES[type],
      requiredLevel: required ? 'required' : 'none',
      validForCreate: true,
      validForUpdate: true,
      validForRead: true,
      isCustomField: true,
      maxLength: maxLength ?? { string: 100, memo: 2000 }[type],
      precision,
      labels: { [LCID]: label ?? schemaName ?? name },
      optionSetName: optionSet ?? (options ? `${table}_${name}` : undefined),
      optionSet: options && {
        name: `${table}_${name}`,
        type: COLUMN_TYPES[type],
        isGlobal: false,
        displayLabels: { [LCID]: label ?? name },
        options: options.map((item) => ({ value: item.value, labels: { [LCID]: item.label } })),
        states: [],
        statuses: [],
      },
    }).filter(([, value]) => value !== undefined),
  );
}

/** The relationships of a lookup that the export lacks as well. */
function lookupRelationships(scan, { targets = [], relationship, navigation, schemaName }, table, name) {
  const known = relationshipsOf(scan).filter(
    (item) => item.referencingEntity === table && item.referencingAttribute === name,
  );
  return targets
    .filter((target) => !known.some((item) => item.referencedEntity === target))
    .map((target) => ({
      schemaName: relationship ?? `${table}_${name}_${target}`,
      type: 'one-to-many',
      isCustomRelationship: true,
      referencingEntity: table,
      referencedEntity: target,
      referencingAttribute: name,
      referencingAttributeSchemaName: schemaName ?? name,
      ...(targets.length > 1 || navigation
        ? { referencingNavigation: navigation ?? `${schemaName ?? name}_${target}` }
        : {}),
    }));
}

function createColumn(scan, entry) {
  const [table, name] = lower(entry.target.record).split('.');
  const { create } = entry;
  const present = exportedColumn(scan, table, name);
  const detail = { present: present?.type ?? null, wanted: COLUMN_TYPES[create.type] };
  const found = { record: { id: null, name: `${table}.${name}` }, origin: present?.file };
  if (!hasTable(scan, table))
    return { result: { status: 'target-missing', message: `No Solution has the table ${table}.`, detail } };
  if (present)
    return {
      result: {
        ...(present.type === detail.wanted
          ? unneeded('The export now has the column.', detail)
          : changed(`The export has the column with the type ${present.type}.`, detail)),
        ...found,
      },
    };
  const unknown = (create.targets ?? []).find((target) => !hasTable(scan, target));
  if (unknown) return { result: { ...changed(`No Solution has the target table ${unknown}.`, detail), ...found } };
  const choices = factsOf(scan, (facts) => facts.optionSets).map(({ fact }) => lower(fact.name));
  if (create.optionSet && !choices.includes(lower(create.optionSet)))
    return { result: { ...changed(`No Solution has the choice ${create.optionSet}.`, detail), ...found } };
  const facts = {
    entities: [
      {
        logicalName: table,
        labels: {},
        collectionLabels: {},
        attributes: [columnFacts(create, table, name)],
        keys: [],
      },
    ],
    relationships: lookupRelationships(scan, create, table, name),
  };
  return {
    scan: withFacts(scan, entry, facts),
    result: { status: 'applied', message: DECLARED, detail, ...found },
  };
}

// ---- Environment variables

function createVariable(scan, entry, active) {
  const name = lower(entry.target.record);
  const named = (read) => factsOf(scan, read).findLast(({ fact }) => lower(fact.schemaName) === name);
  const definition = named((facts) => facts.envDefinitions);
  const { type, value, label } = entry.create;
  const given = Object.entries(active.loadedEnvironmentVariables ?? active.environmentVariables ?? {}).find(
    ([key]) => lower(key) === name,
  )?.[1];
  const present = given ?? named((facts) => facts.envValues)?.fact.value ?? definition?.fact.defaultValue ?? null;
  const detail = { present, wanted: value ?? null };
  const found = { record: { id: null, name: entry.target.record }, origin: definition?.document.file };
  if (definition) {
    const same = definition.fact.type === VARIABLE_TYPES[type] && (value === undefined || present === value);
    const result = same
      ? unneeded('A Solution now defines the variable.', detail)
      : changed('A Solution now defines the variable; use set with expect to change its value.', detail);
    return { result: { ...result, ...found } };
  }
  if (value !== undefined && given != null && String(given) !== value)
    return {
      result: { ...changed('The profile gives the variable another value; leave create.value out.', detail), ...found },
    };
  const facts = {
    envDefinitions: [
      { schemaName: entry.target.record, labels: { [LCID]: label ?? entry.target.record }, type: VARIABLE_TYPES[type] },
    ],
    envValues: value === undefined ? [] : [{ schemaName: entry.target.record, value }],
  };
  return {
    scan: withFacts(scan, entry, facts),
    result: { status: 'applied', message: DECLARED, detail, ...found },
  };
}

// ---- Plug-in steps

const pluginsOf = (scan, kind) => {
  const records = new Map();
  for (const { fact, document } of factsOf(scan, (facts) => facts.plugins?.[kind]))
    records.set(fact.id, { fact, document });
  return [...records.values()];
};

/** The one record that a name or an id names, or why there is none. */
function single(records, name, what) {
  const found = records.filter(({ fact }) =>
    isRecordId(name) ? fact.id === canonical(name) : lower(fact.name) === lower(name),
  );
  if (found.length === 1) return { found: found[0] };
  return {
    message: found.length
      ? `The Solutions have ${found.length} ${what}s ${name}; use the id.`
      : `No Solution has the ${what} ${name}.`,
  };
}

/** The plug-in type that an entry names, with the facts to add when only its assembly is exported. */
function statedType(scan, { type, assembly }) {
  const owner = assembly === undefined ? null : single(pluginsOf(scan, 'assemblies'), assembly, 'plug-in assembly');
  if (owner?.message) return owner;
  const types = pluginsOf(scan, 'types').filter(({ fact }) => !owner || fact.assemblyId === owner.found.fact.id);
  const { found, message } = single(types, type, 'plug-in type');
  if (found) return { type: found.fact, added: [] };
  if (!owner) return { message: `${message} State type and assembly for a type that the export does not list.` };
  if (isRecordId(type)) return { message };
  const { id: assemblyId } = owner.found.fact;
  const declared = { id: localId('plugintype', assemblyId, type), assemblyId, name: type, friendlyName: null };
  return { type: declared, added: [declared] };
}

/** The exported type of a step, or null when the export has none for it. */
function presentType(scan, step) {
  const types = pluginsOf(scan, 'types').map(({ fact }) => fact);
  return types.find((item) => item.id === step.typeId) ?? types.find((item) => item.name === step.typeName) ?? null;
}

const namesType = (stated, step, type) =>
  [step.typeId, step.typeName, type?.id, type?.name].some((item) => item && lower(item) === lower(stated));

function setStepType(scan, entry) {
  const { found, message } = single(pluginsOf(scan, 'steps'), entry.target.record, 'plug-in step');
  if (!found) return { result: { status: 'target-missing', message } };
  const { fact: step, document } = found;
  const present = presentType(scan, step);
  const detail = { present: present?.name ?? step.typeName ?? step.typeId, wanted: entry.set.type };
  const about = { record: { id: step.id, name: step.name }, origin: document.file, detail };
  if (step.serviceEndpointId) return { result: { ...changed('The step calls a service endpoint.'), ...about } };
  const wanted = statedType(scan, entry.set);
  if (wanted.message) return { result: { ...changed(wanted.message), ...about } };
  if (present?.id === wanted.type.id)
    return { result: { ...unneeded('The step already has the wanted type.'), ...about } };
  const holds = entry.expect === null ? present === null : namesType(entry.expect.type, step, present);
  if (!holds) return { result: { ...changed('The step has neither the expected nor the wanted type.'), ...about } };
  const next = copyStepConstructorSettings(step, {
    ...step,
    typeId: wanted.type.id,
    typeName: wanted.type.name,
    eventHandlerOnly: false,
  });
  const index = scan.layers.findIndex((layer) => layer.documents.includes(document));
  const { plugins } = document.facts;
  const edited = {
    ...document,
    facts: {
      ...document.facts,
      plugins: {
        ...plugins,
        types: [...(plugins.types ?? []), ...wanted.added],
        steps: plugins.steps.map((item) => (item === step ? next : item)),
      },
    },
    hash: digest([document.hash, entry.id, wanted.type]),
  };
  return {
    scan: withLayer(scan, index, (layer) => ({
      ...layer,
      documents: layer.documents.map((item) => (item === document ? edited : item)),
    })),
    result: { status: 'applied', ...about },
  };
}

const stepShape = (step) => [
  lower(step.message),
  step.entity ?? null,
  step.stage,
  step.mode,
  step.rank,
  step.filteringAttributes.map(canonical).toSorted(),
];

function createStep(scan, entry) {
  const { create, target } = entry;
  const existing = pluginsOf(scan, 'steps').filter(({ fact }) => lower(fact.name) === lower(target.record));
  const detail = { present: null, wanted: `${create.message} ${create.table ?? ''} ${create.stage}: ${create.type}` };
  const wanted = statedType(scan, create);
  if (wanted.message) return { result: changed(wanted.message, detail) };
  if (create.table && !hasTable(scan, create.table))
    return { result: changed(`No Solution has the table ${create.table}.`, detail) };
  const id = localId('sdkmessageprocessingstep', target.record);
  const step = {
    id,
    name: target.record,
    typeId: wanted.type.id,
    typeName: wanted.type.name,
    serviceEndpointId: null,
    eventHandlerOnly: false,
    messageId: null,
    message: create.message,
    entity: create.table ?? null,
    messageFilterId: null,
    unfiltered: create.table === undefined,
    stage: STEP_STAGES[create.stage],
    rank: create.rank,
    mode: STEP_MODES[create.mode],
    supportedDeployment: 0,
    enabled: true,
    filteringAttributes: create.filteringAttributes,
    impersonatingUserId: null,
    images: create.images.map(({ alias, type, attributes, messagePropertyName }) => ({
      name: alias,
      alias,
      type: IMAGE_TYPES[type],
      ...(messagePropertyName ? { messagePropertyName } : {}),
      attributes,
    })),
  };
  if (existing.length) {
    const { fact, document } = existing.at(-1);
    const type = presentType(scan, fact);
    const same = isDeepStrictEqual(stepShape(fact), stepShape(step)) && type?.id === wanted.type.id;
    const result = same
      ? unneeded('The export now has the step.', detail)
      : changed('The export has a step of this name with other values.', detail);
    return { result: { ...result, record: { id: fact.id, name: fact.name }, origin: document.file } };
  }
  const settings = create.configuration === undefined ? {} : { unsecureConfiguration: create.configuration };
  const plugins = { types: wanted.added, steps: [recordStepConstructorSettings(step, settings)] };
  return {
    scan: withFacts(scan, entry, { plugins }),
    result: { status: 'applied', message: DECLARED, record: { id, name: step.name }, detail },
  };
}

// ---- Cloud flows

/** The flows of the scan with the layer that each comes from: a later layer replaces the definition of an earlier one. */
async function flowsOf(scan) {
  const flows = new Map();
  for (const [index, layer] of scan.layers.entries())
    for (const [id, flow] of await importOperationWorkflows([layer])) flows.set(id, { id, index, ...flow });
  return [...flows.values()];
}

const pointerKeys = (pointer) =>
  pointer
    .slice(1)
    .split('/')
    .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
const isContainer = (value) => value !== null && typeof value === 'object';
const isMember = (value, key) =>
  Array.isArray(value) ? /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < value.length : Object.hasOwn(value, key);

/** The object that holds the value of a pointer, or null when the definition has none. */
function parentOf(definition, keys) {
  let value = definition;
  for (const key of keys.slice(0, -1)) {
    if (!isContainer(value) || !isMember(value, key)) return null;
    value = value[key];
  }
  return isContainer(value) ? value : null;
}

const jsonText = (value) => (typeof value === 'string' ? value : stringifyExactJson(value));
const shown = (value) => (value === undefined ? null : jsonText(value));
// The numbers of a definition keep their digits, so both sides are compared as they are written.
const sameJson = (left, right) =>
  isDeepStrictEqual(JSON.parse(stringifyExactJson(left)), JSON.parse(stringifyExactJson(right)));

function holdsJson(present, expect) {
  if (expect.absent) return present === undefined;
  if (present === undefined) return false;
  if (expect.sha256) return createHash('sha256').update(jsonText(present)).digest('hex') === expect.sha256;
  return sameJson(present, expect.json);
}

function flowChange(entry, present) {
  if (entry.change === 'replace') {
    if (typeof present !== 'string') return changed('The flow has no text there. Use set with expect.');
    const { text, ...result } = replacedText(present, entry.replace);
    return { ...result, next: text };
  }
  const { set, expect } = entry;
  const detail = { present: shown(present), wanted: set.absent ? null : shown(set.json) };
  if (holdsJson(present, set)) return unneeded('The flow already has the wanted value.', detail);
  if (!holdsJson(present, expect)) return changed('The flow has neither the expected nor the wanted value.', detail);
  return { status: 'applied', detail, next: set.absent ? undefined : parseExactJson(JSON.stringify(set.json)) };
}

function writeMember(parent, key, value) {
  if (value !== undefined) parent[key] = value;
  else if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[key];
}

async function changeFlow(scan, entry) {
  const name = entry.target.record;
  const found = (await flowsOf(scan)).filter((flow) =>
    isRecordId(name) ? flow.id === canonical(name) : lower(flow.name) === lower(name),
  );
  if (found.length !== 1)
    return {
      result: {
        status: 'target-missing',
        message: found.length
          ? `The Solutions have ${found.length} cloud flows ${name}; use the id.`
          : `No Solution has the cloud flow ${name}.`,
      },
    };
  const [flow] = found;
  const about = { record: { id: flow.id, name: flow.name }, origin: flow.file };
  const definition = structuredClone(flow.definition);
  const keys = pointerKeys(entry.field);
  const parent = parentOf(definition, keys);
  if (!parent) return { result: { ...changed(`The flow has nothing at the parent of ${entry.field}.`), ...about } };
  const key = keys.at(-1);
  if (Array.isArray(parent) && !/^(?:0|[1-9]\d*)$/.test(key))
    return { result: { ...changed(`${entry.field} names no item of a list.`), ...about } };
  const { next, ...result } = flowChange(entry, isMember(parent, key) ? parent[key] : undefined);
  if (result.status !== 'applied') return { result: { ...result, ...about } };
  if (Array.isArray(parent) && Number(key) > parent.length)
    return { result: { ...changed(`${entry.field} leaves a gap in the list.`), ...about } };
  writeMember(parent, key, next);
  const text = stringifyExactJson(definition, 2);
  return {
    scan: withLayer(scan, flow.index, (layer) => ({
      ...layer,
      // Both readers of flow definitions look here first (correctedFlowText).
      correctedFlows: { ...layer.correctedFlows, [flow.id]: { file: flow.file, text } },
      documents: [
        ...layer.documents,
        { file: `${entry.file}#${entry.id}`, kind: 'correction', facts: {}, hash: digest(text) },
      ],
    })),
    result: { status: 'applied', ...result, ...about },
  };
}

// ---- All of them

function applySolutionEntry(scan, entry, active) {
  switch (entry.target.table) {
    case 'column':
      return createColumn(scan, entry);
    case 'environmentVariable':
      return createVariable(scan, entry, active);
    case 'pluginStep':
      return entry.change === 'create' ? createStep(scan, entry) : setStepType(scan, entry);
    default:
      return changeFlow(scan, entry);
  }
}

/** The connection references that the Solutions declare, for the corrections of the profile's connections. */
function declaredConnections(scan) {
  const references = new Map();
  for (const { fact, document } of factsOf(scan, (facts) => facts.connectionReferences))
    references.set(lower(fact.logicalName), {
      ...references.get(lower(fact.logicalName)),
      ...fact,
      source: document.file,
    });
  return [...references.values()];
}

/**
 * The scan that a run with the deployment profile `active` works with: the given one, or a copy with the corrections of the
 * Solutions. What became of each of them stays on the plan of the profile (`active.corrections.solution`) for the reports
 * and for the corrections of connections, which read the declared references there.
 */
export async function correctSolution(active, scan) {
  const plan = active?.corrections;
  if (!plan) return scan;
  let current = scan;
  const rows = [];
  for (const entry of plan.entries.filter((item) => correctionStage(item) === 'solution')) {
    const left = notSelected(entry, plan);
    if (left) {
      rows.push(resultRow(entry, { status: 'not-selected', message: left }));
    } else if (scan.layers.length) {
      const { scan: next, result } = await applySolutionEntry(current, entry, active);
      current = next ?? current;
      rows.push(resultRow(entry, result));
    } else rows.push(resultRow(entry, { status: 'target-missing', message: 'This run loads no Solution.' }));
  }
  plan.solution = { rows, connectionReferences: declaredConnections(scan) };
  if (current === scan) return scan;
  // A later start compares the files with the scan of the export, and may only keep what the same corrections made of it.
  return {
    ...current,
    uncorrected: scan,
    correctionsKey: JSON.stringify([solutionCorrectionsKey(plan), rows.map((row) => row.status)]),
  };
}

const entryKey = (entry) => `${entry.file}#${entry.id}`;

/**
 * The same for a portal that shares the organization of another one, whose Solutions they both read. `owner()` is the
 * profile in force of the first portal: its choice decides, so that all portals get one answer. An entry that only this
 * portal has could not reach the plug-ins, flows and tables of the organization, so a start refuses it.
 */
export async function correctSharedSolution(active, owner, scan, { starting = false } = {}) {
  const known = new Set((owner()?.corrections?.entries ?? []).map(entryKey));
  const own = active?.corrections?.entries.find(
    (entry) => correctionStage(entry) === 'solution' && !known.has(entryKey(entry)),
  );
  // While they run, the first portal can read a changed file after this one; it then has this one read again.
  if (own && starting)
    entryRefusal(own)(
      'changes the Solutions of an organization that several portals share. Name its file for the first portal too, or for the whole project.',
    );
  const corrected = await correctSolution(owner(), scan);
  if (active?.corrections)
    Object.defineProperty(active.corrections, 'solution', {
      configurable: true,
      get: () => owner()?.corrections?.solution,
      // A content reload hands the rows on; here they are read where they are.
      set: () => {},
    });
  return corrected;
}

/** What the corrections of the Solutions and of roles say, to tell whether a changed file needs the Solutions again. */
export const solutionCorrectionsKey = (plan) =>
  JSON.stringify(
    (plan?.entries ?? [])
      .filter((entry) => ['solution', 'roles'].includes(correctionStage(entry)))
      .map((entry) => [entry, notSelected(entry, plan)]),
  );
