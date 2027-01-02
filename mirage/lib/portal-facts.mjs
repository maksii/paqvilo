// The platform facts of an imported portal (platform-facts.mjs): what the export records, completed by what is declared.
import { bootstrapVariant } from './platform-manifest.mjs';
import { ENHANCED_AUTHORIZATION_ENABLED } from './platform-changes.mjs';
import { inferredBy, PLATFORM_FACTS, selectedBy } from './platform-facts.mjs';
import { portalField } from './portal-field.mjs';

const BOOTSTRAP_SETTING = 'Site/BootstrapV5Enabled';
const isBootstrap = (name) => name.toLowerCase() === BOOTSTRAP_SETTING.toLowerCase();
const VARIABLE = 'environment variable';
const authorizationOf = (website) =>
  Number(portalField(website ?? {}, 'enhancedauthorization')) === ENHANCED_AUTHORIZATION_ENABLED
    ? 'enhanced'
    : 'standard';
const bootstrapOf = (settings) => (bootstrapVariant(settings) === 'BootstrapV5' ? 5 : 3);
const blank = (value) => value == null || String(value).trim() === '';
// The column that portalField reads. A blank adx_ or mspp_ column hides a value under a later name.
const columnRead = (record, name) =>
  [`adx_${name}`, `mspp_${name}`, name].find((column) => record[column] != null) ?? name;

const overrideIgnored = (code, requested, recorded) => ({
  code,
  severity: 'warning',
  requested,
  recorded,
});

/** The site record with the declared authorization model where it has none, the source of the model, and any finding. */
function completeAuthorization(website, authorizationModel) {
  const held = portalField(website, 'enhancedauthorization');
  if (!blank(held)) {
    const recorded = authorizationOf(website);
    if (!authorizationModel || authorizationModel === recorded) return { website, source: 'export', diagnostics: [] };
    const finding = {
      ...overrideIgnored('AUTHORIZATION_MODEL_OVERRIDE_IGNORED', authorizationModel, recorded),
      message: `The site record of the export has enhancedauthorization ${held}, which is the ${recorded} authorization model; authorizationModel: ${authorizationModel} is ignored. Export the site again, or delete the setting.`,
    };
    return { website, source: 'export', diagnostics: [finding] };
  }
  const source = authorizationModel ? 'configured' : 'default';
  if (authorizationModel !== 'enhanced') return { website, source, diagnostics: [] };
  const column = columnRead(website, 'enhancedauthorization');
  return { website: { ...website, [column]: ENHANCED_AUTHORIZATION_ENABLED }, source, diagnostics: [] };
}

/**
 * Applies the declared authorization model and Bootstrap version where the export records none. Answers the site record,
 * the site settings, where each value came from (`sources`) and one finding for each declaration that the export contradicts.
 */
export function completeFacts({ website, settings, boundSettings = {}, authorizationModel, bootstrapVersion }) {
  const authorization = completeAuthorization(website, authorizationModel);
  const sources = { authorizationModel: authorization.source, bootstrapVersion: 'default' };
  const { diagnostics } = authorization;
  const exported = Object.keys(settings).find(isBootstrap);
  // The value of a setting that is bound to an environment variable is known only when the runtime reads the variable.
  if (Object.keys(boundSettings).some(isBootstrap)) sources.bootstrapVersion = VARIABLE;
  else if (exported && !blank(settings[exported])) {
    sources.bootstrapVersion = 'export';
    const recorded = bootstrapOf(settings);
    if (bootstrapVersion && bootstrapVersion !== recorded)
      diagnostics.push({
        ...overrideIgnored('BOOTSTRAP_VERSION_OVERRIDE_IGNORED', bootstrapVersion, recorded),
        message: `The export has the site setting ${exported} "${settings[exported]}", which is Bootstrap ${recorded}; bootstrapVersion: ${bootstrapVersion} is ignored. Export the site again, or delete the setting.`,
      });
  } else if (bootstrapVersion) {
    sources.bootstrapVersion = 'configured';
    if (bootstrapVersion === 5) settings = { ...settings, [exported ?? BOOTSTRAP_SETTING]: 'true' };
  }
  return { website: authorization.website, settings, sources, diagnostics };
}

/** Each fact of an imported portal with its source, as importPortal keeps it in `portal.platformFacts`. */
export const importedFacts = ({ dataModel, dataModelSource, website, settings, sources }) => ({
  dataModel: { value: dataModel, source: dataModelSource },
  authorizationModel: { value: authorizationOf(website), source: sources.authorizationModel },
  bootstrapVersion: {
    value: sources.bootstrapVersion === VARIABLE ? null : bootstrapOf(settings),
    source: sources.bootstrapVersion,
  },
});

