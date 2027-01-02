import { runPluginPhase, pluginStepMatchesEntity, pluginPhaseRequiresCheckpoint } from './exported-plugins.mjs';
import { buildFailureNote } from './clr-toolchain.mjs';
import { prepareClrRuntime, closeClrHostPool, releaseClrRuntime, settleClrReleases } from './plugin-clr.mjs';
import { releaseUploadedRuntime } from './plugin-uploaded.mjs';
import { createAsyncPluginRunner } from './plugin-async.mjs';
import { createFlowTriggerRunner } from './flow-triggers.mjs';
import { createRuleFollowUpRunner } from './rule-followups.mjs';
import { settleCommittedWork, committedJobs } from './committed-work.mjs';
import { storeScheduler } from './runtime-clock.mjs';
import { serviceEndpointDelivery } from './dataverse-webhooks.mjs';
import { singleMultiplePipeline, multipleMessage } from './plugin-single-multiple.mjs';
import { pluginStepBypassed } from './plugin-bypass.mjs';
import { possibleModes } from './operation-keys.mjs';

/** The same source/trusted-handler backend runs for portal and standalone hosts.
 * Callers own the source catalogue and execution choices; no portal or HTTP
 * listener is needed to install synchronous and committed-event processing. */
export async function createOrganizationBackend({
  store,
  items = () => [],
  handlers = new Map(),
  runtimes = new Map(),
  descriptors = new Map(),
  // The organization host passes its sharedClrRuntimePreparer() (long-lived shared hosts).
  prepareRuntime = prepareClrRuntime,
  // Closes the pooled hosts of one runtime at close(); the default is plugin-clr.mjs closeClrHostPool.
  closeHostPool = closeClrHostPool,
  // { cacheRoot, sdkAssembly }: where registered uploaded assemblies are prepared and the SDK they bind (plugin-uploaded.mjs).
  clrUploads,
  operations = () => [],
  workflows = () => new Map(),
  identities = () => ({}),
  diagnostic = () => {},
  systemJobs = () => true,
  // False while the caller has not created its organization: whether an assembly was uploaded is not known yet.
  registrationsKnown = () => true,
  // False while the caller is still starting: no committed job runs, and saved jobs wait for the caller's resume().
  ready = () => true,
  scheduler = null,
  connectors = null,
  secrets = null,
  messaging = null,
  // Milliseconds an asynchronous plug-in or web hook job waits before it may start (dataverse asyncStartDelayMs).
  asyncStartDelayMs = () => 0,
}) {
  // The store's one scheduler (runtime-clock.mjs) runs the durable committed-event jobs and the dataverse-async jobs. The
  // backend owns its lifecycle (close() closes it), so a backend over a store whose previous backend closed opens a live
  // scheduler again, and a closed committed-job runner is dropped so committedJobs(store) builds a new one.
  storeScheduler(store, scheduler, { reopen: true });
  if (store.committedJobs?.closed) store.committedJobs = null;
  committedJobs(store).holdUntil(ready);
  // messaging: a getter of providers.messaging; queue and topic endpoints (contracts 2, 5, 6) deliver through its bus.
  const webhooks = serviceEndpointDelivery(store, { messaging: messaging ?? null }),
    acceptedChains = new Set();
  const executePhase = (context) =>
    runPluginPhase({
      ...context,
      store,
      runtimes,
      clrUploads,
      items: context.pluginStepIds ? items().filter((step) => context.pluginStepIds.includes(step.id)) : items(),
      stageItems: items(),
      handlers,
      webhooks,
      diagnostic,
    });
  const pipeline = singleMultiplePipeline(executePhase);
  // Bulk operations order the multiple-message and single-message registrations
  // in their respective ranked groups for each stage.
  // A getter keeps API registration edits visible without caching source facts.
  pipeline.steps = items;
  pipeline.diagnostic = diagnostic;
  // A custom API main operation on uploaded bytes prepares them where the steps do (dataverse-customapi.mjs).
  pipeline.clrUploads = clrUploads;
  // CLR plug-ins can explicitly post their own context, independently of registered endpoint steps.
  pipeline.postServiceBusContext = webhooks.postServiceBusContext;
  store.setPluginPipeline(
    pipeline,
    ({ entity, operation, bypassCustomPlugins = false, bypassStepIds = [] }) =>
      items().some(
        (step) =>
          step.enabled &&
          step.contract?.supportedDeployment !== 1 &&
          pluginStepMatchesEntity(step, entity, store) &&
          [operation, multipleMessage(operation)].includes(String(step.message).toLowerCase()) &&
          !pluginStepBypassed(step, { bypassCustomPlugins, bypassStepIds }, diagnostic) &&
          (!['retrieve', 'retrievemultiple'].includes(operation) || !['placeholder', 'disabled'].includes(step.mode)),
      ),
    (context) =>
      pluginPhaseRequiresCheckpoint(items(), { ...context, store }) ||
      Boolean(
        multipleMessage(context.operation) &&
        pluginPhaseRequiresCheckpoint(items(), { ...context, store, operation: multipleMessage(context.operation) }),
      ),
  );
  // The CLR runtimes this backend prepares: close() removes their cache directories. A runtime the caller already mapped,
  // or one a preparer returns from that map, belongs to the caller and keeps its directory after close.
  const handedIn = new Set(runtimes.values()),
    prepared = new Set();
  // A runtime the caller mapped for a step is used as it is: it is never replaced or released by the backend.
  // Uploaded assemblies without a trusted descriptor are prepared when their step first runs (plugin-uploaded.mjs).
  // A step that has neither is reported once the registrations are known; each step is prepared or reported once.
  const settled = new Set();
  const prepareSteps = async () => {
    const waiting = items().filter(
      (item) =>
        possibleModes(item).includes('clr') &&
        !settled.has(item.id) &&
        !runtimes.has(item.id) &&
        !(item.uploadedAssemblyId && !descriptors.has(item.id)) &&
        (item.clrAvailable || registrationsKnown()),
    );
    for (const item of waiting) {
      settled.add(item.id);
      try {
        if (!item.clrAvailable) throw new Error('No exact trusted descriptor');
        const runtime = await prepareRuntime(descriptors.get(item.id));
        runtimes.set(item.id, runtime);
        if (!handedIn.has(runtime)) prepared.add(runtime);
      } catch (error) {
        diagnostic({ code: 'PLUGIN_CLR_PREPARATION_FAILED', stepId: item.id, message: buildFailureNote(error) });
      }
    }
  };
  await prepareSteps();
  // Row-triggered flows reach connector actions through the host's connector runtime (organization-host.mjs).
  const triggerRunner = createFlowTriggerRunner({
    store,
    items: operations,
    workflows,
    identities,
    diagnostic,
    acceptedChains,
    connectors,
    secrets,
  });
  const asyncPluginRunner = createAsyncPluginRunner({
    store,
    items,
    handlers,
    runtimes,
    clrUploads,
    webhooks,
    diagnostic,
    acceptedChains,
    systemJobs,
    ready,
    startDelayMs: asyncStartDelayMs,
  });
  // Delayed declarative rules (`after`): their outcome is written by a committed job after the triggering write.
  const ruleFollowUpRunner = createRuleFollowUpRunner({ store, diagnostic, acceptedChains });
  // Ready jobs saved before a restart run once the organization exists. A host that is not `ready` yet resumes them itself.
  const resume = () => committedJobs(store).resume();
  if (systemJobs()) resume();
  const close = backendCloser({
    store,
    triggerRunner,
    asyncPluginRunner,
    ruleFollowUpRunner,
    runtimes,
    prepared,
    diagnostic,
    closeHostPool,
  });
  return {
    webhooks,
    triggerRunner,
    asyncPluginRunner,
    resume,
    // For a caller that creates its organization after this backend: the steps whose registrations were not known.
    prepareSteps,
    get scheduler() {
      return store.scheduler;
    },
    settle: () => settleCommittedWork(store, [triggerRunner, asyncPluginRunner, ruleFollowUpRunner]),
    close,
  };
}

