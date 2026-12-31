// Type declarations of `paqvilo/mirage` (docs/public-api.md). test/public-types.test.mjs compares them with the exports,
// the accepted option names and the members of a running runtime.
// Documents whose content follows your sources (state, metadata, reports) are JsonObject: read them as documented in the
// guide of the feature. Fields named here are always present unless they are marked optional.

/** A JSON-like document whose fields depend on your sources and configuration; `unknown` would need a cast per read. */
export type JsonObject = Record<string, any>;

/** A number, also as the text of a query parameter. */
export type NumberInput = number | string | null;

export type RuntimeKind = 'power-pages' | 'model-driven' | 'dataverse-api';
/** `derived`: dependency order, independent Solutions as listed. `explicit`: the listed order alone. */
export type SolutionOrder = 'explicit' | 'derived';

/** A finding of the runtime or of an import. `message` never contains a secret value. */
export interface Diagnostic extends JsonObject {
  code: string;
  message?: string;
  severity?: string;
}

/** Epoch milliseconds, from an object or a function. */
export interface Clock {
  now(): number;
}
export interface IdSource {
  uuid(): string;
}

/** One tracked task that a scheduler still holds. */
export interface PendingTask {
  handle: number;
  name: string | null;
  due: number;
  attempt: number;
}
/** `createScheduler` of `paqvilo/mirage/testing` returns one. */
export interface Scheduler {
  readonly manual: boolean;
  readonly clock: Clock | (() => number);
  /** Returns the handle for `cancel`, or null after `close`. */
  schedule(
    task: () => unknown,
    delayMs?: number,
    options?: {
      name?: string | null;
      continuation?: boolean;
      /** Waits the computer's time, also while the clock is moved. */
      real?: boolean;
      /** Identity of a repeating task: `advanceTo` bounds its occurrences together. */
      recurrence?: string | null;
      /** The delay of a repeating task counted from now, asked for when the clock was moved back. */
      again?: (() => number) | null;
      /** What a person calls the work, such as the name of a flow, asked for when an answer names it. */
      label?: (() => string | null | undefined) | null;
    },
  ): number | null;
  cancel(handle: number): boolean;
  pending(): PendingTask[];
  /** The tasks due until `target` that follow the clock, by their label. */
  dueUntil(target: number): { name: string; due: number }[];
  /** Manual mode: runs every due task and resolves to their number. */
  runDue(): Promise<number>;
  /** Manual mode: moves the clock forward, then runs the due tasks. */
  advance(ms: number): Promise<number>;
  /** Real mode: runs the tasks due until `target` in due order, each at its own time; `move` sets the clock. None starts once `stopped` answers true. */
  advanceTo(
    target: number,
    options: { move: (ms: number) => void; maxRuns?: number; taskMs?: number; stopped?: () => boolean },
  ): Promise<{ ran: number; skipped: string[] }>;
  drain(): Promise<void>;
  beginClose(): void;
  close(): void;
  status(): {
    manual: boolean;
    closed: boolean;
    pending: number;
    scheduled: number;
    running: number;
    blocked: number;
    executed: number;
    faults: number;
    failures: number;
  };
}

export interface SceneActor {
  fetch(path: string, options?: Pick<RequestInit, 'method' | 'headers' | 'body'>): Promise<Response>;
  get(path: string): Promise<Response>;
  post(path: string, data: JsonObject): Promise<Response>;
  patch(path: string, data: JsonObject): Promise<Response>;
  delete(path: string): Promise<Response>;
}

export interface SceneContext {
  readonly signal: AbortSignal;
  /** A local contact on Power Pages, or a local system user on a standalone host. */
  actor(id: string): SceneActor;
  wait(milliseconds: number): Promise<void>;
  progress(completed: number, total: number, message?: string): void;
}

export interface Scene {
  id: string;
  name: string;
  description: string;
  packId: string;
  run: null | {
    runId: string;
    status: 'running' | 'stopping' | 'completed' | 'stopped' | 'failed';
    startedAt: string;
    finishedAt: string | null;
    completed: number;
    total: number;
    message: string;
  };
}

export interface SceneMethods {
  list(): { scenes: Scene[] };
  start(id: string, expectedRunId?: string | null): { scene: Scene };
  stop(id: string, runId: string): { scene: Scene };
}

/** A data pack module (mirage/docs/data-packs.md). */
export interface DataPack extends JsonObject {
  id: string;
  name: string;
  description: string;
  /** Whether the pack serves this portal. It must return exactly true. */
  matches(context: { portal: Portal }): boolean;
  scenes?: Record<string, { name?: string; description?: string; run(context: SceneContext): void | Promise<void> }>;
  /** The dates of the pack's rows (mirage/docs/data-packs.md, Dates that stay fresh). */
  time?: Pick<TimeSettings, 'asOf' | 'exclude' | 'situations'>;
}
/** A module path, a file URL or a loaded pack. */
export type PackSource = string | URL | DataPack;
export type LoadedPacks = DataPack[] & { readonly diagnostics: Diagnostic[] };
/** Presets by ID. A body is generated when it is first read. */
export type PresetLibrary = Record<string, JsonObject & { version?: string | number }>;

