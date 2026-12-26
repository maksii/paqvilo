// @test-kind contract: user decision 2026-10-30 (C08 "Run by default"): a registered step on uploaded assembly bytes runs in the CLR host without a trust step; the load-failure message wording is a local model
// Registered plug-in assemblies uploaded through the registration Web API run like native: the step changes data, a package's
// dependent assembly resolves, updated content runs the new code, and a step whose assembly cannot load fails with 0x80040224
// and rolls its operation back. Invented schema, assemblies and identities only.
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { overlayRegisteredSteps } from '../lib/dataverse-plugin-registration.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { releaseStaleUploadedRuntimes, releaseUploadedRuntime, resolveXrmSdk } from '../lib/plugin-uploaded.mjs';
import { settleClrReleases } from '../lib/plugin-clr.mjs';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { CLR_SKIP, clrSdk, compileClr, strongNameKey } from './fixtures/clr-sdk.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const APP = '77777777-7777-7777-7777-7777777777c8';
const SECRET = 'PAQVILO_UPLOADED_PLUGIN_SECRET';

// A PreOperation Create plug-in that rewrites the name with `expression` (over the submitted `name`).
const stamp = (namespace, expression) => `using System; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.6.2")]
namespace ${namespace} {
  public sealed class NameStamp : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var target = (Entity)context.InputParameters["Target"];
      var name = target.GetAttributeValue<string>("contoso_name");
      target["contoso_name"] = ${expression};
    }
  }
}`;

// A custom API main operation (Reply = Text + "-api") and a PostOperation step that refuses unless the platform's
// ChangedEntityTypes shared variable (on the root ancestor, its main operation) is a Dictionary<string, string> holding
// the written user-owned table.
const platform = `using System; using System.Collections.Generic; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Contoso.Platform {
  public sealed class Echo : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      context.OutputParameters["Reply"] = (string)context.InputParameters["Text"] + "-api";
    }
  }
  public sealed class ChangedTypes : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var changed = context.ParentContext.SharedVariables["ChangedEntityTypes"];
      if (!(changed is Dictionary<string, string>)) throw new InvalidPluginExecutionException("ChangedEntityTypes is " + changed.GetType().FullName);
      if (((Dictionary<string, string>)changed)["contoso_gadget"] != "Update") throw new InvalidPluginExecutionException("ChangedEntityTypes lost its entry");
    }
  }
}`;

