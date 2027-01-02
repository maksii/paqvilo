// @test-kind contract: compare-hosted drafts the web roles, permissions, pages, files, page rules and website access that only the hosted site has, in an order and with the flags that the corrections accept (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import YAML from 'yaml';
import { createSimulator } from '../server.mjs';
import { readCorrections } from '../lib/corrections.mjs';
import { HOME, hostedSite, recordId } from './support/hosted-site.mjs';

const ENGLISH = recordId(1);
const TEMPLATE = recordId(2);
const PUBLISHED = recordId(3);
const MEMBERS = recordId(4);
const ORDERS = recordId(5);
const REVIEWERS = recordId(10);
const CASES = recordId(11);
const CASE_NOTES = recordId(12);
const PAGE = recordId(13);
const PAGE_ENGLISH = recordId(14);
const BELOW = recordId(15);
const FILE = recordId(16);
const RULE = recordId(17);
const EDITORS = recordId(18);
const GLOBAL = 756150000;
const PARENT = 756150003;

const page = (partialurl, parentpageid) => ({
  partialurl,
  parentpageid,
  pagetemplateid: TEMPLATE,
  publishingstateid: PUBLISHED,
  isroot: true,
});
// Each record stands before the one that it names.
const hostedOnly = () => [
  ['websiteaccess', EDITORS, 'Editors', { manageweblinksets: true, adx_websiteaccess_webrole: [REVIEWERS] }],
  [
    'webpageaccesscontrolrule',
    RULE,
    'Reviewers only',
    { webpageid: PAGE, right: 2, scope: 1, adx_webpageaccesscontrolrule_webrole: [REVIEWERS] },
  ],
  ['webfile', FILE, 'plan.pdf', { partialurl: 'plan.pdf', parentpageid: PAGE, mimetype: 'application/pdf' }],
  ['webpage', BELOW, 'Case', page('case', PAGE)],
  [
    'webpage',
    PAGE_ENGLISH,
    'Cases',
    { ...page('cases', HOME), isroot: false, rootwebpageid: PAGE, title: 'All cases', copy: '<p>Hosted cases</p>' },
    { languageId: ENGLISH },
  ],
  ['webpage', PAGE, 'Cases', page('cases', HOME)],
  [
    'tablepermission',
    CASE_NOTES,
    'Notes of a case',
    {
      entitylogicalname: 'x_casenote',
      scope: PARENT,
      read: true,
      parententitypermission: CASES,
      parentrelationship: 'x_case_notes',
    },
  ],
  [
    'tablepermission',
    CASES,
    'Cases',
    {
      entitylogicalname: 'x_case',
      scope: GLOBAL,
      read: true,
      write: true,
      adx_entitypermission_webrole: [REVIEWERS, MEMBERS],
    },
  ],
  ['webrole', REVIEWERS, 'Reviewers', { anonymoususersrole: false, authenticatedusersrole: false }],
];
const shared = (roles = [MEMBERS]) => [
  ['webrole', MEMBERS, 'Members', {}],
  [
    'tablepermission',
    ORDERS,
    'Orders',
    { entitylogicalname: 'x_order', scope: GLOBAL, read: true, adx_entitypermission_webrole: roles },
  ],
];

function site(t, records, options = {}) {
  const portal = hostedSite(t, { records, ...options });
  const write = (name, fields) => portal.write(`portal/${name}`, YAML.stringify(fields));
  write('websitelanguage.yml', [
    { adx_websitelanguageid: ENGLISH, adx_name: 'English', adx_languagecode: 'en-US', adx_lcid: 1033 },
  ]);
  write('publishingstate.yml', [
    { adx_publishingstateid: PUBLISHED, adx_name: 'Published', adx_isdefault: true, adx_isvisible: true },
  ]);
  write('page-templates/Plain.pagetemplate.yml', {
    adx_pagetemplateid: TEMPLATE,
    adx_name: 'Plain',
    adx_type: 756150001,
  });
  write('web-roles/Members.webrole.yml', { adx_webroleid: MEMBERS, adx_name: 'Members' });
  write('table-permissions/Orders.tablepermission.yml', {
    adx_entitypermissionid: ORDERS,
    adx_entityname: 'Orders',
    adx_entitylogicalname: 'x_order',
    adx_scope: GLOBAL,
    adx_read: true,
    adx_entitypermission_webrole: [MEMBERS],
  });
  return portal;
}

