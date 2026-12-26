// Type declarations of `paqvilo/mirage/packs` (mirage/docs/data-packs.md). test/public-types.test.mjs compares them
// with the exports and the accepted option names.
import type { DataPack, Diagnostic, JsonObject, PresetLibrary, RuntimeState, SolutionData } from './api.mjs';

export { discoverPacks, loadPack, presetLibrary } from './api.mjs';

/** Checks a pack without generating its personas or rules, and returns it. */
export function validatePack(pack: DataPack, source?: string | null): DataPack;
/** Value-free findings about the configuration bodies and links of the presets. */
export function configurationPresetDiagnostics(
  packOrPacks: DataPack | DataPack[],
  options?: { portal?: JsonObject | null; metadata?: SolutionData; options?: JsonObject },
): Diagnostic[];

export interface PresetDescriptor extends JsonObject {
  name: string;
  /** Recorded when the preset is applied; a kept state warns when the loaded pack has another version. */
  version?: string | number;
}
/** The descriptor of one preset without its body, or null when the library has none. */
export function presetDescriptor(library: PresetLibrary, id: string): PresetDescriptor | null;
/** Adds a preset whose body is generated when it is first read. Returns the library. */
export function defineLazyPreset(
  library: PresetLibrary,
  id: string,
  /** `plugins` and `version` beside `load` or `createOwned` are read without generating the body. */
  entry: JsonObject & { version?: string | number },
  options?: {
    pack?: string;
    finish?: (body: JsonObject, context?: { owned?: boolean }) => JsonObject;
    /** `finish` always returns a copy that nobody else holds. */
    detached?: boolean;
  },
): PresetLibrary;
/** The presets of a new state: `empty-local` and those of the packs. */
export function bootstrapPresetLibrary(options?: {
  portal?: JsonObject | null;
  metadata?: SolutionData;
  mappings?: Record<string, JsonObject>;
  tables?: Record<string, JsonObject[]>;
  packs?: DataPack[];
  options?: JsonObject;
}): PresetLibrary;
/** Replaces generated bodies by their descriptors. Presets that you wrote stay complete. */
export function compactBuiltinPresets(presets: PresetLibrary, library?: PresetLibrary): PresetLibrary;
export function listPresets(options?: { state?: JsonObject; library?: PresetLibrary }): PresetDescriptor[];
/** The body of a preset, or null when there is none of that name. */
export function resolvePreset(
  state: RuntimeState | JsonObject,
  name: string,
  generatedPresets?: PresetLibrary,
  /** What a runtime gives when it stores the rows: paged record tables, and the time that `$time` counts from. */
  context?: { records?: unknown; time?: unknown },
): JsonObject | null;

/** Refuses a path that is not portal-relative or that can sign out, submit or export. Returns the path. */
export function assertReadOnlyPath(value: string, options?: { allowDenied?: boolean; denied?: RegExp[] }): string;
export const DENIED_ROUTE_PATTERNS: readonly RegExp[];
/** Checks a parity plan and returns it. */
export function validatePlan<T extends JsonObject>(plan: T): T;
/** Adds the denied routes of the packs that match the portal, and returns all of them. */
export function activatePackDeniedRoutes(
  portal: JsonObject | null | undefined,
  options?: {
    core?: boolean;
    /** `auto`, `all` or pack IDs. */
    packs?: string | string[];
    boundPacks?: DataPack[];
    files?: string[];
    packsRoot?: string;
    project?: JsonObject | null;
    explicit?: (string | URL | DataPack | { module: string | URL | DataPack; id?: string })[];
  },
): Promise<RegExp[]>;

export interface PersonaCatalog extends JsonObject {
  version: 1;
  personas?: JsonObject[];
  groups?: JsonObject[];
}
/** Checks a persona catalogue and returns a copy. `source` names it in an error. */
export function validatePersonaCatalog(value: unknown, source?: string): PersonaCatalog;
/** Entries of `primary` win as a whole. */
export function mergePersonaCatalogs(
  primary: PersonaCatalog | undefined,
  fallback: PersonaCatalog | undefined,
  options?: { groupMetadata?: string },
): PersonaCatalog | undefined;

/** The recognised pack exports by name. */
export const PACK_EXPORTS: Readonly<Record<string, JsonObject>>;
/** Checks every recognised export. An unknown export is a finding, or an error with `strict`. */
export function validatePackExports(pack: DataPack, options?: { strict?: boolean }): Diagnostic[];
/** The values of one export over all packs, by normalised key. */
export function collectPackExport(
  packs: DataPack[] | undefined,
  name: string,
): Map<string, { value: unknown; pack: string }>;
export function packProvides(packs?: DataPack[]): { pack: string; export: string; key: string }[];
