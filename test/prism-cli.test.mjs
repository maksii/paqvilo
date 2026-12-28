// @test-kind contract: the `paqvilo prism` command line, Refract resolution and the PPTB package layout are Paqvilo's own design
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';
import { daemonEnvironment, resolveRefract, startRefract } from '../prism/refract-runtime.mjs';
import { writePptbPackage } from '../prism/pptb-package.mjs';
import { startPrism } from '../prism/server.mjs';
import { prismPaths } from '../prism/state.mjs';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const paqvilo = (args, env = {}) =>
  run(process.execPath, [CLI, ...args], { env: { ...process.env, PAQVILO_REFRACT: '', ...env } }).then(
    (result) => ({ code: 0, ...result }),
    (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  );

async function folder(t, prefix) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), prefix));
  ownedFixture(t).add(() => removeFixtureDirectory(directory));
  return directory;
}

async function fakeCheckout(t) {
  const root = await folder(t, 'paqvilo-prism-refract-');
  await fs.writeFile(path.join(root, 'Refract.slnx'), '<Solution />');
  const bin = path.join(root, 'artifacts', 'refract');
  await fs.mkdir(path.join(bin, 'wwwroot'), { recursive: true });
  await fs.writeFile(path.join(bin, 'xrm-bridge.dll'), '');
  for (const file of ['live-controls.js', 'live-dialogs.js', 'live-affordances.js', 'live-controls.css'])
    await fs.writeFile(path.join(bin, 'wwwroot', file), `/* ${file} */`);
  return root;
}

// @test-kind tooling: the documented Docker build uses the Prism checkout even before the next image release
test('the Prism Docker recipe uses the base built from this checkout', async () => {
  const dockerfile = await fs.readFile(new URL('../docker/prism.Dockerfile', import.meta.url), 'utf8');
  const guide = await fs.readFile(new URL('../docs/docker.md', import.meta.url), 'utf8');
  const base = /^ARG PAQVILO_IMAGE=(\S+)$/m.exec(dockerfile)?.[1];
  assert.ok(base);
  assert.ok(guide.includes(`docker build --build-arg VARIANT=slim -t ${base} .`));
  assert.match(dockerfile, /^FROM \$\{PAQVILO_IMAGE\}$/m);
});

test('prism help lists its commands and the top-level help names prism', async () => {
  const help = await paqvilo(['prism', '--help']);
  assert.equal(help.code, 0);
  for (const command of ['dev', 'status', 'stop', 'doctor', 'connections', 'pptb'])
    assert.match(help.stdout, new RegExp(`\\n  ${command} `));
  assert.match((await paqvilo(['--help'])).stdout, /paqvilo prism <command>/);
});

test('an unknown prism command or a misplaced option fails with a stable code', async () => {
  const unknown = await paqvilo(['prism', 'deploy', '--json']);
  assert.equal(unknown.code, 1);
  assert.equal(JSON.parse(unknown.stdout).error.code, 'unknown_command');
  const misplaced = await paqvilo(['prism', 'status', '--refract', 'x', '--json']);
  assert.equal(JSON.parse(misplaced.stdout).error.code, 'unsupported_option');
});

test('Prism uses the toolkit help, argument and suggestion contracts', async () => {
  const command = async (...args) => JSON.parse((await paqvilo(['prism', ...args, '--json'])).stdout);
  assert.equal((await command('--invented-bogus')).error.code, 'unsupported_option');
  assert.equal(JSON.parse((await paqvilo(['prism', '--json', '--help'])).stdout).command, 'help');
  const help = await command('status', '--help');
  assert.equal(help.command, 'help');
  assert.match(help.usage, /Usage: paqvilo prism status/);
  assert.doesNotMatch(help.usage, /--refract/);
  assert.equal((await command('statu')).error.suggestion, 'status');
  assert.equal((await command('status', '--staet', 'x')).error.suggestion, '--state');
  assert.equal((await command('status', '--state', ' ')).error.code, 'invalid_argument');
  assert.equal((await command('status', '--refract', 'x', '--help')).error.code, 'unsupported_option');
  assert.equal((await paqvilo(['prism', 'status', '--', '--json'])).stdout, '');
});

test('without a Refract build Prism says how to provide one', async () => {
  const result = await paqvilo(['prism', 'doctor', '--json']);
  assert.equal(result.code, 1);
  const error = JSON.parse(result.stdout).error;
  assert.equal(error.code, 'refract_not_configured');
  assert.match(error.message, /PAQVILO_REFRACT/);
});

