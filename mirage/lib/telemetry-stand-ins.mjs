// The scripts that `localResources: { standIn: telemetry }` serves in place of telemetry services. Each one gives the page
// what the service's own script leaves behind, as far as pages rely on it, and sends nothing. The functions run in the
// page only, as their own text: they use nothing but the page's globals.

// Application Insights JavaScript SDK (js.monitor.azure.com). The loader that pages paste puts an object with queued
// calls in window.appInsights, or under the name that data-ai-name or window.appInsightsSDK gives. It takes the SDK as
// loaded when that object has a `core` 500 ms after the script; else it tries the other hosts of the SDK and posts the
// failure. As the SDK does, this replaces the queueing methods and then runs the queue, in which the loader has put its
// `onInit`. Pages can also create the SDK and its plug-ins themselves, from Microsoft.ApplicationInsights.
function applicationInsights() {
  const nothing = () => undefined;
  const removable = () => ({ remove: nothing, rm: nothing });
  const QUIET =
    'trackEvent trackPageView trackPageViewPerformance trackException trackTrace trackMetric trackDependency trackDependencyData trackAjax _onerror startTrackPage stopTrackPage startTrackEvent stopTrackEvent setAuthenticatedUserContext clearAuthenticatedUserContext onunloadFlush pollInternalLogs stopPollingInternalLogs addHousekeepingBeforeUnload emptyQueue addUnloadCb setTraceCtx setTraceProvider setActiveSpan getSender';
  const EMPTY = 'getTraceCtx getTraceProvider getActiveSpan startSpan';
  const REMOVABLE = 'addTelemetryInitializer addDependencyListener addDependencyInitializer';
  const methods = {};
  for (const name of QUIET.split(' ')) methods[name] = nothing;
  for (const name of EMPTY.split(' ')) methods[name] = () => null;
  for (const name of REMOVABLE.split(' ')) methods[name] = removable;

  // `flush` and `unload` tell the caller when they are done, by a callback or a promise.
  const done = (wait, callback) => {
    if (typeof callback === 'function') setTimeout(callback, 0, { reason: 0 });
    return wait === false || callback ? undefined : Promise.resolve();
  };
  const cookies = {
    isEnabled: () => false,
    setEnabled: nothing,
    get: () => '',
    set: () => false,
    del: () => false,
    purge: () => false,
  };
  const context = () => ({
    application: {},
    device: {},
    internal: {},
    location: {},
    operation: {},
    session: { id: '' },
    telemetryTrace: {},
    user: { id: '', setAuthenticatedUserContext: nothing, clearAuthenticatedUserContext: nothing },
    addTelemetryInitializer: removable,
    getSessionId: () => '',
  });

  function equip(target, config) {
    const shared = {
      ...methods,
      flush: done,
      unload: done,
      getCookieMgr: () => cookies,
      evtNamespace: () => '',
      updateCfg: (changes) => void Object.assign(config, changes),
      onCfgChange(handler) {
        handler({ cfg: config });
        return removable();
      },
      addPlugin: (plugin, replace, wait, added) => added?.(true),
      getPlugin(identifier) {
        const plugin = [config.extensions].flat().find((item) => item?.identifier === identifier);
        return { plugin: plugin ?? { identifier, context: target.context }, isEnabled: () => false, ...removable() };
      },
    };
    const core = { ...shared, config, isInitialized: () => true, track: nothing };
    core.logger = { throwInternal: nothing, warnToConsole: nothing, logInternalMessage: nothing, queue: [] };
    return Object.assign(target, shared, { config, core, context: context(), appInsights: { ...shared, core } });
  }

  function runQueue(target) {
    const queue = Array.isArray(target.queue) ? target.queue : [];
    delete target.queue;
    try {
      for (const call of queue) call();
    } catch {
      // The SDK drops the rest of the queue without a word, too.
    }
    return target;
  }

  class ApplicationInsights {
    constructor(snippet = {}) {
      this.snippet = snippet;
      equip(this, snippet.config ?? {});
    }
    loadAppInsights() {
      runQueue(this.snippet);
      return this;
    }
    updateSnippetDefinitions(snippet) {
      equip(snippet, this.config);
    }
  }
  const plugin = (identifier) =>
    class {
      static identifier = identifier;
      identifier = identifier;
      initialize() {
        /* nothing is sent */
      }
      processTelemetry() {
        /* nothing is sent */
      }
      setNextPlugin() {
        /* nothing is sent */
      }
      teardown() {
        /* nothing is sent */
      }
    };
  const validator = () => () => '';
  globalThis.Microsoft ??= {};
  globalThis.Microsoft.ApplicationInsights ??= {};
  const namespace = globalThis.Microsoft.ApplicationInsights;
  for (const [name, value] of Object.entries({
    ApplicationInsights,
    Initialization: ApplicationInsights, // Version 1.
    ClickAnalyticsPlugin: plugin('ClickAnalyticsPlugin'),
    BehaviorEnumValidator: validator,
    BehaviorMapValidator: validator,
    BehaviorValueValidator: validator,
    DebugPlugin: plugin('DebugPlugin'),
    PerfMarkMeasureManager: class {
      create() {
        return null;
      }
      fire() {
        /* nothing is measured */
      }
    },
    doPerf: (manager, source, run) => run(),
    SeverityLevel: { Verbose: 0, Information: 1, Warning: 2, Error: 3, Critical: 4 },
    DistributedTracingModes: { AI: 0, AI_AND_W3C: 1, W3C: 2 },
  }))
    namespace[name] ??= value;

  const name = document.currentScript?.dataset.aiName ?? globalThis.appInsightsSDK ?? 'appInsights';
  const instance = globalThis[name];
  // Without a queue it is another object of that name, or an SDK that runs already.
  if (Array.isArray(instance?.queue)) runQueue(equip(instance, instance.config ?? {}));
}

