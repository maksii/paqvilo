// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs each): an export names the type by <plugintypeexportkey>, which is the type's id; an inner <plugintypeid> wins over the key; without a type the call answers 200
// The main operation of a custom API that comes from Solution files: which plug-in type its <plugintypeid> element names,
// across layers, reloads, an export and an import, and what a reference that nothing answers gives. Invented names only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSimulator } from '../api.mjs';
import { bootstrapReport, resolveReportInputs } from '../bootstrap-report.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { clrSolution } from './support/clr-solution.mjs';
import { clientCredentialsCall } from './support/web-api.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { whenJobSettled } from '../lib/dataverse-async.mjs';
import { parseSolutionXml } from '../lib/solution-xml.mjs';
import { zipOf } from '../lib/zip-writer.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const APP = '22222222-2222-4222-8222-222222222229';
const ECHO = '33333333-3333-4333-8333-333333333331';
const KEYED = '33333333-3333-4333-8333-333333333332';
const MISSING = '33333333-3333-4333-8333-33333333333f';
const UNKNOWN = 'CUSTOM_API_PLUGIN_TYPE_UNKNOWN';

const manifest = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>`;
const byId = (id) => `<plugintypeid><plugintypeid>${id}</plugintypeid></plugintypeid>`;
const byBoth = (key, id) =>
  `<plugintypeid><plugintypeexportkey>${key}</plugintypeexportkey><plugintypeid>${id}</plugintypeid></plugintypeid>`;
const byKey = (key) => `<plugintypeid><plugintypeexportkey>${key}</plugintypeexportkey></plugintypeid>`;
const customApi = (name, reference) => ({
  [`customapis/${name}/customapi.xml`]: `<customapi uniquename="${name}"><allowedcustomprocessingsteptype>0</allowedcustomprocessingsteptype><bindingtype>0</bindingtype><isfunction>0</isfunction><isprivate>0</isprivate><name>${name}</name>${reference}</customapi>`,
  [`customapis/${name}/customapiresponseproperties/Text/customapiresponseproperty.xml`]: `<customapiresponseproperty uniquename="Text"><name>${name}.Text</name><type>10</type></customapiresponseproperty>`,
});
// As an export writes it: the key does not stand in the assembly XML.
const pluginType = (id, name) =>
  `<PluginType AssemblyQualifiedName="${name}, Contoso, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null" PluginTypeId="${id}" Name="${name}"><FriendlyName /></PluginType>`;
const assembly = (...types) => ({
  'PluginAssemblies/Contoso/Contoso.dll.data.xml': `<PluginAssembly PluginAssemblyId="{22222222-2222-4222-8222-222222222222}"><Name>Contoso</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes>${types.join('')}</PluginTypes></PluginAssembly>`,
});
const TYPES = assembly(pluginType(ECHO, 'Contoso.Echo'), pluginType(KEYED, 'Contoso.Keyed'));
const PACK = `export default { id: 'contoso', name: 'Contoso', description: 'Invented handlers', matches: () => true,
  pluginTypes: {
    'Contoso.Echo': () => ({ outputs: { Text: 'echo' } }),
    'Contoso.Keyed': () => ({ outputs: { Text: 'keyed' } }),
  },
  customApis: { x_Handled: () => ({ outputs: { Text: 'handled' } }) },
  presets: () => ({ types: { name: 'Types', description: 'Invented plug-in type',
    tables: { plugintype: [{ plugintypeid: '${MISSING}', typename: 'Contoso.Echo', name: 'Contoso.Echo' }] } } }) };\n`;

/** An answer with its body read: `{ status, text, json }`. */
async function answered(response) {
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : null };
}

async function project(t, solutions) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'customapi-plugin-type-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  const write = async (files) => {
    for (const [name, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), text);
    }
  };
  await write({ 'pack.mjs': PACK });
  for (const [name, files] of Object.entries(solutions))
    await write(
      Object.fromEntries(
        Object.entries({ 'Other/Solution.xml': manifest(name), ...files }).map(([file, text]) => [
          `${name}/${file}`,
          text,
        ]),
      ),
    );
  return { dir, write, solutionRoots: Object.keys(solutions).map((name) => path.join(dir, name)) };
}

async function organization(t, solutions, options = {}) {
  const { dir, write, solutionRoots } = await project(t, solutions);
  const variable = `PAQVILO_API_TYPE_${process.pid}_${randomUUID().replaceAll('-', '').toUpperCase()}`;
  process.env[variable] = 'invented';
  ownedFixture(t).add(() => {
    delete process.env[variable];
  });
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots,
    stateFile: path.join(dir, 'state/state.json'),
    port: 0,
    watch: false,
    dataPacks: [{ id: 'contoso', module: path.join(dir, 'pack.mjs') }],
    dataverse: {
      enabled: true,
      port: 0,
      applications: [
        { appId: APP, displayName: 'Invented', secretEnvironmentVariable: variable, roles: ['System Administrator'] },
      ],
    },
    ...options,
  });
  ownedFixture(t).add(() => sim.close());
  const send = await clientCredentialsCall(sim.dataverse, APP, 'invented');
  const call = (...request) => send(...request).then(answered);
  const run = async (name) => {
    const answer = await call('POST', name, {});
    return [answer.status, answer.json?.Text ?? answer.json?.error?.code ?? null];
  };
  const unknown = async () => {
    const { diagnostics } = await (await fetch(sim.url + '/_sim/api/diagnostics')).json();
    return diagnostics.filter((item) => item.code === UNKNOWN);
  };
  return { sim, dir, write, call, run, unknown };
}

/** The findings about unknown plug-in types that a command prints for these arguments. */
async function reported(cwd, ...args) {
  let stdout = '',
    stderr = '';
  const code = await runMirageCommand(args, {
    cwd,
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout).diagnostics.filter((item) => item.code === UNKNOWN);
}

test('every form of the reference runs the plug-in type of another Solution as the main operation', async (t) => {
  // The custom APIs layer before the Solution that registers the types.
  const { call, run, unknown } = await organization(t, {
    ContosoApis: {
      ...customApi('x_ById', byId(`{${ECHO.toUpperCase()}}`)),
      ...customApi('x_ByTypeKey', byKey(ECHO)),
      ...customApi('x_ByKey', byKey(KEYED)),
      ...customApi('x_ByText', `<plugintypeid>${KEYED}</plugintypeid>`),
      ...customApi('x_ByBoth', byBoth('no-such-key', KEYED)),
      ...customApi('x_None', '<plugintypeid />'),
      ...customApi('x_Absent', ''),
      // Deliberately unlike the platform, which binds an unrelated plug-in type.
      ...customApi('x_EmptyKey', byKey('')),
    },
    ContosoTypes: TYPES,
  });
  assert.deepEqual(await run('x_ById'), [200, 'echo']);
  assert.deepEqual(await run('x_ByTypeKey'), [200, 'echo']);
  assert.deepEqual(await run('x_ByKey'), [200, 'keyed']);
  assert.deepEqual(await run('x_ByText'), [200, 'keyed']);
  assert.deepEqual(await run('x_ByBoth'), [200, 'keyed']);
  for (const name of ['x_None', 'x_Absent', 'x_EmptyKey'])
    assert.deepEqual(await run(name), [200, null], `${name} names no plug-in type and answers its defaults`);
  assert.deepEqual(await unknown(), []);
  const rows = await call(
    'GET',
    "customapis?$select=uniquename,_plugintypeid_value&$filter=startswith(uniquename,'x_By')",
  );
  assert.equal(rows.status, 200, rows.text);
  assert.deepEqual(Object.fromEntries(rows.json.value.map((row) => [row.uniquename, row._plugintypeid_value])), {
    x_ById: ECHO,
    x_ByTypeKey: ECHO,
    x_ByKey: KEYED,
    x_ByText: KEYED,
    x_ByBoth: KEYED,
  });
});

// @test-kind contract: Paqvilo names a reference no source answers in inspect and in the running organization, and refuses the call instead of answering empty outputs
test('a reference to an unknown plug-in type is a finding, and the call is refused', async (t) => {
  const solutions = {
    Contoso: { ...TYPES, ...customApi('x_Lost', byKey(MISSING)), ...customApi('x_Echo', byId(ECHO)) },
    Named: customApi('x_BadKey', byKey('no-such-key')),
  };
  const { dir, run, unknown, write, sim } = await organization(t, solutions);
  assert.deepEqual(await run('x_Lost'), [501, '0x80040216']);
  const expected = {
    code: UNKNOWN,
    severity: 'warning',
    customApi: 'x_Lost',
    pluginTypeId: MISSING,
    sourceFile: path.join(dir, 'Contoso/customapis/x_Lost/customapi.xml'),
  };
  assert.deepEqual(await run('x_BadKey'), [501, '0x80040216']);
  const [found, named, ...more] = await unknown();
  assert.deepEqual([named.customApi, named.pluginTypeId, more], ['x_BadKey', 'no-such-key', []]);
  assert.partialDeepStrictEqual(found, expected);
  const standalone = ['--runtime', 'dataverse-api', '--solution-root', path.join(dir, 'Contoso')];
  assert.partialDeepStrictEqual(await reported(dir, 'inspect', ...standalone), [expected]);
  await write({
    'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Invented site',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  });
  const portal = ['--source', path.join(dir, 'portal'), '--solution-root', path.join(dir, 'Contoso')];
  assert.partialDeepStrictEqual(await reported(dir, 'inspect', ...portal), [expected]);
  const inputs = { source: path.join(dir, 'portal'), 'solution-root': [path.join(dir, 'Contoso')] };
  const report = await bootstrapReport(await resolveReportInputs(inputs), { noCache: true });
  assert.partialDeepStrictEqual(
    report.diagnostics.filter((item) => item.code === UNKNOWN),
    [expected],
  );
  // A corrected export clears the finding at the next reload; one that breaks the reference again brings it back.
  await write({
    'Contoso/customapis/x_Lost/customapi.xml': customApi('x_Lost', byId(KEYED))['customapis/x_Lost/customapi.xml'],
  });
  await sim.reload();
  assert.deepEqual(await run('x_Lost'), [200, 'keyed']);
  assert.deepEqual(
    (await unknown()).map((item) => item.customApi),
    ['x_BadKey'],
  );
  await write({
    'Contoso/PluginAssemblies/Contoso/Contoso.dll.data.xml': Object.values(
      assembly(pluginType(ECHO, 'Contoso.Echo')),
    )[0],
  });
  await sim.reload();
  assert.deepEqual(await run('x_Lost'), [501, '0x80040216']);
  assert.equal((await unknown()).length, 2);
});

// @test-kind contract: a plugintype row of the applied preset, or a customApis handler, answers the reference, so no finding asks for it
test('a data pack can supply the plug-in type or the operation that the export leaves out', async (t) => {
  const { dir, run, unknown } = await organization(
    t,
    { Contoso: { ...customApi('x_Lost', byId(MISSING)), ...customApi('x_Handled', byId(KEYED)) } },
    { preset: 'types' },
  );
  assert.deepEqual(await run('x_Lost'), [200, 'echo']);
  assert.deepEqual(await run('x_Handled'), [200, 'handled']);
  assert.deepEqual(await unknown(), []);
  await fs.writeFile(
    path.join(dir, 'contoso.project.yml'),
    `version: 2
