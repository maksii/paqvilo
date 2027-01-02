// Type declarations of `paqvilo/mirage/acceptance` (docs/public-api.md). test/public-types.test.mjs compares them with
// the exports and the accepted option names.
import type { BrowserContextLike, BrowserLaunchOptions, BrowserLike, FrameLike, PageLike } from './browser-types.mjs';
import type { Diagnostic, JsonObject, Portal, PortalRequests } from './api.mjs';
import type { PortalSession } from './testing.mjs';

type Fetch = typeof globalThis.fetch;
type Environment = Record<string, string | undefined>;

/** Launch options of Playwright, for a browser and for a persistent context. */
// This export list also keeps the helper types of this file private to it.
export type { BrowserLaunchOptions } from './browser-types.mjs';
/** The browser of owned runs: `PAQVILO_BROWSER`, else Edge on Windows and Chromium elsewhere. */
export function browserChannel(options?: { platform?: string; env?: Environment }): string;
export function browserLaunchOptions(
  options?: BrowserLaunchOptions,
  config?: { platform?: string; env?: Environment },
): BrowserLaunchOptions;
export function windowsLaunchOptions(options?: BrowserLaunchOptions): BrowserLaunchOptions;
/** Launch options of an anonymous capture with a debugging port. */
export function captureLaunchOptions(channel: string, port: number, platform?: string): BrowserLaunchOptions;
export const BROWSER_HANG_GUARD_MS: number;
export const CHROMIUM_DISABLED_FEATURES: readonly string[];
export const CHROMIUM_DEFAULT_DISABLED_FEATURES: string;

/** Read the table until exactly `count` rows match the same criteria as a waitRecord step. */
export function waitForRecords<Row extends object>(
  readRows: (entity: string, signal: AbortSignal) => readonly Row[] | Promise<readonly Row[]>,
  query: {
    entity: string;
    fields?: Record<string, unknown>;
    contains?: Record<string, string>;
    lookups?: Record<string, string | { id: string; logical_name?: string } | null>;
    empty?: readonly string[];
    /** Default 1. */
    count?: number;
    /** Default 15000. Includes time spent reading. */
    timeoutMs?: number;
    /** Default 100. */
    pollMs?: number;
  },
): Promise<Row[]>;

