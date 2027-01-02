// @test-kind contract: project configuration loading, validation messages and project CLI behaviour designed by Paqvilo, on invented loopback fixtures
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  bootstrapProject,
  loadProjectConfig,
  observedConfig,
  observedForProfile,
  projectOrigin,
  projectStateFile,
  projectSummary,
} from '../lib/project-config.mjs';
import { resolvePluginSourcePath } from '../lib/solution-plugin-metadata.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const execFileAsync = promisify(execFile);

test('Web API primitive headers use the same validation as general API headers', () => {
  const headers = { webApiValue: { 'Cache-Control': ' no-cache ' } };
  const parsed = { headers: { webApiValue: { 'cache-control': 'no-cache' } } };
  assert.deepEqual(observedConfig({ headers, evidence: 'Raw property fixture' }), parsed);
  assert.deepEqual(observedConfig({ headers }), parsed);
  assert.throws(
    () => observedConfig({ headers: { webApiValue: { 'Cache-Control': 'no-cache\r\nX-Bad: value' } }, evidence: 'e' }),
    /headers\.webApiValue\.Cache-Control must be a header name with a one-line value/,
  );
});

test('inactive-parent permission replay is an explicit site observation', () => {
  assert.deepEqual(observedConfig({ tablePermissionOrphans: 'unrestricted' }), {
    tablePermissionOrphans: 'unrestricted',
  });
  assert.throws(
    () => observedConfig({ tablePermissionOrphans: 'global', evidence: 'Invented observation' }),
    /must be closed or unrestricted/,
  );
  assert.deepEqual(
    observedConfig({ tablePermissionOrphans: 'unrestricted', evidence: 'Invented inactive-parent capture' }),
    { tablePermissionOrphans: 'unrestricted' },
  );
});

async function workspace(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-project-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const dir of ['portals/catalog', 'portals/forms', 'solutions/base', 'solutions/site'])
    await fs.mkdir(path.join(root, dir), { recursive: true });
  // Each portal has a home page: the CLI refuses a source with zero recognised pages.
  for (const portal of ['catalog', 'forms']) {
    await fs.mkdir(path.join(root, 'portals', portal, 'web-pages/home'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'portals', portal, 'web-pages/home/Home.webpage.yml'),
      `adx_webpageid: ${portal}-home\nadx_name: Home\nadx_partialurl: /\n`,
    );
  }
  return root;
}

