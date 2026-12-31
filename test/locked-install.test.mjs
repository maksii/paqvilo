// @test-kind tooling: CI preparation leaves an `npm ci` out only when node_modules provably holds what that lockfile installed, and runs the remaining installs side by side
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDirSync } from './fixture.mjs';
import { installKey, installLocked, installedTree, provenInstall, recordInstall } from '../scripts/locked-install.mjs';

const FLAGS = ['--ignore-scripts'];
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const link = (target, at) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
const temporary = (t, prefix) => {
  const directory = tempDirSync(prefix);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};

/** An invented checkout with two locked projects; `install` writes what an invented npm ci writes for one of them. */
function checkout(t) {
  const root = temporary(t, 'paq-locked-install-');
  const records = path.join(root, 'records');
  fs.mkdirSync(records);
  for (const project of ['', 'client']) {
    write(path.join(root, project, 'package.json'), JSON.stringify({ name: project || 'toolkit' }));
    write(
      path.join(root, project, 'package-lock.json'),
      JSON.stringify({ packages: { '': {}, 'node_modules/invented': { version: '1.0.0' } } }),
    );
  }
  const install = (args) => {
    const modules = path.join(root, args[1] === '--prefix' ? args[2] : '', 'node_modules');
    fs.rmSync(modules, { recursive: true, force: true });
    write(path.join(modules, 'invented/index.js'), 'export default 1;\n');
    write(path.join(modules, '.package-lock.json'), '{}\n');
  };
  return { root, records, install };
}

test('the digest of an installed folder follows every file and link, and names the folders', (t) => {
  const root = temporary(t, 'paq-installed-tree-');
  const modules = path.join(root, 'node_modules');
  assert.equal(installedTree(modules), null, 'a missing folder');
  write(path.join(modules, 'a/index.js'), 'one\n');
  write(path.join(modules, 'a/lib/deep.js'), 'deep\n');
  fs.mkdirSync(path.join(root, 'elsewhere'));
  link(path.join(root, 'elsewhere'), path.join(modules, 'linked'));
  const first = installedTree(modules);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.folders, ['a', 'a/lib']);
  assert.deepEqual(installedTree(modules), first, 'the same folder gives the same answer');

  // What a link points at is not part of the folder.
  write(path.join(root, 'elsewhere/new.js'), 'outside\n');
  assert.deepEqual(installedTree(modules), first);
  const changes = [
    () => write(path.join(modules, 'a/index.js'), 'two\n'),
    () => write(path.join(modules, 'a/added.js'), ''),
    () => fs.renameSync(path.join(modules, 'a/lib/deep.js'), path.join(modules, 'a/lib/moved.js')),
    () => {
      fs.rmSync(path.join(modules, 'linked'), { recursive: true });
      link(root, path.join(modules, 'linked'));
    },
  ];
  let before = first.digest;
  for (const change of changes) {
    change();
    const { digest } = installedTree(modules);
    assert.notEqual(digest, before, String(change));
    before = digest;
  }
  // An empty folder holds no file: the digest stays, the folders name it.
  fs.mkdirSync(path.join(modules, '.temporary'));
  assert.equal(installedTree(modules).digest, before);
  assert.deepEqual(installedTree(modules).folders, ['.temporary', 'a', 'a/lib']);
  assert.equal(installedTree(path.join(modules, 'linked')), null, 'a folder that is a link');
});

