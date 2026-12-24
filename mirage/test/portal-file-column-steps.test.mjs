// Invented schema and loopback fixture: PUT and DELETE /_api/<set>(<id>)/<file or image column> on a table with synchronous
// Update steps: filtered on the column and, for an image, without a filter. The pack's handlers record the Target and refuse
// the request when the test asks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { assemblyXml, pluginId, stepXml, packSiteSimulator } from './plugin-fixture.mjs';

const CONTACT = 'c0b00000-0000-4000-8000-0000000000b1';
const WIDGET = 'f1000000-0000-4000-8000-0000000000b1';
const STEPS = Symbol.for('paqvilo.test.portal-file-column-steps');
const REFUSED = 'Contoso takes no such file';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const OTHER = Buffer.concat([PNG, Buffer.from([0])]);
// A step without a filter has the number of its stage and 100.
const unfiltered = (number) => number > 100;

async function site(t, { stages = [10, 20, 40], column = 'x_file' } = {}) {
  const seen = [];
  const refusal = { stage: null };
  globalThis[STEPS] = ({ stage, target, reject }) => {
    const parent = app.store.pluginMainOperation?.context.values.MessageName;
    const image = Object.fromEntries(Object.entries(target).filter(([name]) => name.startsWith('x_photo')));
    seen.push(column === 'x_file' ? [stage, target.x_file, parent] : [stage, image, parent]);
    if (stage === refusal.stage) reject(REFUSED);
  };
  t.after(() => delete globalThis[STEPS]);
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'portal-file-steps-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const setting = (name, value) => `adx_sitesettingid: ${name}\nadx_name: Webapi/x_widget/${name}\nadx_value: ${value}`;
  const step = (number) =>
    stepXml(number, {
      message: 'Update',
      entity: 'x_widget',
      stage: number % 100,
      ...(unfiltered(number) ? {} : { attributes: column }),
    });
  const handler = (stage) =>
    `'${pluginId(stage)}': (context) => globalThis[Symbol.for('paqvilo.test.portal-file-column-steps')]({ stage: ${stage}, target: context.target, reject: context.reject })`;
  const files = {
    'portal/website.yml': 'adx_websiteid: invented-site\nadx_name: Invented widgets',
    'portal/Editor.webrole.yml': 'adx_webroleid: editor-role\nadx_name: Editor',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented widgets</p>',
    'portal/Webapi-enabled.sitesetting.yml': setting('enabled', 'true'),
    'portal/Webapi-fields.sitesetting.yml': setting('fields', `x_widgetid,x_title,${column}`),
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedPlugins</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    ...Object.fromEntries(
      stages.map((stage) => [`solution/SdkMessageProcessingSteps/${pluginId(stage)}.xml`, step(stage)]),
    ),
    'pack.mjs': `export default {
  id: 'invented-portal-file-steps',
  name: 'Invented portal file steps',
  description: 'Owned pluginSteps handler fixture',
  matches: () => true,
  presets: () => ({}),
  pluginSteps: { ${stages.map(handler).join(', ')} },
};
`,
  };
  const app = await packSiteSimulator(dir, files, 'invented-portal-file-steps', {
    initial: {
      version: 1,
      mappings: {
        x_widget: {
          entitySet: 'x_widgets',
          idColumn: 'x_widgetid',
          nameColumn: 'x_title',
          fields: {
            x_title: { dataverseType: 'nvarchar' },
            x_file: { dataverseType: 'file' },
            x_photo: { dataverseType: 'image' },
          },
        },
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
      },
      tables: {
        x_widget: [{ x_widgetid: WIDGET, x_title: 'Widget' }],
        contact: [{ contactid: CONTACT, fullname: 'Ada Invented' }],
      },
      plugins: [],
      permissions: [
        { id: 'widgets', entity: 'x_widget', scope: 'global', operations: ['read', 'update'], roles: ['Editor'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: {}, endpoints: [] },
    },
  });
  ownedFixture(t).add(() => app.close());
  const headers = {
    ...signInHeaders(app, CONTACT, { roles: ['Editor'] }),
    __RequestVerificationToken: app.csrf,
    'content-type': 'application/octet-stream',
  };
  const send = async (method, name, body = name && `bytes of ${name}`) => {
    seen.length = 0;
    const response = await fetch(`${app.url}/_api/x_widgets(${WIDGET})/${column}`, {
      method,
      headers: { ...headers, ...(name ? { 'x-ms-file-name': name } : {}) },
      ...(body ? { body } : {}),
    });
    return [response.status, await response.text()];
  };
  const read = async () => {
    const response = await fetch(`${app.url}/_api/x_widgets(${WIDGET})/${column}/$value`, { headers });
    return response.status === 200 ? response.text() : null;
  };
  const row = () => structuredClone(app.store.tableRows('x_widget')[0]);
  const findings = async () => (await (await fetch(`${app.url}/_sim/api/diagnostics`)).json()).diagnostics;
  return { send, read, row, seen, refusal, findings, store: app.store };
}
const ANSWER = '{"error":{"code":"9004010D","message":"Common Data Service error occurred.","cdscode":"0x80040265"}}';

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, as a signed-in contact with a Global table permission: a step at PreOperation refuses a PUT on an empty column and over a file with this code, message and cdscode, without the text of the step, and the old file stays
test('a step at PreOperation refuses a file that the portal uploads', async (t) => {
  const { send, read, row, refusal, findings } = await site(t);
  refusal.stage = 20;
  const empty = row();
  assert.deepEqual(await send('PUT', 'first.txt'), [400, ANSWER]);
  assert.deepEqual([row(), await read()], [empty, null]);

  refusal.stage = null;
  assert.deepEqual(await send('PUT', 'first.txt'), [204, '']);
  const held = row();
  assert.equal(held.x_file_name, 'first.txt');

  refusal.stage = 20;
  assert.deepEqual(await send('PUT', 'second.txt'), [400, ANSWER]);
  assert.deepEqual([row(), await read()], [held, 'bytes of first.txt']);
  // The answer hides the text of the step; the finding of the step holds it.
  const rejected = (await findings()).filter(({ code }) => code === 'PLUGIN_STEP_REJECTED');
  assert.deepEqual(new Set(rejected.map(({ message }) => message)), new Set([REFUSED]));
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, as a signed-in contact with a Global table permission: a step at PreOperation that is filtered on the file column refuses the DELETE with this body, without the text of the step; the file, its name, versionnumber and modifiedon stay, and without the refusal the answer is 204
test('a step at PreOperation refuses the removal of a file through the portal', async (t) => {
  const { send, read, row, refusal } = await site(t);
  assert.deepEqual(await send('PUT', 'first.txt'), [204, '']);
  const held = row();
  refusal.stage = 20;
  assert.deepEqual(await send('DELETE'), [400, ANSWER]);
  assert.deepEqual([row(), await read()], [held, 'bytes of first.txt']);
  refusal.stage = null;
  assert.deepEqual(await send('DELETE'), [204, '']);
  assert.deepEqual([row().x_file ?? null, await read()], [null, null]);
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, as a signed-in contact with a Global table permission: the Update steps of each PUT and DELETE of a file, the file column in their Target and the parent message; an empty column stays as it is
test("the portal's PUT and DELETE of a file send the messages of the Dataverse request", async (t) => {
  const { send, read, row, seen } = await site(t);
  const updates = (file, parent) => [
    [20, file, parent],
    [40, file, parent],
  ];
  assert.deepEqual(await send('PUT', 'first.txt'), [204, '']);
  assert.deepEqual(seen, updates(row().x_file, 'CommitFileBlocksUpload'));
  assert.deepEqual(await send('PUT', 'second.txt'), [204, '']);
  assert.deepEqual(seen, [
    ...updates(null, 'CommitFileBlocksUpload'),
    ...updates(row().x_file, 'CommitFileBlocksUpload'),
  ]);
  assert.deepEqual([await send('DELETE'), [...seen]], [[204, ''], updates(null, 'DeleteFile')]);
  assert.equal(await read(), null);
  const empty = row();
  assert.deepEqual([await send('DELETE'), [...seen]], [[204, ''], []]);
  assert.deepEqual(row(), empty, 'the row version and modifiedon stay');
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs, as a signed-in contact with a Global table permission, on an image column that keeps the thumbnail only: the Update steps of each PUT and DELETE, their Target and parent message, and whether the row takes a new version
test("the portal's PUT and DELETE of an image send the messages of the Dataverse request", async (t) => {
  const { send, row, seen } = await site(t, { stages: [20, 40, 120, 140], column: 'x_photo' });
  const steps = () => seen.toSorted(([left], [right]) => left - right);
  const version = () => row().versionnumber ?? 0;
  // Only the id is in the Target, so the steps filtered on the column do not run.
  assert.deepEqual(await send('PUT', 'first.png', PNG), [204, '']);
  const held = row();
  const added = { x_photoid: held.x_photo };
  assert.ok(held.x_photo);
  assert.deepEqual(
    steps(),
    [120, 140].map((stage) => [stage, added, 'CommitFileBlocksUpload']),
  );

  assert.deepEqual([await send('PUT', 'second.png', OTHER), steps()], [[204, ''], []]);
  assert.deepEqual([version(), row().modifiedon], [held.versionnumber, held.modifiedon]);

  // The parent of a DELETE is its own Update: no other message runs.
  const all = (target) => [20, 40, 120, 140].map((stage) => [stage, target, undefined]);
  assert.deepEqual([await send('DELETE'), steps()], [[204, ''], all({ x_photo: null, x_photoid: null })]);
  const empty = version();
  assert.equal(row().x_photo ?? null, null);
  assert.deepEqual([await send('DELETE'), steps()], [[204, ''], all({ x_photo: null })]);
  assert.ok(version() > empty);
});

// @test-kind unproven: the messages of the portal's PATCH of a file were not recorded; it runs no steps here
test("the portal's PATCH of a file runs no steps", async (t) => {
  const { send, read, seen } = await site(t);
  assert.deepEqual([await send('PATCH', 'third.txt'), [...seen]], [[204, ''], []]);
  assert.equal(await read(), 'bytes of third.txt');
});

// @test-kind contract: the message of an upload through the portal is the parent of that request alone
test('two images that the portal uploads at once leave no message behind', async (t) => {
  const { send, seen, store } = await site(t, { stages: [120], column: 'x_photo' });
  let open, entered;
  const gate = new Promise((resolve) => (open = resolve));
  const inside = new Promise((resolve) => (entered = resolve));
  const busy = store.transact(async () => {
    entered();
    await gate;
  });
  await inside;
  // The portal takes one change after the other: the first upload has named its message when it asks for its transaction.
  const { transact } = store;
  const asked = new Promise((resolve) => {
    t.mock.method(store, 'transact', function (...args) {
      resolve();
      return transact.apply(this, args);
    });
  });
  const uploads = ['first.png', 'second.png'].map((name) => send('PUT', name, PNG));
  await asked;
  const shown = store.pluginMainOperation;
  open();
  await busy;
  const answers = await Promise.all(uploads);
  assert.equal(shown ?? null, null, 'no one else sees the message while the upload waits');
  assert.deepEqual(answers, [
    [204, ''],
    [204, ''],
  ]);
  assert.deepEqual(
    seen.map(([, , parent]) => parent),
    ['CommitFileBlocksUpload'],
    'the second one replaces the image and sends no message',
  );
  assert.equal(store.pluginMainOperation ?? null, null);
  // A DELETE has no parent message.
  assert.deepEqual([await send('DELETE'), seen.map(([, , parent]) => parent)], [[204, ''], [undefined]]);
});