/**
 * close() runs every release step even after one fails, and throws an AggregateError naming the failures after the last
 * step. The next close() runs only the steps that failed; a closed backend has none left, so closing again does nothing.
 * Only the cache directories of the runtimes this backend prepared are removed. A directory shared with a runtime it does
 * not own (its caller's) stays. Close awaits only removals it owns: the releases its own steps return and those started on
 * its runtime map (settleClrReleases); a removal another owner started is not awaited.
 */
function backendCloser({
  store,
  triggerRunner,
  asyncPluginRunner,
  ruleFollowUpRunner,
  runtimes,
  prepared,
  diagnostic,
  closeHostPool,
}) {
  const keptRuntimes = () => [...runtimes.values()].filter((runtime) => !prepared.has(runtime));
  const releaseSteps = () => [
    { run: () => settleCommittedWork(store, [triggerRunner, asyncPluginRunner, ruleFollowUpRunner], { close: true }) },
    ...[...runtimes].map(([id, runtime]) => ({
      run: () => closeRuntime(runtimes, id, runtime, { closeHostPool, diagnostic }),
    })),
    ...[...prepared].map((runtime) => ({
      run: () => releaseClrRuntime(runtime, { liveRuntimes: keptRuntimes(), diagnostic, closeHostPool }),
    })),
    // The removals the synchronous plug-in paths started on this backend's runtime map; never another backend's.
    { run: () => settleClrReleases(runtimes) },
  ];
  let steps = null,
    closing = null;
  async function attempt() {
    steps ??= releaseSteps();
    const failures = [],
      failed = [];
    for (const step of steps) {
      try {
        await step.run();
      } catch (error) {
        failures.push(error);
        failed.push(step);
      }
    }
    steps = failed;
    if (failures.length)
      throw new AggregateError(
        failures,
        'Organization backend close failed: ' + failures.map((failure) => failure.message).join('; '),
      );
  }
  return () => (closing ??= attempt().finally(() => (closing = null)));
}

async function closeRuntime(runtimes, id, runtime, { closeHostPool, diagnostic }) {
  // Every host pool this backend closes goes through its closeHostPool, uploaded runtimes' included.
  if (runtime.uploaded) await releaseUploadedRuntime(runtimes, id, diagnostic, { closeHostPool });
  else await closeHostPool({ runtime, diagnostic });
}