/** Rebase the preview on the value read from the variable, before applying local edits. Never infer a secret's value. */
export function boundPlatformFacts(facts, settings, secretNames) {
  if (facts?.bootstrapVersion?.source !== VARIABLE || secretNames.some(isBootstrap)) return facts;
  const source = Object.keys(settings).some(isBootstrap) ? VARIABLE : 'default';
  return { ...facts, bootstrapVersion: { value: bootstrapOf(settings), source } };
}

/** Unread environment variables and secret bindings cannot establish a Bootstrap version for reports. */
export const bootstrapUnknown = (portal) => portal.platformFacts?.bootstrapVersion?.value === null;

/** The value of each fact in force for a portal, also after a change in the running preview. */
const currentFacts = (portal) => ({
  dataModel: portal.dataModel ?? portal.format ?? null,
  authorizationModel: authorizationOf(portal.website),
  bootstrapVersion: bootstrapUnknown(portal) ? null : bootstrapOf(portal.settings),
});
const sourceOf = (portal, name, value) => {
  const imported = portal.platformFacts?.[name];
  return !imported || imported.value === value ? (imported?.source ?? 'default') : 'local state';
};
// An assumed value selects no default: it can be wrong for the site.
const knownValue = (value, source) => (source === 'default' ? null : value);

/** The value of a fact that the export or the project states, or null when Mirage only assumes one. */
export function knownFact(portal, name) {
  const value = currentFacts(portal)[name];
  return knownValue(value, sourceOf(portal, name, value));
}

/** The default of a setting that Mirage only infers from the fact in force, also an assumed one; undefined without any. */
export function inferredDefault(portal, setting) {
  const fact = Object.keys(PLATFORM_FACTS).find((name) => Object.hasOwn(PLATFORM_FACTS[name].infers ?? {}, setting));
  return fact && inferredBy(fact, currentFacts(portal)[fact])[setting].value;
}

/** Why an observed setting does nothing on this portal: `{ fact, value, source, needs }`, or null when it can act. */
export function factWithoutEffect(portal, setting) {
  const fact = Object.keys(PLATFORM_FACTS).find((name) => Object.hasOwn(PLATFORM_FACTS[name].onlyWith ?? {}, setting));
  if (!fact) return null;
  const needs = PLATFORM_FACTS[fact].onlyWith[setting],
    value = currentFacts(portal)[fact];
  return value === null || value === needs ? null : { fact, value, source: sourceOf(portal, fact, value), needs };
}

/**
 * The facts in force for a portal: `value`, `source` (`export`, `configured`, `default`, `environment variable`, or `local state` for a value
 * that an administrator changed in the running preview), what the fact `decides`, the observed `settings` that concern it
 * and stay a choice of the site, and the observed defaults it `selects`: `value`, `evidence`, and `observed`, the
 * explicit value of the site that is used instead (null without one). A `default` value selects nothing. `infers` has
 * the same members for the defaults that Mirage only infers from the value in force.
 */
export function platformFactsReport(portal, observed = portal.observed) {
  return Object.fromEntries(
    Object.entries(currentFacts(portal)).map(([name, value]) => {
      const source = sourceOf(portal, name, value);
      const withObserved = (rows) =>
        Object.fromEntries(
          Object.entries(rows).map(([setting, row]) => [setting, { ...row, observed: observed?.[setting] ?? null }]),
        );
      const selects = withObserved(selectedBy(name, knownValue(value, source)));
      const { decides, settings } = PLATFORM_FACTS[name];
      return [name, { value, source, decides, settings, selects, infers: withObserved(inferredBy(name, value)) }];
    }),
  );
}

/**
 * One information finding when neither the export nor the project states the data model, so the defaults that follow it
 * are not applied. Only the commands that check a project report it. A short-key source has its own finding,
 * DATA_MODEL_ASSUMED.
 */
export function undeclaredFactFindings(portal, observed = portal?.observed) {
  if (!portal || portal.dataModelSource === 'assumed' || knownFact(portal, 'dataModel') !== null) return [];
  const open = Object.entries(PLATFORM_FACTS.dataModel.selects).filter(([setting]) => observed?.[setting] == null);
  if (!open.length) return [];
  const { dataModel } = currentFacts(portal);
  const listed = open.map(([setting, row]) => `${setting} (standard "${row.standard}", enhanced "${row.enhanced}")`);
  return [
    {
      code: 'DATA_MODEL_NOT_DECLARED',
      severity: 'info',
      dataModel,
      settings: Object.fromEntries(open.map(([setting, { standard, enhanced }]) => [setting, { standard, enhanced }])),
      message: `The data model of the site is not declared, and the export does not record it. Mirage reads the tables of the export as the ${dataModel} data model. The defaults that follow the data model are not applied until you declare it: ${listed.join(' and ')}. Add the line "dataModel: standard" or "dataModel: enhanced" to the settings of this site: under mirage of the catalogue site, or in the portal of the project file. To find out which one the site has, open the Power Platform admin center: Resources, Power Pages sites, your site, Manage, then Data Model under Site Details.`,
    },
  ];
}