/** The persistent state: mappings, tables, permissions, presets and the simulator's settings. */
export interface RuntimeState extends JsonObject {
  mappings: Record<string, JsonObject>;
  tables: Record<string, JsonObject[]>;
}
/** The result of `importPortal` of `paqvilo/mirage/fixtures`. */
export interface Portal extends JsonObject {
  sourceDir: string;
  records: JsonObject[];
  diagnostics: Diagnostic[];
}

/** The bytes of a web file in a `pages` profile: a path below the folder of the profile file, or the content itself. */
export type WebFileContent = string | { text: string } | { base64: string };
/** The record patches of a `pages` profile, by table name. A module can also return `filecontent` for `adx_webfile`. */
export type PagesPatches = Record<string, Array<JsonObject & { filecontent?: WebFileContent }>>;
/** The default export of a `pages` module of a deployment profile. */
export type PagesModule = (context: {
  /**
   * The portal as the export and the profile files before the module make it. An entry of `webFiles` has its bytes in
   * the file `file`, or in `content` (a Buffer) when an earlier profile file computed them.
   */
  portal: Portal;
  /** The name of the active profile. */
  profile: string;
}) => PagesPatches | Promise<PagesPatches>;

/** What selects a site or project by name, with the settings its files hold. */
export interface ConfigurationSelection {
  /** Catalogue file: a path or a file URL. Pass `site` with it. */
  config?: string | URL;
  site?: string;
  /** Catalogue environment. `preflight` reads its own `env` option instead. */
  env?: string;
  /** Portal checkout root, as `--repo`. */
  repo?: string;
  sourceProfile?: string;
  /** Mirage project file, as `--project`: a path or a file URL. */
  projectFile?: string | URL;
  /** Portal of a project with several, as `--portal`. */
  portalId?: string;
}

/**
 * The options of `createSimulator`. An unknown name is refused with a TypeError.
 * Settings without a comment have the shape of the setting of the same name in docs/configuration.md.
 */
export interface SimulatorOptions extends ConfigurationSelection {
  /** ID of a startup profile of the selected site. */
  profile?: string;
  /** The exported portal folder. Standalone runtimes take `solutionRoots` alone. */
  sourceDir?: string;
  solutionRoots?: string[];
  solutionOrder?: SolutionOrder;
  /** Summary of the project that the administration shows. */
  project?: JsonObject | null;
  projectRoot?: string;
  runtime?: { kind: RuntimeKind };
  modelDriven?: JsonObject;
  /** Options of the other portals of a shared organization. */
  additionalPortals?: PortalEntryOptions[];
  deploymentProfile?: string;
  deploymentProfiles?: JsonObject;
  dataModel?: 'standard' | 'enhanced';
  analysisLimits?: JsonObject;
  /** Refuses a source in which no page is recognised. */
  requirePortalSource?: boolean;
  /** Sources that `createMirageContext` imported already. */
  importedSources?: JsonObject;
  /** Trusted packs: paths, file URLs or loaded packs. */
  packs?: PackSource[];
  dataPacks?: { module: PackSource; id?: string }[];
  preset?: string | null;
  /** `bootstrap` applies the preset only when the state file does not exist. */
  presetMode?: 'always' | 'bootstrap';
  presetConfiguration?: 'data-only' | 'apply';
  /** The body of a startup profile; its `providers` lie over the `providers` option. Pass `profile` to select a configured one. */
  startupProfile?: JsonObject | null;
  /** IDs of applied datasets to replace by what the loaded packs provide now. */
  refreshDatasets?: string[];
  refreshRules?: boolean;
  /** The initial state, such as `initialState()` returns. */
  initial?: RuntimeState;
  /** Without it the state stays in memory. */
  stateFile?: string | null;
  /** A closed state file to copy when `stateFile` does not exist. */
  seedState?: string;
  /** Folder for companion process records and logs. Default: the folder of the state file or the configuration. */
  stateDir?: string;
  persistence?: { journalThresholdBytes?: number; compactionIdleMs?: number } & JsonObject;
  /** A loopback address. Default: 127.0.0.1. */
  host?: string;
  /** 0, the default, chooses a free port. */
  port?: number;
  /** Origin of the live portal that the sources belong to. */
  origin?: string | null;
  liveBridge?: LiveConnection;
  /** Default false: every live write is refused. */
  allowLiveWrites?: boolean;
  /** Reload when a source changes. Default true. */
  watch?: boolean;
  /** Source watcher factory, for tests. */
  sourceWatcher?: (roots: string[], options: JsonObject, context?: JsonObject) => unknown;
  sourceMaps?: boolean;
  head?: JsonObject;
  render?: JsonObject;
  richTextCompatibility?: boolean | JsonObject;
  localOverrides?: JsonObject;
  localResources?: JsonObject;
  compat?: JsonObject;
  observed?: JsonObject | null;
  platform?: JsonObject | null;
  environmentVariables?: JsonObject;
  /** `{ level }`: see mirage/docs/simulation-levels.md. */
  simulation?: JsonObject;
  setup?: JsonObject | null;
  contentPolicyDefaults?: { confinePortalPages?: boolean; externalAssets?: boolean; externalFrameOrigins?: string[] };
  /** Names of the settings that your configuration wrote. */
  configuredSettings?: string[] | null;
  /** Tells the administration whether the configuration changed since the start. */
  configurationCheck?: (() => unknown) | null;
  /** Findings about your configuration files, listed among the diagnostics. */
  configurationFindings?: JsonObject[];
  personaContexts?: JsonObject;
  personaInstance?: JsonObject | null;
  identityProvider?: JsonObject;
  implicitGrant?: JsonObject;
  /** `{ enabled, port, ... }`: the local Dataverse API. */
  dataverse?: JsonObject | null;
  dataverseCertificateFile?: string | null;
  operations?: JsonObject;
  providers?: JsonObject;
  connections?: JsonObject;
  secrets?: JsonObject;
  localServices?: JsonObject | JsonObject[];
  /** Companion services of a standalone runtime, in the shape of the project file. */
  companionServices?: JsonObject[];
  canvas?: JsonObject;
  codeApps?: JsonObject | JsonObject[];
  connectorScripts?: { connector: string; sha256: string }[];
  pcf?: JsonObject;
  selectedPluginRoot?: string;
  pluginAssemblyBuilds?: string | JsonObject;
  pluginAssemblySources?: string | string[] | JsonObject;
  pluginOutbound?: JsonObject;
  /** Exact origins besides loopback under which your own gateway reaches the pages of the site. */
  publicOrigins?: string[];
  /** Exact origins that registered web hooks may call besides loopback, such as `http://backend:8080`. */
  webhookOrigins?: string[];
  pluginSandboxAssemblies?: string;
  uploadedAssemblies?: 'clr' | 'placeholder';
  /** Time limit of one server-logic run. */
  serverLogicTimeoutMs?: number;
  /** Idle time after which `close()` ends a request whose body stopped arriving. */
  shutdownBodyIdleMs?: number;
  /** A clock of your own, as an object, a function or epoch milliseconds. `simulator.time` cannot move it. */
  clock?: Clock | (() => number) | number;
  ids?: IdSource;
  scheduler?: Scheduler;
  /** Receives the log entries of a standalone runtime. */
  log?: (entry: JsonObject) => unknown;
  logs?: { retain?: number };
  /** Server time and record dates (mirage/docs/time.md). */
  time?: TimeSettings | null;
  trace?: JsonObject;
  /** Receives every startup phase. Its errors are ignored. */
  onStartup?: (event: { phase: string; elapsedMs: number }) => unknown;
  /** Runs when the administration asks the runtime to stop. */
  onShutdown?: () => unknown;
  /** Cancels the start with an AbortError. It has no effect on a started runtime: call `close()`. */
  signal?: AbortSignal;
}