export interface AcceptanceFlow extends JsonObject {
  name: string;
  /** `local` (default) or `live`. */
  mode?: string;
  /** The steps, each with an `action` and only the keys that action takes. */
  steps?: JsonObject[];
  allowedHttpStatuses?: number[];
}
/** A defect of the portal sources: `file` still contains `contains`, or still lacks `notContains`. */
export type SourceGuard = {
  /** Path inside `sourceRoots` with `/` separators. Of several files, one with the defect is enough. */
  file: string | string[];
} & ({ contains: string | RegExp; notContains?: undefined } | { notContains: string | RegExp; contains?: undefined });
/** An expected entry whose `sourceGuard` no longer holds; it did not apply and can be deleted. */
export interface UnneededAllowance {
  id: string;
  list: 'expectedConsole' | 'expectedPageErrors';
  reason: string;
  message: string;
}
/** An expected entry that did not apply to local pages because the correction in its `correctedBy` did. */
export interface CorrectedAllowance {
  id: string;
  list: 'expectedConsole' | 'expectedPageErrors';
  correctedBy: string;
}
/** Which local corrections a runtime applies: everything, all but the repaired defects of the hosted site, or none. */
export type CorrectionSwitch = 'all' | 'faithful' | 'none';
export interface CorrectionsStamp {
  apply: CorrectionSwitch;
  /** The number of corrections that the site has. */
  configured: number;
  /** The IDs of those that apply. */
  applied: string[];
}
export interface ExpectedConsoleMessage {
  message: string;
  evidence: string;
  id?: string;
  /** The entry applies only while every guard holds. */
  sourceGuard?: SourceGuard | SourceGuard[];
  /**
   * ID of the correction that repairs the defect locally. On a local page the entry applies only while that correction does
   * not; on the hosted site it always applies.
   */
  correctedBy?: string;
}
export interface ExpectedPageError {
  message: string;
  /** Served path of the script in the top stack frame. */
  script?: string;
  /** Exported source file, when the top stack frame names it. */
  sourceFile?: string;
  page: string;
  evidence: string;
  flow?: string;
  id?: string;
  /** The entry applies only while every guard holds. */
  sourceGuard?: SourceGuard | SourceGuard[];
  /**
   * ID of the correction that repairs the defect locally. On a local page the entry applies only while that correction does
   * not; on the hosted site it always applies.
   */
  correctedBy?: string;
}
export interface AcceptanceResult extends JsonObject {
  passed: boolean;
  evidenceDirectory: string;
  flows: JsonObject[];
  allowancesNoLongerNeeded?: UnneededAllowance[];
  allowancesCorrected?: CorrectedAllowance[];
  corrections?: CorrectionsStamp;
  /** The exported pages and web templates that the runtime answered with during the run. */
  pageCoverage?: {
    pages: {
      total: number;
      opened: number;
      notOpened: { name: string | null; url: string | null; published: boolean }[];
    };
    templates: { total: number; rendered: number; notRendered: (string | null)[] };
  };
}
/** Runs the flows in a browser of its own, or in a context of its own in `browser`, and writes the evidence. */
export function runAcceptance(options: {
  localUrl: string;
  /** Origin of the reference site for a comparison. */
  liveOrigin?: string;
  cdpUrl?: string;
  outputDir: string;
  flows: AcceptanceFlow[];
  nativeNetworkBaseline?: JsonObject | null;
  nativeBrowserDiagnosticBaseline?: JsonObject | null;
  channel?: string;
  /** A Chromium browser of Playwright that you launch and close; the local flows run in a context of their own in it. Not with `channel`. */
  browser?: BrowserLike | null;
  timeout?: number;
  navigationCommitReserveMs?: number;
  /** Runs on the local browser context before the flows. Give the parameter the `BrowserContext` type of your Playwright. */
  prepareContext?: ((context: any) => unknown) | null;
  onNavigationHold?: ((hold: any) => unknown) | null;
  /** Capabilities that the flows need, as IDs or patterns. */
  requires?: string[] | null;
  /** Refuses to start without the `requires`, and fails for an entry whose `sourceGuard` no longer holds. */
  strict?: boolean;
  expectedConsole?: ExpectedConsoleMessage[];
  expectedPageErrors?: ExpectedPageError[];
  /** Folders of the portal sources under test, for the `sourceGuard` of an expected entry. */
  sourceRoots?: string[];
  /** Refuses a runtime with another value of the corrections switch. A runtime without corrections has every value. */
  corrections?: CorrectionSwitch;
}): Promise<AcceptanceResult>;
/** True for the lifecycle requests of the runtime, which are not portal work. */
export function simulatorBackgroundRequest(value: string, origin: string): boolean;

/** Compares one page with the reference site. It only reads. */
export function verifyParity(options: {
  localUrl: string;
  origin: string;
  cdpUrl: string;
  path?: string;
  outputDir: string;
  viewport?: { width: number; height: number };
  timeout?: number;
  readinessTimeout?: number;
  settleMs?: number;
  allowLoopbackLive?: boolean;
  sessionStorageSeeds?: Record<string, string>;
  requiredSelectors?: string[];
}): Promise<JsonObject & { passed: boolean; verified: boolean; differences: JsonObject[] }>;
/** Compares the answers of explicit GET contracts. */
export function compareReferenceContracts(options: {
  localUrl: string;
  origin: string;
  cdpUrl: string;
  contracts: (JsonObject & { id: string; path: string })[];
  outputDir: string;
  bridge?: any;
  /** Pass `localSession` or `localVisitor`. */
  localSession?: PortalSession;
  localVisitor?: JsonObject;
}): Promise<JsonObject & { passed: boolean; contracts: JsonObject[] }>;

