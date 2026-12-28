// @test-kind unproven: the checks in this file exercise cli with local fixtures; no native capture establishes the behaviour they assert.
// CLI subprocess acceptance: disposable exports and explicit solution roots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runtimePort } from '../lib/runtime-port.mjs';
import { readStateFile } from '../lib/state-storage.mjs';
import { withProcessSlot } from './process-slots.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { assertRuntimeClosed, mirageInstance } from './support/closed-listener.mjs';
import { runMirageCommand } from '../cli-command.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const HANG_GUARD_MS = 170_000; // hang guard only: these steps are expected to succeed
async function fixture(t, files) {
  // The real path: the CLI reports state and Solution paths as the OS resolves them (8.3 aliases expanded).
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-mirage-cli-')));
  // Removed after every owned server and child has closed (a failed after hook skips the hooks registered after it, so
  // closers must not depend on this one); retries cover a just-killed child's files that Windows still reports busy.
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  }
  return directory;
}
function within(promise, timeout, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message())), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
}
function closed(child) {
  // AbortSignal emits an error before close. Observe it immediately, but wait
  // for close so cleanup also covers the process and all of its stdio pipes.
  return new Promise((resolve) => {
    let error;
    // Shutdown can race the child's exit; an EPIPE on our stop command is
    // harmless once close has confirmed that the owned process has ended.
    child.stdin.on('error', () => {});
    child.once('error', (cause) => {
      error = cause;
    });
    child.once('close', (code, signal) => resolve({ code, signal, error }));
  });
}
async function forceStop(child, completion) {
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  } finally {
    // A failed worker must never retain subprocess pipes and hold up the suite.
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  await within(completion, HANG_GUARD_MS, () => 'CLI did not close after forced termination');
}
async function stop(child, completion) {
  if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('stop\n');
  await within(completion, 1500, () => 'CLI did not stop during cleanup').catch(() => forceStop(child, completion));
}
function closeServer(server) {
  const completion = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  return within(completion, HANG_GUARD_MS, () => 'Owned HTTP fixture did not close');
}
function startup(child, completion, output) {
  let check;
  const diagnostic = () => {
    const { stdout, stderr } = output();
    return `stdout: ${stdout}\nstderr: ${stderr}`;
  };
  return within(
    new Promise((resolve, reject) => {
      check = () => {
        try {
          resolve(JSON.parse(output().stdout));
        } catch {
          /* Wait for complete startup JSON. */
        }
      };
      child.stdout.on('data', check);
      check();
      completion.then(({ error }) => {
        reject(error ?? new Error(`CLI exited before complete startup JSON. ${diagnostic()}`));
      });
    }),
    HANG_GUARD_MS,
    () => `CLI did not start. ${diagnostic()}`,
  ).finally(() => child.stdout.off('data', check));
}
async function run(t, args, cwd) {
  return withProcessSlot(async () => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      signal: t.signal,
      killSignal: 'SIGKILL',
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (data) => {
      stdout += data;
    });
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    const completion = closed(child);
    try {
      // Cold Windows runners need up to 10s just to start a valid runtime. Give
      // startup/commands headroom without extending any product request deadline.
      const { code, signal, error } = await within(
        completion,
        HANG_GUARD_MS,
        () => `CLI timed out: ${JSON.stringify(args)}\nstdout: ${stdout}\nstderr: ${stderr}`,
      );
      if (error) throw error;
      return { code, signal, stdout, stderr };
    } finally {
      await forceStop(child, completion);
    }
  });
}
// The command's entry function with its output captured: no process, no timer of its own.
async function invoke(args, cwd) {
  const chunks = { stdout: [], stderr: [] };
  const stream = (name) => ({
    write: (chunk) => {
      chunks[name].push(String(chunk));
      return true;
    },
  });
  const code = await runMirageCommand(args, { stdout: stream('stdout'), stderr: stream('stderr'), cwd });
  return { code, signal: null, stdout: chunks.stdout.join(''), stderr: chunks.stderr.join('') };
}

// @test-kind contract: the installed mirage command passes the entry function's output and exit code through unchanged
test("the installed mirage command passes the entry function's output and exit code through unchanged", async (t) => {
  const directory = await fixture(t, {
    'standard/Home.webpage.yml': 'adx_webpageid: home\nadx_name: CLI entry parity\nadx_partialurl: /\n',
  });
  const standard = path.join(directory, 'standard');
  const state = path.join(directory, 'entry-state.json');
  // None of these starts a runtime, so each output is deterministic.
  for (const args of [
    ['inspect', '--source', standard, '--json'],
    ['inspect', '--source', standard, '--not-an-option'],
    ['render', '--source', standard, '--state', state, '--path', 'http://127.0.0.1:1/x'],
  ]) {
    assert.deepEqual(await run(t, args, directory), await invoke(args, directory), args.join(' '));
  }
});

