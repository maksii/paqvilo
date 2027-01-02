// @test-kind tooling: exercises the package-cache primer and offline install metadata path with an isolated local registry
import { ownedFixture, makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cacheSpecs } from '../scripts/prime-package-cache.mjs';
import { packedPackage } from '../scripts/npm-pack.mjs';
import { fileURLToPath } from 'node:url';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const exec = promisify(execFile);
const primer = fileURLToPath(new URL('../scripts/prime-package-cache.mjs', import.meta.url));

test('primer batches every distinct package and archive in order and propagates a batch failure', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-cache-batches-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const names = Array.from({ length: 9 }, (_, i) => `test-${i}`);
  const packages = Object.fromEntries(names.map((name) => [`node_modules/${name}`, { version: '1.0.0' }]));
  await fs.writeFile(path.join(root, 'paqvilo-lock.json'), JSON.stringify({ packages }));
  await fs.mkdir(path.join(root, 'examples', 'project'), { recursive: true });
  await fs.writeFile(path.join(root, 'examples', 'project', 'package.json'), '{}');
  const log = path.join(root, 'calls.jsonl');
  const npm = path.join(root, 'npm.mjs');
  const archives = Array.from({ length: 7 }, (_, i) => `https://registry.invalid/test-${i}.tgz`);
  await fs.writeFile(
    npm,
    `import fs from 'node:fs';
    const [cmd, ...args] = process.argv.slice(2);
    if (cmd === 'cache') {
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
      if (args.includes(process.env.FAIL_ITEM)) process.exit(1);
    } else if (cmd === 'pack') {
      console.log(JSON.stringify([{ filename: 'paqvilo.tgz' }]));
    } else if (cmd === 'install') {
      const packages = ${JSON.stringify([...archives, archives[0]])}.map(resolved => ({ resolved }));
      fs.writeFileSync('package-lock.json', JSON.stringify({ packages }));
    } else process.exit(2);`,
  );
  const run = (failure = '') =>
    exec(process.execPath, [primer], {
      cwd: root,
      env: { ...process.env, npm_execpath: npm, FAIL_ITEM: failure },
      windowsHide: true,
    });
  await run();
  const calls = (await fs.readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const specs = names.map((name) => name + '@1.0.0');
  assert.deepEqual(
    calls,
    [
      ['add', ...specs.slice(0, 4)],
      ['add', ...specs.slice(4, 8)],
      ['add', specs[8]],
      ['add', ...archives.slice(0, 4), '--allow-remote=root'],
      ['add', ...archives.slice(4), '--allow-remote=root'],
    ],
    'share npm startup across up to four items without mixing the locked and resolved requests',
  );
  await assert.rejects(run(specs[3]), /Cannot prepare offline package metadata/);
  await assert.rejects(run(archives[1]), /Cannot prepare consumer cache/);
});

// Hang guard only: it serves and installs a package through a local registry; on a loaded slow host that is slow, not hung.
test(
  'demo dependency packument is primed for an offline install when only its tarball was cached',
  { skip: !process.env.npm_execpath && 'requires npm CLI context', timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const npm = process.env.npm_execpath;
    assert.ok(npm, 'run this test through npm');
    const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-offline-cache-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const pkg = path.join(root, 'package');
    const consumer = path.join(root, 'consumer');
    const cache = path.join(root, 'cache');
    await fs.mkdir(pkg);
    await fs.mkdir(consumer);
    const manifest = { name: 'invented-sdk', version: '1.0.0' };
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(pkg, 'index.js'), 'export default 1;');
    // A contributor's personal .npmrc (registry, cache, offline, package-lock) must not change what npm does here,
    // and neither must the log level of the caller: `npm run --silent` would hide the error that is asserted below.
    const userconfig = path.join(root, 'absent.npmrc');
    const run = (args, cwd) =>
      exec(process.execPath, [npm, ...args], {
        cwd,
        env: { ...process.env, npm_config_userconfig: userconfig, npm_config_loglevel: 'error' },
        windowsHide: true,
      });
    const packed = packedPackage(
      (await run(['pack', '--json', '--ignore-scripts', '--offline', '--cache', cache], pkg)).stdout,
    );
    const archive = await fs.readFile(path.join(pkg, packed.filename));
    let origin;
    const server = http.createServer((req, res) => {
      if (req.url === '/invented-sdk/-/invented-sdk-1.0.0.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(archive);
        return;
      }
      if (req.url === '/invented-sdk') {
        const info = {
          ...manifest,
          dist: { tarball: `${origin}/invented-sdk/-/invented-sdk-1.0.0.tgz`, integrity: packed.integrity },
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: manifest.name,
            'dist-tags': { latest: manifest.version },
            versions: { [manifest.version]: info },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
    origin = `http://127.0.0.1:${server.address().port}`;
    await fs.writeFile(
      path.join(consumer, 'package.json'),
      JSON.stringify({ name: 'consumer', private: true, dependencies: { 'invented-sdk': '1.0.0' } }),
    );
    const options = ['--cache', cache, '--registry', origin, '--ignore-scripts', '--no-audit', '--no-fund'];
    await run(
      ['cache', 'add', `${origin}/invented-sdk/-/invented-sdk-1.0.0.tgz`, '--allow-remote=root', ...options],
      consumer,
    );
    await assert.rejects(run(['install', '--offline', '--package-lock=false', ...options], consumer), /ENOTCACHED/);
    const specs = cacheSpecs(
      { packages: { 'node_modules/invented-sdk': { version: '1.0.0', dev: true } } },
      { devDependencies: { 'invented-sdk': '1.0.0', paqvilo: 'file:../..' } },
    );
    assert.deepEqual(specs, ['invented-sdk@1.0.0']);
    const primerRoot = path.join(root, 'primer');
    await fs.mkdir(path.join(primerRoot, 'examples', 'project'), { recursive: true });
    await fs.writeFile(
      path.join(primerRoot, 'package.json'),
      JSON.stringify({ name: 'paqvilo', version: '1.0.0', private: true, files: ['index.js'] }),
    );
    await fs.writeFile(path.join(primerRoot, 'index.js'), 'export default 1;\n');
    await fs.writeFile(
      path.join(primerRoot, 'paqvilo-lock.json'),
      JSON.stringify({
        name: 'paqvilo',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: { '': { name: 'paqvilo', version: '1.0.0' } },
      }),
    );
    await fs.writeFile(
      path.join(primerRoot, 'examples', 'project', 'package.json'),
      JSON.stringify({ name: 'primer-example', private: true, devDependencies: { 'invented-sdk': '1.0.0' } }),
    );
    const primerEnvironment = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^npm_config_(cache|registry|offline|update_notifier)$/i.test(key),
      ),
    );
    Object.assign(primerEnvironment, {
      npm_execpath: npm,
      npm_config_cache: cache,
      npm_config_userconfig: userconfig,
      npm_config_registry: origin,
      npm_config_update_notifier: 'false',
      npm_config_offline: 'false',
    });
    await exec(process.execPath, [primer], {
      cwd: primerRoot,
      env: primerEnvironment,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    await run(['install', '--offline', '--package-lock=false', ...options], consumer);
    assert.equal(
      JSON.parse(await fs.readFile(path.join(consumer, 'node_modules/invented-sdk/package.json'), 'utf8')).version,
      '1.0.0',
    );
  },
);