describe('uploaded plug-in assemblies run by default', { skip: CLR_SKIP }, () => {
  const uploads = {};
  const diagnostics = [];
  const created = [];
  const bytes = {};
  // The host's uploadedAssemblies setting and /_sim/ choices, as organization-host.mjs passes them.
  const setting = { uploadedAssemblies: 'clr', overrides: {} };
  let work, store, api, backend, origin, token, runtimes, items, createFilter, createMessage;

  const call = (url, { method = 'GET', body } = {}) =>
    fetch(`${origin}/api/data/v9.2/${url}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const idOf = (response) => /\(([^)]+)\)/.exec(response.headers.get('OData-EntityId'))[1];
  async function post(set, body) {
    const response = await call(set, { method: 'POST', body });
    assert.equal(response.status, 204, await response.clone().text());
    return idOf(response);
  }
  const typeOf = (assembly) =>
    store.tableRows('plugintype').find((row) => String(row.pluginassemblyid?.id ?? row.pluginassemblyid) === assembly);
  async function registerStep(type) {
    const id = await post('sdkmessageprocessingsteps', {
      name: 'Uploaded stamp',
      stage: 20,
      mode: 0,
      rank: 1,
      'sdkmessageid@odata.bind': `/sdkmessages(${createMessage})`,
      'sdkmessagefilterid@odata.bind': `/sdkmessagefilters(${createFilter})`,
      'plugintypeid@odata.bind': `/plugintypes(${type})`,
      'eventhandler_plugintype@odata.bind': `/plugintypes(${type})`,
    });
    created.push(id);
    return id;
  }
  async function createWidget(name) {
    const response = await call('contoso_widgets', { method: 'POST', body: { contoso_name: name } });
    return { response, id: response.status === 204 ? idOf(response) : null };
  }
  const nameOf = async (id) => (await (await call(`contoso_widgets(${id})?$select=contoso_name`)).json()).contoso_name;

  before(async () => {
    work = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-uploaded-'));
    uploads.cacheRoot = path.join(work, 'cache');
    uploads.sdkAssembly = clrSdk();
    const key = strongNameKey(path.join(work, 'contoso.snk'));
    const build = (name, source, options = {}) => {
      const file = path.join(work, `${name}.cs`);
      fs.mkdirSync(path.join(work, options.folder ?? ''), { recursive: true });
      fs.writeFileSync(file, source);
      const out = path.join(work, options.folder ?? '', `${options.assembly ?? name}.dll`);
      compileClr(file, out, {
        references: [uploads.sdkAssembly, ...(options.references ?? [])],
        keyFile: options.keyFile,
      });
      return fs.readFileSync(out);
    };
    bytes.v1 = build('Contoso.Uploaded', stamp('Contoso.Uploaded', 'name + "-v1"'), { keyFile: key });
    bytes.v2 = build('Contoso.Uploaded', stamp('Contoso.Uploaded', 'name + "-v2"'), { keyFile: key, folder: 'v2' });
    bytes.unloadable = build('Contoso.Unloadable', stamp('Contoso.Unloadable', 'name + "-never"'), { keyFile: key });
    bytes.placeholder = build('Contoso.Placeholder', stamp('Contoso.Placeholder', 'name + "-never"'), { keyFile: key });
    bytes.unrun = build('Contoso.Unrun', stamp('Contoso.Unrun', 'name + "-never"'), { keyFile: key });
    bytes.platform = build('Contoso.Platform', platform, { keyFile: key });
    const helper = path.join(work, 'Contoso.Packaged.Helpers.dll');
    bytes.helpers = build(
      'Contoso.Packaged.Helpers',
      'namespace Contoso.Packaged.Helpers { public static class Suffix { public const string Value = "-helper"; public static string Of(string name) { return name + Value; } } }',
    );
    bytes.packaged = build('Contoso.Packaged', stamp('Contoso.Packaged', 'Contoso.Packaged.Helpers.Suffix.Of(name)'), {
      references: [helper],
    });

    process.env[SECRET] = 'uploaded-secret';
    const state = emptyState();
    state.mappings.contoso_widget = {
      logicalName: 'contoso_widget',
      entitySet: 'contoso_widgets',
      idColumn: 'contoso_widgetid',
      nameColumn: 'contoso_name',
      userConfigured: true,
      fields: { contoso_name: { dataverseType: 'nvarchar' } },
      relationships: {},
    };
    state.tables.contoso_widget = [];
    state.mappings.contoso_gadget = {
      logicalName: 'contoso_gadget',
      entitySet: 'contoso_gadgets',
      idColumn: 'contoso_gadgetid',
      nameColumn: 'contoso_name',
      ownership: 'UserOwned',
      userConfigured: true,
      fields: { contoso_name: { dataverseType: 'nvarchar' } },
      relationships: {},
    };
    state.tables.contoso_gadget = [];
    store = await new DataStore({ state }).init();
    runtimes = new Map();
    api = await startDataverseApi({
      store,
      settings: dataverseSettings({
        enabled: true,
        applications: [
          { appId: APP, displayName: 'Uploader', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
        ],
      }),
      log: () => {},
      // The custom API extension shares the step runtime cache, as the host wires it (source-organization-extensions.mjs).
      extensions: [
        ...EXTENSIONS,
        {
          name: 'customapi',
          install: (installed) =>
            installCustomApis(
              { ...installed, change: (fn) => fn() },
              {
                runtimes,
                get uploadedAssemblies() {
                  return setting.uploadedAssemblies;
                },
              },
            ).ready,
        },
      ],
    });
    origin = api.origin;
    token = (
      await (
        await fetch(`${origin}/${api.tenantId}/oauth2/v2.0/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: APP,
            client_secret: process.env[SECRET],
            scope: `${origin}/.default`,
          }),
        })
      ).json()
    ).access_token;
    createMessage = store.tableRows('sdkmessage').find((row) => row.name === 'Create').sdkmessageid;
    createFilter = store
      .tableRows('sdkmessagefilter')
      .find(
        (row) => row.sdkmessageid === createMessage && row.primaryobjecttypecode === 'contoso_widget',
      ).sdkmessagefilterid;
    // The host's wiring (organization-host.mjs): the registered rows are the step list; no handler, descriptor or mode choice.
    items = () =>
      pluginCatalogue({
        plugins: overlayRegisteredSteps({ steps: [] }, store),
        runtimes,
        overrides: setting.overrides,
        uploadedAssemblies: setting.uploadedAssemblies,
      });
    backend = await createOrganizationBackend({
      store,
      items,
      runtimes,
      clrUploads: uploads,
      diagnostic: (entry) => diagnostics.push(entry),
    });
  });

  after(async () => {
    await backend?.close();
    await api?.close();
    delete process.env[SECRET];
    if (work) await removeFixtureDirectory(work);
  });

  afterEach(async () => {
    for (const id of created.splice(0)) await call(`sdkmessageprocessingsteps(${id})`, { method: 'DELETE' });
    diagnostics.length = 0;
  });

  it('a step on assembly bytes uploaded through the Web API runs them and changes the data, then updated content runs the new code', async () => {
    const assembly = await post('pluginassemblies', { isolationmode: 2, content: bytes.v1.toString('base64') });
    const type = await post('plugintypes', {
      typename: 'Contoso.Uploaded.NameStamp',
      name: 'Contoso.Uploaded.NameStamp',
      'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly})`,
    });
    const step = await registerStep(type);
    const item = items().find((entry) => entry.id === step);
    assert.equal(item.mode, 'clr', 'no /_sim/ choice or trusted descriptor is needed');
    const first = await createWidget('alpha');
    assert.equal(first.response.status, 204, await first.response.clone().text());
    assert.equal(await nameOf(first.id), 'alpha-v1');
    assert.ok(diagnostics.some((entry) => entry.code === 'PLUGIN_STEP_CLR_EXECUTED' && entry.stepId === step));
    const prepared = runtimes.get(step).directory;
    assert.ok(prepared.startsWith(fs.realpathSync(uploads.cacheRoot)), 'the bytes are prepared under the cache root');

    const updated = await call(`pluginassemblies(${assembly})`, {
      method: 'PATCH',
      body: { content: bytes.v2.toString('base64') },
    });
    assert.equal(updated.status, 204, await updated.clone().text());
    const second = await createWidget('beta');
    assert.equal(second.response.status, 204, await second.response.clone().text());
    assert.equal(await nameOf(second.id), 'beta-v2', 'the updated content runs');
    assert.notEqual(runtimes.get(step).directory, prepared, 'the changed content was prepared again');
    // The pipeline replaced the runtime synchronously; its directory's removal settles on its own.
    await settleClrReleases(runtimes);
    assert.equal(fs.existsSync(prepared), false, 'the runtime of the old content was closed');

    // Deleting the step closes its runtime (the host sweeps on every catalogue rebuild).
    const current = runtimes.get(step).directory;
    assert.equal((await call(`sdkmessageprocessingsteps(${step})`, { method: 'DELETE' })).status, 204);
    created.splice(created.indexOf(step), 1);
    releaseStaleUploadedRuntimes(store, runtimes, items());
    assert.equal(runtimes.has(step), false);
    await settleClrReleases(runtimes);
    assert.equal(fs.existsSync(current), false);
  });

  // @test-kind parity: native trial captures native-trial and native-trial-r2 (dataverse-recorder round 2, n3-package): a step on a packaged type runs and the package's dependent unsigned assembly resolves at execution
  it("a plug-in package's other lib assembly resolves as the plug-in's dependency", async () => {
    const nuspec = Buffer.from(
      '<?xml version="1.0"?><package><metadata><id>Contoso.Packaged</id><version>1.0.0</version></metadata></package>',
    );
    const content = zipOf([
      { name: 'Contoso.Packaged.nuspec', data: nuspec },
      { name: 'lib/net462/Contoso.Packaged.dll', data: bytes.packaged },
      { name: 'lib/net462/Contoso.Packaged.Helpers.dll', data: bytes.helpers },
    ]).toString('base64');
    const pkg = await post('pluginpackages', { content });
    const assembly = store
      .tableRows('pluginassembly')
      .find((row) => String(row.packageid?.id ?? row.packageid).toLowerCase() === pkg.toLowerCase());
    await registerStep(typeOf(assembly.pluginassemblyid).plugintypeid);
    const { response, id } = await createWidget('gamma');
    assert.equal(response.status, 204, await response.clone().text());
    assert.equal(await nameOf(id), 'gamma-helper');
  });

  let platformId;
  // @parity-evidence: recorded on a hosted environment (2026-12-23, two runs): a create of an assembly without isolationmode is refused, so the setup sends 2; the assertions are unchanged
  const platformAssembly = async () =>
    (platformId ??= await post('pluginassemblies', { isolationmode: 2, content: bytes.platform.toString('base64') }));
  // Registers plug-in type `typename` on `assembly` and an unbound custom API (Text in, Reply out) whose main operation it is.
  async function customApi(uniquename, assembly, typename) {
    const type = await post('plugintypes', {
      typename,
      name: typename,
      'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly})`,
    });
    await post('customapis', {
      uniquename,
      name: uniquename,
      displayname: uniquename,
      description: 'Invented uploaded main operation',
      bindingtype: 0,
      isfunction: false,
      allowedcustomprocessingsteptype: 2,
      'PluginTypeId@odata.bind': `/plugintypes(${type})`,
      CustomAPIRequestParameters: [
        { uniquename: 'Text', name: `${uniquename}.Text`, displayname: 'Text', description: 'Text', type: 10 },
      ],
      CustomAPIResponseProperties: [
        { uniquename: 'Reply', name: `${uniquename}.Reply`, displayname: 'Reply', description: 'Reply', type: 10 },
      ],
    });
    return type;
  }

  // @test-kind contract: user decision 2026-10-30 (C08 "Run by default"): a custom API main operation on uploaded bytes runs without a trusted descriptor; the load fault is the step's local model
  it('a custom API whose plug-in type is in uploaded content runs those bytes as its main operation, and faults 0x80040224 while they cannot load', async () => {
    await customApi('contoso_Echo', await platformAssembly(), 'Contoso.Platform.Echo');
    const previous = uploads.sdkAssembly;
    uploads.sdkAssembly = path.join(uploads.cacheRoot, 'missing', 'Microsoft.Xrm.Sdk.dll');
    try {
      const refused = await call('contoso_Echo', { method: 'POST', body: { Text: 'hello' } });
      assert.equal(refused.status, 400, await refused.clone().text());
      const { error } = await refused.json();
      assert.equal(error.code, '0x80040224');
      assert.match(error.message, /Contoso\.Platform\.Echo/);
    } finally {
      uploads.sdkAssembly = previous;
    }
    const answer = await call('contoso_Echo', { method: 'POST', body: { Text: 'hello' } });
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal((await answer.json()).Reply, 'hello-api', 'no trusted descriptor is needed');
    const api = store.tableRows('customapi').find((row) => row.uniquename === 'contoso_Echo');
    assert.ok(runtimes.get(api.customapiid).directory.startsWith(fs.realpathSync(uploads.cacheRoot)));
    releaseStaleUploadedRuntimes(store, runtimes, items());
    assert.ok(runtimes.has(api.customapiid), 'the host sweep keeps the main operation runtime of a live custom API');
  });

  // @test-kind contract: the uploadedAssemblies setting: placeholder answers a custom API main operation on uploaded bytes as one without a plug-in type
  it('uploadedAssemblies placeholder answers a custom API on uploaded bytes without running them', async () => {
    const assembly = await post('pluginassemblies', { isolationmode: 2, content: bytes.unrun.toString('base64') });
    await customApi('contoso_Unrun', assembly, 'Contoso.Unrun.NameStamp');
    const previous = uploads.sdkAssembly;
    uploads.sdkAssembly = path.join(uploads.cacheRoot, 'missing', 'Microsoft.Xrm.Sdk.dll');
    setting.uploadedAssemblies = 'placeholder';
    try {
      const answer = await call('contoso_Unrun', { method: 'POST', body: { Text: 'hello' } });
      assert.equal(answer.status, 200, await answer.clone().text());
      assert.equal((await answer.json()).Reply ?? null, null, 'no main operation output without its bytes');
      setting.uploadedAssemblies = 'clr';
      const run = await call('contoso_Unrun', { method: 'POST', body: { Text: 'hello' } });
      assert.equal(run.status, 400, 'clr runs the bytes, which cannot load without the SDK');
      assert.equal((await run.json()).error.code, '0x80040224');
    } finally {
      uploads.sdkAssembly = previous;
      setting.uploadedAssemblies = 'clr';
    }
  });

  // @test-kind observation: native recorder capture native-r2 (crud, depth, upsert, bulk; every ChangedEntityTypes value, Create/40 at depth 1 included) types it System.Collections.Generic.Dictionary<System.String,System.String>; the first capture predates value typing
  it('a PostOperation step reads the platform ChangedEntityTypes as a Dictionary<string, string>', async () => {
    const assembly = await platformAssembly();
    const type = await post('plugintypes', {
      typename: 'Contoso.Platform.ChangedTypes',
      name: 'Contoso.Platform.ChangedTypes',
      'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly})`,
    });
    const filter = store
      .tableRows('sdkmessagefilter')
      .find((row) => row.sdkmessageid === createMessage && row.primaryobjecttypecode === 'contoso_gadget');
    created.push(
      await post('sdkmessageprocessingsteps', {
        name: 'Uploaded changed types',
        stage: 40,
        mode: 0,
        rank: 1,
        'sdkmessageid@odata.bind': `/sdkmessages(${createMessage})`,
        'sdkmessagefilterid@odata.bind': `/sdkmessagefilters(${filter.sdkmessagefilterid})`,
        'eventhandler_plugintype@odata.bind': `/plugintypes(${type})`,
      }),
    );
    const response = await call('contoso_gadgets', { method: 'POST', body: { contoso_name: 'one' } });
    assert.equal(response.status, 204, await response.clone().text());
  });

  // @test-kind contract: user decision 2026-10-30 (C08): an uploaded assembly that cannot load faults 0x80040224 and rolls back; the message wording is a local model
  it('without a Microsoft.Xrm.Sdk the step fails with the plug-in load fault 0x80040224 and the create rolls back', async () => {
    const previous = uploads.sdkAssembly;
    uploads.sdkAssembly = path.join(uploads.cacheRoot, 'missing', 'Microsoft.Xrm.Sdk.dll');
    try {
      const assembly = await post('pluginassemblies', {
        isolationmode: 2,
        content: bytes.unloadable.toString('base64'),
      });
      const type = await post('plugintypes', {
        typename: 'Contoso.Unloadable.NameStamp',
        name: 'Contoso.Unloadable.NameStamp',
        'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly})`,
      });
      await registerStep(type);
      const before = store.tableRows('contoso_widget').length;
      const { response } = await createWidget('delta');
      assert.equal(response.status, 400);
      const { error } = await response.json();
      assert.equal(error.code, '0x80040224');
      assert.match(error.message, /Contoso\.Unloadable\.NameStamp/);
      assert.match(error.message, /Contoso\.Unloadable/);
      assert.equal(store.tableRows('contoso_widget').length, before, 'the create rolled back');
      assert.ok(diagnostics.some((entry) => entry.code === 'PLUGIN_CLR_LOAD_FAILED'));
    } finally {
      uploads.sdkAssembly = previous;
    }
  });
  // @test-kind contract: the uploadedAssemblies setting (catalogue or project): placeholder keeps steps on uploaded bytes placeholders, a /_sim/ choice still selects clr
  it('uploadedAssemblies placeholder keeps a step on uploaded bytes a placeholder, and a /_sim/ choice still runs it', async () => {
    const previous = uploads.sdkAssembly;
    uploads.sdkAssembly = path.join(uploads.cacheRoot, 'missing', 'Microsoft.Xrm.Sdk.dll');
    setting.uploadedAssemblies = 'placeholder';
    try {
      const assembly = await post('pluginassemblies', {
        isolationmode: 2,
        content: bytes.placeholder.toString('base64'),
      });
      const type = await post('plugintypes', {
        typename: 'Contoso.Placeholder.NameStamp',
        name: 'Contoso.Placeholder.NameStamp',
        'pluginassemblyid@odata.bind': `/pluginassemblies(${assembly})`,
      });
      const step = await registerStep(type);
      const item = items().find((entry) => entry.id === step);
      assert.deepEqual(
        { mode: item.mode, defaultMode: item.defaultMode, source: item.defaultModeSource },
        { mode: 'placeholder', defaultMode: 'placeholder', source: 'uploadedAssemblies' },
      );
      const { response, id } = await createWidget('placeholder');
      assert.equal(response.status, 204, await response.clone().text());
      assert.equal(await nameOf(id), 'placeholder', 'the placeholder step changed nothing');
      setting.overrides = { [item.key]: { mode: 'clr' } };
      const chosen = await createWidget('chosen');
      assert.equal(chosen.response.status, 400, 'the /_sim/ choice runs the bytes, which cannot load without the SDK');
      assert.equal((await chosen.response.json()).error.code, '0x80040224');
    } finally {
      uploads.sdkAssembly = previous;
      setting.uploadedAssemblies = 'clr';
      setting.overrides = {};
    }
  });
});