test('a Refract checkout resolves to its publish output, staged host and renderer kit', async (t) => {
  const root = await fakeCheckout(t);
  const refract = resolveRefract({ refract: root, env: {} });
  assert.deepEqual(refract.command, ['dotnet', path.join(root, 'artifacts', 'refract', 'xrm-bridge.dll')]);
  assert.equal(refract.hostDirectory, path.join(root, 'artifacts', 'local-ui', 'host'));
  assert.equal(refract.hostStaged, false);
  assert.equal(refract.kitDirectory, path.join(root, 'artifacts', 'refract', 'wwwroot'));
  const executable = path.join(
    root,
    'artifacts',
    'refract',
    process.platform === 'win32' ? 'xrm-bridge.exe' : 'xrm-bridge',
  );
  await fs.writeFile(executable, '');
  assert.deepEqual(resolveRefract({ refract: root, env: {} }).command, [executable]);
  const unpublished = await folder(t, 'paqvilo-prism-unpublished-');
  await fs.writeFile(path.join(unpublished, 'Refract.slnx'), '');
  assert.throws(() => resolveRefract({ refract: unpublished, env: {} }), { code: 'refract_not_built' });
});

// @test-kind compatibility: PPTB 1.2.8 browserviewProtocolManager.ts serves JavaScript MIME only for .js. See @pptb/types 1.2.8 for worker platform aliases.
test('a PPTB package keeps Prism-relative modules loadable by the desktop webview', async (t) => {
  const root = await fakeCheckout(t);
  const out = await folder(t, 'paqvilo-prism-pptb-');
  await writePptbPackage({
    toolId: 'fetchxml-builder',
    out,
    refract: resolveRefract({ refract: root, env: {} }),
    version: '1.0.0',
  });
  const manifest = JSON.parse(await fs.readFile(path.join(out, 'package.json'), 'utf8'));
  for (const key of ['name', 'version', 'displayName', 'description', 'license', 'contributors', 'configurations'])
    assert.ok(manifest[key], key);
  assert.ok(manifest.configurations.repository && manifest.configurations.readmeUrl);
  assert.equal(manifest.features.minAPI, '1.2.8', 'a .NET worker needs features.minAPI');
  assert.deepEqual(manifest.features.connections, { min: 1, max: 2 });
  await fs.access(path.join(out, 'dist', manifest.icon));
  const workers = JSON.parse(await fs.readFile(path.join(out, 'pptb.config.json'), 'utf8')).workers;
  assert.equal(workers.refract.kind, 'dotnet-tool');
  assert.equal(manifest.version, '1.0.0');
  assert.equal(workers.refract.packageVersion, '0.9.9');
  const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
  assert.deepEqual(workers.refract.platforms, [`${platform}-${process.arch}`]);
  const feed = path.join(root, 'artifacts', 'pptb');
  await fs.mkdir(feed);
  workers.refract.packageVersion = '1.2.3';
  workers.refract.platforms = ['windows-arm64'];
  await fs.writeFile(path.join(feed, 'pptb.config.json'), JSON.stringify({ workers }));
  const packaged = await folder(t, 'paqvilo-prism-worker-');
  await writePptbPackage({
    toolId: 'data-transporter',
    out: packaged,
    refract: resolveRefract({ refract: root, env: {} }),
    version: '1.0.0',
  });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(packaged, 'pptb.config.json'), 'utf8')), { workers });
  const page = await fs.readFile(path.join(out, 'dist', 'index.html'), 'utf8');
  assert.match(page, /"packageId":"Cinteros.Xrm.FetchXmlBuilder"/);
  assert.match(page, /src="\.\/pptb\/tool\.js"/);
  for (const file of [
    'pptb/tool.js',
    'ui/adapters/pptb-host.js',
    'ui/tools/original-tool.js',
    'kit/live-controls.js',
    'kit/live-controls.css',
  ])
    await fs.access(path.join(out, 'dist', file));
  const modules = new Set([path.join(out, 'dist', 'pptb', 'tool.js')]);
  for (const file of modules) {
    const source = await fs.readFile(file, 'utf8');
    for (const [, specifier] of source.matchAll(/from ['"](\.\.?\/[^'"]+)['"]/g)) {
      assert.match(specifier, /\.js$/);
      modules.add(path.resolve(path.dirname(file), specifier));
    }
  }
  await assert.rejects(
    writePptbPackage({
      toolId: 'data-transporter',
      out,
      refract: resolveRefract({ refract: root, env: {} }),
      version: '1.0.0',
    }),
    { code: 'invalid_argument' },
  );
  assert.equal(await fs.readFile(path.join(out, 'dist', 'index.html'), 'utf8'), page);
  await assert.rejects(
    writePptbPackage({ toolId: 'nope', out, refract: resolveRefract({ refract: root, env: {} }), version: '0' }),
    { code: 'invalid_argument' },
  );
});

