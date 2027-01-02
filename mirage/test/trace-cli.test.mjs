// @test-kind contract: Paqvilo's tracing and activity design (docs/design/tracing.md)
// paqvilo mirage trace (mirage/trace.mjs) and connectRuntime().trace against a loopback server built from the trace router
// (sim-trace-routes.mjs), a status route, a CSRF state route and a /_sim/events `trace` channel (createTraceChannel). The
// event stream produces its spans once the channel is attached, so no step waits on time; with `endStream` the server
// then drops the connection the way a stopping runtime does.
import { ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTraceStore, TRACE_HOSTS } from '../lib/trace-store.mjs';
import { mirageToolHelp } from '../tool-registry.mjs';
import { createTraceChannel, createTraceRoutes } from '../lib/sim-trace-routes.mjs';
import { writeActivityBundle } from '../lib/sim-activity.mjs';
import { connectRuntime } from '../testing/runtime.mjs';
import { runTraceCommand } from '../trace.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const CSRF = 'invented-csrf';
const START = Date.parse('2026-02-01T10:00:00.000Z');
const CONTACT = 'c0ffee00-0000-4000-8000-000000000001';
const RECORD = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const UNKNOWN_ID = 'ffffffff-0000-4000-8000-000000000009';
const NOT_RETAINED =
  "Traces live in the runtime's memory: a restart or trace clear drops them all, and the least recently active are dropped beyond the traces limit.";
const notRetained = (id) => `No retained trace has the id ${id}. ${NOT_RETAINED}`;
const SHOW_USAGE =
  'trace show needs one TRACE_ID \\(or a unique prefix of at least 8 hexadecimal characters of the id\\), or --latest\\.';

async function fixture(t, { endStream = false, failures = false, delivery = false } = {}) {
  let time = START;
  const traces = createTraceStore({ settings: { level: 'full' }, now: () => time });
  const page = traces.start({
    kind: 'http',
    name: 'GET /invented',
    module: 'portal',
    operation: 'get',
    actor: { kind: 'contact', id: CONTACT, name: 'Invented Person' },
    session: { visitorId: null, sessionKey: `contact:${CONTACT}` },
    origin: { host: 'power-pages' },
  });
  let child;
  traces.run(page, () => {
    child = traces.start({
      kind: 'dataverse',
      name: 'Create x_item',
      entity: 'x_item',
      recordId: RECORD,
      operation: 'create',
    });
    child.event('permission', { message: 'Invented rule allowed the create', attributes: { result: 'allow' } });
    time += 3;
    child.end();
  });
  time += 1;
  page.end();
  const routes = createTraceRoutes({ traces, csrf: () => CSRF });
  const channel = createTraceChannel(traces);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (await routes(req, res, url)) return;
    // The Power Pages host's activity bundle over this store (sim-activity.mjs), with an empty audit, log and findings.
    if (url.pathname === '/_sim/api/activity/export')
      return writeActivityBundle(res, url.searchParams, {
        traces,
        audit: { entries: [] },
        logs: () => [],
        diagnostics: () => [],
        evidence: async () => null,
        runtime: () => ({ host: 'invented' }),
      }).catch((error) => {
        res.writeHead(error.status ?? 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: error.code, message: error.message, parameter: error.parameter } }));
      });
    if (url.pathname === '/_sim/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ sourceDir: null, csrf: CSRF }));
    }
    if (url.pathname === '/_sim/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ csrf: CSRF }));
    }
    if (url.pathname === '/_sim/events' && url.searchParams.get('channels') === 'trace') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: ready\ndata: 1\n\n');
      channel(res);
      const watched = traces.start({ kind: 'http', name: 'GET /watched', module: 'portal' });
      traces.run(watched, () =>
        traces.start({ kind: 'dataverse', name: 'Update x_item', entity: 'x_item', operation: 'update' }).end(),
      );
      watched.end();
      traces.start({ kind: 'job', name: 'Invented job', module: 'jobs', async: true }).end();
      // A browser probe answered 404 is an expected answer; the job step fails.
      if (failures) {
        // A page that answers 200 while a plug-in step refuses the save: its activity fails though its root is ok.
        const refused = traces.start({ kind: 'http', name: 'GET /refused', module: 'portal' });
        traces.run(refused, () =>
          traces.start({ kind: 'plugin-step', name: 'Invented refusing step' }).end({ status: 'error' }),
        );
        refused.end({ attributes: { statusCode: 200 } });
        traces
          .start({ kind: 'http', name: 'GET /probe', module: 'portal' })
          .end({ status: 'error', attributes: { browserProbe: true, statusCode: 404 } });
        traces.start({ kind: 'job', name: 'Invented failing step', module: 'jobs' }).end({ status: 'error' });
      }
      if (delivery)
        traces
          .start({
            kind: 'servicebus',
            name: 'Send local/items',
            module: 'messaging',
            traceId: 'abcdef00-1234-4000-8000-000000000001',
          })
          .end();
      // Once the frames reach the socket, drop the connection the way a stopping runtime does.
      if (endStream) res.write(': closing\n\n', () => res.destroy());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { traces, page, child, origin: `http://127.0.0.1:${server.address().port}`, advance: (ms) => (time += ms) };
}

