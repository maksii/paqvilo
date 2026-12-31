// @test-kind contract: real standalone launches own their project companions and scope their settings to that process.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createSimulator } from '../mirage/api.mjs';
import { ownedClose } from '../mirage/testing/owned-fixture.mjs';
import { pluginFixture, pluginId } from '../mirage/test/plugin-fixture.mjs';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { companionOrigin, workspace } from './mirage-stop-workspace.mjs';
import { readStateFile } from '../mirage/lib/state-storage.mjs';
import { resolveProjectConfig } from '../mirage/lib/project-config.mjs';

const worker = `
import fs from 'node:fs';
import http from 'node:http';
const {MIRAGE_PORTAL_ORIGIN, MIRAGE_ORIGIN, MIRAGE_CSRF, MIRAGE_DATAVERSE_ORIGIN, MIRAGE_AUTHORITY_URL, PORT}=process.env;
const admin=await (await fetch(MIRAGE_ORIGIN+'/_sim/api/status')).json();
const proof={local:MIRAGE_PORTAL_ORIGIN,api:MIRAGE_DATAVERSE_ORIGIN,authority:MIRAGE_AUTHORITY_URL,
  csrf:Boolean(MIRAGE_CSRF && admin.csrf===MIRAGE_CSRF),kind:admin.runtime.kind};
http.createServer((request,response)=> {
  if(request.url==='/exit') return response.end('bye',()=>process.exit(1));
  response.end(JSON.stringify(proof));
}).listen(Number(PORT),'127.0.0.1',()=>fs.writeFileSync('ready.txt',PORT));`;

async function fixture(t, kind) {
  const { directory, start, run } = await workspace(t);
  const project = path.join(directory, 'mirage.' + kind + '.project.yml');
  const define = async (name, type, fallback = '') => {
    const definition = path.join(directory, 'solution', 'environmentvariabledefinitions', name);
    await fs.mkdir(definition, { recursive: true });
    await fs.writeFile(
      path.join(definition, 'environmentvariabledefinition.xml'),
      `<environmentvariabledefinition schemaname="${name}">${fallback}<type>${type}</type></environmentvariabledefinition>`,
    );
  };
  await define('sample_Service', 100000000, '<defaultvalue>fallback</defaultvalue>');
  await fs.mkdir(path.join(directory, 'solution/Other'));
  await fs.writeFile(
    path.join(directory, 'solution/Other/Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Sample</UniqueName></SolutionManifest></ImportExportXml>',
  );
  await fs.mkdir(path.join(directory, 'worker'));
  await fs.writeFile(path.join(directory, 'worker', 'start.mjs'), worker);
  const raw = {
    version: 2,
    runtime: { kind },
    dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } },
    solutions: [{ id: 'sample', path: './solution' }],
    watch: false,
    companionServices: [
      {
        name: 'worker',
        command: [process.execPath, 'start.mjs'],
        cwd: 'worker',
        port: 0,
        readinessPath: '/ready',
        env: { MARKER: 'standalone-private-marker' },
        environmentVariables: { sample_Service: '${origin}/messages' },
        rewriteFrom: ['https://service.example.invalid/'],
      },
    ],
  };
  const save = () => fs.writeFile(project, JSON.stringify(raw));
  await save();
  const target = ['--project', project, '--port', '0'];
  const command = (action) => run(['mirage', action, ...target, '--json']);
  const stop = async () => {
    const result = await command('stop');
    assert.equal(result.status, 0, result.stderr);
  };
  return {
    target,
    directory,
    run,
    start: () => start(target),
    command,
    stop,
    save,
    define,
    raw,
    origin: () => companionOrigin(path.join(directory, 'worker'), 'ready'),
  };
}

const read = async (url, key) => (await fetch(url + '/_sim/api/' + key)).json();

for (const kind of ['dataverse-api', 'model-driven'])
  test(kind + ' starts, reuses and stops a project companion with transient settings', async (t) => {
    const app = await fixture(t, kind);
    const launched = await app.start();
    assert.equal(launched.runtime.startupPreset.companionServices, 'ready');
    assert.equal(JSON.stringify(launched).includes('standalone-private-marker'), false);
    const origin = await app.origin();
    assert.deepEqual(await (await fetch(origin)).json(), {
      local: launched.url,
      api: launched.runtime.links.dataverseApi,
      authority: launched.runtime.links.dataverseAuthority,
      csrf: true,
      kind,
    });
    const environment = await read(launched.url, 'environment');
    assert.equal(
      environment.environmentVariables.definitions.find((item) => item.schemaName === 'sample_Service').effectiveValue,
      origin + '/messages',
    );
    const state = await read(launched.url, 'state');
    assert.equal(state.config.pluginOutbound.rewrites[0].to, origin + '/');
    const patch = async (endpoint, body) =>
      fetch(launched.url + '/_sim/api/' + endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-sim-csrf': state.csrf },
        body: JSON.stringify(body),
      });
    assert.equal((await patch('config', { pluginOutbound: { rewrites: [] } })).status, 409);
    assert.equal((await patch('environment/variables', { values: { sample_Service: 'changed' } })).status, 409);
    const reused = await app.start();
    assert.equal(reused.started, false);
    assert.equal(reused.pid, launched.pid);
    app.raw.companionServices[0].env.MARKER = 'updated';
    await app.save();
    const stale = await app.command('start');
    assert.notEqual(stale.status, 0);
    assert.match(stale.stdout + stale.stderr, /with different settings/);
    assert.equal(JSON.stringify(await readStateFile(launched.stateFile)).includes(origin), false);
    await app.stop();
    await assert.rejects(fetch(origin), /fetch failed/);
    assert.equal(JSON.stringify(await readStateFile(launched.stateFile)).includes(origin), false);
  });