// A stand-in `xrm-bridge` that records its arguments and environment, then serves readiness and status like Refract.
const fakeBridge = (
  expectedPackageIdentity = true,
  hostMatched = true,
  expectedLegacyConnection = true,
) => `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const status = {
  runtime: '.NET test',
  platform: 'test',
  originalHostAvailable: !process.env.PRISM_TEST_UPSTREAM_SECRET,
  stagedHostAbi: { legacyConcreteClientMatched: ${hostMatched} },
  capabilities: { expectedPackageIdentity: ${expectedPackageIdentity}, expectedLegacyConnection: ${expectedLegacyConnection} },
};
if (args.includes('doctor')) {
  console.log(JSON.stringify({ ok: true, result: status }));
  process.exit(0);
}
const env = { ...process.env };
for (const key of Object.keys(env)) if (key !== 'PAQVILO_PRISM_BROKER_KEY') env[key] = true;
fs.writeFileSync(require('node:path').join(option('--data'), 'launch.json'), JSON.stringify({ args, env }));
const server = http.createServer((req, res) => res.end(JSON.stringify(status)));
server.listen(0, '127.0.0.1', () => {
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(option('--ready-file'), JSON.stringify({ schemaVersion: 1, endpoint, pid: process.pid }));
});
// Like Refract's --stop-with-stdin: the daemon ends when its standard input closes.
process.stdin.resume().on('end', () => {
  fs.writeFileSync(require('node:path').join(option('--data'), 'ended'), '');
  process.exit(0);
});
`;

// @test-kind security: Prism starts Refract without auto-started tools and without Prism's own secrets in its environment
test('Refract starts without message auto-start and without Prism’s secrets', async (t) => {
  const root = await fakeCheckout(t);
  const script = path.join(root, 'bridge.cjs');
  await fs.writeFile(script, fakeBridge());
  const state = await folder(t, 'paqvilo-prism-daemon-');
  const refract = { ...resolveRefract({ refract: root, env: {} }), command: [process.execPath, script] };
  const previous = process.env.PRISM_TEST_UPSTREAM_SECRET;
  process.env.PRISM_TEST_UPSTREAM_SECRET = 's3cret';
  let daemon;
  try {
    daemon = await startRefract({
      refract,
      data: path.join(state, 'data'),
      run: path.join(state, 'run'),
      logs: path.join(state, 'logs'),
      env: { PAQVILO_PRISM_BROKER_KEY: 'broker' },
    });
  } finally {
    if (previous === undefined) delete process.env.PRISM_TEST_UPSTREAM_SECRET;
    else process.env.PRISM_TEST_UPSTREAM_SECRET = previous;
  }
  assert.equal(daemon.status.runtime, '.NET test');
  const launch = JSON.parse(await fs.readFile(path.join(state, 'data', 'launch.json'), 'utf8'));
  assert.ok(launch.args.includes('--no-message-auto-start'));
  assert.deepEqual(launch.args.slice(launch.args.indexOf('serve'), launch.args.indexOf('serve') + 2), [
    'serve',
    '--api-only',
  ]);
  assert.equal(launch.env.PAQVILO_PRISM_BROKER_KEY, 'broker');
  assert.equal(launch.env.PRISM_TEST_UPSTREAM_SECRET, undefined, 'an upstream secret stays with Prism');
  assert.ok(Object.keys(launch.env).some((name) => name.toUpperCase() === 'PATH'));
  assert.ok(launch.args.includes('--stop-with-stdin'));
  await daemon.stop();
  assert.deepEqual(await daemon.exited.then((exit) => exit.code ?? exit.signal), 0);
  assert.deepEqual(await fs.readdir(path.join(state, 'run')), [], 'the readiness file is removed');
});

/** A Node copy named dotnet runs the stand-in as `dotnet xrm-bridge.dll`. */
async function bridgeCheckout(t, script) {
  const root = await fakeCheckout(t);
  await fs.writeFile(path.join(root, 'artifacts', 'refract', 'xrm-bridge.dll'), script);
  const tools = path.join(root, 'tools');
  await fs.mkdir(tools);
  if (process.platform === 'win32') await fs.copyFile(process.execPath, path.join(tools, 'dotnet.exe'));
  else await fs.symlink(process.execPath, path.join(tools, 'dotnet'));
  const state = path.join(root, 'state');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  return { root, state, env: { ...env, DOTNET_ROOT: tools, PATH: tools + path.delimiter + process.env.PATH } };
}

