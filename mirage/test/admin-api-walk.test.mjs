// @test-kind contract: mirage/docs/sim-administration.md (Routes): each registered operation of both hosts refuses a wrong method, token, query name and body in one error form.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostRoutes, matchRoute, needsToken, queryParameters } from '../lib/admin-routes.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

const PASCAL = /^[A-Z][A-Za-z\d]*$/;
const example = (route) => '/api' + route.path.replaceAll(/\{\w+\+?\}/g, 'invented');
const operations = (host) =>
  hostRoutes(host).flatMap((route) =>
    Object.entries(route.methods)
      .filter(([method]) => method !== '*')
      .map(([method, operation]) => ({ route, method, operation, at: `${host} ${method} ${route.path}` })),
  );

/** What differs from the documented form `{ "error": { code, message, parameter? } }` of a refusal. */
function formProblem({ status, body }) {
  if (status < 400) return `answered ${status}`;
  const { code, message, ...rest } = body?.error ?? {};
  const known = Object.keys(rest).every((name) => name === 'parameter');
  return status < 500 || code === 'NotImplemented' || code === 'NotAvailable'
    ? Object.keys(body ?? {}).join() === 'error' && PASCAL.test(code) && typeof message === 'string' && known
      ? null
      : `another form: ${JSON.stringify(body)?.slice(0, 200)}`
    : `failed with ${status}: ${JSON.stringify(body)?.slice(0, 200)}`;
}

/** Calls every operation `request` gives a request for, on both hosts, and collects what `problem` finds wrong. */
async function walk(t, request, problem) {
  const problems = [];
  let calls = 0;
  for (const { name, call } of await startAdminHosts(t))
    for (const entry of operations(name)) {
      const options = request(entry);
      if (!options) continue;
      calls++;
      const answer = await call(entry.method, example(entry.route) + (options.query ?? ''), options);
      const wrong = formProblem(answer) ?? problem(answer, entry);
      if (wrong) problems.push(`${entry.at}: ${wrong}`);
    }
  assert.ok(calls > 40, `${calls} operations were called`);
  assert.deepEqual(problems, []);
}

test('every operation refuses a query name it does not declare', async (t) => {
  await walk(
    t,
    ({ operation }) => ({ query: '?__unknown=1', ...(operation.body && { body: {} }) }),
    ({ status, body: { error } }) =>
      status === 400 && error.code === 'InvalidQueryParameter' && error.parameter === '__unknown'
        ? null
        : `${status} ${JSON.stringify(error)}`,
  );
});

// @test-kind security: every write without the administration token is refused with 403, whatever its body says.
test('every write without the administration token is refused in the same form', async (t) => {
  for (const body of [{}, '{bad'])
    await walk(
      t,
      ({ method, operation }) => needsToken(method, operation) && { token: false, ...(operation.body && { body }) },
      ({ status, body: { error } }) =>
        status === 403 && error.code === 'Forbidden' ? null : `${status} ${JSON.stringify(error)}`,
    );
});

// An operation may say first that what its path names does not exist, or that this runtime cannot do it at all.
const missing = ({ status }) => [404, 409, 501].includes(status);

test('every operation with a body refuses one that is not a JSON object', async (t) => {
  for (const body of ['{bad', '[]'])
    await walk(
      t,
      ({ operation }) => operation.body && { body },
      (answer) => (answer.status === 400 || missing(answer) ? null : `answered ${answer.status}`),
    );
  for (const { name, call } of await startAdminHosts(t))
    for (const [method, route] of [
      ['POST', '/api/dataverse/session'],
      ['PATCH', '/api/config'],
      ['PATCH', '/api/platform-settings'],
      ['POST', '/api/records/contact'],
      ['PUT', '/api/trace/settings'],
    ]) {
      const { status, body } = await call(method, route, { body: '{bad' });
      assert.deepEqual([status, body.error.code], [400, 'InvalidRequest'], `${name} ${method} ${route}`);
    }
});

test('a write that takes no body refuses one that is not a JSON object before it acts', async (t) => {
  for (const body of ['{bad', ' \n', '[]', '"text"', 'null', '7'])
    await walk(
      t,
      ({ method, operation }) => method !== 'GET' && !operation.body && { body },
      ({ status, body: { error } }) =>
        status === 400 && error.code === 'InvalidRequest' ? null : `${status} ${JSON.stringify(error)}`,
    );
});

