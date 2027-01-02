// The facts about the platform of one portal that its behaviour follows: the data model, the authorization model and the
// Bootstrap version. The export decides where it records a fact; a project declares the others (`dataModel`,
// `authorizationModel`, `bootstrapVersion`). A declared fact completes the imported portal, so everything that reads the
// site record or the site settings follows it, and `observed` still wins for a single behaviour (portal-facts.mjs). This
// module names the facts and loads nothing, because every command reads settings.

/**
 * `settings` names the observed settings that concern the fact and stay a choice of each site. `selects` is the only
 * table of the observed defaults that follow a fact: the default for each value, what was recorded, and the `general`
 * default of a portal whose fact neither the export nor the project states. A row needs recordings of sites of both
 * kinds; without them the behaviour stays an observed setting of the site (docs/configuration.md "What the platform
 * facts select"). `infers` holds the defaults that Mirage derives from the fact without that proof: the recorded sites of
 * one value disagree, or another cause is likely. Reports name them as inferred. They follow the value in force, also an
 * assumed one. `onlyWith` names the one value of the fact with which a setting does anything at all.
 */
export const PLATFORM_FACTS = {
  dataModel: {
    option: 'data-model',
    values: ['standard', 'enhanced'],
    decides: [
      'the tables of the site content and of web role membership',
      'page layouts and content access levels',
      'whether a Self permission filters a contact that {% fetchxml %} joins (recorded 2027-01-01)',
    ],
    settings: ['knowledgeEntitiesContentAccess'],
    selects: {
      webFileLastModified: {
        general: 'none',
        standard: 'content',
        enhanced: 'none',
        evidence:
          'Standard: 17 of 17 web files of 2 sites have a Last-Modified. Enhanced: 0 of 498 answers of 6 sites have one.',
      },
      webFileMimeCharset: {
        general: 'source',
        standard: 'utf8',
        enhanced: 'source',
        evidence:
          'Standard: 17 of 17 web files of 2 sites have a UTF-8 charset, 9 of them images or binary files. Enhanced: 22 of 22 stylesheets and 0 of 75 other files of 6 sites have one.',
      },
    },
    infers: {
      searchPage: {
        standard: 'keyword',
        enhanced: 'summary',
        evidence:
          'Standard: 1 of 2 sites has keyword search, the other one the search summary. Enhanced: every recorded site has the search summary. Search with generative AI is the likely switch, and an export does not show it.',
      },
    },
  },
  authorizationModel: {
    option: 'authorization-model',
    values: ['standard', 'enhanced'],
    decides: [
      'the Dataverse user of a visitor',
      'column permissions or column security profiles',
      'Custom Access permissions',
    ],
    settings: ['enhancedReadGrants', 'recordFilterDelaySeconds'],
    onlyWith: { enhancedReadGrants: 'enhanced', recordFilterDelaySeconds: 'enhanced' },
  },
  bootstrapVersion: {
    option: 'bootstrap-version',
    values: [3, 5],
    decides: ['the platform scripts and styles', 'the markup of forms, lists, dialogs and breadcrumbs'],
    settings: ['bootstrapStylesheet', 'executeWorkflowAccess', 'pageControlListMobileView'],
    onlyWith: { pageControlListMobileView: 3 },
  },
};
const NAMES = Object.keys(PLATFORM_FACTS);

const defaultsFor = (rows, value) =>
  Object.fromEntries(
    Object.entries(rows ?? {}).map(([setting, row]) => [setting, { value: row[value], evidence: row.evidence }]),
  );
/** The observed defaults that one value of a fact selects: { setting: { value, evidence } }. An unknown fact (null) selects none. */
export const selectedBy = (name, value) => (value === null ? {} : defaultsFor(PLATFORM_FACTS[name].selects, value));
/** The observed defaults that are only inferred from the value of a fact in force: { setting: { value, evidence } }. */
export const inferredBy = (name, value) => defaultsFor(PLATFORM_FACTS[name].infers, value);
/** The defaults of these settings where the fact is unknown: { setting: value }. */
export const GENERAL_DEFAULTS = Object.fromEntries(
  Object.values(PLATFORM_FACTS).flatMap(({ selects = {} }) =>
    Object.entries(selects).map(([setting, { general }]) => [setting, general]),
  ),
);
/** The fact that selects the default of an observed setting, or undefined. */
export const factOfSetting = (setting) =>
  NAMES.find((name) => Object.hasOwn(PLATFORM_FACTS[name].selects ?? {}, setting));
/** The command-line options that declare a fact. */
export const FACT_OPTIONS = Object.values(PLATFORM_FACTS).map(({ option }) => option);
/**
 * Whether an option names or shapes one portal source. A report of a catalogue site then describes that source, and not
 * the project that the site links.
 */
export const describesPortalSource = (args) =>
  ['source', 'solution-root', 'solution-order', ...FACT_OPTIONS].some((option) => args[option] !== undefined);

/** A declared fact, or null when it is left out. */
export function platformFact(name, value, label = name) {
  if (value == null) return null;
  const { values } = PLATFORM_FACTS[name];
  if (!values.includes(value)) throw new Error(`${label} must be ${values.join(' or ')}`);
  return value;
}

/** The facts that `source` (a site's settings, a project portal or runtime options) declares. */
export const declaredFacts = (source) =>
  Object.fromEntries(NAMES.filter((name) => source?.[name] != null).map((name) => [name, source[name]]));

/** The facts that the command line declares. Its values were checked when it was parsed. */
export const commandFacts = (args) =>
  Object.fromEntries(
    NAMES.map((name) => [name, args[PLATFORM_FACTS[name].option]])
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => [name, name === 'bootstrapVersion' ? Number(value) : value]),
  );

/** The command line before the portal of a project before the catalogue site. */
export const configuredFacts = ({ args = {}, portal = null, catalogue = null }) => ({
  ...declaredFacts(catalogue),
  ...declaredFacts(portal),
  ...commandFacts(args),
});

/** A project file declares the facts of its portals, so the options are refused beside it. */
export function refuseCommandFacts(args) {
  for (const [name, { option }] of Object.entries(PLATFORM_FACTS))
    if (args[option] !== undefined)
      throw new Error(`--${option} is supplied by the project configuration (the portal's ${name}).`);
}
