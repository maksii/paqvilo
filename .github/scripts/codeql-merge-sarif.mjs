// Merges the results of the two JavaScript CodeQL query jobs of the Security workflow into the one SARIF run a single
// analysis uploads: code scanning rejects an upload with two runs of one tool and category, and two uploads under one
// category would replace each other. Runs without the repository's dependencies, as the workflow runs it.
//
// The merged run has the tool and query packs of the parts, every rule, result, notification, metric and file of
// either part once, and the category of the parts. Whatever refers to a rule, a notification or a file by its
// position is rewritten to the position in the merged run. Anything the script cannot merge exactly ends it with
// an error and without an output file: a part that did not complete, parts of different tools, packs or categories,
// one identifier with two definitions, or a field that differs between the parts and is not known here.
import fs from 'node:fs';
import path from 'node:path';
import { isEntryPoint } from '../../lense/entry-point.mjs';

export class SarifMergeError extends Error {}
const fail = (message) => {
  throw new SarifMergeError(message);
};

// The order of the code units of two texts, which is the order of a sort without a comparison.
const byCodeUnits = (left, right) => (left < right ? -1 : Number(left > right));
/** A value as text that is the same for equal values, whatever the order of their keys. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort(byCodeUnits)
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
const equal = (left, right) => canonical(left) === canonical(right);
const without = (object, keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));

// What names a tool or a query pack: the fields code scanning tells runs apart by. A pack's `locations` say where
// its files were on the runner, which two jobs need not share.
const COMPONENT_IDENTITY = ['name', 'fullName', 'organization', 'version', 'semanticVersion', 'guid'];
// The lists of a tool or a pack that are merged by identifier.
const DESCRIPTOR_LISTS = ['rules', 'notifications'];
// Run properties that belong to the job that wrote a part. The merged run is the work of neither job alone.
const JOB_PROPERTIES = new Set(['jobRunUuid']);

/**
 * The query ids of the `include` filter in the configuration of the listed queries, read line by line because this
 * script has no YAML parser. test/codeql-query-split.test.mjs checks the reading against a parser.
 */