/** A request whose body arrives in chunks, without a length. */
const chunked = (sim, method, route, parts) =>
  new Promise((resolve, reject) => {
    const headers = { 'x-sim-csrf': sim.csrf, 'content-type': 'application/json', 'transfer-encoding': 'chunked' };
    const request = http.request(`${sim.url}/_sim${route}`, { method, headers }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
    for (const part of parts) request.write(part);
    request.end();
  });

test('a refused body leaves what a bodyless write would change, and an empty or empty-object body changes it', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    const application = { appId: '77777777-7777-4777-8777-0000000000d9', displayName: 'Contoso client' };
    assert.equal((await call('POST', '/api/dataverse/applications', { body: application })).status, 201);
    const secrets = () =>
      sim.store.state.dataverse.applications.find(({ appId }) => appId === application.appId).secrets.length;
    const secretRoute = `/api/dataverse/applications/${application.appId}/secrets`;
    const before = secrets();
    assert.equal((await call('POST', secretRoute, { body: '[]' })).status, 400, name);
    assert.equal(secrets(), before, name);
    assert.equal((await call('POST', secretRoute)).status, 201, name);

    const routes = ['/api/trace/clear', '/api/trace/flush'];
    if (name === 'power-pages') routes.push('/api/audit/clear', '/api/live/disconnect', '/api/reset', '/api/reload');
    routes.push('/api/shutdown');
    const tooLarge = `{"a":"${'x'.repeat(8 * 1024 * 1024)}"}`;
    for (const route of routes) {
      assert.equal(await chunked(sim, 'POST', route, ['{not', '-json']), 400, `${name} ${route}`);
      const large = await call('POST', route, { body: tooLarge });
      assert.deepEqual([large.status, large.body.error.code], [413, 'PayloadTooLarge'], `${name} ${route}`);
    }
    // Still running, with the application: neither the shutdown nor the reset happened.
    assert.equal((await call('GET', '/api/status')).status, 200, name);
    assert.equal(secrets(), before + 1, name);
    for (const route of routes) {
      const status = route === '/api/shutdown' ? 202 : 200;
      if (status === 200) {
        assert.equal(await chunked(sim, 'POST', route, ['{', '}']), status, `${name} ${route}`);
        assert.equal((await call('POST', route, { body: {} })).status, status, `${name} ${route}`);
      }
      const empty = await call('POST', route, { headers: { 'content-type': 'application/json' }, body: '' });
      assert.equal(empty.status, status, `${name} ${route}`);
    }
  }
});

test('a sign-out keeps the body it takes, and a deployment profile body is a JSON object or null', async (t) => {
  const [portal, standalone] = await startAdminHosts(t);
  const out = await portal.call('POST', '/api/session/sign-out', { body: { returnUrl: '/contoso' } });
  assert.equal(out.body.returnUrl, '/contoso', JSON.stringify(out.body));
  for (const { name, call } of [portal, standalone])
    for (const body of ['[]', '"text"', '7']) {
      const { status, body: answer } = await call('PUT', '/api/environment/profiles', { body });
      assert.deepEqual([status, answer.error.code], [400, 'InvalidRequest'], `${name} ${body}`);
    }
});

test('the reset of the persona catalogue reads the digest its page sends', async (t) => {
  const [{ call }] = await startAdminHosts(t);
  const { catalogDigest } = (await call('GET', '/api/personas')).body;
  const catalog = { version: 1, groups: [{ id: 'contoso', label: 'Contoso' }], personas: [] };
  const saved = { catalog, expectedDigest: catalogDigest };
  const put = await call('PUT', '/api/persona-catalog', { body: saved });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const { catalogDigest: expectedDigest } = (await call('GET', '/api/personas')).body;
  assert.notEqual(expectedDigest, catalogDigest);
  const stale = await call('DELETE', '/api/persona-catalog', { body: { expectedDigest: catalogDigest } });
  assert.deepEqual([stale.status, stale.body.error.code], [409, 'PersonaCatalogConflict']);
  const reset = await call('DELETE', '/api/persona-catalog', { body: { expectedDigest } });
  assert.deepEqual([reset.status, reset.body.catalogDigest], [200, catalogDigest]);
});

test('every operation with a body refuses a key it does not know', async (t) => {
  // A preset and a state are documents of their own: they keep every section they are given.
  const documents = new Set(['POST /presets', 'POST /presets/{id}', 'PATCH /presets/{id}', 'POST /state/import']);
  await walk(
    t,
    ({ method, route, operation }) =>
      operation.body && !documents.has(`${method} ${route.path}`) && { body: { __unknown: 1 } },
    () => null,
  );
  for (const { name, call } of await startAdminHosts(t)) {
    // Beside a valid setting too: nothing of the change is written.
    const refused = await call('PATCH', '/api/dataverse/environment', { body: { auditing: true, audting: true } });
    assert.equal(refused.status, 400, name);
    assert.match(refused.body.error.message, /Unknown environment setting: audting\. The settings are auditing, /);
    assert.equal((await call('GET', '/api/dataverse')).body.environment.auditing, false, name);
  }
});

test('both addresses of the OpenAPI document take GET and HEAD only', async (t) => {
  for (const { name, call } of await startAdminHosts(t))
    for (const route of ['/openapi.json', '/api/openapi.json']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const refused = await call(method, route, method === 'POST' ? { body: {} } : {});
        assert.equal(refused.status, 405, `${name} ${method} ${route}`);
        assert.equal(refused.headers.get('allow'), 'GET, HEAD');
        assert.equal(refused.body.error.code, 'MethodNotAllowed');
      }
      assert.equal((await call('HEAD', route)).status, 200);
      const unknown = await call('GET', route + '?__unknown=1');
      assert.deepEqual([unknown.status, unknown.body.error?.parameter], [400, '__unknown'], `${name} ${route}`);
    }
});

