// Where each setting of a site comes from, and what its runtime would use without the declaration: `lense doctor
// --settings`. Values come from the same resolution as a start (mirage/lib/linked-settings.mjs). What applies without a
// declaration is not predicted: the files are resolved and checked again without it (setting-removal.mjs).
import { isDeepStrictEqual } from 'node:util';
import { MIRAGE_SETTINGS } from '../mirage/lib/config-keys.mjs';
import { nameChoices } from '../mirage/lib/close-matches.mjs';
import { deploymentProfileChain } from '../mirage/lib/deployment-profiles.mjs';
import { readPortalFacts } from '../mirage/lib/linked-settings.mjs';
import { observedValue } from '../mirage/lib/observed-settings.mjs';
import { PLATFORM_FACTS } from '../mirage/lib/platform-facts.mjs';
import { isCatalogueOnly } from '../mirage/lib/platform-setting-definitions.mjs';
import { observedForProfile, OBSERVED_KEYS } from '../mirage/lib/project-settings.mjs';
import { OBSERVED_CHOICES } from '../mirage/lib/observed-choices.mjs';
import { readConfiguration, refusalOf, settingLayers, settingsWithout } from './setting-removal.mjs';

const FACTS = Object.keys(PLATFORM_FACTS);
const SCOPES = ['portal', 'project', 'catalogue'];
const OBSERVED_NAMES = [...Object.keys(OBSERVED_CHOICES), ...OBSERVED_KEYS].toSorted((a, b) => a.localeCompare(b));
const placed = ({ at }, ...names) => [at, ...names].filter(Boolean).join('.');

/**
 * The layers of one scope that state a key, the one that wins first. An explicit null hides what is below it: when the
 * null itself wins, `mask` has its layer and the `hidden` ones.
 */
function statedIn(layers, key) {
  const all = layers.filter(({ values }) => values[key] !== undefined);
  const end = all.findIndex(({ values }) => values[key] === null);
  if (end === -1) return { stated: all, mask: null };
  const hidden = all.slice(end + 1).filter(({ values }) => values[key] !== null);
  return { stated: all.slice(0, end), mask: end === 0 && hidden.length ? { layer: all[0], hidden } : null };
}

/** What decides a setting: the `layer` that declares it, or that hides the places in `masks` with a null. */
function decisionOf(layers, key) {
  const { from = SCOPES, scopes } = MIRAGE_SETTINGS[key];
  for (const scope of from.filter((name) => scopes.includes(name))) {
    const { stated, mask } = statedIn(layers[scope], key);
    if (stated.length) return { layer: stated[0] };
    if (mask) return maskOf(mask, [key]);
  }
  return null;
}
const maskOf = ({ layer, hidden }, names) => ({ layer, masks: hidden.map((entry) => placed(entry, ...names)) });

// An item is a `row` of the report, the value that `acts` (compared between two configurations) and, for a declaration,
// the `layer` and the `names` in it to remove. `secret` keeps a value out of the report.
const maskItem = (row, { layer, masks }, names, acts) => ({
  row: { ...row, source: 'default', place: placed(layer, ...names), masks },
  acts,
  layer,
  names,
});

/** The export decides this fact: a deployment profile can change it, and a declaration has no effect. */
function exportedFact(row, decision, plain, profile) {
  const { value, source } = plain?.platformFacts[row.setting] ?? row;
  if (value !== row.value || source !== 'export') Object.assign(row, { source: 'profile', profile });
  if (decision && !decision.masks) row.ignored = [placed(decision.layer, row.setting)];
  return { row, acts: row.value };
}

function factItem(name, { layers, facts, plain, profile }) {
  const { value, source } = facts.platformFacts[name];
  const row = { setting: name, value, source: source === 'configured' ? 'declared' : source };
  const decision = decisionOf(layers, name);
  if (source === 'export') return exportedFact(row, decision, plain, profile);
  if (!decision) return { row, acts: value };
  if (decision.masks) return maskItem(row, decision, [name], value);
  return { row: { ...row, place: placed(decision.layer, name) }, acts: value, layer: decision.layer, names: [name] };
}

/**
 * The layers of each `observed` block, the block that a start reads first, and the nulls that hide a block. A start passes
 * over a block of a portal or a project that resolves to nothing, such as one with only a null.
 */
