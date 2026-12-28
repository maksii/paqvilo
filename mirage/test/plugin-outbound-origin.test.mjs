// @test-kind contract: Paqvilo's ${origin} placeholder in pluginOutbound.rewrites[].to and environmentVariables, the runtime's own loopback origin
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { parseSetting, resolveCatalogueSettings, runtimeOptions } from '../lib/config-keys.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { personaFixture } from './fixtures/persona-catalog.mjs';
import { sourceFixture } from './fixtures/source-site.mjs';
import { clrSolution } from './support/clr-solution.mjs';

const from = 'https://functions.invalid/';
const policy = (to = '${origin}/__sim/hook/') => ({ mode: 'loopback', rewrites: [{ from, to }] });
const VARIABLE = 'contoso_ServiceUrl';
const variableXml = `<environmentvariabledefinition schemaname="${VARIABLE}"><displayname default="Service"/><type>100000000</type></environmentvariabledefinition>`;
const variableFile = `solution/environmentvariabledefinitions/${VARIABLE}/environmentvariabledefinition.xml`;
const originOf = (app) => new URL(app.url).origin;
const variableOf = (app) =>
  app.store.tableRows('environmentvariablevalue').find((row) => row.schemaname === VARIABLE)?.value;

// Create of account, PreOperation: the plug-in calls the fixed production URL, or the one its environment variable holds.
const source = `public sealed class Ping : Step {
  protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var target = (Entity)ctx.InputParameters["Target"];
    var url = "${from}ping";
    if (target.GetAttributeValue<string>("name") == "variable") {
      var query = new Microsoft.Xrm.Sdk.Query.QueryExpression("environmentvariablevalue") { ColumnSet = new Microsoft.Xrm.Sdk.Query.ColumnSet("value") };
      url = svc.RetrieveMultiple(query).Entities.Single().GetAttributeValue<string>("value") + "ping";
    }
    using (var client = new System.Net.Http.HttpClient())
      target["description"] = client.GetStringAsync(url).GetAwaiter().GetResult();
  }
}`;
const pack = `export default { id: 'contoso-pack', name: 'Contoso', description: 'Hook endpoint', matches: () => true, presets: () => ({}),
  endpoints: [{ id: 'hook', methods: ['GET'], pattern: /^\\/__sim\\/hook\\/ping$/, handle: ({ res }) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong'); } }] };\n`;

test('a CLR plug-in reaches a pack endpoint of its own runtime on an ephemeral port', { skip: CLR_SKIP }, async (t) => {
  const { app, call } = await clrSolution(t, {
    source,
    types: ['Ping'],
    steps: [{ n: 20, type: 'Ping', entity: 'account', stage: 20 }],
    files: { 'pack.mjs': pack, [variableFile]: variableXml },
    options: { pluginOutbound: policy(), environmentVariables: { [VARIABLE]: '${origin}/__sim/hook/' } },
  });
  for (const name of ['rewrite', 'variable']) {
    const created = await call('POST', 'accounts', { name });
    assert.equal(created.status, 204, await created.text());
    assert.equal(app.store.tableRows('account').find((row) => row.name === name).description, 'pong');
  }
});

const files = {
  'portal/website.yml': 'adx_websiteid: contoso\nadx_name: Contoso',
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'other/website.yml': 'adx_websiteid: fabrikam\nadx_name: Fabrikam',
  'other/Home.webpage.yml': 'adx_webpageid: home-2\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName></SolutionManifest></ImportExportXml>',
  [variableFile]: variableXml,
};
async function start(t, options) {
  const { root } = await sourceFixture(t, { prefix: 'outbound-origin-', files });
  const app = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    solutionRoots: [path.join(root, 'solution')],
    stateFile: path.join(root, 'state.json'),
    port: 0,
    watch: false,
    pluginOutbound: policy(),
    environmentVariables: { [VARIABLE]: '${origin}/api' },
    ...(typeof options === 'function' ? options(root) : options),
  });
  ownedFixture(t).add(() => app.close());
  return { app, root };
}
const configure = async (app, pluginOutbound) => {
  const response = await fetch(app.url + '/_sim/api/config?full=1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ pluginOutbound }),
  });
  return { status: response.status, body: await response.json() };
};