test('a host without deployment profiles answers their change with 501 in the documented form', async (t) => {
  for (const { name, call } of await startAdminHosts(t)) {
    for (const body of [{ profile: 'dev' }, {}]) {
      const refused = await call('PUT', '/api/environment/profiles', { body });
      assert.equal(refused.status, 501, name);
      assert.deepEqual(refused.body, {
        error: { code: 'NotImplemented', message: 'No deploymentProfiles are configured for this runtime.' },
      });
    }
  }
});

test('the complete record list applies or refuses sort and order as the paged list does', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    await sim.store.transact(() => {
      for (let index = 0; index < 30; index++)
        sim.store.state.tables.contact.push({
          contactid: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          fullname: `Contoso ${(index * 7) % 30}`,
          numberofchildren: (index * 11) % 4,
        });
    });
    const list = (query) => call('GET', `/api/records/contact?${query}`);
    for (const query of ['sort=fullname', 'sort=fullname&order=desc', 'sort=numberofchildren&order=asc']) {
      const complete = (await list(query)).body.value;
      const paged = (await list(`${query}&page=1&pageSize=100`)).body.items;
      assert.ok(complete.length >= 30);
      assert.deepEqual(
        complete.map((row) => row.contactid),
        paged.map((row) => row.contactid),
        `${name} ${query}`,
      );
    }
    const names = (await list('sort=fullname&order=desc')).body.value.map((row) => row.fullname);
    assert.ok(names.indexOf('Contoso 9') < names.indexOf('Contoso 10'), 'the descending order is applied');

    for (const [query, parameter, code] of [
      ['sort=x_nonsense', 'sort', 'UnknownColumn'],
      ['sort=x_nonsense&order=asc', 'sort', 'UnknownColumn'],
      ['order=sideways', 'order', 'InvalidQueryParameter'],
      ['sort=fullname&order=sideways', 'order', 'InvalidQueryParameter'],
      ['order=desc', 'order', 'InvalidQueryParameter'],
      ['focus=id', 'focus', 'InvalidQueryParameter'],
      ['partitionid=invented', 'partitionid', 'InvalidQueryParameter'],
    ])
      for (const paging of ['', '&page=1']) {
        const refused = await list(query + paging);
        const { error } = refused.body;
        assert.deepEqual([refused.status, error?.parameter, error?.code], [400, parameter, code], `${name} ${query}`);
      }
    for (const [query, parameter] of [
      ['sort=fullname&$top=2', 'sort'],
      ["page=1&$filter=fullname eq 'Contoso 1'", 'page'],
      ['search=Contoso&fetchXml=<fetch/>', 'search'],
      ['page=&$top=2', 'page'],
    ]) {
      const refused = await list(query);
      assert.deepEqual([refused.status, refused.body.error?.parameter], [400, parameter], `${name} ${query}`);
    }
  }
});

test('an import without a Dataverse section keeps the administration answering', async (t) => {
  for (const { name, call } of await startAdminHosts(t)) {
    if (name !== 'power-pages') continue;
    const exported = (await call('GET', '/api/state/export')).body;
    assert.ok(exported && typeof exported === 'object');
    delete exported.dataverse;
    const imported = await call('POST', '/api/state/import', { body: exported });
    assert.equal(imported.status, 200, JSON.stringify(imported.body).slice(0, 300));
    assert.equal((await call('GET', '/api/dataverse')).status, 200);
  }
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHIPPED = ['bin', 'lense', 'mirage', 'mirage/admin', 'mirage/lib', 'mirage/testing', 'scripts'];

test('the addresses that shipped code calls use declared query names', async () => {
  const problems = [];
  const routes = hostRoutes(null, { localAccounts: true });
  let found = 0;
  for (const folder of SHIPPED)
    for (const file of await fs.readdir(path.join(ROOT, folder))) {
      if (!file.endsWith('.mjs')) continue;
      const source = await fs.readFile(path.join(ROOT, folder, file), 'utf8');
      // '/_sim/api/records/x?page=1', or a path below the API that a helper of the admin page completes.
      for (const [, prefix, address, query] of source.matchAll(
        /['"`](?:\$\{[\w.]+\})?(\/__?sim\/api)?(\/[a-z][\w/${}().-]*)\?([^'"`\s]*)/g,
      )) {
        const route = matchRoute(routes, address.replaceAll(/\$\{[^}]*\}/g, 'invented'));
        const names = [...`&${query}`.matchAll(/&([\w$@]+)(?==|&|$)/g)].map(([, name]) => name);
        if (!route || !names.length || (!prefix && !['mirage/admin', 'mirage/testing'].includes(folder))) continue;
        found++;
        const declared = new Set(
          Object.values(route.methods).flatMap((operation) => queryParameters(operation).map(({ name }) => name)),
        );
        for (const name of names)
          if (!declared.has(name)) problems.push(`${folder}/${file}: ${address}?${query}: ${name}`);
      }
    }
  assert.ok(found > 5, `${found} addresses with a query were read`);
  assert.deepEqual(problems, []);
});
