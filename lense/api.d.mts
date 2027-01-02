// Type declarations of `paqvilo/lense` (docs/public-api.md). test/public-types.test.mjs compares them with the exports
// and the accepted option names.

/** A JSON-like document whose fields depend on your configuration and sources. */
type JsonObject = Record<string, any>;
type Environment = Record<string, string | undefined>;

/** The command-line options that select from a catalogue, under their command-line names. */
export interface CatalogueOptions {
  /** Catalogue file. Default: `paqvilo.config.yml` in `cwd`. */
  config?: string;
  cwd?: string;
  repo?: string;
  site?: string;
  env?: string;
  url?: string;
  portals?: string;
  source?: string;
  'source-profile'?: string;
  'solution-root'?: string[];
  project?: string;
  scope?: string;
  path?: string;
  baseline?: string;
  browser?: string;
  'browser-profile'?: string;
  headed?: boolean;
  headless?: boolean;
  profile?: string;
  'profile-directory'?: string;
  'user-data-dir'?: string;
  'cdp-url'?: string;
  'debug-port'?: string;
}
export interface ResolutionOptions {
  /** False accepts a source folder that does not exist. */
  checkSource?: boolean;
  resolveSources?: boolean;
}

export interface Catalogue extends JsonObject {
  configFile: string;
  configDir: string;
  sourceRoot: string;
  sites: Record<string, JsonObject>;
}
/** Every site and environment. It selects none. */
export function loadCatalogue(
  options?: CatalogueOptions & {
    /** False leaves paqvilo.config.local.yml out. `.env` and PAQVILO_ variables still apply. */
    includeLocal?: boolean;
  },
  env?: Environment,
  readText?: (file: string) => string,
): Catalogue;

export interface LenseConfig extends JsonObject {
  siteName: string;
  envName: string | null;
  sourceDir: string;
  origin: string | null;
  mirageConfig: JsonObject;
}
/** The settings of one site and environment. */
export function loadConfig(
  options?: CatalogueOptions,
  env?: Environment,
  resolution?: ResolutionOptions,
): Promise<LenseConfig>;
/** The settings of every selected target. */
export function loadDevTargets(
  options?: CatalogueOptions,
  env?: Environment,
  resolution?: ResolutionOptions,
): Promise<any>;
/** Resolved paths and their origin, without credentials. */
export function resolveCatalogue(options?: CatalogueOptions, env?: Environment): Promise<JsonObject>;
/** Resolves the `mirage` settings of a site. It reads no file. */
export function resolveMirageConfig(
  raw: JsonObject | null | undefined,
  where: {
    /** The catalogue folder. */
    configDir: string;
    /** The portal checkout root. */
    sourceRoot: string;
    sourceDir?: string;
    analysis?: JsonObject;
  },
): JsonObject;

export interface AnalysisFinding extends JsonObject {
  message: string;
  /** Set when nothing in the sources uses the code of the finding; without it nothing is known. */
  reachable?: false;
  unreachable?: { kind: 'function' | 'object-key' | 'content-snippet' | 'web-template' | 'web-file'; name: string };
  /** The corrections that resolve the finding in the local run. The site keeps the defect; `failOn` does not count it. */
  correctedBy?: string[];
  /** Every request that the finding is about (`PP-API-006`), with its methods and the columns and relationships that it lacks. */
  requests?: {
    file: string;
    line: number;
    column: number;
    /** The methods in capitals; empty when the code does not show them. */
    methods: string[];
    columns: string[];
    relationships: string[];
    reachable?: false;
    unreachable?: NonNullable<AnalysisFinding['unreachable']>;
  }[];
}
export interface AnalysisReport extends JsonObject {
  schemaVersion: 1;
  ready: boolean;
  complete: boolean;
  findings: AnalysisFinding[];
  /** The findings by severity that corrections resolve in the local run; present when there are any. */
  correctedCounts?: { error: number; warning: number; hint: number };
  coverage: JsonObject;
}
/** Static analysis of local sources. */
export function analyzeProject(
  sourceDir: string,
  options?: {
    failOn?: 'none' | 'error' | 'warning' | 'hint';
    /** Findings in code that is not reachable count for `failOn` too. */
    failOnUnreachable?: boolean;
    /** The rules whose findings fail the run at every `failOn`, also `none`. */
    failOnRules?: string[];
    /** Settings files of deployment profiles, read for literal credentials; `text` is null for an unreadable one. */
    settingsFiles?: { file: string; path?: string; text: string | null }[];
    limits?: JsonObject;
    limitSources?: JsonObject;
    sourceRoots?: any;
    settingsProfile?: JsonObject | null;
    corrections?: JsonObject | null;
    /** The accepted findings of the run, as `lense analyze` reads them from the settings of a site. */
    accepted?: JsonObject | null;
  },
): AnalysisReport;
export const analysisRules: readonly (JsonObject & { id: string; domain: string; references: readonly string[] })[];
export const analysisCapabilities: readonly {
  id: string;
  domains: readonly string[];
  operation: string;
  tools: readonly string[];
  evidence: string;
  reference: string;
  execution: 'not-performed';
}[];

// An export list keeps the helper types above private to this file.
export type { JsonObject };
