// Type declarations of `paqvilo/mirage/fixtures`. test/public-types.test.mjs compares them with the exports and the
// accepted option names.
import type { Clock, Diagnostic, JsonObject, Portal, RecordIdentity } from './api.mjs';

export { readStateFile } from './api.mjs';

type Rows = Record<string, JsonObject[]>;
type Row = JsonObject;

/** The Web API form of a stored row, or of a list of rows. */
export function formatMockRecord<T extends Row | Row[] | null | undefined>(
  record: T,
  mapping?: JsonObject,
  mappings?: Record<string, JsonObject>,
  tables?: Rows,
): T;

/** Rows, mappings, permissions and rules that `mergeDataset` adds to a state. */
export interface DatasetFragment extends JsonObject {
  tables?: Rows;
}
export function mergeDataset(
  state: JsonObject,
  fragment: DatasetFragment,
  options?: {
    basePreset?: JsonObject | null;
    packId?: string;
    sliceId?: string;
    materializePersonaMemberships?: boolean;
    portal?: Portal;
    additivePermissions?: boolean;
    /** Changes the named columns of existing rows. */
    patchRows?: boolean;
    groupMetadata?: string;
  },
): JsonObject;
/** Lookups of the listed tables that point to no row. */
export function findDanglingLookups(state: JsonObject, tables?: string[]): JsonObject[];

/** A deterministic fragment from an imported schema. No input changes. */
export function generateDataset(options: {
  schema: JsonObject;
  /** Number of rows by table. */
  counts: Record<string, number>;
  /** `{ table: { column: { kind, ... } } }`. */
  rules?: Record<string, Record<string, JsonObject>>;
  seed?: string;
  /** Rows for lookups and for the check of alternate keys. */
  existing?: Rows;
  collation?: string;
}): { tables: Rows; provenance: { generator: string; seed: string; counts: Record<string, number> } };
export function summarizeDataset(options: { schema: JsonObject; tables: Rows; existing?: Rows }): {
  schemaVersion: 1;
  tables: JsonObject;
};
/** Replaces row IDs and the references to them in a copy of the fragment. */
export function remapDatasetIdentities(
  fragment: DatasetFragment,
  options: { schema: JsonObject; identities: JsonObject; existing?: Rows },
): { fragment: DatasetFragment; report: JsonObject };
/** TypeScript declarations of the tables, for fixtures. */
export function generateSchemaDeclarations(
  schema: JsonObject,
  options?: { tables?: string[] },
): { schemaVersion: 1; declarations: string; diagnostics: Diagnostic[] };

export interface PermissionModel extends JsonObject {
  source: string;
  permissions: JsonObject[];
  webRoles: JsonObject[];
  diagnostics: Diagnostic[];
}
export function buildPermissionModel(
  portal: Portal,
  state: JsonObject,
  options?: {
    relationships?: JsonObject;
    source?: string;
    shared?: boolean;
    observed?: JsonObject;
    /** The active web roles of every website that uses the state (`id`, `name`). Default: those of `portal`. */
    webRoles?: JsonObject[];
  },
): PermissionModel;
export function comparePermissionModels(
  before: PermissionModel,
  after: PermissionModel,
): JsonObject & { version: 1; status: string; summary: JsonObject; diagnostics: Diagnostic[] };

export interface PluginRegistrations extends JsonObject {
  assemblies: JsonObject[];
  types: JsonObject[];
  steps: JsonObject[];
}
/** The registrations of one exported plug-in XML document. */
export function parsePluginDocument(xml: string): PluginRegistrations;
export function importSolutionPlugins(
  layers?: JsonObject[],
  options?: { sdkMessages?: JsonObject; businessLogicOwnership?: JsonObject },
): PluginRegistrations & { diagnostics: Diagnostic[]; fingerprint: string };
export function comparePluginRegistrations(
  before: PluginRegistrations,
  after: PluginRegistrations,
): JsonObject & { schemaVersion: 1; complete: boolean; diagnostics: Diagnostic[] };

/** Whether the local flow runtime supports the functions of an expression. */
export function inspectFlowExpression(source: string): { supported: boolean; diagnostics: Diagnostic[] };
/** Whether a trigger of this input would start the flow. */
export function evaluateFlowTriggerConditions(
  definition: JsonObject,
  options?: { input?: unknown; parameters?: JsonObject; store?: unknown },
): boolean;

