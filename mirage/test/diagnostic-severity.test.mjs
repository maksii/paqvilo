// @test-kind contract: mirage/docs/sim-administration.md: every diagnostic answers info, warning or error, its log line has the same level, and plug-in output has a buffer of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnosticLog, withSeverity } from '../lib/runtime-diagnostics.mjs';
import { startAdminHosts } from './support/admin-hosts.mjs';

const SEVERITIES = ['info', 'warning', 'error'];
const valid = (items) => items.every((item) => SEVERITIES.includes(item.severity));

test('a diagnostic keeps its valid severity, and one without it gets one from its code, error and status', () => {
  for (const [entry, severity] of [
    [{ code: 'RELOAD_FAILED', severity: 'info' }, 'info'],
    [{ code: 'PLUGIN_CLR_TRACE' }, 'info'],
    [{ code: 'PLUGIN_CLR_TELEMETRY', level: 'Error' }, 'info'],
    [{ code: 'CONNECTION_SIGNED_IN' }, 'info'],
    [{ code: 'FLOW_ACTION', status: 'Succeeded' }, 'info'],
    [{ code: 'FLOW_ACTION', status: 'Failed', error: { code: 'x' } }, 'warning'],
    [{ code: 'RELOAD_FAILED' }, 'error'],
    [{ code: 'WebApiTableNotEnabled' }, 'warning'],
    [{ code: 'DATAVERSE_API', status: 503 }, 'error'],
    [{ code: 'INVENTED', severity: 'loud' }, 'warning'],
    [{ message: 'no code' }, 'warning'],
  ])
    assert.equal(withSeverity(entry).severity, severity, JSON.stringify(entry));
  const complete = { code: 'INVENTED', severity: 'error' };
  assert.equal(withSeverity(complete), complete);
});

test('plug-in output never pushes a finding out, and both are listed in the order they were recorded', () => {
  const log = createDiagnosticLog({ limit: 3 });
  const failure = log.record({ code: 'RELOAD_FAILED' });
  for (let line = 0; line < 10; line++) log.record({ code: 'PLUGIN_CLR_TRACE', message: `ok ${line}` });
  log.record({ code: 'INVENTED' });
  assert.deepEqual(
    log.list().map((item) => item.message ?? item.code),
    ['RELOAD_FAILED', 'ok 7', 'ok 8', 'ok 9', 'INVENTED'],
  );
  assert.equal(
    log.find((item) => item.code === 'RELOAD_FAILED'),
    failure,
  );
  log.remove([failure]);
  assert.equal(
    log.find((item) => item.code === 'RELOAD_FAILED'),
    undefined,
  );
  for (let index = 0; index < 5; index++) log.record({ code: 'INVENTED', index });
  assert.deepEqual(
    log
      .list()
      .filter((item) => item.code === 'INVENTED')
      .map((item) => item.index),
    [2, 3, 4],
    'findings stay bounded',
  );
});

test('every diagnostic of both hosts answers a valid severity', async (t) => {
  for (const { name, sim, call } of await startAdminHosts(t)) {
    // A portal refusal on one host, a refused Dataverse token on the other.
    if (name === 'power-pages') assert.ok((await fetch(`${sim.url}/_api/contacts`)).status >= 400);
    else
      await fetch(sim.dataverse.authority + '/oauth2/v2.0/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: '77777777-7777-4777-8777-0000000000f9',
          client_secret: 'invented',
          scope: sim.dataverse.origin + '/.default',
        }),
      });
    const { diagnostics } = (await call('GET', '/api/diagnostics')).body;
    assert.ok(diagnostics.length > 0, name);
    assert.ok(valid(diagnostics), `${name}: ${JSON.stringify(diagnostics.filter((item) => !item.severity))}`);
    assert.ok(valid((await call('GET', '/api/state')).body.diagnostics), `${name} state`);
    if (name === 'power-pages') {
      const { items } = (await call('GET', '/api/logs?type=diagnostic')).body;
      assert.ok(items.some((line) => line.level === 'info') && items.some((line) => line.level === 'warning'));
      for (const line of items) assert.equal(line.level, line.diagnostic.severity, line.diagnostic.code);
    }
  }
});