// The command's entry function (mirage/trace.mjs runTraceCommand) with its output captured: the arguments, the exit
// code and the two streams are what the process entry passes through, so the argument and output cases below need no
// process of their own. The installed command itself is run by the process test that follows the helpers.
const captured = () => {
  const chunks = [];
  return {
    write: (chunk) => (chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')), true),
    text: () => chunks.join(''),
  };
};
const cli = async (...args) => {
  const stdout = captured(),
    stderr = captured();
  const status = await runTraceCommand(args, { stdout, stderr });
  return { status, stdout: stdout.text(), stderr: stderr.text() };
};
const installed = (...args) =>
  new Promise((resolve) =>
    execFile(
      process.execPath,
      [path.join(root, 'bin/paqvilo.mjs'), 'mirage', 'trace', ...args],
      { cwd: root, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) =>
        resolve({ status: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr }),
    ),
  );
// The --json envelope of a successful action: { schemaVersion: 1, ok: true, command, result }.
const json = async (...args) => {
  const outcome = await cli(...args, '--json');
  assert.equal(outcome.status, 0, outcome.stderr || outcome.stdout);
  assert.equal(outcome.stderr, '', args[0]);
  const value = JSON.parse(outcome.stdout);
  assert.deepEqual(Object.keys(value), ['schemaVersion', 'ok', 'command', 'result']);
  assert.deepEqual([value.schemaVersion, value.ok, value.command], [1, true, args[0]]);
  return value.result;
};
// The --json envelope of a failure: exit 1, or exit 2 for a refused filter or setting (refusal), { schemaVersion: 1,
// ok: false, command, error: { code, message, parameter? } }.
const failure = (...args) => failed(1, args);
const refusal = (...args) => failed(2, args);
const failed = async (exit, args) => {
  const outcome = await cli(...args, '--json');
  assert.equal(outcome.status, exit, args.join(' '));
  assert.equal(outcome.stderr, '', args.join(' '));
  const value = JSON.parse(outcome.stdout);
  assert.deepEqual(Object.keys(value), ['schemaVersion', 'ok', 'command', 'error']);
  assert.equal(value.ok, false);
  return value;
};

test("the installed command writes the entry function's output and exit codes: success, failure and refusal", async (t) => {
  const { origin, page } = await fixture(t);
  // Each installed run is kept by its arguments, so the exit-status assertions below reuse it.
  const results = new Map();
  for (const args of [
    ['list', '--origin', origin, '--json'],
    ['list', '--origin', origin],
    ['show', UNKNOWN_ID, '--origin', origin, '--json'],
    ['show', UNKNOWN_ID, '--origin', origin],
    ['list', '--page-size', '0', '--origin', origin, '--json'],
    ['--bogus'],
  ]) {
    const [process, entry] = [await installed(...args), await cli(...args)];
    assert.deepEqual(process, entry, args.join(' '));
    results.set(args.join(' '), process);
  }
  const listed = results.get(['list', '--origin', origin, '--json'].join(' '));
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).result.items[0].traceId, page.traceId);
  assert.equal(results.get(['show', UNKNOWN_ID, '--origin', origin, '--json'].join(' ')).status, 1);
  assert.equal(results.get(['list', '--page-size', '0', '--origin', origin, '--json'].join(' ')).status, 2);
});

test('list, show, spans, stats and export read the runtime trace store in one envelope shape', async (t) => {
  const { origin, page } = await fixture(t);
  const list = await json('list', '--origin', origin);
  assert.equal(list.total, 1);
  assert.equal(list.items[0].traceId, page.traceId);
  assert.equal((await json('list', '--sort', 'duration', '--order', 'asc', '--origin', origin)).total, 1);

  const human = await cli('list', '--origin', origin);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^STARTED \(UTC[+-]\d\d:\d\d\)\s+RESULT\s+DURATION/m);
  assert.match(human.stdout, new RegExp(`GET /invented\\s+${page.traceId}`));
  assert.match(human.stdout, /Page 1 of 1; 1 matching, 1 retained, 0 dropped\./);

  const show = await cli('show', page.traceId, '--origin', origin);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /^GET \/invented \[http\] ok 4 ms$/m);
  assert.match(show.stdout, /^ {2}Create x_item \[dataverse\] ok 3 ms x_item \(1 event\)$/m);
  const tree = await json('show', page.traceId, '--origin', origin);
  assert.equal(tree.trace.traceId, page.traceId);
  assert.equal(tree.spans.length, 2);

  const spans = await json('spans', '--kind', 'dataverse', '--entity', 'x_item', '--origin', origin);
  assert.deepEqual(
    spans.items.map((span) => span.name),
    ['Create x_item'],
  );
  const stats = await json('stats', '--origin', origin);
  assert.equal(stats.count, 2);
  assert.equal(stats.byKind.dataverse.p50, 3);
  const statsText = (await cli('stats', '--origin', origin)).stdout;
  assert.match(statsText, /^dataverse\s+1\s+0\s+3 ms/m);
  assert.match(statsText, /^Overall: 2 spans, 0 errors, p50 3 ms, p95 4 ms, max 4 ms\.$/m);
  assert.match(statsText, /^Roots: 1 trace, 0 errors, p50 4 ms, p95 4 ms, max 4 ms, 0 failed\.$/m);
  const empty = (await cli('stats', '--kind', 'canvas', '--origin', origin)).stdout;
  assert.match(empty, /^0 spans from — to —\.$/m);
  assert.match(empty, /^Overall: 0 spans, 0 errors, p50 —, p95 —, max —\.$/m);
  assert.doesNotMatch(empty, /running/);
});

