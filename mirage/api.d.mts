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
/**
 * One of the `cases` of a plug-in step's entry in `operations`: the mode of the records that meet all its conditions. It
 * needs at least one condition, and the first case that matches decides (mirage/docs/operations.md).
 */
export interface PluginStepCase {
  /** OData filter on the record as it will be written: the Target's columns over the stored row. */
  when?: string;
  /** Columns that the Target must all have. */
  targetHas?: string[];
  /** Columns of which the Target must have none. */
  targetLacks?: string[];
  /** The message of the step's registration: Create, Update, Delete, CreateMultiple or UpdateMultiple, in any case. */
  message?: string;
  /** The stage of the step's registration. */
  stage?: 10 | 20 | 40;
  mode: 'placeholder' | 'mock' | 'handler' | 'disabled' | 'clr';
  /** The mock answer of this case. */
  status?: number;
  body?: unknown;
}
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

/** What one run changes in a companion service. A setting that is left out keeps its declared value. */
export interface CompanionOverride {
  /** Variables to add or replace, in the shape of the configuration with its placeholders; null removes one. */
  env?: Record<string, string | null>;
  /** Dataverse environment variables to add or replace; null leaves out one that the service sets. */
  environmentVariables?: Record<string, string | number | boolean | null>;
  /** Replaces the whole command. */
  command?: string[];
  /** Arguments to add at the end of the command. */
  args?: string[];
  passEnv?: string[];
  plainEnv?: string[];
  captureStderr?: boolean;
  logFile?: boolean | string;
  timeoutMs?: number;
}

/** A companion service as `loadCompanionServices` describes it: the declared settings, with placeholders in place. */
export interface CompanionServiceDescription extends JsonObject {
  readonly name: string;
  readonly command: string[];
  /** Absolute. */
  readonly cwd: string;
  /** A value that looks like a secret reads `[redacted]`, unless `plainEnv` names it. */
  readonly env: Record<string, string>;
  readonly environmentVariables: Record<string, string>;
  readonly pluginRules: Record<string, boolean>;
}

/** The companion services' own limit in `settle()`, within its `timeoutMs`. */
export interface CompanionWait {
  timeoutMs?: number;
}

/** The rejection of `settle()` when a limit ran out. */
export interface SettleTimeoutError extends Error {
  code: 'SettleTimeout';
  /** Whose work was waited for when the time ran out. */
  side: 'runtime' | 'companions';
  busy: string[];
  /** The portal requests that were open then, if there were any. */
  requests?: PortalRequests;
}

/** The open requests of a portal and the last five finished ones, without query values. */
export interface PortalRequests {
  open: {
    method: string;
    path: string;
    ageMs: number;
    handler: 'not started' | 'running' | 'ended';
    /** What the runtime knows to hold the request back: a lock, a queue, a plug-in step, a flow or a call. */
    waitsFor: string[];
  }[];
  finished: { method: string; path: string; status: number; durationMs: number }[];
}

/**
 * The rejection of `settle()` when a companion service did not answer, or answered with a failure: whether it is quiet is
 * unknown. A service without `/admin/drain` is one of `notDrainable` instead.
 */
export interface SettleUnknownError extends Error {
  code: 'SettleUnknown';
}

/** An access token of a registered application of this runtime. A secret: do not log it. */
export interface ApplicationToken {
  accessToken: string;
  /** `Bearer <accessToken>`. */
  authorizationHeader: string;
  resource: string;
  /** ISO 8601, in the server's time. */
  expiresOn: string;
}

/** The answer of `settle({ companions: true })`: names of companion services. */
export interface CompanionsSettled {
  /** The local Functions hosts, which were quiet together with the runtime. */
  drained: string[];
  /** The services without `/admin/drain`, which cannot say whether they are quiet. Nothing is known about their work. */
  notDrainable: string[];
}

/** One file of a deployment profile: a path, or a path below the portal source folder or the source root. */
export type DeploymentProfileFile = string | { source: string } | { sourceRoot: string };