/** What an entry of `additionalPortals` can set. The first portal supplies every other option. */
export type PortalEntryOptions = Pick<
  SimulatorOptions,
  | 'sourceDir'
  | 'port'
  | 'origin'
  | 'setup'
  | 'configuredSettings'
  | 'startupProfile'
  | 'personaContexts'
  | 'identityProvider'
  | 'liveBridge'
  | 'localOverrides'
  | 'localResources'
  | 'compat'
  | 'head'
  | 'deploymentProfile'
  | 'deploymentProfiles'
  | 'dataModel'
  | 'publicOrigins'
  | 'observed'
  | 'operations'
  | 'render'
  | 'pcf'
  | 'implicitGrant'
  | 'logs'
  | 'contentPolicyDefaults'
  | 'richTextCompatibility'
  | 'importedSources'
>;

/** The options of `createSimulator` that start a runtime without a portal. */
export interface StandaloneSimulatorOptions extends SimulatorOptions {
  runtime: { kind: 'model-driven' | 'dataverse-api' };
}

/** `simulator.live`: the optional read bridge to a portal in your own browser. */
export interface LiveConnection {
  /**
   * Connects to your browser through its loopback debugging address and resolves to the status. Your session is used in
   * place: no cookie leaves the browser.
   */
  connect(cdpUrl: string): Promise<JsonObject>;
  status(): JsonObject;
}

export interface ListeningServer {
  readonly listening: boolean;
  address(): string | { address: string; family: string; port: number } | null;
}

export interface SessionDescription extends JsonObject {
  signedIn: boolean;
  contactId: string | null;
  name: string | null;
  roles: string[];
}
export interface SignInOptions {
  /** Manual role override. Without it the memberships of the contact apply. */
  roles?: string[];
  /** Issues the session as a browser sign-in, with its Set-Cookie header in `setCookie`. */
  browserSession?: boolean;
}

