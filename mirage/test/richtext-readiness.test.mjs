// @test-kind contract: Paqvilo chooses between its compatibility rich text editor and a captured native editor from capture completeness and the readiness profile, and honours the style-only opt-out
import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeRichTextReady } from '../lib/richtext-readiness.mjs';
import { captureThroughRuntime } from '../capture-shell.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AssetCache } from '../lib/asset-cache.mjs';
import { createSimulator } from '../server.mjs';
import { renderComponent } from '../lib/platform.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const base = '/webresources/msdyn_/RichTextEditorControl/libs/ckeditor_latest/';
const origin = 'https://invented.invalid';
const manifest = (paths) => ({ assets: paths.map((path) => ({ path, origin })) });
test('partial CKEditor capture selects compatibility; qualified or language-complete captures select native', () => {
  const core = base + 'ckeditor.js',
    lang = base + 'lang/editor-language-resources.js';
  assert.equal(nativeRichTextReady(manifest([core]), {}, origin), false);
  assert.equal(nativeRichTextReady(manifest([core, lang]), {}, origin), true);
  assert.equal(
    nativeRichTextReady(manifest([core]), { richTextReadiness: { nativeReady: true, origin } }, origin),
    true,
  );
  assert.equal(
    nativeRichTextReady(manifest([core, lang]), { richTextReadiness: { nativeReady: false, origin } }, origin),
    false,
  );
  assert.equal(nativeRichTextReady(manifest([core, lang]), {}, 'https://other.invalid'), false);
});
test('a capture with every editor file shows the real editor although no hosted control was seen', () => {
  const manifest = { assets: [{ origin, path: base + 'ckeditor.js' }] };
  const readiness = { nativeReady: false, editorReady: true, origin };
  assert.equal(nativeRichTextReady(manifest, { richTextReadiness: readiness }, origin), true);
  assert.equal(nativeRichTextReady({ assets: [] }, { richTextReadiness: readiness }, origin), false);
  assert.equal(
    nativeRichTextReady(manifest, { richTextReadiness: { ...readiness, editorReady: false } }, origin),
    false,
  );
});
test('style-only capture passes the opt-out through the runtime and disconnects', async () => {
  const calls = [],
    client = {
      liveConnect: async () => calls.push('connect'),
      captureShell: async (path, options) => {
        assert.equal(path, '/');
        assert.equal(options.richText, false);
        calls.push('capture');
        return { applied: true };
      },
      liveDisconnect: async () => calls.push('disconnect'),
    };
  await captureThroughRuntime(client, 'http://127.0.0.1:9222', '/', { richText: false });
  assert.deepEqual(calls, ['connect', 'capture', 'disconnect']);
});
test('compatibility mode excludes an incomplete captured managed RTE definition', async () => {
  const control = 'MscrmControls.RichTextEditor.RichTextEditorControl';
  const managedControls = { [control]: { manifest: { incomplete: true } } };
  const html = await renderComponent(
    'entityform',
    'form',
    {},
    {
      // The editor renders with code component metadata only (formRichTextField).
      portal: {
        forms: [{ id: 'form', metadata: {} }],
        records: [
          {
            kind: 'basicformmetadata',
            adx_entityform: 'form',
            adx_type: 100000000,
            adx_attributelogicalname: 'text',
            adx_controlstyle: 756150001,
          },
        ],
      },
      store: { resolveMapping: () => ({ entitySet: 'samples', idColumn: 'sampleid', relationships: {} }) },
      schemas: {
        form: { entity: 'sample', fields: [{ name: 'text', type: 'textarea', richText: { name: control } }] },
      },
      managedControls,
      richTextCompatibility: true,
    },
  );
  assert.match(html, /data-sim-richtext-editor/);
  assert.doesNotMatch(html, /data-pcf-control=/);
  assert.match(html, /"compatibility":true/);
  assert.ok(managedControls[control], 'caller-owned captured definitions stay intact');
});
test('a runtime renders compatibility for a cached core alone and native when its language resource is captured', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-rte-readiness-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: site\nadx_name: RTE fixture');
  await fs.writeFile(path.join(root, 'Home.webpage.yml'), 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\n');
  await fs.writeFile(path.join(root, 'Home.webpage.copy.html'), '{% entityform name: "form" %}');
  await fs.writeFile(
    path.join(root, 'Form.basicform.yml'),
    'adx_entityformid: form\nadx_name: form\nadx_entityname: sample\nadx_mode: 100000000',
  );
  // The editor renders with code component metadata only (formRichTextField).
  await fs.writeFile(
    path.join(root, 'Form.basicformmetadata.yml'),
    'adx_entityformmetadataid: form-editor\nadx_entityform: form\nadx_type: 100000000\nadx_attributelogicalname: text\nadx_controlstyle: 756150001',
  );
  const stateFile = path.join(root, 'state.json'),
    cache = await new AssetCache({ directory: path.join(root, 'assets'), origin }).init();
  const bridge = {
    origin,
    request: async () => ({
      status: 200,
      headers: { 'content-type': 'application/javascript' },
      body: Buffer.from('/* invented editor resource */'),
    }),
  };
  const initial = {
    settings: { permissionMode: 'permissive' },
    mappings: { sample: { idColumn: 'sampleid' } },
    tables: { sample: [] },
    simulator: {
      mode: 'local',
      pageMode: 'local',
      live: { origin },
      componentSchemas: {
        form: {
          entity: 'sample',
          fields: [
            {
              name: 'text',
              type: 'textarea',
              richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' },
            },
          ],
        },
      },
    },
  };
  await cache.capture([base + 'ckeditor.js'], bridge);
  let app = ownedClose(t, await createSimulator({ sourceDir: root, stateFile, origin, initial, watch: false }));
  assert.match(await fetch(app.url).then((response) => response.text()), /"compatibility":true/);
  await app.close();
  await cache.capture([base + 'lang/editor-language-resources.js'], bridge);
  app = ownedClose(t, await createSimulator({ sourceDir: root, stateFile, origin, initial, watch: false }));
  assert.match(await fetch(app.url).then((response) => response.text()), /"compatibility":false/);
});