/** The files of one section of a deployment profile: one, several, or null. */
export type DeploymentProfileFiles = DeploymentProfileFile | DeploymentProfileFile[] | null;

/** The files of one environment. Beside `extends`, null drops the files of the parent in that section. */
export interface DeploymentProfile {
  /** ID of the profile whose files come first in every section. */
  extends?: string;
  pages?: DeploymentProfileFiles;
  environmentVariables?: DeploymentProfileFiles;
  connectionReferences?: DeploymentProfileFiles;
  /**
   * The branch or pattern (`release/*`) that the sources belong to, one of a list, or one per checkout folder name. The
   * checks report another branch; a runtime does not read it.
   */
  expectedBranch?: string | string[] | Record<string, string | string[]>;
}

/** A key or a pattern; with `orMissing` a profile may also have no value for the variable. */
export type DifferingKey = string | { key: string; orMissing?: boolean };

export interface DeploymentProfiles {
  default?: string;
  required?: ('pages' | 'environmentVariables' | 'connectionReferences')[];
  enabled?: { pages?: boolean; environmentVariables?: boolean; connectionReferences?: boolean };
  /**
   * Keys, or patterns such as `shop_*Url`, whose values are meant to differ between the profiles; `paqvilo mirage
   * compare-profiles` reads it. A profile that lacks such a variable is still reported, unless the entry says `orMissing`.
   * The list of a site extends that of the catalogue's defaults; `replace` stands alone.
   */
  differs?: DifferingKey[] | { replace: DifferingKey[] };
  profiles?: Record<string, DeploymentProfile>;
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
  deploymentProfiles?: DeploymentProfiles | JsonObject;
  /** Files with local corrections of the exported portal, relative to `projectRoot` (mirage/docs/corrections.md). */
  corrections?: string | string[] | { replace: string | string[] };
  dataModel?: 'standard' | 'enhanced';
  /** How the site checks table permissions, when the export does not record it. */
  authorizationModel?: 'standard' | 'enhanced';
  /** The Bootstrap version of the site, when the export has no site setting `Site/BootstrapV5Enabled`. */
  bootstrapVersion?: 3 | 5;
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
  /**
   * Starts without any live connection, whatever the state file says, and refuses a later change to one (code `LOCAL_ONLY`).
   * Refused beside `allowLiveWrites: true` and `liveBridge`.
   */
  localOnly?: boolean;
  /** Starts with table permissions enforced, whatever the state file says, and refuses `permissive` (code `PERMISSIONS_ENFORCED`). */
  enforcePermissions?: boolean;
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
  /** `profiles.<deployment profile>` holds the values of one profile: see docs/configuration.md. */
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
  /** `{ enabled, port, ... }`: the local Dataverse API. Beside a configuration it changes only the fields you pass. */
  dataverse?: JsonObject | null;
  dataverseCertificateFile?: string | null;
  /** Local modes by operation key. An entry of a `plugin-step:` key can have `cases`: {@link PluginStepCase}. */
  operations?: JsonObject;
  /** Beside a configuration it replaces the setting; `{ azureEndpoints }` alone changes only the fields you pass. */
  providers?: JsonObject;
  connections?: JsonObject;
  secrets?: JsonObject;
  localServices?: JsonObject | JsonObject[];
  /**
   * Companion services in the shape of the configuration files, for a standalone runtime or beside a configuration. They
   * replace those of the configuration and its startup profile; an empty list starts none. A portal without a
   * configuration takes its services in `startupProfile`.
   */
  companionServices?: JsonObject[];
  /** Changes for this run to the companion services that the configuration or the call declares, by service name. */
  companionOverrides?: Record<string, CompanionOverride>;
  /** Switches declarative plug-in rules on or off for this run, over the startup profile and its companion services. */
  pluginRules?: Record<string, boolean>;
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
  | 'companionOverrides'
  | 'personaContexts'
  | 'identityProvider'
  | 'liveBridge'
  | 'localOverrides'
  | 'localResources'
  | 'compat'
  | 'head'
  | 'deploymentProfile'
  | 'deploymentProfiles'
  | 'corrections'
  | 'dataModel'
  | 'authorizationModel'
  | 'bootstrapVersion'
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

export type FlowRunStatus = 'Running' | 'Waiting' | 'Succeeded' | 'Failed' | 'Cancelled' | 'TimedOut';
export interface FlowRunFilters {
  /** The ID of the cloud flow. */
  processId?: string;
  status?: FlowRunStatus;
}
/** The action that failed a run of a cloud flow. */
export interface FlowRunFailedAction extends JsonObject {
  /** The path of the action through its scopes, branches and loops, for example `Try/Check/else/Call`. */
  action: string;
  /** Inside a loop, from its second turn on: the path with the turn of each loop, for example `Each/Call#3`. */
  iteration?: string;
  type: string | null;
  status: 'Failed' | 'TimedOut';
  /** The error code, for example `ActionFailed` or `InvalidTemplate`. */
  code: string | null;
  /** The status code of the answer that failed the action. */
  statusCode?: number;
  /** Null in a run with secured inputs, outputs or parameters. */
  message: string | null;
}
/** One tracked run of a cloud flow, without its trigger input and the outputs of its actions. */
export interface FlowRun extends JsonObject {
  id: string;
  processId: string;
  status: FlowRunStatus;
  /** ISO times. `endtime` is null while the run is open. */
  starttime: string;
  endtime: string | null;
  /** For example `Automated`, `Recurrence`, `Manual` or `ChildFlow`. */
  triggertype: string | null;
  /** The row whose change started the run; null for every other trigger. */
  triggerRow: { table: string; id: string | null } | null;
  correlationId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** The action that failed the run; null for every other run. */
  failedAction: FlowRunFailedAction | null;
}

/** The answer of `sourcesSettled()`. */
export interface SourcesSettled {
  /** The reload passes that have ended since the start, published or failed. */
  reloads: number;
  /** The files the watcher had reported for the last of them, sorted. Empty before the first pass. */
  changed: string[];
}

/**
 * The data of `applyDataset()`: a dataset fragment (mirage/docs/data-packs.md), as `generateDataset` answers it, or
 * with `replace` the sections of a preset.
 */
export interface DatasetInput extends JsonObject {
  tables?: Record<string, JsonObject[]>;
  mappings?: JsonObject;
  permissions?: JsonObject[];
  plugins?: JsonObject[];
  /** The preset whose missing rows are added first. Not with `replace`. */
  base?: string;
}
export type ApplyDatasetOptions =
  | {
      /** Names a slice: a state that already has it stays as it is. */
      id?: string;
      pack?: string;
      replace?: false;
      /** Changes the named columns of existing rows. */
      patchRows?: boolean;
      groupMetadata?: 'existing' | 'slice';
      /** Needs `id`. */
      additivePermissions?: boolean;
    }
  | {
      /** The name shown where a preset has its name. */
      id?: string;
      /** Replaces each section that the dataset has, as `applyPreset` does. */
      replace: true;
    };
type DatasetRows = Record<string, { added: number; alreadyPresent?: number; patched?: number }>;
export interface DatasetApplied {
  /** False when the state already had the slice `id`: nothing changed. */
  applied: boolean;
  /** Rows by table. */
  tables: DatasetRows;
  /** The rows of the preset that `base` names. */
  base?: DatasetRows;
  plugins: number;
  permissions: number;
  memberships: number;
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
  /**
   * An access token that the local authority issues to a registered confidential application, as its
   * `client_credentials` request would get it. `resource` defaults to the Dataverse origin. No secret is read or made.
   */
  applicationToken(appId: string, options?: { resource?: string }): ApplicationToken;
  /** Resolves when the queued asynchronous work of the runtime has run. */
  settle(options?: { companions?: false; timeoutMs?: number }): Promise<void>;
  /**
   * Also waits for the local Functions hosts among the companion services, until a full pass finds everything quiet.
   * Rejects with the code `SettleTimeout` after `timeoutMs` (default 60000, or a longer `companions.timeoutMs`) and names
   * what is still busy, and with `SettleUnknown` when a service did not answer or answered with a failure.
   */
  settle(options: { companions: true | CompanionWait; timeoutMs?: number }): Promise<CompanionsSettled>;
  /** Only a call that waits for companions returns a report. */
  settle(options?: { companions?: boolean | CompanionWait; timeoutMs?: number }): Promise<CompanionsSettled | void>;
  /**
   * Applies a dataset to the running state. It is checked first as a startup dataset is, and nothing changes when it is
   * refused (an error with a `DATASET_*` code). By default missing rows, mappings, rules and permissions are added.
   */
  applyDataset(dataset: DatasetInput, options?: ApplyDatasetOptions): Promise<DatasetApplied>;
  /** The tracked cloud flow runs, newest first. Await `settle()` first: a row trigger runs after its write. */
  flowRuns(filters?: FlowRunFilters): FlowRun[];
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

/** Counts since the start of the runtime, whoever sent the requests. */
export interface PageCoverage {
  pages: {
    total: number;
    /** The number of pages opened at least once. */
    opened: number;
    items: {
      id: string;
      name: string | null;
      url: string | null;
      /** False for a page that visitors cannot open. */
      published: boolean;
      opened: number;
    }[];
  };
  templates: { total: number; rendered: number; items: { id: string; name: string | null; rendered: number }[] };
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
  /** The status without the state, as `state({ summary: true }).status`: for example `corrections` and `bootstrap`. */
  status(): JsonObject;
  /** The exported pages and web templates that this portal has answered with since its start. */
  pageCoverage(): PageCoverage;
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
  /** The configured deployment profile to report on. Default: the one pinned in the saved state, else the configured default. */
  selectedProfile?: string;
}
/** Reports what the runtime of these options supports. It opens no listener. */
export function preflight(options: PreflightOptions): Promise<PreflightReport>;

export interface BuildPluginsOptions {
  /** Catalogue file, as `--config`. Without it and `projectFile`: `./paqvilo.config.yml`. */
  config?: string;
  /** Catalogue site, as `--site`. Default: the catalogue's default site. */
  site?: string;
  /** Catalogue environment, as `--env`. */
  env?: string;
  /** Portal checkout root, as `--repo`. */
  repo?: string;
  sourceProfile?: string;
  /** Mirage project file, as `--project`: a path or a file URL. Pass it or `config` and `site`, not both. */
  projectFile?: string | URL;
  /** Assembly names, as `--assembly`. Default: every registered assembly. A name without a project is a failure. */
  assembly?: string | string[];
  /** Build configuration, as `--configuration`. Default: `Release`. */
  configuration?: string;
  /** Build also what is up to date, as `--force`. */
  force?: boolean;
  /** Only say which builds are out of date, as `plugins check`. */
  check?: boolean;
  onProgress?(event: { name: string; status: 'building'; reason: string } | { status: 'waiting'; pid?: number }): void;
}
export interface PluginBuildAssembly {
  name: string;
  status: 'built' | 'current' | 'stale' | 'failed' | 'no-project';
  project: string | null;
  /** The DLL in the builds folder. */
  file: string;
  sha256: string | null;
  reason?: string;
  output?: string;
  durationMs?: number;
}
/** The `--json` report of `paqvilo mirage plugins build` and `check`. */
export interface PluginBuildReport {
  schemaVersion: 1;
  /** False when an assembly failed, is out of date after `check`, or was named and has no project. */
  ok: boolean;
  command: 'build' | 'check';
  builds: string;
  assemblies: PluginBuildAssembly[];
  diagnostics: Diagnostic[];
}
/**
 * `paqvilo mirage plugins build` (`check: true`: `plugins check`). It runs the projects' own builds with the local .NET
 * SDK: pass trusted sources only. Nothing is deployed.
 */
export function buildPlugins(options?: BuildPluginsOptions): Promise<PluginBuildReport>;

export interface BuildDotnetProjectsOptions {
  /** Catalogue file, as `--config`. Without it and `projectFile`: `./paqvilo.config.yml`. */
  config?: string;
  /** Catalogue site, as `--site`. Default: the catalogue's default site. */
  site?: string;
  /** Checkout root that `{ sourceRoot }` folders start at, as `--repo`. */
  repo?: string;
  /** Mirage project file, as `--project`: a path or a file URL. Pass it or `config` and `site`, not both. */
  projectFile?: string | URL;
  /** Names in `dotnetBuilds`, as `--name`. Default: every declared build. */
  name?: string | string[];
  /** Build also what is up to date, as `--force`. */
  force?: boolean;
  /** Only say which builds are missing or out of date, as `dotnet-builds check`. Nothing is built or downloaded. */
  check?: boolean;
  onProgress?(event: { name: string; status: 'building'; reason: string } | { status: 'waiting'; pid?: number }): void;
}
export interface DotnetProjectBuild {
  name: string;
  status: 'built' | 'current' | 'stale' | 'failed';
  /** The project or solution file, or null when its source folder cannot be read. */
  project: string | null;
  /** The output folder, which a companion command names. */
  folder: string;
  reason?: string;
  output?: string;
  durationMs?: number;
}
/** The `--json` report of `paqvilo mirage dotnet-builds build` and `check`. */
export interface DotnetBuildReport {
  schemaVersion: 1;
  /** False when a build failed, or is missing or out of date after `check`. */
  ok: boolean;
  command: 'build' | 'check';
  builds: DotnetProjectBuild[];
  diagnostics: Diagnostic[];
}
/**
 * `paqvilo mirage dotnet-builds build` (`check: true`: `dotnet-builds check`) for the `dotnetBuilds` of a configuration. It
 * runs the projects' own builds with the local .NET SDK: pass trusted sources only. Nothing is deployed.
 */
export function buildDotnetProjects(options?: BuildDotnetProjectsOptions): Promise<DotnetBuildReport>;

export interface FindDotnetSdkOptions {
  /** The environment with DOTNET_ROOT, PATH and the home folder. Default: `process.env`. */
  env?: Record<string, string | undefined>;
}
export interface DotnetSdkReport {
  /** False when no SDK of major version `minimumMajor` or later was found. */
  ok: boolean;
  /** The oldest major version that the builds accept. */
  minimumMajor: number;
  version: string | null;
  /** The full path of the `dotnet` command, which need not be on PATH. */
  command: string | null;
  /** The folder of the installation, a value for DOTNET_ROOT. */
  root: string | null;
  /** What to do when there is none. */
  reason?: string;
}
/**
 * The .NET SDK that `buildPlugins` and `buildDotnetProjects` use: DOTNET_ROOT, PATH, then the standard install folders,
 * those of Homebrew among them. Nothing is started.
 */
export function findDotnetSdk(options?: FindDotnetSdkOptions): Promise<DotnetSdkReport>;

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
/** Reads a state file of this version, plain JSON or a journal. */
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
  /** The port that `extends` supplies; the port of the site that links the project comes first. */
  inheritedPort?: number;
  /** The catalogue site that `extends` names, its file, and the environment that its checks select by themselves. */
  inheritedSite?: { name: string; environment: string; file: string };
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
    /** False leaves `<name>.local.yml` and the extended catalogue's personal file out. */
    includeLocal?: boolean;
  },
): Promise<ProjectConfig>;

