// The rules, table permissions, personas and web role memberships that the datasets of a state supply. As for the rows
// (dataset-layers.mjs), the state records all that each dataset supplies, also what another one had first. Every change of the
// datasets works out again who supplies an entry: what was there without a dataset wins, then the first dataset in the order of
// the startup profile. So a kept state has the entries of a new one. What a person changed or deleted stays as it is until a
// dataset that changes has the entry too.
//
// A receipt holds it as `added.access`, one JSON text, and the IDs of the entries that the dataset won by section.
// `provenance.datasetGroupsOver` has the persona groups that were there first, with the texts that a dataset replaced.
import { isDeepStrictEqual } from 'node:util';
import { isDatasetPermission } from './dataset-permissions.mjs';
import { roleKey, ruleDigest } from './dataset-receipt.mjs';
import { restoreConfiguredRules } from './permission-source.mjs';
import { mergePersonaCatalogs, validatePersonaCatalog } from './persona-catalog.mjs';
import { configureContactRoles, grantContactRoles } from './site-tables.mjs';

const CATALOG = ['groups', 'subgroups', 'personas', 'contexts', 'scenarios'];
const idOf = ({ id }) => id;
const keyed = (entries, keyOf = idOf) => new Map((entries ?? []).map((entry) => [keyOf(entry), entry]));
// The first of several entries with one ID counts.
const offered = (entries = [], keyOf) => {
  const first = keyed(entries.toReversed(), keyOf);
  return new Map([...first].toReversed());
};

/**
 * What a dataset supplies, as its receipt keeps it. `catalogs` are `[catalogue, groupMetadata]`, that of its base preset first,
 * and so are the `permissions`; additive ones are not among them, as they never share an ID.
 */
export function accessText({ rules = [], permissions = [], catalogs = [], roles = [] }) {
  const sections = { rules, permissions: permissions.filter(({ id }) => id), catalogs, roles };
  const filled = Object.entries(sections).filter(([, entries]) => entries.length);
  return filled.length ? JSON.stringify(Object.fromEntries(filled)) : undefined;
}

// The entries of a catalogue by section. A subgroup has the ID of its group before its own.
function catalogEntries(catalog) {
  const withoutSubgroups = (group) => {
    const entry = { ...group };
    delete entry.subgroups;
    return entry;
  };
  const groups = catalog?.groups ?? [];
  const subgroups = groups.flatMap(({ id, subgroups = [] }) => subgroups.map((entry) => [`${id}/${entry.id}`, entry]));
  return {
    groups: new Map(groups.map((group) => [group.id, withoutSubgroups(group)])),
    subgroups: new Map(subgroups),
    personas: keyed(catalog?.personas, ({ key }) => key),
    contexts: keyed(catalog?.contexts),
    scenarios: keyed(catalog?.scenarios),
  };
}

/** One dataset: what it supplies, and the IDs that it won as `claims`. */
function layerOf(id, { pluginIds, added }) {
  const { rules, permissions, catalogs = [], roles } = added.access ? JSON.parse(added.access) : {};
  const offers = { rules: offered(rules), permissions: offered(permissions), roles: offered(roles, roleKey) };
  const parts = catalogs.map(([catalog]) => catalogEntries(catalog));
  for (const section of CATALOG) offers[section] = new Map(parts.flatMap((part) => [...part[section]]));
  const claims = { rules: pluginIds, permissions: added.permissions, roles: added.contactRoles };
  for (const section of CATALOG) claims[section] = added[section];
  return { id, catalogs, offers, claims };
}

/** Whether a dataset replaces the texts of a persona group that another one, or the state, has. */
const refines = ({ catalogs }, group) =>
  catalogs.some(([catalog, mode]) => mode === 'slice' && catalog.groups.some(({ id }) => id === group));

const assembled = (entries, subgroups) => {
  const byGroup = Map.groupBy(subgroups, ([key]) => key.split('/')[0]);
  return [...entries.values()].map((group) => {
    const own = byGroup.get(group.id)?.map(([, entry]) => entry);
    return own ? { ...group, subgroups: own } : group;
  });
};

