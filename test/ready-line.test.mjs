// @test-kind contract: the ready line of the dev commands (docs/cli.md, "The ready line") and the problem matcher that waits for it
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { DEV_PROBLEM_MATCHER, readyLine } from '../lense/dev-messages.mjs';
import { developStandalone } from '../lense/standalone-mirage.mjs';
import { startupProgress } from '../lense/startup-progress.mjs';

const READY_PATTERN = DEV_PROBLEM_MATCHER.background.endsPattern;

test('the line is PAQVILO READY, the tool and the origin of the page, as documented', () => {
  assert.equal(
    readyLine('lense', 'https://dev.example.test/orders?code=invented#a'),
    'PAQVILO READY lense https://dev.example.test',
  );
  assert.equal(readyLine('mirage', 'http://127.0.0.1:8787/_sim/'), 'PAQVILO READY mirage http://127.0.0.1:8787');
  const page = fs.readFileSync(new URL('../docs/cli.md', import.meta.url), 'utf8');
  const documented = /`(\^PAQVILO READY [^`]+)`/.exec(page)[1];
  assert.equal(documented, READY_PATTERN);
  for (const line of page.match(/^PAQVILO READY .*$/gm)) assert.match(line, new RegExp(documented));
});

test('a dev command prints the line once, on a line of its own, after its first page has loaded', async (t) => {
  const lines = [];
  let loaded = false;
  const controller = new AbortController();
  t.mock.method(console, 'log', (line) => {
    lines.push(String(line));
    if (!new RegExp(READY_PATTERN).test(String(line))) return;
    assert.ok(loaded, 'the page has loaded');
    controller.abort();
  });
  const page = Object.assign(new EventEmitter(), {
    goto: async () => {
      loaded = true;
      return null;
    },
    waitForLoadState: async () => {},
    isClosed: () => false,
    url: () => 'http://127.0.0.1:4321/_sim/',
  });
  const context = Object.assign(new EventEmitter(), { browser: () => null, pages: () => [page] });
  await developStandalone(
    { runtime: { kind: 'dataverse-api' }, browser: {} },
    { startup: startupProgress({ write() {} }) },
    { url: 'http://127.0.0.1:4321' },
    { open: async () => ({ context, attached: false, close: async () => {} }), signal: controller.signal },
  ).catch((error) => assert.equal(error.name, 'AbortError'));
  assert.deepEqual(
    lines.filter((line) => line.startsWith('PAQVILO READY')),
    ['PAQVILO READY mirage http://127.0.0.1:4321'],
  );
});