/**
 * The companion services that `createSimulator` starts with the same options, in their order. Nothing is started, and a
 * missing Solution folder is no error.
 */
export function loadCompanionServices(
  options: ConfigurationSelection & Pick<SimulatorOptions, 'profile' | 'companionOverrides' | 'pluginRules'>,
): Promise<CompanionServiceDescription[]>;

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

/** A part of a model-driven app that the local app does not support. */
export interface UnsupportedAppPart {
  kind: 'site-map' | 'dashboard' | 'table' | 'form-control' | 'command' | 'view' | 'view-column';
  /** The place inside the app, such as the form, tab and section. */
  where: string;
  name: string;
  table?: string;
  reason: string;
}
interface AppPartVerdict {
  supported: boolean;
  reason?: string;
}
export interface ModelDrivenAppReport {
  id: string;
  uniqueName: string | null;
  name: string;
  siteMap: {
    id: string;
    title: string;
    groups: {
      id: string;
      title: string;
      items: (AppPartVerdict & { id: string; title: string; kind: string; table?: string })[];
    }[];
  }[];
  dashboards: {
    id: string;
    name: string;
    components: (AppPartVerdict & { name: string; kind: string; table?: string })[];
  }[];
  tables: {
    name: string;
    label?: string;
    /** Whether the sources describe the table. */
    imported: boolean;
    /** The sources do not describe this table of the platform: the local organization serves it with its standard columns. */
    standard?: true;
    columns?: number;
    forms: {
      id: string;
      name: string;
      /** The sources have no form for the table: the local app makes one. */
      generated?: true;
      tabs: number;
      controls: number;
      scripts: boolean;
      unsupported: {
        control: string | null;
        label: string | null;
        tab: string | null;
        section: string | null;
        reason: string;
      }[];
    }[];
    /** `supported: false` with a `reason` only for a view that the local app cannot query. */
    views: (Partial<AppPartVerdict> & {
      id: string;
      name: string;
      default: boolean;
      generated?: true;
      columns: string[];
    })[];
    commands: (AppPartVerdict & { id: string; label: string | null })[];
  }[];
  unsupported: UnsupportedAppPart[];
  counts: Record<'areas' | 'pages' | 'dashboards' | 'tables' | 'forms' | 'views' | 'commands' | 'unsupported', number>;
}
/**
 * The model-driven apps of the Solution sources and what the local app does not support of them. It reads local files and
 * starts nothing (mirage/docs/model-driven-apps.md).
 */
