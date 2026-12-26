// @test-kind contract: mirage/docs/sim-administration.md: a finding that every request repeats is one entry per cause with `count` and `lastTime`; the log keeps a line for each request, and each activity still finds it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { createDiagnosticLog } from '../lib/runtime-diagnostics.mjs';
import { findingsTimeline, timelineRange } from '../admin/dashboard-map.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const JOIN = 'PERMISSION_JOIN_WITHOUT_READ';
const ANY = 'PERMISSION_ANY_LINK_UNCHECKED';
const at = (second) => `2026-03-01T10:00:0${second}.000Z`;

test('a repeated cause is one entry with the details of the latest occurrence, and pushes no other finding out', () => {
  const log = createDiagnosticLog({ limit: 3 });
  log.record({ code: 'INVENTED', message: 'first' });
  const query = { code: 'PERMISSION_LINK_BUDGET_EXCEEDED', table: 'x_item', path: '/p/' };
  for (let n = 1; n <= 5; n++) log.record({ ...query, grantPaths: [n], traceId: `t${n}`, time: at(n) });
  assert.deepEqual(log.list(), [
    { code: 'INVENTED', message: 'first', severity: 'warning' },
    { ...query, grantPaths: [5], traceId: 't5', severity: 'warning', time: at(1), count: 5, lastTime: at(5) },
  ]);
  for (const other of [{ table: 'x_note' }, { path: '/q/' }, { view: 'Open' }]) {
    const own = createDiagnosticLog({ limit: 9 });
    own.record(query);
    own.record({ ...query, ...other });
    assert.equal(own.list().length, 2, JSON.stringify(other));
  }
});

test('each activity finds the cause as it was then, once, until the cause is removed', () => {
  const log = createDiagnosticLog({ limit: 3 });
  // The second activity reports the same query twice.
  for (const [n, traceId] of ['a', 'b', 'b', 'c'].entries())
    log.record({ code: JOIN, table: 'x_note', path: '/p/', traceId, time: at(n) });
  const seen = () => log.list({ earlier: true }).map(({ traceId, count, lastTime }) => [traceId, count, lastTime]);
  assert.deepEqual(seen(), [
    ['a', 1, at(0)],
    ['b', 3, at(2)],
    ['c', 4, at(3)],
  ]);
  log.remove(log.list());
  assert.deepEqual(seen(), []);
});

test('a finding about a query has no key of a row in its address, and the reads by ID of all rows are one entry', () => {
  const log = createDiagnosticLog({ limit: 20 });
  const code = 'PERMISSION_LINK_BUDGET_EXCEEDED';
  const paths = [
    `/_api/x_items(${id(31)})`,
    `/_api/x_items(${id(32)})`,
    `/_api/x_items(x_code='a(b) ''c''',x_number=2)`,
    `/_api/x_items(${id(31)})/x_notes(${id(32)})/`,
    `/_odata/Items(guid'${id(31)}')`,
    `/_api/x_items(<id>)?$expand=x_note($select=...;$expand=x_task($select=...))`,
    '/people-(all)/',
  ];
  for (const path of paths) log.record({ code, table: 'x_item', path });
  assert.deepEqual(
    log.list().map((entry) => [entry.path, entry.count]),
    [
      ['/_api/x_items(<id>)', 3],
      ['/_api/x_items(<id>)/x_notes(<id>)/', 1],
      ['/_odata/Items(<id>)', 1],
      ['/_api/x_items(<id>)?$expand=x_note($select=...;$expand=x_task($select=...))', 1],
      ['/people-(all)/', 1],
    ],
  );
});

test('output of server logic, the Liquid log tag and runs that went well pushes no finding out', () => {
  const log = createDiagnosticLog({ limit: 3 });
  log.record({ code: 'PERMISSION_LINK_BUDGET_EXCEEDED', table: 'x_ref', path: '/a/' });
  log.record({ code: 'FLOW_ACTION', error: { code: 'ActionFailed' } });
  for (let n = 0; n < 9; n++) {
    log.record({ code: 'SERVER_LOGIC_LOG', severity: 'error', message: `line ${n}` });
    log.record({ code: 'liquid-log', message: 'the same line' }, { repeats: true });
    log.record({ code: 'FLOW_ACTION' });
    log.record({ code: 'CONNECTOR_INVOKE' });
    log.record({ code: 'FLOW_TRIGGER_COMPLETED' });
  }
  // Both findings stay; of the output, the last three entries do.
  assert.deepEqual(
    log.list().map(({ code }) => code),
    ['PERMISSION_LINK_BUDGET_EXCEEDED', 'FLOW_ACTION', 'FLOW_ACTION', 'CONNECTOR_INVOKE', 'FLOW_TRIGGER_COMPLETED'],
  );
  log.record({ code: 'liquid-log', message: 'again' }, { repeats: true });
  log.record({ code: 'liquid-log', message: 'again' }, { repeats: true });
  assert.equal(log.list().at(-1).count, 2);
});

