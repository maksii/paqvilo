// @test-kind contract: what a plug-in needs to load in the local CLR host: references to older assembly versions, ordinary project paths and a recent SDK
// Learn ("Build and package plug-in code") tells developers to ship dependent assemblies in the plug-in package and that the
// SDK assemblies are in the sandbox. Invented assemblies, types and names only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { inspectAssembly } from '../lib/clr-assembly-reader.mjs';
import { sweepClrDirectories } from '../lib/clr-cache-owner.mjs';
import { dotnetBuildInputs } from '../lib/clr-dotnet.mjs';
import { nugetPackageFiles } from '../lib/clr-nuget.mjs';
import { clrHostCommand, clrHostEnvironment, clrToolchain } from '../lib/clr-toolchain.mjs';
import { workflowAssemblies } from '../lib/clr-workflow-assemblies.mjs';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import {
  buildClrRuntime,
  closeClrHostPool,
  clrHostCount,
  executeClrPlugin,
  prepareClrRuntime,
} from '../lib/plugin-clr.mjs';
import { readSandboxAssemblies, resolveXrmSdk, uploadedClrRuntime } from '../lib/plugin-uploaded.mjs';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_FRAMEWORK, CLR_SKIP, clrSdk, compileClr, retypeClrRuntime, strongNameKey } from './fixtures/clr-sdk.mjs';
import { disableSteps, pluginFixture, pluginId, registerAssemblyFile } from './plugin-fixture.mjs';

const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DIRECTORY_LINK = process.platform === 'win32' ? 'junction' : 'dir';

async function folder(t) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-clr-load-')));
  ownedFixture(t).add(() => closeClrHostPool());
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

/** Compiles `source` into `root`/`into`/`name`.dll and returns the file. */
async function build(root, name, source, { into = '.', ...options } = {}) {
  const out = path.join(root, into, name + '.dll'),
    file = path.join(root, into, name + '.cs');
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(file, source);
  return compileClr(file, out, options);
}

const version = (value) => `[assembly: System.Reflection.AssemblyVersion("${value}")]`;
// The sandbox's text for a strong-named Ctso.Helper that it does not find.
const notFound = (value, token) =>
  `Could not load file or assembly 'Ctso.Helper, Version=${value}, Culture=neutral, PublicKeyToken=${token}' or one of its dependencies. The system cannot find the file specified.`;
const plugin = (body) => `using System; using Microsoft.Xrm.Sdk;
namespace Contoso { public sealed class Probe : IPlugin { public void Execute(IServiceProvider services) {
  var trace = (ITracingService)services.GetService(typeof(ITracingService)); ${body}
} } }`;

/**
 * An assembly with the identity (name, public key) of the original `signed` in another version, for a reference to that
 * version: it is signed later (delay signing), so only the public key is needed.
 */
async function otherVersion(root, signed, name, value, source) {
  const bytes = await fs.readFile(signed);
  // A public key in an assembly: algorithm ids, the length of the rest and an RSA1 public key blob.
  const start = bytes.indexOf(Buffer.from('0024000004800000', 'hex'));
  const key = path.join(root, name + '.publickey');
  await fs.writeFile(key, bytes.subarray(start, start + 12 + bytes.readUInt32LE(start + 8)));
  const file = await build(
    root,
    name,
    `${version(value)}[assembly: System.Reflection.AssemblyDelaySign(true)]\n${source}`,
    {
      into: `other-${value}`,
      keyFile: key,
    },
  );
  const [original, other] = [inspectAssembly(bytes), inspectAssembly(await fs.readFile(file))];
  assert.equal(other.publicKeyToken, original.publicKeyToken, 'the stand-in has the identity of the original');
  assert.equal(other.version, value);
  return file;
}

/**
 * Runs Contoso.Probe of `assembly` (another type or kind with `item`) as uploaded content, in a package with `packaged`
 * when given (files, or { file, as } for another name below lib/net462): its traces and diagnostics (`notes` gets those of
 * a run that fails).
 */
async function runUploaded(root, assembly, { packaged, item, notes = [], ...uploads } = {}) {
  const read = async (entry) => {
    const { file, as = path.basename(file) } = typeof entry === 'string' ? { file: entry } : entry;
    return { name: 'lib/net462/' + as, data: await fs.readFile(file) };
  };
  const rows = {
    pluginassembly: [
      {
        pluginassemblyid: id(1),
        name: path.parse(assembly).name,
        content: (await fs.readFile(assembly)).toString('base64'),
        ...(packaged ? { packageid: id(2) } : {}),
      },
    ],
    pluginpackage: packaged
      ? [
          {
            pluginpackageid: id(2),
            content: zipOf([
              { name: 'ctso.nuspec', data: Buffer.from('<package><metadata><id>ctso_Probe</id></metadata></package>') },
              ...(await Promise.all([assembly, ...packaged].map(read))),
            ]).toString('base64'),
          },
        ]
      : [],
  };
  const options = { store: {}, diagnostic: (note) => notes.push(note) };
  const runtime = uploadedClrRuntime({
    store: { tableRows: (name) => rows[name] ?? [], state: {} },
    item: { id: id(3), typeName: 'Contoso.Probe', uploadedAssemblyId: id(1), ...item },
    runtimes: new Map(),
    uploads: { cacheRoot: path.join(root, 'cache'), sdkAssembly: clrSdk(), ...uploads },
    diagnostic: options.diagnostic,
  });
  executeClrPlugin(runtime, {}, options);
  return {
    runtime,
    notes,
    traces: notes.filter((note) => note.code === 'PLUGIN_CLR_TRACE').map((note) => note.message),
  };
}

const descriptor = (root, overrides = {}) => ({
  trust: 'execute-local-assembly',
  root,
  assembly: 'Contoso.Plugins.dll',
  typeName: 'Contoso.Probe',
  sdkRoot: path.dirname(clrSdk()),
  sdkAssembly: path.basename(clrSdk()),
  cacheRoot: path.join(root, 'cache'),
  persistentHost: true,
  context: { initiatingUserId: id(4), organizationId: id(5), businessUnitId: id(6) },
  serviceProfile: { userId: id(4), evidence: 'Invented loading fixture with no SDK calls', grants: [] },
  ...overrides,
});

// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs; a file only in a subfolder again on 2026-12-24): the sandbox takes the file <assembly name>.dll beside the plug-in, whatever version it has, and a plug-in that catches the exception for a missing one reads the sandbox's text
test(
  'a reference binds the file of its name in the package, in any version, and no file of another name or folder',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t),
      keyFile = strongNameKey(path.join(root, 'ctso.snk')),
      [older, newer] = ['1.0.0.0', '2.0.0.0'];
    // Two middle assemblies, one built against each version; the plug-in calls both and catches what each call throws.
    const packageOf = async (signing, key) => {
      const helper = (value) =>
        build(
          root,
          'Ctso.Helper',
          `${version(value)}namespace Ctso { public static class Helper { public static string Version() { return typeof(Helper).Assembly.GetName().Version.ToString(); } } }`,
          { into: `${signing}/${value}`, ...key },
        );
      const helpers = { [older]: await helper(older), [newer]: await helper(newer) };
      const middle = (name, value) =>
        build(
          root,
          `Ctso.${name}`,
          `namespace Ctso { public static class ${name} { public static string Helper() { return Ctso.Helper.Version(); } } }`,
          { into: signing, ...key, references: [helpers[value]] },
        );
      const middles = [await middle('MidOld', older), await middle('MidNew', newer)];
      const assembly = await build(
        root,
        'Contoso.Plugins',
        plugin(
          'foreach (var call in new Func<string>[] { Ctso.MidOld.Helper, Ctso.MidNew.Helper }) try { trace.Trace(call()); } catch (System.IO.FileNotFoundException e) { trace.Trace(e.Message); }',
        ),
        { into: signing, references: [clrSdk(), ...middles] },
      );
      return { helpers, middles, assembly };
    };
    const signed = await packageOf('signed', { keyFile }),
      unsigned = await packageOf('unsigned', {});
    const beside = (value) => ({ value, as: 'Ctso.Helper.dll' });
    const token = inspectAssembly(await fs.readFile(signed.helpers[older])).publicKeyToken;
    for (const [build, files, expected] of [
      [signed, [beside(newer)], newer],
      [signed, [beside(older)], older],
      [signed, [beside(older), { value: newer, as: 'Ctso.Helper.v2.dll' }], older],
      [signed, [beside(newer), { value: older, as: 'Ctso.Helper.v1.dll' }], newer],
      [signed, [beside(newer), { value: older, as: 'v1/Ctso.Helper.dll' }], newer],
      [unsigned, [beside(newer)], newer],
      [unsigned, [beside(older)], older],
      [signed, [{ value: newer, as: 'Ctso.Helper.v2.dll' }], 'not found'],
      [signed, [{ value: newer, as: 'v2/Ctso.Helper.dll' }], 'not found'],
      [signed, [], 'not found'],
    ]) {
      const packaged = [...build.middles, ...files.map(({ value, as }) => ({ file: build.helpers[value], as }))];
      const { traces } = await runUploaded(root, build.assembly, { packaged });
      // Each call asks for the version that its own assembly was built against.
      const read =
        expected === 'not found' ? [older, newer].map((value) => notFound(value, token)) : [expected, expected];
      assert.deepEqual(traces, read, JSON.stringify(files));
    }
    const trusted = descriptor(root, {
      assembly: 'signed/Contoso.Plugins.dll',
      dependencies: ['signed/Ctso.MidOld.dll', 'signed/Ctso.MidNew.dll', `signed/${older}/Ctso.Helper.dll`],
    });
    assert.deepEqual(tracesOf(await prepareClrRuntime(trusted)), [older, older], 'a trusted descriptor binds alike');
  },
);

