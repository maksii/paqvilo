// What a test run states about its runtime: `localOnly` and `enforcePermissions` (docs/public-api.md). A start brings the
// state to it, whatever a copied state file says; later changes that contradict it are refused.
const PERMISSIVE = 'permissive';
const refusal = (code, message) => Object.assign(new Error(message), { status: 409, code });

/** Refuses values and combinations that cannot keep the statement, before anything is read. */
export function assertRuntimeIntent(call, options, kind) {
  for (const name of ['localOnly', 'enforcePermissions']) {
    const value = options[name];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new TypeError(`${call}: ${name} must be true or false.`);
    if (value && kind !== 'power-pages')
      throw new TypeError(
        `${call}: ${name} has no effect without a Power Pages portal: this runtime has no live connection and no table permissions.`,
      );
  }
  if (options.localOnly !== true) return;
  if (options.allowLiveWrites === true)
    throw new TypeError(`${call}: localOnly refuses every live request, so allowLiveWrites cannot be true.`);
  if (options.liveBridge != null)
    throw new TypeError(`${call}: localOnly refuses every live request, so liveBridge has no effect.`);
}

/** Brings a state to the statement: new `simulator` and `settings` objects, the given ones stay as they are. */
export function applyRuntimeIntent(state, { localOnly, enforcePermissions }) {
  if (localOnly) {
    const { simulator } = state;
    state.simulator = {
      ...simulator,
      mode: 'local',
      pageMode: 'local',
      live: { ...simulator?.live, allowWrites: false },
      // Off instead of removed, so the state still shows which path had a live rule. The path is answered locally.
      endpoints: (simulator?.endpoints ?? []).map((endpoint) =>
        endpoint?.mode === 'live' ? { ...endpoint, mode: 'local', enabled: false } : endpoint,
      ),
    };
  }
  if (enforcePermissions) state.settings = { ...state.settings, permissionMode: 'enforce' };
  return state;
}

/** Refuses a replacement state (configuration, preset, scenario, dataset, import) that contradicts the statement. */
export function assertStateIntent(state, { localOnly, enforcePermissions }) {
  const { mode, pageMode, endpoints } = state.simulator ?? {};
  if (localOnly && (mode === 'live' || pageMode === 'live' || endpoints?.some((endpoint) => endpoint?.mode === 'live')))
    throw refusal(
      'LOCAL_ONLY',
      'This runtime was started with localOnly: a live mode, page mode or endpoint is refused. Start it without that option to use the live environment.',
    );
  if (enforcePermissions && state.settings?.permissionMode === PERMISSIVE)
    throw refusal(
      'PERMISSIONS_ENFORCED',
      'This runtime was started with enforcePermissions: permissionMode permissive is refused, also from a preset or a scenario. Start it without that option to switch table permissions off.',
    );
}

/** Refuses the live connection of a runtime that was started with `localOnly`. */
export function refuseLiveConnection(live) {
  const refuse = () =>
    Promise.reject(
      refusal('LOCAL_ONLY', 'This runtime was started with localOnly: it never connects to the live environment.'),
    );
  live.connect = refuse;
  live.request = refuse;
}
