// @test-kind contract: Setup reads and writes the configuration files as the command line and other Setup sessions do.
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { SetupStore } from '../lense/setup/store.mjs';

const set = (at, value) => ({ op: 'set', path: at, value });
const API = 'version: 2\nruntime: { kind: dataverse-api }\nport: 1\nlcid: 1033\n';
const CATALOGUE = `sites:
  api:
    mirage:
      runtime: { kind: dataverse-api }
      project: ./api.yml
`;

async function workspace(t, files) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-files-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const at = (name) => path.join(directory, name);
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.writeFile(at(name), text);
  }
  const read = async (name) => YAML.parse(await fs.readFile(at(name), 'utf8'));
  return { directory, at, read };
}
async function save(store, layer, operations) {
  const { revision } = await store.files();
  return store.save({ revision, layer, operations });
}
const locksIn = async (directory) => (await fs.readdir(directory, { recursive: true })).filter((n) => /lock$/.test(n));

/** Saves with `first`, and with `second` at the last moment before the first one replaces its file. */
async function overlappingSaves(first, second) {
  const files = first.store.files.bind(first.store),
    validate = first.store.validate.bind(first.store);
  let other;
  first.store.validate = (...args) => {
    first.store.files = async () => {
      first.store.files = files;
      const read = await files();
      [other] = await Promise.allSettled([second.store.save(second.input)]);
      return read;
    };
    return validate(...args);
  };
  const { revision } = await files();
  second.input = {
    revision: (await second.store.files()).revision,
    layer: second.layer,
    operations: second.operations,
  };
  await first.store.save({ revision, layer: first.layer, operations: first.operations });
  return other;
}

for (const action of ['create', 'edit', 'delete']) {
  test(`a concurrent editor can ${action} the project file while Setup prepares its replacement`, async (t) => {
    const { directory, at } = await workspace(t, action === 'create' ? {} : { 'api.yml': API });
    const file = at('api.yml');
    const store = new SetupStore({ directory, project: file, processEnv: {} });
    const { revision } = await store.files();
    const edited = API.replace('port: 1', 'port: 3');
    const { writeFile } = fs;
    let changed = false;
    t.mock.method(fs, 'writeFile', async (target, ...args) => {
      await writeFile(target, ...args);
      if (!target.startsWith(file + '.') || !target.endsWith('.tmp')) return;
      if (action === 'delete') await fs.unlink(file);
      else await writeFile(file, edited);
      changed = true;
    });
    await assert.rejects(
      store.save({ revision, layer: 'shared', text: API.replace('port: 1', 'port: 2') }),
      (error) => error.status === 409 && /changed while saving/.test(error.message),
    );
    assert.ok(changed);
    if (action === 'delete') await assert.rejects(fs.access(file), { code: 'ENOENT' });
    else assert.equal(await fs.readFile(file, 'utf8'), edited);
    assert.deepEqual(
      (await fs.readdir(directory)).filter((name) => /\.(tmp|lock)$/.test(name)),
      [],
    );
  });
}

for (const [scenario, competing, unsupported] of [
  ['competing create', true, false],
  ['no hard links', false, true],
  ['competing create without hard links', true, true],
]) {
  test(`Setup publishes a new project as a whole file: ${scenario}`, async (t) => {
    const { directory, at } = await workspace(t, {});
    const file = at('api.yml');
    const store = new SetupStore({ directory, project: file, processEnv: {} });
    const { revision } = await store.files();
    const external = API.replace('port: 1', 'port: 3');
    const attempts = [];
    for (const method of ['link', 'rename']) {
      const perform = fs[method];
      t.mock.method(fs, method, async (from, to) => {
        if (to === file) {
          if (!attempts.length && competing) await fs.writeFile(file, external, { flag: 'wx' });
          attempts.push(method);
          if (method === 'link' && unsupported) throw Object.assign(new Error('No links'), { code: 'ENOTSUP' });
        }
        return perform(from, to);
      });
    }
    const saveProject = store.save({ revision, layer: 'shared', text: API });
    if (competing) await assert.rejects(saveProject, { status: 409 });
    else await saveProject;
    assert.deepEqual(attempts, competing ? ['link'] : ['link', 'rename']);
    assert.equal(await fs.readFile(file, 'utf8'), competing ? external : API);
    assert.deepEqual(
      (await fs.readdir(directory)).filter((name) => /\.(tmp|lock)$/.test(name)),
      [],
    );
  });
}