function observedBlocks(layers, { portal, project }) {
  const blocks = [];
  const masks = [];
  const read = { portal: Boolean(portal?.observed), project: Boolean(project?.observed), catalogue: true };
  for (const scope of SCOPES) {
    const { stated, mask } = statedIn(layers[scope], 'observed');
    if (mask) masks.push(maskOf(mask, ['observed']));
    // A project file does not add to the block of the site that it extends: it replaces it.
    const own = stated.filter(({ isInherited }) => !isInherited);
    blocks.push(
      { block: own, isRead: read[scope] },
      { block: stated.slice(own.length), isRead: read[scope] && !own.length },
    );
  }
  const filled = blocks
    .map(({ block, isRead }) => ({ isRead, block: block.filter(({ values }) => Object.keys(values.observed).length) }))
    .filter(({ block }) => block.length);
  const inForce = filled.find(({ isRead }) => isRead);
  return {
    blocks: [...(inForce ? [inForce] : []), ...filled.filter((entry) => entry !== inForce)].map(({ block }) => block),
    masks,
  };
}

const inObserved = (block) => block.map((layer) => ({ ...layer, values: layer.values.observed }));

/** Each value of one observed setting, the one that wins first, in the block that a start reads. */
function observedStack(block, chain, key) {
  const at = (layer, values, profile = null) => {
    if (!values || !Object.hasOwn(values, key)) return [];
    const names = ['observed', ...(profile === null ? [] : ['profiles', profile]), key];
    return [{ layer, names, value: values[key], profile, place: placed(layer, ...names) }];
  };
  const own = inObserved(block);
  const { stated: profiled } = statedIn(own, 'profiles');
  return [
    ...chain.toReversed().flatMap((id) => profiled.flatMap((layer) => at(layer, layer.values.profiles[id], id))),
    ...own.flatMap((layer) => at(layer, layer.values)),
  ];
}

/** What applies to an observed setting that nobody declares, with the fact that selects it or from which it is inferred. */
function undeclaredValue(key, facts) {
  for (const [fact, { selects, infers }] of Object.entries(facts?.platformFacts ?? {})) {
    if (Object.hasOwn(selects, key)) return { value: selects[key].value, source: fact };
    if (Object.hasOwn(infers, key))
      return { value: infers[key].value, source: fact, inferred: true, evidence: infers[key].evidence };
  }
  return { value: observedValue(null, key) ?? null, source: 'default' };
}

/** A declared value that does not act: `effect` says why, and `effective` is what applies instead. */
function effectOf(key, facts) {
  if (!facts?.withoutEffect(key)) return {};
  return { effect: 'not used', effective: observedValue(null, key) ?? null };
}

function observedItem(key, { observed, blocks, chain, facts }) {
  const [inForce = [], ...shadowed] = blocks;
  const fallback = undeclaredValue(key, facts);
  const ignored = shadowed.flatMap((block) => observedStack(block, chain, key)).map(({ place }) => place);
  const [winner, ...below] = observedStack(inForce, chain, key);
  const base = { setting: `observed.${key}`, ...fallback, ...(ignored.length ? { ignored } : {}) };
  const hidden = below.filter(({ value }) => value !== null).map(({ place }) => place);
  if (winner?.value === null && hidden.length)
    return maskItem(base, { layer: winner.layer, masks: hidden }, winner.names, fallback.value);
  if (!winner || winner.value === null) return { row: base, acts: fallback.value };
  const row = {
    setting: base.setting,
    value: observed?.[key] ?? fallback.value,
    ...(ignored.length ? { ignored } : {}),
    source: 'observed',
    place: winner.place,
    ...(winner.profile === null ? {} : { profile: winner.profile }),
    ...effectOf(key, facts),
  };
  const acts = Object.hasOwn(row, 'effective') ? row.effective : row.value;
  return { row, acts, layer: winner.layer, names: winner.names };
}

const isShown = (value, { redact }) => !redact && ['string', 'number', 'boolean'].includes(typeof value);

/** A declared setting that is no platform fact and no observation. Only a plain value is shown: a mapping can be long. */
function otherItem(key, layers, { platform }) {
  const decision = decisionOf(layers, key);
  if (!decision) return [];
  const { layer, masks } = decision;
  if (masks) return [maskItem({ setting: key }, decision, [key], null)];
  const value = layer.values[key];
  const shown = isShown(value, MIRAGE_SETTINGS[key]);
  const row = { setting: key, ...(shown ? { value } : {}), source: 'declared', place: placed(layer, key) };
  const unused = key === 'platform' ? Object.keys(platform ?? {}).filter((name) => isCatalogueOnly(name)) : [];
  if (unused.length) row.catalogueOnly = unused;
  return [{ row, acts: value, secret: !shown, layer, names: [key] }];
}

