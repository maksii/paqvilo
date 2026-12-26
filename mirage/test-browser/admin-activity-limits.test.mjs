// @test-kind contract: keyboard paging and recovery of partial source lookups in the Mirage Activity workspace.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loopbackServer, serveAdminFile, sharedAdminBrowser, workspaceSettled } from './shared-browser.mjs';

const adminPage = sharedAdminBrowser();
const fixture = async (name) =>
  JSON.parse(await readFile(new URL('../test/fixtures/' + name, import.meta.url), 'utf8'));
const { pageTree, state, audit } = await fixture('activity-sample.json');
const { settings } = await fixture('trace-sample.json');

function tree(traceId, count) {
  const spans = Array.from({ length: count }, (_, i) => ({
    ...pageTree.spans[2],
    traceId,
    spanId: 'span-' + i,
    sequence: i + 1,
    parentSpanId: null,
    name: 'Template ' + i,
    attributes: { sourceRefId: 'tpl-' + i },
    durationMs: (i + 1) * (traceId === 'fx-b' ? 2 : 1),
    depth: 0,
    children: [],
  }));
  if (traceId === 'fx-b') Object.assign(spans.at(-1), { status: 'running', durationMs: null });
  return { ...pageTree, spans, children: spans, trace: { ...pageTree.trace, spanCount: count, traceId } };
}

const answers = {
  '/state': { ...state, config: {}, data: {} },
  '/status': state.status,
  '/trace/settings': settings,
  '/trace/id/fx-a': tree('fx-a', 26),
  '/trace/id/fx-b': tree('fx-b', 26),
  '/trace/id/fx-page': tree('fx-page', 101),
  '/trace': { items: [{ ...pageTree.trace, root: pageTree.root }], total: 1, page: 1, pageSize: 10, pageCount: 1 },
  '/audit': audit,
};
const focused = (locator) => locator.evaluate((node) => node.matches(':focus'));
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

async function activityHost(t, { pageTree, failBatch, responses = answers }) {
  const batches = [];
  const { origin } = await loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!url.pathname.startsWith('/__sim/api/')) return serveAdminFile(res, url);
    const path = url.pathname.slice('/__sim/api'.length);
    res.setHeader('content-type', 'application/json');
    if (path === '/trace/id/fx-page') return res.end(JSON.stringify(pageTree));
    if (path !== '/render-sources') return res.end(JSON.stringify(responses[path] ?? {}));
    const refs = url.searchParams.get('refs').split(',');
    batches.push(refs.length);
    if (batches.length === failBatch)
      return res.writeHead(500).end(JSON.stringify({ error: 'Source service offline' }));
    const items = refs.map((id) => ({ id, path: id + '.html', line: 7 }));
    res.end(JSON.stringify({ items, missing: [] }));
  });
  return { origin, batches };
}

test('Back leaves the comparison and Forward reads both activities again', async (t) => {
  const responses = { ...answers };
  const { origin } = await activityHost(t, { responses });
  const page = await adminPage(t, origin);
  const reads = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.includes('/trace/id/')) reads.push(path.split('/').at(-1));
  });
  await page.goto(origin + '/__sim/#activity');
  await workspaceSettled(page);
  const box = page.locator('[data-ui-section="activity:compare"]');
  await page.goto(origin + '/__sim/#activity?compare=fx-a,fx-b');
  await box.getByText(/25 completed/).waitFor();
  await page.goBack();
  await box.waitFor({ state: 'detached' });
  await workspaceSettled(page);
  responses['/trace/id/fx-a'] = tree('fx-a', 10);
  responses['/trace/id/fx-b'] = tree('fx-b', 10);
  await page.goForward();
  await box.waitFor();
  await workspaceSettled(page);
  assert.deepEqual(reads.sort(), ['fx-a', 'fx-a', 'fx-b', 'fx-b']);
  assert.match(await box.innerText(), /9 completed/);
});

test('large render lists find the last source by path without mounting thousands of rows', async (t) => {
  const { origin, batches } = await activityHost(t, { pageTree: tree('fx-page', 5000) });
  const page = await adminPage(t, origin, { viewport: { width: 320, height: 740 } });
  await page.goto(origin + '/__sim/#activity/fx-page?detail=rendered');
  await page.locator('.ui-source').first().waitFor();
  assert.equal(await page.locator('.ui-source').count(), 10);
  const search = page.getByRole('searchbox', { name: 'Search steps and sources' });
  await search.focus();
  await page.keyboard.type('Template 4999');
  assert.equal(await search.inputValue(), 'Template 4999');
  assert.equal(await page.locator('.ui-source').count(), 1);
  await search.fill('tpl-4999.html');
  await page.getByText('tpl-4999.html:7', { exact: true }).waitFor();
  assert.equal(await page.locator('.ui-source').count(), 1);
  assert.ok(await focused(search));
  assert.ok(await fits(page));
  assert.deepEqual(batches, Array(50).fill(100));
});