// @test-kind contract: runtime ports accept decimal integers from 0 to 65535 and reject empty and non-decimal spellings
test('runtime ports accept decimal integers from 0 to 65535 and reject empty and non-decimal spellings', () => {
  for (const [value, port] of [
    [undefined, 8787],
    ['0', 0],
    ['65535', 65535],
    [8080, 8080],
  ])
    assert.equal(runtimePort(value), port, String(value));
  for (const value of ['', ' ', '-1', '0x1000', '1e3', '65536', '1.5', null])
    assert.throws(() => runtimePort(value), /--port must be an integer from 0 to 65535/, JSON.stringify(value));
});

// @test-kind contract: CLI: invalid serve ports fail before starting or writing simulation state
test('CLI: invalid serve ports fail before starting or writing simulation state', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/Home.webpage.copy.html': '<h1>Local home</h1>',
    'project.json': JSON.stringify({
      version: 1,
      portals: [
        { id: 'first', path: './portal' },
        { id: 'second', path: './portal' },
      ],
      solutions: [],
      references: [],
    }),
  });
  const state = path.join(directory, 'invalid-state.json');
  // One spelling per selection: the parser itself is covered above; this proves both serve paths parse before starting.
  const cases = [
    [['--source', path.join(directory, 'portal')], ''],
    [['--project', path.join(directory, 'project.json')], '1e3'],
  ];
  const results = await Promise.all(
    cases.map(([selection, port]) =>
      run(t, ['serve', ...selection, `--port=${port}`, '--state', state, '--no-watch'], directory),
    ),
  );
  for (const [index, result] of results.entries()) {
    assert.equal(result.code, 1, `${JSON.stringify(cases[index])}: ${result.stderr}`);
    assert.match(result.stderr, /--port must be an integer/);
    assert.equal(result.stdout, '');
  }
  await assert.rejects(fs.stat(state), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(directory, 'first')), { code: 'ENOENT' });
});

// @test-kind contract: CLI: multi-portal serve closes its runtime after browser attachment fails
test('CLI: multi-portal serve closes its runtime after browser attachment fails', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/Home.webpage.copy.html': '<h1>Local home</h1>',
    'project.json': JSON.stringify({
      version: 1,
      portals: [
        { id: 'first', path: './portal' },
        { id: 'second', path: './portal' },
      ],
      solutions: [],
      references: [],
    }),
  });
  const rejectedCdp = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end('No browser');
  });
  rejectedCdp.listen(0, '127.0.0.1');
  await once(rejectedCdp, 'listening');
  ownedFixture(t).add(() => closeServer(rejectedCdp));
  const result = await run(
    t,
    [
      'serve',
      '--project',
      path.join(directory, 'project.json'),
      '--port',
      '0',
      '--no-watch',
      '--cdp',
      `http://127.0.0.1:${rejectedCdp.address().port}`,
    ],
    directory,
  );
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.signal, null, 'failure exits on its own after closing portal and identity provider');
  assert.match(result.stderr, /404|browser|CDP/i);
  assert.equal(result.stdout, '');
});

