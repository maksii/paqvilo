// @test-kind contract: inspect, preflight and compare-profiles name each declared environment variable and connection reference that a configured profile leaves without a value, with what reads it (mirage/docs/deployment-profiles.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { hostedCli } from '../../test/helpers/cli-host.mjs';
import { entry, siteRecords } from './support/corrections-site.mjs';
import { correctedSolution, SOLUTION_ID } from './support/corrections-solution.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';

const setting = {
  kind: 'sitesetting',
  id: '0000000b-3333-4333-8333-333333333333',
  name: 'Orders/Region',
  fields: { source: 1, envvar_schema: 'x_Region' },
  texts: {},
};
const variables = (values) =>
  JSON.stringify({
    EnvironmentVariables: Object.entries(values).map(([SchemaName, Value]) => ({ SchemaName, Value })),
  });

async function commands(t, { files, mirage, entries = [] } = {}) {
  const site = await correctedSolution(t, { records: [...siteRecords(), setting], files });
  await site.writeCorrections(entries);
  await site.catalogue(mirage);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  const run = async (command, ...options) => {
    const args = ['mirage', command, '--config', 'paqvilo.config.yml', '--json', ...options];
    const { stdout, stderr } = await hostedCli(args, { cwd: site.root, env, signal: t.signal });
    assert.ok(stdout, stderr);
    const report = JSON.parse(stdout);
    return (report.diagnostics ?? report.findings).filter(({ code }) => /_UNDEFINED$/.test(code));
  };
  return { ...site, run };
}
const brief = (findings) => findings.map(({ code, key, profiles, severity }) => [code, key, profiles, severity]);

test('every command names the bindings without a value for every configured profile', async (t) => {
  const { run } = await commands(t);
  for (const command of ['inspect', 'preflight', 'compare-profiles']) {
    const findings = await run(command);
    assert.deepEqual(
      brief(findings),
      [
        ['ENVIRONMENT_VARIABLE_UNDEFINED', 'x_Region', ['dev', 'test'], 'warning'],
        ['CONNECTION_REFERENCE_UNDEFINED', 'x_Mail', ['dev', 'test'], 'info'],
      ],
      command,
    );
    assert.deepEqual(findings[0].readBy, [{ kind: 'site setting', name: 'Orders/Region' }], command);
    assert.deepEqual(findings[0].readByKind, { setting: ['Orders/Region'] }, command);
    assert.match(findings[0].message, /x_Region a value with dev, test\. Read by site setting Orders\/Region\.$/);
  }
});

test('a profile, a correction and a project value each define a variable', async (t) => {
  const profiled = await commands(t, { files: { 'profiles/dev.json': variables({ x_Region: 'north' }) } });
  assert.deepEqual(brief(await profiled.run('inspect'))[0].slice(1, 3), ['x_Region', ['test']]);
  const region = entry({
    id: 'region',
    profiles: ['test'],
    target: { environmentVariable: 'x_Region' },
    expect: null,
    set: 'south',
  });
  const corrected = await commands(t, { entries: [region] });
  for (const command of ['inspect', 'preflight', 'compare-profiles'])
    assert.deepEqual(brief(await corrected.run(command))[0].slice(1, 3), ['x_Region', ['dev']], command);
  const local = { environmentVariables: { x_Region: 'local' } };
  const started = await commands(t, { mirage: { profiles: { local } } });
  assert.deepEqual(
    (await started.run('preflight', '--profile', 'local')).map(({ key }) => key),
    ['x_Mail'],
  );
});

test('a variable that a correction creates for one profile only is reported for that profile, in every command', async (t) => {
  const created = (profile) =>
    entry({
      id: 'limit',
      profiles: [profile],
      target: { environmentVariable: 'x_Limit' },
      create: { type: 'number' },
    });
  for (const profile of ['dev', 'test']) {
    const { run } = await commands(t, { entries: [created(profile)] });
    for (const command of ['inspect', 'preflight', 'compare-profiles']) {
      const found = (await run(command)).find(({ key }) => key === 'x_Limit');
      assert.deepEqual(found?.profiles, [profile], command);
    }
  }
  const valued = { ...created('test'), create: { type: 'number', value: 5 } };
  const { run } = await commands(t, { entries: [valued] });
  assert.ok(!(await run('inspect')).some(({ key }) => key === 'x_Limit'));
});