// Startup diagnostics belong to stderr. Keep stdout as one JSON document. Readiness is the printed JSON, bounded by
// the test's own deadline (t.signal, the suite --test-timeout): CLI startup time depends on machine load, so a short
// fixed wall clock would fail a healthy CLI. Cleanup is bounded so a broken CLI cannot hold the suite open.
function jsonServer(cli, args, { signal, stopTimeout = 30_000 } = {}) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: path.dirname(cli),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    signal,
  });
  let stdout = '',
    stderr = '';
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdin.on('error', () => {}); // a child may exit just before teardown writes
  const started = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      try {
        resolve(JSON.parse(stdout));
      } catch {
        /* await complete JSON */
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    // An aborted test deadline kills the child and reports here.
    child.once('error', (error) =>
      reject(new Error(`serve failed: ${error.message}. stderr: ${stderr}; stdout: ${stdout}`)),
    );
    child.once('exit', (code, signal) => {
      reject(new Error(`serve exited ${code ?? signal}: ${stderr}; stdout: ${stdout}`));
    });
  });
  const waitForExit = async () => {
    let timer;
    try {
      return await Promise.race([
        exited.then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), stopTimeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    child,
    started,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    async stop() {
      if (!child.pid) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (!child.stdin.destroyed) child.stdin.end('stop\n');
      if (await waitForExit()) return;
      child.kill('SIGKILL');
      if (!(await waitForExit())) throw new Error('The owned test CLI did not exit after forced cleanup.');
    },
  };
}

function assertStartupStreams(server) {
  assert.doesNotThrow(() => JSON.parse(server.stdout), 'stdout must remain a standalone JSON document');
  const diagnostics = server.stderr
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(diagnostics.length > 0, 'runtime startup must report diagnostics on stderr');
  assert.ok(
    diagnostics.every((event) => event.type === 'runtime-startup'),
    server.stderr,
  );
}

test('project config resolves multiple portal and Solution source roots', async (t) => {
  const root = await workspace(t);
  const configPath = path.join(root, 'mirage.project.yml');
  await fs.writeFile(
    configPath,
    [
      'version: 1',
      'defaultPortal: catalog',
      'portals:',
      '  - id: catalog',
      '    path: portals/catalog',
      '  - id: forms',
      '    path: portals/forms',
      'solutions:',
      '  - id: base',
      '    path: solutions/base',
      '  - id: site',
      '    path: solutions/site',
      'references:',
      '  - id: sandbox',
      '    origin: https://example.test',
      '',
    ].join('\n'),
  );
  const project = await loadProjectConfig(configPath);
  assert.deepEqual(
    project.portals.map(({ id }) => id),
    ['catalog', 'forms'],
  );
  assert.deepEqual(
    project.solutions.map(({ id }) => id),
    ['base', 'site'],
  );
  assert.equal(project.solutionRoots[0], await fs.realpath(path.join(root, 'solutions/base')));
  assert.match(project.stateNamespace, /^[a-f0-9]{16}$/);
  // Solution roots are a set layered in dependency order unless solutionOrder: explicit.
  assert.equal(project.solutionOrder, 'derived');
  const otherConfig = path.join(root, 'mirage.other.yml');
  await fs.writeFile(otherConfig, await fs.readFile(configPath, 'utf8'));
  assert.notEqual((await loadProjectConfig(otherConfig)).stateNamespace, project.stateNamespace);
});

test('source-only bootstrap imports each portal against ordered shared solutions', async (t) => {
  const root = await workspace(t);
  const configPath = path.join(root, 'mirage.project.json');
  await fs.writeFile(
    configPath,
    JSON.stringify({
      version: 1,
      portals: ['portals/catalog', 'portals/forms'],
      solutions: ['solutions/base', 'solutions/site'],
    }),
  );
  const project = await loadProjectConfig(configPath);
  const result = await bootstrapProject(project);
  assert.deepEqual(
    result.portals.map(({ id, portal }) => [id, portal.sourceDir]),
    [
      ['portal-1', await fs.realpath(path.join(root, 'portals/catalog'))],
      ['portal-2', await fs.realpath(path.join(root, 'portals/forms'))],
    ],
  );
  assert.equal(result.portals[0].metadata.summary.sources.length, 2);
  assert.equal(result.portals[1].metadata.summary.sources.length, 2);
  assert.equal(result.solutionData.roots.length, 2);
});

test('project inspect CLI reports every configured portal', async (t) => {
  const root = await workspace(t);
  const configPath = path.join(root, 'mirage.project.yml');
  await fs.writeFile(
    configPath,
    ['version: 1', 'portals: [portals/catalog, portals/forms]', 'solutions: [solutions/base, solutions/site]', ''].join(
      '\n',
    ),
  );
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  // Asynchronous, so the test's own deadline (t.signal) can stop a hung CLI; a synchronous call would block it.
  const { stdout } = await execFileAsync(process.execPath, [cli, 'inspect', '--project', configPath, '--json'], {
    encoding: 'utf8',
    signal: t.signal,
    windowsHide: true,
  });
  const result = JSON.parse(stdout);
  assert.deepEqual(
    result.portals.map((portal) => portal.id),
    ['portal-1', 'portal-2'],
  );
  assert.equal(result.portals[0].solutionMetadata.sources.length, 2);
  assert.deepEqual(
    result.portals.map(({ liquidSyntax }) => [liquidSyntax.sourceCount, liquidSyntax.sourceParsePassed]),
    [
      [0, 0],
      [0, 0],
    ],
  );
});

test('project serve CLI starts isolated loopback servers for every portal', async (t) => {
  const root = await workspace(t);
  const configPath = path.join(root, 'mirage.project.yml');
  await fs.writeFile(
    configPath,
    ['version: 1', 'portals: [portals/catalog, portals/forms]', 'solutions: [solutions/base, solutions/site]', ''].join(
      '\n',
    ),
  );
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const server = jsonServer(
    cli,
    ['serve', '--project', configPath, '--state', path.join(root, 'state.json'), '--port', '0', '--no-watch', '--json'],
    { signal: t.signal },
  );
  try {
    const result = await server.started;
    assertStartupStreams(server);
    assert.equal(result.portals.length, 2);
    assert.notEqual(new URL(result.portals[0].url).port, new URL(result.portals[1].url).port);
    // --state FILE gives every portal its own directory, so caches, assets and evidence are not shared.
    assert.deepEqual(
      result.portals.map((portal) => path.relative(root, portal.stateFile)),
      result.portals.map((portal) => path.join(portal.id, 'state.json')),
    );
    assert.equal(new Set(result.portals.map((portal) => path.dirname(portal.stateFile))).size, 2);
    for (const portal of result.portals) {
      assert.deepEqual(portal.emptySolutionRoots, [
        path.join(root, 'solutions', 'base'),
        path.join(root, 'solutions', 'site'),
      ]);
      const response = await fetch(portal.adminUrl, { signal: t.signal });
      assert.equal(response.status, 200);
      assert.equal(await fs.stat(portal.stateFile).then((stat) => stat.isFile()), true);
    }
  } finally {
    await server.stop();
  }
});

test('invalid source references fail before import', async (t) => {
  const root = await workspace(t);
  const file = path.join(root, 'mirage.project.yml');
  await fs.writeFile(file, 'version: 1\nportals: [missing]\nsolutions: []\n');
  await assert.rejects(loadProjectConfig(file), /Portal 'portal-1' source directory does not exist/);
});

test('project origins reject credentials and non-origin URLs', async (t) => {
  const root = await workspace(t);
  const file = path.join(root, 'mirage.project.json');
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 1,
      portals: [{ id: 'catalog', path: 'portals/catalog', origin: 'https://user:secret@example.test/path' }],
    }),
  );
  await assert.rejects(loadProjectConfig(file), /without credentials, path, query, or fragment/);
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 1,
      portals: [{ id: 'catalog', path: 'portals/catalog', origin: 'http://example.test' }],
    }),
  );
  await assert.rejects(loadProjectConfig(file), /must be an HTTPS origin/);
});

