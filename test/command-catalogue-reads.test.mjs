// @test-kind contract: one command reads each catalogue file once for all its callers and parses the same text once, sees a file that changed meanwhile, hands every caller its own document, and keeps nothing outside a command or after it
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import YAML from 'yaml';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { loadCatalogue, withCatalogueReads } from '../lense/config.mjs';
import { withRepositoryAnswers } from '../lense/git.mjs';
import { tempDirSync } from './fixture.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';
import { workspace } from './helpers/mirage-in-process.mjs';

const CLI = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const CATALOGUE_FILES = ['paqvilo.config.yml', 'paqvilo.config.local.yml', '.env'];
// A file written a moment ago is read every time, as its times cannot show a second write yet (lense/file-cache.mjs).
// The tests that count reads look at their files from this much later.
const SETTLED_MS = 10_000;

const catalogueText = (environment) =>
  `sites:\n  contoso:\n    source: portal\n    defaultEnv: local\n    environments:\n      local: ${environment}\n`;

/** A folder with a catalogue, a personal file and a .env, and a portal folder for its site. */
function project(t) {
  const directory = tempDirSync('paqvilo-catalogue-reads-');
  ownedFixture(t).remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = (name) => path.join(directory, name);
  fs.mkdirSync(file('portal'));
  fs.writeFileSync(file('portal/website.yml'), 'adx_name: Contoso\n');
  fs.writeFileSync(file('paqvilo.config.yml'), catalogueText('https://contoso.example.test'));
  fs.writeFileSync(file('paqvilo.config.local.yml'), 'sites:\n  contoso:\n    mirage:\n      port: 0\n');
  fs.writeFileSync(file('.env'), 'PAQVILO_ENV=local\n');
  return { directory, file, config: file('paqvilo.config.yml') };
}

/** Counts, for the product's work: the reads of each catalogue file, the YAML parses, and the stored-spelling lookups. */
function fileReads(t) {
  const reads = [];
  let spellings = 0;
  let parses = 0;
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (CATALOGUE_FILES.includes(path.basename(String(file)))) reads.push(path.basename(String(file)));
    return readFileSync.call(this, file, ...rest);
  });
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', function (...args) {
    spellings++;
    return native.apply(this, args);
  });
  const parse = YAML.parse;
  t.mock.method(YAML, 'parse', function (...args) {
    parses++;
    return parse.apply(this, args);
  });
  return async (work) => {
    const from = { reads: reads.length, spellings, parses };
    const result = await work();
    const counts = Object.fromEntries(CATALOGUE_FILES.map((name) => [name, 0]));
    for (const name of reads.slice(from.reads)) counts[name]++;
    return { result, reads: counts, spellings: spellings - from.spellings, parses: parses - from.parses };
  };
}
const times = (count, work) => Array.from({ length: count }, () => work());
const local = (catalogue) => catalogue.sites.contoso.environments.local.url;