test('a flow, a step and a template that name a binding are listed as its readers', async (t) => {
  const { run } = await commands(t, {
    files: {
      'solution/SdkMessageProcessingSteps/c.xml': `<SdkMessageProcessingStep Name="Mail orders" SdkMessageProcessingStepId="${SOLUTION_ID.step.replace(/^4/, '7')}"><SdkMessageName>Update</SdkMessageName><PrimaryEntity>x_order</PrimaryEntity><Stage>20</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><Configuration>{"region":"x_Region"}</Configuration></SdkMessageProcessingStep>`,
      'solution/Workflows/Other.json': JSON.stringify({
        properties: { connectionReferences: { a: { connection: { connectionReferenceLogicalName: 'x_mail' } } } },
      }),
      'solution/Workflows/Other.json.data.xml': `<Workflow WorkflowId="{${SOLUTION_ID.flow.replace(/^5/, '8')}}" Name="Send mail"><JsonFileName>/Workflows/Other.json</JsonFileName><Category>5</Category><StateCode>1</StateCode></Workflow>`,
    },
  });
  const [region, mail] = await run('preflight');
  assert.deepEqual(region.readBy, [
    { kind: 'site setting', name: 'Orders/Region' },
    { kind: 'plug-in step', name: 'Mail orders' },
  ]);
  assert.deepEqual([mail.severity, mail.readBy], ['warning', [{ kind: 'cloud flow', name: 'Send mail' }]]);
});

const assemblyId = '7a1d0000-0000-4000-8000-000000000001';
const registration = (name) =>
  `<PluginAssembly PluginAssemblyId="{${assemblyId}}"><Name>${name}</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><FileName>/PluginAssemblies/Orders/${name}.dll</FileName></PluginAssembly>`;

const dllWith = (name, literal, shift = 0) =>
  Buffer.concat([
    buildAssembly({
      name,
      version: '1.0.0.0',
      typeRefs: ['System.Object'],
      typeDefs: [{ full: 'Plugin', base: 'System.Object' }],
    }),
    Buffer.alloc(shift),
    Buffer.from(`\u0000${literal}\u0000`, 'utf16le'),
  ]);

/** What preflight says of x_Mail when the assembly has these C# files and, unless `dll` is null, this DLL. */
async function pluginNotice(t, { sources = {}, dll = null, commandNames = ['preflight'] }) {
  const name = 'Contoso.Orders';
  const { run } = await commands(t, {
    files: {
      'solution/PluginAssemblies/Orders/Assembly.xml': registration(name),
      ...(dll && { [`solution/PluginAssemblies/Orders/${name}.dll`]: dll }),
      'src/Orders/Contoso.Orders.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
      ...Object.fromEntries(Object.entries(sources).map(([file, text]) => [`src/Orders/${file}`, text])),
    },
    mirage: { pluginAssemblySources: './src' },
  });
  const notices = [];
  for (const command of commandNames) notices.push((await run(command))[1]);
  return commandNames.length > 1 ? notices : notices[0];
}

const SEND = { kind: 'plug-in source', name: 'Contoso.Orders/Names.cs' };
const ASSEMBLY = { kind: 'plug-in assembly', name: 'Contoso.Orders' };
const NAMES = 'static class Names { public const string Mail = "x_Mail"; }\n';

test('a constant that the code uses is read, in every command', async (t) => {
  const notices = await pluginNotice(t, {
    sources: { 'Names.cs': NAMES, 'Reader.cs': 'class Reader { string Read(F get) => get(Names.Mail); }\n' },
    commandNames: ['inspect', 'preflight', 'compare-profiles'],
  });
  for (const mail of notices) {
    assert.deepEqual([mail.severity, mail.readBy, mail.namedIn], ['warning', [SEND], []]);
    assert.deepEqual(mail.readByKind, { 'plug-in': [SEND.name] });
    assert.match(mail.message, /\. Only plug-in code reads it: plug-in source Contoso\.Orders\/Names\.cs\.$/);
  }
});

