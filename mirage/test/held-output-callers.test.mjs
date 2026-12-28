// @test-kind contract: Paqvilo's own rule: what a runtime reads from a program it runs ends with the program, not with a process that holds its output
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { gitHead } from '../../lense/git.mjs';
import { runProcess } from '../../lense/dataverse/connection.mjs';
import { createScriptHost, scriptHash } from '../lib/custom-connector-script.mjs';
import { gitQueries } from '../lib/importer.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { heldOutput } from './support/held-output.mjs';

const onPath = async (name) => {
  for (const folder of process.env.PATH.split(path.delimiter)) {
    const file = path.join(folder, name);
    if (folder && (await fs.stat(file).catch(() => null))?.isFile()) return file;
  }
  throw new Error(`${name} is not on PATH.`);
};

test('the Git reads of a runtime', { skip: process.platform === 'win32' && CLR_SKIP }, async (t) => {
  const { dir, holders, standIn } = await heldOutput(t);
  const checkout = path.join(dir, 'checkout'),
    file = path.join(checkout, 'Home.webpage.yml');
  await fs.mkdir(checkout);
  await fs.writeFile(file, 'adx_name: Home');
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(dir, 'no-config'),
    GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z',
  };
  const git = (...args) => execFileSync('git', args, { cwd: checkout, env, encoding: 'utf8' }).trim();
  git('init', '--quiet', '--initial-branch=invented');
  git('add', '.');
  git('-c', 'user.name=Invented', '-c', 'user.email=invented@example.test', 'commit', '--quiet', '--message=invented');
  const commit = git('rev-parse', 'HEAD');
  await standIn('git', await onPath(process.platform === 'win32' ? 'git.exe' : 'git'));

  assert.deepEqual(await gitHead(checkout), { commit, branch: 'invented', detached: false });
  assert.equal(await gitQueries.head(checkout), commit);
  assert.equal(await gitQueries.commitTime(file), Date.UTC(2026, 0, 2, 3, 4, 5));
  assert.equal(await gitQueries.commitTime(path.join(checkout, 'untracked.yml')), null);
  assert.equal((await holders()).length, 4, 'each output is still held');
});

test('a program of the Dataverse connection and of a secret', async (t) => {
  const { holders, startHolder } = await heldOutput(t);
  const program = `process.stdin.on('data', (text) => { process.stdout.write('answer ' + text); require(process.argv[1]); process.exitCode = 3; process.stdin.destroy(); });`;
  assert.deepEqual(await runProcess(process.execPath, ['-e', program, startHolder], { input: 'invented' }), {
    code: 3,
    stdout: 'answer invented',
    stderr: '',
    timedOut: false,
  });
  assert.equal((await holders()).length, 1);
});

test('the build and the run of a connector script', async (t) => {
  const { dir, holders, startHolder } = await heldOutput(t);
  const script = { text: 'public class Script : ScriptBase { }' };
  const programs = {
    build: `require('node:fs').mkdirSync('out'); require('node:fs').writeFileSync('out/ConnectorScriptHost.dll', ''); require(process.argv[1]);`,
    run: `process.stdin.once('data', () => { process.stdout.write(JSON.stringify({ type: 'result', status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"invented":true}').toString('base64') }) + '\\n'); require(process.argv[1]); process.stdin.destroy(); });`,
  };
  const host = createScriptHost({
    stateDirectory: dir,
    command: 'x-invented-dotnet-held',
    trusted: [{ connector: 'invented', sha256: scriptHash(script.text) }],
    spawnSyncImpl: () => ({ status: 0, stdout: '10.0.100\n', stderr: '' }),
    spawnImpl: (_command, args, options) =>
      spawn(process.execPath, ['-e', args[0] === 'build' ? programs.build : programs.run, startHolder], options),
  });
  const answer = await host.run({
    connector: 'invented',
    script,
    operationId: 'Get',
    request: { method: 'GET', url: 'https://api.example.test/' },
    signal: t.signal,
    send: () => assert.fail('the script sends nothing'),
  });
  assert.equal(answer.statusCode, 200);
  assert.deepEqual(answer.body, { invented: true });
  assert.equal((await holders()).length, 2);
});
