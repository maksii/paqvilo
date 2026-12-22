// @test-kind unproven: local rule for a step that runs while its assembly content or registration changes (it ends in the version it started in, new calls run the new one); no hosted capture of such a deployment
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clrHostPoolStatus } from '../lib/plugin-clr.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr, strongNameKey } from './fixtures/clr-sdk.mjs';
import { clrId, clrSolution } from './support/clr-solution.mjs';

const ASSEMBLY = clrId(700);
const TYPE = clrId(701);
const NOW = clrId(702);
const LATER = clrId(703);
// "version" names the running version. "wait <gate>" marks itself started, waits until <gate>/go exists and then ends:
// the asynchronous step with a row, the synchronous one with its version. <gate>/crash ends the host process instead.
const source = (version) => `using System; using System.IO; using System.Threading; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Contoso.Signed { public class Do : IPlugin { public void Execute(IServiceProvider services) {
  var ctx = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
  var svc = ((IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory))).CreateOrganizationService(null);
  var text = ((Entity)ctx.InputParameters["Target"]).GetAttributeValue<string>("description") ?? "";
  if (text == "version" && ctx.Mode == 0) throw new InvalidPluginExecutionException("${version}");
  if (!text.StartsWith("wait" + ctx.Mode + " ")) return;
  var gate = text.Substring(6);
  File.WriteAllText(Path.Combine(gate, "started"), "");
  while (!File.Exists(Path.Combine(gate, "go"))) Thread.Sleep(10);
  if (File.Exists(Path.Combine(gate, "crash"))) Environment.Exit(3);
  if (ctx.Mode == 0) throw new InvalidPluginExecutionException("${version}");
  var row = new Entity("contact"); row["lastname"] = "${version}"; svc.Create(row);
} } }`;
const exists = (file) =>
  fs.access(file).then(
    () => true,
    () => false,
  );
async function until(check) {
  for (;;) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function host(t) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-redeploy-')));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  const gates = [];
  const open = (gate) => fs.writeFile(path.join(gate, 'go'), '');
  // A failed assertion must not leave a step waiting: this runs before the application closes.
  ownedFixture(t).add(() => Promise.all(gates.map(open)));
  const { app, call, dir } = await clrSolution(t, {
    options: { projectRoot: root },
    source:
      'public class Idle : Step { protected override void Run(IPluginExecutionContext c, IOrganizationService s) {} }',
    types: ['Idle'],
    steps: [],
  });
  const key = strongNameKey(path.join(dir, 'key.snk'));
  const contents = {};
  for (const version of ['v1', 'v2']) {
    const folder = path.join(dir, version);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, 'Do.cs'), source(version));
    const library = path.join(folder, 'Contoso.Signed.dll');
    compileClr(path.join(folder, 'Do.cs'), library, { references: [clrSdk()], keyFile: key });
    contents[version] = (await fs.readFile(library)).toString('base64');
  }
  const write = async (method, suffix, body) => {
    const response = await call(method, suffix, body);
    assert.equal(response.status, 204, `${method} ${suffix}: ${await response.text()}`);
  };
  const rows = async (suffix) => (await (await call('GET', suffix)).json()).value;
  await write('POST', 'pluginassemblies', {
    pluginassemblyid: ASSEMBLY,
    name: 'Contoso.Signed',
    content: contents.v1,
    isolationmode: 2,
    sourcetype: 0,
  });
  await write('POST', 'plugintypes', {
    plugintypeid: TYPE,
    typename: 'Contoso.Signed.Do',
    friendlyname: 'Do',
    name: 'Contoso.Signed.Do',
    'pluginassemblyid@odata.bind': `/pluginassemblies(${ASSEMBLY})`,
  });
  const [{ sdkmessageid }] = await rows("sdkmessages?$select=sdkmessageid&$filter=name eq 'Create'");
  const [{ sdkmessagefilterid }] = await rows(
    `sdkmessagefilters?$select=sdkmessagefilterid&$filter=_sdkmessageid_value eq ${sdkmessageid} and primaryobjecttypecode eq 'account'`,
  );
  for (const [mode, id] of [NOW, LATER].entries())
    await write('POST', 'sdkmessageprocessingsteps', {
      sdkmessageprocessingstepid: id,
      name: `Do ${mode}`,
      mode,
      stage: 40,
      rank: 1,
      supporteddeployment: 0,
      'plugintypeid@odata.bind': `/plugintypes(${TYPE})`,
      'sdkmessageid@odata.bind': `/sdkmessages(${sdkmessageid})`,
      'sdkmessagefilterid@odata.bind': `/sdkmessagefilters(${sdkmessagefilterid})`,
    });
  const answer = async (description) => {
    const response = await call('POST', 'accounts', { name: 'Contoso', description });
    return response.status === 204 ? null : (await response.json()).error.message;
  };
  // Starts one step of a mode and answers once it runs: { done, go() }, `done` being the answer to the write.
  const running = async (mode) => {
    const gate = path.join(dir, `gate-${gates.length}`);
    await fs.mkdir(gate);
    gates.push(gate);
    const done = answer(`wait${mode} ${gate}`);
    await until(() => exists(path.join(gate, 'started')));
    const crash = () => fs.writeFile(path.join(gate, 'crash'), '').then(() => open(gate));
    return { done, crash, go: () => open(gate) };
  };
  const caches = async () =>
    (await fs.readdir(path.join(root, '.paqvilo', 'plugin-assemblies'))).filter((name) => name.startsWith('clr-'));
  return {
    app,
    write,
    running,
    caches,
    version: () => answer('version'),
    deploy: (version) => write('PATCH', `pluginassemblies(${ASSEMBLY})`, { content: contents[version] }),
    names: async () => (await rows('contacts?$select=lastname')).map((row) => row.lastname),
  };
}