test('a name that only a declaration, a comment or a message holds is named, not read', async (t) => {
  for (const source of [
    NAMES,
    `${NAMES}class Other { string Mail; void Use(Order order) => order.Mail.Trim(); }\n`,
    'class A { // get("x_Mail")\n }\n',
    'class A { const string Mail = "x_Mail"; void Set(Order order) { var Mail = order.Address; } }\n',
    'class A { void Run(Log log) => log.Write("Set x_Mail first"); }\n',
    'class A { static readonly string[] All = { "x_Other", "x_Mail" }; }\n',
  ]) {
    const mail = await pluginNotice(t, { sources: { 'Names.cs': source } });
    assert.deepEqual([mail.severity, mail.readBy, mail.readByKind, mail.namedIn], ['info', [], {}, [SEND]], source);
    assert.match(
      mail.message,
      /reads it\. It is named in plug-in source Contoso\.Orders\/Names\.cs, which does not show that the code reads it\./,
      source,
    );
  }
});

test('a literal in a call, an indexer or a comparison is read', async (t) => {
  for (const source of [
    'class A { string Run(F get) => get("x_Mail"); }\n',
    'class A { void Run(S service) => service.Read<string>(name: @"X_MAIL"); }\n',
    'class A { string Run(D settings) => settings["x_Mail"]; }\n',
    'class A { bool Run(string key) => key == "x_Mail"; }\n',
    'class A { void Run(F get) { var key = "x_Mail"; get(key); } }\n',
    'class A { const string Mail = "x_Mail"; string Key() => Mail; }\n',
    'class A { const string Mail = "x_Mail"; string Key() { return Mail; } }\n',
  ]) {
    const mail = await pluginNotice(t, { sources: { 'Names.cs': source } });
    assert.deepEqual([mail.severity, mail.readBy, mail.namedIn], ['warning', [SEND], []], source);
  }
});

test('the literals of a DLL name a variable and do not show that it is read', async (t) => {
  // A string literal of a DLL is UTF-16; the extra byte puts it at an odd offset.
  for (const shift of [0, 1]) {
    const mail = await pluginNotice(t, { dll: dllWith('Contoso.Orders', 'x_Mail', shift) });
    assert.deepEqual([mail.severity, mail.readBy, mail.namedIn], ['info', [], [ASSEMBLY]]);
    assert.match(mail.message, /It is named in plug-in assembly Contoso\.Orders, which does not show/);
  }
});

test('with a DLL and sources, the sources decide what is read', async (t) => {
  const dll = dllWith('Contoso.Orders', 'x_Mail');
  const used = await pluginNotice(t, { dll, sources: { 'Names.cs': 'class A { void R(F get) => get("x_Mail"); }\n' } });
  assert.deepEqual([used.severity, used.readBy, used.namedIn], ['warning', [SEND], [ASSEMBLY]]);
  assert.match(
    used.message,
    /Only plug-in code reads it: plug-in source .*Names\.cs\. It is named in plug-in assembly/,
  );
  const unused = await pluginNotice(t, { dll, sources: { 'Names.cs': NAMES } });
  assert.deepEqual([unused.severity, unused.readBy, unused.namedIn], ['info', [], [SEND, ASSEMBLY]]);
});

test('an assembly without a DLL and without sources is named as not searched', async (t) => {
  const { run } = await commands(t, {
    files: { 'solution/PluginAssemblies/Orders/Assembly.xml': registration('Contoso.Orders') },
  });
  const [, mail] = await run('preflight');
  assert.deepEqual([mail.severity, mail.readBy, mail.readByKind], ['info', [], {}]);
  assert.match(
    mail.message,
    /reads it\. The code of these plug-in assemblies was not searched, because there is no DLL or source of them: Contoso\.Orders, Contoso\.Rules\.$/,
  );
});