test('list prints the total duration it sorts by, the actor, the session and the error and denied counts', async (t) => {
  const { origin, traces, page, advance } = await fixture(t);
  // An async segment ends 10 ms after the root: the trace's total duration (14 ms) is longer than its root's (4 ms).
  const job = traces.start({ kind: 'job', name: 'Invented job', traceId: page.traceId, parentSpanId: page.spanId });
  advance(10);
  job.end();
  const denied = traces.start({ kind: 'http', name: 'GET /refused', actor: { kind: 'anonymous' } });
  denied.end({ status: 'denied' });
  const listed = await cli('list', '--sort', 'duration', '--origin', origin);
  assert.equal(listed.status, 0, listed.stderr);
  const [header, first, second] = listed.stdout.split('\n');
  assert.match(
    header,
    /^STARTED \(UTC[+-]\d\d:\d\d\)\s+RESULT\s+DURATION\s+TOTAL\s+SPANS\s+ERRORS\s+DENIED\s+HOST\s+ACTOR\s+SESSION\s+NAME\s+TRACE$/,
  );
  const cells = (line) => line.split(/\s{2,}/);
  assert.deepEqual(cells(first).slice(1, 11), [
    'ok',
    '4 ms',
    '14 ms',
    '3',
    '0',
    '0',
    'power-pages',
    'contact:Invented Person',
    `contact:${CONTACT}`,
    'GET /invented',
  ]);
  assert.deepEqual(cells(second).slice(1, 8), ['denied', '0 ms', '0 ms', '1', '0', '1', 'anonymous']);
});

test('list and spans print local time with the zone once in the header; --utc prints the ISO UTC instant', async (t) => {
  const { origin } = await fixture(t);
  // The command runs in this process's time zone: the expected local text and offset come from the same clock rules.
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const at = new Date(START);
  const local = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}.${pad(at.getMilliseconds(), 3)}`;
  const offset = -new Date().getTimezoneOffset();
  const zone = `UTC${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  for (const action of ['list', 'spans']) {
    const [header, row] = (await cli(action, '--origin', origin)).stdout.split('\n');
    assert.ok(header.startsWith(`STARTED (${zone})`), header);
    assert.ok(row.startsWith(local), row);
    assert.equal(/\d{2}:\d{2}:\d{2}\.\d{3}Z/.test(row), false, 'no UTC instant in the local listing');
    const [utcHeader, utcRow] = (await cli(action, '--utc', '--origin', origin)).stdout.split('\n');
    assert.ok(utcHeader.startsWith('STARTED (UTC)'), utcHeader);
    assert.ok(utcRow.startsWith(new Date(START).toISOString()), utcRow);
  }
  const misplaced = await failure('stats', '--utc', '--origin', origin);
  assert.deepEqual(
    [misplaced.error.code, misplaced.error.message],
    ['InvalidArguments', '--utc applies to trace list and spans only.'],
  );
});

test('record-id, search over event messages and flush reach the runtime', async (t) => {
  const { origin, page, child } = await fixture(t);
  const byRecord = await json('list', '--record-id', `{${RECORD.toUpperCase()}}`, '--origin', origin);
  assert.deepEqual(
    byRecord.items.map((item) => item.traceId),
    [page.traceId],
  );
  const spans = await cli('spans', '--record-id', RECORD, '--origin', origin);
  assert.match(
    spans.stdout,
    /^STARTED \(UTC[+-]\d\d:\d\d\)\s+KIND\s+STATUS\s+DURATION\s+ENTITY\s+RECORD\s+ACTOR\s+NAME\s+SPAN$/m,
  );
  assert.match(
    spans.stdout,
    new RegExp(`x_item\\s+${RECORD}\\s+contact:Invented Person\\s+Create x_item\\s+${child.spanId}`),
  );
  assert.equal((await json('spans', '--search', 'rule allowed the create', '--origin', origin)).total, 1);
  assert.equal((await json('list', '--record-id', 'invented-other', '--origin', origin)).total, 0);
  const flushed = await json('flush', '--origin', origin);
  assert.equal(flushed.retained, 1);
  const human = await cli('flush', '--origin', origin);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^Flushed every queued persisted line and trace stream frame\.$/m);
  assert.match(human.stdout, /^Retained 1 trace, 2 spans /m);
  assert.match(human.stdout, /^Persistence: off; 0 lines written, 0 failed\.$/m);
  const watched = await cli('watch', '--count', '1', '--search', 'UPDATE X_ITEM', '--origin', origin, '--json');
  assert.equal(JSON.parse(watched.stdout).result.span.name, 'Update x_item');
});

