// @test-kind observation: recorded on a hosted environment (2026-12-23, two exports that agree, one unmanaged and one managed, each as the ZIP and unpacked): the link of a masking rule lies in the folder of its rule and does not name the rule; solution.xml and customizations.xml name neither
// The masking rules of a Solution: read from a folder, a ZIP and ImportSolution, applied to reads, kept in an export.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { solutionImportJob, zipOf } from '../lib/dataverse-solutions.mjs';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { childText, descendants, parseSolutionXml } from '../lib/solution-xml.mjs';
import { classifySolutionPath, scanSolutionSources } from '../lib/solution-schema.mjs';
import { inventoryEntry, securityDefinitions } from '../lib/solution-inventory.mjs';
import { importSolutionSecurity, uuidV5 } from '../lib/dataverse-security.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { clientCredentialsCall } from './support/web-api.mjs';

const APP = '55555555-5555-4555-8555-555555555555';
const ROW = '77777777-7777-4777-8777-000000000001';
const attribute = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type>${extra}</attribute>`;
const TABLE = `<Entity><Name>xx_box</Name><EntityInfo><entity Name="xx_box"><EntitySetName>xx_boxes</EntitySetName><attributes>${[
  attribute('xx_boxid', 'primarykey'),
  attribute('xx_name', 'nvarchar'),
  attribute('xx_text', 'nvarchar', '<IsSecured>1</IsSecured>'),
].join('')}</attributes></entity></EntityInfo></Entity>`;
const manifest = (name, managed) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>${managed}</Managed><Publisher><UniqueName>invented</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher><RootComponents /><MissingDependencies /></SolutionManifest></ImportExportXml>`;
const RULE_FILE = 'maskingrules/x_Digits/maskingrule.xml';
const LINK_FILE = 'maskingrules/x_Digits/attributemaskingrules/xx_box_text/attributemaskingrule.xml';
const OLD_LINK_FILE = 'attributemaskingrules/xx_box_text/attributemaskingrule.xml';
const rule = (expression = '[0-9]') => `<maskingrule name="x_Digits">
  <createdby>{${APP}}</createdby>
  <description default="Hides digits"><label description="Hides digits" languagecode="1033" /></description>
  <displayname default="Digits"><label description="Digits" languagecode="1033" /></displayname>
  <iscustomizable>1</iscustomizable>
  <maskedcharacter>*</maskedcharacter>
  <modifiedby>{${APP}}</modifiedby>
  <regularexpression>${expression}</regularexpression>
</maskingrule>`;
const LINK = `<attributemaskingrule uniquename="xx_box_text">
  <attributelogicalname>xx_text</attributelogicalname>
  <entityname>xx_box</entityname>
  <iscustomizable>1</iscustomizable>
</attributemaskingrule>`;
const MASKING = { [RULE_FILE]: rule(), [LINK_FILE]: LINK };
const FOLDER = { 'Entities/xx_box/Entity.xml': TABLE, 'Other/Customizations.xml': '<ImportExportXml />' };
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
      for (const [file, text] of Object.entries({
        ...(files['solutions/Contoso/solution.yml'] ? {} : { 'Other/Solution.xml': manifest(name, 0) }),
        ...files,
      })) {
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
  const call = async (method, route, body, status = 200, headers = {}) => {
    const answer = await send(method, route, body, headers);
    const text = await answer.text();
    assert.equal(answer.status, status, `${method} ${route}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  await call('POST', 'xx_boxes', { xx_boxid: ROW, xx_name: 'A', xx_text: 'AB-12' }, 204);
  return {
    call,
    solutionRoots,
    text: async () => (await call('GET', `xx_boxes(${ROW})?$select=xx_text`)).xx_text,
    /** The files of an export of `name`: file name to text. */
    exported: async (name) => {
      const { ExportSolutionFile } = await call('POST', 'ExportSolution', { SolutionName: name, Managed: false });
      const zip = Buffer.from(ExportSolutionFile, 'base64');
      return {
        zip,
        files: Object.fromEntries(readSolutionAssetEntries(zip).map(({ name, data }) => [name, data.toString('utf8')])),
      };
    },
    diagnostics: async () => (await (await fetch(`${sim.url}/_sim/api/diagnostics`)).json()).diagnostics,
    importZip: (zip, OverwriteUnmanagedCustomizations = false) =>
      call(
        'POST',
        'ImportSolution',
        {
          CustomizationFile: zip.toString('base64'),
          OverwriteUnmanagedCustomizations,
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
    componentName: 'xx_box_text',
  });
  const [link] = inventoryEntry(LINK_FILE, {
    text: LINK,
    component: 'attributemaskingrule',
    componentName: 'xx_box_text',
  });
  assert.deepEqual(
    [link.name, link.entity, link.attribute, link.rule],
    ['xx_box_text', 'xx_box', 'xx_text', 'x_Digits'],
  );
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
      ...{ uniquename: 'xx_box_text', entityname: 'xx_box', attributelogicalname: 'xx_text' },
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
  assert.deepEqual([finding.severity, finding.name, more], ['warning', 'xx_box_text', []]);
  assert.match(finding.message, /maskingrules\/<name of the rule>\/attributemaskingrules\/xx_box_text\//);
  assert.match(finding.message, /xx_box\.xx_text reads null/);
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
    Contoso: { ...FOLDER, [RULE_FILE]: rule(), [LINK_FILE]: '<attributemaskingrule uniquename="xx_box_text" />' },
  });
  const { diagnostics } = await scanSolutionSources(solutionRoots);
  assert.deepEqual(
    diagnostics
      .filter((item) => item.code === 'SOLUTION_MASKING_RULE_UNREADABLE')
      .map((item) => [item.severity, item.name]),
    [['error', 'xx_box_text']],
  );
});

// @test-kind contract: two Solutions that hold one rule both keep their links, and an incomplete later file replaces no complete one
test('the links of every layer count, and an incomplete rule or link replaces no complete one', () => {
  const record = (layer, file, text) =>
    inventoryEntry(file, { text, ...classifySolutionPath(file) }).map((item) => ({ ...item, layer, solution: 'x' }));
  const second = LINK.replaceAll('xx_box_text', 'xx_box_name').replaceAll('xx_text', 'xx_name');
  const { maskingRules, maskingRuleLinks } = securityDefinitions([
    ...record(0, RULE_FILE, rule()),
    ...record(0, LINK_FILE, LINK),
    ...record(1, RULE_FILE, '<maskingrule name="x_Digits" />'),
    ...record(1, OLD_LINK_FILE, LINK),
    ...record(1, LINK_FILE.replace('xx_box_text', 'xx_box_name'), second),
  ]);
  assert.deepEqual(
    maskingRules.map((item) => [item.name, item.regularExpression]),
    [['x_Digits', '[0-9]']],
  );
  assert.deepEqual(
    maskingRuleLinks.map((item) => [item.name, item.attribute, item.rule]),
    [
      ['xx_box_text', 'xx_text', 'x_Digits'],
      ['xx_box_name', 'xx_name', 'x_Digits'],
    ],
  );
});

const IN_CONTOSO = { 'mscrm.solutionuniquename': 'Contoso' };
const maskingFiles = (files) => Object.keys(files).filter((name) => /masking/i.test(name));
const elementsOf = (text) => parseSolutionXml(text).children.map((node) => node.name);
const RULE = '77777777-7777-4777-8777-0000000000a1';
const NEW_RULE = {
  ...{ maskingruleid: RULE, name: 'x_All', displayname: 'All', description: 'Hides all' },
  ...{ regularexpression: '.', maskedcharacter: '*' },
};
const NEW_LINK = {
  ...{ uniquename: 'xx_box_name', entityname: 'xx_box', attributelogicalname: 'xx_name' },
  'MaskingRuleId@odata.bind': `/maskingrules(${RULE})`,
};

// The recorded rule and links were created with this solution header; the files are the ones of the two exports.
test('an export writes a rule and a link that the Web API added to the Solution, in the recorded layout', async (t) => {
  const { call, exported } = await organization(t, { Contoso: FOLDER });
  await call('POST', 'maskingrules', NEW_RULE, 204, IN_CONTOSO);
  await call('POST', 'attributemaskingrules', NEW_LINK, 204, IN_CONTOSO);
  const { files } = await exported('Contoso');
  const [ruleFile, linkFile] = [
    'maskingrules/x_All/maskingrule.xml',
    'maskingrules/x_All/attributemaskingrules/xx_box_name/attributemaskingrule.xml',
  ];
  assert.deepEqual(maskingFiles(files).sort(), [ruleFile, linkFile].sort());
  assert.deepEqual(elementsOf(files[ruleFile]).sort(), elementsOf(rule()).sort());
  assert.deepEqual(elementsOf(files[linkFile]).sort(), elementsOf(LINK).sort());
  assert.match(files[ruleFile], /<maskingrule name="x_All">/);
  assert.match(files[ruleFile], /<displayname default="All"><label description="All" languagecode="1033">/);
  assert.match(files[linkFile], /<attributemaskingrule uniquename="xx_box_name">/);
  assert.doesNotMatch(files['solution.xml'] + files['customizations.xml'], /masking/i);
});

// @test-kind contract: an export writes the present state of a component, so that its import into another organization masks the same columns
test('a changed, renamed or moved rule or link is exported as it is now, and the import masks the same', async (t) => {
  const { call, text, exported, restart } = await organization(t, { Contoso: { ...FOLDER, ...MASKING } });
  assert.equal((await exported('Contoso')).files[RULE_FILE], rule(), 'an unchanged file keeps its text');
  const [{ maskingruleid }] = (await call('GET', 'maskingrules?$select=maskingruleid')).value;
  const change = { regularexpression: '[A-Z]', maskedcharacter: '#', displayname: 'Letters' };
  await call('PATCH', `maskingrules(${maskingruleid})`, change, 204);
  await call('POST', 'maskingrules', { ...NEW_RULE, name: 'x_Outside' }, 204);
  await restart();
  const { zip, files } = await exported('Contoso');
  assert.deepEqual(maskingFiles(files).sort(), [LINK_FILE, RULE_FILE].sort(), 'a rule outside the Solution stays out');
  assert.match(files[RULE_FILE], /<regularexpression>\[A-Z\]</);
  assert.match(files[RULE_FILE], /<displayname default="Letters"><label description="Letters" languagecode="1033">/);
  assert.equal(await text(), '##-12');
  const target = await organization(t, { Fabrikam: FOLDER });
  await target.importZip(zip);
  assert.equal(await target.text(), '##-12');

  const [{ attributemaskingruleid }] = (await call('GET', 'attributemaskingrules')).value;
  await call('PATCH', `maskingrules(${maskingruleid})`, { name: 'x_Letters' }, 204);
  assert.deepEqual(
    maskingFiles((await exported('Contoso')).files).sort(),
    [LINK_FILE, RULE_FILE].map((name) => name.replace('x_Digits', 'x_Letters')).sort(),
  );
  const toOther = { 'MaskingRuleId@odata.bind': `/maskingrules(${RULE})` };
  await call('PATCH', `attributemaskingrules(${attributemaskingruleid})`, toOther, 204);
  // An update that names the Solution adds the rule to it.
  await call('PATCH', `maskingrules(${RULE})`, { description: 'All of it' }, 204, IN_CONTOSO);
  const moved = await exported('Contoso');
  assert.deepEqual(
    maskingFiles(moved.files).sort(),
    [
      'maskingrules/x_Letters/maskingrule.xml',
      'maskingrules/x_Outside/maskingrule.xml',
      'maskingrules/x_Outside/attributemaskingrules/xx_box_text/attributemaskingrule.xml',
    ].sort(),
  );
  await target.importZip(moved.zip);
  assert.equal(await target.text(), '*****');
});

// @test-kind contract: a link outside the folder of its rule keeps its file until its row names a rule
test('an export keeps a link without a rule where it is and moves it once it has one', async (t) => {
  const old = { [RULE_FILE]: rule(), [OLD_LINK_FILE]: LINK };
  const { call, exported } = await organization(t, { Contoso: { ...FOLDER, ...old } });
  assert.deepEqual(maskingFiles((await exported('Contoso')).files).sort(), [OLD_LINK_FILE, RULE_FILE].sort());
  const [{ attributemaskingruleid }] = (await call('GET', 'attributemaskingrules')).value;
  const [{ maskingruleid }] = (await call('GET', 'maskingrules')).value;
  const bind = { 'MaskingRuleId@odata.bind': `/maskingrules(${maskingruleid})` };
  await call('PATCH', `attributemaskingrules(${attributemaskingruleid})`, bind, 204);
  assert.deepEqual(maskingFiles((await exported('Contoso')).files).sort(), [LINK_FILE, RULE_FILE].sort());
});

// @test-kind contract: the roll-up of a patch keeps the components of the patch, the masking rules too
test('a rule added to a patch is in the Solution after the roll-up', async (t) => {
  const { call, exported } = await organization(t, { Contoso: FOLDER });
  await call('POST', 'CloneAsPatch', {
    ...{ ParentSolutionUniqueName: 'Contoso', DisplayName: 'Patch', VersionNumber: '1.0.1.0' },
  });
  const [patch] = (await call('GET', "solutions?$filter=friendlyname eq 'Patch'")).value;
  await call('POST', 'maskingrules', NEW_RULE, 204, { 'mscrm.solutionuniquename': patch.uniquename });
  await call('POST', 'CloneAsSolution', {
    ...{ ParentSolutionUniqueName: 'Contoso', DisplayName: 'Contoso', VersionNumber: '1.1.0.0' },
  });
  assert.deepEqual(maskingFiles((await exported('Contoso')).files), ['maskingrules/x_All/maskingrule.xml']);
});

const ROLE = '77777777-7777-4777-8777-0000000000b1';
const PROFILE = '77777777-7777-4777-8777-0000000000b2';
const roleXml = (...grants) =>
  `<Role id="{${ROLE}}" name="x Clerk"><RolePrivileges>${grants
    .map(([name, level]) => `<RolePrivilege name="${name}" level="${level}" />`)
    .join('')}</RolePrivileges></Role>`;
const PROFILE_XML = `<FieldSecurityProfiles><FieldSecurityProfile name="x Readers" fieldsecurityprofileid="{${PROFILE}}"><FieldPermissions><FieldPermission><EntityName>xx_box</EntityName><AttributeName>xx_text</AttributeName><CanRead>4</CanRead><CanUpdate>4</CanUpdate><CanCreate>0</CanCreate><CanReadUnmasked>0</CanReadUnmasked></FieldPermission></FieldPermissions></FieldSecurityProfile></FieldSecurityProfiles>`;
const SECURITY = {
  'Roles/x Clerk.xml': roleXml(
    ['prvReadxx_box', 'Global'],
    ['prvWritexx_box', 'Global'],
    ['prvDeletexx_box', 'Global'],
    ['prvReadxx_unknown', 'Global'],
  ),
  'Other/FieldSecurityProfiles.xml': PROFILE_XML,
};
/** The privileges and permissions that the customizations of an export give. */
const securityOf = (files) => {
  const root = parseSolutionXml(files['customizations.xml']);
  const grants = (role) =>
    descendants(role, 'RolePrivilege')
      .map(({ attrs }) => `${attrs.name.toLowerCase()} ${attrs.level}`)
      .sort();
  const permissions = (profile) =>
    descendants(profile, 'FieldPermission').map((node) =>
      ['AttributeName', 'CanRead', 'CanUpdate', 'CanCreate', 'CanReadUnmasked'].map((name) => childText(node, name)),
    );
  return {
    roles: Object.fromEntries(descendants(root, 'Role').map((role) => [role.attrs.name, grants(role)])),
    profiles: Object.fromEntries(
      descendants(root, 'FieldSecurityProfile').map((profile) => [profile.attrs.name, permissions(profile)]),
    ),
  };
};

// @test-kind contract: an export writes the present privileges and permissions, so that its import into another organization gives the same access
test('changed and added roles and column security profiles are exported as they are now', async (t) => {
  const { call, exported } = await organization(t, { Contoso: { ...FOLDER, ...SECURITY } });
  const before = securityOf((await exported('Contoso')).files);
  const unknown = 'prvreadxx_unknown Global';
  assert.deepEqual(before.roles, {
    'x Clerk': ['prvdeletexx_box Global', unknown, 'prvreadxx_box Global', 'prvwritexx_box Global'].sort(),
  });
  assert.deepEqual(before.profiles, { 'x Readers': [['xx_text', '4', '4', '0', '0']] });

  const privilege = async (name) =>
    (await call('GET', `privileges?$select=privilegeid&$filter=name eq '${name}'`)).value[0].privilegeid;
  const [unit] = (await call('GET', 'businessunits?$select=businessunitid')).value;
  const grant = async (name, Depth) => ({
    ...{ PrivilegeId: await privilege(name), Depth, BusinessUnitId: unit.businessunitid },
  });
  const action = (id, name) => `roles(${id})/Microsoft.Dynamics.CRM.${name}`;
  const lowered = { Privileges: [await grant('prvReadxx_box', 'Basic'), await grant('prvCreatexx_box', 'Local')] };
  await call('POST', action(ROLE, 'AddPrivilegesRole'), lowered, 204);
  const removed = { Privilege: { privilegeid: await privilege('prvDeletexx_box') } };
  await call('POST', action(ROLE, 'RemovePrivilegeRole'), removed, 204);
  const [permission] = (await call('GET', 'fieldpermissions?$select=fieldpermissionid')).value;
  await call('PATCH', `fieldpermissions(${permission.fieldpermissionid})`, { canupdate: 0 }, 204);

  const roleid = '77777777-7777-4777-8777-0000000000b3';
  const newRole = { roleid, name: 'x Reader', 'businessunitid@odata.bind': `/businessunits(${unit.businessunitid})` };
  await call('POST', 'roles', newRole, 204, IN_CONTOSO);
  await call(
    'POST',
    action(roleid, 'ReplacePrivilegesRole'),
    { Privileges: [await grant('prvReadxx_box', 'Deep')] },
    204,
  );
  const fieldsecurityprofileid = '77777777-7777-4777-8777-0000000000b4';
  await call('POST', 'fieldsecurityprofiles', { fieldsecurityprofileid, name: 'x Writers' }, 204);
  await call('POST', 'AddSolutionComponent', {
    ...{ ComponentId: fieldsecurityprofileid, ComponentType: 70, SolutionUniqueName: 'Contoso' },
    AddRequiredComponents: false,
  });
  const auditor = '77777777-7777-4777-8777-0000000000b5';
  await call('POST', 'roles', { ...newRole, roleid: auditor, name: 'x Auditor' }, 204);
  const audits = { Privileges: [await grant('prvReadxx_box', 'Global')] };
  await call('POST', action(auditor, 'ReplacePrivilegesRole'), audits, 204, IN_CONTOSO);
  const allowed = {
    ...{ entityname: 'xx_box', attributelogicalname: 'xx_text', canread: 4, cancreate: 4, canupdate: 4 },
    'fieldsecurityprofileid@odata.bind': `/fieldsecurityprofiles(${fieldsecurityprofileid})`,
  };
  await call('POST', 'fieldpermissions', allowed, 204);

  const { zip, files } = await exported('Contoso');
  const after = securityOf(files);
  assert.deepEqual(after.roles, {
    'x Clerk': ['prvcreatexx_box Local', unknown, 'prvreadxx_box Basic', 'prvwritexx_box Global'].sort(),
    'x Auditor': withSharePoint(['prvreadxx_box Global']),
    'x Reader': withSharePoint(['prvreadxx_box Deep']),
  });
  assert.deepEqual(after.profiles, {
    'x Readers': [['xx_text', '4', '0', '0', '0']],
    'x Writers': [['xx_text', '4', '4', '4', '0']],
  });
  assert.match(files['solution.xml'], new RegExp(`<RootComponent type="20" id="{${roleid}}"`));
  assert.match(files['solution.xml'], new RegExp(`<RootComponent type="70" id="{${fieldsecurityprofileid}}"`));

  const target = await organization(t, { Fabrikam: FOLDER });
  await target.importZip(zip);
  const again = securityOf((await target.exported('Contoso')).files);
  assert.deepEqual(again, { ...after, roles: { ...after.roles, 'x Clerk': withSharePoint(after.roles['x Clerk']) } });
  const held = async (id) =>
    (await target.call('GET', `RetrieveRolePrivilegesRole(RoleId=${id})`)).RolePrivileges.map(
      ({ PrivilegeName, Depth }) => `${PrivilegeName.toLowerCase()} ${Depth}`,
    ).sort();
  const clerk = ['prvcreatexx_box Local', 'prvreadxx_box Basic', 'prvwritexx_box Global'];
  assert.deepEqual([await held(ROLE), await held(roleid)], [withSharePoint(clerk), after.roles['x Reader']]);

  // A deleted role or profile of the source is in no part of the export.
  await call('DELETE', `roles(${ROLE})`, undefined, 204);
  await call('DELETE', `fieldsecurityprofiles(${PROFILE})`, undefined, 204);
  const left = securityOf((await exported('Contoso')).files);
  assert.deepEqual(
    [Object.keys(left.roles).sort(), Object.keys(left.profiles)],
    [['x Auditor', 'x Reader'], ['x Writers']],
  );
});

const YAML_MANIFEST = 'solutions/Contoso/solution.yml';
// The YAML form of Entities/xx_box and of the two masking files. No recording shows the masking files of a YAML repository.
const YAML_REPOSITORY = {
  [YAML_MANIFEST]:
    'SolutionManifest:\n  UniqueName: Contoso\n  Version: 1.0.0.0\n  Managed: 0\n  Publisher:\n    UniqueName: invented\n    CustomizationPrefix: xx\n',
  'Entities/xx_box/Entity.xml': TABLE,
  'maskingrules/x_Digits/maskingrule.yml':
    "maskingrule:\n  '@name': x_Digits\n  displayname:\n    '@default': Digits\n    label:\n      '@description': Digits\n      '@languagecode': '1033'\n  maskedcharacter: '*'\n  regularexpression: '[0-9]'\n",
  'maskingrules/x_Digits/attributemaskingrules/xx_box_text/attributemaskingrule.yml':
    "attributemaskingrule:\n  '@uniquename': xx_box_text\n  attributelogicalname: xx_text\n  entityname: xx_box\n",
};
// @test-kind contract: the masking files of a YAML repository, in the folders of the recorded XML layout, import and export like the XML ones
test('a column masked in a YAML repository reads masked, and an export writes the present rule as XML', async (t) => {
  const { call, text, exported, solutionRoots } = await organization(t, { Contoso: YAML_REPOSITORY });
  assert.equal(await text(), 'AB-**');
  assert.deepEqual(masking((await scanSolutionSources(solutionRoots)).diagnostics), []);
  const [row] = (await call('GET', 'maskingrules')).value;
  assert.deepEqual([row.name, row.displayname, row.regularexpression], ['x_Digits', 'Digits', '[0-9]']);
  await call('PATCH', `maskingrules(${row.maskingruleid})`, { regularexpression: '[A-Z]' }, 204);
  const { zip, files } = await exported('Contoso');
  assert.deepEqual(maskingFiles(files).sort(), [LINK_FILE, RULE_FILE].sort());
  assert.match(files[RULE_FILE], /<regularexpression>\[A-Z\]</);
  const target = await organization(t, { Fabrikam: FOLDER });
  await target.importZip(zip);
  assert.equal(await target.text(), '**-12');
});

// The same Solution with a role that gives team privileges only, and with descriptions.
const PROPERTIES = {
  'Roles/x Clerk.xml': SECURITY['Roles/x Clerk.xml'].replace('<Role ', '<Role isinherited="0" description="Clerks" '),
  'Other/FieldSecurityProfiles.xml': PROFILE_XML.replace(
    '<FieldPermissions>',
    '<Description>Readers</Description><FieldPermissions>',
  ),
};
const stateOf = async ({ call }) => {
  const role = await call('GET', `roles(${ROLE})?$select=name,description,isinherited`);
  const profile = await call('GET', `fieldsecurityprofiles(${PROFILE})?$select=name,description`);
  const { RolePrivileges } = await call('GET', `RetrieveRolePrivilegesRole(RoleId=${ROLE})`);
  const permissions = (await call('GET', 'fieldpermissions')).value.map((row) => [
    row.attributelogicalname,
    row.canread,
    row.canupdate,
  ]);
  return {
    role: [role.name, role.description, role.isinherited],
    profile: [profile.name, profile.description],
    grants: RolePrivileges.map((item) => `${item.PrivilegeName.toLowerCase()} ${item.Depth}`).sort(),
    permissions,
  };
};
const GRANTS = ['prvdeletexx_box Global', 'prvreadxx_box Global', 'prvwritexx_box Global'];
const SHAREPOINT = [
  ...['prvCreateSharePointData', 'prvReadSharePointData', 'prvWriteSharePointData'],
  'prvReadSharePointDocument',
];
/** Grants of a role together with the four that a new role has and that an import puts into a role (recorded 2026-12-24, two runs). */
const withSharePoint = (grants) => [...grants, ...SHAREPOINT.map((name) => `${name.toLowerCase()} Global`)].sort();
const removeBoth = async ({ call }) => {
  await call('DELETE', `roles(${ROLE})`, undefined, 204);
  await call('DELETE', `fieldsecurityprofiles(${PROFILE})`, undefined, 204);
};
const toolsZip = (files = PROPERTIES) =>
  solutionZip('Tools', {
    'customizations.xml': `<ImportExportXml><Roles>${files['Roles/x Clerk.xml']}</Roles>${files['Other/FieldSecurityProfiles.xml']}</ImportExportXml>`,
    'solution.xml': manifest('Tools', 0).replace(
      '<RootComponents />',
      `<RootComponents><RootComponent type="20" id="{${ROLE}}" behavior="0" /><RootComponent type="70" id="{${PROFILE}}" behavior="0" /></RootComponents>`,
    ),
  });

// @test-kind contract: the guide's rule of a deleted component of a Solution (Solution roles and profiles): it comes back whole at the next start and with the next import
test('a deleted role or profile comes back with everything it gives, at a start and with an import', async (t) => {
  const whole = {
    ...{ role: ['x Clerk', 'Clerks', 0], profile: ['x Readers', 'Readers'] },
    ...{ grants: GRANTS, permissions: [['xx_text', 4, 4]] },
  };
  const source = await organization(t, { Contoso: { ...FOLDER, ...PROPERTIES } });
  const before = securityOf((await source.exported('Contoso')).files);
  await removeBoth(source);
  await source.restart();
  assert.deepEqual(await stateOf(source), whole);
  assert.deepEqual(securityOf((await source.exported('Contoso')).files), before);

  const target = await organization(t, { Contoso: FOLDER });
  await target.importZip(toolsZip());
  await removeBoth(target);
  await target.importZip(toolsZip());
  assert.deepEqual(await stateOf(target), { ...whole, grants: withSharePoint(GRANTS) });
  assert.deepEqual(securityOf((await target.exported('Tools')).files), {
    ...before,
    roles: { 'x Clerk': withSharePoint(before.roles['x Clerk']) },
  });
});

// @test-kind contract: Learn "Security Role (Role) table reference": isinherited is 0 (team privileges only) or 1, the default; a source that states it is read, and an export does not hold it (recorded 2026-12-24, two runs)
test('isinherited and the descriptions of roles and profiles are read, exported and imported', async (t) => {
  const source = await organization(t, { Contoso: { ...FOLDER, ...PROPERTIES } });
  const imported = await stateOf(source);
  assert.deepEqual(
    [imported.role, imported.profile],
    [
      ['x Clerk', 'Clerks', 0],
      ['x Readers', 'Readers'],
    ],
  );
  await source.call('PATCH', `roles(${ROLE})`, { isinherited: 1, description: 'New & old' }, 204);
  await source.call('PATCH', `fieldsecurityprofiles(${PROFILE})`, { description: null }, 204);
  const { zip, files } = await source.exported('Contoso');
  assert.doesNotMatch(files['customizations.xml'], /isinherited/i);
  const target = await organization(t, { Fabrikam: FOLDER });
  await target.importZip(zip);
  const copy = await stateOf(target);
  assert.deepEqual(
    [copy.role, copy.profile],
    [
      ['x Clerk', 'New & old', 1],
      ['x Readers', null],
    ],
  );
  assert.deepEqual(copy.grants, withSharePoint(imported.grants));

  // A file that states neither gives the default, and an export of the unchanged role adds nothing to it.
  const plain = await organization(t, { Contoso: { ...FOLDER, ...SECURITY } });
  const { role, profile } = await stateOf(plain);
  assert.deepEqual(
    [role, profile],
    [
      ['x Clerk', null, 1],
      ['x Readers', null],
    ],
  );
  assert.doesNotMatch((await plain.exported('Contoso')).files['customizations.xml'], /isinherited|description/i);
  await plain.call('PATCH', `roles(${ROLE})`, { isinherited: 0 }, 204);
  assert.doesNotMatch((await plain.exported('Contoso')).files['customizations.xml'], /isinherited/i);
});

// @test-kind contract: the guide's rule of a changed component of a Solution (Solution roles and profiles): it stays as it is at the next start
test('changed names and labels of rules, roles and profiles stay at the next start', async (t) => {
  const org = await organization(t, { Contoso: { ...FOLDER, ...MASKING, ...PROPERTIES } });
  const { call } = org;
  const [rule] = (await call('GET', 'maskingrules')).value;
  const read = async () => {
    const { value } = await call('GET', 'maskingrules?$select=name,displayname,description');
    const { role, profile } = await stateOf(org);
    return { rules: value.map((row) => [row.name, row.displayname, row.description]), role, profile };
  };
  // Labels alone, without a change of what the rule, role or profile does.
  await call('PATCH', `maskingrules(${rule.maskingruleid})`, { displayname: 'All digits', description: null }, 204);
  await call('PATCH', `roles(${ROLE})`, { description: 'Changed' }, 204);
  await call('PATCH', `fieldsecurityprofiles(${PROFILE})`, { description: 'Changed' }, 204);
  await org.restart();
  const labels = { rules: [['x_Digits', 'All digits', null]], role: ['x Clerk', 'Changed', 0] };
  assert.deepEqual(await read(), { ...labels, profile: ['x Readers', 'Changed'] });
  await call('PATCH', `maskingrules(${rule.maskingruleid})`, { name: 'x_Numbers' }, 204);
  await call('PATCH', `roles(${ROLE})`, { name: 'x Officer' }, 204);
  await call('PATCH', `fieldsecurityprofiles(${PROFILE})`, { name: 'x Watchers' }, 204);
  await org.restart();
  assert.deepEqual(await read(), {
    rules: [['x_Numbers', 'All digits', null]],
    ...{ role: ['x Officer', 'Changed', 0], profile: ['x Watchers', 'Changed'] },
  });
  assert.equal(await org.text(), 'AB-**');
  const { files } = await org.exported('Contoso');
  assert.deepEqual(Object.keys(securityOf(files).roles), ['x Officer']);
});

// @test-kind contract: the guide keeps state files across versions, and a state file of 1.0.0 marks an imported role or profile with its grants alone and a rule with its expression and character
test('a state file with the older marks takes a new definition and keeps what a person changed', async (t) => {
  const org = '77777777-7777-4777-8777-0000000000c1';
  const definition = (extra = {}) => ({
    fieldSecurityProfiles: [{ id: PROFILE, name: 'x Readers', permissions: [], ...extra }],
    securityRoles: [{ id: ROLE, name: 'x Clerk', privileges: [], ...extra }],
    maskingRules: [{ name: 'x_Digits', regularExpression: '[0-9]', maskedCharacter: '*', ...extra }],
  });
  const older = async (change = () => {}) => {
    const store = await new DataStore().init();
    t.after(() => store.close());
    store.state.dataverse ??= {};
    store.state.tables.businessunit = [{ businessunitid: uuidV5(org, 'businessunit:root'), name: 'Contoso' }];
    importSolutionSecurity(store, org, definition());
    for (const record of Object.values(store.state.dataverse.managedLayers))
      record.applied = record.kind === 'maskingrule' ? JSON.stringify(['[0-9]', '*']) : '';
    Object.assign(store.state.tables.role[0], { isinherited: undefined, description: undefined });
    change(store.state.tables);
    importSolutionSecurity(store, org, definition({ description: 'New' }));
    const { role, fieldsecurityprofile, maskingrule } = store.state.tables;
    return [
      role[0].description ?? null,
      role[0].isinherited,
      fieldsecurityprofile[0].description,
      maskingrule[0].description,
    ];
  };
  assert.deepEqual(await older(), ['New', 1, 'New', 'New']);
  assert.deepEqual(await older(({ role }) => Object.assign(role[0], { isinherited: 0 })), [null, 0, 'New', 'New']);
});

// @test-kind contract: an export writes the present labels of a rule, so that its import into another organization gives the same rule
test('an emptied label of a masking rule is exported empty', async (t) => {
  const { call, exported } = await organization(t, { Contoso: { ...FOLDER, ...MASKING } });
  const [{ maskingruleid }] = (await call('GET', 'maskingrules')).value;
  await call('PATCH', `maskingrules(${maskingruleid})`, { description: null }, 204);
  const { zip, files } = await exported('Contoso');
  assert.doesNotMatch(files[RULE_FILE], /Hides digits/);
  const target = await organization(t, { Fabrikam: FOLDER });
  await target.importZip(zip);
  const [copy] = (await target.call('GET', 'maskingrules')).value;
  assert.deepEqual([copy.displayname, copy.description], ['Digits', null]);
});

// The same role and profile as files of a YAML repository, and as the files that an unpacked role has.
const YAML_SECURITY = {
  ...YAML_REPOSITORY,
  'roles/x Clerk.yml': `Role:\n  '@id': '{${ROLE}}'\n  '@name': x Clerk\n  RolePrivileges:\n    RolePrivilege:\n      - '@name': prvReadxx_box\n        '@level': Global\n`,
  'fieldsecurityprofiles/x Readers.yml': `FieldSecurityProfile:\n  '@fieldsecurityprofileid': '{${PROFILE}}'\n  '@name': x Readers\n  FieldPermissions:\n    FieldPermission:\n      - '@entityname': xx_box\n        '@attributelogicalname': xx_text\n        '@canread': '4'\n        '@cancreate': '0'\n        '@canupdate': '0'\n`,
};
const fileNames = (files) => Object.keys(files).filter((name) => /^(?:roles|fieldsecurityprofiles)\//i.test(name));
// @test-kind contract: the role and profile files of a YAML repository, and the role files of an archive, export as customizations.xml holds them, in their present state
test('changed and deleted roles and profiles of files of their own are exported as they are now', async (t) => {
  const change = async ({ call }) => {
    const [write] = (await call('GET', "privileges?$filter=name eq 'prvWritexx_box'")).value;
    const [unit] = (await call('GET', 'businessunits?$select=businessunitid')).value;
    const Privileges = [{ PrivilegeId: write.privilegeid, Depth: 'Deep', BusinessUnitId: unit.businessunitid }];
    await call('POST', `roles(${ROLE})/Microsoft.Dynamics.CRM.AddPrivilegesRole`, { Privileges }, 204);
  };
  const grants = { 'x Clerk': ['prvreadxx_box Global', 'prvwritexx_box Deep'] };
  // A folder in the XML layout may hold the same files.
  const mixed = await organization(t, { Contoso: { ...YAML_SECURITY, ...FOLDER, [YAML_MANIFEST]: '' } });
  const kept = (await mixed.exported('Contoso')).files;
  assert.deepEqual([fileNames(kept), Object.keys(securityOf(kept).roles)], [[], ['x Clerk']]);
  assert.deepEqual(maskingFiles(kept).sort(), [LINK_FILE, RULE_FILE].sort());
  const source = await organization(t, { Contoso: YAML_SECURITY });
  await change(source);
  const [permission] = (await source.call('GET', 'fieldpermissions')).value;
  await source.call('PATCH', `fieldpermissions(${permission.fieldpermissionid})`, { canupdate: 4 }, 204);
  const { zip, files } = await source.exported('Contoso');
  assert.deepEqual(fileNames(files), []);
  assert.deepEqual(securityOf(files).roles, grants);
  const target = await organization(t, { Fabrikam: FOLDER });
  await target.importZip(zip);
  const copy = await stateOf(target);
  assert.deepEqual(copy.grants, withSharePoint(grants['x Clerk']));
  assert.deepEqual(copy.permissions, [['xx_text', 4, 4]]);
  await removeBoth(source);
  assert.deepEqual(securityOf((await source.exported('Contoso')).files), { roles: {}, profiles: {} });

  const other = await organization(t, { Fabrikam: FOLDER });
  await other.importZip(solutionZip('Tools', { 'Roles/x Clerk.xml': roleXml(['prvReadxx_box', 'Global']) }));
  await change(other);
  const again = (await other.exported('Tools')).files;
  assert.deepEqual([fileNames(again), securityOf(again).roles], [[], { 'x Clerk': withSharePoint(grants['x Clerk']) }]);
});

// @test-kind contract: Learn "Solution Component" (componenttype 20 and 70) and "RemoveSolutionComponent": an imported role or profile is a component of its Solution until it is removed from it
test('an imported role and profile are components of their Solution, and leave its export once removed', async (t) => {
  const { call, exported, importZip } = await organization(t, { Contoso: FOLDER });
  await importZip(toolsZip());
  const [tools] = (await call('GET', "solutions?$filter=uniquename eq 'Tools'")).value;
  const members = async () =>
    (await call('GET', `solutioncomponents?$filter=_solutionid_value eq ${tools.solutionid}`)).value
      .map((row) => `${row.componenttype} ${row.objectid}`)
      .sort();
  assert.deepEqual(await members(), [`20 ${ROLE}`, `70 ${PROFILE}`]);
  const component = (ComponentType, solutioncomponentid) => ({
    SolutionComponent: { '@odata.type': 'Microsoft.Dynamics.CRM.solutioncomponent', solutioncomponentid },
    ...{ ComponentType, SolutionUniqueName: 'Tools' },
  });
  await call('POST', 'RemoveSolutionComponent', component(20, ROLE));
  const rootsOf = (files) =>
    [...files['solution.xml'].matchAll(/<RootComponent type="(\d+)"/g)].map(([, type]) => type);
  const { files } = await exported('Tools');
  assert.deepEqual([rootsOf(files), Object.keys(securityOf(files).roles)], [['70'], []]);
  assert.deepEqual(Object.keys(securityOf(files).profiles), ['x Readers']);
  // The role itself stays, and comes back into the Solution with the next import.
  assert.deepEqual((await call('GET', `roles(${ROLE})?$select=name`)).name, 'x Clerk');
  await importZip(toolsZip());
  assert.deepEqual(await members(), [`20 ${ROLE}`, `70 ${PROFILE}`]);
  const again = (await exported('Tools')).files;
  assert.deepEqual([rootsOf(again).sort(), Object.keys(securityOf(again).roles)], [['20', '70'], ['x Clerk']]);
});

// @test-kind contract: Learn "Solution Component" (componenttype 20 and 70) and "RemoveSolutionComponent": a role or profile of a Solution source is a component of its Solution, as an imported one is, until it is removed from it or from the source
test('a role and profile of a Solution folder are components of each Solution that has them, and stay out once removed', async (t) => {
  const org = await organization(t, { Contoso: { ...FOLDER, ...SECURITY }, Tools: { ...FOLDER, ...SECURITY } });
  const { call, exported, restart, solutionRoots } = org;
  const members = async (name) => {
    const [solution] = (await call('GET', `solutions?$filter=uniquename eq '${name}'`)).value;
    return (await call('GET', `solutioncomponents?$filter=_solutionid_value eq ${solution.solutionid}`)).value
      .filter((row) => row.componenttype !== 1)
      .map((row) => `${row.componenttype} ${row.objectid}`)
      .sort();
  };
  const both = [`20 ${ROLE}`, `70 ${PROFILE}`];
  assert.deepEqual([await members('Contoso'), await members('Tools')], [both, both]);
  // The manifest names neither, and the export of an unchanged source does not either.
  const manifestOf = async (name) => (await exported(name)).files['solution.xml'];
  assert.doesNotMatch(await manifestOf('Contoso'), /<RootComponent type="(?:20|70)"/);

  await call('POST', 'RemoveSolutionComponent', {
    SolutionComponent: { '@odata.type': 'Microsoft.Dynamics.CRM.solutioncomponent', solutioncomponentid: ROLE },
    ...{ ComponentType: 20, SolutionUniqueName: 'Contoso' },
  });
  const namesOf = async (name) => {
    const { roles, profiles } = securityOf((await exported(name)).files);
    return [...Object.keys(roles), ...Object.keys(profiles)];
  };
  const removed = async () => {
    assert.deepEqual([await members('Contoso'), await members('Tools')], [[`70 ${PROFILE}`], both]);
    assert.deepEqual([await namesOf('Contoso'), await namesOf('Tools')], [['x Readers'], ['x Clerk', 'x Readers']]);
  };
  await removed();
  await restart();
  await removed();
  assert.equal((await call('GET', `roles(${ROLE})?$select=name`)).name, 'x Clerk');

  // What a source no longer has leaves its Solution at the next start.
  await fs.rm(path.join(solutionRoots[1], 'Other/FieldSecurityProfiles.xml'));
  await restart();
  assert.deepEqual([await members('Contoso'), await members('Tools')], [[`70 ${PROFILE}`], [`20 ${ROLE}`]]);
});

/** What an export writes of the role `id`: each element with its attributes, text and children. */
const roleTree = (files, id) => {
  const tree = ({ name, attrs, text, children }) => [name, attrs, text.trim(), children.map(tree)];
  const roles = descendants(parseSolutionXml(files['customizations.xml']), 'Role');
  return tree(roles.find(({ attrs }) => attrs.id === `{${id}}`));
};
const privilegeOf = async ({ call }, name, Depth) => {
  const [row] = (await call('GET', `privileges?$select=privilegeid&$filter=name eq '${name}'`)).value;
  const [unit] = (await call('GET', 'businessunits?$select=businessunitid')).value;
  return { PrivilegeId: row.privilegeid, Depth, BusinessUnitId: unit.businessunitid };
};
const onRole = ({ call }, name, body) => call('POST', `roles(${ROLE})/Microsoft.Dynamics.CRM.${name}`, body, 204);

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): a role in customizations.xml has IsCustomizable, IsAutoAssigned, a Description only where it has one, and its privileges by name; isinherited is in no part of the ZIP, for 0 and for 1
test('an export writes a role in the recorded layout and reports the inheritance it cannot hold', async (t) => {
  const org = await organization(t, { Contoso: { ...FOLDER, ...SECURITY } });
  const { call, exported } = org;
  const inherited = async () =>
    (await org.diagnostics()).filter(({ code }) => code === 'SOLUTION_ROLE_INHERITANCE_NOT_EXPORTED');
  const layout = (description, grants) => [
    'Role',
    { id: `{${ROLE}}`, name: 'x Clerk' },
    '',
    [
      ['IsCustomizable', {}, '1', []],
      ['IsAutoAssigned', {}, '0', []],
      ...(description ? [['Description', {}, description, []]] : []),
      ['RolePrivileges', {}, '', grants.map(([name, level]) => ['RolePrivilege', { name, level }, '', []])],
    ],
  ];
  const all = [
    ['prvDeletexx_box', 'Global'],
    ['prvReadxx_box', 'Global'],
    ['prvReadxx_unknown', 'Global'],
    ['prvWritexx_box', 'Global'],
  ];
  assert.deepEqual(roleTree((await exported('Contoso')).files, ROLE), layout(null, all));
  assert.deepEqual(await inherited(), []);

  await call('PATCH', `roles(${ROLE})`, { description: 'Clerks', isinherited: 0 }, 204);
  await onRole(org, 'AddPrivilegesRole', { Privileges: [await privilegeOf(org, 'prvReadxx_box', 'Basic')] });
  const { files } = await exported('Contoso');
  assert.deepEqual(
    roleTree(files, ROLE),
    layout(
      'Clerks',
      all.map(([name, level]) => [name, name === 'prvReadxx_box' ? 'Basic' : level]),
    ),
  );
  assert.deepEqual(
    (await inherited()).map(({ role, severity }) => [role, severity]),
    [['x Clerk', 'warning']],
  );
  await call('PATCH', `roles(${ROLE})`, { description: null }, 204);
  assert.equal(
    descendants(parseSolutionXml((await exported('Contoso')).files['customizations.xml']), 'Description').length,
    0,
  );
});

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): ReplacePrivilegesRole leaves the four privileges for SharePoint on a role, all Global, and RemovePrivilegeRole takes them out
test('ReplacePrivilegesRole keeps the privileges for SharePoint, and RemovePrivilegeRole takes them out', async (t) => {
  const org = await organization(t, { Contoso: { ...FOLDER, ...SECURITY } });
  const grants = async () => (await stateOf(org)).grants;
  const Privileges = [];
  for (const name of SHAREPOINT) Privileges.push(await privilegeOf(org, name, 'Global'));
  await onRole(org, 'AddPrivilegesRole', { Privileges });
  const four = SHAREPOINT.map((name) => `${name.toLowerCase()} Global`);
  const own = 'prvcreatexx_box Local';
  await onRole(org, 'ReplacePrivilegesRole', { Privileges: [await privilegeOf(org, 'prvCreatexx_box', 'Local')] });
  assert.deepEqual(await grants(), [...four, own].sort());
  for (const { PrivilegeId: privilegeid } of Privileges)
    await onRole(org, 'RemovePrivilegeRole', { Privilege: { privilegeid } });
  assert.deepEqual(await grants(), [own]);
});

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs, an unmanaged solution): the ZIP replaces the privileges and the description it holds, whatever a person changed, and leaves isinherited and a description it does not hold; both values of OverwriteUnmanagedCustomizations do the same
for (const overwrite of [false, true])
  test(`an import puts a changed role back to its ZIP, with OverwriteUnmanagedCustomizations ${overwrite}`, async (t) => {
    const org = await organization(t, { Contoso: FOLDER });
    const { call, importZip } = org;
    const withText = {
      ...SECURITY,
      'Roles/x Clerk.xml': PROPERTIES['Roles/x Clerk.xml'].replace(' isinherited="0"', ''),
    };
    const role = async () => {
      const state = await stateOf(org);
      return [...state.role, ...state.grants];
    };
    await importZip(toolsZip(withText), overwrite);
    assert.deepEqual(await role(), ['x Clerk', 'Clerks', 1, ...withSharePoint(GRANTS)]);

    await call('PATCH', `roles(${ROLE})`, { description: 'Changed', isinherited: 0 }, 204);
    const { PrivilegeId: privilegeid } = await privilegeOf(org, 'prvDeletexx_box', 'Global');
    await onRole(org, 'RemovePrivilegeRole', { Privilege: { privilegeid } });
    const Privileges = [
      await privilegeOf(org, 'prvReadxx_box', 'Basic'),
      await privilegeOf(org, 'prvCreatexx_box', 'Local'),
    ];
    await onRole(org, 'AddPrivilegesRole', { Privileges });
    await importZip(toolsZip(withText), overwrite);
    assert.deepEqual(await role(), ['x Clerk', 'Clerks', 0, ...withSharePoint(GRANTS)]);

    // A ZIP without a description leaves the one that is there.
    await call('PATCH', `roles(${ROLE})`, { description: 'Added' }, 204);
    await importZip(toolsZip(SECURITY), overwrite);
    assert.deepEqual(await role(), ['x Clerk', 'Added', 0, ...withSharePoint(GRANTS)]);

    // A deleted role is made again with its id, and without the inheritance it had.
    await call('DELETE', `roles(${ROLE})`, undefined, 204);
    await importZip(toolsZip(withText), overwrite);
    assert.deepEqual(await role(), ['x Clerk', 'Clerks', 1, ...withSharePoint(GRANTS)]);
  });

// @test-kind contract: the guide's rule of the privileges for SharePoint (Solution roles and profiles): an import puts the four into a role (recorded 2026-12-24, two runs), and a start is no import
test('a start adds no privileges to a role of a source folder, and keeps the four that an import put there', async (t) => {
  const org = await organization(t, { Contoso: { ...FOLDER, ...SECURITY } });
  const { importZip, restart } = org;
  const grants = async () => (await stateOf(org)).grants;
  assert.deepEqual(await grants(), GRANTS);
  await restart();
  assert.deepEqual(await grants(), GRANTS);
  await importZip(toolsZip(SECURITY));
  assert.deepEqual(await grants(), withSharePoint(GRANTS));
  await restart();
  assert.deepEqual(await grants(), withSharePoint(GRANTS));

  // One that a person took out stays out at a start, and the next import puts it back.
  const { PrivilegeId: privilegeid } = await privilegeOf(org, 'prvReadSharePointDocument', 'Global');
  await onRole(org, 'RemovePrivilegeRole', { Privilege: { privilegeid } });
  await restart();
  assert.equal((await grants()).includes('prvreadsharepointdocument Global'), false);
  await importZip(toolsZip(SECURITY));
  assert.deepEqual(await grants(), withSharePoint(GRANTS));
});

// @test-kind contract: the guide's rule of a changed role (Solution roles and profiles): a start keeps what a person changed, an import replaces what its ZIP names. The name was not tried on a hosted environment
test('a start keeps a changed role of a source folder, and an import takes back what its ZIP names', async (t) => {
  const org = await organization(t, { Contoso: { ...FOLDER, ...SECURITY } });
  const { call, importZip, restart } = org;
  await call('PATCH', `roles(${ROLE})`, { name: 'x Officer', description: 'Added', isinherited: 0 }, 204);
  await restart();
  assert.deepEqual((await stateOf(org)).role, ['x Officer', 'Added', 0]);
  await importZip(toolsZip(SECURITY));
  assert.deepEqual((await stateOf(org)).role, ['x Clerk', 'Added', 0]);
  // The values that the import left are still a change of a person at the next start.
  await restart();
  assert.deepEqual((await stateOf(org)).role, ['x Clerk', 'Added', 0]);
  // A ZIP that states isinherited, as an earlier Mirage export does, sets it.
  await importZip(
    toolsZip({ ...SECURITY, 'Roles/x Clerk.xml': PROPERTIES['Roles/x Clerk.xml'].replace('"0"', '"1"') }),
  );
  assert.deepEqual((await stateOf(org)).role, ['x Clerk', 'Clerks', 1]);
});
