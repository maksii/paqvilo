// Type declarations of `paqvilo/dataverse` (docs/public-api.md). test/public-types.test.mjs compares them with the
// exports.

/** A JSON-like document whose fields depend on your manifest, data or environment. */
export type JsonObject = Record<string, any>;

export interface DataverseRequest {
  method?: string;
  body?: unknown;
  /** Unique name of the Solution that receives the change. */
  solution?: string;
  prefer?: string;
  ifMatch?: string;
  ifNoneMatch?: string;
  mergeLabels?: boolean;
  signal?: AbortSignal;
}
export interface DataverseIdentity {
  environmentUrl: string;
  organisationId: string;
  applicationUserId: string;
  businessUnitId: string;
}
/** A client of the Dataverse Web API. Only reads are retried. */
export class DataverseClient {
  constructor(options: {
    environmentUrl: string;
    /** Returns the bearer token of each request. */
    token: () => string | Promise<string>;
    fetchImpl?: typeof globalThis.fetch;
    allowLoopback?: boolean;
    timeoutMs?: number;
    mutationTimeoutMs?: number;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
  });
  readonly origin: string;
  /** The absolute URL of a relative one. Another origin is refused. */
  url(relative: string): string;
  request(
    relative: string,
    options?: DataverseRequest,
  ): Promise<{ data: any; status: number; entityId: string | null }>;
  get(relative: string): Promise<any>;
  /** Null when the answer is 404. */
  optional(relative: string): Promise<any>;
  /** The rows of every page. */
  list(relative: string): Promise<JsonObject[]>;
  /** Reads the identity, and refuses another organization than the expected one. */
  verify(expectedOrganisationId?: string): Promise<DataverseIdentity>;
}

/** A loaded connection. It can hold secrets: do not log it. */
export interface Connection extends JsonObject {
  environmentUrl: string;
}
/** The parts of a connection that hold no secret. */
export interface PublicConnection extends JsonObject {
  environmentUrl: string;
  state: string;
  secretStored: boolean;
}
export function connectedClient(connection: Connection, options?: { allowLoopback?: boolean }): DataverseClient;
export function loadConnection(file: string, options?: { allowLoopback?: boolean }): Promise<Connection>;
export function publicConnection(connection: Connection): PublicConnection;
export function registerApplication(options: {
  connectionFile: string;
  environment?: string;
  applicationName: string;
  role?: string;
  allowAdditionalApplication?: boolean;
  protect?: (secret: string) => Promise<string>;
}): Promise<PublicConnection>;
export function connectExistingApplication(options: {
  registrationFile: string;
  secretFile: string;
  connectionFile: string;
  role?: string;
  /** Removes the secret file after the connection was verified. */
  consumeSecretFile?: boolean;
}): Promise<PublicConnection & { applicationUserId: string; sourceSecretFileRemoved: boolean }>;

/** Encrypts a value for this user of the operating system. */
export function saveProtectedState(
  file: string,
  value: unknown,
  options: { purpose: string; exclusive?: boolean },
): Promise<{
  kind: 'PaqviloProtectedState';
  schemaVersion: 1;
  purpose: string;
  protection: string;
  createdAt: string;
  file: string;
}>;
export function loadProtectedState(file: string, options: { purpose: string }): Promise<any>;

