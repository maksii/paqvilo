// @test-kind contract: which failed Mirage commands print the error's own code with --json, and which MIRAGE_FAILED (docs/cli.md, mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { hostedSite } from './support/hosted-site.mjs';

const CAPTURE = '.paqvilo/hosted-configuration/contoso/dev.json';
const S = ['--site', 'contoso', '--env', 'dev'];

/** The failure that a command prints, as JSON and as text. */
async function failure(site, ...args) {
  const json = await site.hosted('mirage', ...args, '--json');
  const text = await site.hosted('mirage', ...args);
  assert.deepEqual([json.status, json.stderr, text.status, text.stdout], [1, '', 1, ''], args.join(' '));
  const { ok, error } = JSON.parse(json.stdout);
  assert.equal(ok, false);
  assert.equal(text.stderr.trim(), error.message, 'the text is the message alone');
  return error;
}

test('capture-configuration names the refusal of a caution environment', async (t) => {
  const site = hostedSite(t, { environments: { dev: { url: 'https://real.example.test', caution: true } } });
  const to = ['--organisation', 'https://organisation.example.test', '--cdp', 'http://127.0.0.1:1'];
  const error = await failure(site, 'capture-configuration', ...S, ...to);
  assert.equal(error.code, 'caution_environment');
  assert.match(error.message, /refuses the caution environment contoso\/dev/);
});

test('compare-hosted names a capture of another version', async (t) => {
  const site = hostedSite(t);
  site.write(CAPTURE, { version: 1 });
  const error = await failure(site, 'compare-hosted', ...S);
  assert.equal(error.code, 'unusable_capture');
  assert.match(error.message, /Take it again with capture-configuration/);
});

test('compare-profiles names a wrong option value, and a failure without a code is MIRAGE_FAILED', async (t) => {
  const site = hostedSite(t);
  const unknown = await failure(site, 'compare-profiles', '--site', 'contoso', '--profiles', 'nope');
  assert.equal(unknown.code, 'invalid_argument');
  const uncoded = await failure(site, 'compare-profiles', '--site', 'contoso', '--suggest', 'dev');
  assert.equal(uncoded.code, 'MIRAGE_FAILED');
});

test('a command on a running Mirage names an unreachable runtime, unless MIRAGE_FAILED is its documented code', async (t) => {
  const site = hostedSite(t);
  const at = ['--origin', 'http://127.0.0.1:1'];
  for (const command of [
    ['scene', 'list'],
    ['local-resources', 'list'],
  ])
    assert.equal((await failure(site, ...command, ...at)).code, 'RuntimeUnreachable', command[0]);
  for (const command of [
    ['operations', 'list'],
    ['time', 'show'],
  ])
    assert.equal((await failure(site, ...command, ...at)).code, 'MIRAGE_FAILED', command[0]);
});

test('an unknown data action is MIRAGE_FAILED', async (t) => {
  const error = await failure(hostedSite(t), 'data', 'bogus');
  assert.equal(error.code, 'MIRAGE_FAILED');
  assert.match(error.message, /^Unknown data action "bogus"/);
});