test('a finding of a page repeats only when all its fields are the same, and other findings keep an entry each', () => {
  const log = createDiagnosticLog({ limit: 20 });
  const texts = (code) => log.list().filter((entry) => entry.code === code);
  for (const [n, message] of ['one', 'one', 'two'].entries())
    log.record({ code: 'liquid-invented', message, path: '/', traceId: `t${n}`, time: at(n) }, { repeats: true });
  assert.deepEqual(
    texts('liquid-invented').map(({ message, count }) => [message, count]),
    [
      ['one', 2],
      ['two', 1],
    ],
  );
  // Its own count says how many pages it is about, so it is no number of occurrences.
  for (const n of [1, 2]) log.record({ code: 'COUNTED', count: 7, path: '/', time: at(n) }, { repeats: true });
  assert.deepEqual(texts('COUNTED'), [{ code: 'COUNTED', count: 7, path: '/', time: at(2), severity: 'warning' }]);
  for (const n of [1, 2]) log.record({ code: 'Forbidden', path: '/', time: at(n) });
  assert.deepEqual(
    texts('Forbidden').map(({ time, count }) => [time, count]),
    [
      [at(1), undefined],
      [at(2), undefined],
    ],
  );
});

test('the timeline of the dashboard counts a repeated finding once, when it was first seen', () => {
  const range = timelineRange(at(0), Date.parse(at(9)), 10);
  const values = findingsTimeline([{ time: at(2), count: 320, lastTime: at(8) }], range);
  assert.deepEqual([values[2], values.reduce((sum, value) => sum + value)], [1, 1]);
});

const id = (n) => `20000000-0000-4000-8000-0000000000${n}`;
const link = (table, type = '') => `<link-entity name="${table}" from="x_item" to="x_itemid"${type}/>`;
const query = (body) => `<fetch><entity name="x_item"><attribute name="x_name"/>${body}</entity></fetch>`;

/** A running site whose pages p, q and both join tables without a permission. */
async function site(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-repeated-findings-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'sitesetting.yml': ['x_item', 'x_note', 'x_task']
      .map(
        (table) =>
          `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'\n- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name,x_item'`,
      )
      .join('\n'),
  };
  const pages = { p: link('x_note'), q: link('x_note'), both: link('x_note') + link('x_task') };
  // A page whose template writes more lines than the list keeps findings.
  pages.noisy = '';
  for (const [key, joins] of Object.entries(pages)) {
    files[`${key}.webpage.yml`] =
      `adx_webpageid: ${key}\nadx_name: ${key}\nadx_partialurl: ${key}\nadx_parentpageid: home\nadx_pagetemplateid: ${key}`;
    files[`${key}.pagetemplate.yml`] =
      `adx_pagetemplateid: ${key}\nadx_webtemplateid: ${key}\nadx_usewebsiteheaderandfooter: false`;
    files[`${key}.webtemplate.yml`] = `adx_webtemplateid: ${key}\nadx_name: ${key}`;
    files[`${key}.webtemplate.source.html`] =
      key === 'noisy'
        ? '{% for n in (1..320) %}{% log message: n %}{% endfor %}done'
        : `{% fetchxml q %}${query(joins)}{% endfetchxml %}{{ q.results.entities.size }}`;
  }
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(directory, file), content);
  const text = { dataverseType: 'nvarchar' };
  const table = (name, fields = {}) => ({
    logicalName: name,
    entitySet: `${name}s`,
    idColumn: `${name}id`,
    nameColumn: 'x_name',
    fields: { x_name: text, ...fields },
  });
  const child = { x_item: { dataverseType: 'lookup', targets: ['x_item'] } };
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      permissions: [{ id: id(20), entity: 'x_item', roles: ['Member'], operations: ['read'], scope: 'global' }],
      mappings: {
        contact: {
          logicalName: 'contact',
          entitySet: 'contacts',
          idColumn: 'contactid',
          nameColumn: 'fullname',
          fields: { fullname: text },
        },
        x_item: table('x_item'),
        x_note: table('x_note', child),
        x_task: table('x_task', child),
      },
      tables: {
        contact: [{ contactid: id(10), fullname: 'Ada', statecode: 0 }],
        x_item: [{ x_itemid: id(30), x_name: 'I1' }],
        x_note: [{ x_noteid: id(31), x_name: 'N1', x_item: { id: id(30), logical_name: 'x_item' } }],
        x_task: [],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const { cookieHeader: cookie } = app.signIn(id(10), { roles: ['Member'] });
  const admin = async (route) => (await fetch(`${app.url}/_sim/api${route}`)).json();
  return {
    admin,
    get: async (route, status = 200) => {
      const response = await fetch(app.url + route, { headers: { cookie } });
      await response.text();
      assert.equal(response.status, status, route);
    },
    findings: async (code, filter = '') =>
      (await admin(`/diagnostics${filter}`)).diagnostics.filter((entry) => entry.code === code),
  };
}

