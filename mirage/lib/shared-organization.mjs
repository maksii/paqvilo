// One set of transaction, persistence and organization services. Each portal owns its request-facing
// providers. A request may suspend during an SDK call and resume after another site served a request.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { atSourceRoot, combinedLaunchSettings } from './launch-settings.mjs';
import { PORTAL_ENTRY_OPTIONS } from './runtime-option-names.mjs';
import { OWN_ORIGIN } from './runtime-origin.mjs';
import { mergeProviders } from './startup-profiles.mjs';

export function sharedOrganizationHost() {
  const scopes = new AsyncLocalStorage();
  const primary = {};
  const projections = [];
  const current = () => scopes.getStore() ?? primary;
  const bindStore = (store) => {
    // All ordinary store fields (including the transaction queue, committed events, counters and indexes)
    // belong to the organization. Only the portal integration points depend on the originating listener.
    for (const name of [
      'virtualTables',
      'observed',
      'portalAuthorization',
      'onCommitted',
      'onSave',
      'onRuleEvaluated',
      'presetLibrary',
    ]) {
      primary[name] = store[name];
      Object.defineProperty(store, name, {
        configurable: true,
        get: () => current()[name],
        set: (value) => {
          current()[name] = value;
        },
      });
    }
    Object.defineProperty(store, 'portalPermissions', {
      get: () => current().permissions?.() ?? store.state.permissions,
    });
  };
  return {
    bindStore,
    current,
    projections,
    siteTables: [],
    // Every portal is loaded.
    complete: false,
    companionPortals: [],
    datasetLayers: [],
    portals: [],
    sourceFolders: [],
    permissionViews: [],
    profiles: [],
    refreshers: [],
    // What the portals after the first do when its corrections of the Solutions changed.
    solutionReaders: [],
    attach: (fn) => scopes.run({}, fn),
    // Server callbacks need an explicit scope even when a host invokes them from a different async resource.
    bind(fn) {
      const site = current();
      return (...args) => scopes.run(site, fn, ...args);
    },
  };
}

/**
 * The site tables (data.mjs setSiteTables) of one site with those of its siblings: the organization holds the web role
 * memberships of every site, whichever site or service reads them. `providers` grows while the sites start.
 */
export function sharedSiteTables(own, providers) {
  let parts = [],
    merged = null;
  return () => {
    const next = [own, ...providers.filter((provider) => provider !== own)].map((provider) => provider());
    if (merged && next.length === parts.length && next.every((part, index) => part === parts[index])) return merged;
    parts = next;
    merged = next.length === 1 ? next[0] : mergeSiteTables(next);
    return merged;
  };
}
function mergeSiteTables(parts) {
  const tables = {},
    relationships = {};
  for (const part of parts) {
    for (const [logical, table] of Object.entries(part.tables)) {
      const { idColumn } = table.mapping;
      const seen = new Set(tables[logical]?.rows.map((row) => row[idColumn]));
      tables[logical] = {
        ...table,
        ...tables[logical],
        rows: [...(tables[logical]?.rows ?? []), ...table.rows.filter((row) => !seen.has(row[idColumn]))],
      };
    }
    for (const [logical, navigations] of Object.entries(part.relationships ?? {}))
      relationships[logical] = { ...navigations, ...relationships[logical] };
  }
  return { ...parts[0], tables, relationships };
}

// A single model-driven mutation observer needs the union of the exported site management rows.
// Merge fresh projections only; never change the imported portal or its export.
export function sharedManagementTables(providers) {
  const tables = {};
  for (const provide of providers) {
    for (const [logical, table] of Object.entries(provide())) {
      const existing = tables[logical];
      if (!existing) {
        tables[logical] = table;
        continue;
      }
      const seen = new Set(existing.rows.map((row) => row[table.idColumn]));
      for (const row of table.rows) {
        if (seen.has(row[table.idColumn]))
          throw new Error(`The shared organization has duplicate ${logical} id ${row[table.idColumn]}.`);
        existing.rows.push(row);
      }
      Object.assign(existing.fields, table.fields);
      existing.protectedIds.push(...table.protectedIds);
    }
  }
  return tables;
}

/** The part of a sibling's settings that createSimulator takes: the first site supplies those of the organization. */
export const portalEntryOptions = (settings) =>
  Object.fromEntries(Object.entries(settings).filter(([name]) => PORTAL_ENTRY_OPTIONS.includes(name)));

