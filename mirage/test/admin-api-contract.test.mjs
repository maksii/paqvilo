// @test-kind contract: mirage/docs/sim-administration.md (Routes): one route registry decides methods, JSON bodies, error codes, the OpenAPI document and the documented route table of both hosts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { answerCode } from '../lib/admin-api.mjs';
import { allowedMethods, hostRoutes, matchRoute, needsToken } from '../lib/admin-routes.mjs';
import { withRouteTable } from '../../scripts/admin-route-docs.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

const { license: packageLicense } = JSON.parse(
  await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'),
);
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PASCAL = /^[A-Z][A-Za-z\d]*$/;
// A path of the route whose parameters name nothing.
const example = (route) => route.path.replaceAll(/\{\w+\+?\}/g, 'invented');

test('error codes have one casing: a constant becomes PascalCase and an unspecific code follows the status', () => {
  for (const [code, status, expected] of [
    ['DATAVERSE_DISABLED', 409, 'DataverseDisabled'],
    ['NOT_AVAILABLE', 501, 'NotAvailable'],
    ['InvalidAuditFilter', 400, 'InvalidAuditFilter'],
    ['INVALID_REQUEST', 400, 'InvalidRequest'],
    ['INVALID_REQUEST', 403, 'Forbidden'],
    ['INVALID_REQUEST', 404, 'NotFound'],
    ['RuntimeRequestInvalid', 415, 'UnsupportedMediaType'],
    ['SIMULATOR_ERROR', 500, 'InternalError'],
    ['ENOENT', 500, 'InternalError'],
    ['0x80040217', 404, '0x80040217'],
    [undefined, 500, 'InternalError'],
  ])
    assert.equal(answerCode({ url: '/_sim/api/status?x=1' }, code, status), expected, `${code} ${status}`);
  assert.equal(
    answerCode({ url: '/_api/contacts' }, 'INVALID_REQUEST', 400),
    'INVALID_REQUEST',
    'portal answers keep theirs',
  );
});

test('a read-only route refuses other methods with 405 and Allow on both hosts', async (t) => {
  for (const { name, call } of await startAdminHosts(t)) {
    for (const [method, route] of [
      ['POST', '/api/status'],
      ['DELETE', '/api/state'],
      ['POST', '/api/diagnostics'],
      ['POST', '/api/dashboard'],
      ['POST', '/api/packs'],
      ['OPTIONS', '/api/status'],
      ...(name === 'power-pages' ? [['POST', '/api/audit']] : []),
    ])
      for (const token of [true, false]) {
        const refused = await call(method, route, { token });
        assert.equal(refused.status, 405, `${name} ${method} ${route}`);
        assert.equal(refused.headers.get('allow'), 'GET, HEAD');
        assert.equal(refused.body.error.code, 'MethodNotAllowed');
      }
    const unknown = await call('GET', '/api/invented');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'NotFound');
    const untold = await call('PATCH', '/api/config', { body: {}, token: false });
    assert.equal(untold.status, 403, 'a write still needs the token');
    assert.equal(untold.body.error.code, 'Forbidden');
  }
});

// @test-kind security: every write needs the administration token; one that differs in its last character is no token.
test('every write refuses a wrong administration token of the right length', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    const wrong = sim.csrf.slice(0, -1) + (sim.csrf.endsWith('0') ? '1' : '0');
    for (const route of hostRoutes(name))
      for (const [method, operation] of Object.entries(route.methods)) {
        if (method === '*' || !needsToken(method, operation)) continue;
        const refused = await call(method, '/api' + example(route), {
          token: false,
          headers: { 'x-sim-csrf': wrong },
          ...(operation.body ? { body: {} } : {}),
        });
        assert.equal(refused.status, 403, `${name} ${method} ${route.path}`);
      }
  }
});

test('every known route answers a method it does not have with 405 and its own Allow header', async (t) => {
  for (const { name, call } of await startAdminHosts(t))
    for (const route of hostRoutes(name)) {
      if (route.methods['*']) continue;
      const method = METHODS.find((candidate) => !Object.hasOwn(route.methods, candidate));
      const refused = await call(method, '/api' + example(route));
      assert.equal(refused.status, 405, `${name} ${method} ${route.path}`);
      assert.equal(refused.headers.get('allow'), allowedMethods(route), `${name} ${route.path}`);
      assert.equal(refused.body.error.code, 'MethodNotAllowed', `${name} ${route.path}`);
    }
});