test('project configuration v2 selects solutions per portal, references, data packs and runtime options', async (t) => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, 'packs/demo'), { recursive: true });
  await fs.writeFile(path.join(root, 'packs/demo/index.mjs'), "export default { id: 'demo' };\n");
  const configPath = path.join(root, 'mirage.project.yml');
  await fs.writeFile(
    configPath,
    [
      'version: 2',
      'defaultPortal: forms',
      'lcid: 1036',
      'watch: false',
      'solutionOrder: derived',
      'stateDirectory: .state/project',
      'portals:',
      '  - id: catalog',
      '    path: portals/catalog',
      '    solutions: [site, base]',
      '    reference: test',
      '  - id: forms',
      '    path: portals/forms',
      '    origin: https://forms.example.test',
      'solutions:',
      '  - { id: base, path: solutions/base }',
      '  - { id: site, path: solutions/site }',
      'references:',
      '  - { id: dev, name: Development, origin: https://dev.example.test, environment: sandbox, default: true }',
      '  - { id: test, origin: https://test.example.test }',
      'dataPacks:',
      '  - { id: demo, module: packs/demo/index.mjs }',
      'environmentVariables:',
      '  sample_ServiceUrl: https://local.example.test',
      '',
    ].join('\n'),
  );
  const project = await loadProjectConfig(configPath);
  assert.equal(project.version, 2);
  assert.equal(project.lcid, 1036);
  assert.equal(project.watch, false);
  assert.equal(project.solutionOrder, 'derived');
  assert.equal(project.stateDirectory, path.join(root, '.state', 'project'));
  const [catalog, forms] = project.portals;
  assert.deepEqual(catalog.solutions, ['site', 'base']);
  assert.deepEqual(catalog.solutionRoots, [
    await fs.realpath(path.join(root, 'solutions/site')),
    await fs.realpath(path.join(root, 'solutions/base')),
  ]);
  assert.deepEqual(forms.solutions, ['base', 'site']);
  assert.equal(project.defaultReference.id, 'dev');
  assert.equal(projectOrigin(project, catalog), 'https://test.example.test');
  assert.equal(projectOrigin(project, forms), 'https://forms.example.test');
  assert.equal(projectOrigin(project, { origin: null, reference: null }), 'https://dev.example.test');
  assert.deepEqual(project.dataPacks, [{ id: 'demo', module: path.join(root, 'packs', 'demo', 'index.mjs') }]);
  assert.deepEqual(project.environmentVariables, { sample_ServiceUrl: 'https://local.example.test' });
  assert.equal(
    projectStateFile(project, 'catalog', 'C:/default'),
    path.join(root, '.state', 'project', 'catalog', 'state.json'),
  );
  const summary = projectSummary(project, 'catalog');
  assert.equal(summary.portal, 'catalog');
  assert.deepEqual(
    summary.portals.map((portal) => portal.origin),
    ['https://test.example.test', 'https://forms.example.test'],
  );
  assert.equal(summary.defaultReference, 'dev');
  assert.deepEqual(summary.environmentVariables, ['sample_ServiceUrl']);
  const bootstrapped = await bootstrapProject(project);
  assert.deepEqual(
    bootstrapped.portals.map((portal) => portal.solutionData.roots.length),
    [2, 2],
  );
});