/** One change of the access parts: see stackAccess(). */
class AccessChange {
  constructor(state, { next = new Map(), order, portal, permissions = true, rules = true, stays = () => false }) {
    Object.assign(this, { state, next, portal, sections: { permissions, rules } });
    const { datasetSlices = [], datasetSliceDetails: details = {} } = state.provenance ?? {};
    this.before = datasetSlices.map((id) => layerOf(id, details[id]));
    const applied = new Map(this.before.map((layer) => [layer.id, layer]));
    for (const [id, receipt] of next)
      if (!receipt && rules) this.leaveRules(applied.get(id), (rule) => stays(id, rule));
    this.after = order.map((id) => (next.get(id) ? layerOf(id, next.get(id)) : applied.get(id)));
    this.owned = Object.fromEntries(
      ['rules', 'permissions', 'roles', ...CATALOG].map((section) => [
        section,
        new Set(this.before.flatMap(({ claims }) => claims[section] ?? [])),
      ]),
    );
    this.won = new Map(this.after.map(({ id }) => [id, {}]));
  }

  run() {
    restoreConfiguredRules(this.state);
    if (this.sections.rules) this.changeRules();
    if (this.sections.permissions) this.changePermissions();
    else this.keepClaims('permissions');
    if (this.portal) this.changeRoles();
    else this.keepClaims('roles');
    this.changeCatalog();
    return this.store();
  }

  // A changed rule of a dataset that goes stays: from now on it is one of the state.
  leaveRules(layer, stays) {
    const rules = keyed(this.state.plugins);
    layer.claims.rules = layer.claims.rules?.filter((id) => !rules.has(id) || !stays(rules.get(id)));
  }

  keepClaims(section) {
    for (const { id, claims } of this.after) this.won.get(id)[section] = claims[section] ?? [];
  }

  isFirst(section, id) {
    return !this.owned[section].has(id);
  }

  /** Who supplies each entry of `section` that is not one of the state: `{ value, from, place }` by ID. */
  suppliers(section, layers, first) {
    const suppliers = new Map();
    for (const { id: from, offers } of layers)
      for (const [id, value] of offers[section])
        if (!first.has(id) && !suppliers.has(id)) suppliers.set(id, { value, from, place: suppliers.size });
    return suppliers;
  }

  hasChanged(section, id) {
    return this.after.some((layer) => this.next.has(layer.id) && layer.offers[section].has(id));
  }

  /**
   * The entries that a section has now, from the `current` ones: `was` and `is` have the supplier of each. `isOther(id)` says
   * that the value is another one although its supplier is the same.
   */
  resolve(section, current, was, is, isOther = () => false) {
    const entries = new Map(current);
    for (const id of was.keys()) if (!is.has(id)) entries.delete(id);
    for (const [id, { value, from }] of is)
      if (!current.has(id)) {
        if (this.hasChanged(section, id)) entries.set(id, value);
      } else if (this.next.has(from) || was.get(id)?.from !== from || isOther(id)) entries.set(id, value);
    for (const { id } of this.after)
      this.won.get(id)[section] = [...is]
        .filter(([key, { from }]) => from === id && entries.has(key))
        .map(([key]) => key);
    return entries;
  }

  // A list in which the entries of the datasets have the order of the profile, in the places that such entries have.
  changeList(section, list) {
    const current = keyed(list.filter(({ id }) => id));
    const first = new Set([...current.keys()].filter((id) => this.isFirst(section, id)));
    const was = this.suppliers(section, this.before, first);
    const is = this.suppliers(section, this.after, first);
    const entries = this.resolve(section, current, was, is);
    const changed = new Set([...current.keys(), ...entries.keys()].filter((id) => entries.get(id) !== current.get(id)));
    const places = list.map((entry) => entry.id ?? entry);
    for (const { id: dataset } of this.after) {
      const added = this.won.get(dataset)[section].filter((id) => !current.has(id));
      if (added.length) places.splice(this.placeOf(section, places, dataset), 0, ...added);
    }
    const isOwned = (place) => entries.has(place) && is.has(place);
    const sorted = places.filter((place) => isOwned(place)).toSorted((a, b) => is.get(a).place - is.get(b).place);
    return {
      changed,
      list: places
        .filter((place) => typeof place !== 'string' || entries.has(place))
        .map((place) => (isOwned(place) ? sorted.shift() : place))
        .map((place) => (typeof place === 'string' ? entries.get(place) : place)),
    };
  }

