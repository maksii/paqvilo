// @test-kind contract: docs/cli.md (output and exit status): the tools that read a reference through a connected browser print `schemaVersion` and an `ok` that says what their exit status says.
// The commands are the real ones; only their browser connection is replaced, by one that answers with invented data.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSimulator } from '../mirage/server.mjs';
import { ownedClose } from '../mirage/testing/owned-fixture.mjs';
import { smallPortal } from './helpers/small-portal.mjs';

const live = new URL('../mirage/lib/live.mjs', import.meta.url).href;
const REFERENCE = ['--origin', 'https://contoso.example', '--cdp', 'http://127.0.0.1:1'];

const BRIDGE = `
import { LiveBridge } from ${JSON.stringify(live)};
Object.assign(LiveBridge.prototype, {
  async connect() {},
  async close() {},
  async request() { return { status: 200, headers: {}, body: 'Contoso' }; },
  async fetchXml() { return { entities: [{ itemid: 'one', name: 'Reference' }], more_records: false }; },
});
`;

function toolRunner({ directory, write }) {
  const hook = pathToFileURL(write('bridge.mjs', BRIDGE)).href;
  return (name, ...args) =>
    new Promise((resolve) => {
      const tool = fileURLToPath(new URL(`../mirage/${name}.mjs`, import.meta.url));
      execFile(
        process.execPath,
        ['--import', hook, tool, ...args, ...REFERENCE],
        { cwd: directory, encoding: 'utf8', windowsHide: true },
        (error, stdout, stderr) => {
          assert.ok(stdout, stderr);
          resolve({ status: error ? error.code : 0, document: JSON.parse(stdout) });
        },
      );
    });
}

test('reference-parity prints a passed and a failed comparison with the envelope', async (t) => {
  const portal = smallPortal(t);
  const run = toolRunner(portal);
  const app = await createSimulator({
    sourceDir: portal.file('portal'),
    projectRoot: portal.directory,
    port: 0,
    stateFile: portal.file('state.json'),
    // A reload during the comparison is a changed state.
    watch: false,
  });
  ownedClose(t, app);
  for (const [expectedStatus, status] of [
    [200, 0],
    [404, 1],
  ]) {
    const plan = portal.write('plan.json', [{ id: 'home', path: '/', statusOnly: true, expectedStatus }]);
    const result = await run('reference-parity', '--local', app.url, '--plan', plan, '--output', portal.file('out'));
    assert.equal(result.status, status, JSON.stringify(result.document));
    assert.deepEqual([result.document.schemaVersion, result.document.ok], [1, status === 0]);
    assert.equal(result.document.passed, status === 0);
  }
});

test('enrich-reference prints the imported tables with the envelope', async (t) => {
  const portal = smallPortal(t);
  const run = toolRunner(portal);
  const state = portal.write('state.json', {
    mappings: { item: { entitySet: 'items', idColumn: 'itemid' } },
    tables: { item: [] },
  });
  const fetchXml = '<fetch><entity name="item"><attribute name="name"/></entity></fetch>';
  const plan = portal.write('plan.json', [{ entity: 'item', fetchXml }]);
  const { status, document } = await run('enrich-reference', '--state', state, '--plan', plan);
  assert.equal(status, 0, JSON.stringify(document));
  assert.deepEqual([document.schemaVersion, document.ok, document.applied], [1, true, true]);
  assert.equal(document.tables[0].count, 1);
});