for (const width of [1440, 390, 320]) {
  test(`Activity pages through all matches and retries unavailable sources by keyboard at ${width}px`, async (t) => {
    const { origin, batches } = await activityHost(t, { pageTree: answers['/trace/id/fx-page'], failBatch: 2 });
    const page = await adminPage(t, origin, { viewport: { width, height: 844 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin + '/__sim/#activity?compare=fx-a,fx-b');
    const box = page.locator('[data-ui-section="activity:compare"]');
    const next = box.getByRole('button', { name: 'Next', exact: true });
    await next.press('Enter');
    assert.match(await box.innerText(), /Page 2 of 3/);
    assert.ok(await focused(next));
    await page.keyboard.press('Space');
    assert.match(await box.innerText(), /25 results · Page 3 of 3/);
    assert.match(await box.locator('table').innerText(), /Template 0\b/);
    const durationLines = await box
      .locator('tbody tr:first-child td:is(:nth-child(2), :nth-child(3))')
      .evaluateAll((cells) =>
        cells.map((cell) => {
          const value = document.createRange();
          value.setStart(cell.firstChild, 0);
          value.setEnd(cell.firstChild, cell.textContent.indexOf(' '));
          return value.getClientRects().length;
        }),
      );
    assert.deepEqual(durationLines, [1, 1], 'Each duration keeps its digits together');
    assert.ok(await focused(box.getByRole('button', { name: 'Previous', exact: true })));
    assert.ok(await fits(page));
    await page.keyboard.press('Enter');
    assert.match(await box.innerText(), /Page 2 of 3/);

    await page.goto(origin + '/__sim/#activity/fx-page?detail=rendered');
    await page.getByText(/Open Tools and select Refresh to retry/).waitFor();
    assert.equal(await page.locator('.ui-source').count(), 100);
    const gap = await page
      .locator('[data-table="activity-rendered"] tbody tr')
      .first()
      .evaluate(
        (row) =>
          row.querySelector('.ui-source').getBoundingClientRect().left -
          row.querySelector('.ui-badge').getBoundingClientRect().right,
      );
    assert.ok(gap >= 4, `Only ${gap}px between the step badge and source at ${width}px`);
    assert.equal(await page.getByText('Source unavailable', { exact: true }).count(), 1);
    await page.locator('#activity-tools-trigger').press('Enter');
    await page.locator('#activity-refresh').press('Enter');
    await page.getByText('tpl-100.html:7', { exact: true }).waitFor();
    assert.equal(await page.locator('.ui-source').count(), 101);
    assert.equal(await page.getByText('Source unavailable', { exact: true }).count(), 0);
    assert.ok(await fits(page));

    await page.goto(origin + '/__sim/#activity?tab=pages');
    await page.locator('[data-activity-sources]').first().press('Enter');
    await page.locator('#activity-page-sources').getByText('tpl-100.html:7', { exact: true }).waitFor();
    assert.deepEqual(batches, [100, 1, 100, 1, 100, 1]);
    assert.ok(await fits(page));
    assert.deepEqual(errors, []);
  });
}

function comparisonTree(traceId, count) {
  const data = tree(traceId, count);
  const { spans } = data;
  for (const span of spans)
    Object.assign(span, { kind: 'render-template', status: 'ok', durationMs: 1, attributes: {} });
  const children = spans.slice();
  if (count === 5000) {
    // The same sibling name crosses a page boundary. Its second occurrence alone changed.
    for (const child of children.splice(9, 3).reverse()) {
      Object.assign(child, { parentSpanId: spans[8].spanId, name: 'Repeated <step>', depth: 1 });
      spans[8].children.push(child);
    }
    spans[10].durationMs = traceId === 'fx-b' ? 15 : 10;
    spans[11].name += '#2';
    spans.at(-1).name = 'Final step ' + 'x'.repeat(180) + traceId;
  }
  return { ...data, children };
}

test('5,000 steps per comparison stay searchable and preserve the original sibling order and deltas', async (t) => {
  const { origin } = await activityHost(t, {
    pageTree: comparisonTree('fx-page', 201),
    responses: {
      ...answers,
      '/trace/id/fx-a': comparisonTree('fx-a', 5000),
      '/trace/id/fx-b': comparisonTree('fx-b', 5000),
    },
  });
  const page = await adminPage(t, origin, { viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin + '/__sim/#activity/fx-page?detail=rendered&compare=fx-a,fx-b');
  const comparison = page.locator('.ui-compare');
  await comparison.waitFor();
  await workspaceSettled(page);
  const unrelated = page.getByRole('searchbox', { name: 'Search steps and sources' });
  assert.equal(await unrelated.count(), 1);
  const timings = await unrelated.evaluate((input) => {
    const count = document.querySelectorAll('*').length;
    const ms = [];
    for (const q of ['T', 'Te', 'Tem', 'Temp', 'Templ']) {
      const field = document.querySelector('[data-table-search="' + input.dataset.tableSearch + '"]');
      field.focus();
      const start = performance.now();
      field.value = q;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      void document.body.offsetHeight;
      ms.push(Math.round(performance.now() - start));
    }
    return { count, ms };
  });
  t.diagnostic(JSON.stringify(timings));
  assert.equal(await unrelated.inputValue(), 'Templ');
  assert.equal(await comparison.locator('li').count(), 20);
  assert.match(await page.locator('[data-ui-section="activity:compare"]').innerText(), /4999 total · 4999 completed/);
  const a = comparison.getByRole('region', { name: /A · fx-a/ });
  const b = comparison.getByRole('region', { name: /B · fx-b/ });
  assert.match(await b.innerText(), /5000 results · Page 1 of 500/);
  assert.match(await b.locator('li li').innerText(), /Repeated <step>.*1\.00 ms.*±0\.00 ms/);
  const next = b.getByRole('button', { name: 'Next' });
  await next.press('Enter');
  assert.ok(await next.evaluate((button) => button.matches(':focus')));
  assert.match(await a.innerText(), /Page 1 of 500/);
  assert.match(await b.innerText(), /Page 2 of 500/);
  const first = await b.locator('li').first().innerText();
  assert.match(first, /Template 8/);
  assert.match(first, /Repeated <step>.*d1.*15\.0 ms.*\+5\.00 ms/);
  assert.match(await b.locator('li').nth(1).innerText(), /Repeated <step>#2.*±0\.00 ms/);
  for (const [side, label, width] of [
    [a, 'A', 1440],
    [b, 'B', 320],
  ]) {
    await page.setViewportSize({ width, height: 844 });
    const search = side.getByRole('searchbox', { name: 'Search steps in activity ' + label });
    await search.focus();
    await page.keyboard.type('Final step');
    assert.equal(await search.inputValue(), 'Final step');
    assert.ok(await search.evaluate((node) => node.matches(':focus')));
    assert.equal(await side.locator('li').count(), 1);
    assert.ok((await side.innerText()).includes('only in ' + label));
    assert.ok(
      await side
        .locator('li')
        .evaluate((row) => [row, ...row.querySelectorAll('*')].every((node) => node.scrollWidth <= node.clientWidth)),
    );
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  const filter = b.getByRole('searchbox');
  await filter.fill('no such <step>');
  assert.match(await b.getByRole('status').innerText(), /no such <step>/);
  await filter.fill('+5.00 ms');
  assert.equal(await b.locator('li').count(), 1);
  assert.match(await b.locator('li').innerText(), /Repeated <step>.*d1.*15\.0 ms.*\+5\.00 ms/);
  assert.match(await a.locator('li').innerText(), /only in A/);
  assert.deepEqual(errors, []);
});

async function liveSources(t, count) {
  const model = { revision: 1, ref: 'tpl-0', line: 1, reads: 0, batches: [] };
  const streams = new Map();
  const ready = Promise.withResolvers();
  const { spans } = tree('fx-page', count);
  const trace = { ...pageTree.trace, status: 'running', ended: false, spanCount: count };
  const responses = {
    ...answers,
    '/state': { ...answers['/state'], status: { ...state.status, revision: 1 } },
    '/trace': { ...answers['/trace'], items: [{ ...trace, root: pageTree.root }] },
  };
  const { origin } = await loopbackServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__sim/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: ready\ndata: ' + model.revision + '\n\n');
      streams.set(url.searchParams.get('events'), res);
      if (streams.has('span-end') && streams.has('trace-end')) ready.resolve();
      return;
    }
    if (!url.pathname.startsWith('/__sim/api/')) return serveAdminFile(res, url);
    const path = url.pathname.slice('/__sim/api'.length);
    res.setHeader('content-type', 'application/json');
    if (path.startsWith('/trace/id/')) {
      const traceId = path.split('/').at(-1);
      spans[0].name = 'Rendering ' + ++model.reads;
      spans[0].attributes.sourceRefId = model.ref;
      return res.end(JSON.stringify({ trace: { ...trace, traceId }, root: pageTree.root, spans, children: [] }));
    }
    if (path !== '/render-sources') return res.end(JSON.stringify(responses[path] ?? {}));
    const refs = url.searchParams.get('refs').split(',');
    model.batches.push(refs.length);
    if (model.hold === model.batches.length) {
      model.blocked.resolve();
      res.once('close', () => model.cancelled.resolve());
      return;
    }
    if (model.fail === model.batches.length)
      return res.writeHead(500).end(JSON.stringify({ error: 'Lookup interrupted' }));
    const items = refs.map((id) => ({ id, path: id + '.html', line: model.line }));
    return res.end(JSON.stringify({ items, missing: [] }));
  });
  const page = await adminPage(t, origin);
  await page.goto(origin + '/__sim/#activity/fx-page?detail=rendered&live=1');
  await page.getByText('tpl-0.html:1', { exact: true }).waitFor();
  await ready.promise;
  await page.getByText('Streaming', { exact: true }).waitFor();
  const span = () =>
    streams
      .get('span-end')
      .write('event: trace\ndata: ' + JSON.stringify({ type: 'span-end', span: { traceId: 'fx-page' } }) + '\n\n');
  async function next() {
    const marker = 'Rendering ' + (model.reads + 1);
    span();
    await page.locator('[data-table="activity-rendered"] tr').filter({ hasText: marker }).waitFor();
    await workspaceSettled(page);
  }
  const reload = () => streams.get('trace-end').write('event: reload\ndata: ' + ++model.revision + '\n\n');
  return { page, model, origin, next, span, reload };
}

test('Live retains 5,000 source locations over three span completions and reads only a changed reference', async (t) => {
  const { page, model, next } = await liveSources(t, 5000);
  assert.deepEqual(model.batches, Array(50).fill(100));
  for (let i = 0; i < 3; i++) await next();
  assert.equal(model.batches.length, 50);
  model.ref = 'changed';
  await next();
  assert.deepEqual(model.batches.slice(50), [1]);
  assert.equal(await page.getByText('changed.html:1', { exact: true }).count(), 1);
});

test('Live resumes an interrupted Refresh and retries only the unresolved batch', async (t) => {
  const { page, model, span, next } = await liveSources(t, 5000);
  model.batches.length = 0;
  model.line = 2;
  model.hold = 10;
  model.blocked = Promise.withResolvers();
  model.cancelled = Promise.withResolvers();
  await page.locator('#activity-tools-trigger').press('Enter');
  await page.locator('#activity-refresh').press('Enter');
  await model.blocked.promise;
  span();
  await model.cancelled.promise;
  await page.getByText('tpl-0.html:2', { exact: true }).waitFor();
  await workspaceSettled(page);
  assert.equal(model.batches.length, 51);
  model.fail = 52;
  model.ref = 'new';
  await next();
  assert.equal(await page.getByText(/Lookup interrupted/).count(), 1);
  await next();
  assert.equal(await page.getByText('new.html:2', { exact: true }).count(), 1);
  assert.deepEqual(model.batches.slice(51), [1, 1]);
});

test('closing a trace cancels an in-flight batch and reopening resolves every location again', async (t) => {
  const { page, model, origin } = await liveSources(t, 201);
  model.batches.length = 0;
  model.hold = 2;
  model.blocked = Promise.withResolvers();
  model.cancelled = Promise.withResolvers();
  await page.locator('#activity-tools-trigger').press('Enter');
  await page.locator('#activity-refresh').press('Enter');
  await model.blocked.promise;
  await page.locator('#activity-close-trace').press('Enter');
  await model.cancelled.promise;
  assert.deepEqual(model.batches, [100, 100]);
  model.line = 6;
  await page.goto(origin + '/__sim/#activity/fx-page?detail=rendered');
  await page.getByText('tpl-0.html:6', { exact: true }).waitFor();
  assert.deepEqual(model.batches, [100, 100, 100, 100, 1]);
});

test('source reload, workspace refresh and trace switches never reuse another version of the same id', async (t) => {
  const { page, model, origin, reload } = await liveSources(t, 101);
  model.line = 2;
  reload();
  await page.getByText('tpl-0.html:2', { exact: true }).waitFor();
  model.line = 3;
  await page.locator('#refresh').click();
  await page.getByText('tpl-0.html:3', { exact: true }).waitFor();
  model.line = 4;
  await page.goto(origin + '/__sim/#activity/fx-next?detail=rendered');
  await page.getByText('tpl-0.html:4', { exact: true }).waitFor();
  assert.deepEqual(model.batches, [100, 1, 100, 1, 100, 1, 100, 1]);
  // Passing through another activity's Steps tab must release the prior source lookup too.
  await page.goto(origin + '/__sim/#activity/fx-page');
  await page.locator('#activity-detail-title').waitFor();
  await workspaceSettled(page);
  model.line = 5;
  await page.goto(origin + '/__sim/#activity/fx-next?detail=rendered');
  await page.getByText(/^tpl-0\.html:\d+$/).waitFor();
  await workspaceSettled(page);
  assert.equal(await page.getByText('tpl-0.html:5', { exact: true }).count(), 1);
  assert.deepEqual(model.batches, [100, 1, 100, 1, 100, 1, 100, 1, 100, 1]);
});
