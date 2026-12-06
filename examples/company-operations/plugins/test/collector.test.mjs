// @test-kind contract: the company-operations collector accepts only valid claims and envelopes, splits events without loss and starts from any folder
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { claimsValid, validateEnvelope, chunks } from '../collector/protocol.mjs';
const operation = '11111111-1111-4111-a111-111111111111',
  span = '22222222-2222-4222-a222-222222222222';
const cfg = { issuer: 'https://login.microsoftonline.com/test/v2.0', tenant: 'test', audience: 'lab', now: 1000 };
test('collector claims require signed-token shape and application role', () => {
  const good = {
    iss: cfg.issuer,
    aud: cfg.audience,
    tid: cfg.tenant,
    oid: operation,
    exp: 1500,
    roles: ['LabCapture.Write'],
  };
  assert.equal(claimsValid(good, cfg), true);
  for (const bad of [
    { roles: 'LabCapture.Write' },
    { oid: 'forged' },
    { aud: 'other' },
    { exp: 100 },
    { roles: ['PrefixLabCapture.WriteSuffix'] },
    { nbf: 1500 },
  ])
    assert.equal(claimsValid({ ...good, ...bad }, cfg), false);
});
test('worker verifies payload hash and envelope identity before evidence writes', () => {
  const payload = JSON.stringify({
    schemaVersion: 1,
    operationId: operation,
    spanId: span,
    artifact: 'PluginReceivedQuery.Stage20.Late',
    context: { MessageName: 'RetrieveMultiple' },
  });
  const envelope = {
    schemaVersion: 1,
    operationId: operation,
    eventKey: 'a'.repeat(64),
    payload,
    payloadHash: createHash('sha256').update(payload).digest('hex'),
  };
  assert.equal(validateEnvelope(envelope).capture.operationId, operation);
  assert.throws(() => validateEnvelope({ ...envelope, payload: payload + ' ' }), /HashMismatch/);
  const wrong = JSON.stringify({ ...JSON.parse(payload), operationId: span });
  assert.throws(
    () =>
      validateEnvelope({ ...envelope, payload: wrong, payloadHash: createHash('sha256').update(wrong).digest('hex') }),
    /InvalidCapture/,
  );
});
test('the collector listens when started from a folder with a space in its name', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'collector start '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const file of ['cli.mjs', 'plugins/collector/collector.mjs', 'plugins/collector/protocol.mjs'])
    await fs.cp(new URL(`../../${file}`, import.meta.url), path.join(root, file));
  const child = spawn(process.execPath, [path.join(root, 'plugins/collector/collector.mjs')], {
    env: {
      ...process.env,
      CO_COLLECTOR_TENANT: operation,
      CO_COLLECTOR_AUDIENCE: 'lab',
      CO_COLLECTOR_BLOB_URL: 'https://invented.blob.core.windows.net',
      CO_COLLECTOR_CONTAINER: 'captures',
      // Refused when the collector listens: a collector that takes itself for an import exits in silence instead.
      PORT: 'not-a-port',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let errors = '';
  child.stderr.on('data', (chunk) => (errors += chunk));
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(errors, /ERR_SOCKET_BAD_PORT/);
});
test('event chunking preserves UTF16 surrogate pairs and exact content', () => {
  const value = 'x'.repeat(127999) + '😀' + 'y'.repeat(128001);
  const parts = chunks(value);
  assert.equal(parts.join(''), value);
  assert.ok(parts.every((p) => p.length <= 128000 && !/[\uD800-\uDBFF]$/.test(p)));
  assert.equal(
    createHash('sha256').update(parts.join('')).digest('hex'),
    createHash('sha256').update(value).digest('hex'),
  );
});
