// @test-kind contract: Paqvilo's own testing API: portal sessions, their isolation and the session matrix against local runtimes; no native behaviour is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import path from 'node:path';
import os from 'node:os';
import { createSimulator } from '../server.mjs';
import { createPortalSession, runSessionMatrix, connectRuntime } from '../testing.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guid = (index) => `10000000-0000-0000-0000-${String(index).padStart(12, '0')}`;
async function fixture(t, { liveBridge, template } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-many-visitors-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const sources = {
    'website.yml': 'adx_name: Concurrent fixture\nadx_websiteid: site',
    'webrole.yml': '- adx_webroleid: reader\n  adx_name: Reader',
    'web-pages/home/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: main',
    'page-templates/Main.pagetemplate.yml': 'adx_pagetemplateid: main\nadx_webtemplateid: main',
    'web-templates/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'web-templates/Main.webtemplate.source.html':
      '<actor>{{user.id}}</actor>{% fetchxml own %}<fetch><entity name="widget"><attribute name="widgetid"></attribute></entity></fetch>{% endfetchxml %}<records>{% for row in own.results.entities %}{{row.widgetid}}{% endfor %}</records>',
    'sitesetting.yml':
      '- adx_sitesettingid: enabled\n  adx_name: Webapi/widget/enabled\n  adx_value: "true"\n- adx_sitesettingid: fields\n  adx_name: Webapi/widget/fields\n  adx_value: widgetid,name,owner',
  };
  if (template) sources['web-templates/Main.webtemplate.source.html'] = template;
  for (const [file, value] of Object.entries(sources)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), value);
  }
  const contacts = Array.from({ length: 10 }, (_, index) => ({
    contactid: guid(index + 1),
    fullname: 'Visitor ' + index,
    statecode: 0,
  }));
  const app = await createSimulator({
    sourceDir: dir,
    stateFile: path.join(dir, 'state.json'),
    port: 0,
    watch: false,
    liveBridge,
    initial: {
      version: 1,
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        widget: { entitySet: 'widgets', idColumn: 'widgetid', nameColumn: 'name' },
      },
      tables: {
        contact: contacts,
        widget: contacts.map((contact, index) => ({
          widgetid: guid(index + 101),
          name: 'Owned ' + index,
          owner: { id: contact.contactid, logical_name: 'contact' },
        })),
      },
      permissions: [
        {
          id: 'own',
          entity: 'widget',
          scope: 'contact',
          field: 'owner',
          roles: ['Reader'],
          operations: ['read', 'update'],
        },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        permissionSource: 'configured',
        identity: { roles: [] },
        contactRoles: contacts.map((contact) => ({ contactId: contact.contactid, roleId: 'reader' })),
        endpoints: [],
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  return { app, contacts };
}
// Hang guard only: ten visitor sessions that read and write through one runtime.
test(
  'ten cookie-isolated visitors read and write through real portal handlers without identity leakage',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { app, contacts } = await fixture(t),
      runtime = await connectRuntime({ origin: app.url }),
      sessions = await Promise.all(
        // No client deadline: ten visitors share one runtime, and how long a request waits on a busy host decides nothing.
        contacts.map((contact) =>
          runtime.createSession({ id: contact.contactid, contactId: contact.contactid, timeoutMs: 0 }),
        ),
      );
    ownedFixture(t).add(() => sessions.forEach((session) => session.close()));
    const cases = [
      {
        id: 'liquid',
        run: async (session, { index }) => {
          const expected = guid(Number(session.id.slice(-12)) + 100),
            response = await session.request('/');
          assert.equal(response.status, 200);
          const html = await response.text();
          assert.match(html, new RegExp(`<actor>${session.id}</actor>`));
          assert.match(html, new RegExp(`<records>${expected}</records>`));
          return { actor: session.id, record: expected, index };
        },
      },
      {
        id: 'read',
        run: async (session) => {
          const response = await session.json('/_api/widgets?$select=widgetid,name');
          assert.equal(response.status, 200);
          assert.deepEqual(
            response.body.value.map((row) => row.widgetid),
            [guid(Number(session.id.slice(-12)) + 100)],
          );
          return { actor: session.id, count: response.body.value.length };
        },
      },
      {
        id: 'update',
        run: async (session) => {
          const expected = guid(Number(session.id.slice(-12)) + 100),
            response = await session.json(`/_api/widgets(${expected})`, {
              method: 'PATCH',
              body: { name: 'Changed ' + session.id },
            });
          assert.equal(response.status, 204);
          return { actor: session.id, status: response.status };
        },
      },
    ];
    const report = await runSessionMatrix({ sessions, cases, concurrency: 10 });
    assert.equal(report.completed, 30, JSON.stringify(report.results.filter((row) => row.state !== 'completed')));
    assert.equal(report.failed, 0);
    assert.equal(report.peakConcurrency, 10);
    assert.deepEqual(
      report.results.slice(0, 10).map((row) => row.sessionId),
      contacts.map((contact) => contact.contactid),
    );
    assert.deepEqual(
      app.store.tableRows('widget').map((row) => row.name),
      contacts.map((contact) => 'Changed ' + contact.contactid),
    );
    const denied = await sessions[0].json(`/_api/widgets(${guid(102)})`, {
      method: 'PATCH',
      body: { name: 'Cross visitor' },
    });
    assert.equal(denied.status, 403);
    assert.equal(app.store.tableRows('widget')[1].name, 'Changed ' + contacts[1].contactid);
    const description = await sessions[0].session();
    assert.equal(description.contactId, contacts[0].contactid);
    assert.equal(Object.hasOwn(description, 'cookie'), false);
    assert.doesNotMatch(JSON.stringify(sessions[0]), /cookie|csrf/);
    const readEvidence = await sessions[1].json('/_api/widgets?$select=widgetid');
    assert.ok(readEvidence.auditId);
    const audit = await runtime.audit({ correlationId: readEvidence.auditId, contactId: contacts[1].contactid });
    assert.ok(audit.items.length);
    assert.ok(audit.items.every((item) => item.identity.contactId === contacts[1].contactid));
    assert.deepEqual(
      (await runtime.exportAudit({ correlationId: readEvidence.auditId, contactId: contacts[1].contactid })).items,
      audit.items,
    );
    assert.ok(Array.isArray((await runtime.diagnostics()).diagnostics));
    await sessions[0].signOut();
    assert.equal((await sessions[1].session()).contactId, contacts[1].contactid);
    assert.equal((await sessions[0].session()).signedIn, false);
    await assert.rejects(sessions[1].request('/_sim/api/state'), /administration/);
    await assert.rejects(sessions[1].request('https://example.invalid'), /relative/);
    await assert.rejects(sessions[1].request('/', { headers: { cookie: 'other' } }), /owned/);
    app.store.state.simulator.mode = 'live';
    await assert.rejects(createPortalSession({ origin: app.url }), /local Mirage/);
    assert.equal((await sessions[1].request('/')).status, 409);
  },
);
test('local-only visitor refuses outbound reads when mode changes during its render', async (t) => {
  let liveCalls = 0;
  const liveBridge = {
    origin: 'https://example.invalid',
    configure() {},
    status: () => ({ connected: true }),
    close: async () => {},
    request: async () => {
      liveCalls++;
      throw Error('Outbound request reached');
    },
    fetchXml: async () => {
      liveCalls++;
      throw Error('Outbound FetchXML reached');
    },
  };
  const query = '<fetch><entity name="widget"><attribute name="widgetid"></attribute></entity></fetch>',
    // The second read comes after the change of mode, which the first one makes.
    template = `{% fetchxml first %}${query}{% endfetchxml %}{{ first.results.entities.size }}{% fetchxml second %}${query}{% endfetchxml %}{{ second.results.entities.size }}`;
  const { app, contacts } = await fixture(t, { liveBridge, template }),
    visitor = await createPortalSession({ origin: app.url, contactId: contacts[0].contactid });
  ownedFixture(t).add(() => visitor.close());
  let changed = false;
  app.store.setPluginPipeline(({ stage }) => {
    if (stage === 40) {
      changed = true;
      app.store.state.simulator.mode = 'live';
    }
  });
  const response = await visitor.request('/');
  await response.text();
  assert.equal(changed, true);
  assert.equal(liveCalls, 0);
  assert.ok(app.store.state.simulator.mode === 'live');
});

test('documented identity scopes preserve cookie precedence and configured fallback after sign-out', async (t) => {
  const { app, contacts } = await fixture(t, { template: '<actor>{{user.id}}</actor>' });
  app.store.state.simulator.identity = { contactId: contacts[0].contactid, roles: [], roleSource: 'memberships' };
  const actor = async (headers) =>
    (await (await fetch(app.url, { headers })).text()).match(/<actor>(.*?)<\/actor>/)?.[1];
  assert.equal(await actor(), '');
  for (const scope of ['configured', 'all-requests']) {
    app.store.state.simulator.identityScope = scope;
    assert.equal(await actor(), contacts[0].contactid);
    const session = app.signIn(contacts[1].contactid);
    assert.equal(await actor({ cookie: session.cookieHeader }), contacts[1].contactid);
    const signedOut = await fetch(`${app.url}/_sim/api/session/sign-out`, {
      method: 'POST',
      headers: { cookie: session.cookieHeader, 'x-sim-csrf': app.csrf, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(signedOut.status, 200);
    assert.equal(await actor({ cookie: signedOut.headers.get('set-cookie').split(';', 1)[0] }), '');
    assert.equal(await actor(), contacts[0].contactid);
  }
  app.store.state.simulator.identityScope = 'sessions';
  assert.equal(await actor(), '');
});

// Hang guard only: it drives a runtime, the CLI or child processes through this file's fixtures; on a loaded slow host that is slow, not hung.
test(
  'runtime experiment controls change local policy and keep concurrent instances independent',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    // The two independent runtimes start concurrently; each owns its directory and closes before it is removed.
    const [left, right] = await Promise.all([fixture(t), fixture(t)]),
      [runtime, other] = await Promise.all([
        connectRuntime({ origin: left.app.url }),
        connectRuntime({ origin: right.app.url }),
      ]);
    const visitor = await runtime.createSession({ contactId: left.contacts[0].contactid }),
      otherVisitor = await other.createSession({ contactId: right.contacts[0].contactid });
    ownedFixture(t).add(() => {
      visitor.close();
      otherVisitor.close();
    });
    await runtime.setSiteSetting('Webapi/widget/enabled', 'False');
    assert.equal((await visitor.json('/_api/widgets?$select=widgetid')).status, 404);
    assert.equal((await otherVisitor.json('/_api/widgets?$select=widgetid')).status, 200);
    await runtime.resetSiteSetting('Webapi/widget/enabled');
    assert.equal((await visitor.json('/_api/widgets?$select=widgetid')).status, 200);
    await runtime.setPlatformSettings({ QueryLinkEntityLimit: 30 });
    assert.equal((await runtime.platformSettings()).find((item) => item.key === 'QueryLinkEntityLimit').value, 30);
    assert.equal((await other.platformSettings()).find((item) => item.key === 'QueryLinkEntityLimit').value, 15);
    await runtime.resetPlatformSetting('QueryLinkEntityLimit');
    const preset = {
      id: 'parallel-case',
      name: 'Parallel case',
      platformOverrides: { QueryLinkEntityLimit: 25 },
      portalOverrides: {
        settings: { 'Webapi/widget/enabled': 'False' },
        snippets: { 'Banner/Text': 'Local experiment' },
      },
    };
    await runtime.saveExperiment(preset);
    assert.equal((await runtime.experiments('parallel-case')).name, preset.name);
    assert.ok((await runtime.experiments()).some((item) => item.id === preset.id));
    await runtime.applyExperiment(preset.id);
    assert.equal((await visitor.json('/_api/widgets?$select=widgetid')).status, 404);
    assert.equal((await runtime.platformSettings()).find((item) => item.key === 'QueryLinkEntityLimit').value, 25);
    await runtime.resetSiteSetting('Webapi/widget/enabled');
    await runtime.resetSnippet('Banner/Text');
    await runtime.resetPlatformSetting('QueryLinkEntityLimit');
    await runtime.deleteExperiment(preset.id);
    assert.equal((await visitor.json('/_api/widgets?$select=widgetid')).status, 200);
    assert.equal(left.app.store.state.tables.widget.length, 10);
    assert.equal((await visitor.session()).contactId, left.contacts[0].contactid);
    assert.equal(right.app.store.state.tables.widget.length, 10);
  },
);

test('session matrix bounds concurrency, cancels without retries and serializes durable result callbacks', async () => {
  const visitors = Array.from({ length: 10 }, (_, index) => ({ id: 'visitor' + index, request: () => {} })),
    controller = new AbortController();
  let calls = 0,
    recording = 0,
    peakRecording = 0;
  const report = await runSessionMatrix({
    sessions: visitors,
    cases: [
      {
        id: 'one',
        run: async (_session, { signal }) => {
          calls++;
          await new Promise((resolve) => setTimeout(resolve, 2));
          if (calls === 3) controller.abort();
          return signal.aborted;
        },
      },
    ],
    concurrency: 3,
    signal: controller.signal,
    onResult: async () => {
      recording++;
      peakRecording = Math.max(peakRecording, recording);
      await new Promise((resolve) => setTimeout(resolve, 1));
      recording--;
    },
  });
  assert.equal(calls, 3);
  assert.equal(report.started, 3);
  assert.equal(report.unstarted, 7);
  assert.equal(report.aborted, true);
  assert.equal(peakRecording, 1);
  await assert.rejects(
    runSessionMatrix({ sessions: [visitors[0], visitors[0]], cases: [{ id: 'x', run: () => {} }] }),
    /unique/,
  );
  await assert.rejects(
    runSessionMatrix({ sessions: visitors, cases: [{ id: 'x', run: () => {} }], maxCells: 2 }),
    /bound/,
  );
  let executed = 0;
  const failed = await runSessionMatrix({
    sessions: visitors,
    cases: [
      {
        id: 'x',
        run: () => {
          executed++;
          throw Object.assign(new Error('secret'), { code: 'ExpectedFault' });
        },
      },
    ],
    concurrency: 1,
    failFast: true,
  });
  assert.equal(executed, 1);
  assert.equal(failed.failed, 1);
  assert.equal(failed.unstarted, 9);
  assert.equal(failed.results[0].errorCode, 'ExpectedFault');
  assert.doesNotMatch(JSON.stringify(failed), /secret/);
});
test("parallel matrix preserves each visitor's dependent case order despite uneven latency", async () => {
  const visitors = Array.from({ length: 10 }, (_, index) => ({ id: String(index), request: () => {} })),
    active = new Set(),
    finished = new Map();
  const cases = Array.from({ length: 5 }, (_, caseIndex) => ({
    id: 'step' + caseIndex,
    run: async (visitor) => {
      assert.equal(active.has(visitor.id), false, 'A visitor cannot overlap its cases');
      assert.equal(finished.get(visitor.id) ?? 0, caseIndex, 'Cases retain declared dependency order');
      active.add(visitor.id);
      await new Promise((resolve) => setTimeout(resolve, Number(visitor.id) % 3));
      active.delete(visitor.id);
      finished.set(visitor.id, caseIndex + 1);
    },
  }));
  const report = await runSessionMatrix({ sessions: visitors, cases, concurrency: 32 });
  assert.equal(report.failed, 0);
  assert.equal(report.completed, 50);
  assert.equal(report.peakConcurrency, 10);
  assert.ok([...finished.values()].every((value) => value === 5));
});

test('visitor cookies persist with path/deletion scope and pending requests protect identity controls', async () => {
  const requests = [];
  let resolvePending;
  const fetchImpl = async (url, options) => {
    const pathname = new URL(url).pathname,
      headers = new Headers(options.headers);
    requests.push({ pathname, cookie: headers.get('cookie') });
    if (pathname === '/_sim/api/status')
      return Response.json({ csrf: 'fixture-csrf', mode: 'local', pageMode: 'local' });
    if (pathname === '/form/start') {
      const response = Response.json({ started: true });
      response.headers.append('set-cookie', 'fixture-visitor=visitor-one; Path=/; HttpOnly');
      response.headers.append('set-cookie', 'fixture-step=step-one; Path=/form');
      response.headers.append('set-cookie', 'foreign=ignored; Domain=example.invalid; Path=/');
      return response;
    }
    if (pathname === '/form/expire') {
      const response = Response.json({ expired: true });
      response.headers.append('set-cookie', 'fixture-step=; Path=/form; Max-Age=0');
      return response;
    }
    if (pathname === '/pending')
      return new Promise((resolve) => {
        resolvePending = () => resolve(Response.json({ complete: true }));
      });
    return Response.json({ cookie: headers.get('cookie') });
  };
  const visitor = await createPortalSession({ origin: 'http://127.0.0.1:8787', fetchImpl });
  await visitor.json('/form/start');
  assert.equal((await visitor.json('/form/check')).body.cookie, 'fixture-step=step-one; fixture-visitor=visitor-one');
  assert.equal((await visitor.json('/outside')).body.cookie, 'fixture-visitor=visitor-one');
  await visitor.json('/form/expire');
  assert.equal((await visitor.json('/form/check')).body.cookie, 'fixture-visitor=visitor-one');
  const pending = visitor.request('/pending');
  await Promise.resolve();
  assert.throws(
    () => visitor.close(),
    (error) => error.code === 'PortalSessionBusy',
  );
  await assert.rejects(visitor.signOut(), (error) => error.code === 'PortalSessionBusy');
  resolvePending();
  await pending;
  visitor.close();
  assert.throws(
    () => visitor.session(),
    (error) => error.code === 'PortalSessionClosed',
  );
  assert.ok(requests.every((request) => !request.cookie?.includes('foreign')));
});

test('a session with timeoutMs 0 sets no client deadline: its request outlives one that a 1 ms deadline ended', async () => {
  const held = [];
  const fetchImpl = (url, init) =>
    new URL(url).pathname === '/held'
      ? new Promise((resolve, reject) => {
          held.push(() => resolve(Response.json({ answered: true })));
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        })
      : Response.json({ csrf: 'fixture-csrf', mode: 'local', pageMode: 'local' });
  const origin = 'http://127.0.0.1:8787';
  const unbounded = await createPortalSession({ origin, fetchImpl, timeoutMs: 0 }),
    bounded = await createPortalSession({ origin, fetchImpl, timeoutMs: 1 });
  let settled = false;
  const waiting = unbounded.json('/held').finally(() => (settled = true));
  await assert.rejects(bounded.json('/held'), { name: 'TimeoutError' });
  assert.equal(settled, false, 'the request without a client deadline is still waiting');
  held[0]();
  assert.deepEqual((await waiting).body, { answered: true });
  await assert.rejects(createPortalSession({ origin, fetchImpl, timeoutMs: -1 }), { code: 'InvalidPortalSession' });
});

test("a visitor's json() names its trace and its audit entry apart", async (t) => {
  const { app } = await fixture(t);
  const runtime = await connectRuntime({ origin: app.url });
  const visitor = await runtime.createSession({});
  ownedFixture(t).add(() => visitor.close());
  const { status, traceId, auditId } = await visitor.json('/_api/widgets');
  assert.equal(status, 403, 'an anonymous visitor has no table permission');
  assert.notEqual(traceId, auditId);
  const tree = await runtime.trace.tree(traceId);
  assert.ok(tree.spans.length > 0, 'the trace id finds the retained spans');
  const entries = (await runtime.audit({ traceId })).items;
  assert.deepEqual(
    entries.map((entry) => entry.id),
    [auditId],
    'the trace id finds the audit entry that auditId names',
  );
  await runtime.trace.configure({ level: 'off' });
  const untraced = await visitor.json('/_api/widgets');
  assert.equal(untraced.traceId, null);
  assert.ok(untraced.auditId, 'the audit log does not depend on tracing');
});

test('a record query leaves out an option without a value and joins a list', async (t) => {
  const { app } = await fixture(t);
  const runtime = await connectRuntime({ origin: app.url });
  const names = ({ value }) => value.map((row) => row.fullname);
  const absent = { sort: undefined, order: undefined, page: undefined, $filter: null };
  assert.deepEqual(names(await runtime.records('contact', absent)), names(await runtime.records('contact')));
  const [first] = (await runtime.records('contact', { $select: ['contactid', 'fullname'], $top: 1, sort: undefined }))
    .value;
  assert.equal(first.fullname, 'Visitor 0');
});

test('session bootstrap reads cheap current status while verification still walks implementation files', async (t) => {
  const { app } = await fixture(t);
  let implementationStats = 0;
  const metadata = channel('paqvilo.metadata-walk');
  const observeMetadata = (event) => {
    if (event.stage === 'started') implementationStats++;
  };
  metadata.subscribe(observeMetadata);
  t.after(() => metadata.unsubscribe(observeMetadata));
  const routes = [];
  const visitor = await createPortalSession({
    origin: app.url,
    fetchImpl: (url, options) => {
      routes.push(new URL(url).pathname);
      return fetch(url, options);
    },
  });
  ownedFixture(t).add(() => visitor.close());
  assert.deepEqual(routes, ['/_sim/api/status']);
  assert.equal(implementationStats, 0, 'establishing session controls does not walk the implementation');
  const state = await (await fetch(app.url + '/_sim/api/state?summary=1')).json();
  assert.equal(typeof state.status.implementationFingerprint, 'string');
  assert.ok(implementationStats > 0, 'verification state still checks implementation freshness');
});

test('session status bootstrap preserves both live-mode refusals and requires current session controls', async () => {
  const origin = 'http://127.0.0.1:8787';
  for (const property of ['mode', 'pageMode']) {
    const requests = [];
    await assert.rejects(
      createPortalSession({
        origin,
        fetchImpl: async (url) => {
          requests.push(new URL(url).pathname);
          return Response.json({ csrf: 'fixture-csrf', mode: 'local', pageMode: 'local', [property]: 'live' });
        },
      }),
      { code: 'LocalRuntimeRequired', status: 409 },
    );
    assert.deepEqual(requests, ['/_sim/api/status']);
  }
  await assert.rejects(
    createPortalSession({ origin, fetchImpl: async () => Response.json({ mode: 'local', pageMode: 'local' }) }),
    { code: 'PortalSessionControlUnavailable' },
  );
});

test('a sign-in whose cookie is sent in chunks stays signed in, and a later identity leaves no chunk behind', async (t) => {
  const { app } = await fixture(t);
  const runtime = await connectRuntime({ origin: app.url });
  const visitor = (cookie) =>
    fetch(`${app.url}/_sim/api/session`, { headers: { cookie } }).then((response) => response.json());
  const names = (cookie) => cookie.split('; ').map((pair) => pair.slice(0, pair.indexOf('=')));
  const roles = Array.from({ length: 91 }, (_, index) => `Regional order approver ${index} of the sample portal`);

  const long = await runtime.signIn(null, { contactId: guid(1), roles });
  assert.ok(names(long.cookie).length > 2, 'the role override is long enough to be sent in chunks');
  const signedIn = await visitor(long.cookie);
  assert.deepEqual([signedIn.contactId, signedIn.roles.length], [guid(1), roles.length]);

  const short = await runtime.signIn(null, { contactId: guid(2), roles: ['Reader'] });
  assert.equal(names(short.cookie).length, 1);
  assert.equal((await visitor(short.cookie)).contactId, guid(2));

  // Two sign-ins of one handle at the same time each return the cookie of their own identity.
  const parallel = await Promise.all([3, 4].map((id) => runtime.signIn(null, { contactId: guid(id), roles })));
  assert.deepEqual(
    (await Promise.all(parallel.map(({ cookie }) => visitor(cookie)))).map(({ contactId }) => contactId),
    [guid(3), guid(4)],
  );
});

test('the administration client keeps its session cookies as a whole and other cookies apart', async () => {
  const name = 'paqvilo-mirage-auth-8787';
  const sent = [];
  let answer = [];
  const fetchImpl = async (url, options) => {
    sent.push(options.headers.cookie ?? '');
    const response = Response.json({ csrf: 'fixture-csrf' });
    for (const cookie of answer) response.headers.append('set-cookie', cookie);
    return response;
  };
  const runtime = await connectRuntime({ origin: 'http://127.0.0.1:8787', fetchImpl });
  const cookieAfter = async (cookies, call) => {
    answer = cookies;
    await call();
    answer = [];
    await runtime.state();
    return sent.at(-1);
  };
  const signIn = () => runtime.signIn(null, { contactId: guid(1) });
  const chunks = [`${name}=chunks:2; Path=/`, `${name}C1=aa; Path=/`, `${name}C2=bb; Path=/`];
  const whole = `${name}=chunks:2; ${name}C1=aa; ${name}C2=bb`;
  assert.equal(await cookieAfter(chunks, signIn), whole);
  assert.equal(
    await cookieAfter([`ticket=x; Path=/__sim/session-token`, 'other=; Path=/; Max-Age=0'], () => runtime.state()),
    whole,
    'an unrelated cookie does not end the session',
  );
  assert.equal(await cookieAfter([`${name}=short; Path=/`], signIn), `${name}=short`);
  await cookieAfter(chunks, signIn);
  assert.equal(await cookieAfter([`${name}=anonymous; Path=/`], () => runtime.signOut()), `${name}=anonymous`);
});

test('a configured persona with a long role override signs in completely', async () => {
  const roles = Array.from({ length: 3 }, (_, index) => `Role ${index}`);
  const fetchImpl = async (url, options) => {
    const response = Response.json({
      csrf: 'fixture-csrf',
      configuredIdentity: { contactId: guid(1), roles, roleSource: 'override' },
    });
    if (options.method === 'POST')
      for (const part of ['=chunks:1', 'C1=aa'])
        response.headers.append('set-cookie', `paqvilo-mirage-auth-8787${part}; Path=/; HttpOnly`);
    return response;
  };
  const runtime = await connectRuntime({ origin: 'http://127.0.0.1:8787', fetchImpl });
  assert.deepEqual(await runtime.signIn(null, { configuredPersona: true }), {
    cookie: 'paqvilo-mirage-auth-8787=chunks:1; paqvilo-mirage-auth-8787C1=aa',
  });
});

test('a refused session control says why, and an answer that is not JSON names the request without its body', async (t) => {
  const { app } = await fixture(t);
  const session = await createPortalSession({ origin: app.url, contactId: guid(1) });
  ownedFixture(t).add(() => session.close());
  await assert.rejects(session.setRoles(['Nope']), {
    message: 'Local session control failed with HTTP 400: Unknown web roles: Nope',
    status: 400,
  });
  await assert.rejects(session.json('/?token=invented-token'), (error) => {
    assert.equal(error.message, 'GET / answered HTTP 200 with text/html, which is not JSON.');
    assert.deepEqual([error.code, error.status, error.cause.name], ['PortalResponseNotJson', 200, 'SyntaxError']);
    return true;
  });
  await assert.rejects(session.json('/', { method: 'HEAD' }), {
    message: 'HEAD / answered HTTP 200 with an empty body instead of JSON.',
    code: 'PortalResponseNotJson',
  });
  assert.equal((await session.json('/_api/widgets?$select=widgetid')).status, 200);
});

test('a session control answered by another server is named, not a parse error', async () => {
  const fetchImpl = async () =>
    new Response('<!doctype html>', { status: 502, headers: { 'content-type': 'text/html' } });
  await assert.rejects(createPortalSession({ origin: 'http://127.0.0.1:8787', fetchImpl }), {
    message: 'The local session control answered HTTP 502 with text/html, which is not JSON.',
    code: 'PortalSessionControlFailed',
    status: 502,
  });
});
