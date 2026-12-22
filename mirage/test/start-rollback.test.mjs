// @test-kind contract: a start that does not succeed leaves the state file and the files beside it as they were (docs/public-api.md, "Cancel a start")
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { parseSetting } from '../lib/config-keys.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { service, sources } from './support/start-sources.mjs';

const REASON = new Error('Invented reason to stop');
const NOTE = '55555555-5555-4555-8555-555555555555';
const cancelled = (error) => {
  assert.equal(error.name, 'AbortError', error.stack);
  assert.equal(error.cause, REASON);
  assert.equal(error.cleanupErrors, undefined);
  return true;
};

/** A pack whose preset stores rows on record pages and a note with a file. `version` changes all of them. */
const pack = (version, rows = 3000) => ({
  id: 'invented-rollback',
  name: 'Invented rollback',
  description: 'Invented',
  matches: () => true,
  presets: () => ({
    base: {
      name: 'Base',
      createOwned({ records }) {
        function* items() {
          for (let i = 0; i < rows; i++) yield { x_partid: 'part-' + i, x_name: `Part ${i} of ${version}` };
        }
        return {
          mappings: {
            x_part: { idColumn: 'x_partid', entitySet: 'x_parts', nameColumn: 'x_name' },
            annotation: { idColumn: 'annotationid', entitySet: 'annotations', nameColumn: 'subject' },
          },
          tables: {
            x_part: records.table(items(), { primaryKey: 'x_partid' }),
            annotation: [
              {
                annotationid: NOTE,
                subject: 'Invented note',
                filename: 'note.txt',
                mimetype: 'text/plain',
                isdocument: true,
                documentbody: Buffer.from(`File of ${version}`).toString('base64'),
              },
            ],
          },
        };
      },
    },
  }),
});

/** Every file and folder below `folder` with the digest of its bytes. */
async function contents(folder) {
  const found = {};
  for (const entry of await fs.readdir(folder, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    found[path.relative(folder, file)] = entry.isFile()
      ? createHash('sha256')
          .update(await fs.readFile(file))
          .digest('hex')
      : 'folder';
  }
  return found;
}

/** A loopback server that the test closes when it ends. */
async function listening(t, listener) {
  const server = http.createServer(listener);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return { port: server.address().port };
}

const FORMATS = { 'plain JSON': {}, journal: { persistence: { journalThresholdBytes: 0 } } };

for (const kind of ['site', 'project'])
  for (const [format, settings] of Object.entries(FORMATS))
    test(`a start of a ${kind} aborted in any phase leaves its files as they were (${format})`, async (t) => {
      const fixture = await sources(t);
      const folder = path.join(fixture.root, 'state');
      const options = (version, more) => ({
        ...fixture[kind],
        ...settings,
        packs: [pack(version)],
        preset: 'base',
        presetMode: 'always',
        watch: false,
        stateFile: path.join(folder, 'state.json'),
        ...more,
      });
      const start = async (version, more) => {
        const app = await createSimulator(options(version, more));
        ownedFixture(t).add(() => app.close());
        return app;
      };
      const phases = [];
      const measured = await start('first', {
        stateFile: path.join(fixture.root, 'measured', 'state.json'),
        onStartup: ({ phase }) => phases.push(phase),
      });
      await measured.close();
      assert.ok(phases.includes('companion-services') && phases.at(-1) === 'listener-ready');

      const abortedIn = async (version, stopAt) => {
        const controller = new AbortController();
        const onStartup = ({ phase }) => phase === stopAt && controller.abort(REASON);
        await assert.rejects(createSimulator(options(version, { signal: controller.signal, onStartup })), cancelled);
      };
      for (const stopAt of new Set(phases)) {
        await abortedIn('first', stopAt);
        await assert.rejects(fs.stat(folder), { code: 'ENOENT' }, `nothing is written before ${stopAt}`);
      }

      await (await start('first')).close();
      const before = await contents(folder);
      assert.ok(Object.keys(before).some((name) => name.endsWith('.pages')));
      assert.ok(Object.keys(before).some((name) => /objects.[\da-f]{64}$/.test(name)));
      for (const stopAt of new Set(phases)) {
        await abortedIn('second', stopAt);
        assert.deepEqual(await contents(folder), before, `the files after ${stopAt}`);
      }

      const app = await start('second');
      assert.equal(app.store.get('x_parts', 'part-2999', { admin: true }).x_name, 'Part 2999 of second');
      assert.deepEqual(
        (await fs.readdir(folder)).filter((name) => name.includes('before-start')),
        [],
      );
    });

for (const kind of ['site', 'project', 'shared organization'])
  test(`an aborted start of a ${kind} names the original that it could not put back`, async (t) => {
    const fixture = await sources(t);
    const stateFile = path.join(fixture.root, 'state', 'state.json');
    const options = (version) => ({
      ...fixture[kind],
      packs: [pack(version, 1)],
      preset: 'base',
      presetMode: 'always',
      watch: false,
      stateFile,
    });
    await (await createSimulator(options('first'))).close();
    const index = path.join(path.dirname(stateFile), 'blobs', 'index.json');
    const before = await fs.readFile(index, 'utf8');
    const rename = fs.rename.bind(fs);
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to === index && from.includes('before-start')) throw Object.assign(new Error('held'), { code: 'EIO' });
      return rename(from, to);
    });
    for (const stopAt of ['companion-services', 'listener-ready']) {
      const controller = new AbortController();
      const onStartup = ({ phase }) => phase === stopAt && controller.abort(REASON);
      await assert.rejects(createSimulator({ ...options(stopAt), signal: controller.signal, onStartup }), (error) => {
        assert.equal(error.name, 'AbortError', error.stack);
        assert.equal(error.cause, REASON);
        assert.deepEqual(
          error.cleanupErrors.map(({ cause }) => cause.message),
          ['held'],
        );
        assert.ok(error.cleanupErrors[0].message.includes(`${stateFile}.before-start`));
        return true;
      });
      const [original] = await fs.readdir(`${stateFile}.before-start`);
      await rename(path.join(`${stateFile}.before-start`, original), index);
      assert.equal(await fs.readFile(index, 'utf8'), before);
    }
  });