test('project configuration v2 rejects unknown keys and inconsistent references', async (t) => {
  const root = await workspace(t);
  const file = path.join(root, 'mirage.project.json');
  const write = (value) =>
    fs.writeFile(
      file,
      JSON.stringify({
        version: 2,
        portals: [{ id: 'catalog', path: 'portals/catalog' }],
        solutions: [{ id: 'base', path: 'solutions/base' }],
        ...value,
      }),
    );
  await write({ unknown: true });
  await assert.rejects(loadProjectConfig(file), /Unknown project configuration key 'unknown'/);
  await write({ portals: [{ id: 'catalog', path: 'portals/catalog', solutions: ['missing'] }] });
  await assert.rejects(loadProjectConfig(file), /selects unknown solution 'missing'/);
  await write({
    references: [
      { id: 'a', origin: 'https://a.test', default: true },
      { id: 'b', origin: 'https://b.test', default: true },
    ],
  });
  await assert.rejects(loadProjectConfig(file), /Only one reference can be the default/);
  await write({ dataPacks: [{ id: 'x', module: 'packs/missing.mjs' }] });
  await assert.rejects(loadProjectConfig(file), /Data pack 'x' module does not exist/);
  await write({ solutionOrder: 'alphabetical' });
  await assert.rejects(loadProjectConfig(file), /solutionOrder must be explicit or derived/);
  await write({ environmentVariables: { sample_x: { nested: true } } });
  await assert.rejects(loadProjectConfig(file), /environmentVariables\.sample_x/);
  // Version 1 files keep loading (unknown keys were never validated there).
  await fs.writeFile(file, JSON.stringify({ version: 1, portals: ['portals/catalog'], extra: 1 }));
  assert.equal((await loadProjectConfig(file)).version, 1);
});

test('project serve exposes the resolved project and falls back to the default reference origin', async (t) => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, 'portals/catalog/website.yml'), 'adx_name: Catalog\nadx_websiteid: catalog');
  const configPath = path.join(root, 'mirage.project.yml');
  await fs.writeFile(
    configPath,
    [
      'version: 2',
      'portals: [{ id: catalog, path: portals/catalog }]',
      'solutions: [{ id: base, path: solutions/base }]',
      "references: [{ id: dev, origin: 'https://dev.example.test', default: true }]",
      'stateDirectory: .state',
      '',
    ].join('\n'),
  );
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const server = jsonServer(
    cli,
    ['serve', '--project', configPath, '--portal', 'catalog', '--port', '0', '--no-watch'],
    { signal: t.signal },
  );
  try {
    const result = await server.started;
    assertStartupStreams(server);
    assert.equal(result.stateFile, path.join(root, '.state', 'catalog', 'state.json'));
    assert.deepEqual(
      result.emptySolutionRoots,
      [path.join(root, 'solutions', 'base')],
      'the start names an empty root',
    );
    const state = await (await fetch(new URL('/__sim/api/state?summary=1', result.url), { signal: t.signal })).json();
    assert.equal(state.status.project.configFile, configPath);
    assert.equal(state.status.project.portal, 'catalog');
    assert.deepEqual(
      state.status.project.solutions.map((solution) => solution.id),
      ['base'],
    );
    assert.equal(state.status.project.defaultReference, 'dev');
    assert.equal(state.config.live.origin, 'https://dev.example.test');
  } finally {
    await server.stop();
  }
});

test('project plug-in mappings resolve beside the project file for each portal profile chain', async (t) => {
  const root = await workspace(t);
  const file = path.join(root, 'mirage.project.yml');
  await fs.mkdir(path.join(root, 'plugins'));
  await fs.writeFile(path.join(root, 'plugins', 'B.cs'), '');
  await fs.writeFile(path.join(root, 'B.cs'), '');
  await fs.writeFile(
    file,
    `version: 2
deploymentProfiles: { default: qa, profiles: { dev: {}, qa: { extends: dev } } }
observed:
  profiles:
    dev: { pluginSources: { Example.Plugin: { root: ./plugins, path: A.cs } } }
    qa: { pluginSources: { Example.Plugin: { path: B.cs } } }
portals:
  - path: portals/catalog
  - path: portals/forms
    deploymentProfiles: { default: qa, profiles: { dev: {}, qa: {} } }
`,
  );
  const project = await loadProjectConfig(file);
  const mappedFile = async (portal) => {
    const config = portal.deploymentProfiles;
    const observed = observedForProfile(portal.observed ?? project.observed, config, config.default);
    return resolvePluginSourcePath(observed.pluginSources['Example.Plugin'], portal.sourceDir);
  };
  assert.equal(await mappedFile(project.portals[0]), path.join(root, 'plugins', 'B.cs'));
  assert.equal(await mappedFile(project.portals[1]), path.join(root, 'B.cs'));
});