test('an install is identified by its manifest, lockfile, .npmrc, linked manifests, flags and npm configuration', (t) => {
  const root = temporary(t, 'paq-install-key-');
  const directory = path.join(root, 'project');
  write(path.join(root, 'package.json'), '{"name":"linked","bin":"a.mjs"}');
  write(path.join(directory, 'package.json'), '{"name":"project"}');
  const lock = { packages: { '': {}, 'node_modules/linked': { resolved: '..', link: true } } };
  write(path.join(directory, 'package-lock.json'), JSON.stringify(lock));
  const key = (changes = {}) => installKey({ directory, flags: FLAGS, config: 'configuration', ...changes });
  const first = key();
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(key(), first);
  for (const changes of [
    { flags: [...FLAGS, '--offline'] },
    { config: 'another configuration' },
    { platform: 'invented' },
    { arch: 'invented' },
  ])
    assert.notEqual(key(changes), first, JSON.stringify(changes));
  let before = first;
  for (const [file, text] of [
    ['project/package.json', '{"name":"project","version":"2.0.0"}'],
    ['project/package-lock.json', JSON.stringify({ ...lock, lockfileVersion: 3 })],
    ['project/.npmrc', 'omit=dev\n'],
    // npm writes the command shims of a linked package from that package's manifest.
    ['package.json', '{"name":"linked","bin":"b.mjs"}'],
  ]) {
    write(path.join(root, file), text);
    assert.notEqual(key(), before, file);
    before = key();
  }
  fs.rmSync(path.join(directory, 'package-lock.json'));
  assert.equal(key(), null, 'without a lockfile nothing identifies the install');
});

test('an installed folder is proven only when every file is as recorded, and added empty folders are removed', (t) => {
  const { root, records, install } = checkout(t);
  const modules = path.join(root, 'node_modules');
  const record = path.join(records, 'root.json');
  install(['ci']);
  assert.equal(provenInstall(record, 'key', modules), false, 'no record yet');
  recordInstall(record, 'key', modules);
  assert.deepEqual(fs.readdirSync(records), ['root.json'], 'the temporary record is gone');
  assert.equal(provenInstall(record, 'key', modules), true);
  assert.equal(provenInstall(record, 'another key', modules), false);

  // A tool left temporary folders without a file: the install would remove them, and so does the proof.
  fs.mkdirSync(path.join(modules, '.temporary/inner'), { recursive: true });
  fs.mkdirSync(path.join(modules, 'invented/empty'));
  const removed = [];
  const removeFolder = (folder) => {
    removed.push(path.relative(modules, folder).replaceAll('\\', '/'));
    fs.rmdirSync(folder);
  };
  assert.equal(provenInstall(record, 'key', modules, { removeFolder }), true);
  assert.deepEqual(removed, ['invented/empty', '.temporary/inner', '.temporary'], 'children before their parents');
  const kept = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.deepEqual(installedTree(modules), { digest: kept.digest, folders: kept.folders });
  assert.deepEqual(fs.readdirSync(modules).sort(), ['.package-lock.json', 'invented']);

  // Whatever npm ci would repair is no proof: a changed, added or missing file, and a recorded folder that is gone.
  const original = fs.readFileSync(path.join(modules, 'invented/index.js'), 'utf8');
  for (const [damage, repair] of [
    [
      () => write(path.join(modules, 'invented/index.js'), 'export default 2;\n'),
      () => write(path.join(modules, 'invented/index.js'), original),
    ],
    [
      () => write(path.join(modules, 'extraneous/index.js'), ''),
      () => fs.rmSync(path.join(modules, 'extraneous'), { recursive: true }),
    ],
    [
      () => fs.rmSync(path.join(modules, '.package-lock.json')),
      () => write(path.join(modules, '.package-lock.json'), '{}\n'),
    ],
  ]) {
    damage();
    assert.equal(provenInstall(record, 'key', modules), false, String(damage));
    repair();
    assert.equal(provenInstall(record, 'key', modules), true, String(repair));
  }
  // An empty folder the install made holds no file either: without it the folder is not what was installed.
  fs.mkdirSync(path.join(modules, 'invented/prebuilds'));
  recordInstall(record, 'key', modules);
  assert.equal(provenInstall(record, 'key', modules), true);
  fs.rmdirSync(path.join(modules, 'invented/prebuilds'));
  assert.equal(provenInstall(record, 'key', modules), false);
  recordInstall(record, 'key', modules);
  // A folder that cannot be removed holds something after all.
  fs.mkdirSync(path.join(modules, '.temporary'));
  const refuse = () => {
    throw new Error('not empty');
  };
  assert.equal(provenInstall(record, 'key', modules, { removeFolder: refuse }), false);
  fs.rmdirSync(path.join(modules, '.temporary'));

  // A missing folder, and a record that is damaged or of another form.
  for (const damaged of ['{"version":', JSON.stringify({ version: 2, key: 'key', digest: 'x', folders: [] }), '{}']) {
    fs.writeFileSync(record, damaged);
    assert.equal(provenInstall(record, 'key', modules), false, damaged);
  }
  recordInstall(record, 'key', modules);
  fs.rmSync(modules, { recursive: true });
  assert.equal(provenInstall(record, 'key', modules), false);
  fs.rmSync(record);
  recordInstall(record, 'key', modules);
  assert.equal(fs.existsSync(record), false, 'nothing is recorded without an installed folder');
});

