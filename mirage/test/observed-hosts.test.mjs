// @test-kind contract: one resolved block of settings reaches every host of an organization; names, versions and texts are invented.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSimulator } from '../api.mjs';
import { OBSERVED_CHOICES, OBSERVED_KEYS, observedConfig } from '../lib/project-settings.mjs';
import { PLATFORM_SETTINGS } from '../lib/platform-setting-definitions.mjs';
import { drainFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { tokenFor } from './support/dataverse-fixtures.mjs';
import { assemblyXml, pluginId, stepXml } from './plugin-fixture.mjs';

const GUID = '77777777-7777-4777-8777-777777777777';
const MESSAGE = '88888888-8888-4888-8888-888888888888';
const CLIENT = '99999999-9999-4999-8999-999999999991';
const SECRET = 'MIRAGE_OBSERVED_HOSTS_SECRET';
const VERSION = '314159';
const hash = (value) => createHash('sha256').update(value).digest('hex');

/** The observed settings that act without a request of a site: every host of an organization applies them. */
const ORGANIZATION = {
  businessLogicOwnership: { [pluginId(3)]: { kind: 'microsoft' } },
  canvasDisplay: { x_canvas: { scaleToFit: true, designWidth: 1234, designHeight: 765 } },
  dataverseAttributeErrorContexts: { x_item: { organizationIndex: 4242, metadataId: GUID } },
  dataverseBulkTargetType: 'inferred',
  dataverseChoiceCursor: 'label',
  dataverseErrorStacks: 'response-template',
  pluginSources: { 'Invented.Missing': { path: 'Missing.cs' } },
  portalApplicationUser: '# Portals-Invented',
  portalApplicationUserId: GUID,
  sdkMessages: { [MESSAGE]: { name: 'Create' } },
  sharePointIntegration: 'off',
  webApiGlobalMetadataVersion: VERSION,
};
/** The observed settings that only a site or its requests read. A new setting belongs in one of these two lists. */
const SITE = new Set(
  `anonymousDataAccess azureAdAuthority bootstrapStylesheet codeComponents confirmationLinkReuse
  contactScopeUnboundCreate contentDeliveryNetwork corsPages customErrors defaultContentSecurityPolicy
  enhancedReadGrants executeWorkflowAccess fetchLinkBudgetError fetchPreOperationSerialization firewall
  formSubmissionErrorMarkup formSubmissionErrorMessage gridDisableSorting headers hostDirectories ipRestrictions
  knowledgeEntitiesContentAccess legacyJqueryUiScript liquidEditableMetadata liquidEscapeOnce liquidFetchRights
  liquidFetchXmlLinkTypes liquidHtmlSafeInput liquidMissingData liquidObjectCompatibility liquidRuntimeCompatibility
  liquidStripHtmlScriptText listODataFeeds loginPath modalLoadOrdering nativeFormTransport nativeNumberCultures
  odataGlobalGrantParentPaths odataPermissionGrantOrder odataPermissionQueryPipeline odataSameTableParentAnchor
  pageControlListMobileView parentScopeUnboundCreate portalFetchIdentityOperators portalFetchLookupDisplayProjection
  portalId portalQueryTimeZone
  powerBiOutput privateSiteAdmissionLifetime recordFilterDelaySeconds
  registrationDuplicateMessages requestValidation richTextEmptyValue richTextReadyEvent rollupCreateState
  scriptNonceScope searchPage searchUnpublishedPages serverLogicCollectionActionErrors serverLogicParentODataError
  serverLogicTimeout servicesAbout siteUserGenerativeAi siteVisibility strictTransportSecurity
  subgridLabelMarkup tablePermissionGrantOrder tablePermissionOrphans tablePermissionParentWithoutRelationship
  tablePermissionQueryPipeline webApiAntiForgery webApiCdsErrorCode webApiCdsErrorMessage webApiCollectionUnlink
  webApiEntityDefinitions webApiErrorStacks webApiFetchJoinFields webApiFetchXmlLinkTypes webApiFetchXmlTransport
  webApiGlobalPaging webApiInnerError webApiLookupFields webApiManyToManyParentChain webApiMemberReads
  webApiPagingCursor webApiReadCache webApiRequestBody webApiSelfNnPermissionErrors webApiTwoDigitYearMax
  webApiUpdatePermissionQuery webApiWildcard webApiWildcardExpiresAt webApiWriteResponse webFileLastModified
  webFileMimeCharset`.split(/\s+/),
);

/** A value of its own for each platform setting, so a host that leaves one out shows its default. */
const PLATFORM = Object.fromEntries(
  PLATFORM_SETTINGS.map(({ key, type, min = 1, defaultValue }) => {
    if (type === 'boolean') return [key, defaultValue !== true];
    return [key, type === 'integer' ? Math.max(min, 1) : 'exe'];
  }),
);
// A value of 1 would refuse the queries below: the nested expansion below needs one join.
Object.assign(PLATFORM, { FetchConditionLimit: 400, FetchLinkAndFilterLimit: 26, FetchLinkDepth: 30 });
Object.assign(PLATFORM, { AggregateQueryRecordLimit: 40000, FetchJoinRowLimit: 200000 });

const SUFFIX = '\r\n   at Invented.Reader.Convert(Object value)';
const DOCUMENT =
  '<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">' +
  '<edmx:DataServices><Schema Namespace="Microsoft.Dynamics.CRM"><EntityType Name="x_item"><Property Name="x_name" /></EntityType>' +
  '<EntityType Name="systemuser"><Property Name="fullname" /></EntityType>' +
  '<EntityType Name="businessunit"><Property Name="name" /></EntityType><EntityContainer Name="System">' +
  '<EntitySet Name="x_items" EntityType="Microsoft.Dynamics.CRM.x_item" /></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>';
const answersPack = (id) => ({
  id,
  name: 'Invented answers',
  description: 'Registers an invented error text and an invented metadata document.',
  matches: () => true,
  presets: () => ({}),
  dataverseErrorTemplates: {
    version: 1,
    evidence: 'Invented',
    templates: [
      {
        method: 'POST',
        descriptor: {
          target: 'record',
          kind: 'primitive-type',
          sourceType: 'Edm.Boolean',
          expectedType: 'Edm.Int32',
        },
        suffix: SUFFIX,
        suffixSha256: hash(SUFFIX),
        capturedSourceSha256: '1'.repeat(64),
        qualifiedVariationSha256: '2'.repeat(64),
      },
    ],
  },
  dataverseMetadataDocument: {
    version: 1,
    evidence: 'Invented',
    metadataVersion: VERSION,
    sha256: hash(DOCUMENT),
    document: DOCUMENT,
  },
});

const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type></attribute>`;
const entity = (name, set, columns) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${set}</EntitySetName><PrimaryIdAttribute>${name}id</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes>${attribute(`${name}id`, 'primarykey')}${attribute('x_name', 'nvarchar')}${columns}</attributes></entity></EntityInfo></Entity>`;
const FILES = {
  'portal/website.yml': `adx_websiteid: ${GUID}\nadx_name: Invented site`,
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedHosts</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/Entities/x_item/Entity.xml': entity('x_item', 'x_items', attribute('x_quantity', 'int')),
  'solution/PluginAssemblies/Invented.WidgetRules.dll.data.xml': assemblyXml,
  // A step that is switched off and names its message only by the id of the message.
  [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3, { entity: 'x_item', enabled: false }).replace(
    '<SdkMessageName>Create</SdkMessageName>',
    `<SdkMessageId>{${MESSAGE}}</SdkMessageId>`,
  ),
  'profiles/dev.json': JSON.stringify({ EnvironmentVariables: [] }),
  'apps/x_canvas/Src/HomeScreen.pa.yaml':
    'Screens:\n  HomeScreen:\n    Properties:\n      Fill: =RGBA(255, 255, 255, 1)\n',
};
/** `site` reads the portal too; `bridge` is the Web API of the model-driven apps, which the last host has not. */
const HOSTS = {
  portal: { site: true, bridge: true },
  'model-driven': { runtime: { kind: 'model-driven' }, bridge: true },
  'dataverse-api': { runtime: { kind: 'dataverse-api' } },
};

const closers = [],
  removers = [];
after(async () => {
  await drainFixture(closers);
  await drainFixture(removers);
});
async function startHost({ site, runtime }, options) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'observed-hosts-'));
  removers.push(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  process.env[SECRET] = 'invented-hosts-secret';
  const sim = await createSimulator({
    ...(site ? { sourceDir: path.join(root, 'portal') } : { runtime }),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    watch: false,
    canvas: { sources: ['apps/x_canvas'] },
    platform: PLATFORM,
    dataverse: {
      enabled: true,
      tls: false,
      tds: { enabled: false },
      applications: [
        {
          appId: CLIENT,
          displayName: 'Invented client',
          secretEnvironmentVariable: SECRET,
          roles: ['System Administrator'],
        },
      ],
    },
    ...options,
  });
  closers.push(() => sim.close());
  return sim;
}
const answering = { observed: ORGANIZATION, packs: [answersPack('answers')] };
const started = new Map();
const hosts = async () => {
  for (const [name, host] of Object.entries(HOSTS))
    if (!started.has(name)) started.set(name, await startHost(host, answering));
  return [...started];
};

