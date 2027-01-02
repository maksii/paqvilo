// What a site's observed values change on its portal, with what the site's export holds: the ones that change nothing,
// and the ones that differ between two deployment profiles. The values that state a fixed default are in
// observed-settings.mjs.
import { isDeepStrictEqual } from 'node:util';
import { replacingObserved } from './merge-settings.mjs';
import { inheritingProfiles, observedDifferences, observedPlace, observedProfileOf } from './observed-profiles.mjs';
import {
  effectiveObserved,
  FACT_NAMES,
  observedRedundancies,
  observedValue,
  readsPublicSite,
} from './observed-settings.mjs';
import { contentStylesheetFiles } from './page-stylesheets.mjs';
import { searchPageContent } from './platform-manifest.mjs';
import { bootstrapUnknown, factWithoutEffect } from './portal-facts.mjs';
import { pageControlHorizontalScroll, portalField } from './portal-field.mjs';
import { withObserved } from './redirects.mjs';
import { siteHeaders } from './response-headers.mjs';

/**
 * What to do with a value that the export makes unnecessary. Only the portal of `activeProfile` was read: the files and
 * corrections of another profile that takes the same value can change the export, so the text names those profiles.
 */
function removalAdvice(observed, names, activeProfile) {
  const others = inheritingProfiles(observed, ...names)
    .filter(({ profile, isDefault }) => profile !== activeProfile && (profile !== null || isDefault))
    .map(({ profile }) => (profile === null ? 'no deployment profile' : `deployment profile ${profile}`));
  if (!others.length) return 'Delete this setting.';
  return `Before you delete this setting, check that the same is true with ${others.join(' and with ')}.`;
}

function finding(observed, names, value, text, activeProfile) {
  const profile = observedProfileOf(observed, ...names);
  return {
    code: 'OBSERVED_VALUE_REDUNDANT',
    severity: 'info',
    setting: names.join('.'),
    value,
    ...(profile === null ? {} : { profile }),
    message: `${observedPlace(observed, ...names)} "${value}" changes nothing: ${text} ${removalAdvice(observed, names, activeProfile)}`,
  };
}