test('a local preparation runs npm ci again only for a project whose lockfile or installed files changed', async (t) => {
  const { root, records, install } = checkout(t);
  const ran = [];
  const log = [];
  const options = {
    root,
    cli: 'npm-cli.js',
    records,
    config: 'configuration',
    jobs: 1,
    log: (line) => log.push(line),
    serial: (args) => {
      ran.push(args.join(' '));
      install(args);
    },
  };
  const projects = [
    ['', FLAGS],
    ['client', FLAGS],
  ];
  const both = ['ci --ignore-scripts', 'ci --prefix client --ignore-scripts'];
  const prepare = async (changes = {}) => {
    ran.length = log.length = 0;
    await installLocked(projects, { ...options, ...changes });
    return [...ran];
  };
  assert.deepEqual(await prepare(), both, 'nothing is proven before the first install');
  assert.deepEqual(fs.readdirSync(records).sort(), ['client.json', 'root.json']);
  assert.deepEqual(await prepare(), []);
  assert.deepEqual(
    log.map((line) => line.replace(/ \(\d+\.\d s\)$/, '')),
    both.map((command) => `[ci] npm ${command}: not run, node_modules holds exactly what this lockfile installed`),
  );

  // An edited dependency file, a changed lockfile and another npm configuration each install that project again.
  write(path.join(root, 'client/node_modules/invented/index.js'), 'export default "edited";\n');
  assert.deepEqual(await prepare(), [both[1]]);
  assert.equal(
    fs.readFileSync(path.join(root, 'client/node_modules/invented/index.js'), 'utf8'),
    'export default 1;\n',
  );
  write(path.join(root, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/other': {} } }));
  assert.deepEqual(await prepare(), [both[0]]);
  assert.deepEqual(await prepare(), []);
  assert.deepEqual(await prepare({ config: 'another configuration' }), both);
  assert.deepEqual(await prepare({ config: 'another configuration' }), []);

  // A hosted job passes neither a record folder nor a configuration: every project is installed, nothing is kept.
  for (const record of fs.readdirSync(records)) fs.rmSync(path.join(records, record));
  assert.deepEqual(await prepare({ records: null, config: null }), both);
  assert.deepEqual(await prepare({ records: null, config: null }), both);
  assert.deepEqual(fs.readdirSync(records), []);
  // Without a configuration digest (npm could not print it) nothing is proven either.
  assert.deepEqual(await prepare({ config: null }), both);
  assert.deepEqual(fs.readdirSync(records), []);

  // A failed install leaves no record: the next preparation installs the project again.
  await prepare();
  write(path.join(root, 'node_modules/invented/index.js'), 'export default "edited";\n');
  const failing = (args) => {
    ran.push(args.join(' '));
    throw new Error('npm failed');
  };
  await assert.rejects(prepare({ serial: failing }), /npm failed/);
  assert.deepEqual(fs.readdirSync(records), ['client.json']);
  write(path.join(root, 'node_modules/invented/index.js'), 'export default 1;\n');
  assert.deepEqual(await prepare(), [both[0]], 'the files are as installed again, but no record says so');

  // The reset runs for every project before its proof, as npm ci cannot install through a linked folder.
  const reset = [];
  await prepare({ reset: (directory) => reset.push(path.relative(root, directory)) });
  assert.deepEqual(reset, ['', 'client']);
});

test('remaining installs run side by side within the job count, each to its end, and every failure is named', async (t) => {
  const { root, records, install } = checkout(t);
  for (const project of ['second', 'third'])
    fs.cpSync(path.join(root, 'client'), path.join(root, project), { recursive: true });
  const projects = ['', 'client', 'second', 'third'].map((project) => [project, FLAGS]);
  const log = [];
  let running = 0,
    most = 0;
  const gates = new Map();
  const started = [];
  const beside = (cli, args, cwd) => {
    assert.equal(cli, 'npm-cli.js');
    assert.equal(cwd, root);
    const project = args[1] === '--prefix' ? args[2] : '.';
    started.push(project);
    most = Math.max(most, (running += 1));
    return new Promise((resolve) => {
      gates.set(project, (status) => {
        running -= 1;
        if (status === 0) install(args);
        resolve({ status, output: `output of ${project}\n` });
      });
    });
  };
  const serial = () => assert.fail('side-by-side installs do not use the serial path');
  const options = {
    root,
    cli: 'npm-cli.js',
    serial,
    records,
    config: 'configuration',
    jobs: 2,
    beside,
    log: (line) => log.push(line),
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const run = installLocked(projects, options);
  await settle();
  assert.deepEqual(started, ['.', 'client'], 'two jobs start two installs');
  gates.get('client')(1);
  await settle();
  assert.deepEqual(started, ['.', 'client', 'second'], 'a failed install does not stop the queue');
  gates.get('.')(0);
  await settle();
  gates.get('third')(null);
  gates.get('second')(0);
  await assert.rejects(run, { message: 'npm ci failed for client, third.' });
  assert.equal(most, 2);
  assert.deepEqual(
    log.map((line) => line.replace(/\(\d+\.\d s\)$/, '(time)')),
    [
      'output of client',
      '[ci] npm ci --prefix client --ignore-scripts failed (1).',
      'output of .',
      '[ci] npm ci --ignore-scripts (time)',
      'output of third',
      '[ci] npm ci --prefix third --ignore-scripts failed (not started).',
      'output of second',
      '[ci] npm ci --prefix second --ignore-scripts (time)',
    ],
    'each install prints its output in one piece when it ends',
  );
  // Only the installs that succeeded are recorded, and only the others run again.
  assert.deepEqual(fs.readdirSync(records).sort(), ['root.json', 'second.json']);
  started.length = 0;
  const again = installLocked(projects, options);
  await settle();
  assert.deepEqual(started, ['client', 'third']);
  gates.get('client')(0);
  gates.get('third')(0);
  await again;

  // One remaining install, or one job, streams through the serial path in the listed order.
  write(path.join(root, 'third/node_modules/invented/index.js'), 'edited\n');
  const ran = [];
  const streamed = (args) => {
    ran.push(args.join(' '));
    install(args);
  };
  const refuse = () => assert.fail('a single install is not run beside others');
  await installLocked(projects, { ...options, serial: streamed, beside: refuse });
  assert.deepEqual(ran, ['ci --prefix third --ignore-scripts']);
  for (const record of fs.readdirSync(records)) fs.rmSync(path.join(records, record));
  ran.length = 0;
  await installLocked(projects, { ...options, jobs: 1, serial: streamed, beside: refuse });
  assert.deepEqual(ran, [
    'ci --ignore-scripts',
    ...['client', 'second', 'third'].map((name) => `ci --prefix ${name} --ignore-scripts`),
  ]);
});