test('CLI: standard/enhanced inspect, local render, controlled argument errors and no absolute render traffic', async (t) => {
  const directory = await fixture(t, {
    'standard/Home.webpage.yml': 'adx_webpageid: home\nadx_name: CLI standard\nadx_partialurl: /\n',
    'standard/Home.webpage.copy.html': '<h1>CLI local {{ "Liquid" | upcase }}</h1>',
    'standard/deployment-profiles/sandbox.deployment.yml':
      'adx_webpage:\n- adx_webpageid: home\n  adx_name: Profile selected explicitly\n',
    'enhanced/home/powerpagecomponent.xml':
      '<powerpagecomponent powerpagecomponentid="enhanced-home"><name>Enhanced home</name><powerpagecomponenttype>2</powerpagecomponenttype><content>{&quot;adx_webpageid&quot;:&quot;enhanced-home&quot;,&quot;adx_name&quot;:&quot;Enhanced home&quot;,&quot;adx_partialurl&quot;:&quot;/&quot;,&quot;adx_copy&quot;:&quot;&lt;h1&gt;Enhanced local&lt;/h1&gt;&quot;}</content></powerpagecomponent>',
  });
  const standard = path.join(directory, 'standard');
  const output = path.join(directory, 'rendered.html');
  const unusedState = path.join(directory, 'capture-state.json');
  let unrelatedTraffic = 0;
  const unrelated = http.createServer((_req, res) => {
    unrelatedTraffic++;
    res.end('Unrelated');
  });
  unrelated.listen(0, '127.0.0.1');
  await once(unrelated, 'listening');
  ownedFixture(t).add(() => closeServer(unrelated));
  const unrelatedUrl = `http://127.0.0.1:${unrelated.address().port}/unrelated`;
  const badPaths = [unrelatedUrl, unrelatedUrl.replace('http:', ''), '/\\127.0.0.1/unsafe'];
  const [inspected, profiled, enhanced, rendered, unknownOption, missingCdp, withPreset, ...badRenders] =
    await Promise.all(
      [
        ['inspect', '--source', standard, '--env', 'sandbox', '--json'],
        ['inspect', '--source', standard, '--env', 'sandbox', '--deployment-profile', 'sandbox', '--json'],
        ['inspect', '--source', path.join(directory, 'enhanced'), '--json'],
        [
          'render',
          '--source',
          standard,
          '--state',
          path.join(directory, 'render-state.json'),
          '--path',
          '/',
          '--output',
          output,
        ],
        ['inspect', '--source', standard, '--not-an-option'],
        ['capture-stylesheets', '--source', standard, '--state', unusedState],
        [
          'capture-stylesheets',
          '--source',
          standard,
          '--state',
          unusedState,
          '--cdp',
          'http://127.0.0.1:1',
          '--preset',
          'contact-demo',
        ],
        ...badPaths.map((badPath, index) => [
          'render',
          '--source',
          standard,
          '--state',
          path.join(directory, `invalid-render-state-${index}.json`),
          '--path',
          badPath,
        ]),
      ].map((args) => invoke(args, directory)),
    );
  assert.equal(inspected.code, 0, inspected.stderr);
  assert.equal(inspected.stderr, '');
  const standardReport = JSON.parse(inspected.stdout);
  assert.equal(standardReport.format, 'standard');
  assert.equal(standardReport.pages[0].url, '/');
  assert.equal(standardReport.pages[0].name, 'CLI standard');
  assert.equal(standardReport.liquidSyntax.sourceCount, 1);
  assert.equal(standardReport.liquidSyntax.sourceParsePassed, 1);
  assert.deepEqual(standardReport.liquidSyntax.diagnostics, []);
  assert.equal(profiled.code, 0, profiled.stderr);
  assert.equal(JSON.parse(profiled.stdout).pages[0].name, 'Profile selected explicitly');
  assert.match(await fs.readFile(path.join(standard, 'Home.webpage.yml'), 'utf8'), /CLI standard/);
  assert.equal(enhanced.code, 0, enhanced.stderr);
  assert.equal(JSON.parse(enhanced.stdout).format, 'enhanced');
  assert.equal(JSON.parse(enhanced.stdout).pages[0].name, 'Enhanced home');
  assert.equal(rendered.code, 0, rendered.stderr);
  const progress = rendered.stderr
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(progress.every((event) => event.type === 'runtime-startup'));
  assert.equal(progress.at(-1).phase, 'listener-ready');
  assert.equal(JSON.parse(rendered.stdout).status, 200);
  assert.match(await fs.readFile(output, 'utf8'), /CLI local LIQUID/);
  for (const [index, result] of badRenders.entries()) {
    assert.equal(result.code, 1, badPaths[index]);
    assert.match(result.stderr, /portal-relative|escaped the local simulator/);
    // A refused path is checked before a runtime starts, so no start-up report is written.
    assert.doesNotMatch(result.stderr, /"type":"runtime-startup"/, badPaths[index]);
  }
  assert.equal(unrelatedTraffic, 0);
  assert.equal(unknownOption.code, 1);
  assert.match(unknownOption.stderr, /Unknown option/);
  assert.doesNotMatch(unknownOption.stderr, /at parseArgs|node:internal|ERR_PARSE_ARGS/);
  assert.equal(missingCdp.code, 1);
  assert.match(missingCdp.stderr, /requires --cdp/);
  assert.equal(withPreset.code, 1);
  assert.match(withPreset.stderr, /does not apply presets/);
  const retired = await invoke(['capture-shell', '--source', standard], directory);
  assert.equal(retired.code, 1, retired.stdout);
  assert.match(retired.stderr, /Unknown command: capture-shell/);
  await assert.rejects(fs.stat(unusedState), { code: 'ENOENT' });
});

