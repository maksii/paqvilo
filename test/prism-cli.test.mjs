// @test-kind contract: the `paqvilo prism` command line, Refract resolution and the PPTB package layout are Paqvilo's own design
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { resolveRefract, startRefract } from '../prism/refract-runtime.mjs';
import { writePptbPackage } from '../prism/pptb-package.mjs';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const paqvilo = (args, env = {}) =>
  run(process.execPath, [CLI, ...args], { env: { ...process.env, PAQVILO_REFRACT: '', ...env } }).then(
    (result) => ({ code: 0, ...result }),
    (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
  );

async function folder(t, prefix) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), prefix));
  ownedFixture(t).add(() => fs.rm(directory, { recursive: true, force: true }));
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
  const unpublished = await folder(t, 'paqvilo-prism-unpublished-');
  await fs.writeFile(path.join(unpublished, 'Refract.slnx'), '');
  assert.throws(() => resolveRefract({ refract: unpublished, env: {} }), { code: 'refract_not_built' });
});

test('a PPTB package keeps the portable modules at their Prism-relative paths', async (t) => {
  const root = await fakeCheckout(t);
  const out = await folder(t, 'paqvilo-prism-pptb-');
  await writePptbPackage({
    toolId: 'fetchxml-builder',
    out,
    refract: resolveRefract({ refract: root, env: {} }),
    version: '0.9.9',
  });
  const manifest = JSON.parse(await fs.readFile(path.join(out, 'package.json'), 'utf8'));
  for (const key of ['name', 'version', 'displayName', 'description', 'license', 'contributors', 'configurations'])
    assert.ok(manifest[key], key);
  assert.ok(manifest.configurations.repository && manifest.configurations.readmeUrl);
  assert.equal(manifest.features.minAPI, '1.2.8', 'a .NET worker needs features.minAPI');
  const workers = JSON.parse(await fs.readFile(path.join(out, 'pptb.config.json'), 'utf8')).workers;
  assert.equal(workers.refract.kind, 'dotnet-tool');
  const page = await fs.readFile(path.join(out, 'dist', 'index.html'), 'utf8');
  assert.match(page, /"packageId":"Cinteros.Xrm.FetchXmlBuilder"/);
  assert.match(page, /src="\.\/pptb\/tool\.mjs"/);
  for (const file of [
    'pptb/tool.mjs',
    'ui/adapters/pptb-host.mjs',
    'ui/tools/original-tool.mjs',
    'kit/live-controls.js',
    'kit/live-controls.css',
  ])
    await fs.access(path.join(out, 'dist', file));
  const tool = await fs.readFile(path.join(out, 'dist', 'pptb', 'tool.mjs'), 'utf8');
  for (const [, specifier] of tool.matchAll(/from '(\.\.?\/[^']+)'/g))
    await fs
      .access(path.resolve(out, 'dist', 'pptb', specifier))
      .catch(() => assert.fail(`${specifier} is not packaged`));
  await assert.rejects(
    writePptbPackage({ toolId: 'nope', out, refract: resolveRefract({ refract: root, env: {} }), version: '0' }),
    { code: 'invalid_argument' },
  );
});

// A stand-in `xrm-bridge` that records its arguments and environment, then serves readiness and status like Refract.
const FAKE_BRIDGE = `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
fs.writeFileSync(require('node:path').join(option('--data'), 'launch.json'), JSON.stringify({ args, env: process.env }));
const server = http.createServer((req, res) => res.end(JSON.stringify({ runtime: '.NET test', platform: 'test' })));
server.listen(0, '127.0.0.1', () => {
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(option('--ready-file'), JSON.stringify({ schemaVersion: 1, endpoint, pid: process.pid }));
});
process.on('SIGTERM', () => process.exit(0));
`;

// @test-kind security: Prism starts Refract without auto-started tools and without Prism's own secrets in its environment
test(
  'Refract starts without message auto-start and without Prism’s secrets',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await fakeCheckout(t);
    const executable = path.join(root, 'artifacts', 'refract', 'xrm-bridge');
    await fs.writeFile(executable, FAKE_BRIDGE, { mode: 0o755 });
    const state = await folder(t, 'paqvilo-prism-daemon-');
    const refract = resolveRefract({ refract: root, env: {} });
    assert.deepEqual(refract.command, [executable]);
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
    assert.ok(launch.env.PATH);
    await daemon.stop();
    assert.deepEqual(await daemon.exited.then((exit) => exit.code ?? exit.signal), 0);
    assert.deepEqual(await fs.readdir(path.join(state, 'run')), [], 'the readiness file is removed');
  },
);

// @test-kind contract: transport failures reach the UI as stable codes, and a call can wait longer than the default
test('the Refract client reports timeouts and an unreachable daemon with their own codes', async (t) => {
  const http = await import('node:http');
  const { once } = await import('node:events');
  const { refractClient } = await import('../prism/refract-client.mjs');
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/slow')) setTimeout(() => res.end('{}'), 300);
    else res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ownedFixture(t).add(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  const client = refractClient(`http://127.0.0.1:${server.address().port}`, { timeoutMs: 100 });
  await assert.rejects(client.request('GET', '/slow'), { code: 'refract_timeout', status: 504 });
  assert.deepEqual(await client.request('GET', '/slow', undefined, { timeoutMs: 2_000 }), {});
  const closed = refractClient('http://127.0.0.1:9', { timeoutMs: 2_000 });
  await assert.rejects(closed.status(), { code: 'refract_unreachable', status: 502 });
});