for (const [host, options] of [
  ['Power Pages', {}],
  ['standalone', { sourceDir: undefined, runtime: { kind: 'dataverse-api' }, dataverse: { port: 0, tls: false } }],
])
  test(`the ${host} host resolves \${origin} at startup and in PATCH /_sim/api/config`, async (t) => {
    const { app } = await start(t, options);
    const rewrites = (suffix) => [{ from, to: `${originOf(app)}${suffix}` }];
    assert.deepEqual(app.store.pluginOutbound.rewrites, rewrites('/__sim/hook/'));
    assert.equal(variableOf(app), `${originOf(app)}/api`);
    const patched = await configure(app, policy('${origin}/__sim/other/'));
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    const shown = patched.body.config.pluginOutbound;
    assert.deepEqual(shown.rewrites, rewrites('/__sim/other/'));
    assert.deepEqual(app.store.pluginOutbound.rewrites, rewrites('/__sim/other/'));
    // What the runtime shows can be sent back, and null restores the startup policy.
    assert.deepEqual((await configure(app, shown)).body.config.pluginOutbound, shown);
    assert.deepEqual((await configure(app, null)).body.config.pluginOutbound.rewrites, rewrites('/__sim/hook/'));
  });

test('a runtime on a fixed port and one that restarts on another port use the origin they listen on', async (t) => {
  const { app, root } = await start(t);
  const first = originOf(app);
  await app.close();
  const blocker = http.createServer((_req, res) => res.end());
  await new Promise((done) => blocker.listen(Number(new URL(first).port), '127.0.0.1', done));
  t.after(() => new Promise((done) => blocker.close(done)));
  const restart = async (port) => {
    const next = await createSimulator({
      sourceDir: path.join(root, 'portal'),
      solutionRoots: [path.join(root, 'solution')],
      stateFile: path.join(root, 'state.json'),
      port,
      watch: false,
      pluginOutbound: policy(),
      environmentVariables: { [VARIABLE]: '${origin}/api' },
    });
    ownedFixture(t).add(() => next.close());
    assert.equal(variableOf(next), `${originOf(next)}/api`);
    assert.equal(next.store.pluginOutbound.rewrites[0].to, `${originOf(next)}/__sim/hook/`);
    await next.close();
    return originOf(next);
  };
  const second = await restart(0);
  assert.notEqual(second, first);
  assert.equal(await restart(Number(new URL(second).port)), second);
});

test('portals that share an organization use the first portal origin', async (t) => {
  const { app } = await start(t, (root) => ({ additionalPortals: [{ sourceDir: path.join(root, 'other') }] }));
  const [member] = app.additionalPortals;
  assert.notEqual(originOf(member), originOf(app));
  assert.equal(variableOf(app), `${originOf(app)}/api`);
  assert.equal(member.store.pluginOutbound.rewrites[0].to, `${originOf(app)}/__sim/hook/`);
});

test('a persona instance resolves ${origin} to its own listener, also in the variables of its context', async (t) => {
  const { app, call } = await personaFixture(t, {
    pluginOutbound: policy(),
    environmentVariables: { sample_Url: '${origin}/parent' },
    count: 2,
    curated: 2,
    groupCount: 2,
  });
  const instanceOf = async (instance) => {
    const state = await (await fetch(instance.origin + '/_sim/api/state?summary=1')).json();
    const { definitions } = (await (await fetch(instance.origin + '/_sim/api/environment')).json())
      .environmentVariables;
    return {
      to: state.config.pluginOutbound.rewrites[0].to,
      variable: definitions.find((row) => row.schemaName === 'sample_Url').value,
    };
  };
  const parent = await instanceOf({ origin: originOf(app) });
  assert.deepEqual(parent, { to: `${originOf(app)}/__sim/hook/`, variable: `${originOf(app)}/parent` });
  const catalogue = await (await fetch(app.url + '/_sim/api/personas')).json();
  const catalog = structuredClone(catalogue.stateCatalog);
  catalog.contexts[0].environmentVariables.sample_Url = '${origin}/context';
  const saved = await call('/persona-catalog', 'PUT', { catalog, expectedDigest: catalogue.catalogDigest });
  assert.equal(saved.response.status, 200, JSON.stringify(saved.value));
  const { response, value: instance } = await call('/personas/launch', 'POST', { personaKey: 'person-2' });
  assert.equal(response.status, 200, JSON.stringify(instance));
  assert.notEqual(instance.origin, originOf(app));
  assert.deepEqual(await instanceOf(instance), {
    to: `${instance.origin}/__sim/hook/`,
    variable: `${instance.origin}/context`,
  });
});

