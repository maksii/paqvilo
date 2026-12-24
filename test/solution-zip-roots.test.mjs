// @test-kind contract: a Solution ZIP is a Solution root for every command, as the loader reads it (mirage/docs/bootstrap-and-sources.md); a file of another type is named as such.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { smallPortal } from './helpers/small-portal.mjs';
import { ownStartedRuntimes } from './helpers/mirage-runtimes.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { zipOf } from '../mirage/lib/zip-writer.mjs';
import { loadConfig } from '../lense/config.mjs';
import { createSourceInspector } from '../lense/source-inspection.mjs';
import { inspectProjectPaths } from '../lense/project-check.mjs';
import { SetupStore } from '../lense/setup/store.mjs';

const STANDARD = ['createdon', 'createdby', 'modifiedon', 'modifiedby', 'statecode', 'statuscode'];
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><LogicalName>${name}</LogicalName></attribute>`;
/** The definition of x_item (primary key and standard columns), or a layer that only adds `columns`. */
const entityXml = (columns, full) =>
  `<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><attributes>${
    full ? attribute('x_itemid', 'primarykey') + STANDARD.map((name) => attribute(name, 'nvarchar')).join('') : ''
  }${columns.map((name) => attribute(name, 'nvarchar')).join('')}</attributes><EntitySetName>x_items</EntitySetName></entity></EntityInfo></Entity>`;
const solutionXml = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>`;
const coreZip = (...columns) =>
  zipOf([
    { name: 'solution.xml', data: Buffer.from(solutionXml('ContosoCore')) },
    {
      name: 'customizations.xml',
      data: Buffer.from(`<ImportExportXml><Entities>${entityXml(columns, true)}</Entities></ImportExportXml>`),
    },
  ]);

/** A portal whose Solutions are the ZIP z_core.zip and the folder a_extension, listed against their dependency order. */
function workspace(t, mirage = { solutionRoots: ['a_extension', 'z_core.zip'] }) {
  const portal = smallPortal(t, {
    catalogue: {
      sites: {
        contoso: { source: 'portal', environments: { local: 'http://127.0.0.1:8787' }, mirage: { port: 0, ...mirage } },
      },
    },
  });
  ownStartedRuntimes(t, [], { ownershipFile: path.join(portal.directory, '.paqvilo/mirage/sessions.json') });
  fs.writeFileSync(portal.file('z_core.zip'), coreZip('x_name'));
  portal.write('a_extension/Other/Solution.xml', solutionXml('ContosoExtension'));
  portal.write('a_extension/Entities/x_item/Entity.xml', entityXml(['x_extra'], false));
  portal.write('notes.txt', 'notes');
  execFileSync('git', ['init', '--quiet'], { cwd: portal.directory });
  return portal;
}
const report = (result) => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
};
const names = (roots) => roots.map((root) => path.basename(root));

test(
  'mirage start reads a Solution ZIP from the catalogue, a project file and the command line',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { run, write, file } = workspace(t);
    write('contoso.project.yml', {
      version: 2,
      defaultPortal: 'contoso',
      port: 0,
      solutions: [{ id: 'core', path: './z_core.zip' }],
      portals: [{ id: 'contoso', path: './portal' }],
    });
    let exports = 0;
    for (const selection of [
      ['--site', 'contoso'],
      ['--site', 'contoso', '--solution-root', 'z_core.zip'],
      ['--project', 'contoso.project.yml'],
    ]) {
      assert.equal(report(await run('mirage', 'preflight', ...selection, '--json')).summary.blocking, 0);
      const started = report(await run('mirage', 'start', ...selection, '--json'));
      const status = async () => (await fetch(new URL('/_sim/api/status', started.adminUrl))).json();
      const { solutionRoots: roots, sourceFingerprint } = await status();
      assert.ok(names(roots).includes('z_core.zip'), JSON.stringify(roots));
      // The definition in the ZIP precedes the folder that extends it, whatever the listed order.
      if (roots.length > 1) assert.deepEqual(names(roots), ['z_core.zip', 'a_extension']);
      // A ZIP exported again replaces the file; the runtime reloads it as it reloads a changed folder.
      fs.writeFileSync(file('next.zip'), coreZip('x_name', `x_added${++exports}`));
      fs.renameSync(file('next.zip'), file('z_core.zip'));
      while ((await status()).sourceFingerprint === sourceFingerprint) await delay(100);
      report(await run('mirage', 'stop', ...selection, '--json'));
    }
  },
);