// Google tag and Google Tag Manager (www.googletagmanager.com). Their loaders check nothing, but pages wait for the
// callbacks of what they put in the data layer, to follow a link for example. The `l` parameter renames the data layer.
function googleTag() {
  // A module script has no currentScript.
  const { searchParams } = new URL(document.currentScript?.src ?? 'about:blank');
  const layer = (globalThis[searchParams.get('l') || 'dataLayer'] ??= []);
  const handled = Symbol.for('paqvilo.local-stand-in');
  if (layer[handled]) return; // Another tag of the page.
  layer[handled] = true;
  const values = {};
  const model = {
    get: (name) => values[name],
    set: (name, value) => void Object.assign(values, typeof name === 'object' ? name : { [name]: value }),
    reset: () => Object.keys(values).forEach((name) => delete values[name]),
  };
  const later = (callback, ...args) => typeof callback === 'function' && setTimeout(callback, 0, ...args);

  // gtag() puts its arguments in the data layer.
  function command([name, target, parameters, callback]) {
    if (name === 'get') later(callback, values[parameters]);
    else if (name === 'set') model.set(typeof target === 'object' ? target : (parameters ?? {}));
    else later(parameters?.event_callback, searchParams.get('id'));
  }
  function run(item) {
    try {
      item.call(model);
    } catch {
      // An error of one function stops neither the page nor the other items.
    }
  }
  function handle(item) {
    if (typeof item === 'function') run(item);
    else if (Object.prototype.toString.call(item) === '[object Arguments]') command(item);
    else later(item?.eventCallback, searchParams.get('id'));
  }
  const push = layer.push;
  layer.push = (...items) => {
    const length = push.apply(layer, items);
    items.forEach(handle);
    return length;
  };
  [...layer].forEach(handle);
}

// Google Analytics (www.google-analytics.com). The loader of analytics.js queues calls in window.ga, or under the name in
// GoogleAnalyticsObject. Pages test `ga.loaded`, pass a function that is to run once the library is there, and wait for
// `hitCallback`. The older ga.js takes commands and functions from window._gaq.
function googleAnalytics() {
  const run = (callback, ...values) => {
    try {
      callback(...values);
    } catch {
      // An error of one function stops neither the page nor the other calls.
    }
  };
  if (Array.isArray(globalThis._gaq)) {
    const push = (...items) => items.forEach((item) => typeof item === 'function' && run(item));
    push(...globalThis._gaq);
    globalThis._gaq = { push };
  }
  const finish = (value) => typeof value?.hitCallback === 'function' && setTimeout(value.hitCallback, 0);
  const name = globalThis.GoogleAnalyticsObject ?? 'ga';
  const queued = globalThis[name]?.q ?? [];
  const tracker = { get: () => undefined, set() {}, send: (...values) => values.forEach(finish) };
  function ga(...values) {
    if (typeof values[0] === 'function') run(values[0], tracker);
    else values.forEach(finish);
  }
  Object.assign(ga, {
    loaded: true,
    create: () => tracker,
    getByName: () => tracker,
    getAll: () => [tracker],
    remove() {},
  });
  globalThis[name] = ga;
  for (const values of queued) ga(...values);
}

// Microsoft Clarity (www.clarity.ms/tag/<project>). The loader queues calls in window.clarity.
function clarity() {
  globalThis.clarity = () => undefined;
}

const HEAD = '/* Local stand-in: the external script is not loaded, and nothing is sent. */\n';

/** The scripts by the name that a stand-in address ends with. The empty name is the address without one. */
export const TELEMETRY_SCRIPTS = Object.fromEntries(
  Object.entries({
    '': googleTag,
    'application-insights': applicationInsights,
    'google-analytics': googleAnalytics,
    clarity,
  }).map(([name, run]) => [name, `${HEAD}(${run})();\n`]),
);