const draftOf = (portal) => YAML.parse(fs.readFileSync(portal.file('draft.yml'), 'utf8')).corrections;
function register(portal) {
  const catalogue = JSON.parse(fs.readFileSync(portal.file('paqvilo.config.yml'), 'utf8'));
  fs.copyFileSync(portal.file('draft.yml'), portal.file('corrections.yml'));
  catalogue.sites.contoso.mirage.corrections = ['corrections.yml'];
  portal.write('paqvilo.config.yml', catalogue);
}
async function drafted(portal) {
  await portal.capture();
  const result = await portal.compare('--draft', 'draft.yml', '--report', 'owner.md');
  assert.equal(result.status, 0, result.stdout);
  return { ...result, entries: draftOf(portal) };
}
const isReadable = ({ code }) => code !== 'HOSTED_VALUE_NOT_READABLE';

test('the draft creates every kind of record with its links, each after what it names', async (t) => {
  const records = [...hostedOnly(), ...shared([MEMBERS, REVIEWERS])];
  const portal = site(t, records);
  const { entries } = await drafted(portal);
  const created = entries.filter(({ create }) => create);
  assert.deepEqual(
    created.map(({ create }) => create.id).toSorted(),
    hostedOnly()
      .map(([, id]) => id)
      .toSorted(),
  );
  const place = (id) => entries.findIndex(({ create }) => create?.id === id);
  for (const [earlier, later] of [
    [REVIEWERS, CASES],
    [REVIEWERS, RULE],
    [REVIEWERS, EDITORS],
    [CASES, CASE_NOTES],
    [PAGE, PAGE_ENGLISH],
    [PAGE, BELOW],
    [PAGE, FILE],
    [PAGE, RULE],
  ])
    assert.ok(place(earlier) < place(later), `${earlier} before ${later}`);
  const link = entries.findIndex(({ include }) => include);
  assert.ok(place(REVIEWERS) < link);
  assert.deepEqual(entries[link].include, [REVIEWERS]);
  for (const { purpose, profiles, evidence } of entries) {
    assert.deepEqual([purpose, profiles], ['matches-live', ['dev']]);
    assert.match(evidence, /captured 2/);
  }
  const byId = (id) => created.find(({ create }) => create.id === id);
  assert.deepEqual(byId(CASES).create, {
    id: CASES,
    entitylogicalname: 'x_case',
    scope: GLOBAL,
    read: true,
    write: true,
    entitypermission_webrole: [MEMBERS, REVIEWERS].toSorted(),
  });
  assert.deepEqual(byId(PAGE_ENGLISH).target, { webpage: 'Cases', language: 'en-US' });
  assert.deepEqual([byId(PAGE_ENGLISH).create.isroot, byId(PAGE_ENGLISH).create.rootwebpageid], [false, PAGE]);
  assert.match(byId(FILE).reason, /run capture-web-files/);
});

test('a run with the named draft has the records, and none of them without the corrections', async (t) => {
  const portal = site(t, [...hostedOnly(), ...shared([MEMBERS, REVIEWERS])]);
  await drafted(portal);
  register(portal);
  const { comparison } = await portal.compare();
  assert.deepEqual(
    [comparison.counts.open, comparison.corrections.filter(({ outcome }) => outcome !== 'confirmed')],
    [0, []],
  );
  const listed = await portal.hosted('mirage', 'capture-web-files', '--env', 'dev', '--list', '--json');
  assert.deepEqual(
    JSON.parse(listed.stdout).files.map(({ path, status }) => [path, status]),
    [['/cases/plan.pdf', 'missing']],
  );
  const start = async (apply) => {
    const simulator = await createSimulator({
      sourceDir: portal.file('portal'),
      stateFile: portal.file(`state-${apply}/state.json`),
      deploymentProfiles: {
        default: 'dev',
        profiles: { dev: { pages: portal.file('portal/deployment-profiles/dev.yml') } },
      },
      corrections: { files: [portal.file('corrections.yml')], root: portal.file(''), apply },
      port: 0,
    });
    try {
      const { pages, records } = simulator.portal;
      const ids = new Set(hostedOnly().map(([, id]) => id));
      return {
        records: records.filter(({ id }) => ids.has(id)).length,
        cases: pages.find(({ url }) => url.replace(/\/$/, '') === '/cases')?.html ?? null,
      };
    } finally {
      await simulator.close();
    }
  };
  assert.deepEqual(await start('all'), { records: 9, cases: '<p>Hosted cases</p>' });
  assert.deepEqual(await start('faithful'), { records: 9, cases: '<p>Hosted cases</p>' });
  assert.deepEqual(await start('none'), { records: 0, cases: null });
});