test('export prints json, ndjson or otlp, bounded by --limit', async (t) => {
  const { origin, page } = await fixture(t);
  const exported = await cli('export', '--has-errors', 'false', '--origin', origin);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(JSON.parse(exported.stdout).traces[0].trace.traceId, page.traceId);
  const ndjson = await cli('export', '--format', 'ndjson', '--origin', origin);
  assert.equal(ndjson.status, 0, ndjson.stderr);
  const lines = ndjson.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), ['trace', 'spans']);
  const otlp = await json('export', '--format', 'otlp', '--origin', origin);
  assert.equal(otlp.resourceSpans[0].scopeSpans[0].spans[0].traceId, page.traceId.replaceAll('-', ''));
  assert.deepEqual(
    (await json('export', '--format', 'ndjson', '--limit', '1', '--origin', origin)).map((line) => line.trace.traceId),
    [page.traceId],
  );
  assert.equal((await json('export', '--origin', origin)).traces.length, 1);
  const refused = await refusal('export', '--format', 'xml', '--origin', origin);
  assert.deepEqual(refused.error, {
    code: 'InvalidTraceFilter',
    // Refused before connecting, naming every format the command accepts (bundle is assembled by the command).
    message: 'format must be one of json, ndjson, otlp, bundle (got "xml").',
    parameter: 'format',
  });
  const human = await cli('export', '--limit', '0', '--origin', origin);
  assert.equal(human.status, 2);
  assert.equal(human.stderr, 'InvalidTraceFilter: limit must be an integer from 1 to 2000.\n');
});

test('export --format bundle prints the activity bundle through connectRuntime().exportBundle', async (t) => {
  const { origin, page } = await fixture(t);
  const printed = await cli('export', '--format', 'bundle', '--origin', origin);
  assert.equal(printed.status, 0, printed.stderr);
  const documents = printed.stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    documents.map((document) => document.kind),
    ['bundle', 'activity', 'end'],
  );
  assert.equal(documents[1].trace.traceId, page.traceId);
  assert.deepEqual(documents[0].filters, { format: 'bundle' });
  const result = await json('export', '--format', 'bundle', '--trace-id', page.traceId, '--origin', origin);
  assert.deepEqual(result, [
    { ...documents[0], exportedAt: result[0].exportedAt, filters: { traceId: page.traceId, format: 'bundle' } },
    documents[1],
    documents[2],
  ]);
});

test('--audit-id finds the trace whose span names the audit entry', async (t) => {
  const { origin, page } = await fixture(t);
  const AUDIT = 'a0d1700d-0000-4000-8000-000000000001';
  page.set({ auditId: AUDIT }); // an ended span still takes attributes; the store indexes the audit id
  const listed = await json('list', '--audit-id', AUDIT, '--origin', origin);
  assert.deepEqual(
    listed.items.map((item) => [item.traceId, item.auditId]),
    [[page.traceId, AUDIT]],
  );
  assert.equal((await json('list', '--audit-id', 'a0d1700d-0000-4000-8000-000000000002', '--origin', origin)).total, 0);
});

test('every failure names its code', async (t) => {
  const { origin } = await fixture(t);
  const invalid = await refusal('list', '--page-size', '0', '--origin', origin);
  assert.equal(invalid.command, 'list');
  assert.deepEqual(invalid.error, {
    code: 'InvalidTraceFilter',
    message: 'pageSize must be an integer from 1 to 200.',
    parameter: 'pageSize',
  });
  // An unknown enum value is refused before connecting, with the allowed values and the value it got.
  const status = await cli('list', '--status', 'bogus', '--origin', 'http://127.0.0.1:1');
  assert.equal(status.status, 2);
  assert.equal(
    status.stderr,
    'InvalidTraceFilter: status must be one of ok, error, denied, cancelled, running (got "bogus").\n',
  );
  for (const [flag, parameter] of [
    ['--kind', 'kind'],
    ['--sort', 'sort'],
    ['--order', 'order'],
  ])
    assert.equal((await refusal('list', flag, 'bogus', '--origin', origin)).error.parameter, parameter);
  const unknown = await failure('show', UNKNOWN_ID, '--origin', origin);
  assert.deepEqual(unknown.error, { code: 'TraceNotFound', message: notRetained(UNKNOWN_ID) });
  const human = await cli('show', UNKNOWN_ID, '--origin', origin);
  assert.equal(human.status, 1);
  assert.ok(human.stderr.includes(notRetained(UNKNOWN_ID)), human.stderr);
  const loud = await refusal('settings', '--level', 'loud', '--origin', origin);
  assert.equal(loud.error.code, 'InvalidTraceSettings');
  assert.doesNotMatch(loud.error.message, /Local runtime request failed/, 'the runtime message itself');
  const unreachable = await failure('list', '--origin', 'http://127.0.0.1:1');
  assert.equal(unreachable.error.code, 'RuntimeUnreachable');
  // The origin was given: the message says that origin did not answer instead of suggesting --origin.
  assert.equal(
    unreachable.error.message,
    'No Mirage runtime answers at http://127.0.0.1:1, the given origin; start the runtime there or give the origin of a running one.',
  );
  // Every enumerated value is checked before connecting (an unreachable origin proves no request was made), exit 2.
  for (const [args, code, parameter, message] of [
    [
      ['list', '--host', 'bogus'],
      'InvalidTraceFilter',
      'host',
      /^host must be one of power-pages, standalone, .*sharepoint \(got "bogus"\)\.$/,
    ],
    [['watch', '--host', 'bogus'], 'InvalidTraceFilter', 'host', /^host must be one of /],
    [
      ['export', '--format', 'bogus'],
      'InvalidTraceFilter',
      'format',
      /^format must be one of json, ndjson, otlp, bundle/,
    ],
    [
      ['settings', '--level', 'loud'],
      'InvalidTraceSettings',
      undefined,
      /level must be off, summary or full \(got "loud"\)/,
    ],
    [
      ['settings', '--persist', 'maybe'],
      'InvalidTraceSettings',
      undefined,
      /persist must be true or false \(got "maybe"\)/,
    ],
    [['export', '--limit', 'x'], 'InvalidTraceFilter', 'limit', /^limit must be an integer from 1 to 2000\.$/],
    [['export', '--limit', '2001'], 'InvalidTraceFilter', 'limit', /^limit must be an integer from 1 to 2000\.$/],
  ]) {
    const value = await refusal(...args, '--origin', 'http://127.0.0.1:1');
    assert.equal(value.error.code, code, args.join(' '));
    assert.equal(value.error.parameter, parameter, args.join(' '));
    assert.match(value.error.message, message, args.join(' '));
  }
  // An origin that is not a URL is named like any other refused origin, never as a bare "Invalid URL".
  const notUrl = await failure('list', '--origin', 'x');
  assert.deepEqual(notUrl.error, {
    code: 'InvalidArguments',
    message: 'Runtime origin must be an HTTP loopback origin without credentials, path or query.',
  });
  const missingProject = await failure('list', '--project', 'invented-missing.project.yml');
  assert.equal(missingProject.error.code, 'InvalidArguments');
  assert.match(
    missingProject.error.message,
    /^--project file not found: .*invented-missing\.project\.yml\. Pass an existing file\.$/,
  );
  assert.equal((await failure('watch', '--origin', 'http://127.0.0.1:1')).error.code, 'RuntimeUnreachable');
  assert.equal((await refusal('watch', '--has-errors', 'maybe', '--origin', origin)).error.code, 'InvalidTraceFilter');
});