/** The filters of a trace query (docs/design/tracing.md). An empty value filters nothing. */
export interface TraceFilters {
  /** A full trace ID, or its first 8 or more characters. */
  traceId?: string | null;
  /** One result, or several as a comma list. */
  result?: string | null;
  kind?: string | null;
  module?: string | null;
  operation?: string | null;
  /** A logical or entity set name. `table` is another name of this filter. */
  entity?: string | null;
  table?: string | null;
  recordId?: string | null;
  status?: string | null;
  host?: string | null;
  actorKind?: string | null;
  actorId?: string | null;
  sessionKey?: string | null;
  visitorId?: string | null;
  portal?: string | null;
  auditId?: string | null;
  search?: string | null;
  /** An ISO date-time or epoch milliseconds. */
  from?: string | number | Date | null;
  to?: string | number | Date | null;
  parentSpanId?: string | null;
  depth?: NumberInput;
  minDurationMs?: NumberInput;
  hasErrors?: boolean | string | null;
  sort?: string | null;
  order?: 'asc' | 'desc' | (string & {}) | null;
  page?: NumberInput;
  pageSize?: NumberInput;
  /** The most traces of an export. */
  limit?: NumberInput;
  /** The width of a statistics bucket. */
  bucketMs?: NumberInput;
}
/** `mirage.trace`: the settings of the trace store. */
export interface TraceSettings {
  level?: 'off' | 'summary' | 'full';
  traces?: number;
  spansPerTrace?: number;
  payloadBytes?: number;
  persist?: boolean;
}
/** `simulator.trace`: the methods of the trace store (docs/design/tracing.md). */
export interface TraceMethods {
  query(filters?: TraceFilters | URLSearchParams): JsonObject;
  spans(filters?: TraceFilters | URLSearchParams): JsonObject;
  tree(traceId: string): JsonObject | null;
  span(spanId: string): JsonObject | null;
  ancestry(spanId: string): JsonObject[];
  stats(filters?: TraceFilters | URLSearchParams): JsonObject;
  export(filters?: TraceFilters | URLSearchParams): unknown;
  clear(): unknown;
  settings(): JsonObject;
  configure(settings: TraceSettings): JsonObject;
  status(): JsonObject;
  subscribe(
    listener: (event: JsonObject) => void,
    options?: {
      /** `false` leaves the captured input and output out. */
      payloads?: boolean;
      /** `trace.flush()` waits for it. */
      flush?: (() => Promise<unknown>) | null;
      events?: string | string[] | null;
      traceId?: string | null;
    },
  ): () => void;
  flush(): Promise<unknown>;
}

/**
 * A time: `now`, a date (`2026-12-31T22:00:00Z`, `2026-12-31`), an anchor (`tomorrow 09:00`, `startOfMonth`, `next monday`),
 * a signed duration (`+3d`, `-1h`), or an anchor followed by signed durations. See mirage/docs/time.md.
 */
export type TimeText = string; // NOSONAR: the name carries the format, which its comment describes
/** `90s`, `10m`, `2h`, `3d`, `2w`, `1mo`, `1y`, `3bd` (business days), joined as in `1d12h`, or ISO 8601. */
export type DurationText = string; // NOSONAR: the name carries the format, which its comment describes
interface TimeMoveChoice {
  /** May be left out for `shift` only: then every table moves. */
  tables?: string[];
  /** Records of the one table in `tables`. */
  ids?: string[];
  /** An OData filter or FetchXML, for the one table in `tables`. */
  filter?: string;
  /** Only these date columns move. */
  columns?: string[];
  /** Columns that stay, as `column` or `table.column`. */
  exclude?: string[];
  /** Whether audit rows, notes, activities and process stages move with their record, or which tables do. */
  history?: boolean | string[];
}
type TimeLanding = { column: string } & ({ ago: DurationText; at?: never } | { at: TimeText; ago?: never });
type TimeWindow = { last: DurationText; from?: never; to?: never } | { from: TimeText; to: TimeText; last?: never };
/** One move of record dates. */
export type TimeMove = TimeMoveChoice &
  (
    | { shift: DurationText }
    | { newest: TimeLanding }
    | { at: TimeLanding & { keep?: boolean } }
    | { spread: TimeWindow & { column?: string; mode?: 'even' | 'scale'; seed?: string | number } }
  );
export type ServerTimeSetting = TimeText | { at?: TimeText; frozen?: boolean };
/** `mirage.time`. */
export interface TimeSettings {
  server?: ServerTimeSetting | null;
  zone?: string | null;
  tokens?: 'server' | 'real';
  /** Whose time `Date` reads in the browser on the pages Mirage serves. */
  pages?: 'real' | 'server';
  asOf?: string | { date: string; apply?: 'start' | 'seed' | 'never' } | null;
  exclude?: string[];
  situations?: Record<string, { server?: ServerTimeSetting; records?: TimeMove[] }>;
  /** The situation a new state starts with. */
  situation?: string | null;
}
export interface TimeStatus extends JsonObject {
  /** False when the caller of `createSimulator` passed a clock of its own. */
  controlled: boolean;
  moved: boolean;
  frozen: boolean;
  real: string;
  server: string;
  offsetMs: number;
  offset: string;
  source: 'default' | 'setting' | 'state' | 'caller';
  zone: string;
  tokens: 'server' | 'real';
  pages: 'real' | 'server';
  situation: string | null;
  situations: string[];
  /** The setting `time.asOf`. Without it the dates that packs declare count: `asOfPacks`. */
  asOf: { date: string; apply: string } | null;
  asOfPacks: { pack: string; date: string; apply: string }[];
  records: { active: number; moves: JsonObject[] };
}
export interface TimeAnswer {
  status: TimeStatus;
  change: JsonObject & { action: string; dryRun: boolean; previous: string; server: string };
}
interface TimeDryRun {
  /** Report the change and make none. */
  dryRun?: boolean;
}
/** The changes of the server time and of record dates. A refused one changes nothing. */
export interface TimeChanges {
  set(at: TimeText, options?: TimeDryRun & { frozen?: boolean }): Promise<TimeAnswer>;
  /** Exactly this distance from the real time, as another runtime has it (`status().offsetMs`). */
  set(at: undefined, options: TimeDryRun & { offsetMs: number }): Promise<TimeAnswer>;
  shift(by: DurationText, options?: TimeDryRun): Promise<TimeAnswer>;
  freeze(options?: TimeDryRun): Promise<TimeAnswer>;
  resume(options?: TimeDryRun): Promise<TimeAnswer>;
  /** Lets the time pass at once: due work runs in due order, one recurrence at most `maxRuns` times (default 100). */
  advance(by: DurationText, options?: TimeDryRun & { maxRuns?: number }): Promise<TimeAnswer>;
  records(moves: TimeMove | TimeMove[], options?: TimeDryRun & { label?: string }): Promise<TimeAnswer>;
  /** Without `id` and `all` the last move. */
  undo(options?: TimeDryRun & { id?: string; all?: boolean }): Promise<TimeAnswer>;
  apply(situation: string, options?: TimeDryRun): Promise<TimeAnswer>;
  reset(options?: TimeDryRun & { server?: boolean; records?: boolean }): Promise<TimeAnswer>;
}
/** `simulator.time`: the server time and the dates of records (mirage/docs/time.md). */
export interface TimeMethods extends TimeChanges {
  status(): TimeStatus;
  /** Calls `listener` once after each change of the server time; returns the function that ends that. */
  onChange(
    listener: (event: {
      previous: number;
      current: number;
      frozen: boolean;
      moved: boolean;
      reason: 'set' | 'shift' | 'freeze' | 'resume' | 'advance' | 'reset' | 'restore';
      version: number;
    }) => void,
  ): () => void;
}