/** Every setting of one configuration, by name. `requested` is the deployment profile to report, null for the default. */
async function itemsOf({ configuration, settings }, requested, factsOf) {
  const { deploymentProfiles } = settings;
  const wanted = requested ?? deploymentProfiles?.default ?? null;
  const profile = Object.hasOwn(deploymentProfiles?.profiles ?? {}, wanted) ? wanted : null;
  const layers = settingLayers(configuration, settings.portal);
  const observed = observedForProfile(settings.observed, deploymentProfiles, profile);
  const facts = await factsOf(settings, profile);
  const plain = profile === null ? facts : await factsOf(settings, null);
  const { blocks, masks } = observedBlocks(layers, { portal: settings.portal, project: configuration.project });
  const { mask } = statedIn(inObserved(blocks[0] ?? []), 'profiles');
  const chain = deploymentProfileChain(deploymentProfiles, profile);
  const items = [
    ...(facts ? FACTS.map((name) => factItem(name, { layers, facts, plain, profile })) : []),
    ...OBSERVED_NAMES.map((key) => observedItem(key, { observed, blocks, chain, facts })),
    ...masks.map((entry) => maskItem({ setting: 'observed' }, entry, ['observed'], null)),
    ...(mask ? [maskItem({ setting: 'observed.profiles' }, hiddenProfiles(mask), ['observed', 'profiles'], null)] : []),
    ...Object.keys(MIRAGE_SETTINGS)
      .filter((key) => key !== 'observed' && !FACTS.includes(key))
      .flatMap((key) => otherItem(key, layers, settings)),
  ];
  return { profile, facts, items: new Map(items.map((item) => [item.row.setting, item])) };
}
const hiddenProfiles = (mask) => maskOf(mask, ['observed', 'profiles']);

/** The other settings that act differently after a removal. A value that the report does not show is only named. */
function changesBetween(before, after, removed) {
  const acts = (items, name) => items.get(name)?.acts ?? undefined;
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => name !== removed && !isDeepStrictEqual(acts(before, name), acts(after, name)))
    .map((name) => {
      const secret = before.get(name)?.secret || after.get(name)?.secret;
      const inferred = before.get(name)?.row.inferred || after.get(name)?.row.inferred;
      return {
        setting: name,
        ...(secret ? {} : { from: acts(before, name) ?? null, to: acts(after, name) ?? null }),
        ...(inferred ? { inferred } : {}),
      };
    });
}

/** What applies when the declaration of `item` is removed, `{ invalid }` when a start refuses only the rest, or null if unknown. */
async function withoutDeclaration(item, { before, state, requested, factsOf }) {
  const { setting, masks } = item.row;
  let after;
  try {
    after = await itemsOf(await settingsWithout(state, item.layer, item.names), requested, factsOf);
  } catch (error) {
    if ((await refusalOf(state, item.layer)) === error.message) return null;
    return { invalid: error.message.split('\n')[0] };
  }
  if (before.facts && !after.facts) return null;
  // A block of settings has a row only while it is hidden.
  const uncovered = masks ? { source: 'declared', place: masks[0] } : { source: 'default' };
  const { value, source, place, inferred } = after.items.get(setting)?.row ?? uncovered;
  const changes = changesBetween(before.items, after.items, setting);
  return {
    ...(value === undefined ? {} : { value }),
    source,
    ...(place ? { place } : {}),
    ...(inferred ? { inferred } : {}),
    ...(changes.length || FACTS.includes(setting) ? { changes } : {}),
  };
}

/** Reads the platform facts of each distinct portal once: most removals change none of them. */
function factsReader(sourceCache) {
  const read = new Map();
  return (settings, profile) => {
    const { sourceDir, facts, deploymentProfiles, deploymentProfile, corrections } = settings;
    const key = JSON.stringify([sourceDir, facts, deploymentProfiles, deploymentProfile, corrections, profile]);
    const pin = Object.keys(deploymentProfiles?.profiles ?? {}).length ? { profile } : null;
    if (!read.has(key)) read.set(key, readPortalFacts(settings, { observed: null, sourceCache, pin }));
    return read.get(key);
  };
}