test('portals record observed site behaviour; observations are validated', async (t) => {
  const root = await workspace(t);
  const file = path.join(root, 'mirage.project.json');
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 2,
      portals: [
        {
          id: 'catalog',
          path: 'portals/catalog',
          observed: { loginPath: '/SignIn', evidence: 'parity/live-signin-redirect.json' },
        },
        { id: 'forms', path: 'portals/forms' },
      ],
    }),
  );
  const project = await loadProjectConfig(file);
  assert.deepEqual(
    project.portals.map((portal) => portal.observed),
    [{ loginPath: '/SignIn' }, null],
  );
  assert.deepEqual(projectSummary(project, 'catalog').portals[0].observed, {
    loginPath: '/SignIn',
  });
  assert.equal(observedConfig(undefined), null);
  assert.equal(observedConfig({ evidence: 'only evidence' }), null);
  // Web API and data observations  share the mechanism; absent keys stay absent.
  assert.deepEqual(observedConfig({ webApiInnerError: 'all-errors', evidence: 'fixture/reports/inner-errors.json' }), {
    webApiInnerError: 'all-errors',
  });
  assert.deepEqual(observedConfig({ anonymousDataAccess: 'blocked', loginPath: '/SignIn', evidence: 'e' }), {
    loginPath: '/SignIn',
    anonymousDataAccess: 'blocked',
  });
  assert.throws(
    () => observedConfig({ webApiInnerError: 'some', evidence: 'e' }),
    /observed\.webApiInnerError must be all-errors or dataverse-errors/,
  );
  assert.throws(
    () => observedConfig({ anonymousDataAccess: 'open', evidence: 'e' }),
    /observed\.anonymousDataAccess must be allowed or blocked/,
  );
  assert.deepEqual(observedConfig({ customErrors: 'disabled', evidence: 'fixture/error-page.json' }), {
    customErrors: 'disabled',
  });
  assert.throws(
    () => observedConfig({ customErrors: 'off', evidence: 'e' }),
    /observed\.customErrors must be enabled or disabled/,
  );
  assert.deepEqual(observedConfig({ customErrors: 'disabled' }), { customErrors: 'disabled' });
  assert.deepEqual(observedConfig({ webApiInnerError: 'all-errors' }), { webApiInnerError: 'all-errors' });
  // The Web API wildcard exemption (Webapi/<table>/fields = "*") is an observation too.
  assert.deepEqual(observedConfig({ webApiWildcard: 'exempt', evidence: 'fixture/reports/wildcard.json' }), {
    webApiWildcard: 'exempt',
  });
  assert.deepEqual(observedConfig({ webApiWildcard: 'enforced', evidence: 'e' }), {
    webApiWildcard: 'enforced',
  });
  assert.throws(
    () => observedConfig({ webApiWildcard: 'allowed', evidence: 'e' }),
    /observed\.webApiWildcard must be enforced or exempt/,
  );
  assert.deepEqual(observedConfig({ webApiWildcard: 'exempt' }), { webApiWildcard: 'exempt' });
  // Response headers the platform adds per kind (page, webFile); names are lower-cased.
  assert.deepEqual(
    observedConfig({
      headers: {
        page: { 'X-Content-Type-Options': 'nosniff' },
        webFile: { 'access-control-allow-origin': ' https://app.powerbi.com ' },
      },
      evidence: 'wave3/report.json',
    }),
    {
      headers: {
        page: { 'x-content-type-options': 'nosniff' },
        webFile: { 'access-control-allow-origin': 'https://app.powerbi.com' },
      },
    },
  );
  assert.equal(observedConfig({ headers: { page: {} }, evidence: 'e' }), null);
  assert.throws(
    () => observedConfig({ headers: { api: { a: 'b' } }, evidence: 'e' }),
    /observed\.headers\.api must be page, webFile, webApi or webApiValue/,
  );
  assert.throws(
    () => observedConfig({ headers: ['page'], evidence: 'e' }),
    /observed\.headers must map page, webFile, webApi or webApiValue to headers/,
  );
  assert.deepEqual(
    observedConfig({
      headers: { webApi: { 'Cache-Control': 'no-cache, no-store, must-revalidate' } },
      webApiCdsErrorMessage: 'Common Data Service error occurred.',
      webApiAntiForgery: 'decryption-401',
      evidence: 'loopback-fixture',
    }),
    {
      headers: { webApi: { 'cache-control': 'no-cache, no-store, must-revalidate' } },
      webApiCdsErrorMessage: 'Common Data Service error occurred.',
      webApiAntiForgery: 'decryption-401',
    },
  );
  assert.throws(() => observedConfig({ webApiAntiForgery: 'any', evidence: 'e' }), /observed.webApiAntiForgery/);
  for (const [key, value] of Object.entries({
    webFileMimeCharset: 'source',
    liquidObjectCompatibility: 'observed',
    liquidHtmlSafeInput: 'observed',
    liquidRuntimeCompatibility: 'observed',
    liquidEditableMetadata: 'observed',
    liquidMissingData: 'empty',
  })) {
    assert.deepEqual(observedConfig({ [key]: value }), { [key]: value });
    assert.equal(observedConfig({ [key]: value, evidence: 'loopback/observations.json' })[key], value);
    assert.throws(() => observedConfig({ [key]: 'unverified', evidence: 'loopback' }), new RegExp(key));
  }
  assert.throws(
    () => observedConfig({ headers: { page: { 'bad name': 'x' } }, evidence: 'e' }),
    /must be a header name with a one-line value/,
  );
  assert.throws(
    () => observedConfig({ headers: { page: { 'x-a': 'line\nbreak' } }, evidence: 'e' }),
    /must be a header name with a one-line value/,
  );
  assert.deepEqual(observedConfig({ headers: { page: { 'x-a': 'b' } } }), { headers: { page: { 'x-a': 'b' } } });
  // The built-in Microsoft Entra provider's authority seen on the site (external sign-in).
  assert.deepEqual(
    observedConfig({
      azureAdAuthority: ' https://login.windows.net/0f0f0f0f-1111-4222-8333-444444444444/ ',
      evidence: 'signin-chain/summary.json',
    }),
    {
      azureAdAuthority: 'https://login.windows.net/0f0f0f0f-1111-4222-8333-444444444444/',
    },
  );
  assert.deepEqual(
    observedConfig({
      azureAdAuthority: 'https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0',
      evidence: 'e',
    }).azureAdAuthority,
    'https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0',
  );
  // An observation names one tenant: placeholders and the multi-tenant endpoints are rejected.
  for (const authority of [
    'https://login.windows.net/{tenant}/',
    'https://login.windows.net/<tenant>/',
    'https://login.windows.net/common/',
    'https://login.microsoftonline.com/organizations/',
    'https://login.windows.net/0f0f0f0f-1111-4222-8333/',
    'https://login.windows.net/',
    'https://evil.example/0f0f0f0f-1111-4222-8333-444444444444/',
  ])
    assert.throws(
      () => observedConfig({ azureAdAuthority: authority, evidence: 'e' }),
      /observed\.azureAdAuthority must be the observed Microsoft Entra authority of one tenant/,
      authority,
    );
  assert.deepEqual(observedConfig({ loginPath: '/SignIn' }), { loginPath: '/SignIn' });
  assert.throws(() => observedConfig({ loginPath: '//evil.example/SignIn', evidence: 'x' }), /site-relative path/);
  assert.throws(
    () => observedConfig({ loginPath: '/SignIn', evidence: 'x', casing: 'upper' }),
    /Unknown observed key 'casing'/,
  );
  assert.throws(() => observedConfig(['/SignIn'], 'portals[0].observed'), /portals\[0\]\.observed must be an object/);
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 2,
      portals: [{ id: 'catalog', path: 'portals/catalog', observed: { loginPath: 'SignIn', evidence: 'x' } }],
    }),
  );
  await assert.rejects(loadProjectConfig(file), /portals\[0\]\.observed\.loginPath must be a site-relative path/);
});

