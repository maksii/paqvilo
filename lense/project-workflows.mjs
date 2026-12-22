import { mirageOnlySite } from './config.mjs';

/** Avoid collisions with project-wide picker/debug scripts without restricting site IDs. */
export const siteWorkflowName = (product, site) =>
  ['pick', 'debug'].includes(site) ? `${product}:site:${site}:dev` : `${product}:${site}`;

// These proposals must be portable between npm's cmd.exe and POSIX sh. Refuse
// interpolation/control characters instead of pretending JSON escaping is shell escaping.
const scriptArgument = (value) => {
  if (typeof value !== 'string' || !/^[a-z0-9_./: -]+$/i.test(value)) return null;
  return value.includes(' ') ? `"${value}"` : value;
};
export const developmentScript = (name, workflow) => {
  const args = name.endsWith(':debug')
    ? ['npm', 'run', name.slice(0, -6), '--', '--debug-port', workflow.args.at(-1)]
    : ['paqvilo', ...workflow.args];
  const quoted = args.map(scriptArgument);
  if (quoted.includes(null)) throw new Error('Development shortcut arguments require manual portable shell quoting.');
  return quoted.join(' ');
};

// The toolkit browser profile and debugger port of each product's development commands.
const PRODUCTS = [
  { product: 'dev', namespace: 'lense', profile: 'lense', port: 9222 },
  { product: 'mirage:dev', namespace: 'mirage', profile: 'mirage', port: 9223 },
];

/** The Mirage startup profile names of each site of a loaded catalogue. */
export const catalogueStartupProfiles = (catalogue) =>
  Object.fromEntries(
    Object.entries(catalogue.sites).map(([name, site]) => [name, Object.keys(site.mirage?.profiles ?? {})]),
  );

/** The sites of a loaded catalogue that Lense can open: a site without a portal runs in Mirage only. */
export const cataloguePortalSites = (catalogue) =>
  Object.keys(catalogue.sites).filter((name) => !mirageOnlySite(catalogue.sites[name]));

// On a site with startup profiles --profile names one of them, so the browser profile is chosen with --browser-profile.
// A startup profile with the browser profile's own name keeps the shorter command, which starts that profile.
const profileOption = (namespace, profile, targets, startupProfiles) =>
  namespace === 'mirage' &&
  targets.some((site) => startupProfiles[site]?.length && !startupProfiles[site].includes(profile))
    ? '--browser-profile'
    : '--profile';

const commandStart = (namespace, config, browser) => [
  namespace,
  'dev',
  '--config',
  config,
  '--headed',
  ...(browser === undefined ? [] : ['--browser', browser]),
];

/**
 * Shared CLI arguments for npm shortcuts and catalogue-derived editor development tasks. `portalSites` are the sites
 * that Lense can open; without one there is no Lense command.
 */
export function developmentWorkflows({
  sites: all,
  portalSites = all,
  browser,
  config = './paqvilo.config.yml',
  startupProfiles = {},
}) {
  const workflows = {};
  for (const { product, namespace, profile, port } of PRODUCTS) {
    const sites = namespace === 'lense' ? portalSites : all;
    if (!sites.length && all.length) continue;
    const common = (targets) => [
      ...commandStart(namespace, config, browser),
      profileOption(namespace, profile, targets, startupProfiles),
      profile,
      ...(namespace === 'mirage' ? ['--preset-mode', 'bootstrap'] : []),
    ];
    const add = (name, args) => {
      workflows[name] = { args, background: true };
      workflows[`${name}:debug`] = { args: [...args, '--debug-port', String(port)], background: true };
    };
    add(product, [...common(sites), '--portals', 'all']);
    for (const site of sites)
      add(siteWorkflowName(product, site), [...common([site]), '--site', site, '--portals', 'selected']);
    if (namespace === 'lense')
      workflows['dev:pick'] = { args: [...common(sites), '--pick', '--portals', 'selected'], background: false };
  }
  return workflows;
}

/**
 * One editor task for each Mirage startup profile; the profile chooses its own preset and preset mode. A profile whose
 * task would have the name of another development task, such as `debug`, is named `<site>:profile:<profile>`.
 */
export function startupProfileWorkflows({ sites, browser, config = './paqvilo.config.yml', startupProfiles = {} }) {
  const { product, namespace, profile } = PRODUCTS[1];
  const taken = developmentWorkflows({ sites });
  const taskName = (site, id) => {
    const name = siteWorkflowName(product, site);
    return Object.hasOwn(taken, `${name}:${id}`) ? `${name}:profile:${id}` : `${name}:${id}`;
  };
  return Object.fromEntries(
    sites.flatMap((site) =>
      (startupProfiles[site] ?? []).map((id) => [
        taskName(site, id),
        {
          args: [
            ...commandStart(namespace, config, browser),
            '--browser-profile',
            profile,
            '--site',
            site,
            '--profile',
            id,
            '--portals',
            'selected',
          ],
          background: true,
        },
      ]),
    ),
  );
}