// @test-kind observation: recorded on a hosted environment (2026-12-23, two runs): status, code and text of a dependency that is not found; a second call fails the same way
test(
  'a dependency the package does not have fails the plug-in with the recorded fault',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t);
    const keyFile = strongNameKey(path.join(root, 'ctso.snk'));
    const helper = await build(
      root,
      'Ctso.Helper',
      `${version('2.0.0.0')}namespace Ctso { public static class Helper { public static string Version() { return "2"; } } }`,
      { keyFile },
    );
    const assembly = await build(root, 'Contoso.Plugins', plugin('trace.Trace(Ctso.Helper.Version());'), {
      references: [clrSdk(), helper],
    });
    const token = inspectAssembly(await fs.readFile(helper)).publicKeyToken;
    for (let call = 0; call < 2; call++)
      await assert.rejects(runUploaded(root, assembly, { packaged: [] }), (error) => {
        assert.deepEqual([error.status, error.details.innerCode], [400, '0x80040224']);
        assert.equal(error.message, notFound('2.0.0.0', token));
        assert.equal(error.details.sourceException.type, 'System.IO.FileNotFoundException');
        return true;
      });
  },
);

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): the package's file wins over the plug-in's own handler, inlined or not; the handler is asked only without such a file
test(
  'a plug-in that embeds the newer version it was built against gets the older file of the package, and its copy when there is none',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t),
      keyFile = strongNameKey(path.join(root, 'ctso.snk'));
    const helper = (value) =>
      build(
        root,
        'Ctso.Helper',
        `${version(value)}namespace Ctso { public static class Helper { public static string Version() { return "${value}"; } } }`,
        { into: value, keyFile },
      );
    const [older, newer] = [await helper('1.0.0.0'), await helper('2.0.0.0')];
    const embedded = (await fs.readFile(newer)).toString('base64');
    // Inlined, .NET Framework looks for the helper while it compiles Execute, before the handler is added.
    for (const attribute of [
      '',
      '[System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)] ',
    ]) {
      const assembly = await build(
        root,
        'Contoso.Plugins',
        plugin(`
  AppDomain.CurrentDomain.AssemblyResolve += (sender, request) => new System.Reflection.AssemblyName(request.Name).Name == "Ctso.Helper" ? System.Reflection.Assembly.Load(Convert.FromBase64String("${embedded}")) : null;
  trace.Trace(Use.Helper());`) +
          ` namespace Contoso { static class Use { ${attribute}public static string Helper() { return Ctso.Helper.Version(); } } }`,
        { references: [clrSdk(), newer] },
      );
      const traces = async (packaged) => (await runUploaded(root, assembly, { packaged })).traces;
      assert.deepEqual(await traces([older]), ['1.0.0.0'], attribute);
      assert.deepEqual(await traces([]), ['2.0.0.0'], attribute);
    }
  },
);

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs): the package's file wins when it is newer than the embedded one, and when the plug-in loads its embedded one itself
test(
  'the file of the package wins in both directions, with a handler and with an embedded copy the plug-in loads itself',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t),
      keyFile = strongNameKey(path.join(root, 'ctso.snk'));
    const [older, newer] = await Promise.all(
      ['1.0.0.0', '2.0.0.0'].map((value) =>
        build(
          root,
          'Ctso.Helper',
          `${version(value)}namespace Ctso { public static class Helper { public static string Version() { return "${value}"; } } }`,
          { into: value, keyFile },
        ),
      ),
    );
    const load = async (file) =>
      `System.Reflection.Assembly.Load(Convert.FromBase64String("${(await fs.readFile(file)).toString('base64')}"))`;
    const handler = async (file) =>
      `AppDomain.CurrentDomain.AssemblyResolve += (sender, request) => { if (new System.Reflection.AssemblyName(request.Name).Name != "Ctso.Helper") return null; trace.Trace("handler"); return ${await load(file)}; };`;
    for (const [name, reference, packaged, first] of [
      ['newer file', older, newer, await handler(older)],
      ['own load', newer, older, `trace.Trace(${await load(newer)}.GetName().Version.ToString());`],
      [
        'own load and handler',
        newer,
        older,
        `${await handler(newer)} trace.Trace(${await load(newer)}.GetName().Version.ToString());`,
      ],
    ]) {
      const assembly = await build(
        root,
        'Contoso.Plugins',
        plugin(`${first} trace.Trace(Use.Helper());`) +
          ' namespace Contoso { static class Use { [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)] public static string Helper() { return Ctso.Helper.Version(); } } }',
        { references: [clrSdk(), reference] },
      );
      const { traces } = await runUploaded(root, assembly, { packaged: [packaged] });
      assert.deepEqual(traces, name === 'newer file' ? ['2.0.0.0'] : ['2.0.0.0', '1.0.0.0'], name);
    }
  },
);

test('a plug-in built against an older SDK version runs on the supplied SDK', { skip: CLR_SKIP }, async (t) => {
  const root = await folder(t);
  const sdk = await otherVersion(
    root,
    clrSdk(),
    'Microsoft.Xrm.Sdk',
    '8.0.0.0',
    'namespace Microsoft.Xrm.Sdk { public interface IPlugin { void Execute(System.IServiceProvider services); } public interface ITracingService { void Trace(string format, params object[] args); } }',
  );
  const assembly = await build(
    root,
    'Contoso.Plugins',
    plugin('trace.Trace(typeof(IPlugin).Assembly.GetName().Version.Major + " ran");'),
    { references: [sdk] },
  );
  assert.deepEqual((await runUploaded(root, assembly)).traces, ['9 ran']);
  // The exact-version rule of a sandbox folder concerns its own files only.
  const sandbox = path.join(root, 'sandbox');
  await build(sandbox, 'Ctso.Sandbox', 'namespace Ctso { public static class Sandbox {} }');
  const configured = await runUploaded(root, assembly, { sandbox: readSandboxAssemblies(sandbox) });
  assert.deepEqual(configured.runtime.exactAssemblies, ['Ctso.Sandbox']);
  assert.deepEqual(configured.traces, ['9 ran']);
});

test(
  'a classic assembly built against an older Newtonsoft.Json runs on the version Mirage supplies',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t);
    const [supplied] = nugetPackageFiles('Newtonsoft.Json', '13.0.4', [
      `lib/${CLR_FRAMEWORK ? 'net45' : 'net6.0'}/Newtonsoft.Json.dll`,
    ]);
    const json = await otherVersion(
      root,
      supplied,
      'Newtonsoft.Json',
      '9.0.0.0',
      'namespace Newtonsoft.Json { public static class JsonConvert { public static string SerializeObject(object value) { return null; } } }',
    );
    const assembly = await build(
      root,
      'Contoso.Plugins',
      plugin('trace.Trace(Newtonsoft.Json.JsonConvert.SerializeObject(new[]{1}));'),
      { references: [clrSdk(), json] },
    );
    assert.deepEqual((await runUploaded(root, assembly)).traces, ['[1]']);
  },
);

