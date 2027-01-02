// @test-kind contract: a program passes companion services in the shape of the configuration files, and their logs lie beside its state file (docs/public-api.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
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

test('Mirage chooses a free loopback port for a service that states neither port nor readinessUrl', async (t) => {
  const root = await workspace(t);
  const { port, ...unstated } = worker;
  assert.equal(port, 0);
  const [parsed] = parseSetting('companionServices', [unstated], { base: root });
  assert.deepEqual(parsed, parseSetting('companionServices', [worker], { base: root })[0]);
  // An address of the program itself is asked as it is written, and gets no other port.
  const fixed = { name: 'worker', command: ['node'], readinessUrl: 'http://127.0.0.1:41234/ready' };
  const [stated] = parseSetting('companionServices', [fixed], { base: root });
  assert.deepEqual([stated.dynamic, stated.localAppUrl], [false, fixed.readinessUrl]);
  const preset = await start(t, {
    ...standalone,
    projectRoot: root,
    stateFile: path.join(root, 's.json'),
    companionServices: [unstated],
  });
  assert.equal(preset.companionServices, 'ready');
  const chosen = Number(await fs.readFile(path.join(root, 'port.txt'), 'utf8'));
  assert.equal(await (await fetch(`http://127.0.0.1:${chosen}/ready`)).text(), 'worker');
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

const connectSources = async (url) =>
  /connect-src ([^;]*)/
    .exec((await fetch(url)).headers.get('content-security-policy'))[1]
    .split(' ')
    .slice(1);

// @test-kind security: pages may call only the services of their own portal that ask for it, while those run.
test('browserAccess opens the confined pages of its own portal to the address of the service', async (t) => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, 'second', 'web-pages', 'home'), { recursive: true });
  for (const file of ['website.yml', 'web-pages/home/Home.webpage.yml']) {
    const text = FILES['portal/' + file].replace(/(\w)\1{7}-/, '33333333-');
    await fs.writeFile(path.join(root, 'second', file), text.replace('Home', 'Second'));
  }
  const open = { ...worker, browserAccess: true };
  const portal = (sourceDir, companionServices) => ({
    sourceDir: path.join(root, sourceDir),
    port: 0,
    contentPolicyDefaults: { confinePortalPages: true },
    startupProfile: { companionServices },
  });
  const sim = await createSimulator({
    ...portal('portal', [open, { ...worker, name: 'private', env: { API_URL: '${worker.origin}' } }]),
    watch: false,
    projectRoot: root,
    additionalPortals: [portal('second', [])],
  });
  ownedFixture(t).add(() => sim.close());
  const service = await fs.readFile(path.join(root, 'api.txt'), 'utf8');
  assert.deepEqual(await connectSources(sim.url), [service]);
  assert.deepEqual(await connectSources(sim.additionalPortals[0].url), []);
});

test('a service with browserAccess that ends takes its address out of the policy', async (t) => {
  const root = await workspace(t);
  const ending = `import http from 'node:http';
    http.createServer((request, response) => {
      response.end('ok');
      if (request.url === '/end') response.once('finish', () => process.exit(3));
    }).listen(Number(process.env.PORT), '127.0.0.1');`;
  await fs.writeFile(path.join(root, 'worker.mjs'), ending);
  const sim = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    watch: false,
    projectRoot: root,
    contentPolicyDefaults: { confinePortalPages: true },
    startupProfile: { companionServices: [{ ...worker, browserAccess: true }] },
  });
  ownedFixture(t).add(() => sim.close());
  const [origin] = await connectSources(sim.url);
  await fetch(origin + '/end').then((response) => response.text());
  while (sim.state().status.startupPreset.companionServices !== 'stopped')
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await connectSources(sim.url), []);
});