test('a framework-dependent publish can use DOTNET_ROOT without a dotnet command on PATH', async (t) => {
  const { root, env } = await bridgeCheckout(t, fakeBridge());
  const args = ['prism', 'doctor', '--refract', root, '--json'];
  const doctor = await paqvilo(args, { ...env, PATH: root });
  assert.equal(doctor.code, 0);
  assert.equal(JSON.parse(doctor.stdout).ready, true);
  const failed = await paqvilo(args, { ...env, DOTNET_ROOT: root, PATH: root });
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).error.code, 'refract_runtime_missing');
});

test('doctor and dev reject an incomplete renderer kit', async (t) => {
  const { root, state, env } = await bridgeCheckout(t, fakeBridge());
  await fs.rm(path.join(root, 'artifacts', 'refract', 'wwwroot', 'live-controls.css'));
  const args = ['--refract', root, '--json'];
  const doctor = await paqvilo(['prism', 'doctor', ...args], env);
  assert.equal(doctor.code, 1);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.ready, false);
  assert.equal(report.ok, false);
  assert.equal(report.kit, false);
  const dev = await paqvilo(['prism', 'dev', ...args, '--state', state], env);
  assert.equal(JSON.parse(dev.stdout).error.code, 'refract_not_built');
});

test('doctor requires the staged connector and SDK pair Refract can use for legacy clients', async (t) => {
  const { root, env } = await bridgeCheckout(t, fakeBridge(true, false));
  const result = await paqvilo(['prism', 'doctor', '--refract', root, '--json'], env);
  const report = JSON.parse(result.stdout);
  assert.equal(result.code, 1);
  assert.equal(report.originalHostAvailable, true);
  assert.equal(report.legacyConcreteClientMatched, false);
  assert.equal(report.ready, false);
  assert.equal(report.ok, false);
  assert.equal(report.error.code, 'refract_host_incompatible');
});

// @test-kind security: consent depends on Refract checking the approved package before activation
test('doctor and dev refuse a daemon without package identity checks and clean up its state', async (t) => {
  const { root, state, env } = await bridgeCheckout(t, fakeBridge(false));
  for (const command of [['doctor'], ['dev', '--state', state, '--port', '0']]) {
    const result = await paqvilo(['prism', ...command, '--refract', root, '--json'], env);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).error.code, 'refract_incompatible');
  }
  await fs.access(path.join(state, 'refract', 'ended'));
  await assert.rejects(fs.access(path.join(state, 'session.json.lock')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(state, 'run')), []);
});

// @test-kind security: shortcut launch must bind only the connection reviewed in Prism
test('doctor and dev require legacy connection checks at launch', async (t) => {
  const { root, state, env } = await bridgeCheckout(t, fakeBridge(true, true, false));
  for (const command of [['doctor'], ['dev', '--state', state, '--port', '0']]) {
    const result = await paqvilo(['prism', ...command, '--refract', root, '--json'], env);
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stdout).error.code, 'refract_incompatible');
    assert.match(JSON.parse(result.stdout).error.message, /expectedLegacyConnection/);
  }
});

test('doctor preserves Refract errors and checks the exit code', async (t) => {
  const { root, env } = await bridgeCheckout(
    t,
    `
    console.log(JSON.stringify({ok:false,errors:[{code:'bad_profile',message:'Bad profile'}]}));
    process.exitCode = 1;
  `,
  );
  const check = () => paqvilo(['prism', 'doctor', '--refract', root, '--json'], env);
  const failed = await check();
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).error.code, 'bad_profile');
  await fs.writeFile(
    path.join(root, 'artifacts', 'refract', 'xrm-bridge.dll'),
    `
    console.log(JSON.stringify({ok:true,result:{originalHostAvailable:true,capabilities:{expectedPackageIdentity:true,expectedLegacyConnection:true}}}));
    process.exitCode = 1;
  `,
  );
  assert.equal((await check()).code, 1);
});

// @test-kind security: package feed credentials and unrelated .NET variables stay in the launching shell
test('only runtime settings needed to find .NET reach Refract', () => {
  const runtime = { DOTNET_ROOT: '/runtime', DOTNET_ROOT_ARM64: '/runtime/arm64' };
  assert.deepEqual(daemonEnvironment({ ...runtime, NUGET_API_KEY: 'test', DOTNET_TEST_SECRET: 'test' }), runtime);
});

