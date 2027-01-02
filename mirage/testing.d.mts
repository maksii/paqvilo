// Type declarations of `paqvilo/mirage/testing` (docs/public-api.md). test/public-types.test.mjs compares them with the
// exports, the accepted option names and the members of the clients.
import type { BrowserLike, RequestContextLike } from './browser-types.mjs';
import type {
  Clock,
  FlowRun,
  FlowRunFilters,
  IdSource,
  JsonObject,
  PageCoverage,
  PowerPagesSimulator,
  Scene,
  Scheduler,
  SessionDescription,
  TimeAnswer,
  TimeChanges,
  TimeStatus,
  TraceFilters,
  TraceSettings,
} from './api.mjs';

type Fetch = typeof globalThis.fetch;

/** `{ cookie }` for the requests of a signed-in contact. */
export function signInHeaders(
  simulator: Pick<PowerPagesSimulator, 'signIn'>,
  contactId: string,
  options?: { roles?: string[]; browserSession?: boolean },
): { cookie: string };
/** Signs a Playwright browser context in. */
export function signInContext(
  context: RequestContextLike,
  simulator: Pick<PowerPagesSimulator, 'url' | 'state'>,
  contactId: string,
  options?: { roles?: string[] },
): Promise<SessionDescription>;

/** Filters of the request audit. An empty value filters nothing. */
export interface AuditFilters {
  kind?: string;
  provider?: string;
  /** One outcome, or several as a comma list. */
  outcome?: string;
  status?: string | number;
  method?: string;
  correlationId?: string;
  /** One ID, a comma list or an array of at most 200. */
  traceId?: string | string[];
  visitorId?: string;
  sessionKey?: string;
  contactId?: string;
  path?: string;
  entity?: string;
  table?: string;
  search?: string;
  from?: string | number;
  to?: string | number;
  afterSequence?: number | string;
  throughSequence?: number | string;
  page?: number | string;
  pageSize?: number | string;
}
export interface TraceExportFilters extends TraceFilters {
  format?: 'json' | 'ndjson' | 'otlp' | (string & {});
}
/** The query of a record list: OData options, FetchXML, or the options of the administration's own list. */
export interface RecordQuery {
  $filter?: string;
  $select?: string;
  $expand?: string;
  $orderby?: string;
  $top?: string | number;
  $skip?: string | number;
  $count?: string | boolean;
  $apply?: string;
  fetchXml?: string;
  fetchxml?: string;
  /** With `page`, `pageSize` or `search` the answer is one page. These options do not go together with a query. */
  page?: string | number;
  pageSize?: string | number;
  search?: string;
  focus?: 'id' | (string & {});
  partitionid?: string;
  sort?: string;
  order?: 'asc' | 'desc' | (string & {});
  /** A parameter alias of an OData option. */
  [alias: `@${string}`]: string;
}

/** Trace methods of a running runtime. They read `/_sim/api/trace`. */
export interface RemoteTraceMethods {
  query(filters?: TraceFilters | URLSearchParams): Promise<JsonObject>;
  spans(filters?: TraceFilters | URLSearchParams): Promise<JsonObject>;
  tree(traceId: string): Promise<JsonObject | null>;
  span(spanId: string): Promise<JsonObject | null>;
  ancestry(spanId: string): Promise<JsonObject[]>;
  stats(filters?: TraceFilters | URLSearchParams): Promise<JsonObject>;
  export(filters?: TraceExportFilters | URLSearchParams): Promise<unknown>;
  settings(): Promise<JsonObject>;
  status(): Promise<JsonObject>;
  configure(settings: TraceSettings): Promise<JsonObject>;
  clear(): Promise<unknown>;
  flush(): Promise<unknown>;
  /** Returns the function that ends the stream; its `closed` resolves when the stream has ended. */
  subscribe(
    listener: (event: JsonObject) => void,
    options?: { signal?: AbortSignal; events?: string | string[]; traceId?: string },
  ): (() => void) & { closed: Promise<void> };
}

