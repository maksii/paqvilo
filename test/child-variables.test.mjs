// @test-kind contract: what the toolkit passes to the processes it starts is known to the catalogue those processes read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHILD_VARIABLES, ENV_SETTINGS, loadCatalogue, readEnvSettings } from '../lense/config.mjs';
import { cli, workspace } from './mirage-stop-workspace.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

// Names in the sources that no process is started with.
const NOT_IN_A_CHILD = {
  // Error codes and the marker of an inline script.
  PAQVILO_DEPENDENCY_MISSING: 'code',
  PAQVILO_GUARD_TIMEOUT: 'code',
  PAQVILO_KEY_FILE_PERMISSIONS: 'code',
  PAQVILO_OUTBOUND_PROXY: 'code',
  PAQVILO_OUTBOUND_REFUSED: 'code',
  // Compilation symbols of the plug-in host.
  PAQVILO_CONTEXT7: 'symbol',
  PAQVILO_CORECLR: 'symbol',
  PAQVILO_FEATURE: 'symbol',
  PAQVILO_FEATURE2: 'symbol',
  PAQVILO_IDENTITY: 'symbol',
  PAQVILO_LOGGER: 'symbol',
  PAQVILO_WORKFLOW: 'symbol',
  // In the environment of the runtime itself while its own thread waits for one call: nothing starts meanwhile.
  PAQVILO_SYNC_IO_AUTH: 'own process',
};

/** The PAQVILO_* names in the runtime sources of lense/ and mirage/. */
function namesInSources() {
  const names = new Set();
  for (const folder of ['lense', 'mirage'])
    for (const name of fs.readdirSync(path.join(root, folder), { recursive: true })) {
      // mirage/testing is part of the package, mirage/test and mirage/test-* are not.
      if (/(?:^|[\\/])(?:node_modules|docs|test|test-[^\\/]*)[\\/]/.test(name)) continue;
      if (!/\.(?:mjs|cjs|js|cs)$/.test(name)) continue;
      const text = fs.readFileSync(path.join(root, folder, name), 'utf8');
      for (const [found] of text.matchAll(/\bPAQVILO_[A-Z0-9]+(?:_[A-Z0-9]+)*/g)) names.add(found);
    }
  return names;
}

test('the catalogue knows every variable that the sources name, so none that a child process gets is refused', () => {
  const names = namesInSources();
  // Neither a setting nor a tool variable: loadCatalogue would refuse it, or take it for a site.
  const refused = [...names].filter(
    (name) =>
      !Object.hasOwn(ENV_SETTINGS, name) && Object.keys(readEnvSettings(root, { [name]: 'x' }).values).includes(name),
  );
  assert.deepEqual(refused.sort(), Object.keys(NOT_IN_A_CHILD).sort());
  assert.deepEqual(
    CHILD_VARIABLES.filter((name) => !names.has(name)),
    [],
    'every listed variable is still in use',
  );
});

// Reads the catalogue in every way a project's own script does, and reports what it was refused.
const probe = `
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { loadCatalogue, loadConfig } from ${JSON.stringify(pathToFileURL(path.join(root, 'lense/config.mjs')).href)};
const [name, end] = process.argv.slice(2);
const config = './catalogue.json';
const report = { name, given: Object.keys(process.env).filter((key) => key.startsWith('PAQVILO_')), failed: [] };
const attempt = async (what, read) => { try { await read(); } catch (error) { report.failed.push(what + ': ' + error.message); } };
await attempt('loadCatalogue', () => loadCatalogue({ config }, process.env));
await attempt('loadConfig', () => loadConfig({ config, site: 'portal' }, process.env));
await attempt('an unknown name', () => loadCatalogue({ config }, { ...process.env, PAQVILO_BOGUS: '1' }));
const run = spawnSync(process.execPath, [${JSON.stringify(cli)}, 'lense', 'list', '--config', config, '--json'], { encoding: 'utf8' });
if (run.status) report.failed.push('paqvilo: ' + run.stdout + run.stderr);
fs.appendFileSync('reports.txt', JSON.stringify(report) + '\\n');
if (end === 'fail') process.exitCode = 9;
if (end === 'serve') http.createServer((request, response) => response.end()).listen(Number(process.env.PORT), '127.0.0.1');
`;

test('preStart commands and companion services can read the catalogue and run the CLI on both hosts', async (t) => {
  const { directory, defaults, run, start } = await workspace(t);
  const command = (...args) => [process.execPath, 'probe.mjs', ...args];
  const service = (name) => ({
    name,
    command: command(name, 'serve'),
    port: 0,
    readinessPath: '/',
    outbound: 'loopback-only',
  });
  const at = (name) => path.join(directory, name);
  fs.writeFileSync(at('probe.mjs'), probe);
  const profiles = {
    team: { companionServices: [service('portal-service')] },
    dev: { preStart: [command('portal-dev', 'fail')] },
  };
  const mirage = { port: 0, preStart: [command('portal-start')], profiles };
  const sites = { portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage } };
  fs.writeFileSync(at('catalogue.json'), JSON.stringify({ sourceRoot: defaults, sites }));
  const standalone = (preStart, companionServices) =>
    JSON.stringify({ version: 2, runtime: { kind: 'dataverse-api' }, solutions: [], preStart, companionServices });
  fs.writeFileSync(at('api.json'), standalone([command('api-start')], [service('api-service')]));
  fs.writeFileSync(at('api-dev.json'), standalone([command('api-dev', 'fail')], []));

  const portal = ['--config', at('catalogue.json'), '--site', 'portal'];
  await start([...portal, '--profile', 'team']);
  await start(['--project', at('api.json'), '--port', '0']);
  // The command fails on purpose: `mirage dev` ends before it opens a browser.
  for (const target of [
    [...portal, '--profile', 'dev'],
    ['--project', at('api-dev.json')],
  ]) {
    const result = await run(['mirage', 'dev', ...target]);
    assert.match(result.stdout + result.stderr, /preStart command failed \(exit code 9\)/);
  }

  const reports = fs.readFileSync(at('reports.txt'), 'utf8').trim().split('\n').map(JSON.parse);
  const names = ['portal-start', 'portal-service', 'api-start', 'api-service', 'portal-dev', 'api-dev'];
  assert.deepEqual(reports.map(({ name }) => name).sort(), names.sort());
  for (const { name, given, failed } of reports) {
    assert.equal(failed.length, 1, `${name}: ${failed.join('\n')}`);
    assert.match(failed[0], /^an unknown name: Unknown setting PAQVILO_BOGUS\. Known: PAQVILO_REPO/);
    if (name.endsWith('-service')) assert.ok(given.includes('PAQVILO_OUTBOUND_REWRITES'), given.join());
    if (process.platform !== 'win32') assert.ok(given.includes('PAQVILO_PROCESS_MARKER'), given.join());
  }
});

test('a name that only resembles one of the toolkit is still refused', () => {
  const config = path.join(root, 'paqvilo.config.yml');
  for (const name of ['PAQVILO_BOGUS', 'PAQVILO_PROCESS_MARKERS', 'PAQVILO_OUTBOUND'])
    assert.throws(() => loadCatalogue({ config }, { [name]: '1' }), new RegExp(`Unknown setting ${name}\\. Known: `));
});
