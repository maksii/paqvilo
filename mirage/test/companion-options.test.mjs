// @test-kind contract: a program passes companion services in the shape of the configuration files, and their logs lie beside its state file (docs/public-api.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { startCompanions } from '../lib/companion-services.mjs';
import { parseSetting } from '../lib/config-keys.mjs';
import { companionOptions } from '../lib/companion-options.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const TOKEN = 'invented-token-value';
const FILES = {
  'worker.mjs': `import fs from 'node:fs';
import http from 'node:http';
console.log('token', process.env.TOKEN);
fs.writeFileSync('api.txt', process.env.API_URL ?? '');
http
  .createServer((request, response) => {
    response.statusCode = request.url === '/ready' ? 200 : 404;
    response.end('worker');
  })
  .listen(Number(process.env.PORT), '127.0.0.1', () => fs.writeFileSync('port.txt', process.env.PORT));`,
  'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  'portal/web-pages/home/Home.webpage.yml':
    'adx_name: Home\nadx_partialurl: /\nadx_webpageid: 22222222-2222-4222-8222-222222222222\n',
};
const worker = { name: 'worker', command: [process.execPath, './worker.mjs'], port: 0, readinessPath: '/ready' };
const logged = { ...worker, logFile: 'worker.log', env: { TOKEN } };
const standalone = { runtime: { kind: 'dataverse-api' }, dataverse: { enabled: true, port: 0 }, watch: false };

async function workspace(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-companion-options-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [name, content] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  return root;
}
async function start(t, options) {
  const sim = await createSimulator(options);
  ownedFixture(t).add(() => sim.close());
  return sim.state().status.startupPreset;
}

test('a standalone runtime starts a companion passed in the documented shape', async (t) => {
  const root = await workspace(t);
  const preset = await start(t, {
    ...standalone,
    projectRoot: root,
    stateFile: path.join(root, 's.json'),
    companionServices: [worker],
  });
  assert.equal(preset.companionServices, 'ready');
  const port = Number(await fs.readFile(path.join(root, 'port.txt'), 'utf8'));
  assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 200);
});

test('a portal starts the companion of a startup profile body, with its log beside the state file', async (t) => {
  const root = await workspace(t);
  const preset = await start(t, {
    sourceDir: path.join(root, 'portal'),
    projectRoot: root,
    stateFile: path.join(root, 'state', 's.json'),
    watch: false,
    startupProfile: { companionServices: [logged] },
  });
  assert.equal(preset.companionServices, 'ready');
  assert.deepEqual(preset.companionLogs, { worker: path.join(root, 'state', 'worker.log') });
});

test('the companion log of a project file lies beside its stateFile, with values masked and the state in memory', async (t) => {
  const root = await workspace(t);
  const projectFile = path.join(root, 'mirage.project.yml');
  await fs.writeFile(
    projectFile,
    JSON.stringify({ version: 2, ...standalone, stateFile: './s.json', companionServices: [logged] }),
  );
  const preset = await start(t, { projectFile });
  const file = path.join(root, 'worker.log');
  assert.deepEqual(preset.companionLogs, { worker: file });
  // The line reaches the file after the readiness answer on a busy machine; the runner's timeout is the only bound.
  while (!(await fs.readFile(file, 'utf8'))) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await fs.readFile(file, 'utf8'), 'token [redacted]\n');
  await assert.rejects(fs.stat(path.join(root, 's.json')), { code: 'ENOENT' });
});

const API_URL = '${dataverseOrigin}/api/data/v9.2/';
const calling = { ...worker, env: { API_URL } };