export interface SettleOptions {
  timeout?: number;
  quietMs?: number;
  pollMs?: number;
}
export interface PageObservation {
  requests: JsonObject[];
  overflow: boolean;
  disposed: boolean;
  closed: boolean;
  pendingRequests: JsonObject[];
  supersededReads: JsonObject[];
  failures: JsonObject[];
}
export type SettledPage = PageObservation & { settled: boolean; passed: boolean; waitedMs: number };
interface LifecycleOptions {
  origin: string;
  maxRecords?: number;
  clock?: {
    now(): number;
    setTimeout(callback: () => void, delayMs: number): any;
    clearTimeout(timer: any): void;
  };
}
/** Observes a page. Attach before the navigation. */
export function observePageLifecycle(
  page: PageLike,
  options: LifecycleOptions,
): Promise<{
  snapshot(): PageObservation;
  settle(options?: SettleOptions): Promise<SettledPage>;
  dispose(): Promise<void>;
}>;
/** Observes the present and future pages of a context. */
export function observeContextLifecycle(
  context: BrowserContextLike,
  options: LifecycleOptions,
): Promise<{
  /** Await it after you create a page and before you navigate it. */
  ready(): Promise<void>;
  settle(options?: SettleOptions): Promise<JsonObject & { settled: boolean; passed: boolean; waitedMs: number }>;
  dispose(): Promise<void>;
}>;
/** Observes the policy diagnostics of a page. Attach before the navigation. */
export function observeBrowserPolicyDiagnostics(
  page: PageLike,
  options: { origin: string; capturedAssets?: JsonObject[] },
): Promise<{
  report(): Promise<{
    version: 1;
    origin: string;
    browser: any;
    observedAt: string;
    overflow: boolean;
    diagnostics: JsonObject[];
  }>;
  dispose(): Promise<void>;
}>;

/** Static files of one origin, by content digest. */
export class AssetCache {
  constructor(options: { directory: string; origin?: string | null; fetchImpl?: Fetch });
  readonly directory: string;
  readonly origin: string | null;
  /** Reads the manifest. Call it first. */
  init(): Promise<this>;
  manifest(): { version: 1; assets: JsonObject[] };
  save(): Promise<unknown>;
  /** Publishes the captured files together, or none of them. */
  transaction<T>(
    capture: (cache: AssetCache) => Promise<T>,
    options?: { accept?: (result: T) => boolean; publish?: (result: T) => unknown },
  ): Promise<T>;
  capture(
    paths: string[],
    bridge: any,
    options?: { observedAspNetScripts?: any; expectedContentType?: string },
  ): Promise<JsonObject>;
  captureOfficeFonts(urls: string[], options?: { portalOrigin?: string | null }): Promise<JsonObject>;
  capturePublic(paths: string[], options?: { portalOrigin?: string | null; recursive?: boolean }): Promise<JsonObject>;
  capturePublicAlias(
    alias: { sourcePath: string; targetPath: string; requiredCodepoints?: number[] },
    options?: { portalOrigin?: string | null },
  ): Promise<JsonObject>;
  /** The cached answer of a path, or null. */
  get(
    path: string,
    options?: { origin?: string | null },
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array } | null>;
  clear(): Promise<void>;
}

/** Refuses a path that can leave the portal or reach its administration. Returns the path. */
export function validateLivePath(pathname: string): string;
export function decodePagingCookie(value: string | null | undefined): string | null;
/** Reads every page. It throws for a partial or repeated page. */
export function collectFetchXmlPages(options: {
  readPage(request: { page: number; cookie: string | null; pageSize: number }): Promise<{
    entities: JsonObject[];
    more_records?: boolean;
    paging_cookie?: string | null;
  }>;
  idColumn: string;
  pageSize?: number;
  maxPages?: number;
  simplePaging?: boolean;
}): Promise<{ records: JsonObject[]; pages: JsonObject[]; complete: true }>;
export function escapeXmlAttribute(value: unknown): string;
/** Query values without secrets, in the form they were given in. */
export function auditQuery(value: unknown): any;