// @test-kind contract: CLI render reports a redirect answer with its status and Location and never follows it
test('CLI: render names a redirect answer, keeps the output file unwritten and does not follow the redirect', async (t) => {
  const directory = await fixture(t, {
    'source/Home.webpage.yml': 'adx_webpageid: home\nadx_name: CLI redirect home\nadx_partialurl: /\n',
    'source/Secure.webpage.yml': 'adx_webpageid: secure\nadx_name: CLI redirect secure\nadx_partialurl: secure\n',
  });
  const source = path.join(directory, 'source');
  const output = path.join(directory, 'redirected.html');
  const [plain, withOutput] = await Promise.all([
    invoke(
      ['render', '--source', source, '--state', path.join(directory, 'plain-state.json'), '--path', '/secure'],
      directory,
    ),
    invoke(
      [
        'render',
        '--source',
        source,
        '--state',
        path.join(directory, 'output-state.json'),
        '--path',
        '/secure',
        '--output',
        output,
      ],
      directory,
    ),
  ]);
  assert.equal(plain.code, 1, plain.stdout);
  assert.match(plain.stderr, /Render path \/secure answered 301 to \/secure\/; render the target path instead\./);
  assert.doesNotMatch(plain.stderr, /fetch failed/);
  assert.equal(withOutput.code, 1, withOutput.stderr);
  const report = JSON.parse(withOutput.stdout);
  assert.deepEqual(
    { status: report.status, location: report.location, output: report.output },
    {
      status: 301,
      location: '/secure/',
      output: null,
    },
  );
  assert.ok(Array.isArray(report.diagnostics));
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
});

// Starts `serve` in `directory` with `args`, keeps its live output in `output` and resolves with its startup JSON.
// A child still running when the test ends is stopped by the test's owner.
async function startServe(t, directory, args) {
  const output = { stdout: '', stderr: '' };
  const child = spawn(process.execPath, [cli, 'serve', ...args], {
    cwd: directory,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    signal: t.signal,
    killSignal: 'SIGKILL',
  });
  let ended = false;
  child.stdout.on('data', (data) => {
    output.stdout += data;
  });
  child.stderr.on('data', (data) => {
    output.stderr += data;
  });
  const completion = closed(child).then((values) => {
    ended = true;
    return values;
  });
  ownedFixture(t).add(async () => {
    if (!ended) await stop(child, completion);
  });
  const started = await startup(child, completion, () => output);
  return { child, completion, output, started };
}

test('CLI: explicit solution root resolves real form fixture and owned serve process shuts down cleanly', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Form page\nadx_partialurl: /\n',
    'portal/Home.webpage.copy.html': "<h1>Form fixture</h1>{% entityform name: 'Edit contact' %}",
    'portal/Edit.basicform.yml':
      'adx_entityformid: basic-form\nadx_name: Edit contact\nadx_entityname: contact\nadx_formname: Portal edit\nadx_mode: 100000000\n',
    // An insert form renders only for an identity with a Create permission.
    'portal/webrole.yml': '- adx_webroleid: anonymous\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true\n',
    'portal/contact.tablepermission.yml':
      'adx_entitypermissionid: contact-create\nadx_entitylogicalname: contact\nadx_entityname: Contacts\nadx_scope: 756150000\nadx_create: true\nadx_entitypermission_webrole:\n- anonymous\n',
    'solutions/Package/Entities/contact/Entity.xml':
      '<Entity><Name>contact</Name><EntityInfo><entity Name="contact"><PrimaryIdAttribute>contactid</PrimaryIdAttribute><EntitySetName>contacts</EntitySetName><attributes><attribute PhysicalName="fullname"><LogicalName>fullname</LogicalName><Type>nvarchar</Type><RequiredLevel>required</RequiredLevel></attribute></attributes></entity></EntityInfo></Entity>',
    'solutions/Package/Entities/contact/FormXml/main/{form-id}.xml':
      '<forms><systemform><formid>{form-id}</formid><FormActivationState>1</FormActivationState><form><tabs><tab name="general"><columns><column width="100%"><sections><section name="contact"><rows><row><cell showlabel="true"><labels><label description="Friendly name" languagecode="1033"/></labels><control id="fullname" datafieldname="fullname"/></cell></row></rows></section></sections></column></columns></tab></tabs></form><LocalizedNames><LocalizedName description="Portal edit" languagecode="1033"/></LocalizedNames></systemform></forms>',
  });
  const {
    child,
    completion,
    output,
    started: discovery,
  } = await startServe(t, directory, [
    '--source',
    path.join(directory, 'portal'),
    '--solution-root',
    path.join(directory, 'solutions'),
    '--state',
    'state.json',
    '--port',
    '0',
    '--no-watch',
    '--json',
  ]);
  const stateResponse = await fetch(`${discovery.url}/__sim/api/state`);
  assert.equal(discovery.stateFile, path.join(directory, 'state.json'));
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  assert.equal(state.status.solutionMetadata.resolved.forms, 1);
  assert.deepEqual(state.status.solutionMetadata.roots, [path.join(directory, 'solutions')]);
  const page = await fetch(discovery.url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Friendly name/);
  assert.ok(await fs.stat(discovery.discovery));
  const instance = await mirageInstance(discovery.url);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).url, discovery.url);
  await assert.rejects(fs.stat(discovery.discovery), (error) => error.code === 'ENOENT');
  await assertRuntimeClosed(discovery.url, instance);
});