test('a command reads and parses its catalogue files once, and every caller gets a document of its own', async (t) => {
  const { config } = project(t);
  const during = fileReads(t);
  const load = () => loadCatalogue({ config });

  // The files were written just now: every caller reads them, and the text they all read is parsed once.
  const fresh = await during(() => withCatalogueReads(() => times(5, load)));
  assert.deepEqual(fresh.reads, { 'paqvilo.config.yml': 5, 'paqvilo.config.local.yml': 5, '.env': 5 });
  assert.equal(fresh.parses, 2, 'the catalogue and the personal file');

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + SETTLED_MS });
  const once = await during(async () => load());
  assert.deepEqual(once.reads, { 'paqvilo.config.yml': 1, 'paqvilo.config.local.yml': 1, '.env': 1 });
  assert.equal(once.parses, 2);
  const alone = await during(async () => times(5, load));
  assert.deepEqual(alone.reads, { 'paqvilo.config.yml': 5, 'paqvilo.config.local.yml': 5, '.env': 5 });
  assert.equal(alone.parses, 10);
  assert.equal(alone.spellings, 5 * once.spellings);

  const command = await during(() => withCatalogueReads(() => times(5, load)));
  assert.deepEqual(command.reads, once.reads);
  assert.equal(command.parses, once.parses);
  // How the catalogue path is stored on disk is looked up for the first read only.
  assert.equal(command.spellings, once.spellings);
  assert.deepEqual(command.result, alone.result);
  assert.deepEqual(fresh.result, alone.result);
  assert.equal(local(command.result[4]), 'https://contoso.example.test');
  assert.equal(command.result[4].root.sites.contoso.mirage.port, 0);
  assert.equal(command.result[4].settings.values.PAQVILO_ENV, 'local');

  // A caller that changes what it was given changes nothing for the next one.
  const changed = await withCatalogueReads(() => {
    const first = load();
    first.root.sites.contoso.environments.local = 'https://changed.example.test';
    first.root.sites.added = {};
    return load();
  });
  assert.deepEqual(changed, once.result);

  // A command inside another shares its reads; a command that only asks Git once reads the catalogue every time.
  const nested = await during(() => withCatalogueReads(async () => [load(), await withCatalogueReads(load)]));
  assert.equal(nested.reads['paqvilo.config.yml'], 1);
  const gitOnly = await during(() => withRepositoryAnswers(() => times(3, load)));
  assert.equal(gitOnly.reads['paqvilo.config.yml'], 3);
});

test('a catalogue file that changes during a command is read again, and nothing is kept for the next command', async (t) => {
  const { config, file } = project(t);
  const during = fileReads(t);

  // A second write in the moment of the first, of the same length: no size and no time has to tell them apart.
  const rewritten = await withCatalogueReads(() => {
    const before = local(loadCatalogue({ config }));
    fs.writeFileSync(config, catalogueText('https://CONTOSO.example.test'));
    return { before, after: local(loadCatalogue({ config })) };
  });
  assert.deepEqual(rewritten, { before: 'https://contoso.example.test', after: 'https://CONTOSO.example.test' });

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + SETTLED_MS });
  const edited = await during(() =>
    withCatalogueReads(() => {
      const before = local(loadCatalogue({ config }));
      const same = local(loadCatalogue({ config }));
      fs.writeFileSync(config, catalogueText('https://edited-during-the-command.example.test'));
      const after = local(loadCatalogue({ config }));
      // A personal file that goes away, and one that appears, are seen as well.
      fs.rmSync(file('paqvilo.config.local.yml'));
      const withoutPersonal = loadCatalogue({ config }).root.sites.contoso.mirage?.port;
      fs.writeFileSync(file('paqvilo.config.local.yml'), 'sites:\n  contoso:\n    mirage:\n      port: 4321\n');
      const withPersonal = loadCatalogue({ config }).root.sites.contoso.mirage.port;
      return { before, same, after, withoutPersonal, withPersonal, again: local(loadCatalogue({ config })) };
    }),
  );
  assert.deepEqual(edited.result, {
    before: 'https://CONTOSO.example.test',
    same: 'https://CONTOSO.example.test',
    after: 'https://edited-during-the-command.example.test',
    withoutPersonal: undefined,
    withPersonal: 4321,
    again: 'https://edited-during-the-command.example.test',
  });
  // The first read, and one for the edit.
  assert.equal(edited.reads['paqvilo.config.yml'], 2);

  // An edit of the same length between two commands: each command reads the file as it is.
  const first = await withCatalogueReads(() => local(loadCatalogue({ config })));
  fs.writeFileSync(config, catalogueText('https://edited-during-the-command.example.TEST'));
  const second = await withCatalogueReads(() => local(loadCatalogue({ config })));
  assert.equal(first, 'https://edited-during-the-command.example.test');
  assert.equal(second, 'https://edited-during-the-command.example.TEST');

  // What a command starts and leaves running reads the files anew, as a process outside a command does.
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  let afterItsCommand;
  await withCatalogueReads(() => {
    loadCatalogue({ config });
    afterItsCommand = released.then(() => times(2, () => local(loadCatalogue({ config }))));
  });
  const late = await during(async () => {
    release();
    return afterItsCommand;
  });
  assert.deepEqual(late.result, [second, second]);
  assert.equal(late.reads['paqvilo.config.yml'], 2);
  assert.equal(late.parses, 4);

  // A reader given by the caller is asked every time.
  const given = [];
  const readText = (name) => {
    given.push(path.basename(name));
    return path.basename(name) === 'paqvilo.config.yml' ? catalogueText('https://given.example.test') : undefined;
  };
  const custom = await withCatalogueReads(() => times(2, () => local(loadCatalogue({ config }, {}, readText))));
  assert.deepEqual(custom, ['https://given.example.test', 'https://given.example.test']);
  assert.equal(given.filter((name) => name === 'paqvilo.config.yml').length, 2);
});

