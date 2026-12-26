/**
 * A parameter default that refuses a missing required argument of a public function with a TypeError naming the call
 * and the argument, instead of a later "Cannot read properties of undefined": `function f(portal = requiredArgument(
 * 'f(portal)', 'a portal')) {}`. It runs only when the argument is undefined.
 */
export function requiredArgument(call, what) {
  throw new TypeError(`${call} requires ${what}.`);
}

/**
 * The source check createSimulator and preflight share: options must be an object that selects sources. A Power
 * Pages simulator (the default runtime kind) needs `sourceDir`; preflight also accepts Solution roots alone
 * (`{ solutionRoots: true }`). The refusal lists the keys it was given, so a misspelt `source` is visible.
 */
export function requireRuntimeSources(call, options, { solutionRoots = false } = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    requiredArgument(call, 'an options object with the portal sources (sourceDir or project)');
  const kind = options.runtime?.kind ?? 'power-pages';
  const selected = options.sourceDir || (solutionRoots ? options.solutionRoots?.length : kind !== 'power-pages');
  if (!selected) {
    const given = Object.keys(options);
    let wanted = 'sourceDir (the exported portal directory) for the power-pages runtime';
    if (solutionRoots) wanted = 'sourceDir (the exported portal directory) or solutionRoots';
    // A standalone runtime has no portal directory: name the settings its Solution folders come from.
    if (solutionRoots && kind !== 'power-pages')
      wanted = `solutionRoots for the ${kind} runtime (the Solution folders under solutions: in a project file, or --solution-root DIR)`;
    requiredArgument(call, `${wanted}; got ${given.length ? given.join(', ') : 'no options'}`);
  }
  return options;
}

const CONFIGURATION_SELECTORS = [
  'config',
  'site',
  'env',
  'repo',
  'sourceProfile',
  'projectFile',
  'portalId',
  'profile',
];

/** Whether options name a catalogue site or a project file, also incompletely, instead of naming their sources. */
export function selectsConfiguration(options) {
  return (
    options !== null &&
    typeof options === 'object' &&
    CONFIGURATION_SELECTORS.some((name) => options[name] !== undefined && options[name] !== null)
  );
}