// @test-kind contract: CLI: the startup JSON names an administration address on a loopback port of its own, which answers
test('CLI: serve reports an administration address on a port of its own', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/Home.webpage.copy.html': '<h1>Local home</h1>',
  });
  const { child, completion, output, started } = await startServe(t, directory, [
    '--source',
    path.join(directory, 'portal'),
    '--state',
    'state.json',
    '--port',
    '0',
    '--no-watch',
    '--json',
  ]);
  const admin = new URL(started.adminUrl);
  assert.equal(admin.pathname, '/_sim/');
  assert.notEqual(admin.port, new URL(started.url).port);
  assert.equal((await fetch(started.adminUrl)).status, 200);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
});

// @test-kind contract: CLI: the startup JSON names an apps address on a loopback port of its own, which answers the model-driven shell
test('CLI: serve reports an apps address on a port of its own, and it answers main.aspx', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/Home.webpage.copy.html': '<h1>Local home</h1>',
  });
  const { child, completion, output, started } = await startServe(t, directory, [
    '--source',
    path.join(directory, 'portal'),
    '--state',
    'state.json',
    '--port',
    '0',
    '--no-watch',
    '--json',
  ]);
  const apps = new URL(started.appsUrl);
  assert.notEqual(apps.port, new URL(started.url).port);
  assert.notEqual(apps.port, new URL(started.adminUrl).port);
  assert.equal((await fetch(new URL('main.aspx', started.appsUrl))).status, 200);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
});

// @test-kind contract: the startup preset comes from the command line, else the project file
test('the startup preset comes from the command line, else the project file', async (t) => {
  const directory = await fixture(t, {
    'project.json': JSON.stringify({
      version: 2,
      runtime: { kind: 'model-driven' },
      solutions: [],
      preset: 'open-sandbox',
    }),
  });
  const project = path.join(directory, 'project.json');
  const fromProject = await invoke(['inspect', '--project', project, '--json'], directory);
  assert.equal(fromProject.code, 0, fromProject.stderr);
  assert.deepEqual(JSON.parse(fromProject.stdout).startupPreset, {
    name: 'open-sandbox',
    mode: 'always',
    from: 'project',
  });
  const fromCli = await invoke(['inspect', '--project', project, '--preset', 'empty-local', '--json'], directory);
  assert.equal(fromCli.code, 0, fromCli.stderr);
  assert.deepEqual(JSON.parse(fromCli.stdout).startupPreset, { name: 'empty-local', mode: 'always', from: 'cli' });
});