test('settings change the level at run time and clear drops every trace', async (t) => {
  const { origin, traces } = await fixture(t);
  const read = await json('settings', '--origin', origin);
  assert.equal(read.settings.level, 'full');
  assert.equal(read.status.retained, 1);
  const changed = await json(
    'settings',
    '--level',
    'summary',
    '--persist',
    'false',
    '--traces',
    '20',
    '--origin',
    origin,
  );
  assert.equal(changed.settings.level, 'summary');
  assert.equal(changed.settings.traces, 20);
  assert.equal(traces.settings().level, 'summary');
  const refused = await cli('settings', '--level', 'loud', '--origin', origin);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^InvalidTraceSettings: .*level/);
  assert.equal(traces.settings().level, 'summary');
  assert.match((await cli('settings', '--origin', origin)).stdout, /^level: summary$/m);
  const cleared = await json('clear', '--origin', origin);
  assert.equal(cleared.retained, 0);
  assert.equal(traces.status().retained, 0);
  const empty = await cli('clear', '--origin', origin);
  assert.deepEqual(empty, { status: 0, stdout: 'Cleared every trace; 0 retained.\n', stderr: '' });
});

test('watch prints ended spans or traces that match its filters and stops after --count', async (t) => {
  const { origin } = await fixture(t);
  const first = await cli('watch', '--count', '1', '--origin', origin, '--json');
  assert.equal(first.status, 0, first.stderr);
  const lines = first.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const envelope = JSON.parse(lines[0]);
  assert.deepEqual([envelope.schemaVersion, envelope.ok, envelope.command], [1, true, 'watch']);
  assert.equal(envelope.result.type, 'span-end');
  assert.equal(envelope.result.span.name, 'Update x_item');
  assert.equal(first.stderr, '');

  const job = await cli('watch', '--count', '1', '--kind', 'JOB', '--origin', origin);
  assert.match(job.stdout, /^\S+ {2}job {2}ok {2}0 ms {2}Invented job {2}trace \S+$/m);
  const module = await cli('watch', '--count', '1', '--module', 'portal', '--origin', origin, '--json');
  assert.equal(JSON.parse(module.stdout).result.span.name, 'GET /watched');

  const ended = await cli('watch', '--trace-end', '--count', '1', '--entity', 'x_item', '--origin', origin, '--json');
  assert.equal(ended.status, 0, ended.stderr);
  const frame = JSON.parse(ended.stdout).result;
  assert.equal(frame.type, 'trace-end');
  assert.equal(frame.trace.root.name, 'GET /watched');
  assert.equal(frame.trace.spanCount, 2);
  const human = await cli('watch', '--trace-end', '--count', '1', '--kind', 'job', '--origin', origin);
  assert.match(human.stdout, /^\S+ {2}ok {2}0 ms {2}1 span {2}0 errors {2}Invented job {2}trace \S+$/m);
});

// @test-kind contract: a module filter names one module, so web hooks and bus deliveries never mix in the live stream
test('watch filters messaging spans and traces by transport, module and trace prefix', async (t) => {
  const { origin } = await fixture(t, { endStream: true, delivery: true });
  for (const flags of [
    ['--kind', 'servicebus', '--module', 'messaging', '--trace-id', 'ABCDEF00'],
    ['--trace-end', '--kind', 'servicebus', '--module', 'messaging'],
  ]) {
    const result = await cli('watch', ...flags, '--origin', origin, '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).result.span.name, 'Send local/items');
  }
  for (const flags of [[], ['--trace-end']]) {
    const other = await cli('watch', ...flags, '--module', 'webhooks', '--origin', origin, '--json');
    assert.equal(other.stdout, '', 'a bus delivery is no web hook');
  }
  const unknown = await cli('watch', '--kind', 'webhook', '--origin', origin);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /kind must be one of .*servicebus.* \(got "webhook"\)/);
  const stats = await json('stats', '--module', 'messaging', '--origin', origin);
  assert.equal(stats.byKind.servicebus.count, 4, 'one delivery for each watch that reached the stream');
  assert.equal(stats.byKind.webhook, undefined);
});