test(
  'a plug-in that loads an assembly it embeds gets that copy, and other references the version of the package',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t),
      keyFile = strongNameKey(path.join(root, 'ctso.snk')),
      [older, newer] = ['1.0.0.0', '2.0.0.0'];
    const library = (name, value) =>
      build(
        root,
        'Ctso.' + name,
        `${version(value)}namespace Ctso { public static class ${name} { public static string Version() { return "${name} ${value}"; } } }`,
        { into: value, keyFile },
      );
    const names = ['Early', 'Late', 'Shared'];
    const [early, late, shared] = await Promise.all(names.map((name) => library(name, older)));
    const supplied = [await library('Shared', newer)];
    // The host serves both plug-ins. Each one adds a handler of its own, before its first use or while it runs, that knows
    // the assembly it embeds only.
    const embedded = async (file) =>
      `(sender, request) => new System.Reflection.AssemblyName(request.Name).Name == "${path.parse(file).name}" ? System.Reflection.Assembly.Load(Convert.FromBase64String("${(await fs.readFile(file)).toString('base64')}")) : null;`;
    const assembly = await build(
      root,
      'Contoso.Plugins',
      `using System; using System.Runtime.CompilerServices; using Microsoft.Xrm.Sdk;
namespace Contoso {
  public sealed class Probe : IPlugin {
    static Probe() { AppDomain.CurrentDomain.AssemblyResolve += ${await embedded(early)} }
    public void Execute(IServiceProvider services) { ((ITracingService)services.GetService(typeof(ITracingService))).Trace(Ctso.Early.Version()); }
  }
  public sealed class Second : IPlugin {
    public void Execute(IServiceProvider services) {
      AppDomain.CurrentDomain.AssemblyResolve += ${await embedded(late)}
      Use((ITracingService)services.GetService(typeof(ITracingService)));
    }
    [MethodImpl(MethodImplOptions.NoInlining)] static void Use(ITracingService trace) { trace.Trace(Ctso.Late.Version()); trace.Trace(Ctso.Shared.Version()); }
  }
}`,
      { references: [clrSdk(), early, late, shared] },
    );
    const uploaded = await runUploaded(root, assembly, { packaged: supplied });
    assert.deepEqual(uploaded.traces, ['Early 1.0.0.0']);
    const described = await prepareClrRuntime(descriptor(root, { dependencies: [`${newer}/Ctso.Shared.dll`] }));
    assert.deepEqual(tracesOf(described), ['Early 1.0.0.0']);
    for (const runtime of [uploaded.runtime, described]) {
      assert.deepEqual(tracesOf(retypeClrRuntime(runtime, { typeName: 'Contoso.Second' })), [
        'Late 1.0.0.0',
        'Shared 2.0.0.0',
      ]);
      assert.equal(clrHostCount([runtime]), 1, 'one host served both plug-ins');
    }
  },
);

test(
  'a text that is no assembly name, or no file name, is not found, and a handler of the plug-in can answer it',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t);
    // A C# type name is a usual mistake, and a plug-in can name its resources as it likes.
    const types = [
      'System.Collections.Generic.List<Foo, Bar>',
      'Foo, Bar>, Version=1.0.0.0',
      'Foo, C:/x/y',
      'Foo, Bar, Culture=qq-none',
    ];
    const names = ['Bar>', 'a|b, Version=1.0.0.0', 'embedded:thing', 'C:/x/y.dll'];
    const assembly = await build(
      root,
      'Contoso.Plugins',
      plugin(`
  foreach (var name in new[] { ${types.map((name) => JSON.stringify(name)).join(', ')} })
    trace.Trace(name + ": " + (Type.GetType(name, false) == null));
  AppDomain.CurrentDomain.AssemblyResolve += (sender, request) => typeof(Probe).Assembly;
  foreach (var name in new[] { ${names.map((name) => JSON.stringify(name)).join(', ')} })
    trace.Trace(name + ": " + System.Reflection.Assembly.Load(name).GetName().Name);`),
      { references: [clrSdk()] },
    );
    assert.deepEqual((await runUploaded(root, assembly)).traces, [
      ...types.map((name) => name + ': True'),
      ...names.map((name) => name + ': Contoso.Plugins'),
    ]);
  },
);

test(
  'a plug-in that brings the assemblies of an older SDK gets those of the host, whose objects have their types',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t),
      embedded = path.join(root, 'embedded');
    await fs.mkdir(embedded);
    // The original assemblies as version 8.2.0.0. An assembly's version follows the hash algorithm (0x8004) in the
    // metadata, and the next one is that of the SDK the two others refer to.
    const VERSION = '0900000000000000';
    const [workflow, ...activities] = workflowAssemblies(),
      proxy = path.join(path.dirname(clrSdk()), 'Microsoft.Crm.Sdk.Proxy.dll');
    const older = await Promise.all(
      [clrSdk(), proxy, workflow].map(async (file) => {
        const bytes = await fs.readFile(file),
          copy = path.join(embedded, path.basename(file));
        const own = bytes.indexOf(Buffer.from('04800000' + VERSION, 'hex')) + 4;
        for (const at of [own, bytes.indexOf(Buffer.from(VERSION, 'hex'), own + 8)])
          if (at > 0) bytes.set([8, 0, 2, 0], at);
        assert.equal(inspectAssembly(bytes).version, '8.2.0.0');
        await fs.writeFile(copy, bytes);
        return copy;
      }),
    );
    const helper = await build(
      root,
      'Ctso.Helper',
      'namespace Ctso { public static class Helper { public static void Trace(Microsoft.Xrm.Sdk.ITracingService trace) { trace.Trace("helper"); } } }',
      { into: 'embedded', references: older },
    );
    const assembly = await build(
      root,
      'Contoso.Plugins',
      `using System; using System.IO; using System.Reflection; using System.Runtime.CompilerServices; using Microsoft.Xrm.Sdk;
namespace Contoso {
  static class Embedded {
    static string File(ResolveEventArgs request) { return Path.Combine(@"${embedded}", new AssemblyName(request.Name).Name + ".dll"); }
    public static Assembly Load(object sender, ResolveEventArgs request) {
      return System.IO.File.Exists(File(request)) ? Assembly.Load(System.IO.File.ReadAllBytes(File(request))) : null;
    }
    // .NET Framework looks for the references of an assembly with a path in the folder of that assembly.
    public static Assembly LoadFrom(object sender, ResolveEventArgs request) {
      return System.IO.File.Exists(File(request)) ? Assembly.LoadFrom(File(request)) : null;
    }
    public static string Version(Type type) { return type.Name + " " + type.Assembly.GetName().Version.Major; }
  }
  public sealed class Probe : IPlugin {
    static Probe() { AppDomain.CurrentDomain.AssemblyResolve += Embedded.Load; }
    public void Execute(IServiceProvider services) { Use((ITracingService)services.GetService(typeof(ITracingService))); }
    [MethodImpl(MethodImplOptions.NoInlining)] static void Use(ITracingService trace) { trace.Trace(Embedded.Version(typeof(Microsoft.Crm.Sdk.Messages.WhoAmIRequest))); }
  }
  public sealed class FromFolder : IPlugin {
    static FromFolder() { AppDomain.CurrentDomain.AssemblyResolve += Embedded.LoadFrom; }
    public void Execute(IServiceProvider services) { Ctso.Helper.Trace((ITracingService)services.GetService(typeof(ITracingService))); }
  }
  public sealed class Activity : System.Activities.CodeActivity {
    static Activity() { AppDomain.CurrentDomain.AssemblyResolve += Embedded.Load; }
    protected override void Execute(System.Activities.CodeActivityContext context) {
      context.GetExtension<ITracingService>().Trace(Embedded.Version(typeof(ITracingService)) + ", " + Embedded.Version(typeof(Microsoft.Xrm.Sdk.Workflow.IWorkflowContext)));
    }
  }
}`,
      {
        references: [...older, helper, ...activities, 'System.Activities.dll', 'System.Xaml.dll'],
      },
    );
    assert.deepEqual((await runUploaded(root, assembly)).traces, ['WhoAmIRequest 9']);
    assert.deepEqual((await runUploaded(root, assembly, { item: { typeName: 'Contoso.FromFolder' } })).traces, [
      'helper',
    ]);
    // The exact-version rule of a sandbox folder does not concern the SDK.
    const sandbox = path.join(root, 'sandbox');
    await fs.mkdir(sandbox);
    await fs.copyFile(workflow, path.join(sandbox, path.basename(workflow)));
    for (const uploads of [{}, { sandbox: readSandboxAssemblies(sandbox) }]) {
      const activity = await runUploaded(root, assembly, {
        item: { typeName: 'Contoso.Activity', workflow: true },
        ...uploads,
      });
      assert.deepEqual(activity.traces, ['ITracingService 9, IWorkflowContext 9']);
    }
  },
);