export function listedQueryIds(text) {
  const lines = text.split(/\r?\n/);
  const include = lines.findIndex((line) => /^ {2}- include:\s*$/.test(line));
  if (include < 0 || !/^ {6}id:\s*$/.test(lines[include + 1] ?? ''))
    fail('The configuration of the listed queries has no `include` filter with an `id` list.');
  const ids = [];
  for (const line of lines.slice(include + 2)) {
    const entry = /^ {8}- (\S+)\s*$/.exec(line);
    if (entry) ids.push(entry[1]);
    else if (!/^\s*(?:#.*)?$/.test(line)) break;
  }
  if (!ids.length) fail('The configuration of the listed queries lists no query id.');
  if (new Set(ids).size !== ids.length) fail('The configuration of the listed queries lists a query id twice.');
  return ids;
}

/** The one run of a part, after the checks that it is a complete analysis under the expected category. */
function completeRun(log, name, category) {
  if (!log || typeof log !== 'object' || !Array.isArray(log.runs)) fail(`${name}: not a SARIF log with runs.`);
  if (log.runs.length !== 1) fail(`${name}: ${log.runs.length} runs; an analysis of one language writes one.`);
  const [run] = log.runs;
  if (typeof run?.tool?.driver?.name !== 'string') fail(`${name}: the run names no tool.`);
  if (!Array.isArray(run.results)) fail(`${name}: the run has no results array.`);
  const invocations = run.invocations ?? [];
  if (invocations.length !== 1) fail(`${name}: ${invocations.length} invocations; a completed analysis records one.`);
  if (invocations[0]?.executionSuccessful !== true) fail(`${name}: the analysis did not complete successfully.`);
  const id = run.automationDetails?.id;
  const expected = category.endsWith('/') ? category : `${category}/`;
  if (id !== expected) fail(`${name}: category ${JSON.stringify(id)}, expected ${JSON.stringify(expected)}.`);
  return run;
}

const components = (run) => [run.tool.driver, ...(run.tool.extensions ?? [])];
const ruleIds = (run) => components(run).flatMap((component) => (component.rules ?? []).map((rule) => rule.id));

const componentIdentity = (component) =>
  Object.fromEntries(COMPONENT_IDENTITY.map((key) => [key, component[key] ?? null]));

/**
 * The position in `merged` of the component that a part's component is merged into, which is added when it is new.
 * The tool itself is the first one; a pack is found by its name.
 */
function mergedComponentIndex(merged, component, driver) {
  const index = driver ? 0 : merged.findIndex((entry, at) => at > 0 && entry.component.name === component.name);
  if (index >= 0 && merged[index]) return index;
  merged.push({
    component: without(component, DESCRIPTOR_LISTS),
    rules: new Map(),
    notifications: new Map(),
    written: new Set(),
  });
  return merged.length - 1;
}

/**
 * Adds one list (rules or notifications) of a part's component to the merged component `target`, and records in
 * `places` where each entry is: `from` and `to` are the SARIF positions of the component in the part and in the merge.
 */
function mergeDescriptors(list, component, target, { name, from, to, places }) {
  // A list is written when a part had it, also empty: a single analysis writes the same.
  if (component[list]) target.written.add(list);
  for (const [at, descriptor] of (component[list] ?? []).entries()) {
    if (typeof descriptor?.id !== 'string') fail(`${name}: an entry of ${list} has no id.`);
    const known = target[list].get(descriptor.id);
    if (known && !equal(known.descriptor, descriptor))
      fail(`${name}: ${descriptor.id} is defined differently than in an earlier part.`);
    if (!known) target[list].set(descriptor.id, { descriptor, index: target[list].size });
    places[list].set(`${from}:${at}`, {
      id: descriptor.id,
      component: to,
      index: target[list].get(descriptor.id).index,
    });
  }
}

/**
 * Merges the tool component at `position` of a part into `merged` and records in `places`, the places of that part,
 * where it and its rules and notifications are. `name` names the part and `first` the first part.
 */
function mergeComponent(merged, component, position, { name, first, places }) {
  const driver = position === 0;
  if (typeof component?.name !== 'string') fail(`${name}: a tool component has no name.`);
  const index = mergedComponentIndex(merged, component, driver);
  const target = merged[index];
  if (!equal(componentIdentity(target.component), componentIdentity(component))) {
    const what = driver ? 'the tool' : `pack ${component.name}`;
    fail(`${name}: ${what} differs from that of ${first}.`);
  }
  places.components.set(position - 1, index - 1);
  for (const list of DESCRIPTOR_LISTS)
    mergeDescriptors(list, component, target, { name, from: position - 1, to: index - 1, places });
}

/** A merged component as SARIF writes it: with the lists that a part had, in the merged order. */
function writtenComponent(entry) {
  const component = { ...entry.component };
  for (const list of DESCRIPTOR_LISTS)
    if (entry.written.has(list)) component[list] = [...entry[list].values()].map((value) => value.descriptor);
  return component;
}

/**
 * The tool of the merged run and, for each part, where each of its rules and notifications is in it. The driver is
 * component -1 and the packs follow in the order they are first seen, as SARIF counts them.
 */
function mergeTool(runs, names) {
  const merged = [];
  const places = runs.map(() => ({ rules: new Map(), notifications: new Map(), components: new Map() }));
  for (const [part, run] of runs.entries())
    for (const [position, component] of components(run).entries())
      mergeComponent(merged, component, position, { name: names[part], first: names[0], places: places[part] });
  const [driver, ...extensions] = merged.map((entry) => writtenComponent(entry));
  return {
    tool: extensions.length || runs.some((run) => run.tool.extensions) ? { driver, extensions } : { driver },
    places,
  };
}

/** The files of the merged run and, for each part, the new position of each of its files. */
function mergeArtifacts(runs, names) {
  const merged = new Map();
  const places = runs.map(() => new Map());
  for (const [part, run] of runs.entries())
    for (const [at, artifact] of (run.artifacts ?? []).entries()) {
      const location = artifact?.location;
      if (typeof location?.uri !== 'string') fail(`${names[part]}: file ${at} has no location.`);
      const key = canonical([location.uri, location.uriBaseId ?? null]);
      const rest = { ...artifact, location: without(location, ['index']) };
      const known = merged.get(key);
      if (known && !equal(known.rest, rest)) fail(`${names[part]}: ${location.uri} is described differently.`);
      if (!known) merged.set(key, { rest, index: merged.size });
      places[part].set(at, { uri: location.uri, index: merged.get(key).index });
    }
  const artifacts = [...merged.values()].map(({ rest, index }) => ({
    ...rest,
    location: { ...rest.location, index },
  }));
  return { artifacts, places };
}

/**
 * A copy of a value of a part with every position rewritten: the files that `artifactLocation` objects point to, and
 * the rules and notifications that `rule`, `associatedRule` and `descriptor` objects and `ruleIndex` point to.
 */
function relocated(value, part, name) {
  return relocatedNode(value, { part, name });
}

// The keys whose object refers to a rule or a notification by position: the list it counts in, and what to call it.
const DESCRIPTOR_REFERENCES = new Map([
  ['rule', ['rules', 'a rule reference']],
  ['associatedRule', ['rules', 'a rule reference']],
  ['descriptor', ['notifications', 'a notification']],
]);

/** A reference to a rule or a notification of a part (`list` says which), with its positions in the merged run. */
function descriptorPlace(reference, [list, what], { part, name }) {
  const component = reference.toolComponent?.index ?? -1;
  const result = { ...reference };
  if (reference.toolComponent && Number.isInteger(reference.toolComponent.index)) {
    const moved = part.tool.components.get(component);
    if (moved === undefined) fail(`${name}: ${what} points to a pack the run does not have.`);
    result.toolComponent = { ...reference.toolComponent, index: moved };
  }
  if (!Number.isInteger(reference.index)) return result;
  const place = part.tool[list].get(`${component}:${reference.index}`);
  if (!place) fail(`${name}: ${what} points to position ${reference.index}, which the run does not have.`);
  if (reference.id !== undefined && reference.id !== place.id)
    fail(`${name}: ${what} names ${reference.id} and points to ${place.id}.`);
  result.index = place.index;
  return result;
}

/** An `artifactLocation` of a part that points to a file by position, with the position in the merged run. */
function artifactPlace(location, { part, name }) {
  const place = part.artifacts.get(location.index);
  if (!place) fail(`${name}: a location points to file ${location.index}, which the run does not have.`);
  if (location.uri !== undefined && location.uri !== place.uri)
    fail(`${name}: a location names ${location.uri} and points to ${place.uri}.`);
  return { ...location, index: place.index };
}

/** The relocated value of the property `key` of an object of a part. */
function relocatedProperty(key, child, context) {
  if (key === 'artifactLocation' && child && Number.isInteger(child.index)) return artifactPlace(child, context);
  const reference = DESCRIPTOR_REFERENCES.get(key);
  if (reference && child && typeof child === 'object') return descriptorPlace(child, reference, context);
  return relocatedNode(child, context);
}

/** The merged position of the `ruleIndex` of a result or a notification of a part. */
function ruleIndexPlace(node, context) {
  // `ruleIndex` counts in the pack that `rule.toolComponent` names, or in the tool itself.
  const reference = { id: node.ruleId ?? node.rule?.id, index: node.ruleIndex };
  if (node.rule?.toolComponent) reference.toolComponent = node.rule.toolComponent;
  return descriptorPlace(reference, ['rules', 'a rule index'], context).index;
}

function relocatedNode(node, context) {
  if (Array.isArray(node)) return node.map((child) => relocatedNode(child, context));
  if (!node || typeof node !== 'object') return node;
  const copy = {};
  for (const [key, child] of Object.entries(node)) copy[key] = relocatedProperty(key, child, context);
  if (Number.isInteger(node.ruleIndex)) copy.ruleIndex = ruleIndexPlace(node, context);
  return copy;
}

/** Every value once, in the order first seen. `key` says which values are the same one. */
function union(lists, key = canonical) {
  const seen = new Map();
  for (const list of lists) for (const value of list) if (!seen.has(key(value))) seen.set(key(value), value);
  return [...seen.values()];
}

/**
 * The notifications of the merged invocation. Each part reports what its own queries found and, again, what the
 * database and the CLI report in every analysis of it: of the same notification the merged run keeps as many as the
 * part with the most. A notification with a time is an event of the analysis itself, the same one whatever its time
 * and measurements; the merged run keeps those of the first part that has it.
 */
function mergeNotifications(lists) {
  const key = (notification) =>
    canonical(notification.timeUtc === undefined ? notification : without(notification, ['timeUtc', 'properties']));
  const merged = [];
  const kept = new Map();
  for (const list of lists) {
    const own = new Map();
    for (const notification of list) {
      const identity = key(notification);
      const count = (own.get(identity) ?? 0) + 1;
      own.set(identity, count);
      if (count > (kept.get(identity) ?? 0)) {
        kept.set(identity, count);
        merged.push(notification);
      }
    }
  }
  return merged;
}

/** One field of the merged run that the parts must agree on. */
function agreed(values, what, names) {
  const present = values.map((value, part) => [value, part]).filter(([value]) => value !== undefined);
  for (const [value, part] of present)
    if (!equal(value, present[0][0])) fail(`${names[part]}: ${what} differs from that of ${names[present[0][1]]}.`);
  return present[0]?.[0];
}

/** The keys of every object once, in the order first seen. */
const keysOf = (objects) =>
  union(
    objects.map((object) => Object.keys(object)),
    String,
  );

/** What a part has that refers to a rule, a notification or a file by position, with the positions of the merged run. */
function relocatedPart(run, context, name) {
  const [invocation] = run.invocations;
  return {
    results: relocated(run.results, context, name),
    notifications: relocated(invocation.toolExecutionNotifications ?? [], context, name),
    configuration: relocated(invocation.toolConfigurationNotifications ?? [], context, name),
    metrics: relocated(run.properties?.metricResults ?? [], context, name),
  };
}

/** The invocation of the merged run: the notifications of every part, and every other field as the parts agree on it. */
function mergedInvocation(runs, moved, names) {
  const invocations = runs.map((run) => run.invocations[0]);
  const invocation = { executionSuccessful: true };
  for (const key of keysOf(invocations)) {
    if (key === 'executionSuccessful') continue;
    if (key === 'toolExecutionNotifications')
      invocation[key] = mergeNotifications(moved.map((part) => part.notifications));
    else if (key === 'toolConfigurationNotifications')
      invocation[key] = mergeNotifications(moved.map((part) => part.configuration));
    else
      invocation[key] = agreed(
        invocations.map((entry) => entry[key]),
        `the invocation's ${key}`,
        names,
      );
  }
  return invocation;
}

/** The properties of the merged run: the metrics of every part, and every other one as the parts agree on it. */
function mergedProperties(runs, moved, names) {
  const properties = {};
  for (const key of keysOf(runs.map((run) => run.properties ?? {}))) {
    if (JOB_PROPERTIES.has(key)) continue;
    properties[key] =
      key === 'metricResults'
        ? union(moved.map((part) => part.metrics))
        : agreed(
            runs.map((run) => run.properties?.[key]),
            `the run property ${key}`,
            names,
          );
  }
  return properties;
}

/**
 * Merges the SARIF logs of analyses of one database with different queries into the log of one analysis with all
 * of them. `parts` are `{ name, log }` in the order their content is written; `category` is the code scanning
 * category every part must carry.
 */
export function mergeSarif(parts, { category }) {
  if (parts.length < 2) fail('Merging takes the results of at least two analyses.');
  const names = parts.map((part) => part.name);
  const runs = parts.map((part) => completeRun(part.log, part.name, category));
  const { tool, places: toolPlaces } = mergeTool(runs, names);
  const { artifacts, places: artifactPlaces } = mergeArtifacts(runs, names);
  const moved = runs.map((run, part) =>
    relocatedPart(run, { tool: toolPlaces[part], artifacts: artifactPlaces[part] }, names[part]),
  );
  const invocation = mergedInvocation(runs, moved, names);
  const properties = mergedProperties(runs, moved, names);
  // What the merge itself makes of a run; every other field is one the parts must agree on.
  const made = {
    tool,
    invocations: [invocation],
    artifacts,
    results: union(moved.map((part) => part.results)),
    properties,
  };
  const merged = {};
  for (const key of keysOf(runs))
    merged[key] = Object.hasOwn(made, key)
      ? made[key]
      : agreed(
          runs.map((run) => run[key]),
          `the run's ${key}`,
          names,
        );
  const log = {};
  for (const key of keysOf(parts.map((part) => part.log)))
    log[key] =
      key === 'runs'
        ? [merged]
        : agreed(
            parts.map((part) => part.log[key]),
            `the log's ${key}`,
            names,
          );
  return log;
}

/**
 * Checks that the two parts ran the two sides of the query split: the listed part exactly the listed queries, and
 * the remaining part none of them and at least one other. `listed` are the ids of listedQueryIds.
 */
export function checkQuerySplit({ listed, listedLog, remainingLog }) {
  const ran = (log) => new Set((log?.runs ?? []).flatMap(ruleIds));
  const [listedRan, remainingRan] = [ran(listedLog), ran(remainingLog)];
  const missing = listed.filter((id) => !listedRan.has(id));
  const extra = [...listedRan].filter((id) => !listed.includes(id));
  const repeated = listed.filter((id) => remainingRan.has(id));
  if (missing.length) fail(`The job of the listed queries did not run ${missing.join(', ')}.`);
  if (extra.length) fail(`The job of the listed queries also ran ${extra.join(', ')}.`);
  if (repeated.length) fail(`The job of the remaining queries also ran ${repeated.join(', ')}.`);
  if (!remainingRan.size) fail('The job of the remaining queries ran no query.');
}

const USAGE = `Usage: node .github/scripts/codeql-merge-sarif.mjs --category <category> --queries <configuration>
         --listed <sarif> --remaining <sarif> --output <sarif>
Merges the SARIF files of the two JavaScript CodeQL query jobs into the one run a single analysis uploads.
  --category <category>     the code scanning category both files must carry
  --queries <configuration> the CodeQL configuration of the listed queries (.github/codeql/javascript-listed.yml)
  --listed <sarif>          the result of the job that ran the listed queries
  --remaining <sarif>       the result of the job that ran every other query
  --output <sarif>          the merged file; written only when the merge is complete
Exits 1 without an output file when a file is missing, an analysis did not complete, a job did not run its side of
the split, or the files cannot be merged exactly.`;

function options(args) {
  const names = new Set(['category', 'queries', 'listed', 'remaining', 'output']);
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index].replace(/^--/, '');
    if (!args[index].startsWith('--') || !names.has(name)) fail(`Unknown option ${args[index]}.\n${USAGE}`);
    if (args[index + 1] === undefined || name in values) fail(`Option --${name} takes one value, once.\n${USAGE}`);
    values[name] = args[index + 1];
  }
  for (const name of names) if (!values[name]) fail(`Option --${name} is required.\n${USAGE}`);
  return values;
}