test('two catalogues of one folder do not overwrite each other in their personal file', async (t) => {
  const personal = 'paqvilo.config.local.yml';
  const { directory, at, read } = await workspace(t, {
    'paqvilo.config.yml': CATALOGUE,
    'other.yml': CATALOGUE,
    'api.yml': API,
    [personal]: 'portals: selected\n',
  });
  const store = (config) => new SetupStore({ directory, config, processEnv: { PATH: process.env.PATH } });
  const second = { store: store('other.yml'), layer: 'personal', operations: [set(['panel'], false)] };
  const other = await overlappingSaves(
    { store: store('paqvilo.config.yml'), layer: 'personal', operations: [set(['portals'], 'all')] },
    second,
  );
  assert.equal(other.reason?.status, 409);
  assert.ok(other.reason.message.includes(at(personal + '.setup.lock')), 'the message names the lock that is held');
  assert.deepEqual(await read(personal), { portals: 'all' });
  assert.deepEqual(await locksIn(directory), [], 'a refused save leaves no lock');
  await save(second.store, 'personal', second.operations);
  assert.deepEqual(await read(personal), { portals: 'all', panel: false });
});

test('a session of a project file and a catalogue that links it do not overwrite each other', async (t) => {
  const { directory, at, read } = await workspace(t, { 'paqvilo.config.yml': CATALOGUE, 'api.yml': API });
  const second = {
    store: new SetupStore({ directory, processEnv: {} }),
    layer: 'project:api',
    operations: [set(['lcid'], 1031)],
  };
  const other = await overlappingSaves(
    {
      store: new SetupStore({ directory, project: at('api.yml'), processEnv: {} }),
      layer: 'shared',
      operations: [set(['port'], 2)],
    },
    second,
  );
  assert.equal(other.reason?.status, 409);
  const changed = await read('api.yml');
  assert.deepEqual([changed.port, changed.lcid], [2, 1033]);
  assert.deepEqual(await locksIn(directory), []);
});

test('Git ignores the lock of a project file in a folder below', async (t) => {
  const { directory } = await workspace(t, {
    'paqvilo.config.yml': CATALOGUE.replace('./api.yml', './projects/api.yml'),
    'projects/api.yml': API,
  });
  await save(new SetupStore({ directory, processEnv: {} }), 'project:api', [set(['port'], 2)]);
  const rules = (await fs.readFile(path.join(directory, '.gitignore'), 'utf8')).split('\n');
  assert.ok(rules.includes('*.setup.lock'));
});

test('a linked project file may inherit from the catalogue and name its site', async (t) => {
  const { directory, read } = await workspace(t, {
    'paqvilo.config.yml': CATALOGUE + '      preset: demo\n',
    'api.yml': 'version: 2\nextends: ./paqvilo.config.yml\nsite: api\nruntime: { kind: dataverse-api }\nport: 1\n',
  });
  const store = new SetupStore({ directory, processEnv: {} });
  const snapshot = await store.snapshot();
  assert.deepEqual(snapshot.findings, []);
  assert.ok(snapshot.layers['project:api']);
  await save(store, 'project:api', [set(['port'], 2)]);
  assert.equal((await read('api.yml')).port, 2);
  assert.equal((await read('api.yml')).extends, './paqvilo.config.yml');
});

test('an empty linked project file says what it lacks', async (t) => {
  const { directory } = await workspace(t, { 'paqvilo.config.yml': CATALOGUE, 'api.yml': '# later\n' });
  const { findings } = await new SetupStore({ directory, processEnv: {} }).snapshot();
  assert.match(findings.find((item) => item.code === 'project-invalid').message, /version/);
});

