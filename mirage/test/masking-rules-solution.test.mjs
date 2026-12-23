// @test-kind observation: recorded on a hosted environment (2026-12-23, two exports that agree, one unmanaged and one managed, each as the ZIP and unpacked): the link of a masking rule lies in the folder of its rule and does not name the rule; solution.xml and customizations.xml name neither
// The masking rules of a Solution: read from a folder, a ZIP and ImportSolution, applied to reads, kept in an export.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { solutionImportJob, zipOf } from '../lib/dataverse-solutions.mjs';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { classifySolutionPath, scanSolutionSources } from '../lib/solution-schema.mjs';
import { inventoryEntry, securityDefinitions } from '../lib/solution-inventory.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { clientCredentialsCall } from './support/web-api.mjs';

const APP = '55555555-5555-4555-8555-555555555555';
const ROW = '77777777-7777-4777-8777-000000000001';
const attribute = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type>${extra}</attribute>`;
const TABLE = `<Entity><Name>x_box</Name><EntityInfo><entity Name="x_box"><EntitySetName>x_boxes</EntitySetName><attributes>${[
  attribute('x_boxid', 'primarykey'),
  attribute('x_name', 'nvarchar'),
  attribute('x_text', 'nvarchar', '<IsSecured>1</IsSecured>'),
].join('')}</attributes></entity></EntityInfo></Entity>`;
const manifest = (name, managed) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>${managed}</Managed><RootComponents /><MissingDependencies /></SolutionManifest></ImportExportXml>`;
const RULE_FILE = 'maskingrules/x_Digits/maskingrule.xml';
const LINK_FILE = 'maskingrules/x_Digits/attributemaskingrules/x_box_text/attributemaskingrule.xml';
const OLD_LINK_FILE = 'attributemaskingrules/x_box_text/attributemaskingrule.xml';
const rule = (expression = '[0-9]') => `<maskingrule name="x_Digits">
  <createdby>{${APP}}</createdby>
  <description default="Hides digits"><label description="Hides digits" languagecode="1033" /></description>
  <displayname default="Digits"><label description="Digits" languagecode="1033" /></displayname>
  <iscustomizable>1</iscustomizable>
  <maskedcharacter>*</maskedcharacter>
  <modifiedby>{${APP}}</modifiedby>
  <regularexpression>${expression}</regularexpression>
</maskingrule>`;
const LINK = `<attributemaskingrule uniquename="x_box_text">
  <attributelogicalname>x_text</attributelogicalname>
  <entityname>x_box</entityname>
  <iscustomizable>1</iscustomizable>
</attributemaskingrule>`;
const MASKING = { [RULE_FILE]: rule(), [LINK_FILE]: LINK };
const FOLDER = { 'Entities/x_box/Entity.xml': TABLE, 'Other/Customizations.xml': '<ImportExportXml />' };
const solutionZip = (name, files, managed = 0) =>
  zipOf(
    Object.entries({
      'solution.xml': manifest(name, managed),
      'customizations.xml': '<ImportExportXml />',
      ...files,
    }).map(([file, text]) => ({ name: file, data: Buffer.from(text) })),
  );

