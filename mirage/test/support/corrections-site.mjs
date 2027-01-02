// One invented site in the three layouts of a portal export, with deployment profiles and corrections files, for the
// tests of mirage.corrections.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from '../../../lense/yaml-lazy.mjs';
import { componentIdField, COMPONENT_TYPE_OF_KIND } from '../../lib/portal-component-types.mjs';
import { importProfiledPortal } from '../../lib/profiled-portal.mjs';
import { resolveCorrections } from '../../lib/corrections-settings.mjs';
import { loadPortalProfile, resolveDeploymentProfiles, withDefinedVariables } from '../../lib/deployment-profiles.mjs';
import { makeTemporaryDirectory, assertTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';

export const id = (number) => `${String(number).padStart(8, '0')}-1111-4111-8111-111111111111`;
export const ID = {
  site: id(1),
  english: id(2),
  german: id(3),
  home: id(10),
  homeEnglish: id(11),
  homeGerman: id(12),
  pageTemplate: id(20),
  main: id(21),
  reports: id(22),
  dialog: id(30),
  titleEnglish: id(31),
  titleGerman: id(32),
  fields: id(40),
  mode: id(41),
  theme: id(50),
  styles: id(51),
  links: id(60),
  permission: id(70),
};

export const record = (kind, recordId, name, fields = {}, texts = {}) => ({ kind, id: recordId, name, fields, texts });
const page = { partialurl: '/', pagetemplateid: ID.pageTemplate };
export const DEFECT = 'const title = "{{ report.x_title }}";';
// Power Pages has no json filter, so a template writes the escapes itself (liquid-parity.md).
export const REPAIRED = String.raw`const title = "{{ report.x_title | replace: '\\', '\\' | replace: '"', '\"' | replace: '<', '\u003c' }}";`;

/** The records of the site; `texts` lie in side files where the layout has them. */
export const siteRecords = () => [
  record('webpage', ID.home, 'Home', { ...page, isroot: true }),
  record(
    'webpage',
    ID.homeEnglish,
    'Home',
    { ...page, isroot: false, rootwebpageid: ID.home, webpagelanguageid: ID.english, title: 'Orders' },
    { copy: '<p>English copy</p>', customjavascript: 'window.home = 1;' },
  ),
  record(
    'webpage',
    ID.homeGerman,
    'Home',
    { ...page, isroot: false, rootwebpageid: ID.home, webpagelanguageid: ID.german, title: 'Bestellungen' },
    { copy: '<p>German copy</p>' },
  ),
  record('pagetemplate', ID.pageTemplate, 'Page', { webtemplateid: ID.main, usewebsiteheaderandfooter: false }),
  record(
    'webtemplate',
    ID.main,
    'Main',
    {},
    {
      source:
        "<!doctype html><html><head><title>{{ page.title }}</title></head><body>{{ page.adx_copy }}<b>{{ snippets['Site/SignIn/DialogEnabled'] }}</b>{% include 'Orders - Reports' %}</body></html>",
    },
  ),
  record('webtemplate', ID.reports, 'Orders - Reports', {}, { source: `<script>\n${DEFECT}\nshow(title);\n</script>` }),
  record('contentsnippet', ID.dialog, 'Site/SignIn/DialogEnabled', {}, { value: 'false' }),
  record(
    'contentsnippet',
    ID.titleEnglish,
    'Orders/Title',
    { contentsnippetlanguageid: ID.english },
    { value: 'Orders' },
  ),
  record(
    'contentsnippet',
    ID.titleGerman,
    'Orders/Title',
    { contentsnippetlanguageid: ID.german },
    { value: 'Auftrag' },
  ),
  record('sitesetting', ID.fields, 'Webapi/x_order/fields', { value: 'x_orderid,x_name' }),
  record('sitesetting', ID.mode, 'Orders/Mode', { value: 'simple' }),
  record(
    'webfile',
    ID.theme,
    'theme.css',
    { partialurl: 'theme.css', parentpageid: ID.home },
    { filecontent: 'b { color: red }' },
  ),
  record('webfile', ID.styles, 'orders.css', { partialurl: 'orders.css', parentpageid: ID.home }, { filecontent: '' }),
  record('weblinkset', ID.links, 'Main links', {}),
  record('tablepermission', ID.permission, 'Orders', { entitylogicalname: 'x_order', scope: 756150000, read: true }),
];

const SIDE = {
  copy: 'copy.html',
  source: 'source.html',
  value: 'value.html',
  customjavascript: 'custom_javascript.js',
};
const LANGUAGES = [
  { id: ID.english, name: 'English', code: 'en-US', lcid: 1033 },
  { id: ID.german, name: 'German', code: 'de-DE', lcid: 1031 },
];

// The folders by which the toolkit knows an export.
const FOLDERS = { webpage: 'web-pages', webfile: 'web-files' };

function yamlLayout(records, { prefix }) {
  const keyed = (kind, item) => ({
    [prefix ? `${prefix}${componentIdField(kind)}` : 'id']: item.id,
    ...Object.fromEntries(
      // A table permission has its name in entityname, as in every export of pac.
      Object.entries({ [kind === 'tablepermission' ? 'entityname' : 'name']: item.name, ...item.fields }).map(
        ([key, value]) => [prefix + key, value],
      ),
    ),
  });
  const files = {
    'website.yml': YAML.stringify(
      keyed('website', {
        id: ID.site,
        name: 'Contoso',
        fields: { defaultlanguage: ID.english, website_language: 1033 },
      }),
    ),
    'websitelanguage.yml': YAML.stringify(
      LANGUAGES.map((item) =>
        keyed('websitelanguage', {
          id: item.id,
          name: item.name,
          fields: { languagecode: item.code, lcid: item.lcid },
        }),
      ),
    ),
    'sitesetting.yml': YAML.stringify(
      records.filter(({ kind }) => kind === 'sitesetting').map((item) => keyed('sitesetting', item)),
    ),
  };
  for (const item of records.filter(({ kind }) => kind !== 'sitesetting')) {
    const folder = `${FOLDERS[item.kind] ?? item.kind}/${item.id.slice(0, 8)}`;
    const stem = `${folder}/${item.name.replaceAll('/', '-')}`;
    files[`${stem}.${item.kind}.yml`] = YAML.stringify(keyed(item.kind, item));
    for (const [field, text] of Object.entries(item.texts))
      files[field === 'filecontent' ? stem : `${stem}.${item.kind}.${SIDE[field]}`] = text;
  }
  return files;
}

const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function solutionLayout(records) {
  const files = {
    'Assets/powerpagesites.xml': `<powerpagesites><powerpagesite powerpagesiteid="${ID.site}"><name>Contoso</name><content>${xml(JSON.stringify({ defaultlanguage: ID.english, website_language: 1033 }))}</content></powerpagesite></powerpagesites>`,
    'Assets/powerpagesitelanguages.xml': `<powerpagesitelanguages>${LANGUAGES.map((item) => `<powerpagesitelanguage powerpagesitelanguageid="${item.id}"><content>{}</content><name>${item.name}</name><languagecode>${item.code}</languagecode><lcid>${item.lcid}</lcid><statecode>0</statecode></powerpagesitelanguage>`).join('')}</powerpagesitelanguages>`,
  };
  for (const { kind, id: recordId, name, fields, texts } of records) {
    const { filecontent, ...content } = texts;
    const attachment = filecontent === undefined ? '' : `<filecontent mimetype="text/css">${name}</filecontent>`;
    const folder = `powerpagecomponents/${recordId}`;
    files[`${folder}/powerpagecomponent.xml`] =
      `<powerpagecomponent powerpagecomponentid="${recordId}"><content>${xml(JSON.stringify({ ...fields, ...content }))}</content><name>${name}</name><powerpagecomponenttype>${COMPONENT_TYPE_OF_KIND[kind]}</powerpagecomponenttype><statecode>${fields.statecode ?? 0}</statecode>${attachment}</powerpagecomponent>`;
    if (filecontent !== undefined) files[`${folder}/filecontent/${name}`] = filecontent;
  }
  return files;
}

export const LAYOUTS = {
  yaml: (records) => yamlLayout(records, { prefix: 'adx_' }),
  'short-key': (records) => yamlLayout(records, { prefix: '' }),
  solution: solutionLayout,
};

const PROFILES = {
  dev: { adx_contentsnippet: [{ adx_contentsnippetid: ID.dialog, adx_value: 'dev' }] },
  test: {
    adx_contentsnippet: [{ adx_contentsnippetid: ID.dialog, adx_value: 'test' }],
    adx_webfile: [{ adx_webfileid: ID.styles, filecontent: { text: 'i { color: blue }' } }],
  },
};
export const variables = (values) => ({
  EnvironmentVariables: Object.entries(values).map(([SchemaName, Value]) => ({ SchemaName, Value })),
});
const DEFINITION = (name, defaultValue) =>
  `<environmentvariabledefinition schemaname="${name}"><displayname default="${name}"/><type>100000000</type>${defaultValue ? `<defaultvalue>${defaultValue}</defaultvalue>` : ''}</environmentvariabledefinition>`;
const SOLUTION = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/environmentvariabledefinitions/x_ServiceUrl/environmentvariabledefinition.xml': DEFINITION(
    'x_ServiceUrl',
    'https://default.example',
  ),
  'solution/environmentvariabledefinitions/x_Region/environmentvariabledefinition.xml': DEFINITION('x_Region'),
};

