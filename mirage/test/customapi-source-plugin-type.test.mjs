// @test-kind compatibility: Learn "Create a custom API with solution files": customapi.xml names its plug-in type by a nested <plugintypeexportkey> or <plugintypeid>, and an empty <plugintypeid /> names none
// The main operation of a custom API that comes from Solution files: which plug-in type its <plugintypeid> element names,
// across layers, reloads and an export, and what a reference that no Solution answers gives. Invented names only.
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
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const APP = '22222222-2222-4222-8222-222222222229';
const ECHO = '33333333-3333-4333-8333-333333333331';
const KEYED = '33333333-3333-4333-8333-333333333332';
const KEY = '33333333-3333-4333-8333-33333333333a';
const MISSING = '33333333-3333-4333-8333-33333333333f';
const UNKNOWN = 'CUSTOM_API_PLUGIN_TYPE_UNKNOWN';

const manifest = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>`;
const byId = (id) => `<plugintypeid><plugintypeid>${id}</plugintypeid></plugintypeid>`;
const byKey = (key) => `<plugintypeid><plugintypeexportkey>${key}</plugintypeexportkey></plugintypeid>`;
const customApi = (name, reference) => ({
  [`customapis/${name}/customapi.xml`]: `<customapi uniquename="${name}"><allowedcustomprocessingsteptype>0</allowedcustomprocessingsteptype><bindingtype>0</bindingtype><isfunction>0</isfunction><isprivate>0</isprivate><name>${name}</name>${reference}</customapi>`,
  [`customapis/${name}/customapiresponseproperties/Text/customapiresponseproperty.xml`]: `<customapiresponseproperty uniquename="Text"><name>${name}.Text</name><type>10</type></customapiresponseproperty>`,
});
const pluginType = (id, name, key) =>
  `<PluginType PluginTypeId="{${id}}"><TypeName>${name}</TypeName>${key ? `<PluginTypeExportKey>${key}</PluginTypeExportKey>` : ''}</PluginType>`;
const assembly = (...types) => ({
  'PluginAssemblies/Contoso/Contoso.dll.data.xml': `<PluginAssembly PluginAssemblyId="{22222222-2222-4222-8222-222222222222}"><Name>Contoso</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes>${types.join('')}</PluginTypes></PluginAssembly>`,
});
const TYPES = assembly(pluginType(ECHO, 'Contoso.Echo'), pluginType(KEYED, 'Contoso.Keyed', KEY));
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

test('both forms of the reference run the plug-in type of another Solution as the main operation', async (t) => {
  // The custom APIs layer before the Solution that registers the types.
  const { call, run, unknown } = await organization(t, {
    ContosoApis: {
      ...customApi('x_ById', byId(`{${ECHO.toUpperCase()}}`)),
      ...customApi('x_ByTypeKey', byKey(ECHO)),
      ...customApi('x_ByKey', byKey(KEY)),
      ...customApi('x_None', '<plugintypeid />'),
    },
    ContosoTypes: TYPES,
  });
  assert.deepEqual(await run('x_ById'), [200, 'echo']);
  assert.deepEqual(await run('x_ByTypeKey'), [200, 'echo']);
  assert.deepEqual(await run('x_ByKey'), [200, 'keyed']);
  assert.deepEqual(await run('x_None'), [200, null], 'a custom API that names no plug-in type answers its defaults');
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
  });
});

// @test-kind contract: Paqvilo names a reference no source answers in inspect and in the running organization, and refuses the call instead of answering empty outputs
test('a reference to an unknown plug-in type is a finding, and the call is refused', async (t) => {
  const solutions = {
    Contoso: { ...TYPES, ...customApi('x_Lost', byKey(MISSING)), ...customApi('x_Echo', byId(ECHO)) },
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
  const [found, ...more] = await unknown();
  assert.deepEqual(more, []);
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
  assert.deepEqual(await unknown(), []);
  await write({
    'Contoso/PluginAssemblies/Contoso/Contoso.dll.data.xml': Object.values(
      assembly(pluginType(ECHO, 'Contoso.Echo')),
    )[0],
  });
  await sim.reload();
  assert.deepEqual(await run('x_Lost'), [501, '0x80040216']);
  assert.equal((await unknown()).length, 1);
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

test('the last Solution that holds the custom API decides its plug-in type, and a later layer keeps the export key', async (t) => {
  const { run, unknown } = await organization(
    t,
    {
      Base: { ...TYPES, ...customApi('x_Echo', byId(MISSING)), ...customApi('x_ByKey', byKey(KEY)) },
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
  const source = await organization(t, { Contoso: { ...TYPES, ...customApi('x_ByKey', byKey(KEY)) } });
  const exported = await source.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: false });
  assert.equal(exported.status, 200, exported.text);
  const file = path.join(source.dir, 'Contoso.zip');
  await fs.writeFile(file, Buffer.from(exported.json.ExportSolutionFile, 'base64'));
  const again = await organization(t, { Empty: {} }, { solutionRoots: [file] });
  assert.deepEqual(await again.run('x_ByKey'), [200, 'keyed']);
  assert.deepEqual(await again.unknown(), []);
});

// @test-kind contract: ImportSolution keeps custom APIs, assemblies and steps as Solution content and registers none of them (mirage/docs/dataverse-api.md)
test('ImportSolution registers no custom API', async (t) => {
  const source = await organization(t, { Contoso: { ...TYPES, ...customApi('x_ByKey', byKey(MISSING)) } });
  const exported = await source.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: false });
  const target = await organization(t, { Empty: {} });
  const imported = await target.call('POST', 'ImportSolution', {
    CustomizationFile: exported.json.ExportSolutionFile,
    OverwriteUnmanagedCustomizations: false,
    PublishWorkflows: false,
    ImportJobId: randomUUID(),
  });
  assert.equal(imported.status, 204, imported.text);
  const rows = await target.call('GET', "customapis?$select=uniquename&$filter=uniquename eq 'x_ByKey'");
  assert.deepEqual(rows.json.value, []);
  assert.equal((await target.run('x_ByKey'))[0], 404);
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