/** The connection data of the local Dataverse API. */
export interface DataverseListener {
  origin: string;
  tlsOrigin: string | null;
  authority: string;
  tenantId: string;
  organizationId: string;
  tdsPort: number | null;
  /** The recorded requests, oldest first. */
  requests(): JsonObject[];
}

export interface PreflightRequest {
  /** `{ id, requires, ... }`: see mirage/docs/capabilities-and-preflight.md. */
  scenario?: JsonObject | null;
  strict?: boolean;
}
export interface PreflightReport extends JsonObject {
  schemaVersion: 1;
  kind: 'paqvilo.mirage.preflight';
  runtime: { kind: RuntimeKind; simulation: string | null; capabilities: JsonObject };
  scope: { scenario: JsonObject | null; requires: unknown[]; strict: boolean };
  sources: JsonObject;
  requirements: (JsonObject & { inScope: boolean; status: string; message?: string | null })[];
  summary: JsonObject & { total: number; satisfied: number; blocking: number };
  diagnostics: Diagnostic[];
}

/** The answer of `sourcesSettled()`. */
export interface SourcesSettled {
  /** The reload passes that have ended since the start, published or failed. */
  reloads: number;
  /** The files the watcher had reported for the last of them, sorted. Empty before the first pass. */
  changed: string[];
}

/** The members that every runtime has. */
export interface RuntimeHandle {
  /** Origin of the runtime, without a trailing slash. */
  readonly url: string;
  readonly instance: JsonObject;
  /** The identity document of `GET /.well-known/paqvilo`. */
  identity(): JsonObject;
  /** Only with `selectedPluginRoot`: the plug-in builds in use. */
  selectedPluginBuilds?(): JsonObject[];
  readonly adminOrigin: string;
  readonly adminUrl: string;
  readonly setupUrl: string;
  /** Token of the app surface. A secret of this runtime. */
  readonly appsToken: string;
  readonly identityProvider: JsonObject & { available: boolean };
  /** Null when `providers.azureEndpoints` is off. */
  readonly azureEndpoints: (JsonObject & { connectionStrings(): JsonObject }) | null;
  /** Null when `dataverse` is off. */
  readonly dataverse: DataverseListener | null;
  readonly store: DataStore;
  readonly live: Pick<LiveConnection, 'status'>;
  /** A detached copy of the state with the runtime's status. `summary` leaves the rows out. */
  state(options?: { summary?: boolean }): JsonObject;
  /** Administration token (header `x-sim-csrf`). A secret of this runtime. */
  readonly csrf: string;
  readonly trace: TraceMethods;
  readonly time: TimeMethods;
  readonly scenes: SceneMethods;
  preflight(request?: PreflightRequest): Promise<PreflightReport>;
  /** Resolves when the queued asynchronous work of the runtime has run. */
  settle(): Promise<unknown>;
  /** What `close()` still waits for, counted by kind. */
  pendingWork(): Record<string, number>;
  /** Reads the sources again. `settle: false` does not wait for queued work first. */
  reload(options?: { settle?: boolean }): Promise<unknown>;
  /**
   * Resolves when the source watcher has nothing left to apply: no change that it reported waits for its reload, no
   * reload runs and none that failed is tried again. That is at once when it is so already. With `after`, the `reloads` of an earlier answer, it also waits
   * until a later reload pass has ended: read the answer, edit a source, then wait with `after`, and the edit is in
   * force although the watcher had not reported it yet. With `after` a failed reload is not an answer: the promise
   * waits while the watcher tries the reload again, and rejects with the error of the reload (as `reload()` throws it)
   * once the last pass has failed and no further attempt is to come. Without `after` a failed pass counts as ended and
   * the promise resolves. A source file that stays held by another program, or refused by its permissions, is looked
   * at again every 30 seconds, and the promise waits for as long as it stays so. There is no time limit; the promise
   * rejects with the code `HostEnded` when the runtime closes.
   */
  sourcesSettled(options?: { after?: number }): Promise<SourcesSettled>;
  /** Stops the listeners, the companion services and the queued work, and releases the state file. */
  close(): Promise<unknown>;
}

