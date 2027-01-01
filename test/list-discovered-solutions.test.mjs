// @test-kind contract: list and resolveCatalogue name the Solution roots in effect and where they come from; roots found beside the checkout are "discovered", every section of the report lists the same roots, and one command looks beside a checkout once for all its sites
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import list from '../lense/commands/list.mjs';
import { resolveCatalogue } from '../lense/resolved-catalogue.mjs';
import { createFixture, withoutToolkitEnvironment } from './fixture.mjs';

/** A portal checkout with an unpacked Solution in a folder beside it, and a catalogue in a third folder. */
function fixture(t, { sites = ['main'], mirage = {} } = {}) {
  withoutToolkitEnvironment(t);
  const fx = createFixture();
  t.after(fx.cleanup);
  const solution = fx.file('../Core');
  fs.mkdirSync(path.join(solution, 'Other'), { recursive: true });
  fs.writeFileSync(
    path.join(solution, 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Core</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  fs.writeFileSync(
    path.join(solution, 'Other', 'Customizations.xml'),
    '<ImportExportXml><Entities/></ImportExportXml>',
  );
  const project = fx.file('../.catalogue');
  fs.mkdirSync(project);
  const config = path.join(project, 'paqvilo.config.yml');
  const write = (settings) =>
    fs.writeFileSync(
      config,
      JSON.stringify({
        sourceRoot: fx.dir,
        sites: Object.fromEntries(
          sites.map((name) => [
            name,
            { source: '.', environments: { dev: 'https://portal.example.test' }, mirage: { port: 0, ...settings } },
          ]),
        ),
      }),
    );
  write(mirage);
  return { config, project, solution, write };
}

async function listed(t, args) {
  const output = [];
  const log = t.mock.method(console, 'log', (text) => output.push(text));
  try {
    assert.equal(await list(null, args), 0);
  } finally {
    log.mock.restore();
  }
  return output;
}

test('Solution roots found beside the checkout are reported as discovered, with the same roots in every section', async (t) => {
  const { config, solution } = fixture(t);
  const [resolved] = (await resolveCatalogue({ config }, {})).sites;
  assert.deepEqual(resolved.solutionRoots, [solution]);
  assert.equal(resolved.provenance.solutionRoots, 'discovered');

  const report = JSON.parse((await listed(t, { config, json: true })).pop());
  const [site] = report.sites;
  assert.deepEqual(report.resolved.sites[0].solutionRoots, [solution]);
  assert.equal(report.resolved.sites[0].provenance.solutionRoots, 'discovered');
  // What the catalogue says stays what it says; the settings in effect name the roots a start reads.
  assert.equal(site.mirage.configured.solutionRoots, undefined);
  assert.deepEqual(site.mirage.resolved.solutionRoots, report.resolved.sites[0].solutionRoots);
  assert.deepEqual(report.inEffect.mirage, site.mirage.resolved);
  // The inventory of a site is that of its roots in effect, as for roots the catalogue lists.
  assert.equal(site.inventory.level, 'inventory');
  // The target in effect is still marked as the one a start opens.
  assert.deepEqual(
    report.coverage.targets.map((target) => target.initial),
    [true],
  );

  const text = (await listed(t, { config })).join('\n');
  assert.match(text, /mirage: 1 Solution root\(s\)/);
  assert.match(text, /^ {2}\* \S+ @ \S+ {2}\S+ {2}<- /m);
});

test('listed Solution roots keep the origin of the file that lists them, and no neighbour is one of them', async (t) => {
  const { config, project, solution, write } = fixture(t);
  const own = path.join(path.dirname(solution), 'Listed');
  fs.cpSync(solution, own, { recursive: true });
  write({ solutionRoots: [own] });
  let [site] = (await resolveCatalogue({ config }, {})).sites;
  assert.deepEqual(site.solutionRoots, [own]);
  assert.equal(site.provenance.solutionRoots, 'catalogue');
  const report = JSON.parse((await listed(t, { config, json: true })).pop());
  assert.deepEqual(report.sites[0].mirage.resolved.solutionRoots, [own]);
  assert.equal(report.resolved.sites[0].provenance.solutionRoots, 'catalogue');

  write({});
  fs.writeFileSync(
    path.join(project, 'paqvilo.config.local.yml'),
    JSON.stringify({ sites: { main: { mirage: { solutionRoots: [own] } } } }),
  );
  [site] = (await resolveCatalogue({ config }, {})).sites;
  assert.deepEqual(site.solutionRoots, [own]);
  assert.equal(site.provenance.solutionRoots, 'local config');
});

test('a checkout without a Solution beside it has no roots, and none is listed by the catalogue', async (t) => {
  const { config, solution } = fixture(t);
  fs.rmSync(solution, { recursive: true });
  const [site] = (await resolveCatalogue({ config }, {})).sites;
  assert.deepEqual(site.solutionRoots, []);
  assert.equal(site.provenance.solutionRoots, 'discovered');
  const report = JSON.parse((await listed(t, { config, json: true })).pop());
  assert.deepEqual(report.sites[0].mirage.resolved.solutionRoots, []);
  assert.equal(report.sites[0].inventory, undefined);
});

test('one report looks beside a checkout once for all the sites of that checkout', async (t) => {
  const sites = ['one', 'two', 'three', 'four'];
  const { config, solution } = fixture(t, { sites });
  const manifest = path.join(solution, 'Other', 'Solution.xml');
  const reads = [];
  const readFile = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', function (file, ...rest) {
    reads.push(String(file));
    return readFile.call(this, file, ...rest);
  });
  const manifestReads = () => reads.filter((file) => path.resolve(file) === manifest).length;

  const single = await resolveCatalogue({ config, site: 'one' }, {});
  const once = manifestReads();
  assert.ok(once > 0, 'the discovery reads the Solution');
  reads.length = 0;
  const resolved = await resolveCatalogue({ config }, {});
  assert.equal(manifestReads(), once, 'four sites of one checkout read it as one site does');
  for (const site of resolved.sites) {
    assert.deepEqual(site.solutionRoots, single.sites[0].solutionRoots);
    assert.equal(site.provenance.solutionRoots, 'discovered');
  }
  // Each site has a list of its own.
  assert.notEqual(resolved.sites[0].solutionRoots, resolved.sites[1].solutionRoots);
  // The next report looks again: nothing is kept after one.
  reads.length = 0;
  await resolveCatalogue({ config }, {});
  assert.equal(manifestReads(), once);
});

