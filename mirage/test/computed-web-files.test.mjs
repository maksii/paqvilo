// @test-kind contract: a pages profile holds the bytes of a web file itself (filecontent as text or base64), and every reader of web files takes them as it takes a file (mirage/docs/deployment-profiles.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { importPortal } from '../lib/importer.mjs';
import { preflight } from '../lib/preflight.mjs';
import { capturePortalShell } from '../lib/shell-capture.mjs';
import { bootstrapReport, resolveReportInputs } from '../bootstrap-report.mjs';
import { AssetCache } from '../lib/asset-cache.mjs';
import { captureObservedStylesheets, resolveObservedStylesheet } from '../lib/observed-stylesheets.mjs';
import { captureRichTextConfiguration, richTextConfigurationStatus } from '../lib/richtext-config.mjs';
import { buildPortalSourceIndex, sourceEditorTarget } from '../lib/portal-source-index.mjs';
import { discoverSourceDependencies } from '../lib/source-dependencies.mjs';
import { resolveDeploymentProfiles } from '../lib/deployment-profiles.mjs';
import { createSourceInspector } from '../../lense/source-inspection.mjs';
import { profileFixture } from './fixtures/deployment-profiles.mjs';

// Patches the script of the export, and adds files that the export does not have.
const OVERLAY = `import fs from 'node:fs/promises';
const file = (id, name, filecontent) =>
  ({ adx_webfileid: id, adx_name: name, adx_partialurl: name, adx_parentpageid: 'home', filecontent });
export default async ({ portal }) => {
  const app = portal.webFiles.find((item) => item.url === '/app.js');
  const source = await fs.readFile(app.file, 'utf8');
  return {
    adx_webfile: [
      { adx_webfileid: app.id, filecontent: { text: source.replace('live', 'local') } },
      file('theme', 'theme.css', { text: '.contoso { color: teal }' }),
      file('dot', 'dot.gif', { base64: 'R0lGODlhAQABAAAAACw=' }),
      file('none', 'none.txt', { text: '' }),
      { ...file('print', 'print.css', { text: '.print {}' }), adx_name: 'Print 1.5' },
    ],
  };
};
`;