// @test-kind security: diagnostics use the same filtered environment as the daemon
test('doctor does not inherit connection secrets from the calling shell', async (t) => {
  const { root, env } = await bridgeCheckout(t, fakeBridge());
  const result = await paqvilo(['prism', 'doctor', '--refract', root, '--json'], {
    ...env,
    PRISM_TEST_UPSTREAM_SECRET: 'test',
  });
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).ready, true);
});

test('only one Prism may own a profile while its daemon is starting, and a failed start releases it', async (t) => {
  const root = await folder(t, 'paqvilo-prism-owner-');
  const paths = prismPaths({ state: root });
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const options = { paths, refract: { root } };
  const first = startPrism({
    ...options,
    startDaemon: async () => {
      entered.resolve();
      await resume.promise;
      throw new Error('first failed');
    },
  });
  await entered.promise;
  const attempt = () =>
    startPrism({
      ...options,
      startDaemon: async () => {
        throw new Error('started');
      },
    });
  try {
    await assert.rejects(attempt(), { code: 'prism_running' });
  } finally {
    resume.resolve();
    await assert.rejects(first, /first failed/);
  }
  await assert.rejects(attempt(), /started/);
});

async function startDev(t) {
  const { root, state, env } = await bridgeCheckout(t, fakeBridge());
  const child = spawn(
    process.execPath,
    [CLI, 'prism', 'dev', '--refract', root, '--state', state, '--mirage-dir', root, '--port', '0', '--json'],
    {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  ownedFixture(t).add(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  const started = JSON.parse(String((await once(child.stdout, 'data'))[0]));
  return { child, exited, started, state, daemonEnded: path.join(state, 'refract', 'ended') };
}

// @test-kind contract: `prism stop` ends Prism and its daemon with their clean-up on every platform
test('prism stop asks the running instance to clean up', async (t) => {
  const { child, exited, started, state, daemonEnded } = await startDev(t);
  const status = JSON.parse((await paqvilo(['prism', 'status', '--state', state, '--json'])).stdout);
  assert.equal(status.running, true);
  assert.equal(status.url, started.url);
  const stopped = JSON.parse((await paqvilo(['prism', 'stop', '--state', state, '--json'])).stdout);
  assert.equal(stopped.stopped, true);
  assert.deepEqual(await exited, [0, null]);
  assert.equal(status.pid, child.pid, 'the foreground launcher owns Prism directly');
  await fs.access(daemonEnded);
  await assert.rejects(fs.access(path.join(state, 'session.json')), { code: 'ENOENT' });
});

// @test-kind contract: a Prism that is killed outright leaves no Refract daemon behind
test('the Refract daemon ends with a killed Prism', async (t) => {
  const { child, exited, state, daemonEnded } = await startDev(t);
  child.kill('SIGKILL');
  await exited;
  const status = JSON.parse((await paqvilo(['prism', 'status', '--state', state, '--json'])).stdout);
  if (status.running) await paqvilo(['prism', 'stop', '--state', state, '--json']);
  assert.equal(status.running, false, 'a killed launcher must leave no orphan Prism');
  const ended = () =>
    fs.access(daemonEnded).then(
      () => true,
      () => false,
    );
  while (!(await ended())) await delay(50);
  assert.ok(await ended());
});

// @test-kind contract: transport failures reach the UI as stable codes, and only calls that no person holds open have a limit
test('the Refract client reports timeouts and an unreachable daemon with their own codes', async (t) => {
  const http = await import('node:http');
  const { once } = await import('node:events');
  const { refractClient } = await import('../prism/refract-client.mjs');
  const server = http.createServer((req, res) => {
    if (/\/(?:slow|load)$/.test(req.url)) setTimeout(() => res.end('{}'), 300);
    else res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ownedFixture(t).add(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  const client = refractClient(`http://127.0.0.1:${server.address().port}`, { timeoutMs: 100 });
  await assert.rejects(client.request('GET', '/slow'), { code: 'refract_timeout', status: 504 });
  assert.deepEqual(await client.request('GET', '/slow', undefined, { timeoutMs: 2_000 }), {});
  // The original tool may be showing a dialog: giving up on it would end the tool.
  assert.deepEqual(await client.sessions.load('open-dialog'), {});
  const closed = refractClient('http://127.0.0.1:9', { timeoutMs: 2_000 });
  await assert.rejects(closed.status(), { code: 'refract_unreachable', status: 502 });
});