test('a start names each environment variable without a definition, its service and close matches', async (t) => {
  const app = await fixture(t, 'dataverse-api');
  const [service] = app.raw.companionServices;
  const refused = async (...variables) => {
    app.raw.companionServices = variables.map((environmentVariables, index) => ({
      ...service,
      name: `worker${index + 1}`,
      environmentVariables,
      ...(index ? { rewriteFrom: [] } : {}),
    }));
    await app.save();
    const { status, stdout, stderr } = await app.command('start');
    assert.notEqual(status, 0);
    return stdout + stderr;
  };
  const listed =
    /not found: 'sample_service' of companion service worker1 \(close matches: sample_Service\), 'x_Unknown' of companion service worker2\. The selected Solutions must contain the definition/;
  assert.match(await refused({ sample_service: '${origin}' }, { x_Unknown: 'invented-value' }), listed);
  await app.define('sample_Key', 100000005);
  const secret = await refused({ sample_Key: 'invented-value' });
  assert.match(secret, /The Secret environment variable 'sample_Key' of companion service worker1 takes a Key Vault/);
  assert.ok(!secret.includes('invented-value'), 'the value is never shown');
});

test('an invalid standalone override tears down launched children and releases project state', async (t) => {
  const app = await fixture(t, 'dataverse-api');
  app.raw.companionServices[0].environmentVariables = { sample_Unknown: '${origin}' };
  await app.save();
  const broken = await app.command('start');
  assert.notEqual(broken.status, 0);
  assert.match(broken.stdout + broken.stderr, /Environment variable definition not found/);
  await assert.rejects(fetch(await app.origin()), /fetch failed/);
  delete app.raw.companionServices[0].environmentVariables;
  await app.save();
  assert.equal((await app.start()).started, true);
  await app.stop();
});

test('project companions require a standalone v2 project', async () => {
  for (const [version, kind] of [
    [1, 'model-driven'],
    [2, 'power-pages'],
  ]) {
    await assert.rejects(
      resolveProjectConfig({ version, runtime: { kind }, companionServices: [] }, 'example.yml'),
      /companionServices requires a version 2 standalone project/,
    );
  }
});

test(
  'unexpected standalone service exit restores temporary operation and rule overrides',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { dir, solution } = await pluginFixture(t, { simulator: false });
    await fs.writeFile(path.join(dir, 'worker.mjs'), worker);
    const key = 'plugin-step:' + pluginId(3);
    const stateFile = path.join(dir, 'state.json');
    const companionServices = parseSetting(
      'companionServices',
      [
        {
          name: 'worker',
          command: [process.execPath, 'worker.mjs'],
          port: 0,
          pluginRules: { 'sample-rule': false },
          operations: { [key]: { mode: 'mock', body: { error: { message: '${origin}/message' } } } },
        },
      ],
      { base: dir },
    );
    const app = ownedClose(
      t,
      await createSimulator({
        runtime: { kind: 'model-driven' },
        projectRoot: dir,
        solutionRoots: [solution],
        watch: false,
        port: 0,
        stateFile,
        initial: {
          simulator: { operations: { [key]: { mode: 'disabled' } } },
          plugins: [
            {
              id: 'sample-rule',
              entity: 'contact',
              enabled: true,
              operations: ['create'],
              validate: [{ field: 'lastname', required: true, message: 'Required' }],
            },
          ],
        },
        companionServices,
      }),
    );
    const origin = await companionOrigin(dir, 'ready');
    assert.equal(app.store.state.simulator.operations[key].body.error.message, origin + '/message');
    assert.equal(app.store.state.plugins.find((item) => item.id === 'sample-rule').enabled, false);
    const blocked = await fetch(app.url + '/_sim/api/operations/' + encodeURIComponent(key), {
      method: 'DELETE',
      headers: { 'x-sim-csrf': app.csrf },
    });
    assert.equal(blocked.status, 409);
    const saved = await readStateFile(stateFile);
    assert.deepEqual(saved.simulator.operations[key], { mode: 'disabled' });
    assert.equal(saved.plugins.find((item) => item.id === 'sample-rule').enabled, true);
    // Gate assertions on the restoration transaction's checkpoint after the child exits.
    const restored = Promise.withResolvers();
    app.store.onSave = () => restored.resolve();
    assert.equal(await (await fetch(origin + '/exit')).text(), 'bye');
    await restored.promise;
    await app.store.queue;
    assert.equal(app.status().startupPreset.companionServices, 'stopped');
    assert.deepEqual(app.store.state.simulator.operations[key], { mode: 'disabled' });
    assert.equal(app.store.state.plugins.find((item) => item.id === 'sample-rule').enabled, true);
    await app.close();
  },
);

test('foreground publication failure closes services that already answered readiness', async (t) => {
  const app = await fixture(t, 'model-driven');
  const blocked = path.join(app.directory, 'blocked');
  await fs.mkdir(blocked);
  await fs.writeFile(path.join(blocked, 'simulator'), 'not a directory');
  const result = await app.run([
    'mirage',
    'serve',
    ...app.target,
    '--state-dir',
    blocked,
    '--state',
    path.join(app.directory, 'state.json'),
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /blocked/);
  await assert.rejects(fetch(await app.origin()), /fetch failed/);
});