/** `page`: the text box in the page; `native`: the frames of the older control; `adapter`: a frame in the control. */
export type RichTextMode = 'page' | 'native' | 'adapter';
/** The editable body, as a locator of the page or frame that you pass. */
export function richTextBody<Page extends FrameLike>(
  page: Page,
  field: string,
  options?: { mode?: RichTextMode },
): ReturnType<Page['locator']>;
export function resolveRichTextMode(
  page: FrameLike,
  field: string,
  options?: { timeout?: number },
): Promise<RichTextMode>;
/** Waits until the modal that shows the frame has finished opening. */
export function settleHostModal(frame: FrameLike, options?: { timeout?: number }): Promise<void>;
/** Edits a rich text control and returns the mode that was used. */
export function editRichText(
  page: FrameLike,
  field: string,
  text: string,
  options?: { mode?: RichTextMode | 'auto' },
): Promise<RichTextMode>;
export function assertRichText(
  page: FrameLike,
  field: string,
  text: string,
  options?: { mode?: RichTextMode | 'auto' },
): Promise<unknown>;
export function extractManagedRichTextControls(html: string): {
  managedControls: JsonObject;
  frameResources: any[];
  diagnostics: Diagnostic[];
};
export function findRichTextResource(portal: Portal, configUrl: string): JsonObject | undefined;
/** Accepts configuration JSON only, never a script. */
export function validateRichTextConfiguration(bytes: string | Uint8Array): JsonObject;

export function stateFingerprint(state: { config?: any; data?: any }): string;
export function implementationEvidence(
  loaded: string,
  current: string,
): { loadedImplementationFingerprint: string; implementationFingerprint: string; implementationChanged: boolean };
export function sourceFingerprint(sourceDir: string): Promise<string>;
/**
 * The hash of the files of a mirage folder that the package ships: the folders `test`, `test-browser`, `test-sdk`,
 * `test-support` and `test-volume` of `sourceDir` are left out, so a checkout and an installed package agree.
 */
export function implementationSourceFingerprint(sourceDir: string): Promise<string>;
export function cachedSourceFingerprint(sourceDir: string): Promise<string>;
export function cachedImplementationSourceFingerprint(sourceDir: string): Promise<string>;
/** The report with `stale` set when the state, the sources or the toolkit changed since. */
export function observedEvidence(report: JsonObject | null | undefined, state: JsonObject): JsonObject | null;

export function recordCdpFailure(record: JsonObject | undefined, event: JsonObject, observedTicks?: number): void;
/** The proof that a read without a final browser event was replaced, or null. */
export function reconcileSupersededRead(
  request: JsonObject,
  options: {
    cdpRecords: any;
    audit?: any;
    origin: string;
    identity?: any;
    frameEvents?: JsonObject[];
    currentFrames?: any[];
    sharedHostClock?: boolean;
  },
): JsonObject | null;
export function correlateNetworkConsole(
  message: JsonObject,
  failures: JsonObject[],
): { classification: string; console: JsonObject; response: JsonObject } | null;
export interface NativeBaselineValidation {
  valid: boolean;
  diagnostics: Diagnostic[];
  observation?: JsonObject | null;
}
export function validateNativeNetworkBaseline(options: {
  report: JsonObject;
  portal: Portal;
  /** The origin of the running runtime, a loopback address. */
  localOrigin: string;
  /** Default: what the runtime at `localOrigin` serves. */
  cache?: AssetCache;
  /** Default beside no `cache`: the rich text configurations of that runtime. */
  activeConfigurations?: JsonObject[] | (() => JsonObject[] | Promise<JsonObject[]>);
}): Promise<NativeBaselineValidation>;
export function classifyNativeNetworkFailures(
  failures: JsonObject[],
  validated: NativeBaselineValidation,
): Promise<{
  rawFailures: JsonObject[];
  expectedNativeFailures: JsonObject[];
  unexpectedFailures: JsonObject[];
  validation: NativeBaselineValidation;
}>;
/**
 * Classifies the failures of your own recorder. With the `result()` of `observeContext` for the same context, the given-up
 * quick view loads it proved are listed as `quickViewReplacements` and `quickViewRemovals` instead of as failures.
 */
export function classifyNavigationObservations(
  report: JsonObject,
  pages?: JsonObject[],
  observation?: { pages: JsonObject[] },
): Record<string, JsonObject[]>;