// @test-kind contract: a default startup preset applies to serve only
test('a default startup preset applies to serve only: render shows the exported state until --preset names the preset', async (t) => {
  const directory = await fixture(t, {
    'portal/website.yml':
      'adx_name: Invented site\nadx_websiteid: site\nadx_defaultlanguage: lang-en\nadx_website_language: 1033',
    'portal/websitelanguage.yml': '- adx_websitelanguageid: lang-en\n  adx_name: English',
    'portal/web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    'portal/page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
    'portal/web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'portal/web-templates/Main.webtemplate.source.html':
      '<p>Invented page</p>{% fetchxml widgets %}<fetch><entity name="widget"><attribute name="name"/></entity></fetch>{% endfetchxml %}{% for row in widgets.results.entities %}<li>{{ row.name }}</li>{% endfor %}',
    'pack.mjs': `export default {
  id: 'inv_tiny',
  name: 'Invented tiny',
  description: 'Synthetic preset',
  matches: () => true,
  presets: () => ({
    inv_tiny: {
      name: 'Invented tiny',
      mappings: { widget: { idColumn: 'widgetid', entitySet: 'widgets' } },
      tables: { widget: [{ widgetid: 'seed', name: 'Invented seed row' }] },
      settings: { permissionMode: 'permissive' },
    },
  }),
};
`,
    'catalogue.json': JSON.stringify({
      sites: {
        fixture: {
          source: './portal',
          environments: { dev: 'https://invented.example.test' },
          mirage: { port: 0, preset: 'inv_tiny', solutionRoots: [], dataPacks: ['./pack.mjs'] },
        },
      },
    }),
  });
  const config = path.join(directory, 'catalogue.json');
  const render = (name, extra = []) =>
    invoke(
      [
        'render',
        '--config',
        config,
        '--site',
        'fixture',
        '--path',
        '/',
        '--output',
        path.join(directory, `${name}.html`),
        '--state',
        path.join(directory, `${name}-state.json`),
        ...extra,
      ],
      directory,
    );
  const defaulted = await render('defaulted');
  assert.equal(defaulted.code, 0, defaulted.stderr);
  assert.doesNotMatch(await fs.readFile(path.join(directory, 'defaulted.html'), 'utf8'), /Invented seed row/);
  const explicit = await render('explicit', ['--preset', 'inv_tiny']);
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.match(await fs.readFile(path.join(directory, 'explicit.html'), 'utf8'), /Invented seed row/);
});

// @test-kind contract: CLI: a standalone runtime has no apps address, so its startup JSON carries no appsUrl key
test('CLI: a standalone serve reports no apps address', async (t) => {
  const directory = await fixture(t, {});
  const { child, completion, output, started } = await startServe(t, directory, [
    '--runtime',
    'model-driven',
    '--state',
    'state.json',
    '--port',
    '0',
    '--no-watch',
    '--json',
  ]);
  assert.equal(Object.hasOwn(started, 'appsUrl'), false);
  assert.ok(started.adminUrl);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
});

// @test-kind contract: CLI: the startup JSON names the documented /_sim/ admin address, and that address answers
test('CLI: serve reports the /_sim/ admin address in its startup JSON and serves it', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/Home.webpage.copy.html': '<h1>Local home</h1>',
  });
  const { child, completion, output, started } = await startServe(t, directory, [
    '--source',
    path.join(directory, 'portal'),
    '--state',
    'state.json',
    '--port',
    '0',
    '--no-watch',
    '--json',
  ]);
  assert.equal(new URL(started.adminUrl).pathname, '/_sim/');
  const status = await (await fetch(new URL('/_sim/api/status', started.url))).json();
  assert.equal(status.adminUrl, started.adminUrl);
  assert.notEqual(new URL(started.adminUrl).origin, new URL(started.url).origin);
  assert.equal(new URL(started.adminUrl).hostname, '127.0.0.1');
  const admin = await fetch(started.adminUrl);
  assert.equal(admin.status, 200);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
});

// @test-kind contract: the preflight report names the scenario file as the invocation spelled it
test('the preflight report names the scenario file as the invocation spelled it', async (t) => {
  const directory = await fixture(t, {
    'standard/Home.webpage.yml': 'adx_webpageid: home\nadx_name: CLI scenario\nadx_partialurl: /\n',
    'scen.json': '{"id":"s","requires":[]}',
  });
  const { code, stdout, stderr } = await invoke(
    ['preflight', '--source', path.join(directory, 'standard'), '--scenario', 'scen.json', '--json'],
    directory,
  );
  assert.equal(code, 0, stderr || stdout);
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.equal(report.kind, 'paqvilo.mirage.preflight');
  assert.equal(report.summary.blocking, 0);
  assert.equal(report.scope.scenario.file, 'scen.json');
});

// @test-kind contract: an in-process mirage command reads the catalogue of the working directory it was given
test('an in-process mirage command reads the catalogue of the working directory it was given', async (t) => {
  const directory = await fixture(t, {
    'standard/web-pages/Home.webpage.yml': 'adx_webpageid: home\nadx_name: CLI catalogue\nadx_partialurl: /\n',
    'paqvilo.config.yml':
      'sourceRoot: .\nsites:\n  invented:\n    source: standard\n    environments: { dev: https://invented.example.test }\n',
  });
  const { code, stderr } = await invoke(['inspect', '--site', 'invented', '--json'], directory);
  assert.equal(code, 0, stderr);
});