/** One Web API request over HTTP and, where the host has it, through the bridge of the apps: `{ http, bridge }`. */
async function answers(name, sim, method, suffix, payload) {
  const request = `/api/data/v9.2/${suffix}`;
  const body = payload === undefined ? {} : { body: JSON.stringify(payload) };
  const token = await tokenFor(sim.dataverse, CLIENT, SECRET);
  const headers = { 'content-type': 'application/json' };
  const http = await fetch(sim.dataverse.origin + request, {
    method,
    headers: { ...headers, authorization: `Bearer ${token}` },
    ...body,
  });
  const found = { http: { status: http.status, etag: http.headers.get('etag'), body: await http.text() } };
  if (!HOSTS[name].bridge) return found;
  const response = await fetch(`${sim.url}/_apps/api/webapi`, {
    method: 'POST',
    headers: { ...headers, 'x-sim-csrf': sim.csrf },
    body: JSON.stringify({ method, path: request, headers, ...body }),
  });
  assert.equal(response.status, 200, name);
  const { status, headers: sent, body: text } = await response.json();
  return { ...found, bridge: { status, etag: sent.etag ?? null, body: text } };
}
async function everywhere(check, ...request) {
  for (const [name, sim] of await hosts())
    for (const [surface, answer] of Object.entries(await answers(name, sim, ...request)))
      check(answer, `${name} ${surface}: ${answer.status} ${answer.body.slice(0, 600)}`);
}