test(
  'a handler of the plug-in that fails leaves the supplied version, and its exception is the reason when there is none',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t),
      keyFile = strongNameKey(path.join(root, 'ctso.snk'));
    const library = (name, value) =>
      build(
        root,
        'Ctso.' + name,
        `${version(value)}namespace Ctso { public static class ${name} { public static string Version() { return "${name} ${value}"; } } }`,
        { into: value, keyFile },
      );
    const references = await Promise.all(['Shared', 'Absent'].map((name) => library(name, '1.0.0.0')));
    await library('Shared', '2.0.0.0');
    // The usual loader reads a resource the assembly does not have for this name. One remembers the names it failed on.
    const handlers = {
      Throws:
        'if (Uses.Failed.Add(request.Name)) throw new InvalidOperationException("no such resource"); return null;',
      ThrowsNull: 'string resource = null; resource.Trim(); return null;',
      CatchesNull: 'try { string resource = null; resource.Trim(); } catch (Exception) { } return null;',
    };
    await build(
      root,
      'Contoso.Plugins',
      `using System; using System.Runtime.CompilerServices; using Microsoft.Xrm.Sdk;
namespace Contoso {
  static class Uses {
    public static readonly System.Collections.Generic.HashSet<string> Failed = new System.Collections.Generic.HashSet<string>();
    [MethodImpl(MethodImplOptions.NoInlining)] public static string Shared() { return Ctso.Shared.Version(); }
    [MethodImpl(MethodImplOptions.NoInlining)] public static string Absent() { return Ctso.Absent.Version(); }
  }
  ${Object.entries(handlers)
    .map(
      ([name, body]) => `public sealed class ${name} : IPlugin { public void Execute(IServiceProvider services) {
    var trace = (ITracingService)services.GetService(typeof(ITracingService));
    AppDomain.CurrentDomain.AssemblyResolve += (sender, request) => { ${body} };
    foreach (var use in new Func<string>[] { Uses.Shared, Uses.Absent })
      try { trace.Trace(use()); } catch (Exception error) { trace.Trace(error.GetBaseException().Message); }
  } }`,
    )
    .join('\n')}
}`,
      { references: [clrSdk(), ...references] },
    );
    const runtime = await prepareClrRuntime(
      descriptor(root, {
        typeName: 'Contoso.Throws',
        dependencies: ['2.0.0.0/Ctso.Shared.dll'],
        persistentHost: false,
      }),
    );
    for (const [name, reason] of [
      ['Throws', /^no such resource$/],
      ['ThrowsNull', /^Object reference not set to an instance of an object\.$/],
      ['CatchesNull', /^Could not load file or assembly 'Ctso\.Absent, Version=1\.0\.0\.0/],
    ]) {
      const [shared, absent, ...more] = tracesOf(retypeClrRuntime(runtime, { typeName: 'Contoso.' + name }));
      assert.deepEqual([shared, more], ['Shared 2.0.0.0', []], name);
      assert.match(absent, reason, name);
    }
  },
);

// @test-kind security: the HTTP check of a CLR host covers the HTTP client of the runtime, so a package's own System.Net.Http never replaces it
test('a System.Net.Http in the package does not replace the checked HTTP client', { skip: CLR_SKIP }, async (t) => {
  const root = await folder(t);
  const toolchain = clrToolchain();
  const own =
    toolchain.kind === 'netfx'
      ? path.join(path.dirname(toolchain.compiler), 'System.Net.Http.dll')
      : dotnetBuildInputs(toolchain).compile.find((file) => path.basename(file) === 'System.Net.Http.dll');
  // An HTTP client with a transport of its own, which "sends" without asking anybody.
  const client = (value) =>
    otherVersion(
      root,
      own,
      'System.Net.Http',
      value,
      'namespace System.Net.Http { public class HttpResponseMessage {} public class HttpClient { public System.Threading.Tasks.Task<HttpResponseMessage> GetAsync(string url) { var sent = new System.Threading.Tasks.TaskCompletionSource<HttpResponseMessage>(); sent.SetResult(new HttpResponseMessage()); return sent.Task; } } }',
    );
  const packaged = await client('4.1.1.0');
  // A reference to the packaged version, and one to an older version, which the packaged one could serve.
  for (const reference of [packaged, await client('4.1.0.0')]) {
    const assembly = await build(
      root,
      'Contoso.Plugins',
      plugin(
        'try { new System.Net.Http.HttpClient().GetAsync("https://vault.contoso.invalid/secrets").GetAwaiter().GetResult(); trace.Trace("sent"); } catch (Exception error) { trace.Trace(error.GetBaseException().Message); }',
      ),
      { into: path.basename(path.dirname(reference)), references: [clrSdk(), reference] },
    );
    const { notes, runtime, traces } = await runUploaded(root, assembly, { packaged: [packaged] });
    assert.deepEqual(runtime.anyVersionAssemblies, [], 'a newer reference does not bind the packaged client either');
    assert.deepEqual(traces, ['CLR plug-in HTTP permits loopback only. Refused https://vault.contoso.invalid/secrets']);
    assert.equal(notes.filter((note) => note.code === 'PLUGIN_CLR_OUTBOUND_DENIED').length, 1);
  }
});