const recordId = (value) =>
  String((value && typeof value === 'object' ? value.id : value) ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

/**
 * True when every page links the same bootstrap.min.css with both values; undefined is no setting. A page can differ only
 * when it or a page above it holds such a web file, and then the page that holds the file differs too: only those are
 * compared. Head/Bootstrap is left out, because a snippet can be missing in one language.
 */
function sameStylesheet(portal, before, after) {
  const linked = (bootstrapStylesheet, page) =>
    contentStylesheetFiles(
      { ...portal, snippets: {}, snippetTranslations: {}, observed: { bootstrapStylesheet } },
      page,
    ).bootstrapFile;
  const holders = new Set(
    [...(portal.webFiles ?? []), ...(portal.webFilesWithoutContent ?? [])]
      .filter((file) => /(?:^|\/)bootstrap\.min\.css$/i.test(file.url ?? ''))
      .map((file) => recordId(portalField(file.metadata ?? {}, 'parentpageid'))),
  );
  return (portal.pages ?? [])
    .filter((page) => holders.has(recordId(page.id)))
    .every((page) => linked(before, page) === linked(after, page));
}

/**
 * The observed headers that a site setting or a default already decides: `{ kind, name, value, sent }`. On pages and web
 * files that value wins.
 */
function decidedHeaders(portal, observed) {
  const { headers, ...others } = observed;
  const site = { ...portal, observed: others };
  return ['page', 'webFile', 'webApi'].flatMap((kind) => {
    // Without HSTS, which depends on the listener.
    const sent = siteHeaders(site, { kind, loopback: false });
    return Object.entries(headers?.[kind] ?? {})
      .filter(([name, value]) => Object.hasOwn(sent, name) && (kind !== 'webApi' || sent[name] === value))
      .map(([name, value]) => ({ kind, name, value, sent: sent[name] }));
  });
}

// Before binding, no environment variable is known. Afterwards the binder lists the settings a report cannot use.
const unreadSettings = (portal) => portal.secretSettingNames ?? Object.keys(portal.settingEnvironmentVariables ?? {});

function headerFindings(portal, observed, activeProfile) {
  const unread = new Set();
  for (const setting of unreadSettings(portal)) {
    const [prefix, header] = setting.toLowerCase().split('/');
    if (prefix !== 'http') continue;
    unread.add(header);
    // A wildcard origin also decides whether the credentials header is sent.
    if (header === 'access-control-allow-origin') unread.add('access-control-allow-credentials');
  }
  return decidedHeaders(portal, observed)
    .filter(({ name }) => !unread.has(name))
    .map(({ kind, name, value, sent }) =>
      finding(
        observed,
        ['headers', kind, name],
        value,
        `the site settings of the export or the default already give ${name} "${sent}".`,
        activeProfile,
      ),
    );
}

/** The observed headers that change an answer, as [place, value]. */
function actingHeaders(portal, observed) {
  if (!observed?.headers) return [];
  const decided = new Set(decidedHeaders(portal, observed).map(({ kind, name }) => `${kind}/${name}`));
  return Object.entries(observed.headers)
    .flatMap(([kind, headers]) => Object.entries(headers).map(([name, value]) => [`${kind}/${name}`, value]))
    .filter(([place]) => !decided.has(place))
    .sort(([a], [b]) => a.localeCompare(b));
}

/**
 * The names of the settings that act differently on `portal` with `after` than with `before`, in alphabetical order. The
 * values in force are compared, wherever they come from: a setting that nothing reads there is left out, and so is a
 * value that only states what the default, a platform fact or the export already gives.
 */
export function observedChanges(before, after, portal) {
  const publicSite = [before, after].some((observed) => observed && readsPublicSite(observed));
  const inForce = (observed, key) => {
    if (key === 'headers') return actingHeaders(portal, observed);
    if (key === 'searchPage') return searchPageContent(portal, observed ?? null);
    return effectiveObserved(portal, observed, key);
  };
  return observedDifferences(before, after).filter((key) => {
    if (factWithoutEffect(portal, key)) return false;
    if (key === 'pageControlListMobileView' && pageControlHorizontalScroll(portal.settings) !== null) return false;
    if (key === 'siteVisibility' && publicSite) return true;
    if (key === 'bootstrapStylesheet') return !sameStylesheet(portal, before?.[key], after?.[key]);
    return !isDeepStrictEqual(inForce(before, key), inForce(after, key));
  });
}

const SOURCES = {
  export: 'the export states it',
  'environment variable': 'the environment variable selects it',
  configured: 'the configuration declares it',
  default: 'assumed, because neither the export nor the configuration states it',
  'local state': 'changed in this running preview',
};
/**
 * The observed values that do nothing because of a platform fact of the portal. Another deployment profile of the site can
 * need them, so the text never advises to remove one. A value that states the default has a finding of its own.
 */
function unusedFindings(portal, observed, activeProfile) {
  return Object.entries(observed).flatMap(([setting, value]) => {
    const reason = value === observedValue(null, setting) ? null : factWithoutEffect(portal, setting);
    if (!reason) return [];
    const { fact, value: held, source, needs } = reason;
    const run = activeProfile === null ? 'in this run' : `with deployment profile ${activeProfile}`;
    const required = fact === 'bootstrapVersion' ? `Bootstrap ${needs}` : `the ${needs} ${FACT_NAMES[fact]}`;
    return [
      {
        code: 'OBSERVED_VALUE_NOT_USED',
        severity: 'info',
        setting,
        value,
        ...(activeProfile === null ? {} : { profile: activeProfile }),
        fact: { name: fact, value: held, source, needs },
        message: `${observedPlace(observed, setting)} has no effect ${run}: it acts only with ${required}, and this portal has ${fact} ${held} (${SOURCES[source]}). It applies as soon as a run of this site has ${fact} ${needs}.`,
      },
    ];
  });
}

/**
 * One information finding for each observed value that the export makes unnecessary, and for each one that does nothing
 * because of a platform fact. `activeProfile` is the deployment profile with which `portal` was read.
 */
function exportRedundancies(portal, observed, activeProfile = null) {
  if (!portal || !observed) return [];
  const replacing = replacingObserved(observed);
  const { bootstrapStylesheet, pageControlListMobileView } = observed;
  const mobile = 'pageControlListMobileView';
  const mobileDecided =
    pageControlListMobileView === 'fold' &&
    !bootstrapUnknown(portal) &&
    !unreadSettings(portal).some((name) => name.toLowerCase() === 'grid/mobileview/enablehorizontalscroll') &&
    !replacing.includes(mobile) &&
    !factWithoutEffect(portal, mobile) &&
    pageControlHorizontalScroll(portal.settings) !== null;
  return [
    ...(bootstrapStylesheet &&
    !bootstrapUnknown(portal) &&
    !replacing.includes('bootstrapStylesheet') &&
    sameStylesheet(portal, undefined, bootstrapStylesheet)
      ? [
          finding(
            observed,
            ['bootstrapStylesheet'],
            bootstrapStylesheet,
            'the export already selects this stylesheet.',
            activeProfile,
          ),
        ]
      : []),
    ...(observed.headers && !replacing.includes('headers') ? headerFindings(portal, observed, activeProfile) : []),
    ...(mobileDecided
      ? [
          finding(
            observed,
            [mobile],
            pageControlListMobileView,
            'Grid/MobileView/EnableHorizontalScroll decides the layout.',
            activeProfile,
          ),
        ]
      : []),
    ...unusedFindings(portal, observed, activeProfile),
  ];
}

/** Every finding about observed values that change nothing: for Doctor, preflight, inspect and the running portal. */
export const observedFindings = (portal, observed, activeProfile = null) => [
  ...observedRedundancies(observed, portal),
  ...exportRedundancies(portal, observed, activeProfile),
];

/** An imported portal with its observed settings and every finding about them, for a report that does not run the portal. */
export function applyObserved(portal, observed, activeProfile = null) {
  const applied = withObserved(portal, observed);
  const findings = observedFindings(applied, applied.observed, activeProfile);
  return findings.length ? { ...applied, diagnostics: [...(applied.diagnostics ?? []), ...findings] } : applied;
}