test('${portalOrigin} gives a service the address of the portal, and browserAccess is a checked switch', async (t) => {
  const root = await workspace(t);
  const sim = await createSimulator({
    sourceDir: path.join(root, 'portal'),
    watch: false,
    projectRoot: root,
    startupProfile: { companionServices: [{ ...worker, env: { API_URL: '${portalOrigin}' } }] },
  });
  ownedFixture(t).add(() => sim.close());
  assert.equal(await fs.readFile(path.join(root, 'api.txt'), 'utf8'), new URL(sim.url).origin);
  const read = (service) => parseSetting('companionServices', [{ ...worker, ...service }])[0].browserAccess;
  assert.deepEqual(
    [read({}), read({ browserAccess: false }), read({ browserAccess: true })],
    [undefined, undefined, true],
  );
  assert.throws(() => read({ browserAccess: 'true' }), /companionServices\[0\]\.browserAccess must be boolean/);
  const fixed = { port: undefined, readinessPath: undefined, readinessUrl: 'http://[::1]:8795/' };
  assert.equal(read(fixed), undefined);
  assert.throws(() => read({ ...fixed, browserAccess: true }), /readinessUrl must use localhost instead of \[::1\]/);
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
  const places = {
    environmentVariables: 'environmentVariables.x_Api',
    rewrites: 'the rewrite of https://contoso.example.test/api/',
    operations: 'operations.cloud-flow:x_orders.response.url',
  };
  for (const [field, place] of Object.entries(places))
    await assert.rejects(start([only(field)], undefined), {
      message: `Unavailable companion identity \${dataverseOrigin} in ${place} of companion service worker. Switch on dataverse.enabled for the site or the profile.`,
    });
  await assert.rejects(
    createSimulator({
      sourceDir: path.join(root, 'portal'),
      projectRoot: root,
      watch: false,
      startupProfile: { companionServices: [calling] },
    }),
    { message: /Unavailable companion identity \$\{dataverseOrigin\} in env\.API_URL of companion service worker\./ },
  );
});