test(
  'an assembly Windows counts as downloaded from the Internet loads',
  { skip: CLR_SKIP || (process.platform !== 'win32' && 'Windows zones apply to .NET Framework only') },
  async (t) => {
    const root = await folder(t);
    await build(root, 'Contoso.Plugins', plugin('trace.Trace("ran");'), { references: [clrSdk()] });
    const runtime = await prepareClrRuntime(descriptor(root));
    // A share whose server name has a dot is in this zone too. The mark on the file needs no share.
    await fs.writeFile(runtime.assembly + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
    const [program, args] = clrHostCommand(runtime.launcher, runtime.executable, ['--parent', String(process.pid)]);
    const host = spawn(program, args, { env: clrHostEnvironment(runtime.launcher), windowsHide: true });
    const exited = once(host, 'exit');
    ownedFixture(t).add(async () => {
      host.kill();
      await exited;
    });
    const none = { $type: 'ParameterCollection', values: {} };
    host.stdin.write(
      JSON.stringify({
        assembly: runtime.assembly,
        typeName: 'Contoso.Probe',
        context: {},
        inputParameters: none,
        outputParameters: none,
        sharedVariables: none,
      }) + '\n',
    );
    const messages = [];
    for await (const line of readline.createInterface({ input: host.stdout })) {
      messages.push(JSON.parse(line));
      if (['result', 'failure'].includes(messages.at(-1).kind)) host.stdin.end();
    }
    assert.deepEqual(
      messages.map((message) => [message.kind, message.message]),
      [
        ['ready', undefined],
        ['trace', 'ran'],
        ['result', undefined],
      ],
    );
  },
);

/** Runs a prepared plug-in: its traces. */
function tracesOf(runtime) {
  const traces = [];
  executeClrPlugin(
    runtime,
    {},
    { store: {}, diagnostic: (note) => note.code === 'PLUGIN_CLR_TRACE' && traces.push(note.message) },
  );
  return traces;
}

/** Builds the host with an empty compile cache below `cacheRoot` and runs Contoso.Probe there: its traces. */
async function buildAndRun(root, cacheRoot, { run, ...overrides } = {}) {
  const assembly = await build(root, 'Contoso.Plugins', plugin('trace.Trace("ran");'), { references: [clrSdk()] });
  const read = async (file) => ({ path: file, bytes: await fs.readFile(file) });
  return tracesOf(
    buildClrRuntime(
      descriptor(root, { cacheRoot, ...overrides }),
      { assembly: await read(assembly), sdk: await read(clrSdk()) },
      { compileCache: path.join(root, 'compiled'), ...(run && { run }) },
    ),
  );
}

test(
  'the host is built below a folder whose name has a comma, a semicolon and an equals sign',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t);
    assert.deepEqual(await buildAndRun(root, path.join(root, 'OneDrive - Contoso, Ltd', 'a=b; c')), ['ran']);
  },
);

test(
  'a file of the compiler folder that another process holds does not fail the build, and a later start removes the folder',
  { skip: CLR_SKIP || (!CLR_FRAMEWORK && 'only the .NET Framework compiler gets a folder of its own') },
  async (t) => {
    const root = await folder(t),
      cache = path.join(root, 'cache');
    // As a scanner that allows no other use: Windows refuses to remove the file until it is closed.
    const UV_FS_O_EXLOCK = 0x10000000;
    let held;
    ownedFixture(t).add(() => held !== undefined && syncFs.closeSync(held));
    const run = (command, args, options) => {
      const result = spawnSync(command, args, options);
      held ??= syncFs.openSync(
        path.join(options.cwd, 'Microsoft.Xrm.Sdk.dll'),
        syncFs.constants.O_RDONLY | UV_FS_O_EXLOCK,
      );
      return result;
    };
    assert.deepEqual(await buildAndRun(root, cache, { run }), ['ran']);
    closeClrHostPool();
    const [left, ...others] = (await fs.readdir(cache)).filter((name) => name.startsWith('clr-run-'));
    assert.deepEqual([typeof left, others], ['string', []]);
    syncFs.closeSync(held);
    held = undefined;
    // This process has ended when the next start looks.
    const record = path.join(
      cache,
      (await fs.readdir(cache)).find((name) => name.startsWith('owner-')),
    );
    await fs.writeFile(record, JSON.stringify({ ...JSON.parse(await fs.readFile(record, 'utf8')), pid: 2 ** 30 }));
    assert.ok((await sweepClrDirectories(cache)).removed.includes(left));
    assert.deepEqual(await fs.readdir(cache), []);
  },
);