export function modelDrivenInventory(options: {
  solutionRoots: string[];
  solutionOrder?: SolutionOrder;
  analysisLimits?: JsonObject;
  lcid?: number;
  modelDriven?: JsonObject;
  canvas?: JsonObject | null;
  projectRoot?: string;
}): Promise<{ apps: ModelDrivenAppReport[]; unsupportedFeatures: string[]; diagnostics: JsonObject[] }>;

/** What the source has for one correction with one deployment profile (mirage/docs/corrections.md). */
export type CorrectionStatus =
  'applied' | 'not-needed' | 'source-changed' | 'target-missing' | 'file-missing' | 'not-selected' | 'pending';
export interface CheckCorrectionsOptions {
  /** The catalogue; `./paqvilo.config.yml` without it and without `projectFile`. */
  config?: string;
  site?: string;
  env?: string;
  repo?: string;
  sourceProfile?: string;
  /** A Mirage project file instead of a catalogue site, and its portal (default: its `defaultPortal`). */
  projectFile?: string;
  portalId?: string;
  /** Portal export instead of the source of the site. */
  sourceDir?: string;
  /** Unpacked Solution folders instead of the configured ones. */
  solutionRoots?: string[];
}
export interface CorrectionsCheck {
  schemaVersion: number;
  /** False when an entry is stale or a finding is an error: the command then exits 1. */
  ok: boolean;
  command: 'corrections';
  /** The checked deployment profiles; null is a start without one. */
  profiles: (string | null)[];
  /** The ids of the entries that no profile needs any longer. */
  stale: string[];
  findings: { code: string; severity: 'error' | 'warning'; correction: string; file: string; message: string }[];
  entries: {
    id: string;
    /** The id of the entry whose `targets` name this variable. */
    group?: string;
    purpose: CorrectionPurpose;
    file: string;
    stale: boolean;
    /** Only a running Mirage can check it: the roles of a contact. */
    pending?: true;
    appliedFor: (string | null)[];
    statuses: { profile: string | null; status: CorrectionStatus; message?: string }[];
  }[];
}
export type CorrectionPurpose = 'matches-live' | 'fixes-defect' | 'local-only';
/**
 * What `paqvilo mirage corrections --check --json` answers for a configuration: which local corrections still match the
 * source, for every deployment profile. It reads local files and starts nothing.
 */
