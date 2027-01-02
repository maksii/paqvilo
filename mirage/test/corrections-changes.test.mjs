// @test-kind contract: a correction replaces what lies between two texts, takes names out of a list and refuses a field that holds no text, and a running host follows corrections of its Solutions (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hostedCli } from '../../test/helpers/cli-host.mjs';
import { createSimulator } from '../server.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { correctionsSite, entry, ID, LAYOUTS } from './support/corrections-site.mjs';
import { correctedSolution } from './support/corrections-solution.mjs';

const script = (steps) => entry({ id: 'script', target: { webtemplate: 'Orders - Reports' }, replace: steps });
const sourceOf = (portal) => portal.records.find((item) => item.id === ID.reports).source;

for (const layout of Object.keys(LAYOUTS))
  test(`the text between two anchors is replaced or removed, and the anchors stay (${layout})`, async (t) => {
    const { load } = await correctionsSite(t, { layout });
    const between = { after: '<script>\n', before: '\nshow(' };
    const replaced = await load([script([{ ...between, with: "const title = 'local';" }])]);
    assert.equal(replaced.row('script').status, 'applied');
    assert.equal(sourceOf(replaced.portal), "<script>\nconst title = 'local';\nshow(title);\n</script>");
    const removed = await load([script([{ ...between, with: '' }])]);
    assert.equal(sourceOf(removed.portal), '<script>\n\nshow(title);\n</script>');
  });

test('an anchor that is missing, repeated or out of order changes nothing', async (t) => {
  const { load } = await correctionsSite(t);
  const plain = sourceOf((await load([])).portal);
  for (const [after, before] of [
    ['<none>', 'show('],
    ['<script>', '<none>'],
    ['title', 'show('],
    ['<script>', 'title'],
    ['show(', '<script>'],
  ]) {
    const { portal, row } = await load([script([{ after, before, with: 'x' }])]);
    assert.equal(row('script').status, 'source-changed', `${after} … ${before}`);
    assert.equal(sourceOf(portal), plain);
  }
  const done = await load([script([{ after: 'show(', before: ')', with: 'title' }])]);
  assert.equal(done.row('script').status, 'not-needed');
  for (const step of [
    { after: '<script>', with: 'x' },
    { after: '<script>', before: ' ', with: 'x' },
    { after: '<script>', before: 'show(', with: 'show(1)' },
    { after: '<script>', before: 'show(', find: 'x', with: 'y' },
  ])
    await assert.rejects(load([script([step])]), /replace\[0\]/, JSON.stringify(step));
});

test('exclude takes names out of a comma-separated list and keeps the others', async (t) => {
  const { load } = await correctionsSite(t);
  const fields = (given) =>
    entry({ id: 'fields', changesAccess: true, target: { sitesetting: 'Webapi/x_order/fields' }, ...given });
  const valueOf = (portal) => portal.records.find((item) => item.id === ID.fields).value;
  const { portal, row } = await load([fields({ exclude: ['x_name'] })]);
  assert.equal(row('fields').status, 'applied');
  assert.equal(valueOf(portal), 'x_orderid');
  assert.equal((await load([fields({ exclude: ['x_other'] })])).row('fields').status, 'not-needed');
  await assert.rejects(load([fields({ exclude: ['x_name'], changesAccess: undefined })]), /changesAccess/);
  await assert.rejects(
    load([fields({ exclude: ['x_name'] }), fields({ id: 'back', include: ['x_name'] })]),
    /one adds what the other removes/,
  );
});

test('replace is refused on a number, a flag and a lookup', async (t) => {
  const { load } = await correctionsSite(t);
  const orders = { target: { tablepermission: 'Orders' }, changesAccess: true };
  for (const given of [
    { ...orders, field: 'scope', replace: [{ find: '756150000', with: '756150001' }] },
    { ...orders, field: 'read', replace: [{ find: 'true', with: 'false' }] },
  ]) {
    const { portal, row } = await load([entry({ id: 'typed', ...given })]);
    assert.equal(row('typed').status, 'source-changed', given.field);
    assert.match(row('typed').message, /not a text/);
    const record = portal.records.find((item) => item.id === ID.permission);
    assert.deepEqual([record.adx_scope, record.adx_read], [756150000, true]);
  }
});

const section = entry({ id: 'section', target: { column: 'x_order.x_section' }, create: { type: 'string' } });
const limit = entry({
  id: 'limit',
  target: { environmentVariable: 'x_Limit' },
  create: { type: 'number', value: 5 },
});