  // Where new entries go: to those that the dataset had, else before those of a later dataset, else to the end.
  placeOf(section, places, dataset) {
    const had = new Set(this.before.find(({ id }) => id === dataset)?.claims[section]);
    const own = places.findIndex((place) => had.has(place));
    if (own >= 0) return own;
    const index = this.after.findIndex(({ id }) => id === dataset);
    const later = new Set(this.after.slice(index + 1).flatMap(({ claims }) => claims[section] ?? []));
    const next = places.findIndex((place) => later.has(place));
    return next < 0 ? places.length : next;
  }

  changeRules() {
    const { state } = this;
    if (![...this.before, ...this.after].some(({ offers }) => offers.rules.size)) return this.keepClaims('rules');
    const { list, changed } = this.changeList('rules', state.plugins ?? []);
    state.plugins = list;
    if (Object.keys(state.pluginBatchUndo?.rules ?? {}).some((id) => changed.has(id))) delete state.pluginBatchUndo;
    this.changedRules = changed;
  }

  // The compiled additive permissions have their dataset in them.
  changePermissions() {
    const { state } = this;
    const isStale = (rule) => isDatasetPermission(rule) && this.next.has(rule.provenance.sliceId);
    const rules = state.permissions.filter((rule) => !isStale(rule));
    const { list } = this.changeList(
      'permissions',
      rules.filter((rule) => !isDatasetPermission(rule)),
    );
    state.permissions = [...list, ...rules.filter((rule) => isDatasetPermission(rule))];
    const grants = Object.entries(state.datasetPermissions ?? {}).filter(([id]) => !this.next.has(id));
    const place = new Map(this.after.map(({ id }, index) => [id, index]));
    if (grants.length)
      state.datasetPermissions = Object.fromEntries(grants.toSorted(([a], [b]) => place.get(a) - place.get(b)));
    else delete state.datasetPermissions;
  }

  changeRoles() {
    const { state, portal } = this;
    const current = keyed(state.simulator?.contactRoles, roleKey);
    const first = new Set([...current.keys()].filter((id) => this.isFirst('roles', id)));
    const was = this.suppliers('roles', this.before, first);
    const is = this.suppliers('roles', this.after, first);
    const entries = this.resolve('roles', current, was, is);
    const kept = [...current].filter(([id]) => entries.has(id)).map(([, entry]) => entry);
    if (kept.length < current.size) configureContactRoles(portal, state, kept);
    const added = [...entries].filter(([id]) => !current.has(id)).map(([, entry]) => entry);
    if (added.length) grantContactRoles(portal, state, added);
  }

  // The catalogue without the entries of the datasets, with the texts that its groups had before.
  firstCatalog() {
    const { personaCatalog: catalog, provenance } = this.state;
    if (!catalog) return undefined;
    const over = keyed(provenance?.datasetGroupsOver);
    const entries = catalogEntries(catalog);
    const only = (section) => [...entries[section]].filter(([id]) => this.isFirst(section, id));
    const texts = catalogEntries({ groups: [...over.values()] });
    const original = (section) => new Map(only(section).map(([id, entry]) => [id, texts[section].get(id) ?? entry]));
    return {
      version: 1,
      groups: assembled(original('groups'), original('subgroups')),
      ...Object.fromEntries(
        ['personas', 'contexts', 'scenarios']
          .filter((section) => catalog[section])
          .map((section) => [section, only(section).map(([, entry]) => entry)]),
      ),
    };
  }

  changeCatalog() {
    if (![...this.before, ...this.after].some(({ catalogs }) => catalogs.length)) return;
    const { state } = this;
    const first = this.firstCatalog();
    const replay = (layers) => {
      let result = first;
      for (const [catalog, groupMetadata] of layers.flatMap(({ catalogs }) => catalogs))
        result = mergePersonaCatalogs(result, catalog, { groupMetadata });
      return result;
    };
    const was = catalogEntries(replay(this.before));
    const now = replay(this.after);
    const is = catalogEntries(now);
    const current = catalogEntries(state.personaCatalog);
    const firsts = catalogEntries(first);
    const result = {};
    for (const section of CATALOG) {
      // The replay has the texts and the order; who supplies an entry is the same rule as for the lists.
      const supplied = (layers, entries) => {
        const owners = this.suppliers(section, layers, new Set());
        const valued = [...entries[section]].map(([id, value]) => [
          id,
          { value, from: firsts[section].has(id) ? undefined : owners.get(id)?.from },
        ]);
        return new Map(valued);
      };
      const isOther = (id) =>
        !isDeepStrictEqual(was[section].get(id), is[section].get(id)) || this.isRefined(section, id);
      const entries = this.resolve(
        section,
        current[section],
        supplied(this.before, was),
        supplied(this.after, is),
        isOther,
      );
      result[section] = new Map(
        [...is[section].keys()].filter((id) => entries.has(id)).map((id) => [id, entries.get(id)]),
      );
    }
    this.keepUsed(result, current);
    this.noteGroups(first);
    this.storeCatalog(result, now);
  }