// @test-kind contract: the documented Microsoft.Xrm.Sdk discovery order for uploaded assemblies (mirage/docs/dataverse-plugins.md)
describe('Microsoft.Xrm.Sdk discovery for uploaded assemblies', () => {
  it('takes the explicit path, then PAQVILO_XRM_SDK, then the newest NuGet copy; an explicit missing path fails', async () => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-xrm-sdk-'));
    after(() => removeFixtureDirectory(root));
    const sdk = (version) => {
      const file = path.join(
        root,
        'nuget',
        'microsoft.crmsdk.coreassemblies',
        version,
        'lib',
        'net462',
        'Microsoft.Xrm.Sdk.dll',
      );
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'invented');
      return file;
    };
    sdk('9.0.2.9');
    const newest = sdk('9.0.2.10');
    const env = { NUGET_PACKAGES: path.join(root, 'nuget') };
    assert.equal(resolveXrmSdk({ env }), newest);
    assert.equal(resolveXrmSdk({ env: { ...env, PAQVILO_XRM_SDK: sdk('1.0.0') } }), path.resolve(sdk('1.0.0')));
    assert.equal(resolveXrmSdk({ sdkAssembly: newest, env: { PAQVILO_XRM_SDK: 'ignored' } }), newest);
    assert.throws(
      () => resolveXrmSdk({ env: { ...env, PAQVILO_XRM_SDK: path.join(root, 'absent.dll') } }),
      /PAQVILO_XRM_SDK/,
    );
  });
});