export function checkCorrections(options?: CheckCorrectionsOptions): Promise<CorrectionsCheck>;

export interface DeploymentProfileOptions {
  /** A configured deployment profile, or null for a start without one. Default: the default profile of the site. */
  deploymentProfile?: string | null;
}
export interface ObservedSettings {
  /** The deployment profile of these settings; null without one. */
  deploymentProfile: string | null;
  /** The profiles that it extends, directly or not, the nearest first. */
  extends: string[];
  /** The merged `observed` settings. A setting that nobody states is absent: its default applies. */
  observed: JsonObject;
  /** Each value of `observed`, also those inside a mapping. A list is one value. */
  values: {
    /** The names that lead to the value, such as `['headers', 'page', 'x-invented']`. */
    path: string[];
    value: unknown;
    /** The deployment profile that states the value; null for the site itself. */
    profile: string | null;
  }[];
}
/**
 * The `observed` settings that a start with a deployment profile uses, and where each value comes from. Pass the
 * `observed` and `deploymentProfiles` declarations together or use the result of `resolveMirageConfig` from
 * `paqvilo/lense` for absolute plug-in source roots. It reads no file.
 */
export function resolveObservedSettings(settings: JsonObject, options?: DeploymentProfileOptions): ObservedSettings;

export interface ProfileCorrection {
  id: string;
  /** Whether the entry changes nothing, instead of stopping a start, while a file it reads is missing. */
  optional: boolean;
  /** The absolute paths of the files that the entry reads, also of a missing one. Empty for an entry without a file. */
  files: string[];
}
/**
 * The local corrections that a start with a deployment profile selects. `settings` is what `resolveMirageConfig` of
 * `paqvilo/lense` returns. It reads the corrections files and not the portal; a wrong file rejects as at a start.
 */