/** The runtime of a Power Pages portal. */
export interface PowerPagesSimulator extends RuntimeHandle {
  readonly server: ListeningServer;
  readonly adminServer: ListeningServer;
  readonly appsServer: ListeningServer;
  readonly live: LiveConnection;
  /** The imported portal. A reload replaces it. */
  readonly portal: Portal;
  readonly appsOrigin: string;
  readonly appsUrl: string;
  /** The verification token of portal pages. */
  readonly portalToken: string;
  applyPreset(name: string): Promise<unknown>;
  /** Signs a contact in and returns the Cookie request header of the session. */
  signIn(
    contactId: string,
    options?: SignInOptions,
  ): { cookieHeader: string; setCookie?: string; identity: SessionDescription };
  /** Only with the option `additionalPortals`: the runtimes of the other portals. */
  readonly additionalPortals?: PowerPagesSimulator[];
}

/** The runtime of model-driven apps or of a Dataverse API without a portal. */
export interface StandaloneSimulator extends RuntimeHandle {
  readonly origin: string;
  readonly port: number;
  readonly runtime: { kind: 'model-driven' | 'dataverse-api' } & JsonObject;
  /** The organization runtime behind the APIs. */
  readonly organization: JsonObject;
  status(options?: { reuseCapabilities?: boolean }): JsonObject;
}
export type Simulator = PowerPagesSimulator | StandaloneSimulator;

/**
 * Starts a runtime in this process. The result follows `runtime.kind`; a configured project without a portal returns a
 * StandaloneSimulator too, which its caller has to assert.
 */
export function createSimulator(options: StandaloneSimulatorOptions): Promise<StandaloneSimulator>;
export function createSimulator(options: SimulatorOptions): Promise<PowerPagesSimulator>;

export interface PreflightOptions extends Omit<SimulatorOptions, 'env'>, PreflightRequest {
  /** The environment that `env:NAME` references resolve in. Default: `process.env`. */
  env?: Record<string, string | undefined>;
  loadedPacks?: DataPack[];
  lcid?: number;
}
/** Reports what the runtime of these options supports. It opens no listener. */
export function preflight(options: PreflightOptions): Promise<PreflightReport>;

/** Who a record operation runs as. Without `admin` the portal's table permissions apply. */
export interface RecordIdentity extends JsonObject {
  admin?: boolean;
  contactId?: string | null;
  roles?: string[];
}
export interface DataStoreOptions {
  /** State file. Without it the state stays in memory. */
  file?: string | null;
  state?: JsonObject;
  presetLibrary?: PresetLibrary;
  platform?: JsonObject | null;
  persistence?: NonNullable<SimulatorOptions['persistence']>;
  storageAdapter?: JsonObject | null;
  clock?: Clock;
  ids?: IdSource;
  unpublished?: boolean;
  deferFirstCheckpoint?: boolean;
  /** The caller hands `state` over and does not use it again. */
  ownedState?: boolean;
  onLockRecovery?: ((diagnostic: Diagnostic) => void) | null;
  /** Receives a diagnostic when an idle rewrite of the state file fails. */
  onCompactionFailure?: ((diagnostic: Diagnostic) => void) | null;
}
/** The local tables with their rules and persistence. The members below are supported; others are internal. */
export class DataStore {
  constructor(options?: DataStoreOptions);
  readonly file: string | null;
  state: RuntimeState;
  /** Advances with every committed change. */
  readonly revision: number;
  /** The duration and kind of the last write of the state file. */
  readonly lastSave?: { durationMs: number; mode: string };
  onSave?: (timing: { durationMs: number; mode: string }) => void;
  readonly lockRecoveries: Diagnostic[];
  /** Loads the state file, or writes the initial state when there is none. */
  init(options?: {
    restoredState?: JsonObject;
    restoredStorage?: unknown;
    importDiagnostics?: Diagnostic[];
    prepare?: (state: RuntimeState) => { state: RuntimeState; save: boolean };
  }): Promise<this>;
  /** A detached copy of the state, or of the selected parts. */
  snapshot(projection?: JsonObject, options?: JsonObject): RuntimeState;
  snapshotDigest(): string;
  summary(): JsonObject;
  save(options?: { checkpoint?: boolean }): Promise<unknown>;
  /** Runs `change` as one atomic change of the state. */
  transact<T>(change: (state: RuntimeState) => T | Promise<T>, options?: JsonObject): Promise<T>;
  readOperation<T>(
    read: () => T | Promise<T>,
    options?: { allowPluginCallback?: boolean; duringCommit?: boolean },
  ): Promise<T>;
  replaceState(
    state: JsonObject,
    options?: {
      /** The replacement is refused unless this is still the state: a snapshot as JSON, its digest or the revision. */
      expectedSnapshot?: string;
      expectedDigest?: string;
      expectedRevision?: number;
      returnSnapshot?: boolean;
      cloneInput?: boolean;
      skipSaveIfUnchanged?: boolean;
      nested?: boolean;
    },
  ): Promise<unknown>;
  applyPreset(
    name: string,
    options?: { generatedPresets?: PresetLibrary; returnSnapshot?: boolean; startup?: boolean },
  ): Promise<unknown>;
  get(entity: string, id: string, identity?: RecordIdentity, options?: JsonObject): JsonObject;
  query(
    entity: string,
    parameters?: JsonObject,
    identity?: RecordIdentity,
    paging?: JsonObject,
    options?: JsonObject,
  ): JsonObject;
  fetchXml(xml: string, identity?: RecordIdentity, options?: JsonObject): JsonObject;
  create(entity: string, data: JsonObject, identity?: RecordIdentity, options?: JsonObject): Promise<JsonObject>;
  update(
    entity: string,
    id: string,
    data: JsonObject,
    identity?: RecordIdentity,
    options?: JsonObject,
  ): Promise<JsonObject>;
  /**
   * Updates the row that `id` names, or creates it. `id` is a primary key or a key text of an alternate key, such as
   * `x_code='K1'`. Resolves with `{ created, row }`.
   */
  upsert(
    entity: string,
    id: string,
    data: JsonObject,
    identity?: RecordIdentity,
    options?: JsonObject,
  ): Promise<JsonObject>;
  remove(entity: string, id: string, identity?: RecordIdentity, options?: JsonObject): Promise<unknown>;
  associate(
    entity: string,
    id: string,
    navigation: string,
    targetId: string,
    identity?: RecordIdentity,
    options?: JsonObject,
  ): Promise<unknown>;
  disassociate(
    entity: string,
    id: string,
    navigation: string,
    targetId: string,
    identity?: RecordIdentity,
    options?: JsonObject,
  ): Promise<unknown>;
  /** Rewrites the state file without its journal. */
  compact(): Promise<unknown>;
  stopCompaction(): Promise<unknown>;
  /**
   * Waits for the queued writes before the store closes. Answers false once none has ended for `idleMs` (5000) and none is
   * being saved; the store saves nothing after that.
   */
  finishWrites(options?: { idleMs?: number }): Promise<boolean>;
  /** Releases the record storage. */
  close(): unknown;
}