/** The editor task of a standalone Mirage project file in the project folder. */
export const standaloneWorkflow = ({ file, browser }) => ({
  args: [
    'mirage',
    'dev',
    '--project',
    '${workspaceFolder}/' + file,
    '--headed',
    ...(browser === undefined ? [] : ['--browser', browser]),
    '--browser-profile',
    PRODUCTS[1].profile,
  ],
  background: true,
});

/** Recognize only exact scaffold commands; project-authored commands remain owned by the project. */
export function generatedDevelopmentScripts(scripts = {}, sites = [], configs = ['./paqvilo.config.yml']) {
  const previousSites = Object.values(scripts).flatMap((command) =>
    typeof command === 'string'
      ? (/ --site ([a-zA-Z0-9][a-zA-Z0-9_-]*) --portals selected$/.exec(command)?.[1] ?? [])
      : [],
  );
  const all = [...new Set([...sites, ...previousSites])];
  // A command of either form was generated: startup profiles may have been declared or removed since.
  const profiled = Object.fromEntries(all.map((site) => [site, ['any']]));
  const generated = new Set();
  for (const browser of [undefined, 'msedge', 'chrome', 'chromium'])
    for (const config of configs) {
      if (scriptArgument(config) === null) continue;
      for (const startupProfiles of [{}, profiled])
        addGenerated(generated, scripts, developmentWorkflows({ sites: all, browser, config, startupProfiles }));
    }
  return generated;
}

function addGenerated(generated, scripts, workflows) {
  for (const [name, workflow] of Object.entries(workflows))
    if (
      Object.hasOwn(scripts, name) &&
      scripts[name] === developmentScript(name, workflow) &&
      (!name.endsWith(':debug') || generated.has(name.slice(0, -6)))
    )
      generated.add(name);
}

function updateReason(custom, current, proposed) {
  if (custom) return 'Project-authored shortcut differs; retain it or reconcile manually.';
  if (proposed.includes(' --browser-profile ') && !current.includes(' --browser-profile '))
    return 'Generated shortcut passes --profile mirage, which names a startup profile on a site with mirage.profiles.';
  return 'Generated shortcut pins an earlier browser/configuration choice.';
}

/** Read-only reconciliation proposals. Applying/removing any custom script requires project review. */
function manualConfigDrift(workflows, scripts, generated) {
  const changes = [];
  for (const name of Object.keys(workflows))
    changes.push({
      action: Object.hasOwn(scripts, name) ? 'update' : 'add',
      name,
      reason:
        'Selected catalogue path requires manual portable shell quoting; reconcile the command manually without an executable proposal.',
      custom: Object.hasOwn(scripts, name) && !generated.has(name),
      requiresReview: true,
    });
  return changes;
}

/** An obsolete generated command; one that Lense refuses for a configured site is advice, not an error. */
function removal(name, current, sites, workflows) {
  const withoutPortal = Object.hasOwn(developmentWorkflows({ sites }), name) && !Object.hasOwn(workflows, name);
  return {
    action: 'remove',
    name,
    current,
    reason: withoutPortal
      ? 'Generated Lense shortcut has no portal to open: the site runs in Mirage only.'
      : 'Generated shortcut targets a site no longer configured.',
    custom: false,
    requiresReview: false,
    ...(withoutPortal ? { severity: 'warning' } : {}),
  };
}

export function developmentScriptDrift({
  scripts = {},
  sites,
  portalSites = sites,
  config = './paqvilo.config.yml',
  startupProfiles = {},
}) {
  const workflows = developmentWorkflows({ sites, portalSites, config, startupProfiles });
  const generated = generatedDevelopmentScripts(scripts, sites, ['./paqvilo.config.yml', config]),
    changes = [];
  if (scriptArgument(config) === null) return manualConfigDrift(workflows, scripts, generated);
  const expected = Object.fromEntries(
    Object.entries(workflows).map(([name, workflow]) => [name, developmentScript(name, workflow)]),
  );
  for (const [name, proposed] of Object.entries(expected)) {
    if (!Object.hasOwn(scripts, name))
      changes.push({
        action: 'add',
        name,
        proposed,
        reason: 'Configured development shortcut is missing.',
        custom: false,
        requiresReview: false,
      });
    else if (scripts[name] !== proposed) {
      const custom = !generated.has(name);
      changes.push({
        action: 'update',
        name,
        current: scripts[name],
        proposed,
        reason: updateReason(custom, scripts[name], proposed),
        custom,
        requiresReview: custom,
      });
    }
  }
  for (const name of generated)
    if (!Object.hasOwn(expected, name)) changes.push(removal(name, scripts[name], sites, workflows));
  return changes;
}