// @test-kind contract: list asks Git where the repository starts beside the rest of its work and reads the answer as the synchronous discovery does: a root, no repository, no Git program, or no answer
test('list reads where the repository starts as extract discovery does, whatever Git answers', async (t) => {
  const { config } = fixture(t);
  const catalogue = JSON.parse(fs.readFileSync(config, 'utf8'));
  // The folder the catalogue starts from holds no extract, so only Git's answer leads to the one at the root.
  const below = path.join(catalogue.sourceRoot, 'web-pages');
  fs.writeFileSync(config, JSON.stringify({ ...catalogue, sourceRoot: below, sites: {} }));
  let answer = null;
  const asked = [];
  const execFile = childProcess.execFile;
  const replaced = t.mock.method(childProcess, 'execFile', function (command, args, options, done) {
    if (answer === null || args.join(' ') !== 'rev-parse --show-toplevel')
      return execFile.call(this, command, args, options, done);
    asked.push(options.cwd);
    setImmediate(() => (answer instanceof Error ? done(answer, '', '') : done(null, `${answer}\n`, '')));
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  const unconfigured = async () => {
    const output = [];
    const log = t.mock.method(console, 'log', (text) => output.push(text));
    try {
      await list(null, { config, json: true });
    } finally {
      log.mock.restore();
    }
    return JSON.parse(output.pop()).unconfigured;
  };
  // Git itself: the repository root, which is an extract no site points at.
  assert.deepEqual(await unconfigured(), [catalogue.sourceRoot]);
  answer = catalogue.sourceRoot;
  assert.deepEqual(await unconfigured(), [catalogue.sourceRoot]);
  assert.deepEqual(asked, [below]);
  // Exit 128: not a repository, so only the start folder is searched.
  answer = Object.assign(new Error('git exited 128'), { code: 128, killed: false, signal: null });
  assert.deepEqual(await unconfigured(), []);
  // Ended at its hang guard: the root is unknown and nothing is guessed.
  answer = Object.assign(new Error('Command failed'), { code: null, killed: true, signal: 'SIGTERM' });
  await assert.rejects(unconfigured(), /Git did not answer where the repository of .* starts \(ETIMEDOUT\)/);
  // Not started because no git program was found.
  answer = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', killed: false, signal: null });
  await assert.rejects(unconfigured(), /^Error: Git was not found\. Install Git or add it to PATH/);
});