// @test-kind contract: mirage/docs/sim-administration.md: the lines that a template writes are output, which pushes no finding out
test('a template that logs much leaves the findings in the list', async (t) => {
  const { get, findings } = await site(t);
  await get('/p/');
  await get('/noisy/');
  assert.equal((await findings(JOIN)).length, 1);
  assert.equal((await findings('liquid-log')).length, 300);
});

// @test-kind contract: mirage/docs/sim-administration.md: a finding quotes only so much of what a request holds
test('a finding quotes a long request in short, in the list and in the log', async (t) => {
  const { admin, get } = await site(t);
  await get(`/x_${'n'.repeat(9000)}`, 404);
  const long = (await admin('/diagnostics')).diagnostics.filter(({ path }) => path?.includes('nnnnnnnnnn'));
  assert.ok(long.length > 0);
  for (const { path, message } of long) {
    assert.match(path, /^.{4000}… \[cut, \d+ characters\]$/s);
    assert.ok(message.length < 4100);
  }
  const { items } = await admin('/logs?type=diagnostic&limit=1000');
  assert.ok(items.every(({ diagnostic }) => diagnostic.message.length < 4100));
});

test('a page and a grid in use leave the other findings in the list, and every request in the log', async (t) => {
  const { admin, get, findings } = await site(t);
  for (let n = 0; n < 3; n++) await get('/p/');
  const any = `/_api/x_items?fetchXml=${encodeURIComponent(query(`<filter>${link('x_note', ' link-type="any"')}</filter>`))}`;
  for (let n = 0; n < 305; n++) await get(any);

  const [join, ...rest] = await findings(JOIN);
  assert.deepEqual([rest.length, join.table, join.path, join.count], [0, 'x_note', '/p/', 3]);
  assert.ok(join.time < join.lastTime);
  assert.match(join.message, /Add a table permission with Read on x_note .* or remove the join\.$/);
  const listed = await findings(ANY);
  assert.deepEqual(
    listed.map(({ table, count }) => [table, count]),
    [['x_note', 305]],
  );
  assert.match(listed[0].message, /Remove the condition, or join x_note outside the filter/);
  const { byCode } = (await admin('/status')).diagnostics;
  assert.deepEqual([byCode[JOIN], byCode[ANY]], [1, 1]);

  const lines = (await admin('/logs?type=diagnostic&limit=1000')).items.filter((line) => line.diagnostic.code === JOIN);
  assert.equal(new Set(lines.map((line) => line.traceId)).size, 3);
  for (const line of lines) {
    assert.equal(line.diagnostic.traceId, line.traceId);
    assert.equal(line.diagnostic.count, undefined);
  }
  assert.equal(join.traceId, lines.at(-1).traceId, 'the entry links to its latest activity');
});

test('two pages and two tables are two entries, an earlier activity still names its finding, and refusals are not merged', async (t) => {
  const { admin, get, findings } = await site(t);
  for (const page of ['/p/', '/q/', '/both/', '/p/']) await get(page);
  assert.deepEqual(
    (await findings(JOIN)).map(({ path: page, table, count }) => [page, table, count]),
    [
      ['/q/', 'x_note', 1],
      ['/both/', 'x_note', 1],
      ['/both/', 'x_task', 1],
      ['/p/', 'x_note', 2],
    ],
  );
  const lines = (await admin('/logs?type=diagnostic')).items.filter((line) => line.diagnostic.path === '/p/');
  assert.equal(lines.length, 2);
  for (const [n, { traceId }] of lines.entries())
    assert.deepEqual(
      (await findings(JOIN, `?traceId=${traceId}`)).map((entry) => [entry.traceId, entry.count]),
      [[traceId, n + 1]],
    );
  for (let n = 0; n < 2; n++) await get('/_api/x_notes', 403);
  const refused = (await admin('/diagnostics')).diagnostics.filter((entry) => entry.path === '/_api/x_notes');
  assert.equal(refused.length, 2);
});
