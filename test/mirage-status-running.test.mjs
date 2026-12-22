// @test-kind contract: mirage status, start and whoami say what a started runtime runs, status asks for a restart after the configuration changed, and the printed stop command is the shortest one that stops it.
// Real runtimes of both hosts, started and asked through the command line.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFixture, tempDir } from './fixture.mjs';
import { hintCommands } from './helpers/mirage-in-process.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { ownedChildren } from './helpers/owned-children.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { withProcessSlot } from '../mirage/test/process-slots.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';

const cli = fileURLToPath(new URL('../lense/cli.mjs', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));

/** The command line of one test; a command still running when the test stops is ended. */
function commandLine(t, cwd) {
  const children = ownedChildren();
  ownedFixture(t).add(() => children.end());
  const run = (args, status = 0) =>
    withProcessSlot(
      () =>
        new Promise((resolve, reject) =>
          children.own(
            execFile(
              process.execPath,
              [cli, 'mirage', ...args],
              { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 },
              (error, stdout, stderr) => {
                if ((error?.code ?? 0) === status) resolve(stdout);
                else reject(new Error(`mirage ${args.join(' ')}: ${error?.message ?? ''}\n${stdout}${stderr}`));
              },
            ),
          ),
        ),
    );
  return { run, json: async (args) => JSON.parse(await run([...args, '--json'])) };
}

test(
  'a Power Pages runtime is shown with its startup profile and plug-in mode until the catalogue changes',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const fx = createFixture();
    ownedFixture(t).remove(() => fx.cleanup());
    const config = fx.file('running-catalogue.yml');
    const catalogue = (extra = '') =>
      fx.write(
        'running-catalogue.yml',
        `defaultSite: test\nsites:\n  test:\n    source: .\n    environments:\n      dev: https://portal.example.invalid\n    mirage:\n      profiles:\n        team-a: {}\n${extra}`,
      );
    catalogue();
    const { run, json } = commandLine(t, fx.dir);
    const selection = ['--config', config];
    ownedFixture(t).add(() => run(['stop', ...selection]));
    const started = await json(['start', ...selection, '--profile', 'team-a', '--port', '0']);
    ownStartedRuntimes(t, JSON.stringify(started));
    const { running } = started.runtime;
    assert.equal(running.profile, 'team-a');
    assert.equal(running.plugins.uploadedAssemblies, 'clr');
    assert.deepEqual(running.persona, { key: null, contactId: null, name: null });
    assert.equal(running.companions, null);
    assert.ok(running.version && running.uptimeSeconds >= 0);
    assert.equal(running.stateFile, started.stateFile);
    assert.deepEqual(running.configuration, { changed: false, settings: [] });

    const before = await run(['status', ...selection]);
    assert.match(before, /profile team-a · persona anonymous · plug-ins clr.* · up \d+s · paqvilo /);
    assert.doesNotMatch(before, /restart needed/);
    const port = new URL(started.url).port;
    assert.deepEqual(hintCommands(started.stop).commands, [
      ['mirage', 'stop', '--config', config, '--site', 'test', '--port', port],
    ]);

    catalogue('      uploadedAssemblies: placeholder\n');
    const [session] = (await json(['status', ...selection])).sessions;
    assert.deepEqual(session.running.configuration, { changed: true, settings: ['uploadedAssemblies'] });
    assert.equal(session.runtime.running, undefined, 'a session says what it runs in one place');
    assert.equal(session.running.plugins.uploadedAssemblies, 'clr', 'the running mode, not the configured one');
    assert.match(
      await run(['status', ...selection]),
      /configuration changed since start \(uploadedAssemblies\): restart needed/,
    );

    const asked = await json(['whoami', '--url', started.url]);
    assert.equal(asked.running.profile, 'team-a');
    assert.equal(asked.running.stateFile, started.stateFile);
    const text = await run(['whoami', '--url', started.url]);
    assert.match(text, /running\s+profile team-a · persona anonymous · plug-ins clr/);
    assert.ok(text.includes(`state file ${started.stateFile}`), text);

    // status itself refuses a catalogue it cannot load: the runtime is asked directly.
    const configuration = async () =>
      (await (await fetch(new URL('/_sim/api/status', started.url))).json()).running.configuration;
    fx.write('running-catalogue.yml', 'sites: [');
    assert.deepEqual(await configuration(), { changed: true, loadable: false, settings: [] });
    catalogue();
    assert.deepEqual(await configuration(), { changed: false, settings: [] });

    // The printed command still stops this runtime after the site's runtime kind and default profile were edited.
    fx.write(
      'running-catalogue.yml',
      'defaultSite: test\nsites:\n  test:\n    mirage:\n      runtime: { kind: dataverse-api }\n      profiles:\n        team-b: {}\n',
    );
    const stopped = await json(hintCommands(started.stop).commands[0].slice(1));
    assert.deepEqual(
      stopped.stopped.map((item) => item.pid),
      [started.pid],
    );
  },
);