test('doctor, init, setup and init --ready accept a Solution ZIP and layer it in dependency order', async (t) => {
  const { run, directory } = workspace(t);
  const doctor = report(await run('lense', 'doctor', '--site', 'contoso', '--mirage', '--json'));
  const checked = (doctor.reports?.[0] ?? doctor).mirage;
  assert.deepEqual(checked.errors, []);
  assert.deepEqual(
    checked.solutionRoots.roots.map((root) => [path.basename(root.path), root.exists]),
    [
      ['z_core.zip', true],
      ['a_extension', true],
    ],
  );
  const { diagnostics } = await inspectProjectPaths(directory);
  assert.deepEqual(
    diagnostics.filter((item) => item.code.startsWith('SOLUTION')),
    [],
  );
  const snapshot = await new SetupStore({ directory, processEnv: {} }).snapshot();
  assert.deepEqual(
    snapshot.sites[0].solutions.map((item) => [path.basename(item.path), item.exists, item.recognized]),
    [
      ['a_extension', true, true],
      ['z_core.zip', true, true],
    ],
  );
  const written = report(await run('mirage', 'init', '--site', 'contoso', '--json'));
  assert.deepEqual(names(written.solutions.map((solution) => solution.root)), ['z_core.zip', 'a_extension']);
});

test('Lense inspects a page against the tables of a Solution ZIP and reads a ZIP that was exported again', async (t) => {
  const { run, file, directory } = workspace(t, { solutionRoots: ['z_core.zip'] });
  report(await run('lense', 'resources', '--site', 'contoso', '--page', '/', '--json'));
  const cfg = await loadConfig({ config: file('paqvilo.config.yml'), site: 'contoso' }, {});
  const inspector = createSourceInspector(cfg);
  const first = await inspector.inspect('/');
  assert.deepEqual(first.status.solutionRoots, [path.join(directory, 'z_core.zip')]);
  assert.ok(!first.report.unresolved.some((row) => row.code === 'INSPECT_SOLUTION_UNAVAILABLE'));
  const { reloads } = inspector.stats();
  fs.writeFileSync(file('next.zip'), coreZip('x_name', 'x_added'));
  fs.renameSync(file('next.zip'), file('z_core.zip'));
  inspector.invalidate();
  await inspector.inspect('/');
  assert.equal(inspector.stats().reloads, reloads + 1);
});

test('a root of another file type, an absent root and a corrupt ZIP each get their own message', async (t) => {
  const { run, write } = workspace(t);
  const start = (root) => run('mirage', 'start', '--site', 'contoso', '--solution-root', root);
  const preflight = (root) => run('mirage', 'preflight', '--source', 'portal', '--solution-root', root);
  const other = await start('notes.txt');
  assert.equal(other.status, 1);
  assert.match(other.stderr, /Solution root is not a directory, a Solution ZIP or an XML metadata file: .*notes\.txt/);
  assert.doesNotMatch(other.stderr, /does not exist/);
  const refused = await preflight('notes.txt');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^--solution-root must name a directory, a Solution ZIP or an XML metadata file/);
  assert.match((await start('gone.zip')).stderr, /Mirage Solution root does not exist: .*gone\.zip/);
  assert.match((await preflight('gone.zip')).stderr, /^--solution-root directory or Solution ZIP not found/);
  write('broken.zip', 'PK invented');
  const broken = await start('broken.zip');
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /SOLUTION_XML_INVALID|cannot be read/);
  write('contoso.project.yml', {
    version: 2,
    solutions: [{ id: 'core', path: './notes.txt' }],
    portals: [{ id: 'contoso', path: './portal' }],
  });
  const project = await run('mirage', 'start', '--project', 'contoso.project.yml');
  assert.match(project.stderr, /Solution 'core' source is not a directory, a Solution ZIP or an XML metadata file/);
});