// @test-kind contract: watch --has-errors reports failed steps, and a browser probe's 404 answer is not one
test('watch --has-errors skips a browser probe answered 404 and shows the failed steps', async (t) => {
  const { origin } = await fixture(t, { failures: true });
  // Span-end frames carry no trace, so a step matches by its own status; the probe's 404 root is the one error it skips.
  const failing = await cli('watch', '--count', '2', '--has-errors', 'true', '--origin', origin, '--json');
  assert.equal(failing.status, 0, failing.stderr);
  const names = failing.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).result.span.name);
  assert.deepEqual(names, ['Invented refusing step', 'Invented failing step']);
});

// @test-kind contract: watch --trace-end --result error lists an ok-root activity with a failed step and skips a probe
test('watch --trace-end --result error lists an ok-root activity with a failed step and skips a probe', async (t) => {
  const { origin } = await fixture(t, { failures: true });
  const failing = await cli('watch', '--trace-end', '--count', '2', '--result', 'error', '--origin', origin, '--json');
  assert.equal(failing.status, 0, failing.stderr);
  const traces = failing.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).result.trace);
  assert.deepEqual(
    traces.map((trace) => [trace.root.name, trace.result, trace.status]),
    [
      ['GET /refused', 'error', 'ok'],
      ['Invented failing step', 'error', 'error'],
    ],
  );
});

test('watch ends cleanly with one stream ended line when the runtime stops', async (t) => {
  const { origin } = await fixture(t, { endStream: true });
  const watched = await cli('watch', '--status', 'ok', '--origin', origin);
  assert.equal(watched.status, 0, watched.stderr);
  assert.deepEqual(
    watched.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('  ')[4]),
    ['Update x_item (x_item)', 'GET /watched', 'Invented job'],
  );
  assert.equal(watched.stderr, 'stream ended\n');
  const counted = await cli('watch', '--count', '5', '--origin', origin, '--json');
  assert.equal(counted.status, 0, counted.stderr);
  assert.equal(counted.stdout.trim().split('\n').length, 3);
  assert.equal(counted.stderr, 'stream ended\n');
});

test('the command rejects unknown flags, actions and misplaced options before connecting', async () => {
  const bogus = await cli('--bogus');
  assert.equal(bogus.status, 1);
  assert.match(bogus.stderr, /--bogus/);
  assert.equal(bogus.stdout, '');
  for (const [args, message] of [
    [['--bogus'], /--bogus/],
    [[], /Usage: paqvilo mirage trace list\|show \(TRACE_ID\|PREFIX\|--latest/],
    // An unknown subcommand is one line naming it and the valid ones; the usage is for --help.
    [
      ['inspect'],
      /^Unknown trace subcommand 'inspect'\. Choose list, show, spans, stats, settings, clear, flush, export, watch\.$/,
    ],
    [['show'], new RegExp(SHOW_USAGE)],
    [['show', 'abc'], new RegExp(SHOW_USAGE)],
    [['show', UNKNOWN_ID, '--latest'], new RegExp(SHOW_USAGE)],
    [['show', '--latest', '--page', '2'], /--page does not apply to trace show\./],
    [['show', '--latest', '--count', '1'], /--count must be a positive integer/],
    [['list', '--latest'], /--latest applies to trace show only/],
    [['list', 'extra'], /Unexpected argument: extra/],
    [['clear', '--kind', 'http'], /--kind filters list, spans, stats, export and watch only/],
    [['watch', '--page', '2'], /--page applies to list, spans, stats and export, not watch/],
    [['list', '--level', 'off'], /Settings flags belong to trace settings/],
    [['watch', '--count', '0'], /--count must be a positive integer/],
    [['list', '--trace-end'], /--trace-end applies to trace watch only/],
    [['list', '--format', 'ndjson'], /--format applies to trace export only/],
    [['stats', '--limit', '5'], /--limit applies to trace export only/],
    [['list', '--origin', 'https://example.invalid'], /loopback origin without credentials, path or query\.$/],
    [
      ['list', '--origin', 'http://127.0.0.1:1', '--site', 'invented'],
      /Use one of --origin, --config\/--site or --project\./,
    ],
    [['list', '--origin', 'http://127.0.0.1:1', '--project', 'invented.project.yml'], /Use one of --origin/],
  ]) {
    const value = await failure(...args);
    // An unknown option is unsupported_option in every command; trace's own refusals are InvalidArguments.
    assert.equal(value.error.code, args[0] === '--bogus' ? 'unsupported_option' : 'InvalidArguments', args.join(' '));
    assert.match(value.error.message, message, args.join(' '));
  }
  const help = await cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /paqvilo mirage trace .*--min-duration-ms N/s);
  assert.match(help.stdout, /--sort start\|duration\|spans\|errors/);
  assert.match(help.stdout, /--format json\|ndjson\|otlp/);
  assert.ok(
    help.stdout.includes(
      'trace list|show (TRACE_ID|PREFIX|--latest [filters])|spans|stats|settings|clear|flush|export|watch ',
    ),
  );
  assert.ok(help.stdout.includes('--record-id ID'));
  assert.ok(help.stdout.includes('--status ok|error|denied|cancelled|running'));
});