test('a same-origin native editor observation preserves a CRM font 404 over an earlier cache entry', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-rte-native-font-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: site\nadx_name: RTE fixture');
  const font = '/uclient/resources/styles/CRMMDL2.woff';
  const cache = await new AssetCache({ directory: path.join(root, 'assets'), origin }).init();
  const report = await cache.capture([font], {
    origin,
    request: async () => ({ status: 200, headers: { 'content-type': 'font/woff' }, body: Buffer.from('cached font') }),
  });
  assert.equal(report.captured.length, 1);

  for (const [capturedOrigin, status] of [
    ['https://other.invalid', 200],
    [origin, 404],
  ]) {
    const app = ownedClose(
      t,
      await createSimulator({
        sourceDir: root,
        stateFile: path.join(root, `${status}.json`),
        origin,
        watch: false,
        initial: {
          simulator: {
            mode: 'local',
            pageMode: 'local',
            live: { origin },
            shellProfile: {
              richTextReadiness: { nativeReady: true, origin: capturedOrigin, nativeMissingCrmIconFont: true },
            },
          },
        },
      }),
    );
    const response = await fetch(app.url + font);
    assert.equal(response.status, status);
    assert.equal(await response.text(), status === 200 ? 'cached font' : '');
    await app.close();
  }
});

test('only an exact qualified captured framework resource takes precedence over its local stand-in', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-rte-framework-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: site\nadx_name: RTE fixture');
  const managedPath = '/resource/powerappsportal/dist/pcf.bundle-111.js';
  const otherPath = '/resource/powerappsportal/dist/pcf.bundle-222.js';
  const telemetryPath = '/resource/powerappsportal/dist/client-telemetry.bundle-111.js';
  const cache = await new AssetCache({ directory: path.join(root, 'assets'), origin }).init();
  const report = await cache.capture([base + 'ckeditor.js', managedPath, otherPath, telemetryPath], {
    origin,
    request: async () => ({
      status: 200,
      headers: { 'content-type': 'application/javascript' },
      body: Buffer.from('/* captured */'),
    }),
  });
  assert.equal(report.captured.length, 4);
  const digest = report.captured.find((entry) => entry.path === managedPath).sha256;
  for (const [capturedOrigin, richTextCompatibility, verified] of [
    [origin, false, true],
    ['https://other.invalid', false, false],
    [origin, true, false],
  ]) {
    const app = ownedClose(
      t,
      await createSimulator({
        sourceDir: root,
        stateFile: path.join(root, `profile-${new URL(capturedOrigin).hostname}-${richTextCompatibility}.json`),
        origin,
        watch: false,
        richTextCompatibility,
        initial: {
          simulator: {
            mode: 'local',
            pageMode: 'local',
            live: { origin },
            shellProfile: {
              richTextReadiness: { nativeReady: true, origin: capturedOrigin },
              managedControls: { example: { scripts: [managedPath, telemetryPath] } },
            },
          },
        },
      }),
    );
    const response = await fetch(app.url + managedPath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-sim-asset-sha256'), verified ? digest : null);
    assert.equal((await response.text()).includes('/* captured */'), verified);
    for (const [asset, provider] of [
      [otherPath, 'local-platform-partial'],
      [telemetryPath, 'local-platform-equivalent'],
    ]) {
      const local = await fetch(app.url + asset);
      assert.equal(local.headers.get('x-sim-resource-provider'), provider);
      assert.equal(local.headers.get('x-sim-asset-sha256'), null);
    }
    await app.close();
  }
});
