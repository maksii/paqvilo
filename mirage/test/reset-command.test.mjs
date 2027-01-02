// @test-kind contract: the refusal of a state of an earlier release prints the command that clears it, and that command works as printed (mirage/docs/state-storage.md, "Reset a state")
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readStateFile } from '../lib/state-storage.mjs';
import { HIDES_CHILD_WINDOW } from '../../test/helpers/child-console.mjs';
import { smallPortal } from '../../test/helpers/small-portal.mjs';
import { withProcessSlot } from './process-slots.mjs';

const PRINTED = /clear this one with: (.+?) \(or pass --state <other file>\)/;
const earlier = JSON.stringify({ version: 1, tables: {} });
// A quote has no form that every Windows shell passes on; such a command is printed encoded (shell-words.mjs).
const STATE = process.platform === 'win32' ? 'old states/state.json' : `it's $HOME/old state.json`;
const portalSite = (source, mirage) => ({
  source,
  defaultEnv: 'local',
  environments: { local: 'http://127.0.0.1:8787' },
  ...(mirage && { mirage }),
});

/** The portal with a catalogue of another name and place, a project, and an `npx` that runs this toolkit. */
function workspace(t, { catalogue = true } = {}) {
  const portal = smallPortal(t, { catalogue: { sites: { contoso: portalSite('portal') } } });
  const { directory, write, file, env, cli } = portal;
  if (!catalogue) fs.rmSync(file('paqvilo.config.yml'));
  write('project/mirage.json', { version: 2, portals: [{ id: 'main', sourceDir: '../portal' }] });
  write('my sites/x_sites.yml', {
    sites: {
      fabrikam: portalSite('../portal'),
      linked: portalSite('../portal', { project: '../project/mirage.json' }),
      api: { mirage: { runtime: { kind: 'dataverse-api' } } },
    },
  });
  const shim = write(
    'bin/npx.mjs',
    `process.argv.splice(1, 2, ${JSON.stringify(cli)});\nawait import(${JSON.stringify(new URL('../../bin/paqvilo.mjs', import.meta.url).href)});\n`,
  );
  fs.chmodSync(write('bin/npx', `#!/bin/sh\nexec '${process.execPath}' '${shim}' "$@"\n`), 0o755);
  write('bin/npx.cmd', `@"${process.execPath}" "${shim}" %*\r\n`);
  const PATH = [file('bin'), process.env.PATH].join(path.delimiter);
  const inherited = Object.entries(env).filter(([name]) => name.toUpperCase() !== 'PATH');
  /** Runs the line as a shell in the folder of the portal reads it. */
  const shell = (line) =>
    withProcessSlot(async () => {
      const child = spawn(line, {
        shell: true,
        cwd: directory,
        env: { ...Object.fromEntries(inherited), PATH },
        windowsHide: HIDES_CHILD_WINDOW,
        signal: t.signal,
      });
      let output = '';
      for (const stream of [child.stdout, child.stderr])
        stream.setEncoding('utf8').on('data', (text) => (output += text));
      const { promise, resolve, reject } = Promise.withResolvers();
      child.once('error', reject).once('close', resolve);
      return { status: await promise, output };
    });
  return { ...portal, shell };
}

/** Starts on an earlier state, then runs the command of the refusal as it is printed. */
async function clears({ hosted, shell, write, file }, start, { includes = [], excludes = [] } = {}) {
  const state = write(STATE, earlier);
  const refused = await hosted('mirage', ...start, '--state', STATE);
  assert.notEqual(refused.status, 0);
  const [, command] = PRINTED.exec(refused.stderr + refused.stdout) ?? [];
  assert.ok(command, refused.stderr + refused.stdout);
  for (const words of includes) assert.ok(command.includes(words), command);
  for (const words of excludes) assert.ok(!command.includes(words), command);
  assert.equal(fs.readFileSync(state, 'utf8'), earlier, 'the refusal leaves the state as it is');
  const done = await shell(command);
  assert.equal(done.status, 0, `${command}\n${done.output}`);
  assert.equal(fs.existsSync(state), false, command);
  assert.ok(fs.existsSync(file('portal/website.yml')));
}

const OTHER = ['--config', 'my sites/x_sites.yml'];
for (const [what, start, expected] of [
  [
    'serve, a site of another catalogue',
    ['serve', ...OTHER, '--site', 'fabrikam'],
    { includes: ['--config', '--site fabrikam'] },
  ],
  [
    'dev, a site of another catalogue',
    ['dev', ...OTHER, '--site', 'fabrikam'],
    { includes: ['--config', '--site fabrikam'] },
  ],
  [
    'dev, a site that links a project',
    ['dev', ...OTHER, '--site', 'linked'],
    { includes: ['--site linked'], excludes: ['--project'] },
  ],
  ['dev, a site without a portal', ['dev', ...OTHER, '--site', 'api'], { includes: ['--config', '--site api'] }],
  [
    'serve, a project',
    ['serve', '--project', 'project/mirage.json'],
    { includes: ['--project'], excludes: ['--site', '--config'] },
  ],
  [
    'dev, a project',
    ['dev', '--project', 'project/mirage.json'],
    { includes: ['--project'], excludes: ['--site', '--config'] },
  ],
  [
    'dev, the catalogue of the folder',
    ['dev', '--site', 'contoso'],
    { includes: ['--site contoso'], excludes: ['--config'] },
  ],
])
  test(`the reset command of a refused start works as printed: ${what}`, async (t) => {
    await clears(workspace(t), [...start, '--port', '0'], expected);
  });

test('the reset command of a refused preflight works as printed', async (t) => {
  await clears(workspace(t), ['preflight', ...OTHER, '--site', 'fabrikam'], {
    includes: ['--config', '--site fabrikam'],
  });
});

test('the reset command of a start without a catalogue works as printed', async (t) => {
  const site = workspace(t, { catalogue: false });
  const excludes = ['--site', '--config', '--project'];
  await clears(site, ['serve', '--source', 'portal', '--port', '0'], { excludes });
  await clears(site, ['serve', '--runtime', 'dataverse-api', '--port', '0'], { excludes });
});

test('a state refused to a program is cleared by its reset command in a folder without a catalogue', async (t) => {
  const { write, hosted } = workspace(t, { catalogue: false });
  const state = write('state.json', earlier);
  await assert.rejects(readStateFile(state), (error) => error.code === 'StateVersion' && PRINTED.test(error.message));
  const unknown = await hosted('mirage', 'reset', '--state', 'state.json', '--site', 'contoso');
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /No catalogue/, 'a site still needs its catalogue');
  const done = await hosted('mirage', 'reset', '--state', 'state.json');
  assert.equal(done.status, 0, done.stderr);
  assert.equal(fs.existsSync(state), false);
});