// @test-kind security: an entry that creates a record which decides who may read or write says so, and is refused without it (mirage/docs/corrections.md)
test('each new record that decides access is flagged, and the file is refused without the flag', async (t) => {
  const portal = site(t, [...hostedOnly(), ...shared()]);
  const { entries } = await drafted(portal);
  const flagged = entries.filter(({ changesAccess }) => changesAccess).map(({ create }) => create.id);
  assert.deepEqual(
    flagged.toSorted(),
    [REVIEWERS, CASES, CASE_NOTES, PAGE, PAGE_ENGLISH, BELOW, RULE, EDITORS].toSorted(),
  );
  const read = (corrections) =>
    readCorrections({ files: [portal.write('tried.yml', { corrections })], root: portal.file('') });
  await read(entries);
  for (const entry of entries.filter(({ changesAccess }) => changesAccess)) {
    const { changesAccess: _flag, ...silent } = entry;
    await assert.rejects(read([silent]), /changes who may read or write/, entry.id);
  }
});

// @test-kind security: a capture sends GET requests only, asks for no person and no file content, and keeps a secret of a new record as a hash (mirage/docs/hosted-comparison.md)
test('a capture of new records reads no person, no content of a file and no secret', async (t) => {
  const secret = 'AccountKey=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA';
  const contact = recordId(99);
  const portal = site(t, [
    ['webpage', PAGE, 'Cases', { ...page('cases', HOME), copy: `<p>${secret}</p>`, authorid: contact }],
    ['webrole', REVIEWERS, 'Reviewers', { adx_webrole_contact: [contact] }],
    ...shared(),
  ]);
  const { file } = await portal.capture();
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes(secret) && !text.includes(contact));
  assert.ok(portal.requests.every(({ method }) => method === 'GET'));
  assert.ok(portal.requests.every(({ url }) => !/contact|filecontent|\$value/i.test(decodeURIComponent(url.href))));
  const result = await portal.compare('--draft', 'draft.yml', '--report', 'owner.md');
  const written = fs.readFileSync(portal.file('draft.yml'), 'utf8');
  const report = fs.readFileSync(portal.file('owner.md'), 'utf8');
  for (const output of [written, report, result.stdout]) assert.ok(!output.includes(secret));
  assert.deepEqual(
    draftOf(portal).map(({ create }) => create.id),
    [REVIEWERS],
  );
  assert.match(written, /FILL IN from your own vault: webpage Cases/);
});

test('a record that no entry can state is listed with the reason, and so is each one that names it', async (t) => {
  const portal = site(t, [
    ['webpage', PAGE, 'Cases', { ...page('cases', HOME), pagetemplateid: recordId(90) }],
    ['webpage', BELOW, 'Case', page('case', PAGE)],
    ['webfile', FILE, 'plan.pdf', { partialurl: 'plan.pdf', parentpageid: BELOW }],
    ['tablepermission', CASES, 'Cases', { entitylogicalname: 'x_case', scope: 756150001, read: true }],
    [
      'tablepermission',
      CASE_NOTES,
      'Notes',
      { entitylogicalname: 'x_note', scope: GLOBAL, parententitypermission: CASE_NOTES },
    ],
    ['webrole', REVIEWERS, 'Any *', {}],
    ...shared([MEMBERS, REVIEWERS]),
  ]);
  const { entries } = await drafted(portal);
  assert.deepEqual(entries, []);
  const text = fs.readFileSync(portal.file('draft.yml'), 'utf8');
  for (const line of [
    `webpage Cases (it names the pagetemplate ${recordId(90)}, which the export does not have)`,
    'webpage Case (it names the webpage Cases, which is left out too)',
    'webfile plan.pdf (it names the webpage Case, which is left out too)',
    'tablepermission Cases (the hosted record has no contactrelationship)',
    'webrole Any * (its name cannot stand in a correction)',
    'tablepermission Notes (it names the tablepermission Notes, which is left out too)',
  ])
    assert.ok(text.includes(`Left out: ${line}.`), `${line}\n${text}`);
  assert.match(text, /Left out: tablepermission Orders .*\(the export has no web role for Any \*\)\./);
});