test('a malformed companion is refused by name before anything starts', async (t) => {
  const root = await workspace(t);
  const cases = [
    [{ companionServices: 'worker' }, /^companionServices must be a list/],
    [{ companionServices: [null] }, /^companionServices\[0\] must be a mapping/],
    [{ companionServices: [{ ...worker, prot: 0 }] }, /companionServices\[0\]\.prot/],
    [
      { companionServices: [{ name: 'worker', command: ['node'], readinessPath: 'ready' }] },
      /^companionServices\[0\]\.readinessPath must be an absolute path/,
    ],
    [
      {
        companionServices: [
          { name: 'worker', command: ['node'], readinessPath: '/ready', readinessUrl: 'http://127.0.0.1:41234/' },
        ],
      },
      /^companionServices\[0\]\.readinessPath belongs to a port that Mirage chooses/,
    ],
    [{ companionServices: [{ ...worker, port: 80 }] }, /^companionServices\[0\]\.port must be 0/],
    // A service in the shape of a Code App, and the fields that both share: named as a service writes them.
    [
      { companionServices: [{ ...worker, devServer: { command: ['node'] } }] },
      /companionServices\[0\]\.devServer; expected name, /,
    ],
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

// Every reader of companion services: the options of a program, a project file and the profiles of both and of a catalogue.
const readers = {
  companionServices: (service, base) => parseSetting('companionServices', [service], { base })[0],
  profiles: (service, base) =>
    parseSetting('profiles', { team: { companionServices: [service] } }, { base }).team.companionServices[0],
  options: (service, base) =>
    companionOptions({ ...standalone, projectRoot: base, companionServices: [service] }).companionServices[0],
  startupProfile: (service, base) =>
    companionOptions({ projectRoot: base, startupProfile: { companionServices: [service] } }).startupProfile
      .companionServices[0],
};

test('plainEnv takes the names of env and passEnv, and refuses every other name wherever services are read', () => {
  const declared = { ...worker, env: { QUEUE_NAME: 'orders-incoming' }, passEnv: ['SAMPLE_REGION'] };
  for (const [reader, read] of Object.entries(readers)) {
    const plainEnv = ['QUEUE_NAME', 'SAMPLE_REGION'];
    assert.deepEqual(read({ ...declared, plainEnv }, '/invented').plainEnv, plainEnv, reader);
    assert.throws(() => read({ ...declared, plainEnv: ['QUEUE_NAMES'] }, '/invented'), {
      message:
        /companionServices\[0\]\.plainEnv names "QUEUE_NAMES", which this service does not declare\. Close matches: QUEUE_NAME\. Available names in env and passEnv: QUEUE_NAME, SAMPLE_REGION\.$/,
    });
    assert.throws(() => read({ ...declared, plainEnv: 'QUEUE_NAME' }, '/invented'), /plainEnv must be a list/);
    assert.throws(() => read({ ...worker, plainEnv: [1] }, '/invented'), /plainEnv names 1, which this service/);
  }
});

const attaching = (diagnostics) => ({
  diagnostic: (entry) => diagnostics.push(entry),
  attach: async () => {},
  onFailure() {},
  onRestoreFailure() {},
});

test('a rejected companion environment closes the shared outbound guard and its earlier report watchers', async (t) => {
  const root = await workspace(t);
  t.mock.method(os, 'tmpdir', () => root);
  const service = (name, command) =>
    readers.companionServices({ ...worker, name, command, outbound: 'loopback-only' }, root);
  const { statSync } = syncFs;
  t.mock.method(syncFs, 'statSync', (file, ...args) =>
    /[\\/]dotnet(?:\.exe)?$/i.test(file) ? { isFile: () => false } : statSync(file, ...args),
  );
  const watched = t.mock.method(syncFs, 'watchFile');
  const unwatched = t.mock.method(syncFs, 'unwatchFile');
  await assert.rejects(
    startCompanions([service('first', worker.command), service('second', ['dotnet', 'worker.dll'])], {
      ...attaching([]),
      outboundPolicy: () => ({ rewrites: [] }),
    }),
    /loopback-only needs a \.NET SDK 10 or later/,
  );
  const [file] = watched.mock.calls[0].arguments;
  assert.deepEqual(
    unwatched.mock.calls.map((call) => call.arguments[0]),
    [file],
  );
  assert.equal(syncFs.existsSync(path.dirname(file)), false);
});

// @test-kind contract: bare Windows dotnet commands find an SDK outside PATH without replacing an existing runtime or explicit command.
test(
  'Windows companion commands use the SDK in either user folder when dotnet is absent from PATH',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const root = await workspace(t);
    const profile = path.join(root, '.dotnet');
    const local = path.join(root, 'Microsoft', 'dotnet');
    const runtime = path.join(root, 'runtime');
    // The existing Node worker stands in for the SDK command and records which executable actually ran.
    await fs.writeFile(
      path.join(root, 'worker.mjs'),
      FILES['worker.mjs'] + "\nfs.writeFileSync('exe.txt', process.execPath);",
    );
    await fs.mkdir(runtime);
    await fs.copyFile(process.execPath, path.join(runtime, 'dotnet.exe'));
    for (const directory of [profile, local]) {
      const compiler = path.join(directory, 'sdk', '10.0.100', 'Roslyn', 'bincore');
      await fs.mkdir(compiler, { recursive: true });
      await fs.writeFile(path.join(compiler, 'csc.dll'), '');
      await fs.link(path.join(runtime, 'dotnet.exe'), path.join(directory, 'dotnet.exe'));
    }
    const run = async (command, overrides, expected) => {
      const env = {
        Path: root,
        ProgramFiles: root,
        DOTNET_ROOT: '',
        UserProfile: root,
        LOCALAPPDATA: root,
        ...overrides,
      };
      const service = readers.companionServices({ ...worker, command: [command, './worker.mjs'], env }, root);
      const group = await startCompanions([service], attaching([]));
      await group.close();
      assert.equal(path.relative(expected, path.dirname(await fs.readFile(path.join(root, 'exe.txt'), 'utf8'))), '');
    };
    await run('dotnet', {}, profile);
    await run('dotnet.exe', { UserProfile: path.join(root, 'missing') }, local);
    const stats = t.mock.method(syncFs, 'statSync');
    await run('dotnet', { Path: runtime, PathExt: '.EXE' }, runtime);
    const program = path.join(runtime, 'dotnet.EXE');
    assert.equal(stats.mock.calls.filter(({ arguments: [file] }) => file === program).length, 1);
    stats.mock.restore();
    await run('dotnet', { DOTNET_ROOT: local, Path: profile }, local);
    await run(path.join(runtime, 'dotnet.exe'), { DOTNET_ROOT: local }, runtime);
    // Only the service's own PATH names this shim. The parent may have another dotnet installed.
    for (const name of ['dotnet', 'invented-worker']) {
      await fs.writeFile(path.join(root, name + '.cmd'), '@"' + process.execPath + '" %*\r\n');
      await run(name, { Path: root, PathExt: '.CMD;.EXE' }, path.dirname(process.execPath));
    }
    await run('dotnet', { Path: '.', PathExt: '.CMD;.EXE' }, path.dirname(process.execPath));
  },
);

// The standard folders of macOS and Linux begin with ~/.dotnet, so an installation on this machine is never reached.
test(
  'a companion finds .NET in the home folder without PATH and DOTNET_ROOT, and keeps an explicit one',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await workspace(t);
    const install = async (name, sdk = true) => {
      const directory = path.join(root, name);
      const compiler = path.join(directory, 'sdk', '10.0.100', 'Roslyn', 'bincore');
      await fs.mkdir(sdk ? compiler : directory, { recursive: true });
      if (sdk) await fs.writeFile(path.join(compiler, 'csc.dll'), '');
      // Stands in for the SDK command: it says which one ran and starts the Node worker that its argument names.
      const script = `#!/bin/sh\nprintf '%s|%s' "$0" "$DOTNET_ROOT" > ran.txt\nexec '${process.execPath}' "$@"\n`;
      await fs.writeFile(path.join(directory, 'dotnet'), script, { mode: 0o755 });
      return directory;
    };
    const home = await fs.realpath(await install('.dotnet'));
    const explicit = await fs.realpath(await install('explicit'));
    const runtime = await install('runtime', false);
    const bare = path.join(root, 'empty');
    await fs.mkdir(bare);
    const run = async (command, env) => {
      await fs.rm(path.join(root, 'ran.txt'), { force: true });
      const own = { HOME: root, PATH: bare, DOTNET_ROOT: '', ...env };
      const service = readers.companionServices({ ...worker, command, env: own }, root);
      const group = await startCompanions([service], attaching([]));
      await group.close();
      return (await fs.readFile(path.join(root, 'ran.txt'), 'utf8')).split('|');
    };
    const bareCommand = ['dotnet', './worker.mjs'];
    assert.deepEqual(await run(bareCommand, {}), [path.join(home, 'dotnet'), home]);
    assert.deepEqual(await run(bareCommand, { DOTNET_ROOT: explicit }), [path.join(explicit, 'dotnet'), explicit]);
    assert.deepEqual(await run(bareCommand, { PATH: runtime }), [path.join(runtime, 'dotnet'), '']);
    // A script that starts .NET itself finds the folder in DOTNET_ROOT.
    const script = 'exec "$DOTNET_ROOT/dotnet" ./worker.mjs';
    assert.deepEqual(await run(['/bin/sh', '-c', script], {}), [path.join(home, 'dotnet'), home]);
  },
);

test(
  'a Windows companion can use a shim created by an earlier service',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = await workspace(t);
    const shim = '@"' + process.execPath + '" %*\r\n';
    await fs.writeFile(
      path.join(root, 'prepare.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync('dotnet.cmd', ${JSON.stringify(shim)}); await import('./worker.mjs');`,
    );
    const first = readers.companionServices(
      { ...worker, name: 'prepare', command: [process.execPath, './prepare.mjs'] },
      root,
    );
    const env = {
      Path: root,
      PathExt: '.CMD;.EXE',
      ProgramFiles: root,
      DOTNET_ROOT: '',
      UserProfile: root,
      LOCALAPPDATA: root,
    };
    const second = readers.companionServices({ ...worker, command: ['dotnet', './worker.mjs'], env }, root);
    const group = await startCompanions([first, second], attaching([]));
    ownedFixture(t).add(() => group.close());
    assert.equal(group.running(), 2);
  },
);

test('a name in plainEnv that looks like a secret is shown and reported, without its value', async (t) => {
  const root = await workspace(t);
  await fs.writeFile(
    path.join(root, 'worker.mjs'),
    FILES['worker.mjs'].replace("'token'", "process.env.QUEUE, 'token'"),
  );
  const env = { QUEUE: 'orders-incoming', TOKEN, SKIP_AUTH: '1' };
  const service = { ...logged, env, plainEnv: ['QUEUE', 'TOKEN', 'SKIP_AUTH'] };
  const sim = await createSimulator({
    ...standalone,
    projectRoot: root,
    stateFile: path.join(root, 's.json'),
    companionServices: [service],
  });
  ownedFixture(t).add(() => sim.close());
  const file = path.join(root, 'worker.log');
  while (!(await fs.readFile(file, 'utf8'))) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await fs.readFile(file, 'utf8'), `orders-incoming token ${TOKEN}\n`);
  const { diagnostics } = await (await fetch(sim.url + '/_sim/api/diagnostics')).json();
  const [{ message }, ...more] = diagnostics.filter(({ code }) => code === 'COMPANION_PLAIN_SECRET');
  assert.match(message, /^Companion service worker: plainEnv shows TOKEN in its log/);
  assert.deepEqual([more.length, message.includes(TOKEN)], [0, false]);
});