/** The client of a runtime that another process started. */
export interface RuntimeClient {
  readonly origin: string;
  transportDiagnostics(): JsonObject[];
  /** An independent visitor. With `personaKey` or `scenario` it is the visitor of that persona. */
  createSession(
    options: Omit<PersonaSessionOptions, 'origin' | 'fetchImpl' | 'config' | 'site'> &
      ({ personaKey: string } | { scenario: string }),
  ): Promise<PersonaSession>;
  createSession(options?: Omit<PortalSessionOptions, 'origin' | 'fetchImpl'>): Promise<PortalSession>;
  personas(options?: { allGroups?: boolean }): Promise<JsonObject>;
  savePersonaCatalog(catalog: JsonObject, options?: { expectedDigest?: string }): Promise<JsonObject>;
  resetPersonaCatalog(options?: { expectedDigest?: string }): Promise<JsonObject>;
  personaRuntimes(): Promise<any>;
  stopPersonaRuntime(id: string): Promise<any>;
  launchPersona(options: {
    /** Pass `personaKey` or `scenario`. */
    personaKey?: string;
    scenario?: string;
    instanceKey?: string;
    returnUrl?: string;
  }): Promise<JsonObject>;
  /** Resets the state of a running Power Pages runtime; `keepCaptures` keeps the captured page shell and stylesheets. */
  reset(options?: { keepCaptures?: boolean }): Promise<void>;
  status(): Promise<JsonObject>;
  identity(): Promise<JsonObject>;
  state(options?: { summary?: boolean }): Promise<JsonObject>;
  witness(options: { tables: string[] }): Promise<VerificationWitness>;
  audit(filters?: AuditFilters | URLSearchParams): Promise<any>;
  exportAudit(filters?: AuditFilters | URLSearchParams): Promise<any>;
  readonly trace: RemoteTraceMethods;
  /** Scene controls for the connected runtime. A stop targets a single run. */
  readonly scenes: {
    list(): Promise<{ scenes: Scene[] }>;
    start(id: string, expectedRunId?: string | null): Promise<{ scene: Scene }>;
    stop(id: string, runId: string): Promise<{ scene: Scene }>;
  };
  /** The server time and the dates of records, over `/_sim/api/time`. */
  readonly time: TimeChanges & {
    status(): Promise<TimeStatus>;
    /** The body of `POST /_sim/api/time`. */
    request(body: JsonObject & { action: string }): Promise<TimeAnswer>;
  };
  /**
   * The findings and the portal requests. A finding that every request repeats is listed once: `count` occurrences from
   * `time` to `lastTime`, with the details and the ids of the latest. `traceId` finds it for the earlier activities too.
   */
  diagnostics(filters?: { traceId?: string }): Promise<any>;
  /** The `localResources` in force and the external URLs that confinement blocked in this run, without query values. */
  localResources(options?: {}): Promise<{
    entries: ({ url: string; file: string; available: boolean } | { standIn: string; derived?: true })[];
    /** Whether pages report: confinement is on, admits no external content, and `localResources` is not empty. */
    recording: boolean;
    blocked: {
      url: string;
      query: boolean;
      element: 'script' | 'link' | 'iframe' | null;
      directive: string;
      integrity: string | null;
      pages: string[];
    }[];
  }>;
  /** The retained log lines after sequence `since` or before sequence `before`, else the newest ones. */
  logs(options?: {
    since?: number;
    before?: number;
    limit?: number;
    type?: string | string[];
    traceId?: string;
  }): Promise<JsonObject>;
  exportBundle(
    filters?: TraceFilters & { format?: 'bundle'; traces?: 'ndjson' | 'otlp' | (string & {}) },
  ): Promise<JsonObject[]>;
  platformSettings(): Promise<any>;
  setPlatformSettings(overrides: JsonObject): Promise<any>;
  resetPlatformSetting(key: string): Promise<any>;
  siteSettings(): Promise<JsonObject[]>;
  setSiteSetting(name: string, value: unknown): Promise<any>;
  resetSiteSetting(name: string): Promise<any>;
  setSnippet(name: string, value: unknown): Promise<any>;
  resetSnippet(name: string): Promise<any>;
  experiments(id?: string): Promise<any>;
  saveExperiment(preset: JsonObject): Promise<any>;
  applyExperiment(id: string): Promise<any>;
  deleteExperiment(id: string): Promise<any>;
  /** Signs a browser context in, or this client when `context` is null. */
  signIn(
    context: RequestContextLike,
    options?: { contactId?: string; roles?: string[]; configuredPersona?: boolean },
  ): Promise<SessionDescription>;
  signIn(
    context?: null,
    options?: { contactId?: string; roles?: string[]; configuredPersona?: boolean },
  ): Promise<{ cookie: string }>;
  signOut(context?: RequestContextLike | null): Promise<any>;
  records(table: string, query?: RecordQuery | URLSearchParams): Promise<any>;
  /** The exported pages and web templates that the portal has answered with since its start. */
  pageCoverage(): Promise<PageCoverage>;
  operations(): Promise<JsonObject[]>;
  /** The tracked cloud flow runs, newest first. */
  flowRuns(filters?: FlowRunFilters): Promise<FlowRun[]>;
  /** Null resets the operation. */
  setOperation(key: string, patch: JsonObject | null): Promise<any>;
  setOperations(
    operations?: Record<string, JsonObject | null> | null,
    options?: { uploadedAssemblies?: string | null },
  ): Promise<any>;
  plugins(): Promise<any>;
  setPluginRules(rules: Record<string, boolean>): Promise<any>;
  liveConnect(cdpUrl: string): Promise<any>;
  liveDisconnect(): Promise<any>;
  captureShell(
    path: string,
    options?: { richText?: boolean; shell?: boolean; timeoutMs?: number },
  ): Promise<JsonObject>;
}
/** Connects to a running local runtime. It never starts or stops one. */
export function connectRuntime(options?: {
  /** Origin of the runtime. Without it the configuration names the runtime. */
  origin?: string;
  config?: string;
  site?: string;
  env?: string;
  repo?: string;
  sourceProfile?: string;
  project?: string;
  fetchImpl?: Fetch;
  /** Limit of each administration request. 0 sets none. */
  timeoutMs?: number;
}): Promise<RuntimeClient>;