// @test-kind security: a plug-in rewrite with ${origin} still has to resolve to a plain loopback prefix, before and after the listener binds
test('${origin} opens no destination outside loopback', async (t) => {
  const accepted = policy('${origin}/__sim/hook/');
  assert.equal(parseSetting('pluginOutbound', accepted).rewrites[0].to, '${origin}/__sim/hook/');
  const catalogue = resolveCatalogueSettings({ pluginOutbound: accepted }, {});
  assert.equal(runtimeOptions({ catalogue }).pluginOutbound.rewrites[0].to, '${origin}/__sim/hook/');
  const { app } = await start(t, { pluginOutbound: undefined });
  for (const to of [
    'https://elsewhere.invalid/${origin}/',
    '${origin}.elsewhere.invalid/',
    '${origin}@elsewhere.invalid/',
    '${origin}/hook',
    '${origin}/?value=/',
    '${other}/',
  ]) {
    assert.throws(() => parseSetting('pluginOutbound', policy(to)), /pluginOutbound\.rewrites\[0\]\.to/, to);
    await assert.rejects(start(t, { pluginOutbound: policy(to) }), /pluginOutbound\.rewrites\[0\]\.to/, to);
    assert.equal((await configure(app, policy(to))).status, 400, to);
  }
  assert.throws(
    () => parseSetting('pluginOutbound', { rewrites: [{ from: '${origin}/', to: 'http://127.0.0.1/' }] }),
    /pluginOutbound\.rewrites\[0\]\.from/,
  );
});

for (const [host, options] of [
  ['Power Pages', {}],
  ['standalone', { sourceDir: undefined, runtime: { kind: 'dataverse-api' }, dataverse: { port: 0, tls: false } }],
])
  test(`a deployment profile file names the origin of the ${host} host with \${origin}`, async (t) => {
    const { app, root } = await start(t, (folder) => {
      writeFileSync(
        path.join(folder, 'local.json'),
        JSON.stringify({ EnvironmentVariables: [{ SchemaName: VARIABLE, Value: '${origin}/profile' }] }),
      );
      return {
        ...options,
        projectRoot: folder,
        pluginOutbound: undefined,
        environmentVariables: undefined,
        deploymentProfiles: { default: 'local', profiles: { local: { environmentVariables: 'local.json' } } },
      };
    });
    assert.equal(variableOf(app), `${originOf(app)}/profile`);
    assert.match(readFileSync(path.join(root, 'local.json'), 'utf8'), /\$\{origin\}/);
  });

test('a deployment profile selected later resolves ${origin} to the port in use', async (t) => {
  const { app } = await start(t, (folder) => {
    for (const [name, value] of [
      ['plain', 'https://functions.invalid/'],
      ['local', '${origin}/profile'],
    ])
      writeFileSync(
        path.join(folder, `${name}.json`),
        JSON.stringify({ EnvironmentVariables: [{ SchemaName: VARIABLE, Value: value }] }),
      );
    return {
      projectRoot: folder,
      pluginOutbound: undefined,
      environmentVariables: undefined,
      deploymentProfiles: {
        default: 'plain',
        profiles: { plain: { environmentVariables: 'plain.json' }, local: { environmentVariables: 'local.json' } },
      },
    };
  });
  assert.equal(variableOf(app), 'https://functions.invalid/');
  const response = await fetch(app.url + '/_sim/api/environment/profiles', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ profile: 'local' }),
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(variableOf(app), `${originOf(app)}/profile`);
});

test('a start that fails before it listens releases the port it reserved', async () => {
  const { atOwnOrigin } = await import('../lib/runtime-origin.mjs');
  let origin;
  await assert.rejects(
    atOwnOrigin({ port: 0, environmentVariables: { [VARIABLE]: '${origin}/' } }, async (options) => {
      origin = options.environmentVariables[VARIABLE];
      // Reserved, not served: a connection is closed without an answer.
      await assert.rejects(fetch(origin));
      throw new Error('Startup failed');
    }),
    /Startup failed/,
  );
  const next = http.createServer();
  await new Promise((resolve, reject) =>
    next.once('error', reject).listen(Number(new URL(origin).port), '127.0.0.1', resolve),
  );
  await new Promise((done) => next.close(done));
});