export interface PowerPagesSite {
  id: string;
  /** Null while the site is being provisioned. */
  websiteRecordId: string | null;
  websiteUrl: string;
  siteVisibility: 'private' | 'public';
  name: string | null;
  type: string | null;
  status: string | null;
  trialExpiringInDays: number | null;
  dataModel: string | null;
}
/** The environment, with the options that start PAC. */
export interface PowerPagesOptions {
  environment?: string;
  /** Path of the PAC executable. Default: the one on the PATH. */
  executable?: string;
  /** Milliseconds for one PAC command, 1000 to 120000. Default: 120000. */
  timeout?: number;
  /** Runs the command instead of PAC, for a test. */
  run?: (
    executable: string,
    args: string[],
    options: JsonObject,
  ) => Promise<{ stdout?: string; stderr?: string; exitCode?: number }>;
}
export function readPowerPagesSites(options: PowerPagesOptions): Promise<PowerPagesSite[]>;
/** `id` is the management ID, not the ID of the Dataverse website. */
export function readPowerPagesSite(options: PowerPagesOptions & { id: string }): Promise<PowerPagesSite>;
export function readPowerPagesEdge(options: PowerPagesOptions & { id: string }): Promise<JsonObject>;
/** Changes the site. Read it back to see the result. */
export function setPowerPagesSiteVisibility(
  options: PowerPagesOptions & { id: string; visibility: 'private' | 'public' },
): Promise<{
  managementId: string;
  requestedVisibility: 'private' | 'public';
  commandCompleted: true;
  readbackVerified: false;
}>;

export type Manifest = JsonObject;
type Progress = (event: any) => unknown;
export function readManifest(file: string): Promise<Manifest>;
/** Checks a manifest and returns a copy with its defaults. */
export function validateManifest(manifest: JsonObject): Manifest;
export function compileManifest(manifest: JsonObject): {
  schemaVersion: 1;
  manifestHash: string;
  language: number;
  actions: JsonObject[];
  solutions: string[];
  tables: string[];
  choices: string[];
};
/** Without a client the plan is offline. */
export function planManifest(
  manifest: JsonObject,
  options?: { client?: DataverseClient },
): Promise<JsonObject & { manifestHash: string; mode: string; actions: JsonObject[]; summary: JsonObject }>;
export function applyManifest(
  manifest: JsonObject,
  options: {
    client: DataverseClient;
    journalFile?: string;
    expectedOrganisationId?: string;
    updateLabels?: boolean;
    onProgress?: Progress;
  },
): Promise<JsonObject & { state: string; entries: JsonObject[] }>;
export function publishManifest(
  manifest: JsonObject,
  client: DataverseClient,
): Promise<{ publishedTables: number; publishedChoices: number }>;
export function checkKeys(
  manifest: JsonObject,
  client: DataverseClient,
): Promise<{ ready: boolean; keys: JsonObject[] }>;
export function exportSolution(options: {
  client: DataverseClient;
  solutionName: string;
  zipFile: string;
  unpackFolder?: string;
}): Promise<JsonObject & { solutionName: string; zipFile: string; zipHash: string }>;
export function completeLookupAuditing(
  manifest: JsonObject,
  client: DataverseClient,
): Promise<{ checkedLookups: number; updatedLookups: number }>;
export function scopeSolutionRoots(
  manifest: JsonObject,
  client: DataverseClient,
  options?: { onProgress?: Progress },
): Promise<{ changedRoots: number; changes: JsonObject[] }>;

export type DataCatalogue = JsonObject;
export function readCatalogue(file: string): Promise<DataCatalogue>;
export function validateCatalogue(catalogue: JsonObject): DataCatalogue;
/** Without a client the plan is offline. */
export function planData(catalogue: JsonObject, options?: { client?: DataverseClient }): Promise<JsonObject>;
export function applyData(
  catalogue: JsonObject,
  options: {
    client: DataverseClient;
    expectedOrganisationId?: string;
    journalFile?: string;
    onProgress?: Progress;
  },
): Promise<JsonObject & { state: string; entries: JsonObject[] }>;
export function compareData(
  catalogue: JsonObject,
  options: { client: DataverseClient },
): Promise<JsonObject & { passed: boolean; records: JsonObject[]; associations: JsonObject[] }>;
export function runDataQueries(
  catalogue: JsonObject,
  options: { client: DataverseClient },
): Promise<JsonObject & { passed: boolean; results: JsonObject[] }>;
export function retrieveFetchXml(
  client: DataverseClient,
  options: { entitySet: string; fetchXml: string; pageSize?: number; maxPages?: number },
): Promise<{ rows: JsonObject[]; pages: JsonObject[] }>;

// Keeps the helper types above private to this file.
export {};