/** Every setting of the sibling sites. A start compares all of them with those of the running group. */
export async function additionalPortalOptions(cfg, args, cwd) {
  const members = cfg?.site?.organization?.portals;
  if (!members) return [];
  const { loadConfig } = await import('../../lense/config.mjs');
  const { runtimeOptions, configuredSettingKeys } = await import('./config-keys.mjs');
  return Promise.all(
    members
      .filter((site) => site !== cfg.siteName)
      .map(async (site) => {
        const member = await loadConfig({ cwd, site, config: cfg.configFile, repo: args.repo, portals: 'selected' });
        const catalogue = member.mirageConfig;
        // A named profile can span sites. A sibling without that profile retains its own defaults.
        const selection = Object.hasOwn(catalogue.profiles ?? {}, args.profile)
          ? {
              profile: args.profile,
              'dataverse-enabled': args['dataverse-enabled'],
              'dataverse-port': args['dataverse-port'],
            }
          : {};
        return {
          ...runtimeOptions({ catalogue, args: { ...selection, corrections: args.corrections } }),
          setup: { config: cfg.configFile, site },
          configuredSettings: configuredSettingKeys({ catalogue }),
          sourceDir: member.sourceDir,
          origin: /^https:\/\//i.test(member.origin) ? member.origin : null,
          port: catalogue.port ?? 0,
        };
      }),
  );
}

/** The launch settings (launchChoices) of a start, combined over the sites of its shared organization. */
export async function launchSettingsOf(cfg, args, project = null) {
  const settings = await combinedSettingsOf(cfg, args, project);
  return { ...settings, preStart: atSourceRoot(settings.preStart, cfg.sourceRoot) };
}

async function combinedSettingsOf(cfg, args, project) {
  const { launchChoices } = await import('./config-keys.mjs');
  const own = launchChoices(args, { project, catalogue: cfg.mirageConfig });
  const members = project ? null : cfg.site?.organization?.portals;
  if (!members) return own;
  const { catalogueFolders, loadCatalogue, resolveMirageConfig } = await import('../../lense/config.mjs');
  const catalogue = loadCatalogue({ config: cfg.configFile, repo: args.repo });
  return combinedLaunchSettings(
    members.map((site) =>
      site === cfg.siteName
        ? own
        : launchChoices(args, {
            catalogue: resolveMirageConfig(catalogue.sites[site].mirage, catalogueFolders(catalogue)),
          }),
    ),
  );
}

function sharedValues(maps, field, kind) {
  const values = new Map();
  for (const map of maps) {
    for (const [name, value] of Object.entries(map ?? {})) {
      const key = field === 'environmentVariables' ? name.toLowerCase() : name;
      if (values.has(key) && !isDeepStrictEqual(values.get(key)[1], value))
        throw new Error('Conflicting shared ' + kind + ' ' + field + '.' + name + '.');
      values.set(key, [name, value]);
    }
  }
  return values.size ? Object.fromEntries(values.values()) : undefined;
}
const sharedProfileValues = (portals, field) =>
  sharedValues(
    portals.map(({ startupProfile }) => startupProfile?.[field]),
    field,
    'startup profile setting',
  );

/** The `providers` of the startup profiles of all sites. Two profiles agree when it does not matter which one comes last. */
function sharedProfileProviders(portals) {
  const profiles = portals.map(({ startupProfile }) => startupProfile?.providers).filter(Boolean);
  return profiles.reduce((shared, providers) => {
    const merged = mergeProviders(shared, providers),
      reversed = mergeProviders(providers, shared);
    const conflict = Object.keys(merged).find((name) => !isDeepStrictEqual(merged[name], reversed[name]));
    if (conflict) throw new Error('Conflicting shared startup profile setting providers.' + conflict + '.');
    return merged;
  }, {});
}