// @test-kind contract: serve without --port uses the catalogue site's mirage.port, as the lifecycle commands do (docs/cli.md)
test("CLI: catalogue serve without --port listens on the site's mirage.port", async (t) => {
  const directory = await fixture(t, {
    'portal/web-pages/home/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/web-pages/home/Home.webpage.copy.html': '<h1>Local home</h1>',
    // Port 0 (any free port) tells the configured port from the 8787 default without needing a fixed free port.
    'paqvilo.config.yml':
      'sourceRoot: .\nsites:\n  local:\n    source: portal\n    environments: { local: http://127.0.0.1:8787 }\n    mirage:\n      port: 0\n',
  });
  const { child, completion, output, started } = await startServe(t, directory, [
    '--config',
    path.join(directory, 'paqvilo.config.yml'),
    '--site',
    'local',
    '--state',
    'state.json',
    '--no-watch',
    '--json',
  ]);
  assert.notEqual(new URL(started.url).port, '8787');
  assert.equal((await fetch(started.url)).status, 200);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
});

// @test-kind contract: a Power Pages serve report names the organization API as a standalone one does, so a client (Power Platform ToolBox) can read its origin and authority from the startup JSON
test('CLI: a Power Pages serve report carries the Dataverse API origin and authority', async (t) => {
  const directory = await fixture(t, {
    'portal/web-pages/home/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'paqvilo.config.yml':
      'sourceRoot: .\nsites:\n  local:\n    source: portal\n    environments: { local: http://127.0.0.1:8787 }\n    mirage:\n      port: 0\n      dataverse: { enabled: true, port: 0, tls: false, tds: { enabled: false } }\n',
  });
  const { child, completion, output, started } = await startServe(t, directory, [
    '--config',
    path.join(directory, 'paqvilo.config.yml'),
    '--site',
    'local',
    '--state',
    'state.json',
    '--no-watch',
    '--json',
  ]);
  assert.match(started.dataverse.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(started.dataverse.authority, `${started.dataverse.origin}/${started.dataverse.tenantId}`);
  assert.equal(started.dataverse.managedIdentity.header, null, 'the once-shown identity header stays hidden');
  const discovery = await fetch(`${started.dataverse.authority}/v2.0/.well-known/openid-configuration`);
  assert.equal(discovery.status, 200);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
});

// @test-kind contract: docs/configuration.md path rules: a relative --state names a file from the working directory, while discovery of a standalone --project lives under that project's own directory
test('CLI: serve --project resolves --state from the working directory and discovery from the project directory', async (t) => {
  const directory = await fixture(t, {
    '.paqvilo/mirage/invented.project.yml':
      'version: 2\nruntime:\n  kind: dataverse-api\ndataverse:\n  enabled: true\n  port: 0\n  tls: false\n',
  });
  const { child, completion, output, started } = await startServe(t, directory, [
    '--project',
    path.join('.paqvilo', 'mirage', 'invented.project.yml'),
    '--port',
    '0',
    '--state',
    path.join('local', 'state.json'),
    '--no-watch',
  ]);
  assert.equal(
    started.discovery,
    path.join(directory, '.paqvilo', 'mirage', '.paqvilo', 'simulator', `session-${started.pid}.json`),
  );
  await fs.stat(started.discovery);
  child.stdin.end('stop\n');
  const { code, error } = await within(
    completion,
    HANG_GUARD_MS,
    () => `CLI did not stop. stdout: ${output.stdout}\nstderr: ${output.stderr}`,
  );
  if (error) throw error;
  assert.equal(code, 0, output.stderr);
  // The state file is where the invocation named it, not under the project file's directory.
  await fs.stat(path.join(directory, 'local', 'state.json'));
  await assert.rejects(fs.stat(path.join(directory, '.paqvilo', 'mirage', 'local')), { code: 'ENOENT' });
});

// @test-kind contract: serve --project with --config --site (as lense start --project passes them) applies the catalogue site's persona settings to every project portal
test('CLI: serve --project with --config --site applies the catalogue site persona settings', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n',
    'portal/Home.webpage.copy.html': '<h1>Local home</h1>',
    'project.json': JSON.stringify({ version: 1, portals: [{ id: 'main', path: './portal' }], solutions: [] }),
    'paqvilo.config.yml':
      'sourceRoot: .\nsites:\n  lab:\n    source: portal\n    defaultEnv: local\n    environments:\n      local: http://127.0.0.1:1\n    mirage:\n      personaContexts: { maxInstances: 2 }\n',
  });
  const { child, completion, started } = await startServe(t, directory, [
    '--project',
    path.join(directory, 'project.json'),
    '--config',
    path.join(directory, 'paqvilo.config.yml'),
    '--site',
    'lab',
    '--port',
    '0',
    '--no-watch',
  ]);
  const runtimes = await (await fetch(`${started.portals[0].url}/__sim/api/persona-runtimes`)).json();
  assert.equal(runtimes.maxInstances, 2);
  child.stdin.end('stop\n');
  await within(completion, HANG_GUARD_MS, () => 'CLI did not stop.');
});

