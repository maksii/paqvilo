// @test-kind security: an acceptance runner accepts only a loopback runtime that answers from local data.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertLocalRuntime } from '../acceptance-api.mjs';

const ORIGIN = 'http://127.0.0.1:3000';
const state = (config = {}) => ({ config: { mode: 'local', pageMode: 'local', endpoints: [], ...config } });
const LIVE = /requires local data\/page providers and no live endpoint routing/;

test('a local runtime on a loopback address is accepted', () => {
  for (const origin of [ORIGIN, 'http://localhost:3000', 'http://[::1]:3000'])
    assert.equal(assertLocalRuntime(state(), origin), undefined);
  assertLocalRuntime(state({ endpoints: undefined }), ORIGIN);
  assertLocalRuntime(state({ endpoints: [{ path: '/a', mode: 'local' }] }), ORIGIN);
});

test('a live provider or one live endpoint is refused, and so is a state that does not say', () => {
  assert.throws(() => assertLocalRuntime(state({ mode: 'live' }), ORIGIN), LIVE);
  assert.throws(() => assertLocalRuntime(state({ pageMode: 'live' }), ORIGIN), LIVE);
  const endpoints = [
    { path: '/a', mode: 'local' },
    { path: '/b', mode: 'live' },
  ];
  assert.throws(() => assertLocalRuntime(state({ endpoints }), ORIGIN), LIVE);
  for (const unknown of [null, {}, { config: {} }]) assert.throws(() => assertLocalRuntime(unknown, ORIGIN), LIVE);
});

test('an address outside this machine or with credentials is refused', () => {
  for (const origin of ['https://portal.example.test', 'http://127.0.0.1.example.test', 'http://user:x@127.0.0.1'])
    assert.throws(() => assertLocalRuntime(state(), origin), /must use loopback without credentials/);
  assert.throws(() => assertLocalRuntime(state()), /assertLocalRuntime\(state, origin\) requires the origin/);
});