/**
 * Writes the site below a temporary folder. `load(entries, options)` writes corrections/site.yml and imports the portal
 * as a run of the project does: `{ portal, active, rows, row(id) }`.
 */
export async function correctionsSite(t, { layout = 'yaml', records = siteRecords(), files = {} } = {}) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-mirage-corrections-')));
  const owner = ownedFixture(t);
  owner.remove(async () => fs.rm(await assertTemporaryDirectory(root), { recursive: true, force: true }));
  const write = async (name, content) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      typeof content === 'string' || Buffer.isBuffer(content) ? content : YAML.stringify(content),
    );
    return file;
  };
  const writePortal = async (next) => {
    for (const [name, text] of Object.entries(LAYOUTS[layout](next))) await write(`portal/${name}`, text);
  };
  await writePortal(records);
  const settings = (name) => ({ x_ServiceUrl: `https://${name}.example` });
  for (const [name, content] of Object.entries({
    ...SOLUTION,
    'profiles/dev.yml': PROFILES.dev,
    'profiles/test.yml': PROFILES.test,
    'profiles/dev.json': JSON.stringify(variables(settings('dev'))),
    'profiles/test.json': JSON.stringify(variables(settings('test'))),
    ...files,
  }))
    await write(name, content);
  const deploymentProfiles = {
    profiles: {
      dev: { pages: 'profiles/dev.yml', environmentVariables: 'profiles/dev.json' },
      test: { pages: 'profiles/test.yml', environmentVariables: 'profiles/test.json' },
    },
  };
  const sourceDir = path.join(root, 'portal');
  const writeCorrections = (entries, name = 'corrections/site.yml') => write(name, { corrections: entries });
  const load = async (entries, { profile = null, apply, definitions = [], pin = null } = {}) => {
    if (entries) await writeCorrections(entries);
    const corrections = resolveCorrections('corrections/site.yml', root);
    const loaded = await loadPortalProfile(
      {
        deploymentProfiles: resolveDeploymentProfiles({ ...deploymentProfiles, default: profile }, root),
        corrections: { ...corrections, ...(apply ? { apply } : {}) },
      },
      pin,
    );
    const active = withDefinedVariables(loaded, definitions);
    const portal = await importProfiledPortal(sourceDir, active);
    const rows = [...portal.corrections.rows, ...active.variableCorrections];
    return { portal, active, rows, row: (name) => rows.find((item) => item.id === name) };
  };
  // The site as a catalogue names it, with its settings under mirage.
  const catalogue = async (mirage = {}, environments = { local: 'http://127.0.0.1:0' }) => {
    const settings = {
      port: 0,
      solutionRoots: ['solution'],
      deploymentProfiles: { default: 'dev', ...deploymentProfiles },
      corrections: 'corrections/site.yml',
      ...mirage,
    };
    const site = { source: 'portal', defaultEnv: Object.keys(environments)[0], environments, mirage: settings };
    return write('paqvilo.config.yml', { sourceRoot: root, sites: { contoso: site } });
  };
  return {
    root,
    sourceDir,
    catalogue,
    write,
    writePortal,
    writeCorrections,
    load,
    deploymentProfiles,
    onCleanup: (cleanup) => owner.add(cleanup),
  };
}

/** One valid entry; `given` replaces or adds keys. */
export const entry = (given) => ({
  id: 'sample',
  purpose: 'fixes-defect',
  reason: 'An invented reason.',
  defect: 'https://tracker.example.com/items/101',
  ...given,
});