test('every registered operation reaches a handler, and every refusal has a PascalCase code', async (t) => {
  // These stop or replace the runtime, or wait for an external party.
  const skipped = new Set(['/shutdown', '/reload', '/reset', '/state/import', '/live/connect']);
  for (const { name, call } of await startAdminHosts(t))
    for (const route of hostRoutes(name).filter((candidate) => !skipped.has(candidate.path)))
      for (const [method, operation] of Object.entries(route.methods)) {
        if (method === '*') continue;
        const { status, body } = await call(method, '/api' + example(route), operation.body ? { body: {} } : {});
        const label = `${name} ${method} ${route.path}: ${status} ${JSON.stringify(body)?.slice(0, 200)}`;
        assert.notEqual(status, 405, label);
        assert.notEqual(body?.error?.message, 'Admin endpoint not found.', label);
        if (status >= 400 && body?.error) assert.match(body.error.code, PASCAL, label);
      }
});

test('both hosts take JSON bodies only, and read an empty one as an empty object', async (t) => {
  for (const { name, call } of await startAdminHosts(t)) {
    const body = '{"operations":{}}';
    for (const type of ['text/plain', 'application/jsonp', 'application/x-www-form-urlencoded']) {
      const refused = await call('PATCH', '/api/config', { body, headers: { 'content-type': type } });
      assert.equal(refused.status, 415, `${name} ${type}`);
      assert.equal(refused.body.error.code, 'UnsupportedMediaType');
    }
    for (const type of ['application/json', 'Application/JSON; charset=utf-8'])
      assert.equal((await call('PATCH', '/api/config', { body, headers: { 'content-type': type } })).status, 200, name);
    const malformed = await call('PATCH', '/api/config', { body: '{' });
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.body.error, { code: 'InvalidRequest', message: 'Request body must be valid JSON.' });
    const list = await call('PATCH', '/api/config', { body: '[]' });
    assert.equal(list.body.error.message, 'Request body must be a JSON object.');
    assert.equal((await call('PATCH', '/api/platform-settings', {})).status, 200, `${name}: no body`);
  }
});

