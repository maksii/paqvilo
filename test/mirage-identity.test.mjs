// @test-kind contract: Lense and mirage whoami read the Mirage identity document (GET /.well-known/paqvilo) and must tell a Mirage, another server and no answer apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { describeMirage, identifyMirage, identitySummary } from '../lense/mirage-identity.mjs';
import { printable } from '../lense/printable.mjs';
import { IDENTITY_PATH } from '../mirage/lib/runtime-identity.mjs';
import { mirageTarget, whoami, whoamiAddress, whoamiSiteWarning } from '../lense/commands/mirage.mjs';
import { logServedBy } from '../lense/commands/dev.mjs';

const IDENTITY = {
  schemaVersion: 1,
  service: 'mirage',
  toolkit: { name: 'paqvilo', version: '9.9.9' },
  instance: {
    id: '0123456789abcdef',
    name: 'branch a',
    startedAt: '2026-01-01T00:00:00.000Z',
    hostname: 'c0ffee',
    pid: 7,
    container: { engine: 'docker', image: { name: 'paqvilo', variant: 'slim', revision: 'abcdef0123' } },
    uptimeSeconds: 5,
  },
  runtime: {
    kind: 'power-pages',
    site: 'alpha',
    listener: 'portal',
    website: 'Alpha',
    pages: 3,
    features: { powerPages: true, modelDriven: false },
    origins: { portal: 'http://127.0.0.1:1' },
  },
  sources: { folder: 'alpha-portal', git: { branch: 'feature/a', commit: 'f'.repeat(40) } },
  project: { folder: 'project', config: 'paqvilo.config.yml', git: null },
};

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const answering =
  (status, body, type = 'application/json; charset=utf-8', headers = {}) =>
  (req, res) => {
    res.writeHead(status, { 'content-type': type, ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

test('only http(s) origins on the loopback interface are asked', async () => {
  const asked = [];
  const fetch = async (url) => {
    asked.push(new URL(url).origin);
    throw new Error('refused');
  };
  for (const origin of ['http://127.0.0.1:8787', 'https://localhost', 'http://[::1]:9000'])
    assert.equal((await identifyMirage(origin, { fetch })).state, 'no-answer', origin);
  for (const origin of ['http://192.168.1.2:8787', 'https://contoso.powerappsportals.com', 'ftp://127.0.0.1', 'x'])
    assert.equal((await identifyMirage(origin, { fetch })).state, 'not-loopback', origin);
  assert.deepEqual(asked, ['http://127.0.0.1:8787', 'https://localhost', 'http://[::1]:9000']);
});

// @test-kind security: Lense probes every dev target it opens; a live portal must never receive the request.
test('an address that is not on loopback is never asked', async () => {
  let asked = false;
  const answer = await identifyMirage('https://contoso.powerappsportals.com/page', {
    fetch: async () => {
      asked = true;
      throw new Error('asked');
    },
  });
  assert.deepEqual(answer, { state: 'not-loopback', origin: 'https://contoso.powerappsportals.com' });
  assert.equal(asked, false);
});

test('a Mirage identity document is read from the origin of any address of it', async (t) => {
  let path;
  const origin = await serve(t, (req, res) => {
    path = req.url;
    answering(200, IDENTITY)(req, res);
  });
  const answer = await identifyMirage(`${origin}/some/page?x=1`);
  assert.equal(path, IDENTITY_PATH);
  assert.equal(answer.state, 'mirage');
  assert.equal(answer.origin, origin);
  assert.deepEqual(answer.identity, IDENTITY);
});

test('a server that is not Mirage, a redirect and a malformed document are not a Mirage', async (t) => {
  const cases = [
    [answering(404, 'Not found', 'text/html'), /HTTP 404/],
    [answering(302, '', 'text/plain', { location: 'https://elsewhere.example/' }), /HTTP 302/],
    [answering(403, { error: { code: 'INVALID_REQUEST' } }), /HTTP 403/],
    [answering(503, { error: { code: 'SimulatorClosing' } }), /HTTP 503: a Mirage answers this while it shuts down/],
    [answering(200, '<html>', 'text/html'), /not JSON/],
    [answering(200, '{not json'), /not JSON/],
    [answering(200, { ...IDENTITY, service: 'other' }), /not a Mirage identity document/],
    [answering(200, { ...IDENTITY, schemaVersion: 2 }), /not a Mirage identity document/],
  ];
  for (const [handler, detail] of cases) {
    const answer = await identifyMirage(await serve(t, handler));
    assert.equal(answer.state, 'not-mirage');
    assert.match(answer.detail, detail);
  }
});

test('a closed port and a server that does not answer in time are no answer', async (t) => {
  const closed = await serve(t, answering(200, IDENTITY));
  const { port } = new URL(closed);
  await new Promise((resolve) => setImmediate(resolve));
  const silent = await serve(t, () => {});
  assert.equal((await identifyMirage(silent, { timeout: 200 })).state, 'no-answer');
  const refused = await identifyMirage(`http://127.0.0.1:${Number(port) === 1 ? 2 : 1}`, { timeout: 500 });
  assert.equal(refused.state, 'no-answer');
});

test('a description names the version, instance, site, branch and container in one line', () => {
  assert.equal(
    describeMirage(IDENTITY),
    'Mirage 9.9.9 · "branch a" · power-pages site alpha · sources alpha-portal feature/a @ fffffff · in docker (paqvilo:slim abcdef0) · instance 01234567',
  );
  const host = { ...IDENTITY, instance: { ...IDENTITY.instance, name: null, container: null }, sources: null };
  assert.equal(describeMirage(host), 'Mirage 9.9.9 · power-pages site alpha · on c0ffee · instance 01234567');
  assert.deepEqual(identitySummary(IDENTITY).instance, {
    id: '0123456789abcdef',
    name: 'branch a',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
});

test('whoami asks --url, the selected environment, else the site Mirage port', () => {
  assert.equal(whoamiAddress(null, { url: 'http://127.0.0.1:9787' }), 'http://127.0.0.1:9787');
  assert.equal(
    whoamiAddress({ origin: 'http://127.0.0.1:9001', mirageConfig: { port: 8790 } }, { env: 'docker' }),
    'http://127.0.0.1:9001',
  );
  assert.equal(
    whoamiAddress({ origin: 'https://live.example', mirageConfig: { port: 8790 } }, {}),
    'http://127.0.0.1:8790',
  );
  assert.equal(whoamiAddress(null, {}), 'http://127.0.0.1:8787');
});

async function captured(run) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    return { code: await run(), lines };
  } finally {
    console.log = log;
  }
}

test('whoami prints the identity and exits 0 for a Mirage, and names what answered with exit 1 otherwise', async () => {
  const found = await captured(() =>
    whoami(
      null,
      { url: 'http://127.0.0.1:1' },
      { identify: async (origin) => ({ state: 'mirage', origin, identity: IDENTITY }) },
    ),
  );
  assert.equal(found.code, 0);
  assert.match(found.lines[0], /^http:\/\/127\.0\.0\.1:1 is Mirage 9\.9\.9 · "branch a"/);
  assert.ok(found.lines.some((line) => /sources +alpha-portal: feature\/a @ f{40}/.test(line)));
  assert.ok(found.lines.some((line) => /container +docker, image paqvilo:slim built from abcdef0123/.test(line)));

  const json = await captured(() =>
    whoami(
      null,
      { url: 'http://127.0.0.1:1', json: true },
      { identify: async (origin) => ({ state: 'no-answer', origin, detail: 'ECONNREFUSED' }) },
    ),
  );
  assert.equal(json.code, 1);
  const report = JSON.parse(json.lines.join('\n'));
  assert.equal(report.ok, false);
  assert.equal(report.state, 'no-answer');
  assert.equal(report.errors[0].code, 'NO_ANSWER');
  assert.equal(report.mirage, null);

  const remote = await captured(() =>
    whoami(null, { url: 'http://10.0.0.5:8787' }, { identify: async (origin) => ({ state: 'not-loopback', origin }) }),
  );
  assert.equal(remote.code, 1);
  assert.match(remote.lines[0], /not a loopback address\. Mirage answers only on 127\.0\.0\.1: reach .* port forward/);
});

test('whoami gives a busy Mirage more time than the quick check of a start', async () => {
  const waits = [];
  await captured(() =>
    whoami(
      null,
      { url: 'http://127.0.0.1:1' },
      {
        identify: async (origin, { timeout }) => {
          waits.push(timeout);
          return { state: 'mirage', origin, identity: IDENTITY };
        },
        probe: async (url, token, { timeout }) => {
          waits.push(timeout);
          return { runtime: null };
        },
      },
    ),
  );
  assert.ok(waits.length > 1);
  assert.ok(
    waits.every((wait) => wait >= 15_000),
    String(waits),
  );
});

// @test-kind security: any loopback listener can answer the probe; its text must not reach the terminal as escape sequences or extra lines.
test('control characters in an answer are not printed', () => {
  const hostile = {
    ...IDENTITY,
    instance: { ...IDENTITY.instance, name: 'x\u001b[2J\nfake line' },
    runtime: { ...IDENTITY.runtime, site: 'a\rb' },
  };
  const line = describeMirage(hostile);
  assert.equal(
    [...line].some((character) => character.codePointAt(0) < 0x20),
    false,
  );
  assert.match(line, /"x\?\[2J\?fake line" · power-pages site a\?b/);
  assert.deepEqual(printable({ a: ['\u0007'] }), { a: ['?'] });
});

test('whoami refuses a site with a free port and warns when another site answers', () => {
  assert.throws(
    () => whoamiAddress({ siteName: 'alpha', mirageConfig: { port: 0 } }, {}),
    /Site alpha gives its Mirage a free port .*--url/,
  );
  assert.equal(whoamiSiteWarning({ siteName: 'alpha' }, {}, IDENTITY), null);
  assert.match(whoamiSiteWarning({ siteName: 'beta' }, {}, IDENTITY), /runs site alpha, not the selected site beta/);
  assert.equal(whoamiSiteWarning({ siteName: 'beta' }, { url: 'http://127.0.0.1:1' }, IDENTITY), null);
});

test('a session notes a Mirage of another site by site id, not by its display name', () => {
  const notes = (cfg) => {
    const lines = [];
    logServedBy({ envName: 'local', origin: 'http://127.0.0.1:1', mirageIdentity: IDENTITY, ...cfg }, (line) =>
      lines.push(line),
    );
    return lines.slice(1);
  };
  const configFile = 'paqvilo.config.yml';
  const own = (cfg, session = {}) =>
    notes(mirageTarget({ configFile, ...cfg }, { url: 'http://127.0.0.1:1', ...session }));
  // The session of `mirage dev` is named "<portal> Mirage"; its runtime reports the catalogue site.
  assert.deepEqual(own({ siteName: 'alpha' }), []);
  assert.deepEqual(own({ siteName: 'alpha' }, { id: 'exported-folder' }), []);
  assert.deepEqual(own({ siteName: 'portal-one', catalogueSite: 'alpha' }), [], 'a portal of the site’s project');
  assert.deepEqual(own({ siteName: 'project', configFile: null }, { launch: { portal: 'alpha' } }), []);
  assert.deepEqual(own({ siteName: 'project', configFile: null }), [], 'a project without a selected portal');
  assert.deepEqual(notes({ siteName: 'alpha' }), []);
  const other = [/reports site alpha; this session's site is beta\.$/];
  for (const lines of [
    own({ siteName: 'beta' }),
    own({ siteName: 'project', configFile: null }, { launch: { portal: 'beta' } }),
    notes({ siteName: 'beta' }),
  ]) {
    assert.equal(lines.length, other.length);
    assert.match(lines[0], other[0]);
  }
});