// One Dataverse listener, operation catalogue, rule list and set of environment values serve all sites.
export function sharedStartupSettings(primary, siblings) {
  const portals = [primary, ...siblings];
  const providers = sharedProfileProviders(portals);
  const dataverse = sharedProfileValues(portals, 'dataverse');
  const environmentVariables = sharedProfileValues(portals, 'environmentVariables');
  return {
    ...(Object.keys(providers).length && { providers: mergeProviders(primary.providers, providers) }),
    ...(dataverse && { dataverse: { ...primary.dataverse, ...dataverse } }),
    ...(environmentVariables && { environmentVariables: { ...primary.environmentVariables, ...environmentVariables } }),
    // `operations` and `pluginRules` of the startup profiles, then the `operations` setting of the sites.
    operations: sharedProfileValues(portals, 'operations'),
    pluginRules: sharedProfileValues(portals, 'pluginRules'),
    operationSetting: sharedValues(
      portals.map(({ operations }) => operations),
      'operations',
      'setting',
    ),
  };
}

// One base is applied by the owner. Compare profile declarations before considering the explicit
// launch override, so --preset can replace a common base without creating an apparent conflict.
export function sharedStartupPreset(primary, siblings) {
  const base = primary.startupProfile?.preset ?? primary.preset;
  for (const { startupProfile } of siblings)
    if (startupProfile?.preset && startupProfile.preset !== base)
      throw new Error('Shared organization startup profiles require the same base preset.');
  return primary.preset ?? base;
}

// A sibling may choose its own site settings. The parent supplies the organization, packs and launch controls.
// In particular an omitted setting must not inherit another listener's identity provider or observed behavior.
export function sharedPortalOptions(primary, portal) {
  const options = { ...primary };
  for (const key of PORTAL_ENTRY_OPTIONS) options[key] = portal[key];
  // The socket belongs to the first portal, whose origin the shared settings name.
  if (options[OWN_ORIGIN]) {
    const { written, profile } = options[OWN_ORIGIN];
    options[OWN_ORIGIN] = { written, profile };
  }
  return { ...options, port: portal.port ?? 0, preset: null, initial: undefined };
}

// Sparse model-driven edits do not contain the website lookup unless the edit changed it. Preserve
// the website identity independently of edited fields when composing a shared organization.
export function sharedOverlay(overlay, table, row, previous) {
  const website =
    table.kind === 'website' ? row[table.idColumn] : row[table.websiteColumn ?? table.prefix + 'websiteid'];
  return {
    ...overlay(table, row, previous),
    _website: website?.id ?? website,
  };
}

export function recordsOfWebsite(records, website) {
  return Object.fromEntries(
    Object.entries(records).filter(([, patch]) => !patch?._website || patch._website === website.id),
  );
}

// A deployment profile references the files of one export. Persist the selection independently of
// which listener starts first, while preserving the original state layout for a single portal (sourceDir null).
export function portalDeploymentPin(sourceDir) {
  const key = sourceDir === null ? null : createHash('sha256').update(sourceDir).digest('hex');
  const name = key ?? 'deploymentProfilePin';
  return {
    read(simulator) {
      const pins = key ? simulator?.deploymentProfilePins : simulator;
      return pins?.[name] ?? null;
    },
    write(simulator, value) {
      if (key) simulator.deploymentProfilePins ??= {};
      const pins = key ? simulator.deploymentProfilePins : simulator;
      if (value === null) delete pins[name];
      else pins[name] = value;
    },
  };
}

// Deployment profiles can map different Pages files, but a Dataverse variable or connection has
// one value for the whole organization. A reload by another listener must keep those values.
export function sharedProfileBindings(providers) {
  const variables = new Map(),
    references = new Map();
  for (const provide of providers) {
    const { environmentVariables, connectionReferences } = provide();
    for (const [name, value] of Object.entries(environmentVariables)) {
      const key = name.toLowerCase();
      if (variables.has(key) && variables.get(key) !== value)
        throw new Error('Conflicting environment variable in shared organization: ' + name);
      variables.set(key, value);
    }
    for (const row of connectionReferences) {
      const key = row.logicalName.toLowerCase(),
        existing = references.get(key);
      if (existing && (existing.connectorId !== row.connectorId || existing.connectionId !== row.connectionId))
        throw new Error('Conflicting connection reference in shared organization: ' + row.logicalName);
      references.set(key, row);
    }
  }
  return { environmentVariables: Object.fromEntries(variables), connectionReferences: [...references.values()] };
}

/** The variables of an organization reach the settings of all its portals, so each correction of one is checked with them. */
export function checkSharedVariableCorrections(profiles, portals) {
  for (const provide of profiles) {
    const { corrections } = provide();
    for (const portal of portals) corrections?.checkVariables(corrections, portal().settingEnvironmentVariables);
  }
}
