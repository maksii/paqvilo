// @test-kind unproven: local Power Pages WAF model using invented address observations, no hosted enforcement claim.
// Learn power-pages/security/web-application-firewall-custom-rule-sets and power-pages/security/waf-faq.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { createEdgeAccess, edgeDiagnostics } from '../lib/edge-access.mjs';
import { observedConfig } from '../lib/project-config.mjs';

const evidence = 'invented edge observations';
const socket = '127.0.0.1';
const proxy = { socketAddr: socket, socketCountry: 'GB', remoteAddr: '192.0.2.4', remoteCountry: 'US' };
const geo = (matchVariable, ...matchValue) => ({ matchVariable, operator: 'GeoMatch', matchValue });
const rule = (name, priority, action, ...matchConditions) => ({ name, priority, action, matchConditions });
const all = { matchVariable: 'RequestUri', operator: 'StartsWith', matchValue: ['/'] };
const deny = rule('Other requests', 20, 'Block', all);
const us = rule('US visitors', 10, 'Allow', geo('RemoteAddr', 'US'));
const rate = { ruleType: 'RateLimitRule', rateLimitDurationInMinutes: 1, rateLimitThreshold: 2 };

function gate(customRules, addressFacts, { ipRestrictions, mode = 'Prevention' } = {}) {
  const observed = observedConfig({ evidence, firewall: { mode, customRules, addressFacts }, ipRestrictions });
  let now = 0;
  const edge = createEdgeAccess({ observed: () => observed, now: () => now });
  return {
    observed,
    advance(ms) {
      now += ms;
    },
    check(address = socket, headers = {}) {
      return edge.check(
        { socket: { remoteAddress: address }, headers, method: 'GET' },
        new URL('http://localhost/contact/'),
      );
    },
  };
}

test('the running portal applies a country rule before rendering and exposes rate details to the admin log', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'edge-geography-'));
  const cleanup = ownedFixture(t);
  cleanup.remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: site\nadx_name: Invented edge');
  await fs.writeFile(
    path.join(root, 'Home.webpage.yml'),
    'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: main',
  );
  await fs.writeFile(
    path.join(root, 'Main.pagetemplate.yml'),
    'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: content',
  );
  await fs.writeFile(path.join(root, 'Content.webtemplate.yml'), 'adx_webtemplateid: content\nadx_name: Content');
  await fs.writeFile(path.join(root, 'Content.webtemplate.source.html'), '<main>Portal content</main>');
  const burst = { ...rule('Burst', 1, 'Block', geo('SocketAddr', 'GB')), ...rate, rateLimitThreshold: 1 };
  const sim = await createSimulator({
    sourceDir: root,
    watch: false,
    port: 0,
    observed: gate([burst, us, deny], [proxy]).observed,
  });
  cleanup.add(() => sim.close());
  const first = await fetch(sim.url);
  assert.equal(first.status, 200);
  assert.match(await first.text(), /Portal content/);
  const second = await fetch(sim.url);
  assert.equal(second.status, 403);
  assert.doesNotMatch(await second.text(), /Portal content/);
  const { items } = await (
    await fetch(sim.url + '/_sim/api/logs?type=request', { headers: { 'x-sim-csrf': sim.csrf } })
  ).json();
  const matches = items.filter((item) => item.kind === 'edge');
  assert.ok(matches.some((item) => item.rule === us.name && item.decided));
  assert.equal(matches.find((item) => item.rule === 'Burst')?.rateLimit?.count, 2);
});

test('the Power Pages country allow then catch-all block scenario uses only recorded geography', () => {
  const { observed, check } = gate(
    [deny, us],
    [
      { socketAddr: socket, socketCountry: 'us' },
      { socketAddr: '127.0.0.2', socketCountry: 'ca' },
    ],
  );
  assert.deepEqual(observedConfig(observed).firewall, observed.firewall);
  assert.ok(!edgeDiagnostics(observed).some((item) => item.code === 'PORTAL_EDGE_FIREWALL_RULE_UNDECIDED'));
  const accepted = check('::ffff:127.0.0.1');
  assert.equal(accepted.refusal, null);
  assert.deepEqual(accepted.events, [{ rule: us.name, action: 'Allow', decided: true, enforced: false }]);
  const blocked = check('127.0.0.2');
  assert.equal(blocked.refusal.status, 403);
  assert.deepEqual(
    blocked.events.map((item) => item.rule),
    [deny.name],
  );
  const unknown = check('127.0.0.3');
  assert.equal(unknown.events[0].decided, false);
  assert.equal(unknown.refusal.status, 403);
});