async function site(t, { text = OVERLAY, module = 'support/overlay.mjs' } = {}) {
  const fixture = await profileFixture(t);
  const write = async (name, content) => {
    const file = path.join(fixture.root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    return file;
  };
  await write(
    'portal/web-files/app.js.webfile.yml',
    'adx_webfileid: app\nadx_name: app.js\nadx_partialurl: app.js\nadx_parentpageid: home\nfilename: app.js',
  );
  await write('portal/web-files/app.js', "jQuery('body').data('mode', 'live 1');");
  await write(
    'portal/web-templates/Main.webtemplate.source.html',
    '<html><head><link rel="stylesheet" href="/theme.css"></head><body><script src="/app.js"></script></body></html>',
  );
  const file = await write(module, text);
  const deploymentProfiles = { default: 'dev', profiles: { dev: { pages: module } } };
  const start = async (options = {}) => {
    const app = await createSimulator({
      sourceDir: fixture.sourceDir,
      projectRoot: fixture.root,
      deploymentProfiles,
      stateFile: path.join(fixture.root, 'state.json'),
      port: 0,
      watch: false,
      ...options,
    });
    fixture.onCleanup(() => app.close());
    return app;
  };
  const load = () =>
    importPortal(fixture.sourceDir, { deploymentProfile: 'dev', deploymentProfileFile: file, lcid: 1033 });
  return { ...fixture, write, file, start, load, deploymentProfiles };
}

const status = async (app) => (await fetch(app.url + '/_sim/api/status')).json();
const filesBelow = async (root) => (await fs.readdir(root, { recursive: true })).toSorted();

test('a pages module returns the bytes of a web file, and a source edit changes them and the fingerprint', async (t) => {
  const { sourceDir, root, write, start } = await site(t);
  const before = [await filesBelow(sourceDir), await filesBelow(path.join(root, 'support'))];
  const app = await start();
  const script = await fetch(app.url + '/app.js');
  assert.match(script.headers.get('content-type'), /javascript/);
  assert.equal(await script.text(), "jQuery('body').data('mode', 'local 1');", 'the bytes and nothing else');
  const theme = await fetch(app.url + '/theme.css');
  assert.match(theme.headers.get('content-type'), /^text\/css/);
  assert.equal(await theme.text(), '.contoso { color: teal }');
  assert.equal(theme.headers.get('last-modified'), null, 'computed bytes have no file that tells their date');
  const dot = await fetch(app.url + '/dot.gif');
  assert.match(dot.headers.get('content-type'), /^image\/gif/);
  assert.equal(Buffer.from(await dot.arrayBuffer()).toString('base64'), 'R0lGODlhAQABAAAAACw=');
  const print = await fetch(app.url + '/print.css');
  assert.match(print.headers.get('content-type'), /^text\/css/, 'the display name does not tell the type');
  const none = await fetch(app.url + '/none.txt');
  assert.deepEqual([none.status, await none.text()], [200, '']);

  const first = await status(app);
  await write('portal/web-files/app.js', "jQuery('body').data('mode', 'live 2');");
  await app.reload();
  assert.equal(await (await fetch(app.url + '/app.js')).text(), "jQuery('body').data('mode', 'local 2');");
  assert.notEqual((await status(app)).sourceFingerprint, first.sourceFingerprint);
  assert.deepEqual(
    [await filesBelow(sourceDir), await filesBelow(path.join(root, 'support'))],
    before,
    'nothing is written to disk',
  );
});

test('the fingerprint follows the computed bytes, also when only they changed', async (t) => {
  const { start } = await site(t, {
    text: `globalThis.computedBytes ??= 'one';
export default () => ({ adx_webfile: [{ adx_webfileid: 'app', filecontent: { text: globalThis.computedBytes } }] });`,
  });
  t.after(() => delete globalThis.computedBytes);
  const app = await start();
  const first = await status(app);
  await app.reload();
  assert.equal((await status(app)).sourceFingerprint, first.sourceFingerprint);
  globalThis.computedBytes = 'two';
  await app.reload();
  assert.notEqual((await status(app)).sourceFingerprint, first.sourceFingerprint);
  assert.equal(await (await fetch(app.url + '/app.js')).text(), 'two');
});

test('a saved source file reaches the browser through the module while the runtime watches', async (t) => {
  const { write, start, onCleanup } = await site(t);
  const app = await start({ watch: true });
  const events = await fetch(app.url + '/__sim/events');
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  onCleanup(() => reader.cancel().catch(() => {}));
  await reader.read();
  await write('portal/web-files/app.js', "jQuery('body').data('mode', 'live 2');");
  let text = '';
  while (!text.includes('local 2')) {
    await reader.read();
    text = await (await fetch(app.url + '/app.js')).text();
  }
  assert.equal(text, "jQuery('body').data('mode', 'local 2');");
});

test('JSON and YAML profiles take the same content, and a later file replaces it', async (t) => {
  const { sourceDir, write } = await site(t);
  const json = await write(
    'support/files.json',
    JSON.stringify({ adx_webfile: [{ adx_webfileid: 'app', filecontent: { text: 'one' } }] }),
  );
  const yaml = await write(
    'support/files.yml',
    'adx_webfile:\n- adx_webfileid: app\n  filecontent:\n    text: |\n      two\n',
  );
  await write('support/three.js', 'three');
  const last = await write(
    'support/path.json',
    JSON.stringify({ adx_webfile: [{ adx_webfileid: 'app', filecontent: 'three.js' }] }),
  );
  const app = async (...files) => {
    const portal = await importPortal(sourceDir, { deploymentProfile: 'dev', deploymentProfileFile: files });
    return portal.webFiles.find((item) => item.url === '/app.js');
  };
  assert.equal(String((await app(json)).content), 'one');
  const second = await app(json, yaml);
  assert.deepEqual([String(second.content), second.file, second.contentSource], ['two\n', null, yaml]);
  const third = await app(json, yaml, last);
  assert.deepEqual([third.content, path.basename(third.file)], [undefined, 'three.js']);
  assert.doesNotMatch(JSON.stringify(second.metadata._profileFields), /two/, 'the metadata does not repeat the bytes');
});

test('any other filecontent is refused, and so is a path outside the folder', async (t) => {
  const { root, write, load } = await site(t, {
    text: `import fs from 'node:fs';
export default () => ({ adx_webfile: [JSON.parse(fs.readFileSync(new URL('./patch.json', import.meta.url), 'utf8'))] });`,
  });
  await fs.writeFile(path.join(root, 'outside.js'), 'outside');
  for (const [value, message] of [
    [{}, /must be a file path, \{ text/],
    [{ text: 1 }, /must be a file path, \{ text/],
    [{ text: 'a', base64: 'YQ==' }, /must be a file path, \{ text/],
    [{ base64: 'not base64!' }, /valid base64/],
    [['a'], /must be a file path, \{ text/],
    [1, /needs a module profile and a file path/],
    ['../outside.js', /not a file below the profile's folder/],
  ]) {
    const patch = { adx_webfileid: 'app', filecontent: value };
    await write('support/patch.json', JSON.stringify(patch));
    await assert.rejects(load(), message, JSON.stringify(value));
  }
});

test('inspection, preflight and the source index read the computed bytes', async (t) => {
  const { sourceDir, root, solutionRoots, file, load, deploymentProfiles } = await site(t);
  const config = resolveDeploymentProfiles(deploymentProfiles, root);
  const { report } = await createSourceInspector({ sourceDir, mirageConfig: { deploymentProfiles: config } }).inspect(
    '/',
  );
  assert.deepEqual(
    report.assets.map((row) => [row.url, row.kind, row.sourceFile]),
    [
      ['/app.js', 'script', file],
      ['/theme.css', 'stylesheet', file],
    ],
  );
  const { diagnostics = [] } = await preflight({ sourceDir, projectRoot: root, solutionRoots, deploymentProfiles });
  assert.doesNotMatch(JSON.stringify(diagnostics), /webfile-missing/);

  const portal = await load();
  assert.equal(
    portal.diagnostics.some((item) => item.code === 'webfile-missing'),
    false,
  );
  const index = buildPortalSourceIndex({ portal });
  const source = index.sources.values().find((item) => item.url === '/app.js');
  assert.equal(source.text, "jQuery('body').data('mode', 'local 1');");
  assert.equal(sourceEditorTarget(source), null, 'the module holds no text to edit for it');
  assert.equal((await discoverSourceDependencies(portal)).jquery, true);
});

test('the size limits of files apply to computed bytes', async (t) => {
  const { sourceDir, root, file, load, deploymentProfiles } = await site(t);
  const mirageConfig = { deploymentProfiles: resolveDeploymentProfiles(deploymentProfiles, root) };
  // The table that the script asks for is in the report, and the script is in the index, only when they read it.
  const read = async (padding) => {
    const text = `'fetch("/_api/x_items");' + ' '.repeat(${padding})`;
    await fs.writeFile(
      file,
      `export default () => ({ adx_webfile: [{ adx_webfileid: 'app', filecontent: { text: ${text} } }] });`,
    );
    const { report } = await createSourceInspector({ sourceDir, mirageConfig }).inspect('/');
    const index = buildPortalSourceIndex({ portal: await load() });
    return [/x_items/.test(JSON.stringify(report)), index.sources.values().some((item) => item.url === '/app.js')];
  };
  assert.deepEqual(await read(0), [true, true]);
  assert.deepEqual(await read(2 * 1024 * 1024), [false, true], 'inspection reads 1 MiB at most');
  assert.deepEqual(await read(9 * 1024 * 1024), [false, false], 'the index reads 8 MiB at most');
});

test('page inspection reads a file that a profile supplies from a folder outside the export', async (t) => {
  const { sourceDir, root, write, deploymentProfiles } = await site(t, {
    text: `export default () => ({ adx_webfile: [{ adx_webfileid: 'app', filecontent: 'build/app.js' }] });`,
  });
  const built = await write('support/build/app.js', 'fetch("/_api/x_items");');
  const mirageConfig = { deploymentProfiles: resolveDeploymentProfiles(deploymentProfiles, root) };
  const { report } = await createSourceInspector({ sourceDir, mirageConfig }).inspect('/');
  assert.equal(report.assets.find((row) => row.url === '/app.js').sourceFile, built);
  assert.match(JSON.stringify(report), /x_items/);
});

test('observations bind to bytes from a profile: computed, and in a file of the profile folder', async (t) => {
  const { root, sourceDir, write } = await site(t);
  const origin = 'https://portal.example.test';
  const cache = await new AssetCache({ directory: path.join(root, 'assets'), origin }).init();
  const answers = {
    '/theme.css': ['text/css', '.live {}'],
    rich: ['application/json', '{"defaultSupportedProps":{}}'],
  };
  const live = {
    origin,
    context: {},
    request: async (url) => {
      const [type, body] = answers[url] ?? answers.rich;
      return { status: 200, headers: { 'content-type': type }, body: Buffer.from(body) };
    },
  };
  const rich = '{"defaultSupportedProps":{"height":200}}';
  await write('support/theme.css', '.contoso {}');
  await write('support/rich.js', rich);
  const support = path.join(root, 'support');
  for (const [theme, editor] of [
    [
      { content: Buffer.from('.contoso {}'), fileName: 'theme.css' },
      { content: Buffer.from(rich), fileName: 'rich.js' },
    ],
    [
      { file: path.join(support, 'theme.css'), root: support },
      { file: path.join(support, 'rich.js'), root: support },
    ],
  ]) {
    const stylesheet = { url: '/theme.css', ...theme },
      resource = { url: '/rich.js', name: 'rich.js', ...editor };
    const portal = { sourceDir, webFiles: [stylesheet, resource] };
    const observed = await captureObservedStylesheets(cache, live, { portal, paths: ['/theme.css'] });
    assert.deepEqual(observed.failures, []);
    const active = await resolveObservedStylesheet(portal, stylesheet, observed.baselines, { cache, origin });
    assert.deepEqual([active.state, String(active.body)], ['observed', '.live {}']);
    const { baseline } = await captureRichTextConfiguration(cache, live, { portal, resource, configUrl: '/rich.js' });
    assert.deepEqual(
      richTextConfigurationStatus(portal, [baseline], origin).map((item) => item.status),
      ['eligible'],
    );
  }
  // A file that leaves its folder is still refused.
  const portal = { sourceDir, webFiles: [{ url: '/theme.css', file: path.join(support, 'theme.css') }] };
  const escaped = await captureObservedStylesheets(cache, live, { portal, paths: ['/theme.css'] });
  assert.equal(escaped.failures[0].code, 'OBSERVED_STYLESHEET_SOURCE_ESCAPE');
});

test('the bootstrap report and a shell capture read the computed bytes', async (t) => {
  const { root, sourceDir, load, write } = await site(t, {
    text: `const file = (id, name, text) =>
  ({ adx_webfileid: id, adx_name: name, adx_partialurl: name, adx_parentpageid: 'home', filecontent: { text } });
export default () => ({ adx_webfile: [file('api', 'api.js', 'fetch("/_api/x_items")'), file('theme', 'theme.css', '.contoso {}')] });`,
  });
  await write(
    'mirage.project.yml',
    JSON.stringify({
      version: 2,
      portals: [{ id: 'main', sourceDir }],
      deploymentProfiles: { default: 'dev', profiles: { dev: { pages: './support/overlay.mjs' } } },
    }),
  );
  const inputs = await resolveReportInputs({ project: path.join(root, 'mirage.project.yml') });
  const { apiOracle } = await bootstrapReport(inputs, { noCache: true });
  assert.deepEqual(
    apiOracle.map((row) => row.entitySet),
    ['x_items'],
  );

  const origin = 'https://portal.example.test',
    requests = [];
  const html =
    '<html><head><link rel="stylesheet" href="/theme.css"></head><body><script src="/api.js"></script></body></html>';
  const live = {
    origin,
    context: {},
    request: async (url) => {
      requests.push(url);
      return { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(html) };
    },
  };
  const cache = await new AssetCache({ directory: path.join(root, 'shell'), origin }).init();
  await capturePortalShell(cache, live, { path: '/', portal: await load() });
  assert.deepEqual(requests, ['/'], 'the local bytes win over the deployed file');
});