/** Observes the pages of your own Playwright script under the pass rules of `runAcceptance`. */
export function observeContext(
  context: BrowserContextLike,
  options: {
    /** Origin of the site under test. */
    origin: string;
    expectedConsole?: ExpectedConsoleMessage[];
    expectedPageErrors?: Omit<ExpectedPageError, 'flow'>[];
    /** Elements that are visible while the page works. */
    busySelectors?: string[];
    allowedHttpStatuses?: number[];
    /** Folders of the portal sources under test, for the `sourceGuard` of an expected entry. */
    sourceRoots?: string[];
    /** Fails the report for an entry whose `sourceGuard` no longer holds. */
    strict?: boolean;
  },
): Promise<ContextObservation>;
export interface ContextObservation {
  /** Await it after you open a page and before you drive it. It rejects when a page does not answer in time. */
  ready(): Promise<void>;
  /**
   * Waits until no request is open and no busy selector is visible. `settled` is false when `timeout` came first. The
   * whole call ends at `timeout`, also when the runtime or a page does not answer. 0 takes one reading without waiting.
   */
  settle(options?: { timeout?: number }): Promise<{
    settled: boolean;
    waitedMs: number;
    pendingRequests: JsonObject[];
    busy: JsonObject[];
    /** With open requests at the limit: what a local runtime says of its own. */
    runtimeRequests?: PortalRequests;
  }>;
  /**
   * The report as of now, or after `close()` the final one. Read the verdict after `close()`: only then does the report
   * hold what went wrong while the observation ended. It rejects when `close()` did.
   */
  result(): Promise<
    JsonObject & {
      passed: boolean;
      origin: string;
      failures: string[];
      pages: JsonObject[];
      allowancesNoLongerNeeded?: UnneededAllowance[];
      allowancesCorrected?: CorrectedAllowance[];
      corrections?: CorrectionsStamp;
    }
  >;
  /**
   * Stops the observation. The context stays open. It resolves without a verdict, also when a page answers nothing or
   * keeps what the observation added to it: `result()` then has an entry in `observationErrors` and does not pass. It
   * rejects when the final report cannot be made.
   */
  close(): Promise<void>;
}
/** Throws unless the state is that of a runtime that answers from local data only and the origin is a loopback address. */
export function assertLocalRuntime(state: JsonObject, origin: string): void;
/** Rejects a report path inside the sources or over an input file. */
export function assertReportOutput(
  file: string,
  options?: { sourceRoots?: (string | null | undefined)[]; inputFiles?: (string | null | undefined)[] },
): Promise<void>;
/** Options of `mirage render-sweep`; give one of `site`, `source` and `project`. */
export interface RenderSweepOptions {
  site?: string;
  env?: string;
  config?: string;
  repo?: string;
  sourceProfile?: string;
  source?: string;
  /** With `source` only. */
  solutionRoots?: string[];
  project?: string;
  portal?: string;
  /** `anonymous` (default), `authenticated`, `all-roles`, `configured`, `both` or `all`. */
  persona?: string;
  preset?: string;
  /** Which local corrections apply; `all` by default. */
  corrections?: CorrectionSwitch;
  state?: string;
  /** Sweep only the pages whose URL starts with this. */
  path?: string;
  limit?: number;
  publishedOnly?: boolean;
  /** The file of declared requests. */
  cases?: string;
  /** The baseline file of known failures. */
  expectations?: string;
  strict?: boolean;
  /** Keep a sample of every response body in the results. */
  keepBodies?: boolean;
}
/**
 * Requests every exported page of a portal from a private local runtime. `ok` says whether the command would exit
 * with 0.
 */
export function renderSweep(options: RenderSweepOptions): Promise<
  JsonObject & {
    ok: boolean;
    corrections: CorrectionsStamp & JsonObject;
    runs: JsonObject[];
    summary: JsonObject[];
    baseline?: {
      file: string;
      known: JsonObject[];
      unexpected: JsonObject[];
      stale: JsonObject[];
      notChecked: JsonObject[];
      /** Answers of another class than a baseline entry pins; only when an entry pins a class. */
      changed?: { url: string; persona: string; was: string; now: string }[];
    };
  }
>;
/** Runs a program without a shell, with a time limit that ends its whole process tree. */
export function runBoundedStage(options: {
  command: string;
  args?: string[];
  timeoutMs: number;
  cwd?: string;
  env?: Environment;
  signal?: AbortSignal;
  /** Receives the output of the program. */
  outputFile?: string;
  graceMs?: number;
}): Promise<{ ok: boolean; exitCode: number | null; signal: string | null; timedOut: boolean; durationMs: number }>;