test('an explicitly unmapped country ZZ is distinct from missing evidence and supports negation', () => {
  const { check } = gate(
    [rule('Outside region', 1, 'Block', { ...geo('SocketAddr', 'zz', 'CA'), negateCondition: true })],
    [
      { socketAddr: '::1', socketCountry: 'ZZ' },
      { socketAddr: socket, socketCountry: 'US' },
    ],
  );
  assert.equal(check('0:0:0:0:0:0:0:1').refusal, null);
  assert.equal(check().events[0].decided, true);
  assert.equal(check('127.0.0.3').events[0].decided, false);
  assert.equal(check('127.0.0.3').refusal.status, 403);
});

// @test-kind security: forwarded headers have no authority, socket restrictions remain independent of client facts.
test('original address and proxy socket decisions are independent without trusting forwarded headers', () => {
  const match = rule(
    'US client through GB',
    1,
    'Allow',
    geo('RemoteAddr', 'US'),
    geo('SocketAddr', 'GB'),
    { matchVariable: 'RemoteAddr', operator: 'Equals', matchValue: ['192.0.2.0/24'] },
    { matchVariable: 'SocketAddr', operator: 'Equals', matchValue: [socket] },
  );
  const headers = { 'x-forwarded-for': '203.0.113.1', 'x-country': 'CA' };
  for (const spelling of [socket, '::ffff:127.0.0.1', '::ffff:7f00:1'])
    assert.equal(gate([match, deny], [proxy]).check(spelling, headers).refusal, null);
  assert.equal(
    gate([match, deny], [proxy], { ipRestrictions: ['192.0.2.4'] }).check().refusal.code,
    'PORTAL_EDGE_IP_FORBIDDEN',
  );
  const withoutClient = { ...proxy };
  delete withoutClient.remoteCountry;
  const missing = gate([us, deny], [withoutClient]);
  assert.ok(edgeDiagnostics(missing.observed).some((item) => item.code === 'PORTAL_EDGE_FIREWALL_RULE_UNDECIDED'));
  assert.equal(missing.check(socket, headers).refusal.status, 403);
  assert.equal(gate([us, deny], []).check(socket, headers).refusal.status, 403);
});

// @test-kind security: incomplete observations and unknown values never cause a confident allow.
test('withheld or malformed geographic conditions stay undecided', () => {
  for (const matchValue of [null, ['unknown'], ['US', '']]) {
    const result = gate([rule('Region', 1, 'Allow', { ...geo('RemoteAddr'), matchValue }), deny], [proxy]).check();
    assert.equal(result.events[0].decided, false);
    assert.equal(result.refusal.status, 403);
  }
});

// @test-kind contract: only exact addresses and unambiguous two-letter observed country codes are accepted.
test('ambiguous address observations are rejected at configuration time', () => {
  for (const invalid of [
    {},
    [{}],
    [{ socketAddr: '127.0.0.0/8', socketCountry: 'CA' }],
    [proxy, proxy],
    [proxy, { ...proxy, socketAddr: '::ffff:127.0.0.1' }],
    [{ ...proxy, remoteAddr: 'not-an-address' }],
    [{ ...proxy, remoteCountry: 'Canada' }],
    [{ ...proxy, extra: true }],
    [{ socketAddr: socket, socketCountry: 'GB', remoteCountry: 'US' }],
  ])
    assert.throws(() => gate([us], invalid), /addressFacts/);
});

test('a rate rule acts only above its threshold, with separate windows per socket and no addresses in events', () => {
  const second = { ...proxy, socketAddr: '127.0.0.2' };
  const limit = { ...rule('Regional limit', 1, 'Block', geo('RemoteAddr', 'US')), ...rate };
  const { check, advance } = gate([limit], [proxy, second]);
  assert.equal(check().refusal, null);
  assert.equal(check().refusal, null);
  const blocked = check();
  assert.equal(blocked.refusal.status, 403);
  assert.deepEqual(blocked.events[0].rateLimit, { count: 3, threshold: 2, durationInMinutes: 1 });
  assert.doesNotMatch(JSON.stringify(blocked.events), /127\.0\.0|192\.0\.2/);
  assert.equal(check(second.socketAddr).refusal, null);
  advance(60000);
  assert.equal(check().refusal, null);
});

test('rate-limited Allow waits for the threshold before ending rule evaluation', () => {
  const { check } = gate([{ ...rule('Threshold', 1, 'Allow', all), ...rate }, deny], []);
  assert.equal(check().refusal.status, 403);
  assert.equal(check().refusal.status, 403);
  assert.equal(check().refusal, null);
});