test('connectRuntime().trace answers the store views and null for unknown ids', async (t) => {
  const { origin, page, child, traces } = await fixture(t);
  const client = await connectRuntime({ origin });
  assert.equal((await client.trace.query({ entity: 'x_item' })).total, 1);
  assert.equal((await client.trace.spans({ traceId: page.traceId })).total, 2);
  assert.equal((await client.trace.tree(page.traceId)).root.spanId, page.spanId);
  assert.equal((await client.trace.span(page.spanId)).name, 'GET /invented');
  assert.equal(await client.trace.tree('invented-unknown'), null);
  assert.equal(await client.trace.span('invented-unknown'), null);
  assert.deepEqual(
    (await client.trace.ancestry(child.spanId)).map((span) => span.spanId),
    [page.spanId, child.spanId],
  );
  assert.deepEqual(await client.trace.ancestry(child.spanId), traces.ancestry(child.spanId));
  assert.deepEqual(await client.trace.ancestry('invented-unknown'), []);
  assert.equal((await client.trace.stats({ kind: 'http' })).count, 1);
  // A Date keeps its milliseconds: one millisecond after the trace started leaves it out.
  assert.equal((await client.trace.query({ from: new Date(START) })).total, 1);
  assert.equal((await client.trace.query({ from: new Date(START + 1) })).total, 0);
  assert.equal((await client.trace.query({ from: undefined, to: null })).total, 1);
  assert.equal((await client.trace.export()).traces.length, 1);
  assert.equal((await client.trace.export({ format: 'ndjson' }))[0].trace.traceId, page.traceId);
  assert.equal((await client.trace.export({ format: 'otlp' })).resourceSpans.length, 1);
  await assert.rejects(client.trace.export({ format: 'xml' }), { status: 400, code: 'InvalidTraceFilter' });
  assert.deepEqual(await client.trace.settings(), traces.settings());
  assert.equal((await client.trace.status()).retained, 1);
  assert.equal((await client.trace.configure({ level: 'off' })).level, 'off');
  assert.equal(traces.enabled, false);
  await assert.rejects(client.trace.configure({ level: 'loud' }), { status: 400, code: 'InvalidTraceSettings' });
  await assert.rejects(client.trace.query({ order: 'sideways' }), { status: 400, code: 'InvalidTraceFilter' });
  assert.equal((await client.trace.clear()).retained, 0);
  await assert.rejects(connectRuntime({ origin: 'http://127.0.0.1:1' }), { code: 'RuntimeUnreachable' });
});

test('connectRuntime().trace.subscribe follows the trace channel until the signal aborts or the runtime stops', async (t) => {
  const { origin } = await fixture(t);
  const client = await connectRuntime({ origin });
  const controller = new AbortController();
  const events = [];
  const unsubscribe = client.trace.subscribe(
    (event) => {
      events.push(event);
      if (event.type === 'span-end' && event.span.name === 'Invented job') controller.abort();
    },
    { signal: controller.signal },
  );
  assert.equal(typeof unsubscribe, 'function');
  await unsubscribe.closed;
  assert.equal(events[0].type, 'connected');
  assert.deepEqual(
    events.filter((event) => event.type === 'span-end').map((event) => event.span.name),
    ['Update x_item', 'GET /watched', 'Invented job'],
  );
  assert.equal(
    events.filter((event) => event.type === 'trace-end').length,
    2,
    'the watched request and the job each end a trace',
  );
  const stopped = client.trace.subscribe(() => {});
  stopped();
  await stopped.closed;

  const ending = await fixture(t, { endStream: true });
  const types = [];
  const closed = (await connectRuntime({ origin: ending.origin })).trace.subscribe((event) => types.push(event.type));
  await closed.closed;
  assert.equal(types.at(-1), 'trace-end');
  const failing = client.trace.subscribe(() => {
    throw new Error('Invented listener failure.');
  });
  await assert.rejects(failing.closed, /Invented listener failure/);
  assert.throws(() => client.trace.subscribe(null), TypeError);
});