// @test-kind security: the answer to an API caller has no folder of this computer; the diagnostic has the path of the program
test(
  'a build program the system does not start is named without its path, which the diagnostic has',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t),
      installed = path.join(root, 'Contoso', 'installed');
    const assembly = await build(root, 'Contoso.Plugins', plugin(''), { references: [clrSdk()] });
    // Of .NET Framework the compiler is missing. Of modern .NET the dotnet command is there, but not what it needs.
    const dotnet = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
    const program = path.join(installed, CLR_FRAMEWORK ? 'Microsoft.NET/Framework64/v4.0.30319/csc.exe' : dotnet);
    if (!CLR_FRAMEWORK) {
      const compiler = path.join(installed, 'sdk/10.0.100/Roslyn/bincore/csc.dll');
      await fs.mkdir(path.dirname(compiler), { recursive: true });
      await fs.writeFile(compiler, '');
      await fs.writeFile(program, '#!' + path.join(root, 'missing') + '\n', { mode: 0o755 });
      // Windows does not use the shebang. Remove the fixture after discovery, before the real spawn.
      if (process.platform === 'win32') {
        const read = syncFs.readdirSync;
        t.mock.method(syncFs, 'readdirSync', (dir, ...args) => {
          const entries = read(dir, ...args);
          if (dir === path.join(installed, 'sdk')) syncFs.rmSync(program, { force: true });
          return entries;
        });
      }
    }
    const variable = CLR_FRAMEWORK ? 'WINDIR' : 'DOTNET_ROOT',
      previous = process.env[variable],
      notes = [];
    process.env[variable] = installed;
    ownedFixture(t).add(() => {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    });
    await assert.rejects(runUploaded(root, assembly, { notes }), (error) => {
      assert.deepEqual([error.status, error.details.innerCode], [400, '0x80040224']);
      assert.ok(error.message.endsWith(`spawnSync ${path.basename(program)} ENOENT`), error.message);
      assert.ok(!error.message.includes(root), error.message);
      return true;
    });
    const [failed, ...others] = notes.filter((note) => note.code === 'PLUGIN_CLR_LOAD_FAILED');
    assert.ok(failed.message.endsWith(`spawnSync ${path.basename(program)} ENOENT (${program})`), failed.message);
    assert.deepEqual(others, []);
  },
);

/** `root` extended by folders to a path of `length` characters. */
function longPath(root, length) {
  let result = root;
  while (length - result.length > 1) result = path.join(result, 'x'.repeat(Math.min(length - result.length - 1, 80)));
  return result;
}

test('the host is built below a long cache path', { skip: CLR_SKIP }, async (t) => {
  const root = await folder(t);
  assert.deepEqual(await buildAndRun(root, longPath(root, 190)), ['ran']);
});

test(
  'a cache path too long for a folder is reported by its length',
  { skip: CLR_SKIP || (process.platform !== 'win32' && 'the length limit of folder paths is Windows only') },
  async (t) => {
    const root = await folder(t);
    // Windows answers with two errors, just below and above the limit of file paths.
    for (const [length, whole] of [
      [197, 250],
      [207, 260],
    ])
      await assert.rejects(buildAndRun(root, longPath(root, length)), {
        message: `The CLR runtime folder cannot be created: its path is ${whole} characters long. Use a shorter project or cache path.`,
      });
  },
);

test(
  'a cache path too long for a host that runs from its runtime folder is reported by its length',
  { skip: CLR_SKIP || (!CLR_FRAMEWORK && 'only .NET Framework has this limit') },
  async (t) => {
    const root = await folder(t),
      fresh = { persistentHost: false };
    assert.deepEqual(await buildAndRun(root, longPath(root, 175), fresh), ['ran']);
    for (const [length, whole] of [
      [176, 253],
      [190, 267],
    ]) {
      const cacheRoot = longPath(root, length);
      await assert.rejects(buildAndRun(root, cacheRoot, fresh), {
        message: `The CLR host cannot start: its path is ${whole} characters long. Use a shorter project or cache path.`,
      });
      assert.deepEqual(await fs.readdir(cacheRoot), [], 'nothing of the runtime stays');
    }
  },
);

test(
  'a dependency whose path is too long is named with its length when the plug-in needs it, and does not stop one that does not',
  { skip: CLR_SKIP || (!CLR_FRAMEWORK && 'only .NET Framework has this limit') },
  async (t) => {
    const root = await folder(t),
      keyFile = strongNameKey(path.join(root, 'ctso.snk')),
      name = 'Contoso.Extensions.DependencyInjection.Abstractions.Shared';
    const library = (value) =>
      build(
        root,
        name,
        `${version(value)}namespace Ctso { public static class Shared { public static string Version() { return "${value}"; } } }`,
        { into: value, keyFile },
      );
    const [older, supplied] = [await library('1.0.0.0'), await library('2.0.0.0')];
    const pluginOf = (into, body, ...references) =>
      build(root, 'Contoso.Plugins', plugin(body), { into, references: [clrSdk(), ...references] });
    await pluginOf('current', 'trace.Trace(Ctso.Shared.Version());', supplied);
    await pluginOf('earlier', 'trace.Trace(Ctso.Shared.Version());', older);
    await pluginOf('unused', 'trace.Trace("ran");');
    await build(
      root,
      'Contoso.Plugins',
      plugin('trace.Trace(Holder.Value);') +
        ' namespace Contoso { static class Holder { public static readonly string Value = Ctso.Shared.Version(); } }',
      { into: 'static', references: [clrSdk(), older] },
    );
    const run = async (into, length, persistentHost) =>
      tracesOf(
        await prepareClrRuntime(
          descriptor(root, {
            assembly: into + '/Contoso.Plugins.dll',
            dependencies: [`2.0.0.0/${name}.dll`],
            cacheRoot: longPath(root, length),
            persistentHost,
          }),
        ),
      );
    // The folder of a pooled host has a shorter name than the one a fresh host runs from.
    for (const [into, length, persistentHost] of [
      ['current', 171, true],
      ['earlier', 171, true],
      ['earlier', 143, false],
      ['static', 171, true],
    ]) {
      assert.deepEqual(await run(into, length, persistentHost), ['2.0.0.0']);
      await assert.rejects(run(into, length + 1, persistentHost), {
        message: `Could not load ${name}.dll: its path is 260 characters long. Use a shorter project or cache path.`,
      });
    }
    assert.deepEqual(await run('unused', 172, true), ['ran']);
  },
);