/** Null for a column without options, else its `[value, label]` pairs. */
export type SchemaFieldIndex = {
  tables: Record<
    string,
    {
      schemaComplete: boolean;
      fields: Record<string, [number, string][] | null>;
      constraints?: Record<string, { targets?: string[]; maxLength?: number }>;
    }
  >;
};
export interface SchemaViolation {
  table: string;
  column: string;
  kind: 'unknown-column' | 'option-value' | 'option-label' | 'lookup-target' | 'max-length';
  value?: unknown;
  label?: string;
  expected?: unknown;
  rows: number;
  /** ID of the first of these rows, or null when it has none. */
  sample: string | null;
}
/** Check declared targets and lengths. Only complete schemas can rule out unknown columns and choices. */
export function schemaViolations(
  tables: Rows,
  index: SchemaFieldIndex,
  options?: { idColumn?: (table: string) => string },
): SchemaViolation[];
export function fieldIndexFromMappings(mappings?: Record<string, JsonObject>): SchemaFieldIndex;
export function schemaFieldIndex(schema: JsonObject, tableNames: Iterable<string>): SchemaFieldIndex;
/** One line for each violation. */
export function formatViolations(violations: SchemaViolation[]): string[];

/** Rejects while a runtime uses the state file. */
export function assertOfflineState(
  stateFile: string,
  options?: {
    /** The only discovery folder to read. */
    directory?: string;
    isRunning?: (pid: number) => boolean;
    /** The attempted operation, as the error names it. */
    operation?: string;
    host?: string;
    isForeign?: (sessionHost: string, host: string) => boolean;
  },
): Promise<void>;
export function stateFileFingerprint(stateFile: string): Promise<string>;

/** Reads an exported portal. No source changes. */
export function importPortal(
  sourceDir: string,
  options?: {
    languageId?: string;
    lcid?: number;
    deploymentProfile?: string | null;
    /** One file of the profile's `pages` section, or several in their order. */
    deploymentProfileFile?: string | string[] | null;
    dataModel?: 'standard' | 'enhanced';
    cache?: unknown;
    git?: unknown;
    recordOverrides?: JsonObject;
  },
): Promise<Portal>;

export interface PortalRenderer extends JsonObject {
  renderString(source: string, context?: JsonObject): Promise<string>;
  /** Renders the page of a portal-relative URL. */
  renderPage(url: string, extra?: JsonObject): Promise<any>;
}
type Callback = (...values: any[]) => unknown;
/** Writes an amount; `toFixedString` gives its digits as .NET states them. */
type MoneyText = (amount: { toFixedString(): string }) => string | null;
/** Renders exported templates with the Power Pages tags and objects. */
export function createPortalRenderer(
  portal: Portal,
  options?: {
    /** The currency row whose symbol and decimals the filter `base_currency` prints; the symbol is `$` without it. */
    baseCurrency?: () => JsonObject | null | undefined;
    clock?: Clock | (() => number);
    codeCatalogue?: unknown;
    entity?: Callback;
    entityMembers?: Callback;
    fetchXml?: Callback;
    knowledgeArticleAccess?: Callback;
    metadata?: unknown;
    /**
     * How the filter `currency` writes an amount for a column of a record: a function of the amount, or null for a column
     * that holds no money. The filter prints nothing without it.
     */
    moneyFormat?: (
      record: { row: JsonObject; table: string; id: string | null },
      column: string,
    ) => MoneyText | null | Promise<MoneyText | null>;
    observationOrigin?: string | null;
    observed?: JsonObject | null;
    previewFetchXml?: Callback;
    provenance?: boolean;
    render?: JsonObject;
    renderComponent?: Callback;
    serverLogic?: unknown;
    shellProfile?: JsonObject | null;
    shellScripts?: unknown;
    shellStyles?: unknown;
    sourceDependencies?: unknown;
    /** What renderers of one runtime share. */
    sourceIndexCache?: unknown;
    traces?: unknown;
    user?: RecordIdentity | null;
  },
): PortalRenderer;