/**
 * `{ profile, settings }` of one site. Each setting has its `value`, its `source` (`export`, `profile`, `declared`,
 * `observed`, the platform fact that selects it, or `default`), the `place` of the declaration, the places that are
 * `ignored`, and `without`: what applies when the declaration is removed, with the other settings that `changes`, or
 * `invalid`, why a start refuses the configuration then. `masks` are the places that a null at `place` hides. `inferred`
 * marks a default that no recording proves, with its `evidence`. A declared value that does not act has its `effect` and
 * the `effective` value, and `catalogueOnly` names the values of `platform` that Mirage only keeps. `profile` is the ID
 * of a deployment profile, or null for the one of a start.
 */
export async function settingSourcesOf({ cfg, project, settings, profile: requested, sourceCache }) {
  const known = Object.keys(settings.deploymentProfiles?.profiles ?? {});
  if (requested !== null && !known.includes(requested))
    throw Object.assign(
      new Error(
        `Unknown deployment profile '${requested}'. ${known.length ? nameChoices(requested, known, 'deployment profiles') : 'The site configures none.'}`,
      ),
      { code: 'invalid_argument' },
    );
  const factsOf = factsReader(sourceCache);
  const state = { configuration: await readConfiguration(cfg, project), settings };
  const before = await itemsOf(state, requested, factsOf);
  const rows = [];
  for (const item of before.items.values()) {
    const without = item.layer ? await withoutDeclaration(item, { before, state, requested, factsOf }) : null;
    rows.push(without ? { ...item.row, without } : item.row);
  }
  return { profile: before.profile ?? settings.deploymentProfile ?? null, settings: rows };
}

const shownValue = (value) => {
  if (value === undefined) return '';
  return ` ${value !== null && typeof value === 'object' ? JSON.stringify(value) : (value ?? 'not set')}`;
};
const SOURCES = { export: 'from the export', default: 'default' };
const sourceText = ({ source, place, profile, masks, inferred }) => {
  if (source === 'profile') return `from the files of deployment profile ${profile}`;
  if (masks) return `default, because null at ${place} hides ${masks.join(', ')}`;
  if (inferred && !place) return `inferred from ${source}`;
  return place ?? SOURCES[source] ?? `selected by ${source}`;
};
const changeText = ({ setting, from, to }) =>
  from === undefined ? setting : `${setting}${shownValue(from)} →${shownValue(to)}`;
function withoutText({ without }) {
  if (!without) return '';
  if (without.invalid) return `; keep it, without it a start refuses the configuration: ${without.invalid}`;
  const changed = without.changes?.length ? `, and ${without.changes.map(changeText).join(', ')}` : '';
  return `; without it:${shownValue(without.value)} (${sourceText(without)})${changed}`;
}

function settingLine(row) {
  const noEffect = row.ignored ? `; no effect: ${row.ignored.join(', ')}` : '';
  const effective = row.effect === 'not used' ? `; not used here, in force:${shownValue(row.effective)}` : '';
  const evidence = row.evidence ? `; ${row.evidence}` : '';
  return `  ${row.setting}${shownValue(row.value)} (${sourceText(row)})${effective}${evidence}${noEffect}${withoutText(row)}`;
}

/** The declared values of `platform` that change nothing at run time. */
function inertLines(settings) {
  const platform = settings.flatMap(({ catalogueOnly = [], place }) => catalogueOnly.map((name) => `${place}.${name}`));
  if (!platform.length) return [];
  return [
    '  declared, but they change nothing at run time:',
    ...platform.map((place) => `    ${place} (Mirage keeps the value and simulates no effect)`),
  ];
}

/** The text of the report: one line for each setting that is not simply a default, and how many have their default. */
export function settingSourceLines({ profile, settings }) {
  const isDefault = ({ setting, source, ignored, place }) =>
    source === 'default' && !ignored && !place && setting.startsWith('observed.');
  const shown = settings.filter((row) => !isDefault(row));
  const selected = profile === null ? 'no deployment profile' : `deployment profile ${profile}`;
  return [
    `settings (${selected}):`,
    ...shown.map((row) => settingLine(row)),
    ...inertLines(shown),
    `  ${settings.length - shown.length} other observed settings have their default`,
  ];
}