test('every observed setting is known to act on every host or only on a site', () => {
  const known = [...OBSERVED_KEYS, ...Object.keys(OBSERVED_CHOICES)].sort((a, b) => a.localeCompare(b));
  const listed = [...Object.keys(ORGANIZATION), ...SITE].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(listed, known);
});

test('each host gives its store every observed and every platform setting', async () => {
  const resolved = observedConfig(ORGANIZATION);
  for (const [name, sim] of await hosts()) {
    for (const key of Object.keys(ORGANIZATION))
      assert.deepEqual(sim.store.observed?.[key], resolved[key], `${name}: observed.${key}`);
    for (const key of Object.keys(PLATFORM))
      assert.equal(sim.store.state.simulator.platformDefaults?.[key], PLATFORM[key], `${name}: platform.${key}`);
  }
});

test('the metadata version and the registered metadata document are the same on every surface', async () => {
  await everywhere(
    (answer, label) => {
      assert.equal(answer.status, 200, label);
      assert.equal(answer.etag, `"${VERSION}"`, label);
      assert.equal(answer.body, DOCUMENT, label);
    },
    'GET',
    '$metadata',
  );
});

test('a bulk target without a type is accepted on every surface', async () => {
  await everywhere(
    (answer, label) => assert.equal(answer.status, 200, label),
    'POST',
    'x_items/Microsoft.Dynamics.CRM.CreateMultiple',
    { Targets: [{ x_name: 'Untyped' }] },
  );
});