runtime: { kind: dataverse-api }
solutions: [{ id: contoso, path: ./Contoso }]
dataPacks: [{ id: contoso, module: ./pack.mjs }]
preset: types
`,
  );
  assert.deepEqual(await reported(dir, 'inspect', '--project', 'contoso.project.yml'), []);
});

test('the last Solution that holds the custom API decides its plug-in type', async (t) => {
  const { run, unknown } = await organization(
    t,
    {
      Base: { ...TYPES, ...customApi('x_Echo', byId(MISSING)), ...customApi('x_ByKey', byKey(KEYED)) },
      Later: {
        ...assembly(pluginType(ECHO, 'Contoso.Echo'), pluginType(KEYED, 'Contoso.Keyed')),
        ...customApi('x_Echo', byId(KEYED)),
      },
    },
    { solutionOrder: 'explicit' },
  );
  assert.deepEqual(await run('x_Echo'), [200, 'keyed']);
  assert.deepEqual(await run('x_ByKey'), [200, 'keyed']);
  assert.deepEqual(await unknown(), []);
});

test('an exported Solution ZIP keeps the reference', async (t) => {
  const source = await organization(t, { Contoso: { ...TYPES, ...customApi('x_ByKey', byKey(KEYED)) } });
  const exported = await source.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: false });
  assert.equal(exported.status, 200, exported.text);
  const file = path.join(source.dir, 'Contoso.zip');
  await fs.writeFile(file, Buffer.from(exported.json.ExportSolutionFile, 'base64'));
  const again = await organization(t, { Empty: {} }, { solutionRoots: [file] });
  assert.deepEqual(await again.run('x_ByKey'), [200, 'keyed']);
  assert.deepEqual(await again.unknown(), []);
});

/** The base64 ZIP of a Solution `name` with component `files`; `missing` is the content of its MissingDependencies. */
const zipped = (name, files, missing = '') =>
  zipOf([
    {
      name: 'solution.xml',
      data: Buffer.from(
        `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><RootComponents /><MissingDependencies>${missing}</MissingDependencies></SolutionManifest></ImportExportXml>`,
      ),
    },
    { name: 'customizations.xml', data: Buffer.from('<ImportExportXml />') },
    ...Object.entries(files).map(([file, text]) => ({ name: file, data: Buffer.from(text) })),
  ]).toString('base64');
const importing = ({ call }, CustomizationFile, { message = 'ImportSolution', job = randomUUID() } = {}) =>
  call('POST', message, {
    CustomizationFile,
    OverwriteUnmanagedCustomizations: false,
    PublishWorkflows: false,
    ImportJobId: job,
  });
const requires = (id) =>
  `<Required type="90" schemaName="Contoso.Lost, Contoso" id="{${id}}" /><Dependent type="CustomAPI" displayName="x_Import" id.uniquename="x_Import" />`;
const unresolvable = (key) => `Lookup value <plugintypeexportkey>${key}</plugintypeexportkey> is not resolvable`;
const unavailable = `Solution manifest import: FAILURE: The following solution cannot be imported: ContosoImport. Some dependencies are missing. The missing dependencies are : <MissingDependencies canResolveAllMissingDependencies="False"><MissingDependency canResolveMissingDependency="False">${requires(MISSING)}</MissingDependency></MissingDependencies> , ProductUpdatesOnly : False`;
const missingType = `<MissingDependency>${requires(MISSING)}</MissingDependency>`;
const absent = `Entity 'PluginType' With Id = ${MISSING} Does Not Exist`;

// Reference, listed missing dependencies, status, code, asyncoperation.errorcode, text.
const REFUSED = [
  ['an unknown key', byKey(MISSING), '', 400, '0x80040216', -2147220970, unresolvable(MISSING)],
  ['a key that is no id', byKey('no-such-key'), '', 400, '0x80040216', -2147220970, unresolvable('no-such-key')],
  ['a type name as key', byKey('Contoso.Echo'), '', 400, '0x80040216', -2147220970, unresolvable('Contoso.Echo')],
  ['an unknown inner id', byId(MISSING), '', 404, '0x80040217', -2147220969, absent],
  ['a right key and an unknown inner id', byBoth(ECHO, MISSING), '', 404, '0x80040217', -2147220969, absent],
  ['a listed missing type by key', byKey(MISSING), missingType, 500, '0x80048033', -2147188685, unavailable],
  ['a listed missing type by inner id', byId(MISSING), missingType, 500, '0x80048033', -2147188685, unavailable],
];

// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs each): status, code and text of an import whose custom API names an unknown plug-in type, how the asynchronous job ends, and that nothing is left behind
test('an import whose custom API names an unknown plug-in type is refused and leaves nothing', async (t) => {
  const target = await organization(t, { Contoso: TYPES });
  const solutions = async () => {
    const rows = await target.call('GET', "solutions?$select=uniquename&$filter=uniquename eq 'ContosoImport'");
    return rows.json.value.length;
  };
  for (const [label, reference, missing, status, code, number, text] of REFUSED) {
    const file = zipped('ContosoImport', customApi('x_Import', reference), missing);
    const refused = await importing(target, file);
    assert.equal(refused.status, status, label);
    assert.deepEqual([refused.json.error.code, refused.json.error.message], [code, text], label);
    const job = randomUUID();
    const started = await importing(target, file, { message: 'ImportSolutionAsync', job });
    assert.equal(started.status, 200, started.text);
    assert.equal(started.json.ImportJobKey, job, label);
    const ended = await whenJobSettled(target.sim.store, started.json.AsyncOperationId);
    assert.deepEqual(
      [ended.statecode, ended.statuscode, ended.errorcode, ended.friendlymessage],
      [3, 31, number, text],
      label,
    );
    assert.ok(
      ended.message.startsWith(
        'Exception type: System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]\r\nMessage: ' +
          text,
      ),
      ended.message,
    );
    const { data } = (await target.call('GET', `importjobs(${job})?$select=data`)).json;
    const { attrs } = parseSolutionXml(data);
    assert.deepEqual(
      [attrs.processed, attrs.errorcode, attrs.succeeded, attrs.status],
      ['true', String(number), 'failure', text],
      label,
    );
    assert.equal(await solutions(), 0, label);
  }
});

// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs each): the references an import accepts, the type being in the organization or in the ZIP
test('an import accepts every reference the platform accepts', async (t) => {
  const target = await organization(t, { Contoso: TYPES });
  const accepted = {
    Key: byKey(ECHO),
    InnerId: byId(ECHO),
    Both: byBoth(MISSING, ECHO),
    Text: `<plugintypeid>${ECHO}</plugintypeid>`,
    Empty: '<plugintypeid />',
    None: '',
    // The platform accepts an empty key too and binds an unrelated type; here it names none.
    EmptyKey: byKey(''),
  };
  for (const [name, reference] of Object.entries(accepted)) {
    const answer = await importing(target, zipped(name, customApi('x_Import', reference)));
    assert.equal(answer.status, 204, `${name} ${answer.text}`);
  }
  // A listed type that is there is no missing one.
  const listed = `<MissingDependency>${requires(ECHO)}</MissingDependency>`;
  assert.equal((await importing(target, zipped('Listed', customApi('x_Import', byKey(ECHO)), listed))).status, 204);
  const own = await organization(t, { Empty: {} });
  const lone = zipped('Later', customApi('x_Later', byKey(ECHO)));
  assert.equal((await importing(own, lone)).status, 400);
  assert.equal((await importing(own, zipped('Own', { ...TYPES, ...customApi('x_Import', byKey(ECHO)) }))).status, 204);
  assert.equal((await importing(own, lone)).status, 204, 'an earlier import holds the type');
});

// @test-kind contract: a ZIP does not list the plug-in types of a plug-in package, so Paqvilo does not call them missing
test('an import that brings a plug-in package is not refused for a type the ZIP does not list', async (t) => {
  const target = await organization(t, { Empty: {} });
  const packaged = { 'pluginpackages/x_Contoso/pluginpackage.xml': '<pluginpackage uniquename="x_Contoso" />' };
  const file = zipped('ContosoImport', { ...packaged, ...customApi('x_Import', byKey(ECHO)) });
  const answer = await importing(target, file);
  assert.equal(answer.status, 204, answer.text);
});

// @test-kind contract: ImportSolution keeps custom APIs, assemblies and steps as Solution content and registers none of them (mirage/docs/dataverse-api.md)
test('ImportSolution registers no custom API', async (t) => {
  const source = await organization(t, { Contoso: { ...TYPES, ...customApi('x_ByKey', byKey(KEYED)) } });
  const exported = await source.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: false });
  const target = await organization(t, { Empty: {} });
  const imported = await importing(target, exported.json.ExportSolutionFile);
  assert.equal(imported.status, 204, imported.text);
  const rows = await target.call('GET', "customapis?$select=uniquename&$filter=uniquename eq 'x_ByKey'");
  assert.deepEqual(rows.json.value, []);
  assert.equal((await target.run('x_ByKey'))[0], 404);
});

// @test-kind observation: recorded on a hosted environment (2026-12-23): plugintypes.plugintypeexportkey equals plugintypeid; a value sent on create is ignored, a PATCH answers 204 and changes nothing
test('the export key of a plug-in type is its id, whatever a write sends', async (t) => {
  const packed = await organization(t, { Empty: {} }, { preset: 'types' });
  const supplied = await packed.call('GET', `plugintypes(${MISSING})?$select=plugintypeexportkey`);
  assert.equal(supplied.json.plugintypeexportkey, MISSING);
  const { call } = await organization(t, { Contoso: TYPES });
  const keyOf = async (id) =>
    (await call('GET', `plugintypes(${id})?$select=plugintypeexportkey`)).json.plugintypeexportkey;
  assert.equal(await keyOf(ECHO), ECHO);
  const created = await call('POST', 'plugintypes', {
    plugintypeid: MISSING,
    typename: 'Contoso.Made',
    name: 'Contoso.Made',
    friendlyname: 'Contoso.Made',
    plugintypeexportkey: 'chosen-key',
    'pluginassemblyid@odata.bind': '/pluginassemblies(22222222-2222-4222-8222-222222222222)',
  });
  assert.equal(created.status, 204, created.text);
  assert.equal(await keyOf(MISSING), MISSING);
  for (const id of [MISSING, ECHO]) {
    const patched = await call('PATCH', `plugintypes(${id})`, { plugintypeexportkey: 'other-key' });
    assert.equal(patched.status, 204, patched.text);
    assert.equal(await keyOf(id), id);
  }
});

test('the exported assembly runs as the main operation in both forms', { skip: CLR_SKIP }, async (t) => {
  const type = 'd5200000-0000-4000-8000-000000000010';
  const files = { ...customApi('x_ById', byId(type)), ...customApi('x_ByKey', byKey(type)) };
  const { call } = await clrSolution(t, {
    source: `public sealed class Echo : Step {
      protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
        ctx.OutputParameters["Text"] = "from " + ctx.MessageName;
      }
    }`,
    types: ['Echo'],
    steps: [],
    files: Object.fromEntries(Object.entries(files).map(([name, text]) => ['solution/' + name, text])),
  });
  for (const name of ['x_ById', 'x_ByKey']) {
    const answer = await answered(await call('POST', name, {}));
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.json.Text, 'from ' + name);
  }
});