// @test-kind contract: closing an uploaded runtime is the prepared-runtime release: its directory goes once its hosts are verified stopped
describe('uploaded runtime release', () => {
  it('removes the prepared directory through the prepared-runtime release once its hosts are verified stopped', async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-uploaded-release-'));
    ownedFixture(t).remove(() => removeFixtureDirectory(root));
    const directory = path.join(root, 'clr-uploaded');
    fs.mkdirSync(directory);
    const step = '30000000-0000-4000-8000-0000000000c8',
      runtimes = new Map([[step, { uploaded: true, directory, descriptor: { cacheRoot: root } }]]),
      closed = [],
      notes = [];
    await releaseUploadedRuntime(runtimes, step, (note) => notes.push(note), {
      closeHostPool: ({ runtime }) => closed.push(runtime.directory) && { closed: 1, allAbsenceVerified: true },
    });
    assert.deepEqual(closed, [directory], 'the given closeHostPool stops the runtime hosts');
    assert.deepEqual(notes, [], 'no cleanup is reported');
    assert.equal(fs.existsSync(directory), false, 'the directory is removed');
  });

  it('keeps the prepared directory and reports it while a host is not verified stopped', async (t) => {
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-uploaded-release-'));
    t.after(() => removeFixtureDirectory(root));
    const directory = path.join(root, 'clr-uploaded');
    fs.mkdirSync(directory);
    const step = '30000000-0000-4000-8000-0000000000c9',
      runtimes = new Map([[step, { uploaded: true, directory, descriptor: { cacheRoot: root } }]]),
      notes = [];
    releaseUploadedRuntime(runtimes, step, (note) => notes.push(note), {
      closeHostPool: () => ({ closed: 1, allAbsenceVerified: false }),
    });
    assert.equal(runtimes.has(step), false, 'the step no longer maps the runtime');
    assert.equal(fs.existsSync(directory), true, 'the directory is kept while its host is not verified stopped');
    assert.deepEqual(
      notes.map((note) => note.code),
      ['PLUGIN_CLR_CLEANUP'],
      'the kept directory is reported once',
    );
    assert.match(notes[0].message, /^CLR host not verified stopped; runtime cache directory kept: clr-uploaded$/);
  });
});
