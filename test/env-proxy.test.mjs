// @test-kind contract: a command asks local runtimes directly when Node is told to use the proxy of the environment
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keepLoopbackDirect } from '../lense/env-proxy.mjs';
import { tempDir } from './fixture.mjs';

const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const LOOPBACK = '127.0.0.1,localhost,[::1],::1';

async function listening(t, answer) {
  const server = http.createServer(answer).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('a status with NODE_USE_ENV_PROXY=1 reaches the runtime and sends the proxy nothing', async (t) => {
  const directory = await tempDir('paqvilo-env-proxy-');
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const proxied = [];
  const proxy = await listening(t, (request, response) => {
    proxied.push(request.url);
    response.writeHead(502).end();
  });
  const url = await listening(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ site: 'invented', pageCount: 0, runtime: { kind: 'power-pages' } }));
  });
  const records = path.join(directory, '.paqvilo', 'simulator');
  await fs.mkdir(records, { recursive: true });
  await fs.writeFile(path.join(records, `session-${process.pid}.json`), JSON.stringify({ pid: process.pid, url }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:PAQVILO_|GIT_)|_proxy$/i.test(name)),
  );
  const stdout = await new Promise((resolve, reject) =>
    execFile(
      process.execPath,
      [cli, 'mirage', 'status', '--json'],
      {
        cwd: directory,
        env: { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, NO_PROXY: 'localhost,.contoso.example' },
        windowsHide: true,
      },
      (error, output, stderr) => (error ? reject(new Error(output + stderr, { cause: error })) : resolve(output)),
    ),
  );
  assert.deepEqual(proxied, []);
  assert.deepEqual(
    JSON.parse(stdout).sessions.map((session) => [session.url, session.ready]),
    [[url, true]],
  );
});

test('the loopback hosts join the NO_PROXY list that Node reads, only when Node uses the proxy', async () => {
  const adjusted = async (env, execArgv = []) => {
    let applied = 0;
    await keepLoopbackDirect({ env, execArgv, apply: async () => void applied++ });
    return { ...env, applied };
  };
  const used = { NODE_USE_ENV_PROXY: '1' };
  assert.deepEqual(await adjusted({ ...used }), { ...used, NO_PROXY: LOOPBACK, applied: 1 });
  assert.deepEqual(await adjusted({ ...used, no_proxy: '.contoso.example, 127.0.0.1', NO_PROXY: 'ignored.example' }), {
    ...used,
    no_proxy: '.contoso.example,127.0.0.1,localhost,[::1],::1',
    NO_PROXY: '.contoso.example,127.0.0.1,localhost,[::1],::1',
    applied: 1,
  });
  assert.equal((await adjusted({ NODE_OPTIONS: '--no-warnings --use-env-proxy' })).NO_PROXY, LOOPBACK);
  assert.equal((await adjusted({}, ['--use-env-proxy'])).NO_PROXY, LOOPBACK);
  assert.equal((await adjusted({}, ['--use_env_proxy'])).NO_PROXY, LOOPBACK);
  for (const option of ['--use_env_proxy', '"--use-env-proxy"', '--use-env"-proxy"', '--use-env-proxy=true'])
    assert.equal((await adjusted({ NODE_OPTIONS: `--no-warnings ${option}` })).NO_PROXY, LOOPBACK, option);
  for (const env of [
    { ...used, NO_PROXY: '*' },
    { ...used, NO_PROXY: LOOPBACK },
    { HTTP_PROXY: 'http://proxy.example' },
    { ...used, NODE_OPTIONS: '--no-use-env-proxy' },
    { NODE_OPTIONS: '--use-env-proxy --no-use-env-proxy' },
    { ...used, NODE_OPTIONS: '--no-use_env_proxy' },
    { NODE_OPTIONS: '--use-env-proxy "--no_use-env-proxy"' },
    { NODE_OPTIONS: String.raw`--title="Contoso \" --use-env-proxy"` },
  ])
    assert.deepEqual(await adjusted({ ...env }), { ...env, applied: 0 });
  assert.equal((await adjusted({ NODE_OPTIONS: '--no-use-env-proxy' }, ['--use-env-proxy'])).applied, 1);
  assert.deepEqual(
    await adjusted({ ...used }, ['--no-use-env-proxy']),
    { ...used, NO_PROXY: LOOPBACK, applied: 0 },
    'the processes it starts still use the proxy',
  );
});

test('a proxy that the user turned off stays off', async () => {
  const module = new URL('../lense/env-proxy.mjs', import.meta.url).href;
  const code = `import http from 'node:http';
    const on = () => Boolean(http.globalAgent.options.proxyEnv);
    const before = on();
    await (await import(${JSON.stringify(module)})).keepLoopbackDirect();
    // Text, so that FORCE_COLOR of a CI job adds nothing to it.
    console.log([before, on()].join(' '));`;
  const proxyUse = (args, options) =>
    new Promise((resolve, reject) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !/^NODE_OPTIONS$|_proxy$/i.test(name)),
      );
      Object.assign(env, { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.example' }, options);
      execFile(
        process.execPath,
        [...args, '--input-type=module', '--eval', code],
        { env, windowsHide: true },
        (error, output) => (error ? reject(error) : resolve(output.trim())),
      );
    });
  assert.equal(await proxyUse([]), 'true true');
  assert.equal(await proxyUse(['--no-use-env-proxy']), 'false false');
  assert.equal(await proxyUse([], { NODE_OPTIONS: '--no-use-env-proxy' }), 'false false');
  assert.equal(await proxyUse(['--no-use_env_proxy']), 'false false');
  assert.equal(await proxyUse([], { NODE_OPTIONS: '"--no_use-env-proxy"' }), 'false false');
});