/** An organization over the sources (`{ name: files }` for a folder, a Buffer for a ZIP) with one stored row. */
async function organization(t, sources) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'masking-solution-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  const solutionRoots = [];
  for (const [name, files] of Object.entries(sources)) {
    const root = path.join(dir, Buffer.isBuffer(files) ? `${name}.zip` : name);
    solutionRoots.push(root);
    if (Buffer.isBuffer(files)) await fs.writeFile(root, files);
    else
      for (const [file, text] of Object.entries({ 'Other/Solution.xml': manifest(name, 0), ...files })) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), text);
      }
  }
  const variable = `PAQVILO_MASKING_${process.pid}_${randomUUID().replaceAll('-', '').toUpperCase()}`;
  process.env[variable] = 'invented';
  ownedFixture(t).add(() => {
    delete process.env[variable];
  });
  let sim, send;
  const start = async () => {
    sim = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      solutionRoots,
      solutionOrder: 'explicit',
      stateFile: path.join(dir, 'state/state.json'),
      port: 0,
      watch: false,
      dataverse: {
        enabled: true,
        port: 0,
        applications: [
          { appId: APP, displayName: 'Invented', secretEnvironmentVariable: variable, roles: ['System Administrator'] },
        ],
      },
    });
    send = await clientCredentialsCall(sim.dataverse, APP, 'invented');
  };
  await start();
  ownedFixture(t).add(() => sim.close());
  const call = async (method, route, body, status = 200) => {
    const answer = await send(method, route, body);
    const text = await answer.text();
    assert.equal(answer.status, status, `${method} ${route}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  await call('POST', 'x_boxes', { x_boxid: ROW, x_name: 'A', x_text: 'AB-12' }, 204);
  return {
    call,
    solutionRoots,
    text: async () => (await call('GET', `x_boxes(${ROW})?$select=x_text`)).x_text,
    diagnostics: async () => (await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json()).diagnostics,
    importZip: (zip) =>
      call(
        'POST',
        'ImportSolution',
        {
          CustomizationFile: zip.toString('base64'),
          OverwriteUnmanagedCustomizations: false,
          PublishWorkflows: false,
          ImportJobId: randomUUID(),
        },
        204,
      ),
    uninstall: async (name) => {
      const { AsyncOperationId } = await call('POST', 'UninstallSolutionAsync', { SolutionUniqueName: name });
      const job = await solutionImportJob({ store: sim.store }, AsyncOperationId);
      assert.equal(job.statuscode, 30, job.message);
    },
    restart: async () => {
      await sim.close();
      await start();
    },
  };
}
const masking = (diagnostics) => diagnostics.filter((item) => /MASKING/.test(item.code));

test('the path of a link names its rule', () => {
  assert.deepEqual(classifySolutionPath(RULE_FILE), {
    kind: 'inventory',
    component: 'maskingrule',
    componentName: 'x_Digits',
  });
  assert.deepEqual(classifySolutionPath(LINK_FILE), {
    kind: 'inventory',
    component: 'attributemaskingrule',
    componentName: 'x_box_text',
  });
  const [link] = inventoryEntry(LINK_FILE, {
    text: LINK,
    component: 'attributemaskingrule',
    componentName: 'x_box_text',
  });
  assert.deepEqual([link.name, link.entity, link.attribute, link.rule], ['x_box_text', 'x_box', 'x_text', 'x_Digits']);
});

for (const [form, source] of [
  ['an unpacked folder', { ...FOLDER, ...MASKING }],
  [
    'a ZIP',
    solutionZip('Contoso', {
      'customizations.xml': `<ImportExportXml><Entities>${TABLE}</Entities></ImportExportXml>`,
      ...MASKING,
    }),
  ],
])
  test(`a column masked in ${form} reads masked, and an export keeps the files where they are`, async (t) => {
    const { call, text, diagnostics, solutionRoots, restart } = await organization(t, { Contoso: source });
    assert.equal(await text(), 'AB-**');
    assert.deepEqual(masking((await scanSolutionSources(solutionRoots)).diagnostics), []);
    assert.deepEqual(masking(await diagnostics()), []);
    const [ruleRow] = (await call('GET', 'maskingrules')).value;
    assert.partialDeepStrictEqual(ruleRow, {
      ...{ name: 'x_Digits', displayname: 'Digits', description: 'Hides digits' },
      ...{ regularexpression: '[0-9]', maskedcharacter: '*' },
    });
    const [linkRow] = (await call('GET', 'attributemaskingrules')).value;
    assert.partialDeepStrictEqual(linkRow, {
      ...{ uniquename: 'x_box_text', entityname: 'x_box', attributelogicalname: 'x_text' },
      _maskingruleid_value: ruleRow.maskingruleid,
    });
    const exportedFiles = async () => {
      const { ExportSolutionFile } = await call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: false });
      return readSolutionAssetEntries(Buffer.from(ExportSolutionFile, 'base64'))
        .map(({ name }) => name)
        .filter((name) => /masking/i.test(name))
        .sort();
    };
    assert.deepEqual(await exportedFiles(), [LINK_FILE, RULE_FILE].sort());
    await call('DELETE', `attributemaskingrules(${linkRow.attributemaskingruleid})`, undefined, 204);
    assert.deepEqual(await exportedFiles(), [RULE_FILE]);
    assert.equal(await text(), 'AB-12');
    // The source still has the link: the next start masks the column again.
    await restart();
    assert.equal(await text(), 'AB-**');
  });

// @test-kind contract: the masking rules of an imported Solution follow the layers that roles and column security profiles have here
test('ImportSolution masks the column, a changed rule stays, and the uninstall takes the rule away', async (t) => {
  const { call, text, importZip, uninstall } = await organization(t, { Contoso: FOLDER });
  assert.equal(await text(), 'AB-12');
  await importZip(solutionZip('ContosoMasks', MASKING, 1));
  assert.equal(await text(), 'AB-**');
  await importZip(solutionZip('ContosoMasks', { ...MASKING, [RULE_FILE]: rule('[A-Z]') }, 1));
  assert.equal(await text(), '**-12');
  const [{ maskingruleid }] = (await call('GET', 'maskingrules?$select=maskingruleid')).value;
  await call('PATCH', `maskingrules(${maskingruleid})`, { regularexpression: '.' }, 204);
  await importZip(solutionZip('ContosoMasks', MASKING, 1));
  assert.equal(await text(), '*****');
  await uninstall('ContosoMasks');
  assert.deepEqual((await call('GET', 'maskingrules')).value, []);
  assert.deepEqual((await call('GET', 'attributemaskingrules')).value, []);
});

// @test-kind security: Paqvilo's own safeguard. A link whose rule is not known hides the column and never shows its clear value
test('a link outside the folder of its rule loads, is named with the right folder, and its column reads null', async (t) => {
  const old = { [RULE_FILE]: rule(), [OLD_LINK_FILE]: LINK };
  const { text, solutionRoots, importZip } = await organization(t, { Contoso: { ...FOLDER, ...old } });
  assert.equal(await text(), null);
  const isFolder = (item) => item.code === 'SOLUTION_MASKING_RULE_FOLDER';
  const [finding, ...more] = (await scanSolutionSources(solutionRoots)).diagnostics.filter(isFolder);
  assert.deepEqual([finding.severity, finding.name, more], ['warning', 'x_box_text', []]);
  assert.match(finding.message, /maskingrules\/<name of the rule>\/attributemaskingrules\/x_box_text\//);
  assert.match(finding.message, /x_box\.x_text reads null/);
  let stdout = '';
  await runMirageCommand(['inspect', '--runtime', 'dataverse-api', '--solution-root', solutionRoots[0]], {
    cwd: path.dirname(solutionRoots[0]),
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: () => {} },
  });
  assert.equal(JSON.parse(stdout).diagnostics.some(isFolder), true);
  // The link in the folder of its rule masks the column again, and a later one without a rule does not undo that.
  await importZip(solutionZip('ContosoMasks', MASKING));
  assert.equal(await text(), 'AB-**');
  await importZip(solutionZip('ContosoOld', old));
  assert.equal(await text(), 'AB-**');
});

// @test-kind security: Paqvilo's own safeguard. A link whose rule file is missing or unreadable hides the column
test('a link without a readable rule hides its column, and a link that names no column is an error', async (t) => {
  for (const files of [{ [LINK_FILE]: LINK }, { [RULE_FILE]: '<maskingrule name="x_Digits" />', [LINK_FILE]: LINK }]) {
    const { text } = await organization(t, { Contoso: { ...FOLDER, ...files } });
    assert.equal(await text(), null);
  }
  const { solutionRoots } = await organization(t, {
    Contoso: { ...FOLDER, [RULE_FILE]: rule(), [LINK_FILE]: '<attributemaskingrule uniquename="x_box_text" />' },
  });
  const { diagnostics } = await scanSolutionSources(solutionRoots);
  assert.deepEqual(
    diagnostics
      .filter((item) => item.code === 'SOLUTION_MASKING_RULE_UNREADABLE')
      .map((item) => [item.severity, item.name]),
    [['error', 'x_box_text']],
  );
});

// @test-kind contract: two Solutions that hold one rule both keep their links, and an incomplete later file replaces no complete one
test('the links of every layer count, and an incomplete rule or link replaces no complete one', () => {
  const record = (layer, file, text) =>
    inventoryEntry(file, { text, ...classifySolutionPath(file) }).map((item) => ({ ...item, layer, solution: 'x' }));
  const second = LINK.replaceAll('x_box_text', 'x_box_name').replaceAll('x_text', 'x_name');
  const { maskingRules, maskingRuleLinks } = securityDefinitions([
    ...record(0, RULE_FILE, rule()),
    ...record(0, LINK_FILE, LINK),
    ...record(1, RULE_FILE, '<maskingrule name="x_Digits" />'),
    ...record(1, OLD_LINK_FILE, LINK),
    ...record(1, LINK_FILE.replace('x_box_text', 'x_box_name'), second),
  ]);
  assert.deepEqual(
    maskingRules.map((item) => [item.name, item.regularExpression]),
    [['x_Digits', '[0-9]']],
  );
  assert.deepEqual(
    maskingRuleLinks.map((item) => [item.name, item.attribute, item.rule]),
    [
      ['x_box_text', 'x_text', 'x_Digits'],
      ['x_box_name', 'x_name', 'x_Digits'],
    ],
  );
});
