// Outbound calls of Server.Connector.HttpClient: which hosts the two site settings allow, and the envelope of a call that is
// refused or gets no answer. Each allowed host is rewritten to one loopback receiver, so an allowed call answers 200.
// @test-kind observation: paqvilo-developer online-behaviour-parity list-zt-other sections 4 and 5, two agreeing runs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runExportedServerLogic } from '../lib/exported-operations.mjs';
import { emptyState } from '../lib/data.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const ORG = ['https://example.org/', 'http://example.org/', 'https://EXAMPLE.ORG/', 'https://www.example.org/'];
const OTHERS = ['https://example.com/', 'https://example.net/'];
const FIELDS = [
  'StatusCode',
  'IsSuccessStatusCode',
  'ReasonPhrase',
  'ServerError',
  'ServerErrorMessage',
  'IsBinaryBody',
  'Headers',
  'Body',
];
/** The recorded envelope of a call without an answer, as the text the connector returns. */
const unanswered = (url, reason) =>
  JSON.stringify({
    StatusCode: 0,
    IsSuccessStatusCode: false,
    ReasonPhrase: null,
    ServerError: true,
    ServerErrorMessage: `Error executing GET request to '${url}': ${reason}`,
    IsBinaryBody: false,
    Headers: null,
    Body: null,
  });
const notAllowed = (url) => unanswered(url, `Request to URL '${url}' is not allowed`);
const notSent = (url) => unanswered(url, 'An error occurred while sending the request.');

/** Runs one GetAsync per URL and gives the texts of the envelopes, the findings and the addresses the receiver saw. */
async function client(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'server-logic-http-client-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'logic.js');
  await fs.writeFile(
    file,
    'async function get(){const {method,urls}=JSON.parse(Server.Context.Input);const texts=[];for(const url of urls)texts.push(await Server.Connector.HttpClient[method](url));return JSON.stringify(texts);}',
  );
  const received = [];
  const server = http.createServer((req, res) => {
    received.push(req.url);
    const found = !req.url.endsWith('/missing');
    res.writeHead(found ? 200 : 404, { 'content-type': 'text/plain' }).end(found ? 'invented' : 'no page');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(() => new Promise((resolve) => server.close(resolve)));
  const local = `http://127.0.0.1:${server.address().port}/`;
  const hosts = Object.fromEntries([...ORG, ...OTHERS].map((url) => [url, local]));
  return async (urls, { settings = {}, httpRewrites = hosts, hosted, method = 'GetAsync' } = {}) => {
    const findings = [];
    received.length = 0;
    const raw = await runExportedServerLogic({
      record: { name: 'x_logic', file: await fs.realpath(file) },
      portal: { settings },
      store: { state: emptyState() },
      input: JSON.stringify({ method, urls }),
      timeout: 120_000,
      hosted,
      services: { httpRewrites, diagnostic: (entry) => findings.push(entry) },
    });
    return { texts: JSON.parse(raw), findings, received: [...received] };
  };
}

test('a domain list restricts only together with AllowNetworkingToAllDomains false', async (t) => {
  const get = await client(t);
  const urls = [...ORG, ...OTHERS];
  const list = { 'ServerLogic/AllowedDomains': 'example.org' };
  const off = { 'ServerLogic/AllowNetworkingToAllDomains': 'false' };
  for (const [label, settings, allowed] of [
    ['no setting', {}, urls],
    ['the list alone', list, urls],
    ['the list and false', { ...list, ...off }, ORG],
    ['false without a list', off, []],
  ])
    for (const hosted of [true, false]) {
      const { texts, findings, received } = await get(urls, { settings, hosted });
      const refused = urls.filter((url) => !allowed.includes(url));
      assert.deepEqual(
        urls.filter((_, index) => JSON.parse(texts[index]).StatusCode === 200),
        allowed,
        label,
      );
      assert.equal(received.length, allowed.length, `${label}: a refused call sends nothing`);
      assert.deepEqual(
        findings.map(({ code, name, host }) => [code, name, host]),
        refused.map((url) => ['SERVER_LOGIC_HTTP_DOMAIN_BLOCKED', 'x_logic', new URL(url).hostname]),
        label,
      );
      if (hosted) for (const url of refused) assert.equal(texts[urls.indexOf(url)], notAllowed(url));
    }
});

// @test-kind unproven: a list beside the value true, and a list alone for a method other than GetAsync, were not recorded and keep the stricter answer
test('a domain list keeps restricting where its effect was not recorded, and the finding says so', async (t) => {
  const get = await client(t);
  const urls = [...ORG, ...OTHERS];
  const list = { 'ServerLogic/AllowedDomains': 'example.org' };
  for (const [method, settings] of [
    ['GetAsync', { ...list, 'ServerLogic/AllowNetworkingToAllDomains': 'true' }],
    ...['PostAsync', 'PutAsync', 'PatchAsync', 'DeleteAsync'].map((name) => [name, list]),
  ]) {
    const { texts, findings, received } = await get(urls, { settings, method });
    assert.deepEqual(
      urls.filter((_, index) => JSON.parse(texts[index]).StatusCode === 200),
      ORG,
      method,
    );
    assert.equal(received.length, ORG.length, method);
    assert.equal(findings.length, OTHERS.length, method);
    for (const { message } of findings) assert.match(message, /A hosted site may allow the call/);
  }
});

test('a path that names a listed domain does not make its host an allowed one', async (t) => {
  const get = await client(t);
  const settings = {
    'ServerLogic/AllowedDomains': 'example.org',
    'ServerLogic/AllowNetworkingToAllDomains': 'false',
  };
  const url = 'https://example.com/example.org';
  const { texts, received } = await get([url], { settings });
  assert.deepEqual(texts, [notAllowed(url)]);
  assert.deepEqual(received, []);
});

test('an answer of the target is no error of the connector, whatever its status', async (t) => {
  const get = await client(t);
  const { texts, findings } = await get(['https://example.com/', 'https://example.com/missing']);
  const [found, missing] = texts.map((text) => JSON.parse(text));
  for (const answer of [found, missing]) {
    assert.deepEqual(Object.keys(answer), FIELDS);
    assert.deepEqual([answer.ServerError, answer.ServerErrorMessage, answer.IsBinaryBody], [false, null, false]);
    assert.equal(answer.Headers['content-type'], 'text/plain');
  }
  assert.deepEqual(
    [found.StatusCode, found.IsSuccessStatusCode, found.ReasonPhrase, found.Body],
    [200, true, 'OK', 'invented'],
  );
  assert.deepEqual(
    [missing.StatusCode, missing.IsSuccessStatusCode, missing.ReasonPhrase, missing.Body],
    [404, false, 'Not Found', 'no page'],
  );
  assert.deepEqual(findings, []);
});

test('a text that is no URL is not allowed, and a target that does not answer could not be sent to', async (t) => {
  const get = await client(t);
  // A port that was free a moment ago: nothing listens on it.
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const urls = ['x-not-a-url', 'https://down.example.org/'];
  const { texts, findings } = await get(urls, {
    httpRewrites: { 'https://down.example.org/': `http://127.0.0.1:${port}/` },
  });
  assert.deepEqual(texts, [notAllowed(urls[0]), notSent(urls[1])]);
  assert.deepEqual(
    findings.map(({ code, name, host }) => [code, name, host]),
    [
      ['SERVER_LOGIC_HTTP_DOMAIN_BLOCKED', 'x_logic', null],
      ['SERVER_LOGIC_HTTP_FAILED', 'x_logic', 'down.example.org'],
    ],
  );
  assert.match(findings[1].message, /ECONNREFUSED/);
});
