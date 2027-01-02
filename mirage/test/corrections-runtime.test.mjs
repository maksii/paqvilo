// @test-kind contract: a runtime serves corrected records, names the applied corrections in x-sim-corrections, and follows its files and the switch (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { correctionsHeader } from '../lib/corrections-report.mjs';
import { correctionsSite, DEFECT, entry, REPAIRED } from './support/corrections-site.mjs';

const HEADER = 'x-sim-corrections';
const dialog = (given) =>
  entry({
    id: 'dialog',
    target: { contentsnippet: 'Site/SignIn/DialogEnabled' },
    expect: 'false',
    set: 'true',
    ...given,
  });
const quotes = entry({
  id: 'quotes',
  target: { webtemplate: 'Orders - Reports' },
  replace: [{ find: DEFECT, with: REPAIRED }],
});

async function runtime(t, entries, { corrections, profiles, ...options } = {}) {
  const site = await correctionsSite(t);
  await site.writeCorrections(entries);
  const start = () =>
    createSimulator({
      sourceDir: site.sourceDir,
      projectRoot: site.root,
      stateFile: path.join(site.root, 'state/state.json'),
      solutionRoots: [path.join(site.root, 'solution')],
      corrections: { ...resolveCorrections('corrections/site.yml', site.root), ...corrections },
      ...(profiles ? { deploymentProfiles: { default: 'dev', ...site.deploymentProfiles } } : {}),
      port: 0,
      watch: false,
      ...options,
    });
  const app = await start();
  site.onCleanup(() => app.close());
  const get = async (url, init) => {
    const response = await fetch(app.url + url, init);
    const text = await response.text();
    return {
      status: response.status,
      applied: response.headers.get(HEADER),
      text,
      value: /<b>(.*?)<\/b>/.exec(text)?.[1],
    };
  };
  const api = async (url, method = 'GET', body) => {
    const response = await fetch(`${app.url}/_sim/api${url}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...site, app, start, get, api };
}

test('a page shows the corrected records and every portal answer names the corrections', async (t) => {
  const { get, app } = await runtime(t, [dialog(), quotes]);
  const page = await get('/');
  assert.equal(page.value, 'true');
  assert.equal(page.applied, 'dialog, quotes');
  for (const [name, url] of Object.entries({ json: '/_api/x_orders', file: '/theme.css', missing: '/none' }))
    assert.equal((await get(url)).applied, 'dialog, quotes', name);
  assert.equal((await get('/_sim/api/state?summary=1')).applied, null, 'the administration is no portal answer');
  assert.equal(app.state({ summary: true }).status.corrections.line, 'Corrections: 2 applied (2 fix defects)');
});

test('corrected pages with live data keep the header and give a warning, and hosted answers have no header', async (t) => {
  // No hosted site is contacted: the bridge answers every request itself.
  const liveBridge = {
    origin: 'https://portal.example.invalid',
    configure() {},
    status: () => ({ connected: true }),
    async close() {},
    request: async () => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from('hosted') }),
  };
  const { get, api } = await runtime(t, [dialog()], { liveBridge });
  const use = async (mode, pageMode) => {
    const { status } = await api('/config', 'PATCH', { mode, pageMode });
    assert.equal(status, 200);
    const { body } = await api('/diagnostics');
    const warnings = JSON.stringify(body).match(/CORRECTIONS_WITH_LIVE_DATA/g)?.length ?? 0;
    return { page: (await get('/')).applied, data: (await get('/_api/x_orders')).applied, warns: warnings > 0 };
  };
  assert.deepEqual(await use('live', 'local'), { page: 'dialog', data: null, warns: true });
  assert.deepEqual(await use('local', 'live'), { page: null, data: 'dialog', warns: false });
  assert.deepEqual(await use('live', 'live'), { page: null, data: null, warns: false });
  assert.deepEqual(await use('local', 'local'), { page: 'dialog', data: 'dialog', warns: false });
});

test('without an applied correction no answer has the header', async (t) => {
  const { get } = await runtime(t, [dialog({ expect: 'other' })]);
  assert.deepEqual(await get('/').then(({ value, applied }) => ({ value, applied })), {
    value: 'false',
    applied: null,
  });
});

test('a long header is cut with the number of the others', () => {
  const ids = Array.from({ length: 300 }, (_, index) => `correction-${index}`);
  const value = correctionsHeader(ids);
  assert.ok(value.length < 2100);
  assert.match(value, /, \+\d+ more$/);
  assert.equal(value.split(', ').length - 1 + Number(/\+(\d+) more$/.exec(value)[1]), 300);
});

test('a manual override in the administration goes over a correction', async (t) => {
  const { get, api } = await runtime(t, [dialog()]);
  const { status, body } = await api('/config', 'PATCH', {
    portalOverrides: { snippets: { 'Site/SignIn/DialogEnabled': 'manual' } },
  });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal((await get('/')).value, 'manual');
});

test('a changed corrections file is read again without a restart', async (t) => {
  const { app, get, writeCorrections } = await runtime(t, [dialog()]);
  assert.equal((await get('/')).value, 'true');
  await writeCorrections([dialog({ id: 'renamed', set: 'later' })]);
  await app.reload();
  assert.deepEqual(await get('/').then(({ value, applied }) => ({ value, applied })), {
    value: 'later',
    applied: 'renamed',
  });
});

test('a watching runtime follows its corrections file, also one outside the portal', async (t) => {
  const { app, get, writeCorrections } = await runtime(t, [dialog()], { watch: true });
  const events = await fetch(`${app.url}/__sim/events`, { signal: t.signal });
  await writeCorrections([dialog({ set: 'watched' })]);
  for await (const _event of events.body) if (app.portal.snippets['Site/SignIn/DialogEnabled'] === 'watched') break;
  assert.equal((await get('/')).value, 'watched');
});

test('a corrections file that becomes invalid keeps the last good content', async (t) => {
  const { app, get, write } = await runtime(t, [dialog()]);
  await write('corrections/site.yml', 'corrections: [');
  await assert.rejects(app.reload(), /not valid JSON or YAML/);
  assert.equal((await get('/')).value, 'true');
});

test('the switch in the administration applies at once, is kept with the pin and goes with it', async (t) => {
  const { api, get, app, start, onCleanup } = await runtime(t, [dialog()]);
  assert.equal((await api('/environment/profiles', 'PUT', { corrections: 'none' })).status, 200);
  assert.deepEqual(await get('/').then(({ value, applied }) => ({ value, applied })), {
    value: 'false',
    applied: null,
  });
  const { corrections } = (await api('/environment')).body;
  assert.equal(corrections.apply, 'none');
  assert.equal(corrections.entries[0].status, 'not-selected');
  await app.close();
  const second = await start();
  onCleanup(() => second.close());
  assert.equal(second.state({ summary: true }).status.corrections.apply, 'none', 'the next start keeps it');
});

test('the switch keeps the pinned profile, and a pinned profile keeps the switch', async (t) => {
  const { api } = await runtime(t, [dialog({ expect: 'dev' })], { profiles: true });
  await api('/environment/profiles', 'PUT', { profile: 'test' });
  await api('/environment/profiles', 'PUT', { corrections: 'faithful' });
  const { body } = await api('/environment');
  assert.equal(body.profileSelection.profile, 'test');
  assert.equal(body.corrections.apply, 'faithful');
  await api('/environment/profiles', 'PUT', null);
  const reset = (await api('/environment')).body;
  assert.equal(reset.profileSelection.profile, 'dev');
  assert.equal(reset.corrections.apply, 'all');
});

test('a value stated at the start goes over the saved one', async (t) => {
  const { app, get } = await runtime(t, [dialog()], { corrections: { apply: 'faithful' } });
  assert.equal((await get('/')).value, 'false');
  assert.equal(app.state({ summary: true }).status.corrections.apply, 'faithful');
});

test('a profile switch evaluates the corrections for the new profile', async (t) => {
  const { api, get } = await runtime(t, [dialog({ expect: 'dev', set: 'corrected', profiles: ['dev'] })], {
    profiles: true,
  });
  assert.equal((await get('/')).value, 'corrected');
  await api('/environment/profiles', 'PUT', { profile: 'test' });
  assert.deepEqual(await get('/').then(({ value, applied }) => ({ value, applied })), { value: 'test', applied: null });
});

test('a runtime without corrections refuses the switch', async (t) => {
  const { app, api } = await runtime(t, [], { corrections: { files: [] } });
  const { status, body } = await api('/environment/profiles', 'PUT', { corrections: 'none' });
  assert.equal(status, 501);
  assert.match(body.error.message, /No corrections are configured/);
  assert.equal(app.state({ summary: true }).status.corrections?.configured ?? 0, 0);
});

test('a refused correction stops the start with its message', async (t) => {
  await assert.rejects(runtime(t, [dialog({ reason: '' })]), {
    code: 'InvalidCorrections',
    message: /'dialog'.*needs a reason/,
  });
});

test('Activity names the correction of a source that a page used', async (t) => {
  const { app, api, get } = await runtime(t, [quotes]);
  await get('/');
  const traces = (await api('/trace?limit=50')).body;
  const { traceId } = traces.items.find((item) => item.kind === 'http' && /GET \/$/.test(item.name)) ?? traces.items[0];
  const { spans } = (await api(`/trace/id/${traceId}`)).body;
  const refs = [...new Set(spans.map((span) => span.attributes?.sourceRefId).filter(Boolean))];
  assert.ok(refs.length, 'the page has sources');
  const { items } = (await api(`/render-sources?refs=${refs.join(',')}`)).body;
  const source = items.find((item) => item.name === 'Orders - Reports');
  assert.equal(source.correction, 'quotes');
  assert.equal(path.basename(source.file), 'site.yml');
  assert.ok(items.every((item) => item === source || item.correction === undefined));
  assert.ok(app.url);
});