test('a nested expansion counts its joins on every surface', async () => {
  await everywhere(
    (answer, label) => {
      assert.equal(answer.status, 400, label);
      assert.equal(JSON.parse(answer.body).error.code, '0x8004430d', label);
    },
    'GET',
    'x_items?$select=x_name&$expand=createdby($select=fullname;$expand=businessunitid($select=name))',
  );
});

test('a registered error text and the context of an unknown column are the same on every surface', async () => {
  await everywhere(
    (answer, label) => {
      assert.equal(answer.status, 400, label);
      assert.ok(JSON.parse(answer.body).error.message.includes(SUFFIX), label);
    },
    'POST',
    'x_items',
    { x_name: 'Wrong type', x_quantity: true },
  );
  const query = '<fetch><entity name="x_item"><attribute name="x_unknown"/></entity></fetch>';
  await everywhere(
    (answer, label) => {
      assert.equal(answer.status, 400, label);
      assert.match(answer.body, /4242/, label);
    },
    'GET',
    `x_items?fetchXml=${encodeURIComponent(query)}`,
  );
});

test('the plug-in settings and the canvas display reach the sources of every host', async () => {
  for (const [name, sim] of await hosts()) {
    const api = async (route) => (await fetch(`${sim.url}/_sim/api${route}`)).json();
    const state = await api('/state');
    assert.match(JSON.stringify(state), new RegExp(`"id":"${pluginId(3)}","kind":"microsoft"`), name);
    const { diagnostics } = state;
    assert.ok(!diagnostics.some(({ message }) => /SDK message name is not exported/.test(message)), name);
    assert.ok(
      diagnostics.some(({ code, typeName }) => code === 'PLUGIN_SOURCE_UNRESOLVED' && typeName === 'Invented.Missing'),
      name,
    );
    const inventory = await (await fetch(`${sim.url}/_apps/canvas/api/x_canvas`)).json();
    assert.equal(inventory.app.display.designWidth, 1234, name);
  }
});

test('packs that register the same answers leave a standalone host without them and say so', async () => {
  const sim = await startHost(HOSTS['dataverse-api'], {
    ...answering,
    packs: [answersPack('first'), answersPack('second')],
  });
  const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/state`)).json();
  const conflicts = diagnostics.filter(({ code }) => code === 'DATAVERSE_ANSWERS_CONFLICT');
  assert.equal(conflicts.length, 2, JSON.stringify(diagnostics));
  const { http } = await answers('dataverse-api', sim, 'GET', '$metadata');
  assert.equal(http.status, 200);
  assert.notEqual(http.body, DOCUMENT);
});

test('a standalone host starts with the observed values of its deployment profile', async () => {
  const sim = await startHost(HOSTS['dataverse-api'], {
    packs: answering.packs,
    deploymentProfiles: { default: 'dev', profiles: { dev: { environmentVariables: 'profiles/dev.json' } } },
    observed: { profiles: { dev: ORGANIZATION } },
  });
  const { http } = await answers('dataverse-api', sim, 'GET', '$metadata');
  assert.deepEqual([http.etag, http.body], [`"${VERSION}"`, DOCUMENT]);
  const { diagnostics } = await (await fetch(`${sim.url}/_sim/api/state`)).json();
  assert.ok(diagnostics.some(({ code }) => code === 'PLUGIN_SOURCE_UNRESOLVED'));
});