// @test-kind contract: capture reports count one composition, including its refusal before reading a page.
test('CLI: snippet composition counts the applied pair or its refusal and preserves the profile', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
    'portal/Parent.contentsnippet.yml': 'adx_contentsnippetid: parent\nadx_name: Parent',
    'portal/Parent.contentsnippet.value.html': '<div class="empty"><p>Use filters</p></div>',
    'portal/Child.contentsnippet.yml': 'adx_contentsnippetid: child\nadx_name: Child',
    'portal/Child.contentsnippet.value.html':
      '<button id="create" style="display:none;" title="Create">Create</button>',
  });
  const { LiveBridge } = await import('../lib/live.mjs');
  t.mock.method(LiveBridge.prototype, 'connect', async function () {
    this.context = {};
    return this.status();
  });
  const read = t.mock.method(LiveBridge.prototype, 'request', async (url, { method }) => {
    assert.equal(url, '/');
    assert.equal(method, 'GET');
    return {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<html><body><div class="empty"><p>Use filters</p><button id="create" title="Create">Create</button></div></body></html>',
    };
  });
  const args = [
    'capture-snippet-composition',
    '--source',
    'portal',
    '--state',
    'capture.json',
    '--origin',
    'https://portal.invalid',
    '--cdp',
    'http://127.0.0.1:1',
    '--parent-snippet',
    'Parent',
    '--child-snippet',
  ];
  const saved = await invoke([...args, 'Child'], directory);
  assert.equal(saved.code, 0, saved.stdout + saved.stderr);
  const report = JSON.parse(saved.stdout);
  assert.equal(report.applied, true);
  assert.equal(report.profile.childName, 'Child');
  const profiles = async () =>
    (await readStateFile(path.join(directory, 'capture.json'))).simulator.shellProfile.snippetCompositions;
  assert.deepEqual(await profiles(), [report.profile]);
  const refused = await invoke([...args, 'Missing'], directory);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stdout, /SnippetCompositionInvalid/);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(await profiles(), [report.profile]);
  assert.deepEqual(
    [report.counts, JSON.parse(refused.stdout).counts],
    [
      { captured: 1, failures: 0 },
      { captured: 0, failures: 1 },
    ],
  );
  assert.deepEqual(
    [report, JSON.parse(refused.stdout)].map(({ schemaVersion, ok }) => [schemaVersion, ok]),
    [
      [1, true],
      [1, false],
    ],
  );
});

// @test-kind contract: docs/cli.md (output and exit status): a stylesheet capture prints the envelope with its counts, for a saved and a refused capture.
test('CLI: a stylesheet capture prints the envelope, whether it was saved or refused', async (t) => {
  const directory = await fixture(t, {
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
    'portal/web-files/theme.webfile.yml':
      'adx_webfileid: theme\nadx_name: theme.css\nadx_partialurl: theme.css\nadx_parentpageid: home\nfilename: theme.css\nmimetype: text/css',
    'portal/web-files/theme.css': 'body{color:navy}',
  });
  const { LiveBridge } = await import('../lib/live.mjs');
  t.mock.method(LiveBridge.prototype, 'connect', async function () {
    this.context = {};
    return this.status();
  });
  t.mock.method(LiveBridge.prototype, 'request', async () => ({
    status: 200,
    headers: { 'content-type': 'text/css' },
    body: Buffer.from('body{color:#666}'),
  }));
  const args = ['capture-stylesheets', '--source', 'portal', '--state', 'capture.json'];
  const live = ['--origin', 'https://portal.invalid', '--cdp', 'http://127.0.0.1:1', '--stylesheet', '/theme.css'];
  for (const [more, code] of [
    [[], 0],
    [['--stylesheet', '/unmapped.css'], 1],
  ]) {
    const result = await invoke([...args, ...live, ...more], directory);
    assert.equal(result.code, code, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.schemaVersion, report.ok, report.applied], [1, code === 0, code === 0]);
    assert.equal(report.counts.failures, code);
  }
});