  isRefined(section, id) {
    const group = section === 'groups' ? id : id.split('/')[0];
    return (
      ['groups', 'subgroups'].includes(section) &&
      this.after.some((layer) => this.next.has(layer.id) && refines(layer, group))
    );
  }

  // What a remaining scenario or persona names stays.
  keepUsed(result, current) {
    const keep = (section, id) => {
      if (!result[section].has(id) && current[section].has(id)) result[section].set(id, current[section].get(id));
    };
    for (const { persona } of result.scenarios.values()) keep('personas', persona);
    for (const { group, subgroup, context } of [...result.personas.values(), ...result.scenarios.values()])
      for (const [section, id] of [
        ['groups', group],
        ['subgroups', `${group}/${subgroup}`],
        ['contexts', context],
      ])
        keep(section, id);
  }

  noteGroups(first) {
    const over = (first?.groups ?? []).filter(({ id }) => this.after.some((layer) => refines(layer, id)));
    const { provenance } = this.state;
    if (over.length) this.state.provenance = { ...provenance, datasetGroupsOver: over };
    else delete provenance?.datasetGroupsOver;
  }

  storeCatalog(result, now) {
    const { state } = this;
    if (!now && !result.groups.size) {
      delete state.personaCatalog;
      return;
    }
    const catalog = {
      version: 1,
      groups: assembled(result.groups, result.subgroups),
      personas: [...result.personas.values()],
      ...(now?.contexts || result.contexts.size ? { contexts: [...result.contexts.values()] } : {}),
      ...(now?.scenarios ? { scenarios: [...result.scenarios.values()] } : {}),
    };
    state.personaCatalog = validatePersonaCatalog(catalog, 'Merged state');
  }

  /** Writes the claims into the receipts of the applied datasets, and answers those of the new ones. */
  store() {
    const details = { ...this.state.provenance?.datasetSliceDetails };
    const records = {};
    for (const { id } of this.after) {
      const { rules = [], roles = [], ...sections } = this.won.get(id);
      const claims = Object.fromEntries(
        Object.entries({ ...sections, contactRoles: roles }).filter(([, ids]) => ids.length),
      );
      if (this.next.has(id)) records[id] = { pluginIds: rules, claims };
      else details[id] = this.withClaims(details[id], rules, claims);
    }
    if (Object.keys(details).length) this.state.provenance = { ...this.state.provenance, datasetSliceDetails: details };
    return records;
  }

  withClaims(receipt, pluginIds, claims) {
    const added = { ...receipt.added };
    for (const section of ['permissions', 'contactRoles', ...CATALOG]) delete added[section];
    const next = { ...receipt, added: { ...added, ...claims } };
    delete next.pluginIds;
    if (pluginIds.length) next.pluginIds = pluginIds;
    if (next.asApplied) next.asApplied = this.withDigests(next.asApplied, pluginIds);
    return next;
  }

  // A temporary dataset takes over the rule of another one: no person changed it.
  withDigests(asApplied, pluginIds) {
    const rules = keyed(this.state.plugins);
    const taken = pluginIds.filter((id) => this.changedRules?.has(id));
    return {
      ...asApplied,
      rules: { ...asApplied.rules, ...Object.fromEntries(taken.map((id) => [id, ruleDigest(rules.get(id))])) },
    };
  }
}

/**
 * Changes the access parts of the datasets of a state. `next` maps the ID of each dataset that changes to the
 * `{ added: { access } }` of its new receipt, or to null when it goes; `order` has the IDs in their new order. `stays(id, rule)`
 * says that a rule of a dataset that goes stays. Without `portal` the web role memberships stay, and `permissions: false` and
 * `rules: false` leave those as they are.
 *
 * Answers `{ pluginIds, claims }` for each new dataset, the parts of its receipt.
 */
export const stackAccess = (state, change) => new AccessChange(state, change).run();