test(
  'new assembly content is registered while a synchronous step of the old one runs',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, version, running, deploy, caches } = await host(t);
    assert.equal(await version(), 'v1');
    const step = await running(0);
    await deploy('v2');
    assert.equal(clrHostPoolStatus().length, 1, 'the old host runs on');
    assert.ok((await caches()).length > 0);
    assert.equal(await version(), 'v2', 'a new call runs the new version at once');
    await step.go();
    assert.equal(await step.done, 'v1', 'the running step ends in the version it started in');
    assert.equal(clrHostPoolStatus().length, 1, 'the host of the old version is gone');
    assert.equal(await version(), 'v2');
    const crashing = await running(0);
    await deploy('v1');
    await crashing.crash();
    assert.match(await crashing.done, /Sandbox Worker process crashed/);
    assert.deepEqual(clrHostPoolStatus(), []);
    assert.equal(await version(), 'v1', 'a host that ends by itself settles its release too');
    await app.close();
    assert.deepEqual(clrHostPoolStatus(), []);
    assert.deepEqual(await caches(), []);
  },
);

test(
  'a running asynchronous step keeps its write when its content or registration goes',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, version, write, running, deploy, names, caches } = await host(t);
    const first = await running(1);
    assert.equal(await first.done, null);
    await deploy('v2');
    await deploy('v1');
    assert.equal(await version(), 'v1', 'the same bytes run again beside the host that still ends');
    await first.go();
    assert.deepEqual(await until(async () => ((await names()).length ? names() : null)), ['v1']);
    const second = await running(1);
    await write('DELETE', `sdkmessageprocessingsteps(${LATER})`);
    await second.go();
    await until(async () => (await names()).length === 2);
    const third = await running(0);
    await deploy('v2');
    // The organization closes while the released host still runs its step.
    const closed = app.close();
    await third.go();
    await Promise.all([closed, third.done.catch(() => null)]);
    assert.deepEqual(clrHostPoolStatus(), []);
    assert.deepEqual(await caches(), []);
  },
);