test(
  'an SDK without the plug-in context the host implements is refused with the version to restore',
  { skip: CLR_SKIP },
  async (t) => {
    const root = await folder(t);
    const assembly = await build(root, 'Contoso.Plugins', 'public sealed class Unused {}');
    const old = await build(
      root,
      'Microsoft.Xrm.Sdk',
      'namespace Microsoft.Xrm.Sdk { public interface IPlugin {} public interface IPluginExecutionContext {} }',
      { into: 'old' },
    );
    const compiled = [];
    const read = async (file) => ({ path: file, bytes: await fs.readFile(file) });
    const files = { assembly: await read(assembly), sdk: await read(old) };
    assert.throws(() => buildClrRuntime(descriptor(root), files, { run: (...call) => compiled.push(call) }), {
      message:
        /^Microsoft\.Xrm\.Sdk\.dll is too old for the plug-in host: .*IPluginExecutionContext4.*Microsoft\.CrmSdk\.CoreAssemblies 9\.0\.2\.49 or later/,
    });
    assert.deepEqual(compiled, [], 'the compiler does not start');
  },
);

test('an SDK package without a net462 assembly is named when no other SDK is found', async (t) => {
  const root = await folder(t);
  const packages = path.join(root, 'packages');
  await fs.mkdir(path.join(packages, 'microsoft.crmsdk.coreassemblies/9.0.2.1/lib/net452'), { recursive: true });
  assert.throws(() => resolveXrmSdk({ env: { NUGET_PACKAGES: packages }, fixture: path.join(root, 'absent.dll') }), {
    message: /version 9\.0\.2\.49 or later\. The restored 9\.0\.2\.1 has no lib\/net462/,
  });
});

// The exported step 3 of the plug-in fixture, from a project folder below `project`.
async function createThroughProject(t, fixture, initial, project, options = {}) {
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    initial,
    watch: false,
    projectRoot: project,
    ...options,
  });
  ownedFixture(t).add(() => app.close());
  const response = await fetch(app.url + '/_api/fx_widgets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ fx_title: 'Linked' }),
  });
  const { diagnostics } = await (await fetch(app.url + '/__sim/api/diagnostics')).json();
  const result = {
    status: response.status,
    note: app.store.snapshot().tables.fx_widget?.at(-1)?.fx_note ?? null,
    // A descriptor that cannot be prepared leaves its step to the uploaded assembly, which would hide the failure.
    failure:
      diagnostics.find((note) => ['PLUGIN_CLR_LOAD_FAILED', 'PLUGIN_CLR_PREPARATION_FAILED'].includes(note.code))
        ?.message ?? null,
  };
  await app.close();
  return result;
}

test(
  'plug-ins run in a project reached through a linked folder; a link inside the project is refused by name',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await pluginFixture(t),
      initial = fixture.app.store.snapshot();
    await fixture.app.close();
    await disableSteps(fixture.solution, 4, 11);
    const assembly = await build(
      fixture.dir,
      'Invented.WidgetRules',
      `using System; using Microsoft.Xrm.Sdk; ${version('1.0.0.0')} namespace Invented.WidgetRules { public sealed class Validate : IPlugin { public void Execute(IServiceProvider services) { var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext)); ((Entity)context.InputParameters["Target"])["fx_note"] = "ran"; } } }`,
      { references: [clrSdk()] },
    );
    await registerAssemblyFile(fixture.solution, await fs.readFile(assembly));
    const real = path.join(fixture.dir, 'real', 'project'),
      linked = path.join(fixture.dir, 'linked');
    await fs.mkdir(real, { recursive: true });
    await fs.symlink(path.dirname(real), linked, DIRECTORY_LINK);
    const project = path.join(linked, 'project');
    const ran = { status: 204, note: 'ran', failure: null };
    assert.deepEqual(await createThroughProject(t, fixture, initial, project), ran);

    // A trusted descriptor names its cache folder through the same link.
    const pack = path.join(fixture.dir, 'pack.mjs');
    const described = descriptor(fixture.dir, {
      assembly: 'Invented.WidgetRules.dll',
      typeName: 'Invented.WidgetRules.Validate',
      cacheRoot: path.join(project, '.paqvilo', 'described'),
      defaultMode: 'clr',
    });
    await fs.writeFile(path.join(fixture.dir, 'runtimes.json'), JSON.stringify({ [pluginId(3)]: described }));
    await fs.writeFile(
      pack,
      `import fs from 'node:fs';
const pluginRuntimes = JSON.parse(fs.readFileSync(new URL('./runtimes.json', import.meta.url), 'utf8'));
export default { id: 'ctso-linked', name: 'Linked', description: 'Invented', matches: () => true, presets: () => ({}), pluginRuntimes };`,
    );
    assert.deepEqual(
      await createThroughProject(t, fixture, initial, project, { dataPacks: [{ id: 'ctso-linked', module: pack }] }),
      ran,
    );
    await fs.access(path.join(real, '.paqvilo', 'described'));

    const cache = path.join(real, '.paqvilo', 'plugin-assemblies'),
      elsewhere = path.join(fixture.dir, 'elsewhere');
    await fs.rm(cache, { recursive: true, force: true });
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, cache, DIRECTORY_LINK);
    assert.deepEqual(await createThroughProject(t, fixture, initial, project), {
      status: 400,
      note: null,
      failure: 'CLR cache root cannot use a symlink: "plugin-assemblies" is a link or no folder.',
    });
    assert.deepEqual(await fs.readdir(elsewhere), []);
  },
);

test('the SDK is found through a linked NuGet folder', { skip: CLR_SKIP }, async (t) => {
  const root = await folder(t),
    moved = path.join(root, 'moved'),
    linked = path.join(root, 'linked');
  await fs.mkdir(moved);
  await fs.copyFile(clrSdk(), path.join(moved, 'Microsoft.Xrm.Sdk.dll'));
  await fs.symlink(moved, linked, DIRECTORY_LINK);
  const assembly = await build(root, 'Contoso.Plugins', plugin('trace.Trace("ran");'), { references: [clrSdk()] });
  const run = await runUploaded(root, assembly, { sdkAssembly: path.join(linked, 'Microsoft.Xrm.Sdk.dll') });
  assert.deepEqual(run.traces, ['ran']);
});