export interface PortalSessionOptions {
  origin: string;
  contactId?: string;
  /** Manual role override. Without it the memberships of the contact apply. */
  roles?: string[];
  /** Label of the visitor in reports. */
  id?: string;
  fetchImpl?: Fetch;
  timeoutMs?: number;
  /** Ends the requests of the visitor. */
  signal?: AbortSignal;
}
/** What `fetch` takes, with the options that Node.js adds. */
type FetchOptions = RequestInit & { duplex?: 'half'; dispatcher?: unknown };
/** One HTTP visitor with its own cookies. */
export interface PortalSession {
  readonly id: string;
  readonly origin: string;
  session(): Promise<SessionDescription>;
  witness(options: { tables: string[] }): Promise<VerificationWitness>;
  signIn(contactId: string, options?: { roles?: string[] }): Promise<SessionDescription>;
  signOut(): Promise<SessionDescription>;
  setRoles(roles: string[]): Promise<SessionDescription>;
  /** Requests a portal-relative path. Redirects are not followed. */
  request(route: string, init?: FetchOptions): Promise<Response>;
  json(
    route: string,
    init?: Omit<FetchOptions, 'body'> & { body?: unknown },
  ): Promise<{ status: number; traceId: string | null; auditId: string | null; body: any }>;
  close(): void;
  toJSON(): { id: string; origin: string };
}
export function createPortalSession(options: PortalSessionOptions): Promise<PortalSession>;