test('a catalogue that is not valid YAML is refused for every caller of a command, with the same words as without one', async (t) => {
  const { config } = project(t);
  fs.writeFileSync(config, 'sites: [unclosed\n');
  const refusal = (work) => {
    try {
      work();
    } catch (error) {
      return error.message;
    }
    return null;
  };
  const alone = refusal(() => loadCatalogue({ config }));
  assert.match(alone, /is not valid YAML/);
  for (const settledMs of [0, SETTLED_MS]) {
    if (settledMs) t.mock.timers.enable({ apis: ['Date'], now: Date.now() + settledMs });
    const inCommand = await withCatalogueReads(() => times(2, () => refusal(() => loadCatalogue({ config }))));
    assert.deepEqual(inCommand, [alone, alone]);
  }
});

test('mirage status and stop parse the catalogue once for their configuration and once for their action, and read it once as a command line', async (t) => {
  const work = await workspace(t);
  const config = path.join(work.cwd, 'paqvilo.config.yml');
  const site = (name) => [
    name,
    { source: 'portal', environments: { dev: `https://${name}.example.test` }, mirage: { solutionRoots: [], port: 0 } },
  ];
  fs.writeFileSync(
    config,
    JSON.stringify({
      sourceRoot: work.defaults,
      defaultSite: 'fabrikam',
      sites: Object.fromEntries(['fabrikam', 'contoso', 'northwind'].map(site)),
    }),
  );
  const during = fileReads(t);
  for (const action of ['status', 'stop']) {
    const ran = await during(() => work.run(['mirage', action, '--config', config, '--site', 'contoso', '--json']));
    assert.equal(ran.result.status, 0, ran.result.stdout + ran.result.stderr);
    // The test's runner asks for the configuration and then runs the action (helpers/mirage-in-process.mjs): each is
    // one command here. Every place of either that needs the catalogue shares its one parse; there is no personal file.
    assert.equal(ran.parses, 2, `mirage ${action}`);
  }

  // The command line runs both as one command. Its preload looks at the files from later, as a person's command does.
  const recorded = path.join(work.directory, 'catalogue-reads.txt');
  const preload = path.join(work.directory, 'record-reads.mjs');
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (path.basename(String(file)) === 'paqvilo.config.yml') fs.appendFileSync(process.env.CATALOGUE_READS_TEST, 'read\\n');
  return readFileSync.call(this, file, ...rest);
};
syncBuiltinESMExports();
const now = Date.now;
Date.now = () => now() + ${SETTLED_MS};
`,
  );
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/i.test(key)));
  for (const action of ['status', 'stop']) {
    fs.rmSync(recorded, { force: true });
    const result = await boundedCommand(
      t,
      process.execPath,
      [CLI, 'mirage', action, '--config', config, '--site', 'contoso', '--json'],
      {
        cwd: work.cwd,
        env: { ...env, NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`, CATALOGUE_READS_TEST: recorded },
      },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
    assert.equal(fs.readFileSync(recorded, 'utf8'), 'read\n', `paqvilo mirage ${action}`);
  }
});
