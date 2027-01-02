// Takes the capture of one hosted environment: what to read, the environments it refuses, and where the result is stored.
import { catalogueOptions, loadCatalogue } from '../../lense/config.mjs';
import { plural } from '../../lense/findings.mjs';
import { isRecordId } from './corrections.mjs';
import { portalWebsiteId } from './dataset-permissions.mjs';
import { UNCLASSIFIED } from './harmless-values.mjs';
import { ROWS, otherWebsite, valueHash, writeCapture } from './hosted-capture-store.mjs';
import {
  HOSTED_FIELDS,
  RECORD_FIELDS,
  organisationOrigin,
  organisationReader,
  readHostedConfiguration,
  readIdentity,
  readSite,
  refused,
} from './hosted-configuration.mjs';
import { readHostedRows } from './hosted-rows.mjs';
import { importPortal } from './importer.mjs';
import { portalRecordId } from './portal-field.mjs';
import { compareDeploymentProfiles, isSecretRow } from './profile-comparison.mjs';

const hostOf = (value) => URL.parse(/^https?:\/\//i.test(value) ? value : `https://${value}`)?.host ?? null;

/** Every environment of the catalogue that is marked as real data, with its host. */
async function cautionEnvironments(values) {
  const { sites } = loadCatalogue(catalogueOptions(values));
  return Object.entries(sites).flatMap(([site, { environments = {} }]) =>
    Object.entries(environments)
      .filter(([, { caution }]) => caution)
      .map(([name, { url }]) => ({ site, place: `${site}/${name}`, host: hostOf(url) })),
  );
}

const refuseCaution = (place) => {
  throw Object.assign(
    new Error(`Configuration capture refuses the caution environment ${place}: it is marked as real data.`),
    { code: 'caution_environment' },
  );
};

/** The names of the variables and settings of a capture that are kept as a hash for the same reason. */
const hashedNames = ({ records, variables }, isReason) => [
  ...(records.sitesetting ?? []).filter(({ values }) => isReason(values.value)).map(({ name }) => name),
  ...variables.found.filter(({ value }) => isReason(value)).map(({ name }) => name),
];

/** What a person has to know about the kinds of which the capture can lack records. */
function partialNotices({ records, variables, completeKinds }) {
  const read = Object.entries({ ...records, environmentvariable: variables.found }).filter(([, all]) => all.length);
  const partial = read.map(([kind]) => kind).filter((kind) => !completeKinds.includes(kind));
  return partial.length
    ? [
        `The signed-in person may not read every record of ${partial.join(', ')}, or the organisation did not say so. What the capture lacks of these counts as not readable. Capture with an account that sees the whole site to compare it.`,
      ]
    : [];
}

/** What a person has to know about the values that are hashes without a proof that they are secrets. */
function hashNotices(capture, plainValues = []) {
  const open = hashedNames(capture, (value) => value?.unclassified);
  const marked = new Set(plainValues.map((name) => name.toLowerCase()));
  const secret = hashedNames(capture, (value) => value?.secret && !value.unclassified).filter((name) =>
    marked.has(name.toLowerCase()),
  );
  return [
    ...(open.length
      ? [
          `${plural(open.length, 'value')} ${UNCLASSIFIED}: ${open.join(', ')}. Name those that are no secret in mirage.plainValues after a review, then capture again.`,
        ]
      : []),
    ...(secret.length
      ? [
          `mirage.plainValues names ${secret.join(', ')}, which stays a hash: its name, type, text or use is that of a secret.`,
        ]
      : []),
  ];
}

/** Refuses a website that nothing shows to be another one than that of an environment with real data. */
const refuseUnproven = ({ name }, domain, cautions, { cfg, origin, place, portalHost }) => {
  const own = domain
    ? `has the primary address ${domain}, which is not that of ${place} (${portalHost})`
    : 'states no address';
  const remedy = domain
    ? `If this is the website of ${place}, which also answers at ${portalHost}, set environments.${cfg.envName}.url to https://${domain}: the website record states no other address. If not, name the organisation of ${place}.`
    : 'Set the primary domain name of the website in the organisation, then capture again.';
  throw refused(
    'caution_environment',
    `The website ${name} in ${origin} ${own}, so it can be that of ${cautions.map((item) => item.place).join(', ')}, which is marked as real data. Nothing else was read, and nothing was stored. ${remedy}`,
  );
};

/** What to read: the fields of each kind that are compared or that a new record needs, the variables that something here names, and what is secret here. */
async function captureScope({ config, inputs, plainValues }) {
  const { rows, uses, bindings } = await compareDeploymentProfiles(config, inputs, {
    exported: true,
    allSections: true,
    fields: HOSTED_FIELDS,
  });
  const fields = new Map(
    [...new Set([...HOSTED_FIELDS.keys(), ...RECORD_FIELDS.keys()])].map((kind) => [
      kind,
      new Set([...(HOSTED_FIELDS.get(kind) ?? []), ...(RECORD_FIELDS.get(kind) ?? [])]),
    ]),
  );
  const variables = [];
  const secrets = new Set();
  for (const row of rows) {
    if (row.kind === 'environmentvariable') variables.push(row.key);
    else if (row.field !== 'filecontent') fields.set(row.kind, (fields.get(row.kind) ?? new Set()).add(row.field));
    if (![row.values.export, ...row.values.profiles.values()].some((value) => isSecretRow(row, value))) continue;
    for (const name of [row.recordId, row.key].filter(Boolean))
      secrets.add([row.kind, name, row.field].join('\0').toLowerCase());
  }
  return {
    fields: Object.fromEntries([...fields].map(([kind, names]) => [kind, [...names]])),
    variables,
    uses,
    bindings,
    folders: [inputs.sourceDir, ...(inputs.solutionRoots ?? [])],
    recordIds: rows.map(({ recordId }) => recordId).filter(Boolean),
    plain: plainValues,
    isSecret: (kind, { id, name }, field) =>
      [id, name].filter(Boolean).some((item) => secrets.has([kind, item, field].join('\0').toLowerCase())),
  };
}

/**
 * What a capture of the selected environment is taken from. An environment marked `caution`, by its own setting or by its
 * address, is refused here, before any request.
 */
async function captureTarget({ cfg, inputs }, values) {
  const origin = organisationOrigin(values.organisation);
  if (!inputs.sourceDir)
    throw new Error('This site has no portal export, so there is nothing to compare a capture with.');
  const cautions = await cautionEnvironments(values);
  const place = `${cfg.siteName}/${cfg.envName}`;
  const portalHost = new URL(cfg.origin).host;
  if (cfg.caution) refuseCaution(place);
  const marked = cautions.find(({ host }) => host === portalHost);
  if (marked) refuseCaution(marked.place);
  const portal = await importPortal(inputs.sourceDir, inputs.facts);
  const exportedId = portalWebsiteId(portal);
  const website = values.website ?? exportedId;
  if (!isRecordId(website ?? ''))
    throw new Error('--website must be the ID of the website: the export does not state one.');
  return { cfg, origin, cautions, place, portalHost, portal, website, exportedId };
}

/**
 * Refuses a website whose address is that of a `caution` environment. When the site has such an environment, the website
 * must have the address of the selected one: the capture could be of real data. Returns what a person has to check.
 */
function checkWebsite(website, target) {
  const { cfg, origin, cautions, place, portalHost } = target;
  const domain = website.domain && hostOf(website.domain);
  const real = domain && cautions.find(({ host }) => host === domain);
  if (real) refuseCaution(real.place);
  if (domain === portalHost) return [];
  // The address is what tells one environment from another, so nothing rules out real data without the selected one.
  const own = cautions.filter(({ site }) => site === cfg.siteName);
  if (own.length) refuseUnproven(website, domain, own, target);
  if (!domain)
    return [
      `The website ${website.name} states no address, so nothing shows that ${origin} is the organisation of ${place}. Check that it is the right one.`,
    ];
  return [
    `The website's address is ${domain}, and ${place} names ${portalHost}. Check that this is the right organisation.`,
  ];
}

/** The reader of the organisation with its website, which is checked before anything else is read there. */
async function checkedWebsite(target, request) {
  const reader = organisationReader(target.origin, request);
  const website = await readSite(reader, portalRecordId(target.website), target.portal.dataModel);
  const checks = checkWebsite(website, target);
  const other = otherWebsite(website, { portal: target.cfg.origin, exportedId: target.exportedId });
  if (other)
    throw refused(
      'unusable_capture',
      `The capture would be of ${other}, so no comparison could use it. Nothing was stored. Name the website of ${target.place} with --website, or correct the address of ${target.place} in the catalogue.`,
    );
  return { reader, website, checks };
}

const placeFacts = ({ siteName, envName, origin }) => ({ site: siteName, environment: envName, portal: origin });

/**
 * Captures the selected environment of a catalogue site and resolves with `{ file, capture, notices }`. `withRequest`
 * runs a function with the request context of a signed-in browser.
 */
export async function captureConfiguration(selected, values, withRequest, { now } = {}) {
  const target = await captureTarget(selected, values);
  const { cfg, portal } = target;
  const scope = { ...(await captureScope(selected)), portal };
  return withRequest(async (request) => {
    const { reader, website, checks } = await checkedWebsite(target, request);
    const key = valueHash(cfg.stateDir, { create: true });
    const capture = await readHostedConfiguration({ reader, website, key, scope, now });
    const complete = { ...capture, ...placeFacts(cfg) };
    const notices = [...hashNotices(capture, selected.plainValues), ...partialNotices(capture), ...checks];
    return { file: writeCapture(cfg.stateDir, complete), capture: complete, notices };
  });
}

/**
 * Captures the rows that the setting `hostedData` declares, in the same way and with the same refusals. The website is
 * checked before any row is read.
 */
export async function captureData(selected, values, withRequest, { now = new Date() } = {}) {
  const declared = selected.cfg.mirageConfig.hostedData ?? {};
  const datasets = Object.entries(declared).filter(([, { file }]) => file);
  if (!datasets.length)
    throw refused(
      'nothing_declared',
      'mirage.hostedData of this site declares no table, so there is nothing to read. Portal records come from capture-configuration.',
    );
  const target = await captureTarget(selected, values);
  const { cfg, origin } = target;
  return withRequest(async (request) => {
    const { reader, website, checks: notices } = await checkedWebsite(target, request);
    const { name: identity } = await readIdentity(reader);
    const read = await readHostedRows(reader, datasets);
    const capture = {
      version: ROWS.version,
      capturedAt: now.toISOString(),
      organisation: origin,
      website: { id: website.id, name: website.name, domain: website.domain },
      identity,
      ...read,
      reads: reader.reads,
      ...placeFacts(cfg),
    };
    return { file: writeCapture(cfg.stateDir, capture, ROWS), capture, notices };
  });
}