export interface PersonaLaunchOptions {
  origin?: string;
  config?: string;
  site?: string;
  /** Pass `personaKey` or `scenario`. */
  personaKey?: string;
  scenario?: string;
  instanceKey?: string;
  returnUrl?: string;
  fetchImpl?: Fetch;
  timeoutMs?: number;
}
export interface PersonaSessionOptions extends PersonaLaunchOptions {
  roles?: string[];
  id?: string;
  signal?: AbortSignal;
}
export interface PersonaSession extends PortalSession {
  readonly persona: JsonObject;
}
export function createPersonaSession(options: PersonaSessionOptions): Promise<PersonaSession>;
/** A new browser context that is signed in as the persona. The caller closes it. */
export function createPersonaBrowserContext<Browser extends BrowserLike>(
  browser: Browser,
  options: PersonaLaunchOptions & { browserOptions?: Parameters<Browser['newContext']>[0] },
): Promise<{
  context: Awaited<ReturnType<Browser['newContext']>>;
  origin: string;
  startPath: string;
  url: string;
  persona: JsonObject;
}>;

export interface MatrixCell<Value = unknown> {
  index: number;
  sessionId: string;
  caseId: string;
  state: 'completed' | 'failed' | 'cancelled';
  value?: Value;
  errorCode?: string;
  durationMs: number;
}
export interface MatrixReport<Value = unknown> {
  total: number;
  started: number;
  completed: number;
  failed: number;
  cancelled: number;
  unstarted: number;
  aborted: boolean;
  concurrency: number;
  peakConcurrency: number;
  durationMs: number;
  cellsPerSecond: number;
  latencyMs: { p50: number | null; p95: number | null; max: number | null };
  results: MatrixCell<Value>[];
}
/** Runs every case once for every visitor. */
export function runSessionMatrix<Session extends Pick<PortalSession, 'id' | 'request'>, Value>(options: {
  sessions: Session[];
  cases: {
    id: string;
    run(
      session: Session,
      context: { signal: AbortSignal; index: number; sessionId: string; caseId: string },
    ): Value | Promise<Value>;
  }[];
  /** 1 to 64. Default 10. */
  concurrency?: number;
  signal?: AbortSignal;
  onResult?: (cell: MatrixCell<Value>) => unknown;
  failFast?: boolean;
  maxCells?: number;
}): Promise<MatrixReport<Value>>;

type TestFunction = (name: string, run: (context: any) => unknown) => unknown;
export const STORAGE_CONTRACT_CASES: readonly string[];
/** Registers the contract of a storage provider with `test` of `node:test`. */
export function runStorageContract(
  test: TestFunction,
  makeProvider: (context: any) => unknown,
  options?: { skip?: string[]; label?: string; clock?: Clock },
): void;

export interface FixedClock extends Clock {
  /** Moves the clock and returns the new time. */
  advance(ms: number): number;
  set(ms: number): number;
}
export function fixedClock(startMs?: number): FixedClock;
/** GUIDs that repeat for the same namespace. */
export function sequentialIds(namespace?: string): IdSource;
export function createScheduler(options?: {
  clock?: Clock | (() => number);
  /** Queued tasks run only through `runDue` and `advance`. */
  manual?: boolean;
  /** Returns the error that an attempt fails with, or null. */
  faults?:
    ((attempt: { task: () => unknown; name: string | null; attempt: number }) => Error | null | undefined) | null;
}): Scheduler;
/** Named states. `create` returns a new fixture each time. */
export function createFixtureRecipes<State extends JsonObject>(
  definitions: Record<string, { state: State; epochMs?: number; namespace?: string }>,
): Readonly<{
  names(): string[];
  create(name: string): { state: State; clock: FixedClock; ids: IdSource; scheduler: Scheduler };
}>;