test('a running host serves a declared column, names it in the header and follows its file and the switch', async (t) => {
  const site = await correctedSolution(t);
  await site.writeCorrections([section, limit]);
  const app = await createSimulator({
    sourceDir: site.sourceDir,
    projectRoot: site.root,
    stateFile: path.join(site.root, 'state/state.json'),
    solutionRoots: site.roots,
    corrections: resolveCorrections('corrections/site.yml', site.root),
    port: 0,
    watch: false,
  });
  site.onCleanup(() => app.close());
  const api = async (url, method = 'GET', body) => {
    const response = await fetch(`${app.url}/_sim/api${url}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const hasColumn = () => Object.hasOwn(app.store.state.mappings.x_order.fieldMetadata, 'x_section');
  const header = async () => (await fetch(app.url)).headers.get('x-sim-corrections');
  assert.equal(await header(), 'section, limit');
  assert.equal(hasColumn(), true);
  await site.writeCorrections([limit]);
  await app.reload();
  assert.deepEqual([await header(), hasColumn()], ['limit', false]);
  await site.writeCorrections([section, limit]);
  await app.reload();
  assert.deepEqual([await header(), hasColumn()], ['section, limit', true]);
  await api('/environment/profiles', 'PUT', { corrections: 'none' });
  assert.deepEqual([await header(), hasColumn()], [null, false]);
});

test('the command lists, checks and reports the entries of the Solutions and the roles', async (t) => {
  const site = await correctedSolution(t);
  const secret = 'Zx9kQ2mVb7Tn4Rw8Lp3Hs6Jd';
  await site.writeCorrections([
    section,
    entry({
      id: 'key',
      purpose: 'matches-live',
      evidence: 'Invented.',
      target: { flow: 'Notify buyer' },
      field: '/properties/definition/actions/Compose/inputs/to',
      expect: 'old@example.com',
      set: 'new@example.com',
    }),
    entry({
      id: 'token',
      target: { environmentVariable: 'x_ServiceToken' },
      create: { type: 'string' },
    }),
    entry({ id: 'pat', target: { contact: 'Pat Example' }, changesAccess: true, include: ['Readers'] }),
  ]);
  await site.write(
    'profiles/dev.json',
    JSON.stringify({ EnvironmentVariables: [{ SchemaName: 'x_ServiceToken', Value: secret }] }),
  );
  await site.catalogue();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  const command = (...args) => hostedCli(['mirage', 'corrections', ...args], { cwd: site.root, env, signal: t.signal });
  const list = await command();
  assert.match(list.stdout, /Corrections: 3 applied \(2 fix defects\), 1 checked at the start/);
  assert.match(
    list.stdout,
    /applied +section {2}column x_order\.x_section\n.*\n +Declared by a correction, not in the export\./,
  );
  assert.match(list.stdout, /pending +pat {2}contact Pat Example/);
  const check = await command('--check');
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /pat \(.*\): checked when the runtime starts/);
  const written = await command('--report', 'out/report.md');
  assert.equal(written.status, 0, written.stderr);
  const report = await fs.readFile(path.join(site.root, 'out/report.md'), 'utf8');
  assert.match(report, /- File: Workflows\/Notify\.json:\d+/);
  assert.match(report, /old@example\.com[\s\S]*new@example\.com/);
  assert.match(report, /only a running preview can check it: pat\./);
  assert.ok(!report.includes(secret));
});

test('the portals of one organization share the corrections of its Solutions, and follow the first one', async (t) => {
  const site = await correctedSolution(t);
  const second = path.join(site.root, 'second');
  await fs.cp(site.sourceDir, second, { recursive: true });
  const names = (await fs.readdir(second, { recursive: true, withFileTypes: true })).filter((item) => item.isFile());
  for (const item of names) {
    const file = path.join(item.parentPath, item.name);
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replaceAll('-4111-8111-', '-4111-9111-'));
  }
  const user = entry({
    id: 'user',
    changesAccess: true,
    target: { applicationUser: 'Order functions' },
    exclude: ['System Administrator'],
  });
  await site.writeCorrections([section, user]);
  await site.writeCorrections([limit], 'corrections/own.yml');
  const start = async (files) => {
    const app = await createSimulator({
      sourceDir: site.sourceDir,
      projectRoot: site.root,
      solutionRoots: site.roots,
      corrections: resolveCorrections('corrections/site.yml', site.root),
      additionalPortals: [
        { sourceDir: second, port: 0, ...(files ? { corrections: resolveCorrections(files, site.root) } : {}) },
      ],
      dataverse: {
        enabled: true,
        port: 0,
        applications: [
          {
            appId: '0000000a-3333-4333-8333-333333333333',
            displayName: 'Order functions',
            roles: ['System Administrator', 'Basic User'],
          },
        ],
      },
      port: 0,
      watch: false,
    });
    site.onCleanup(() => app.close());
    return app;
  };
  const applied = (app) => app.state({ summary: true }).status.corrections.applied;
  const hasColumn = (app) => Object.hasOwn(app.store.state.mappings.x_order.fieldMetadata, 'x_section');
  await assert.rejects(start(['corrections/site.yml', 'corrections/own.yml']), /'limit' .* several portals share/);
  const alone = await start();
  assert.equal(hasColumn(alone), true, 'a second portal without corrections leaves the column');
  await alone.close();
  const app = await start('corrections/site.yml');
  const [sibling] = app.additionalPortals;
  assert.deepEqual(
    [applied(app), applied(sibling)],
    [
      ['section', 'user'],
      ['section', 'user'],
    ],
  );
  await site.writeCorrections([user]);
  await sibling.reload();
  await app.reload();
  assert.deepEqual([hasColumn(app), applied(app), applied(sibling)], [false, ['user'], ['user']]);
  await site.writeCorrections([section, user]);
  await sibling.reload();
  await app.reload();
  assert.deepEqual([hasColumn(app), applied(app), applied(sibling)], [true, ['section', 'user'], ['section', 'user']]);
});