export function main(args) {
  const { category, queries, listed, remaining, output } = options(args);
  const read = (file, what) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      return fail(`${what} is missing (${file}): ${error.code ?? error.message}.`);
    }
  };
  const parse = (file, what) => {
    const text = read(file, what);
    try {
      return JSON.parse(text);
    } catch (error) {
      return fail(`${what} is not JSON (${file}): ${error.message}.`);
    }
  };
  // No earlier output survives a failed merge: the upload step then has no file.
  fs.rmSync(output, { force: true });
  const listedLog = parse(listed, 'The result of the listed queries');
  const remainingLog = parse(remaining, 'The result of the remaining queries');
  const merged = mergeSarif(
    [
      { name: 'the remaining queries', log: remainingLog },
      { name: 'the listed queries', log: listedLog },
    ],
    { category },
  );
  checkQuerySplit({
    listed: listedQueryIds(read(queries, 'The configuration of the listed queries')),
    listedLog,
    remainingLog,
  });
  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(merged));
  const [run] = merged.runs;
  return `Merged ${ruleIds(run).length} rules and ${run.results.length} results into ${output}.`;
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) console.log(USAGE);
  else
    try {
      console.log(main(args));
    } catch (error) {
      if (!(error instanceof SarifMergeError)) throw error;
      // The first line as the annotation of the job, any further line as plain log text.
      console.error(`::error::${error.message}`);
      process.exitCode = 1;
    }
}
