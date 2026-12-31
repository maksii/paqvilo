// @test-kind contract: docs/cli.md (output and exit status): each Mirage tool that can run offline prints `schemaVersion` and an `ok` that says what its exit status says.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const TARGET = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
// Port 1 answers nobody: a tool that needs a runtime, a browser or the reference reports that and stops.
const NOBODY = 'http://127.0.0.1:1';
const REFERENCE = ['--local', NOBODY, '--origin', 'https://contoso.example', '--cdp', NOBODY];

const golden = (result) => ({ tests: [{ name: 'invented', template: '{{ x }}', data: { x: 1 }, result }] });

const FILES = {
  'golden.json': golden('1'),
  'golden-other.json': golden('2'),
  'matrix.json': { version: 1, scenarios: [{ id: 'home', steps: [{ goto: '/' }] }] },
  'report.json': { fingerprints: {}, scenarios: [{ id: 'home', verdict: 'pass', deltas: [], identity: {} }] },
  'portal/web-pages/home/Home.webpage.copy.html': '<h1>Contoso</h1>',
  'project.yml': { version: 2, defaultPortal: 'main', portals: [{ id: 'main', path: './portal' }] },
  'unreadable.yml': { version: 2, defaultPortal: 'main', portals: [{ id: 'main', path: './unreadable' }] },
  'standalone.yml': { version: 2, runtime: { kind: 'dataverse-api' }, solutions: ['./solution'] },
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName></SolutionManifest></ImportExportXml>',
  'broken/web-pages/home/Home.webpage.copy.html': '{% inventedtag %}',
};

// [arguments after `paqvilo mirage`, exit status, a field of the tool's own that stays where it was]
const REPORTS = [
  [['inspect', '--source', 'portal'], 0, 'solutionLayers'],
  [['inspect', '--project', 'project.yml', '--json'], 0, 'portals'],
  [['inspect', '--project', 'unreadable.yml', '--json'], 1, 'portals'],
  [['inspect', '--project', 'standalone.yml', '--json'], 0, 'entities'],
  [['preflight', '--source', 'portal', '--json'], 0, 'requirements'],
  [['preflight', '--project', 'standalone.yml', '--json'], 0, 'requirements'],
  [['liquid-conformance', '--suite', 'golden.json', '--json'], 0, 'counts'],
  [['liquid-conformance', '--suite', 'golden-other.json', '--json'], 0, 'counts'],
  [['parity-suite', '--reclassify', 'report.json'], 0, 'totals'],
  // Nothing was captured, so the comparison has no evidence. The scenario lines before the report have no envelope.
  [['baseline-suite', 'compare', '--matrix', 'matrix.json', '--out', 'baseline'], 1, 'totals'],
  [['verify', ...REFERENCE, '--output', 'verify'], 1, 'differences'],
  [['capture-shell', '--config', 'paqvilo.config.yml', '--all', '--cdp', NOBODY, '--json'], 1, 'reports'],
  [['render-sweep', '--source', 'portal', '--json'], 0, 'runs'],
  [['render-sweep', '--source', 'broken', '--strict', '--json'], 1, 'runs'],
  [['portal-matrix', '--config', 'paqvilo.config.yml', '--only', 'import', '--out', 'matrix', '--json'], 0, 'problems'],
  [['query-inventory', '--portal', 'portal', '--json'], 0, 'sourceFiles'],
];

/** The last JSON document of an output: a pretty-printed one, or the last line. */
function lastDocument(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return JSON.parse(stdout.trim().split('\n').at(-1));
  }
}

test('the report of every offline tool has the envelope, and ok says what the exit status says', async (t) => {
  const { hosted: run, write, file } = smallPortal(t, { catalogue: contosoCatalogue({ port: 0 }) });
  for (const [name, content] of Object.entries(FILES)) write(name, content);
  for (const name of ['website.yml', 'web-pages/home/Home.webpage.yml'])
    for (const copy of ['broken', 'unreadable'])
      write(`${copy}/${name}`, fs.readFileSync(file(`portal/${name}`), 'utf8'));
  write('unreadable/broken.sitesetting.yml', 'adx_name: [unterminated\n');
  for (const [args, status, field] of REPORTS)
    await t.test(args.join(' '), async () => {
      const result = await run('mirage', ...args);
      assert.equal(result.status, status, result.stdout + result.stderr);
      const document = lastDocument(result.stdout);
      assert.deepEqual(Object.keys(document).slice(0, 2), ['schemaVersion', 'ok']);
      assert.deepEqual([document.schemaVersion, document.ok], [1, status === 0]);
      assert.ok(Object.hasOwn(document, field), `${field} in ${Object.keys(document)}`);
    });
});

test('serve prints its readiness report with the envelope', async (t) => {
  const { directory } = smallPortal(t);
  const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const args = [cli, 'mirage', 'serve', ...TARGET, '--port', '0', '--simulation', 'dry-run', '--no-watch'];
  const child = spawn(process.execPath, args, { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const closed = new Promise((resolve) => child.once('close', resolve));
  ownedFixture(t).add(async () => {
    child.kill();
    await closed;
  });
  const document = await new Promise((resolve, reject) => {
    let output = '';
    let log = '';
    child.stderr.on('data', (chunk) => (log += chunk));
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (/^\}$/m.test(output)) resolve(JSON.parse(output));
    });
    child.once('close', (code) => reject(new Error(`serve ended with ${code} before its report: ${log}`)));
  });
  assert.deepEqual([document.schemaVersion, document.ok], [1, true]);
  assert.equal(new URL(document.url).hostname, '127.0.0.1');
  assert.match(path.basename(document.discovery), /^session-\d+\.json$/);
});