export interface ParityOracle {
  kind: 'native' | 'official-package' | 'reference-engine';
  name: string;
  version: string;
  scope: string;
}
export interface ParityCase extends JsonObject {
  id: string;
  input: any;
}
export interface ParityCaseFile extends JsonObject {
  schema: string;
  surface: string;
  suite: string;
  oracle: ParityOracle;
  captures: { id: string; sha256: string; capturedAt: string }[];
  cases: ParityCase[];
  history: JsonObject[];
}
type ParityRun = (input: any, context: { surface: string; suite: string }) => unknown;
/** A reason for the whole case, or reasons by pointer. */
type KnownGaps = Record<string, string | Record<string, string>>;
/** Builds a case file from two or more captures. */
export function buildParityCases(options: {
  surface: string;
  suite: string;
  oracle: ParityOracle;
  captures: { sha256: string; capture: { id: string; capturedAt: string }; results: JsonObject[] }[];
  existing?: ParityCaseFile;
  revise?: { date: string; change: string; evidence: string; dropVolatile?: string[] };
  /** Terms that the file must not contain. */
  redact?: string[];
}): ParityCaseFile;
/** The problems of a case file; empty when it is valid. */
export function validateParityCases(value: unknown, expected?: { surface?: string; suite?: string }): string[];
export function loadParityCases(fileUrlOrPath: string | URL): ParityCaseFile;
export function diffParityOutput(
  actual: unknown,
  expected: unknown,
  options?: { volatile?: string[]; gaps?: string[] },
): { pointer: string; actual: unknown; expected: unknown }[];
/** Registers one test for each recorded case. */
export function replayParityCases(
  fileUrlOrPath: string | URL,
  run: ParityRun,
  options?: { test?: TestFunction; knownGaps?: KnownGaps },
): ParityCaseFile;
/** Registers the cases of every file below `cases`. `<adapters>/<surface>.mjs` runs them. */
export function replayParityDirectory(options: {
  cases: string | URL;
  adapters: string | URL;
  /** Folder of the `<surface>.json` files that name known gaps. */
  knownGaps?: string | URL;
  /** Called for each case file with the names of its path; only the files it answers `true` for are replayed. */
  select?: (caseFile: { surface: string; suite: string }) => boolean;
  test?: TestFunction;
  after?: (run: () => unknown) => unknown;
}): Promise<{ files: number; cases: number }>;

/** Hashes of the selected tables, the actor and the operation modes of a runtime. */
export interface VerificationWitness extends JsonObject {
  schemaVersion: 1;
  kind: 'MirageVerificationWitness';
  capturedAt: string;
  selection: JsonObject & { tables: string[] };
  hashes: Record<string, string>;
  scopeSha256: string;
}
export function compareVerificationWitnesses(
  before: VerificationWitness,
  after: VerificationWitness,
): JsonObject & { stable: boolean; changed: string[]; runtimeRevisionChanged: boolean };

// The capture functions run in the page or app that they observe. Their source is pinned evidence.
export function captureModelDrivenContract(input: any, form?: any): Promise<any>;
export function captureModelDrivenControlContract(input: any, form?: any): Promise<any>;
export function captureModelDrivenPresentationContract(input: any, form?: any): Promise<any>;
export function captureModelDrivenDirtyContract(input: any, form?: any): Promise<any>;
export function captureCodeAppContextCacheContract(client: any): Promise<any>;
export function captureCodeAppContextContract(client: any, reference?: any): Promise<any>;
export function captureCanvasDraftInputContract(driver: any, fixture: any): Promise<any>;
export function capturePowerPagesControlContract(input: any): any;
export function capturePowerPagesClientContract(input: any): Promise<any>;
export function captureWebApiInputContract(options: {
  request: (...values: any[]) => unknown;
  collection: string;
  recordId: string;
  fields: any;
  binding?: any;
}): Promise<any>;
export function webApiInputContractCases(): any;
export function webApiScalarReaderCases(): any;

// An export list keeps the helper types above private to this file.
export type { FetchOptions };