// The rules of the OpenAPI 3.1 specification this document can break, and the lint rules an independent linter applied
// to it; no validator package is a dependency.
function assertOpenApi(document) {
  assert.match(document.openapi, /^3\.\d+\.\d+$/);
  assert.equal(typeof document.info.title, 'string');
  assert.equal(typeof document.info.version, 'string');
  assert.equal(document.info.license.identifier, packageLicense);
  assert.ok(document.servers.length > 0);
  const text = JSON.stringify(document);
  for (const [section, entries] of Object.entries(document.components))
    for (const name of Object.keys(entries))
      assert.ok(
        section === 'securitySchemes' || text.includes(`"#/components/${section}/${name}"`),
        `unused ${section} ${name}`,
      );
  const shapes = Object.keys(document.paths).map((path) => path.replaceAll(/\{\w+\}/g, '{}'));
  assert.equal(new Set(shapes).size, shapes.length, 'two paths differ only in the name of a parameter');
  const ids = new Set();
  const resolve = (reference) =>
    reference
      .slice(2)
      .split('/')
      .reduce((value, key) => value?.[key], document);
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (typeof value.$ref === 'string') assert.ok(resolve(value.$ref), `unresolved ${value.$ref}`);
    Object.values(value).forEach(walk);
  };
  walk(document);
  for (const [path, item] of Object.entries(document.paths)) {
    assert.match(path, /^\/[^?#]*$/);
    const templated = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    assert.equal(path.replaceAll(/\{\w+\}/g, '').search(/[{}]/), -1, path);
    for (const [method, operation] of Object.entries(item)) {
      assert.ok(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'].includes(method), method);
      assert.match(operation.operationId, /^[A-Za-z0-9]+$/);
      assert.ok(operation.summary, `${method} ${path} has no summary`);
      assert.ok(!ids.has(operation.operationId), `duplicate operationId ${operation.operationId}`);
      ids.add(operation.operationId);
      const parameters = operation.parameters ?? [];
      const keys = parameters.map((parameter) => `${parameter.in}:${parameter.name}`);
      assert.equal(new Set(keys).size, keys.length, `${path} repeats a parameter`);
      const inPath = parameters.filter((parameter) => parameter.in === 'path');
      assert.deepEqual(inPath.map(({ name }) => name).sort(), templated, path);
      assert.ok(inPath.every((parameter) => parameter.required === true));
      assert.ok(parameters.every((parameter) => parameter.schema));
      const statuses = Object.keys(operation.responses);
      // A route that exists only to refuse documents its 501 instead of a success.
      assert.ok(
        statuses.some((status) => /^2|^501$/.test(status)),
        `${method} ${path} has no 2xx answer`,
      );
      assert.ok(
        statuses.some((status) => status.startsWith('4')),
        `${method} ${path} has no 4xx answer`,
      );
      assert.ok(operation.security, `${method} ${path} does not say whether it needs the token`);
      for (const [status, response] of Object.entries(operation.responses)) {
        assert.match(status, /^(?:[1-5]\d\d|default)$/);
        assert.ok(response.$ref || typeof response.description === 'string');
      }
      for (const requirement of operation.security)
        for (const scheme of Object.keys(requirement)) assert.ok(document.components.securitySchemes[scheme], scheme);
    }
  }
}

test('both hosts serve an OpenAPI 3 document of exactly their routes at both addresses', async (t) => {
  for (const { name, call } of await startAdminHosts(t)) {
    const { status, headers, body } = await call('GET', '/api/openapi.json');
    assert.equal(status, 200);
    assert.match(headers.get('content-type'), /^application\/json/);
    assertOpenApi(body);
    assert.deepEqual((await call('GET', '/openapi.json')).body, body, name);
    const documented = Object.entries(body.paths).flatMap(([path, item]) =>
      Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`),
    );
    const registered = hostRoutes(name).flatMap((route) =>
      (route.methods['*'] ? METHODS : Object.keys(route.methods)).map(
        (method) => `${method} /_sim/api${route.path.replaceAll('+}', '}')}`,
      ),
    );
    assert.deepEqual(documented.sort(), registered.sort(), name);
    if (name === 'power-pages')
      for (const path of ['/_sim/api/state/export', '/_sim/api/state/import']) assert.ok(body.paths[path], path);
    const head = await call('HEAD', '/api/openapi.json');
    assert.equal(head.status, 200);
  }
});

test('the prefixes a host lists in its status are the prefixes of its registered routes', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    const { routes: prefixes } = (await call('GET', '/api/status')).body;
    const summaryRoutes = () => sim.state({ summary: true }).status.routes;
    const first = summaryRoutes();
    assert.deepEqual(first, prefixes, name);
    first.length = 0;
    assert.deepEqual(summaryRoutes(), prefixes, name);
    const routes = hostRoutes(name).map((route) => route.path);
    const under = (path, prefix) => path === prefix || path.startsWith(prefix + '/');
    for (const prefix of prefixes)
      assert.ok(
        routes.some((path) => under(path, prefix)),
        `${name} ${prefix}`,
      );
    for (const path of routes)
      assert.ok(
        prefixes.some((prefix) => under(path, prefix)),
        `${name} ${path}`,
      );
  }
});

test('an exact path wins over one with a parameter', () => {
  const routes = hostRoutes('power-pages');
  assert.equal(matchRoute(routes, '/trace/spans').path, '/trace/spans');
  assert.equal(matchRoute(routes, '/trace/0a1b').path, '/trace/{traceId}');
  assert.equal(matchRoute(routes, '/portal-settings/Webapi/item/enabled').path, '/portal-settings/{name+}');
  assert.equal(matchRoute(routes, '/session/').path, '/session');
  assert.equal(matchRoute(routes, '/state/extra'), null);
  const every = hostRoutes(null, { localAccounts: true });
  assert.equal(new Set(every.map((route) => route.path)).size, every.length);
});

test('the documented route table is the registry', async () => {
  const file = new URL('../docs/sim-administration.md', import.meta.url);
  const text = (await fs.readFile(file, 'utf8')).replaceAll('\r\n', '\n');
  assert.equal(await withRouteTable(text), text, 'run node scripts/admin-route-docs.mjs');
});