test("observed portalApplicationUser keeps the application user's display name and rejects an empty one", () => {
  assert.equal(
    observedConfig({ portalApplicationUser: ' # Portal app ', evidence: 'invented notes response' })
      .portalApplicationUser,
    '# Portal app',
  );
  assert.throws(() => observedConfig({ portalApplicationUser: ' ', evidence: 'invented' }), /portalApplicationUser/);
  assert.equal(
    observedConfig({ portalApplicationUserId: '{00000000-0000-4000-8000-0000000000AA}', evidence: 'invented' })
      .portalApplicationUserId,
    '00000000-0000-4000-8000-0000000000aa',
  );
  assert.throws(
    () => observedConfig({ portalApplicationUserId: 'app', evidence: 'invented' }),
    /portalApplicationUserId/,
  );
});

test('observed listODataFeeds names whether the site still serves list OData feeds', () => {
  assert.equal(
    observedConfig({ listODataFeeds: 'served', evidence: 'Invented feed capture' }).listODataFeeds,
    'served',
  );
  assert.equal(
    observedConfig({ listODataFeeds: 'removed', evidence: 'Invented feed capture' }).listODataFeeds,
    'removed',
  );
  assert.throws(() => observedConfig({ listODataFeeds: 'maybe', evidence: 'Invented feed capture' }), /listODataFeeds/);
});