/** A store or query failure with an HTTP-style status and a stable code. */
export class DataError extends Error {
  constructor(message: string, status?: number, code?: string, details?: unknown);
  status: number;
  statusCode: number;
  code: string;
  details?: unknown;
}

export interface ReadStateOptions {
  /** Only these sections of the state. */
  sections?: string[];
  describeRecords?: boolean;
}
/** Reads a state file of every supported format. */
export function readStateFile(file: string, options?: ReadStateOptions): Promise<RuntimeState>;

export interface SolutionData extends JsonObject {
  roots: string[];
  layers: JsonObject[];
  order: SolutionOrder;
  /** Bound to the location of the sources. */
  fingerprint: string;
  /** The same for equal content at another location. */
  contentFingerprint: string;
  mappings: Record<string, JsonObject>;
  relationships: JsonObject;
  environmentVariables: JsonObject[];
  connectionReferences: JsonObject[];
  diagnostics: Diagnostic[];
  schema: JsonObject;
  stats: JsonObject;
}
/** Imports tables, columns and relationships from Solution folders, XML files and ZIP files. */
export function importSolutionData(
  roots?: string | string[],
  options?: {
    entities?: Iterable<string>;
    cacheFile?: string;
    cache?: unknown;
    order?: SolutionOrder;
    lcid?: number;
    scan?: JsonObject;
    schema?: JsonObject;
    sideHashes?: JsonObject;
    /** Reports a root that cannot be read in `diagnostics` instead of rejecting. */
    allowUnreadableRoots?: boolean;
    /** Cancels the import with an AbortError. */
    signal?: AbortSignal;
  },
): Promise<SolutionData>;

/** Returns a new state with the imported metadata. Mappings and rows that you configured stay. */
export function applySolutionData(
  state: JsonObject,
  metadata: SolutionData,
  options?: {
    webApiTables?: Iterable<string>;
    environmentVariables?: JsonObject;
    connectionReferences?: JsonObject;
    /** Where the variable values come from, for the message about a literal secret. */
    variableLayers?: JsonObject[];
    presetLibrary?: PresetLibrary;
    /** The caller hands `state` over and does not use it again. */
    owned?: boolean;
  },
): RuntimeState;

/**
 * Copies a closed state file with everything that belongs to it. A state that a runtime holds is refused, and so are a
 * destination that has a state and a file that is no state (`StateFileInvalid`).
 */
export function copyState(
  from: string,
  to: string,
  options?: {
    /** Each `providers.storage.<id>.root` of the source's settings. */
    storageRoots?: string[];
  },
): Promise<void>;
/** The running Mirage that holds a state file, or null. With `unknown` nothing can tell whether it still runs. */
export function stateFileHolder(
  file: string,
): Promise<{ pid: number | null; url: string | null; unknown?: true } | null>;

export interface SolutionPluginAssembly {
  id: string;
  name: string;
  version: string;
  /** Null for an unsigned assembly, or when the registration has no full name. */
  publicKeyToken: string | null;
  sourceFile: string;
  binaryPath: string;
}
export function readSolutionPluginAssemblies(
  roots: string | string[],
  options?: { order?: SolutionOrder },
): Promise<SolutionPluginAssembly[]>;