export function readProfileCorrections(
  settings: JsonObject,
  options?: DeploymentProfileOptions,
): Promise<ProfileCorrection[]>;

/**
 * Clears the data of a state file that no runtime holds. A current state keeps captures, evidence, scenarios, registrations
 * and users. A state from an earlier release is cleared in full, including its captured shell, scenarios, registrations
 * and users (mirage/docs/state-storage.md). Links are not followed. A path without a state rejects with the code
 * `StateFileNotFound` and `wouldClear`, the files that would have gone.
 */
export function resetState(options: {
  stateFile: string;
  /** The roots of local-disk storage, relative to the folder of the state file or absolute. */
  storageRoots?: string[];
  /** Only answer what would go. */
  dryRun?: boolean;
}): Promise<{
  stateFile: string;
  dryRun: boolean;
  cleared: { file: string; holds: string }[];
  kept: { file: string; reason: string }[];
  /** The number of cleared records per table. */
  rows: Record<string, number>;
  /** An earlier release wrote the state: it is cleared unread, with its scenarios, registrations, users and captured page shell. */
  earlierState?: true;
}>;

/**
 * Applies the setting of Mirage's own listeners to a server your project created, and returns it: the server never
 * closes an idle connection after a time, so end connections in your own close (`closeAllConnections()`).
 */
export function keepIdleConnections<Server extends { keepAliveTimeout: number; listen(...args: any[]): unknown }>(
  server: Server,
): Server;