test('an unknown placeholder fails the start with the service, the setting and the known placeholders', async (t) => {
  const root = await workspace(t);
  const cases = [
    [{ env: { API_URL: '${dataverseorigin}/api' } }, '${dataverseorigin} in env.API_URL', 'dataverseOrigin'],
    [{ env: { PEER: '${wroker.origin}' } }, '${wroker.origin} in env.PEER', 'worker.origin'],
    [{ env: { PEER: '${worker.url}' } }, '${worker.url} in env.PEER', null],
    [{ environmentVariables: { x_Api: 'a${orign}' } }, '${orign} in environmentVariables.x_Api', 'origin'],
    [
      { operations: { 'cloud-flow:x_Orders': { mode: 'mock', response: { list: ['${Origin}'] } } } },
      '${Origin} in operations.cloud-flow:x_orders.response.list[0]',
      'origin',
    ],
  ];
  for (const [settings, place, meant] of cases)
    for (const read of [readers.companionServices, readers.startupProfile]) {
      const started = startCompanions([read({ ...worker, ...settings }, root)], attaching([]));
      await assert.rejects(
        started.then((companions) => companions.close()),
        ({ message }) => {
          const start = `Unknown placeholder ${place} of companion service worker. `;
          assert.equal(message.slice(0, start.length).toLowerCase(), start.toLowerCase());
          if (meant) assert.match(message, new RegExp(`Close matches: ${meant.replace('.', String.raw`\.`)}[.,]`));
          assert.match(message, /Available placeholders: origin, .*dataverseOrigin.*worker\.origin\. Write \$\$\{/);
          return true;
        },
      );
    }
  await assert.rejects(fs.stat(path.join(root, 'port.txt')), { code: 'ENOENT' });
});

test('a shell variable stays as it is written and is reported; $${...} writes any placeholder literally', async (t) => {
  const root = await workspace(t);
  const started = async (API_URL, environmentVariables = {}) => {
    const diagnostics = [];
    let values;
    const companions = await startCompanions(
      [readers.companionServices({ ...worker, env: { API_URL }, environmentVariables }, root)],
      { ...attaching(diagnostics), attach: async (plan) => void (values = plan) },
    );
    await companions.close();
    return { text: await fs.readFile(path.join(root, 'api.txt'), 'utf8'), diagnostics, plan: values };
  };
  const shell = '${VAR}/${HOME_DIR:-x}/$PLAIN/${a b}';
  const kept = await started(shell);
  assert.equal(kept.text, shell);
  assert.deepEqual(
    kept.diagnostics.map(({ code }) => code),
    ['COMPANION_VARIABLE_NOT_REPLACED'],
  );
  assert.match(
    kept.diagnostics[0].message,
    /^Companion service worker gets \$\{VAR\} in env\.API_URL as it is written/,
  );
  const escaped = await started('$${VAR} $${longdate} $${origin} $${other.origin}', { x_Text: 'use $${clientSecret}' });
  assert.equal(escaped.text, '${VAR} ${longdate} ${origin} ${other.origin}');
  assert.deepEqual(escaped.diagnostics, []);
  // The escaped name of a secret is a text, not a value that holds the secret.
  assert.equal(escaped.plan.values.x_Text, 'use ${clientSecret}');
  assert.equal(escaped.plan.secretBindings.size, 0);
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

// @test-kind contract: a placeholder without a value names its setting and what to switch on (mirage/docs/data-packs.md)
test('an identity value that a setting cannot have is refused with the setting and the next step', async (t) => {
  const root = await workspace(t);
  const api = { origin: 'http://127.0.0.1:43210', tenantId: 'contoso-tenant', authority: 'http://127.0.0.1:43211' };
  const refusal = async (settings, context = {}) => {
    const started = startCompanions([readers.companionServices({ ...worker, ...settings }, root)], {
      ...attaching([]),
      ...context,
    });
    return started.then(
      (companions) => companions.close(),
      (error) => error.message,
    );
  };
  const of = 'of companion service worker';
  const application = 'Set clientId (a local confidential application) and entraAuthority: local on this service.';
  const endpoints = (part) =>
    `Switch on providers.azureEndpoints, with its ${part} endpoints, for the site or the profile.`;
  const dataverse = 'Switch on dataverse.enabled for the site or the profile.';
  const missing = {
    clientId: application,
    clientSecret: application,
    tenantId: dataverse,
    authorityUrl: dataverse,
    dataverseOrigin: dataverse,
    storageConnectionString: endpoints('storage'),
    serviceBusConnectionString: endpoints('Service Bus'),
  };
  for (const [field, next] of Object.entries(missing))
    assert.equal(
      await refusal({ env: { JOB_STORAGE: `\${${field}}` } }),
      `Unavailable companion identity \${${field}} in env.JOB_STORAGE ${of}. ${next}`,
    );
  assert.equal(
    await refusal({ env: { JOB_STORAGE: '${worker.tenantId}' } }, { dataverse: api }),
    `Unknown placeholder \${worker.tenantId} in env.JOB_STORAGE ${of}. Write \${tenantId}: only origin takes the name of a service.`,
  );
  // A secret has no place in a mock response or a rewrite, whether or not the runtime has it.
  const mock = { 'cloud-flow:x_Orders': { mode: 'mock', response: { url: '${clientSecret}' } } };
  assert.equal(
    await refusal({ operations: mock }, { dataverse: api }),
    `\${clientSecret} in operations.cloud-flow:x_orders.response.url ${of} is a secret. Only env and environmentVariables of a service take it.`,
  );
});

test('the other settings of a service take the identity values that are no secrets', async (t) => {
  const root = await workspace(t);
  const service = readers.companionServices(
    {
      ...worker,
      operations: { 'cloud-flow:x_Orders': { mode: 'mock', response: { tenant: '${tenantId}' } } },
      pluginOutbound: { rewrites: [{ from: 'https://contoso.example.test/', to: '${origin}/${tenantId}/' }] },
    },
    root,
  );
  let plan;
  const companions = await startCompanions([service], {
    ...attaching([]),
    dataverse: { tenantId: 'contoso-tenant' },
    attach: async (value) => void (plan = value),
  });
  await companions.close();
  assert.equal(Object.values(plan.operations)[0].response.tenant, 'contoso-tenant');
  assert.match(plan.rewrites[0].to, /^http:\/\/127\.0\.0\.1:\d+\/contoso-tenant\/$/);
});

// Writes its arguments and the address of the first readiness request, then answers that it is ready.
const ARGUMENTS_WORKER = `import fs from 'node:fs';
import http from 'node:http';
fs.writeFileSync('arguments.json', JSON.stringify(process.argv.slice(2)));
let asked;
http
  .createServer((request, response) => {
    if (asked === undefined) fs.writeFileSync('ready.txt', (asked = request.url));
    response.end('worker');
  })
  .listen(Number(process.env.PORT), '127.0.0.1');`;

async function argumentsWorkspace(t) {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, 'arguments.mjs'), ARGUMENTS_WORKER);
  return root;
}
const argumentsService = (...rest) => ({ ...worker, command: [process.execPath, './arguments.mjs', ...rest] });
const api = {
  dataverse: { origin: 'http://127.0.0.1:43210', authority: 'http://127.0.0.1:43211', tenantId: 'contoso-tenant' },
};

// @test-kind contract: command, readinessPath and readinessUrl take the placeholders of a service (mirage/docs/data-packs.md)
test('command and readinessPath get the values of their placeholders, and report every other text they keep', async (t) => {
  const root = await argumentsWorkspace(t);
  const diagnostics = [];
  const given = ['${dataverseOrigin}/api', '${worker.origin}', '${tenantId}', '$${origin}', '${HOME}', '${port}'];
  const service = { ...argumentsService(...given, '${link.origin}'), readinessPath: '/ready?tenant=${tenantId}' };
  const companions = await startCompanions([readers.companionServices(service, root)], {
    ...attaching(diagnostics),
    ...api,
  });
  try {
    const [first, origin, ...rest] = JSON.parse(await fs.readFile(path.join(root, 'arguments.json'), 'utf8'));
    assert.equal(first, 'http://127.0.0.1:43210/api');
    assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    assert.deepEqual(rest, ['contoso-tenant', '${origin}', '${HOME}', '${port}', '${link.origin}']);
  } finally {
    await companions.close();
  }
  assert.equal(await fs.readFile(path.join(root, 'ready.txt'), 'utf8'), '/ready?tenant=contoso-tenant');
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    Array(3).fill('COMPANION_VARIABLE_NOT_REPLACED'),
  );
  const [home, port, link] = diagnostics.map(({ message }) => message);
  assert.match(home, /gets \$\{HOME\} in command\[6\] as it is written: Mirage does not replace environment/);
  assert.match(port, /gets \$\{port\} in command\[7\] as it is written: it is no placeholder of Mirage\./);
  assert.match(link, /gets \$\{link\.origin\} in command\[8\] .*Available placeholders: origin, /);
});