/** Solution folders in the repositories beside the portal's own repository. */
export function discoverSolutionRoots(
  sourceDir: string,
  options?: { cacheFile?: string; diagnostics?: Diagnostic[] },
): Promise<string[]>;
export function resolveSolutionRoots(options?: {
  sourceDir?: string;
  explicitRoots?: string[];
  explicitOrder?: SolutionOrder;
  /** The resolved `mirage` settings of a site. */
  catalogue?: JsonObject | null;
  cacheFile?: string;
}): Promise<{ roots: string[]; order: SolutionOrder; source: string }>;

/** The state of a portal without rows: its tables, permissions and presets. */
export function initialState(
  portal: Portal,
  options?: {
    origin?: string | null;
    packs?: DataPack[];
    metadata?: SolutionData;
    platform?: JsonObject | null;
  },
): RuntimeState;

/** Refreshes a preset in a kept state. Local edits and deletions win over the new defaults. */
export function migrateScenarioState(
  current: JsonObject,
  options: {
    /** The preset as the packs provide it now. */
    latest: JsonObject;
    legacy?: JsonObject;
    shellProfile?: JsonObject;
    managedControls?: JsonObject;
    presetLibrary?: PresetLibrary;
  },
): { state: RuntimeState; report: JsonObject };

/** Loads the packs that match the portal. No module is discovered implicitly. */
export function discoverPacks(options?: {
  project?: JsonObject | null;
  portal?: Portal | null;
  explicit?: (PackSource | { module: PackSource; id?: string })[];
  root?: string;
  packs?: PackSource[];
}): Promise<LoadedPacks>;
export function loadPack(module: PackSource): Promise<DataPack>;
/** The generic presets and those of the packs that match the portal. */
export function presetLibrary(options?: {
  portal?: Portal | null;
  metadata?: SolutionData;
  packs?: DataPack[];
  options?: JsonObject;
}): PresetLibrary;

export interface ProjectConfig extends JsonObject {
  configFile: string;
  version: number;
  runtime: { kind: RuntimeKind } & JsonObject;
  portals: (JsonObject & { id: string; sourceDir: string; solutionRoots: string[] })[];
  defaultPortal: string | null;
  solutions: (JsonObject & { root: string })[];
  solutionRoots: string[];
  solutionOrder: SolutionOrder;
  references: JsonObject[];
  dataPacks: JsonObject[];
  environmentVariables: JsonObject;
  diagnostics: Diagnostic[];
  /** Port, state file and browser of a start by a command. `createSimulator({ projectFile })` does not use them. */
  port?: number | null;
  stateFile?: string | null;
  browser?: JsonObject | null;
  /** The port that `catalogue` or `extends` supplies; the port of the site that links the project comes first. */
  inheritedPort?: number;
  /** The personal settings file beside the project file, when there is one. */
  localFile?: string;
}
/** Reads and checks a Mirage project file. Paths in the result are absolute. */
export function loadProjectConfig(
  configFile: string | URL,
  options?: {
    /** False resolves the paths without reading them. */
    checkSources?: boolean;
    allowMissingSolutions?: boolean;
  },
): Promise<ProjectConfig>;

export interface MirageContextOptions extends ConfigurationSelection {
  packs?: PackSource[];
  portal?: Portal;
  metadata?: SolutionData;
  onStartup?: NonNullable<SimulatorOptions['onStartup']>;
  /** Cancels the binding with an AbortError. `createSimulator` of the context takes its own signal. */
  signal?: AbortSignal;
}
/** Packs, presets and sources that are bound once. The functions keep the argument order of the public ones. */
export interface MirageContext {
  readonly sourceSelection?: JsonObject;
  readonly packs: readonly DataPack[];
  readonly presetLibrary: PresetLibrary;
  readonly DataStore: typeof DataStore;
  readonly createSimulator: ContextSimulatorFactory;
  initialState(portal?: Portal, options?: Parameters<typeof initialState>[1]): RuntimeState;
  applySolutionData(
    state: JsonObject,
    metadata?: SolutionData,
    options?: Parameters<typeof applySolutionData>[2],
  ): RuntimeState;
  migrateScenarioState(
    current: JsonObject,
    options: Parameters<typeof migrateScenarioState>[1],
  ): ReturnType<typeof migrateScenarioState>;
  discoverPacks(): Promise<DataPack[]>;
  resolvePreset(name: string): JsonObject;
  activatePackDeniedRoutes(portal?: Portal, options?: JsonObject): Promise<RegExp[]>;
}
export interface ContextSimulatorFactory {
  (options: StandaloneSimulatorOptions): Promise<StandaloneSimulator>;
  (options?: SimulatorOptions): Promise<PowerPagesSimulator>;
}
export function createMirageContext(options?: MirageContextOptions): Promise<MirageContext>;

/** Loads the sources once and returns their graph (mirage/docs/bootstrap-and-sources.md). */
export function loadSourceGraph(options?: {
  solutionRoots?: string[];
  solutionOrder?: SolutionOrder;
  sourceDir?: string | null;
  lcid?: number;
  bindings?: JsonObject;
}): Promise<JsonObject & { fingerprint: string }>;