test('${dataverseOrigin} gives a service the address of the Dataverse API, in every kind of runtime', async (t) => {
  const kinds = {
    standalone: { ...standalone, companionServices: [calling] },
    portal: {
      sourceDir: 'portal',
      watch: false,
      dataverse: standalone.dataverse,
      startupProfile: { companionServices: [calling] },
    },
    project: { projectFile: 'mirage.project.yml' },
  };
  for (const [kind, { sourceDir, projectFile, ...options }] of Object.entries(kinds)) {
    const root = await workspace(t);
    const file = path.join(root, 'mirage.project.yml');
    await fs.writeFile(file, JSON.stringify({ version: 2, ...kinds.standalone }));
    const sim = await createSimulator({
      ...options,
      ...(sourceDir && { sourceDir: path.join(root, sourceDir) }),
      ...(projectFile ? { projectFile: file } : { projectRoot: root }),
    });
    ownedFixture(t).add(() => sim.close());
    const address = await fs.readFile(path.join(root, 'api.txt'), 'utf8');
    const port = Number(/^http:\/\/127\.0\.0\.1:(\d+)\/api\/data\/v9\.2\/$/.exec(address)?.[1]);
    assert.ok(port, `${kind}: ${address}`);
    // The API answers there: a request without a token is refused by it.
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/data/v9.2/WhoAmI`)).status, 401, kind);
  }
});

test('${dataverseOrigin} is accepted where a service sets variables, rewrites and operations, and refused by name without the API', async (t) => {
  const root = await workspace(t);
  const [service] = parseSetting(
    'companionServices',
    [
      {
        ...worker,
        environmentVariables: { x_Api: API_URL },
        pluginOutbound: { rewrites: [{ from: 'https://contoso.example.test/api/', to: API_URL }] },
        operations: { 'cloud-flow:x_Orders': { mode: 'mock', response: { url: API_URL } } },
      },
    ],
    { base: root },
  );
  const origin = 'http://127.0.0.1:43210';
  const start = async (services, dataverse) => {
    let attached;
    const companions = await startCompanions(services, {
      dataverse,
      attach: async (plan) => {
        attached = plan;
      },
      onFailure() {},
      onRestoreFailure() {},
    });
    await companions.close();
    return attached;
  };
  const address = origin + '/api/data/v9.2/';
  const { values, rewrites, operations } = await start([service], { origin });
  assert.equal(values.x_Api, address);
  assert.deepEqual(rewrites, [{ from: 'https://contoso.example.test/api/', to: address }]);
  assert.equal(Object.values(operations)[0].response.url, address);
  const only = (field) => ({
    ...parseSetting('companionServices', [worker], { base: root })[0],
    [field]: service[field],
  });
  for (const field of ['environmentVariables', 'rewrites', 'operations'])
    await assert.rejects(start([only(field)], undefined), {
      message: 'Unavailable companion identity in service worker: dataverseOrigin',
    });
  await assert.rejects(
    createSimulator({
      sourceDir: path.join(root, 'portal'),
      projectRoot: root,
      watch: false,
      startupProfile: { companionServices: [calling] },
    }),
    { message: /Unavailable companion identity in service worker: dataverseOrigin/ },
  );
});

test('a malformed companion is refused by name before anything starts', async (t) => {
  const root = await workspace(t);
  const cases = [
    [{ companionServices: 'worker' }, /^companionServices must be a list/],
    [{ companionServices: [null] }, /^companionServices\[0\] must be a mapping/],
    [{ companionServices: [{ ...worker, prot: 0 }] }, /companionServices\[0\]\.prot/],
    [{ companionServices: [{ name: 'worker', command: ['node'] }] }, /^companionServices\[0\]\.readinessUrl must be/],
    [{ companionServices: [{ ...worker, port: 80 }] }, /^companionServices\[0\]\.port must be 0/],
    // A service in the shape of a Code App, and the fields that both share: named as a service writes them.
    [{ companionServices: [{ ...worker, devServer: { command: ['node'] } }] }, /companionServices\[0\]\.devServer$/],
    [{ companionServices: [{ ...worker, command: 'node' }] }, /^companionServices\[0\]\.command must be/],
    [{ companionServices: [{ ...worker, env: { LEVEL: 1 } }] }, /^companionServices\[0\]\.env must map/],
    [{ companionServices: [{ ...worker, cwd: '../..' }] }, /^companionServices\[0\]\.cwd .* folder of the service$/],
    [
      { companionServices: [{ name: 'worker', command: ['node'], readinessUrl: 'http://contoso.example/' }] },
      /^companionServices\[0\]\.readinessUrl must be a loopback/,
    ],
    [
      { companionServices: [worker, { ...worker, name: 'other', operations: { 'flow:x': { mode: 'disabled' } } }] },
      /^companionServices\[1\]\.operations\.flow:x must start with cloud-flow:, plugin-step: or server-logic:/,
    ],
    [{ companionServices: [{ ...worker, operationGroups: ['quiet'] }] }, /names the unknown group 'quiet'/],
  ];
  for (const [settings, message] of cases)
    await assert.rejects(createSimulator({ ...standalone, projectRoot: root, ...settings }), { message });
  const portal = { sourceDir: path.join(root, 'portal'), projectRoot: root, watch: false };
  await assert.rejects(
    createSimulator({ ...portal, startupProfile: { companionServices: [{ ...worker, prot: 0 }] } }),
    {
      message: /startupProfile\.companionServices\[0\]\.prot/,
    },
  );
  await assert.rejects(createSimulator({ ...portal, companionServices: [worker] }), {
    name: 'TypeError',
    message: /companionServices needs a standalone runtime.*startupProfile\.companionServices/,
  });
  await assert.rejects(
    createSimulator({
      ...portal,
      additionalPortals: [{ sourceDir: portal.sourceDir, startupProfile: { companionServices: [{ name: 'x' }] } }],
    }),
    { message: /^additionalPortals\[0\]\.startupProfile\.companionServices\[0\]/ },
  );
  await assert.rejects(createSimulator({ ...standalone, projectRoot: root, companionServices: [logged] }), {
    message: /worker: logFile needs the stateDir option of createSimulator, or a stateFile/,
  });
});

test('parsed services pass unchanged, and stateDir wins over the folder of the state file', () => {
  const companionServices = parseSetting('companionServices', [worker], { base: '/invented' });
  const options = { ...standalone, companionServices, stateFile: 'work/s.json' };
  assert.equal(companionOptions(options).companionServices, companionServices);
  assert.equal(companionOptions(options).stateDir, path.resolve('work'));
  assert.equal(companionOptions({ ...options, stateDir: 'logs' }).stateDir, 'logs');
  assert.equal(companionOptions({ ...options, simulation: { level: 'dry-run' } }).stateDir, undefined);
  assert.equal(companionOptions(standalone).stateDir, undefined);
});
