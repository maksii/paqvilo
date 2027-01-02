// Shared by project configuration, local hosts and setup UI. No platform or I/O dependencies.
import { expectedKeys } from './close-matches.mjs';
export const RUNTIME_KINDS = Object.freeze(['power-pages', 'model-driven', 'dataverse-api']);
/** The refusal of a value outside an enumeration: `<label> must be one of a, b or c; got "<value>".` */
export const choiceMessage = (label, choices, value) =>
  `${label} must be one of ${choices.slice(0, -1).join(', ')} or ${choices.at(-1)}; got ${JSON.stringify(value)}.`;
const guid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
// One token: a GUID or an AppModule unique name. Also the pattern of schemas/*.json (scripts/config-schema-shapes.mjs).
const appName = /^[^\s\p{Cc}]+$/u;
export function runtimeSettings(value, label = 'runtime') {
  if (value == null) return { kind: 'power-pages' };
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const keys = ['kind', 'defaultApp'];
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new Error(`Unknown ${label} key '${key}'${expectedKeys(keys)}`);
  const kind = value.kind ?? 'power-pages';
  if (!RUNTIME_KINDS.includes(kind)) throw new Error(choiceMessage(`${label}.kind`, RUNTIME_KINDS, kind));
  // Which app it names is checked against the imported ones; only the catalogue knows them.
  if (value.defaultApp !== undefined && (typeof value.defaultApp !== 'string' || !appName.test(value.defaultApp)))
    throw new Error(`${label}.defaultApp must be an imported application GUID or unique name`);
  if (kind === 'dataverse-api' && value.defaultApp !== undefined)
    throw new Error(`${label}.defaultApp requires a model-driven surface`);
  const app = value.defaultApp;
  return { kind, ...(app === undefined ? {} : { defaultApp: guid.test(app) ? app.toLowerCase() : app }) };
}
export function runtimeCapabilities(runtime) {
  const { kind } = runtimeSettings(runtime);
  // Legacy booleans only: fidelity levels (canvas, code apps) live in the capability registry records.
  return { powerPages: kind === 'power-pages', modelDriven: kind !== 'dataverse-api', organization: true };
}