test(
  'a standalone runtime of a project is shown without a persona and asks for a restart after the project changed',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const directory = await tempDir('paqvilo-running-');
    ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
    const project = path.join(directory, 'organization.json');
    const write = (extra = {}) =>
      fs.writeFile(
        project,
        JSON.stringify({
          version: 2,
          runtime: { kind: 'model-driven' },
          simulation: { level: 'dry-run' },
          solutions: [],
          ...extra,
        }),
      );
    await write();
    const { run, json } = commandLine(t, directory);
    const selection = ['--project', project];
    ownedFixture(t).add(() => run(['stop', ...selection]));
    const started = await json(['start', ...selection, '--port', '0']);
    ownStartedRuntimes(t, JSON.stringify(started));
    assert.equal(started.runtime.running.profile, null);
    assert.equal(started.runtime.running.persona, null);
    assert.equal(started.runtime.running.stateFile, null, 'a dry run persists nothing');
    assert.deepEqual(hintCommands(started.stop).commands, [
      ['mirage', 'stop', '--project', project, '--port', new URL(started.url).port],
    ]);
    assert.match(await run(['status', ...selection]), /profile none · plug-ins clr/);

    await write({ uploadedAssemblies: 'placeholder' });
    const [session] = (await json(['status', ...selection])).sessions;
    assert.deepEqual(session.running.configuration, { changed: true, settings: ['uploadedAssemblies'] });
    assert.match(await run(['whoami', '--url', started.url]), /state file none: nothing is persisted/);
  },
);

// One persona and an invented service that answers its readiness path on the port it is given.
const personaPack = `export default {
  id: 'people', name: 'People', description: 'Invented visitors', matches: () => true,
  presets: () => ({ core: { name: 'Core', mappings: { contact: { idColumn: 'contactid', entitySet: 'contacts' } },
    tables: { contact: [] }, permissions: [] } }),
  profiles: { visitors: {} },
  async dataset() {
    const contactId = '11111111-1111-4111-8111-111111111111';
    return {
      tables: { contact: [{ contactid: contactId, fullname: 'Sample Reader' }] },
      personaCatalog: { version: 1, groups: [{ id: 'readers', label: 'Readers' }],
        personas: [{ key: 'reader', group: 'readers', contactId }] },
    };
  },
};`;
const service = `require('node:http').createServer((request, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')`;

/** A loopback port nothing listens on. */
async function closedPort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test(
  'start, dev, status and whoami show the persona and the companion service of the startup profile',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const fx = createFixture();
    ownedFixture(t).remove(() => fx.cleanup());
    const config = fx.file('persona-catalogue.json');
    fx.write('people.mjs', personaPack);
    fx.write(
      'persona-catalogue.json',
      JSON.stringify({
        sites: {
          test: {
            source: '.',
            environments: { dev: 'https://portal.example.invalid' },
            mirage: {
              port: 0,
              dataPacks: ['./people.mjs'],
              profiles: {
                readers: {
                  preset: 'core',
                  datasets: [{ id: 'visitors', pack: 'people' }],
                  defaultPersona: 'reader',
                  companionServices: [
                    {
                      name: 'worker',
                      command: [process.execPath, '-e', service, 'private-argument'],
                      port: 0,
                      readinessPath: '/ready',
                      env: { MARKER: 'private-marker' },
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    );
    const { run, json } = commandLine(t, fx.dir);
    const selection = ['--config', config];
    ownedFixture(t).add(() => run(['stop', ...selection]));
    const shown =
      /profile readers · persona reader · plug-ins clr.* · companions ready \(worker\) · up \d+s · paqvilo /;

    // The browser endpoint is closed: dev prints what it started, cannot open a page and stops its runtime again.
    const endpoint = `http://127.0.0.1:${await closedPort()}`;
    const developed = await run(['dev', ...selection, '--profile', 'readers', '--cdp-url', endpoint], 1);
    assert.match(developed, new RegExp(`^running +${shown.source}`, 'm'));
    assert.deepEqual((await json(['status', ...selection])).sessions, []);

    const text = await run(['start', ...selection, '--profile', 'readers']);
    ownStartedRuntimes(t, text);
    assert.match(text, shown);

    const [session] = (await json(['status', ...selection])).sessions;
    const answers = { status: session.running, whoami: (await json(['whoami', '--url', session.url])).running };
    for (const [command, running] of Object.entries(answers)) {
      assert.deepEqual(
        running.persona,
        { key: 'reader', contactId: '11111111-1111-4111-8111-111111111111', name: 'Sample Reader' },
        command,
      );
      assert.deepEqual(running.companions, { state: 'ready', services: ['worker'] }, command);
      assert.doesNotMatch(JSON.stringify(running), /private-/, 'neither the command nor its environment is shown');
    }
    assert.match(await run(['status', ...selection]), shown);
    assert.match(await run(['whoami', '--url', session.url]), shown);
  },
);