test('a readinessUrl takes ${origin}, and no readiness address leaves the service', async (t) => {
  const root = await argumentsWorkspace(t);
  const { readinessPath, ...base } = argumentsService();
  assert.equal(readinessPath, '/ready');
  const started = (settings) =>
    startCompanions([readers.companionServices({ ...base, ...settings }, root)], { ...attaching([]), ...api });
  await (await started({ readinessUrl: '${origin}/ready?api=${dataverseOrigin}' })).close();
  assert.equal(await fs.readFile(path.join(root, 'ready.txt'), 'utf8'), '/ready?api=http://127.0.0.1:43210');
  await assert.rejects(started({ readinessUrl: '${dataverseOrigin}/ready' }), {
    message: /^Companion service worker: readinessUrl must stay on http:\/\/127\.0\.0\.1:\d+\.$/,
  });
  await assert.rejects(started({ readinessPath: '/ready/${tenant}' }), {
    message: /^Unknown placeholder \$\{tenant\} in readinessPath of companion service worker\./,
  });
});

// @test-kind security: a secret reaches a service only in a variable, never on its command line or in an address
test('a command and a readiness address take no secret', async (t) => {
  const root = await argumentsWorkspace(t);
  const azure = {
    MIRAGE_AZURE_STORAGE_CONNECTION_STRING: 'AccountKey=invented-storage',
    MIRAGE_SERVICEBUS_CONNECTION_STRING: 'SharedAccessKey=invented-bus',
  };
  const refused = async (settings, secret, place) => {
    const started = startCompanions([readers.companionServices(settings, root)], { ...attaching([]), azure });
    await assert.rejects(
      started.then((companions) => companions.close()),
      {
        message: `${secret} in ${place} of companion service worker is a secret. Only env and environmentVariables of a service take it.`,
      },
    );
  };
  for (const secret of ['${clientSecret}', '${storageConnectionString}', '${serviceBusConnectionString}']) {
    await refused(argumentsService(secret), secret, 'command[2]');
    await refused({ ...argumentsService(), readinessPath: '/ready/' + secret }, secret, 'readinessPath');
  }
  await assert.rejects(fs.stat(path.join(root, 'arguments.json')), { code: 'ENOENT' });
});