test('two alike records are both created, and a new page takes the address of one that the hosted site lacks', async (t) => {
  const rights = { entitylogicalname: 'x_case', scope: GLOBAL, read: true, adx_entitypermission_webrole: [MEMBERS] };
  const portal = site(t, [
    ['tablepermission', CASES, 'Cases', rights],
    ['tablepermission', CASE_NOTES, 'Cases', rights],
    ['webpage', PAGE, 'Cases', page('cases', HOME)],
    ...shared(),
  ]);
  portal.write(
    'portal/web-pages/old/Old cases.webpage.yml',
    YAML.stringify({
      adx_webpageid: recordId(20),
      adx_name: 'Old cases',
      adx_isroot: true,
      adx_partialurl: 'cases',
      adx_parentpageid: HOME,
      adx_pagetemplateid: TEMPLATE,
    }),
  );
  const { entries } = await drafted(portal);
  assert.equal(entries.length, 4);
  register(portal);
  const listed = JSON.parse((await portal.hosted('mirage', 'corrections', '--json')).stdout);
  assert.deepEqual(
    listed.entries?.map(({ status }) => status),
    ['applied', 'applied', 'applied', 'applied'],
    JSON.stringify(listed),
  );
  assert.equal((await portal.compare()).comparison.counts.open, 0);
});

test('the report lists the records by kind with what they give', async (t) => {
  const portal = site(t, [...hostedOnly(), ...shared()]);
  const { comparison } = await drafted(portal);
  const report = fs.readFileSync(portal.file('owner.md'), 'utf8');
  for (const line of [
    '### Only on the hosted site',
    'tablepermission (2):',
    '- Cases: gives read, write on x_case in the scope global, for Members, Reviewers',
    '- Notes of a case: gives read on x_casenote in the scope parent below Cases, for no web role of its own',
    '- Reviewers only: gives the only right to read the page Cases and the pages below it, for Reviewers',
    '- Editors: gives manage web link sets, for Reviewers',
    '- plan.pdf: gives a file at plan.pdf below Cases',
  ])
    assert.ok(report.includes(line), `${line}\n${report}`);
  assert.match(comparison.rows.find(({ recordId: id }) => id === REVIEWERS).grants, /its members/);
});

test('a draft made again keeps an edited entry, and a later capture without the record contradicts it', async (t) => {
  const records = [...hostedOnly(), ...shared()];
  const portal = site(t, records);
  const { entries } = await drafted(portal);
  const edited = entries.map((entry) =>
    entry.create.id === CASES
      ? { ...entry, reason: 'Checked with the owner.', create: { ...entry.create, write: false } }
      : entry,
  );
  portal.write('draft.yml', YAML.stringify({ corrections: edited }));
  assert.deepEqual((await drafted(portal)).entries, edited);
  register(portal);
  const again = await portal.compare();
  const outcome = ({ comparison }, id) => comparison.corrections.find(({ record }) => record?.id === id);
  assert.match(outcome(again, CASES).why, /^write: the hosted site has another value/);

  records.splice(
    records.findIndex(([, id]) => id === PAGE_ENGLISH),
    1,
  );
  await portal.capture();
  const later = await portal.compare();
  const gone = outcome(later, PAGE_ENGLISH);
  assert.deepEqual([gone.outcome, gone.why], ['contradicted', 'the hosted site has no such record']);
  const findings = later.comparison.findings.filter(isReadable).map(({ code }) => code);
  assert.ok(findings.includes('HOSTED_CORRECTION_CONTRADICTED'), findings.join(', '));
});