test('show resolves --latest, a unique id prefix and the filters, and refuses an ambiguous or unknown id', async (t) => {
  const { origin, page, traces } = await fixture(t);
  const FIRST = 'aaaaaaaa-0000-4000-8000-000000000001';
  const SECOND = 'aaaaaaaa-0000-4000-8000-000000000002';
  traces.start({ kind: 'http', name: 'GET /first', traceId: FIRST }).end();
  traces.start({ kind: 'http', name: 'GET /second', traceId: SECOND }).end();
  assert.match((await cli('show', '--latest', '--origin', origin)).stdout, /^GET \/second \[http\] ok 0 ms$/m);
  const filtered = await cli('show', '--latest', '--host', 'power-pages', '--origin', origin);
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.match(filtered.stdout, /^GET \/invented \[http\] ok 4 ms$/m);
  const prefix = await cli('show', page.traceId.slice(0, 8), '--origin', origin);
  assert.equal(prefix.status, 0, prefix.stderr);
  assert.match(prefix.stdout, /^GET \/invented \[http\] ok 4 ms$/m);
  assert.equal((await json('show', SECOND, '--origin', origin)).trace.traceId, SECOND);
  const HYPHENATED = 'cccccccc-1111-4000-8000-000000000003';
  traces.start({ kind: 'http', name: 'GET /hyphenated', traceId: HYPHENATED }).end();
  assert.equal((await json('show', 'cccccccc-1111', '--origin', origin)).trace.traceId, HYPHENATED);

  const ambiguous = await failure('show', 'aaaaaaaa', '--origin', origin);
  assert.deepEqual(ambiguous.error, {
    code: 'AmbiguousTraceId',
    message: 'aaaaaaaa begins 2 retained trace ids; give more characters.',
  });
  const ambiguousHuman = await cli('show', 'aaaaaaaa', '--origin', origin);
  assert.equal(ambiguousHuman.status, 1);
  assert.equal(ambiguousHuman.stderr, 'aaaaaaaa begins 2 retained trace ids; give more characters.\n');
  assert.deepEqual((await failure('show', 'bbbbbbbb', '--origin', origin)).error, {
    code: 'TraceNotFound',
    message: notRetained('bbbbbbbb'),
  });
  assert.deepEqual((await failure('show', '--latest', '--host', 'standalone', '--origin', origin)).error, {
    code: 'TraceNotFound',
    message: 'No retained trace matches the filters.',
  });
});

test('--project reaches the runtime its discovery record names and refuses a project without one', async (t) => {
  const { origin } = await fixture(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'inv-trace-project-'));
  ownedFixture(t).add(() => removeFixtureDirectory(dir));
  const project = path.join(dir, 'invented.project.yml');
  await fs.writeFile(project, '');
  const discoveryRoot = path.join(dir, '.paqvilo', 'simulator');
  await fs.mkdir(discoveryRoot, { recursive: true });
  await fs.writeFile(
    path.join(discoveryRoot, `session-${process.pid}.json`),
    JSON.stringify({ pid: process.pid, project, sourceDir: null, url: origin }),
  );
  assert.equal((await json('list', '--project', project)).total, 1);
  // An existing project file that no running runtime serves.
  const other = path.join(dir, 'other', 'invented.project.yml');
  await fs.mkdir(path.dirname(other));
  await fs.writeFile(other, '');
  assert.deepEqual((await failure('list', '--project', other)).error, {
    code: 'RuntimeUnreachable',
    message:
      'No running runtime discovered for this project; start it with paqvilo mirage serve --project FILE or pass --origin.',
  });
});

// @test-kind contract: an activity with a failed step reads error and names its root status, in list and show
test('a failed step fails its activity: stats count it in Roots and list shows the failed steps', async (t) => {
  const { origin, traces, page } = await fixture(t);
  traces
    .start({ kind: 'job', name: 'Invented failing step', traceId: page.traceId, parentSpanId: page.spanId })
    .end({ status: 'error' });
  assert.match((await cli('stats', '--origin', origin)).stdout, /^Roots: 1 trace, .*1 failed/m);
  const failing = await cli('stats', '--has-errors', 'true', '--origin', origin);
  assert.equal(failing.status, 0, failing.stderr);
  const overall = /^Overall: (\d+) spans?, (\d+) errors?,/m.exec(failing.stdout);
  assert.ok(overall, failing.stdout);
  assert.ok(Number(overall[1]) > Number(overall[2]), failing.stdout);
  const listed = await cli('list', '--origin', origin);
  assert.match(listed.stdout.split('\n')[0], /\bRESULT\b/);
  assert.match(listed.stdout, /^\S.*\berror \(root ok\)\s/m);
  assert.match((await cli('show', page.traceId, '--origin', origin)).stdout, /^Trace [0-9a-f-]+: error \(root ok\), /m);
  const failedActivities = await json('list', '--result', 'error', '--origin', origin);
  const activity = failedActivities.items.find((item) => item.traceId === page.traceId);
  assert.ok(activity, 'the failed activity is listed');
  assert.equal(activity.result, 'error');
  assert.equal(activity.status, 'ok');
});

test('trace help lists exactly the hosts the host filter accepts', () => {
  const listed = /--host ([a-z|-]+)/.exec(mirageToolHelp('trace'))?.[1].split('|');
  assert.deepEqual(listed, [...TRACE_HOSTS]);
});

test('an unknown trace subcommand is named with the list of subcommands', async () => {
  const outcome = await cli('bogus');
  assert.equal(outcome.status, 1, outcome.stderr);
  assert.match(
    outcome.stderr,
    /^Unknown trace subcommand 'bogus'\. Choose list, show, spans, stats, settings, clear, flush, export, watch\.\n/,
  );
});

test('a server that is not a Mirage runtime is named as such, with how to select a runtime', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html>Not found</html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const value = await failure('list', '--origin', origin);
  assert.equal(value.error.code, 'RuntimeNotMirage');
  assert.ok(value.error.message.includes(`answers at ${origin} (HTTP 404)`), value.error.message);
  assert.match(value.error.message, /--origin URL, --project FILE, or --config FILE --site ID/);
});