test('a wildcard exemption expiry is an exact UTC instant and needs an exempt observation', () => {
  const until = '2027-01-05T16:00:00.000Z';
  const evidence = 'Invented site exemption';
  assert.equal(
    observedConfig({ webApiWildcard: 'exempt', webApiWildcardExpiresAt: until, evidence }).webApiWildcardExpiresAt,
    until,
  );
  assert.throws(() => observedConfig({ webApiWildcardExpiresAt: until, evidence }), /webApiWildcardExpiresAt/);
  for (const invalid of ['2027-01-05', '2027-02-30T16:00:00Z', '2027-01-05T16:00:00-02:00'])
    assert.throws(
      () => observedConfig({ webApiWildcard: 'exempt', webApiWildcardExpiresAt: invalid, evidence }),
      /webApiWildcardExpiresAt/,
    );
});

test('standalone projects inherit a catalogue site with its personal checkout and file bases', async (t) => {
  const root = await workspace(t);
  const projectFile = path.join(root, 'portals', 'mirage.dataverse.project.yml');
  const catalogue = path.join(root, 'paqvilo.config.yml');
  await fs.writeFile(
    catalogue,
    `
defaultSite: sample
defaults:
  mirage:
    solutionRoots: [base]
    platform: { QueryLinkEntityLimit: 1, evidence: Invented organization limit }
    pluginAssemblyBuilds: builds
    pluginSandboxAssemblies: sandbox
    uploadedAssemblies: placeholder
    observed:
      pluginSources:
        Example.Plugin: { root: ./plugins, path: A.cs }
    deploymentProfiles:
      default: sample
      profiles:
        sample:
          environmentVariables: { sourceRoot: settings.json }
    dataPacks: [{ id: suite, module: pack.mjs }]
sites:
  sample:
    source: portal
    environments: { dev: https://sample.example.test }
  other:
    mirage: {runtime: {kind: model-driven}, pluginAssemblyBuilds: other}
`,
  );
  await fs.writeFile(path.join(root, 'paqvilo.config.local.yml'), 'sourceRoot: solutions\n');
  await fs.writeFile(path.join(root, 'pack.mjs'), 'throw new Error("never import during config loading");');
  await fs.writeFile(projectFile, 'version: 2\nextends: ../paqvilo.config.yml\nruntime: {kind: dataverse-api}');
  const project = await loadProjectConfig(projectFile);
  assert.deepEqual(project.solutionRoots, [path.join(root, 'solutions/base')]);
  assert.equal(project.platform.QueryLinkEntityLimit, 1);
  assert.equal(project.pluginAssemblyBuilds, path.join(root, 'builds'));
  assert.equal(project.pluginSandboxAssemblies, path.join(root, 'sandbox'));
  assert.equal(project.uploadedAssemblies, 'placeholder');
  assert.equal(project.observed.pluginSources['Example.Plugin'].root, path.join(root, 'solutions/plugins'));
  assert.equal(project.dataverse.enabled, true);
  assert.equal(
    project.deploymentProfiles.profiles.sample.environmentVariables,
    path.join(root, 'solutions/settings.json'),
  );
  assert.deepEqual(project.dataPacks, [{ id: 'suite', module: path.join(root, 'pack.mjs') }]);
  await fs.writeFile(
    projectFile,
    `version: 2
extends: ../paqvilo.config.yml
site: other
pluginSandboxAssemblies: local
dataPacks: []
observed:
  profiles:
    sample: { pluginSources: { Example.Plugin: { root: ./plugins, path: B.cs } } }
`,
  );
  const other = await loadProjectConfig(projectFile);
  assert.equal(other.runtime.kind, 'model-driven');
  assert.equal(other.pluginAssemblyBuilds, path.join(root, 'other'));
  assert.equal(other.pluginSandboxAssemblies, path.join(root, 'portals/local'));
  assert.equal(other.observed.profiles.sample.pluginSources['Example.Plugin'].root, path.join(root, 'portals/plugins'));
  assert.deepEqual(other.dataPacks, []);
  const alternate = path.join(root, 'other');
  await fs.mkdir(path.join(alternate, 'base'), { recursive: true });
  const result = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {loadProjectConfig} from '${new URL('../lib/project-config.mjs', import.meta.url)}';
    const project = await loadProjectConfig(process.argv[1]);
    console.log(JSON.stringify(project.solutionRoots));
  `,
      projectFile,
    ],
    { env: { ...process.env, PAQVILO_REPO: alternate } },
  );
  assert.deepEqual(JSON.parse(result.stdout), [path.join(alternate, 'base')]);
  await fs.writeFile(projectFile, 'version: 2\nextends: ../paqvilo.config.yml\nsite: unknown');
  await assert.rejects(loadProjectConfig(projectFile), /unknown site/i);
});

// @test-kind contract: the removed key is refused in every version, also in version 1, which ignores unknown keys, and in the personal file; the message names the key to use (docs/configuration.md)
test('a project that uses the removed catalogue key is told to rename it to extends', async (t) => {
  const root = await workspace(t);
  const file = path.join(root, 'api.yml');
  const removed = (place) =>
    `Project file ${file}: The project key 'catalogue'${place} was removed: rename it to 'extends' and keep its value.`;
  for (const version of [1, 2]) {
    await fs.writeFile(file, `version: ${version}\ncatalogue: ./paqvilo.config.yml\n`);
    await assert.rejects(loadProjectConfig(file), { message: removed('') });
  }
  await fs.writeFile(file, 'version: 2\nruntime: { kind: dataverse-api }\n');
  await fs.writeFile(path.join(root, 'api.local.yml'), 'catalogue: ./paqvilo.config.yml\n');
  await assert.rejects(loadProjectConfig(file), { message: removed(' in api.local.yml') });
});

test('mirage start applies the inherited deployment profile and the final forwarded preset and state', async (t) => {
  const root = await workspace(t);
  const bin = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
  await fs.writeFile(
    path.join(root, 'paqvilo.config.yml'),
    `
sites:
  sample:
    mirage:
      runtime: {kind: dataverse-api}
      dataverse: {enabled: true, tls: false, tds: {enabled: false}}
      dataPacks: [./pack.mjs]
      deploymentProfiles:
        default: test
        profiles:
          test:
            environmentVariables: profile.json
`,
  );
  await fs.writeFile(path.join(root, 'profile.json'), '{"EnvironmentVariables":[]}');
  await fs.writeFile(
    path.join(root, 'pack.mjs'),
    `
    export default {
      id: 'shared-fixtures', name: 'Shared', description: 'Inherited pack', matches: () => true,
      presets: () => ({ b: { name: 'Forwarded', load: () => ({ tables: {} }) } }),
    };
  `,
  );
  await fs.writeFile(path.join(root, 'standalone.yml'), 'version: 2\nextends: ./paqvilo.config.yml');
  // As npm runs it: the script gives the first preset and state, and what follows `--` is appended.
  const script = 'paqvilo mirage start --project standalone.yml --preset a --state first.json';
  const npm = { npm_lifecycle_event: 'start', npm_lifecycle_script: script };
  const run = async (action, ...flags) => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [bin, 'mirage', action, '--project', 'standalone.yml', ...flags, '--json'],
      { cwd: root, env: { ...process.env, ...npm } },
    );
    return JSON.parse(stdout);
  };
  try {
    const started = await run(
      'start',
      '--preset',
      'a',
      '--preset=b',
      '--state',
      'first.json',
      '--state',
      'second.json',
      '--port',
      '0',
    );
    assert.equal(started.ok, true);
    assert.equal(started.stateFile, path.join(root, 'second.json'));
    await assert.rejects(fs.stat(path.join(root, 'first.json')), { code: 'ENOENT' });
    const api = async (name) => (await fetch(new URL('/_sim/api/' + name, started.adminUrl))).json();
    assert.equal((await api('status')).lastAppliedPreset.id, 'b');
    assert.equal((await api('environment')).profileSelection.profile, 'test');
  } finally {
    assert.equal((await run('stop')).ok, true);
  }
});