test('a linked project file with the removed catalogue key says which key to use', async (t) => {
  const { directory } = await workspace(t, {
    'paqvilo.config.yml': CATALOGUE,
    'api.yml': `${API}catalogue: ./paqvilo.config.yml\n`,
  });
  const { findings } = await new SetupStore({ directory, processEnv: {} }).snapshot();
  assert.equal(
    findings.find((item) => item.code === 'project-invalid').message,
    "The project key 'catalogue' in api.yml was removed: rename it to 'extends' and keep its value. Setup neither shows nor edits the file until then.",
  );
});

async function linkedEnv(t, target) {
  const work = await workspace(t, {
    'shared.env': 'PAQVILO_SITE=api\n',
    'p/paqvilo.config.yml': CATALOGUE,
    'p/api.yml': API,
  });
  try {
    await fs.symlink(target, work.at('p/.env'));
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.skip('Windows refuses symbolic links to this account.');
    return null;
  }
  return { ...work, store: new SetupStore({ directory: work.at('p'), processEnv: {} }) };
}

test('a linked .env is read as the command line reads it', async (t) => {
  const work = await linkedEnv(t, path.join('..', 'shared.env'));
  if (!work) return;
  const before = await work.store.snapshot();
  assert.deepEqual(before.findings, []);
  await fs.writeFile(work.at('shared.env'), 'PAQVILO_SITE=api\nPAQVILO_BROWSER=chrome\n');
  assert.notEqual((await work.store.files()).revision, before.revision, 'a change of the linked file counts');
  await save(work.store, 'shared', [set(['portals'], 'selected')]);
  assert.equal((await fs.lstat(work.at('p/.env'))).isSymbolicLink(), true);
});

test('a .env link that leads nowhere counts as missing', async (t) => {
  const work = await linkedEnv(t, 'gone.env');
  if (work) assert.deepEqual((await work.store.snapshot()).findings, []);
});

// @test-kind security: the text of .env never leaves the store, whatever the file is
test('Setup names a .env it cannot read and never shows its text', async (t) => {
  const { directory, at } = await workspace(t, { 'paqvilo.config.yml': CATALOGUE, 'api.yml': API });
  const store = new SetupStore({ directory, processEnv: {} });
  await fs.writeFile(at('.env'), 'INVENTED_SECRET=hidden-value\n');
  assert.equal(JSON.stringify(await store.snapshot()).includes('hidden-value'), false);
  await fs.writeFile(at('.env'), 'INVENTED_SECRET=hidden-value\n'.repeat(12_000));
  await assert.rejects(
    store.files(),
    (error) => /\.env exceeds 256 KiB/.test(error.message) && !/hidden/.test(error.message),
  );
  await fs.rm(at('.env'));
  await fs.mkdir(at('.env'));
  await assert.rejects(store.files(), /\.env must be a regular file/);
});

// @test-kind security+contract: a save keeps who may read a shared file and gives the personal file to its owner only
test(
  'a save keeps the permissions of the file',
  { skip: process.platform === 'win32' && 'no permission bits' },
  async (t) => {
    const umask = process.umask(0o022);
    t.after(() => process.umask(umask));
    const personal = 'paqvilo.config.local.yml';
    const { directory, at } = await workspace(t, {});
    const store = new SetupStore({ directory, processEnv: { PATH: process.env.PATH } });
    const mode = async (name) => ((await fs.stat(at(name))).mode % 0o1000).toString(8);
    await save(store, 'shared', [set(['sites', 'web', 'source'], '.')]);
    assert.equal(await mode('paqvilo.config.yml'), '644', 'a new shared file follows the umask');
    for (const bits of [0o664, 0o640, 0o600]) {
      await fs.chmod(at('paqvilo.config.yml'), bits);
      await save(store, 'shared', [set(['sites', 'web', 'startPath'], `/${bits}`)]);
      assert.equal(await mode('paqvilo.config.yml'), bits.toString(8));
    }
    await save(store, 'personal', [set(['panel'], false)]);
    assert.equal(await mode(personal), '600', 'a new personal file is for its owner');
    await fs.chmod(at(personal), 0o644);
    await save(store, 'personal', [set(['panel'], true)]);
    assert.equal(await mode(personal), '600');
  },
);