/** Starts `options` with a service that never becomes ready, and aborts once the service runs. Answers its process ID. */
async function abortedWhileServiceStarts(t, start) {
  const controller = new AbortController();
  let pid;
  const gate = await listening(t, (request, response) => {
    pid = Number(new URL(request.url, 'http://127.0.0.1').searchParams.get('pid'));
    response.end();
    controller.abort(REASON);
  });
  const fixture = await sources(t, [service(`http://127.0.0.1:${gate.port}/`, 'never')]);
  await start(fixture, async (options) => {
    const { signal } = controller;
    await assert.rejects(createSimulator({ ...options, signal }), cancelled);
    assert.ok(pid > 0, 'the service ran');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}

for (const kind of ['site', 'project', 'shared organization'])
  for (const existing of [false, true])
    test(`a ${kind} aborted while its service gets ready leaves ${existing ? 'its state' : 'no state file'}`, async (t) => {
      await abortedWhileServiceStarts(t, async (fixture, aborted) => {
        const folder = path.join(fixture.root, 'state');
        const options = {
          ...fixture[kind],
          packs: [pack('first')],
          preset: 'base',
          watch: false,
          stateFile: path.join(folder, 'state.json'),
          // Each of these keeps a file of its own beside the state file.
          dataverse: { enabled: true, tls: true, tds: { enabled: false } },
          providers: { azureEndpoints: true },
          trace: { level: 'full', persist: true },
        };
        let before;
        if (existing) {
          const { profile: _profile, startupProfile: _startup, ...unserved } = options;
          const app = await createSimulator(
            kind === 'project'
              ? { ...unserved, companionServices: [], startupProfile: { companionServices: [] } }
              : unserved,
          );
          await app.close();
          before = await contents(folder);
          assert.ok(before['dataverse-ca.pem'] && before[path.join('azure-endpoints', 'keys.json')]);
        }
        await aborted({ ...options, packs: [pack('second')] });
        if (existing) assert.deepEqual(await contents(folder), before);
        else await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
      });
    });

test('a start that is closed or refused leaves its files as they were, and a seeded one no copy', async (t) => {
  const fixture = await sources(t);
  const folder = path.join(fixture.root, 'state');
  const options = {
    sourceDir: path.join(fixture.root, 'portal-1'),
    packs: [pack('first')],
    preset: 'base',
    watch: false,
    stateFile: path.join(folder, 'state.json'),
  };
  await (await createSimulator(options)).close();
  const before = await contents(folder);
  const changed = { ...options, packs: [pack('second')] };

  const { port } = await listening(t);
  await assert.rejects(createSimulator({ ...changed, port }), { code: 'EADDRINUSE' });
  assert.deepEqual(await contents(folder), before);

  // A service that ends at once refuses the start after everything else has succeeded.
  const failing = { ...service(), command: [process.execPath, '-e', 'process.exit(3)'] };
  const startupProfile = { companionServices: parseSetting('companionServices', [failing], { base: fixture.root }) };
  await assert.rejects(createSimulator({ ...changed, startupProfile }), (error) => {
    assert.match(error.message, /worker.*exit/i);
    assert.equal(error.cleanupErrors, undefined);
    return true;
  });
  assert.deepEqual(await contents(folder), before);

  const seeded = {
    ...changed,
    stateFile: path.join(fixture.root, 'seeded', 'state.json'),
    seedState: options.stateFile,
  };
  await assert.rejects(createSimulator({ ...seeded, port }), { code: 'EADDRINUSE' });
  await assert.rejects(fs.stat(path.dirname(seeded.stateFile)), { code: 'ENOENT' });
  const app = await createSimulator(seeded);
  ownedFixture(t).add(() => app.close());
  assert.deepEqual(await contents(folder), before);
});

test('pack data written by a start that is aborted is as it was', async (t) => {
  const fixture = await sources(t);
  const folder = await fs.realpath(fixture.root);
  const data = path.join(folder, 'pack', 'data.json');
  const text = JSON.stringify({ parts: [], untouched: 'Retained' }, null, 4);
  await fs.mkdir(path.dirname(data));
  await fs.writeFile(data, text);
  const module = path.join(folder, 'pack', 'pack.mjs');
  await fs.writeFile(
    module,
    `export default { id: 'owned-data', name: 'Owned data', description: 'Invented', matches: () => true,
      dataFiles: [{ file: 'data.json', tables: { x_part: { path: ['parts'], idColumn: 'x_partid' } } }],
      presets: () => ({ base: { name: 'Base',
        mappings: { x_part: { idColumn: 'x_partid', entitySet: 'x_parts', nameColumn: 'x_name' } },
        tables: { x_part: [] } } }) };`,
  );
  const controller = new AbortController();
  const options = {
    sourceDir: path.join(folder, 'portal-1'),
    projectRoot: folder,
    packs: [module],
    preset: 'base',
    simulation: { level: 'simulation' },
    watch: false,
    stateFile: path.join(folder, 'state', 'state.json'),
  };
  let written;
  // The administration answers once the listeners run: a write that reaches it before the start ends is part of it.
  const { port } = await listening(t, async (request, response) => {
    const { searchParams } = new URL(request.url, 'http://127.0.0.1');
    const created = await fetch(searchParams.get('admin') + '/_sim/api/records/x_part', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': searchParams.get('csrf') },
      body: JSON.stringify({ x_name: 'Written during the start' }),
    });
    written = { status: created.status, text: await created.text(), data: await fs.readFile(data, 'utf8') };
    response.end();
    controller.abort(REASON);
  });
  await fs.writeFile(
    path.join(folder, 'writer.mjs'),
    `setInterval(() => {}, 1000);
     const { MIRAGE_ORIGIN: admin, MIRAGE_CSRF: csrf } = process.env;
     await fetch(process.argv[2] + '?' + new URLSearchParams({ admin, csrf }));`,
  );
  const writer = {
    name: 'writer',
    command: [process.execPath, 'writer.mjs', `http://127.0.0.1:${port}/`],
    port: 0,
    admin: true,
  };
  const startupProfile = { companionServices: parseSetting('companionServices', [writer], { base: folder }) };
  await assert.rejects(createSimulator({ ...options, startupProfile, signal: controller.signal }), cancelled);
  assert.ok(written.status < 300, written.text);
  assert.match(written.data, /Written during the start/);
  assert.equal(await fs.readFile(data, 'utf8'), text);
  await assert.rejects(fs.stat(path.dirname(options.stateFile)), { code: 'ENOENT' });
});