// @test-kind contract: a setting that is used as it is written refuses a placeholder (mirage/docs/data-packs.md)
test('cwd, logFile and the prefix of a rewrite refuse a placeholder, wherever services are read', () => {
  const to = '${origin}/';
  const cases = [
    [{ cwd: 'jobs/${tenantId}' }, 'cwd', '${tenantId}'],
    [{ logFile: '${worker.origin}.log' }, 'logFile', '${worker.origin}'],
    [{ rewriteFrom: ['${dataverseOrigin}/'] }, 'rewriteFrom[0]', '${dataverseOrigin}'],
    [
      {
        rewriteFrom: ['https://jobs.example.test/'],
        pluginOutbound: { rewrites: [{ from: 'https://contoso.example.test/${clientId}/', to }] },
      },
      'pluginOutbound.rewrites[0].from',
      '${clientId}',
    ],
  ];
  for (const [settings, setting, text] of cases)
    for (const [reader, read] of Object.entries(readers))
      assert.throws(
        () => read({ ...worker, ...settings }, '/invented'),
        (error) =>
          error.message.endsWith(
            `companionServices[0].${setting} takes no placeholder: ${text} would be used as it is written. Write the value itself.`,
          ),
        `${reader} ${setting}`,
      );
  const fixed = { name: 'worker', command: ['node'], readinessUrl: '${origin}/ready' };
  assert.throws(() => readers.companionServices(fixed, '/invented'), {
    message: /companionServices\[0\]\.readinessUrl takes \$\{origin\} only with port: 0\.$/,
  });
});
