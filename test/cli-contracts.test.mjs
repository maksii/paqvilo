// @test-kind contract: every public command and action has selected help and predictable output on refusal.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGENT_ACTIONS } from '../lense/commands/agent.mjs';
import { lenseActions } from '../lense/cli-help.mjs';
import { DATAVERSE_COMMAND_OPTIONS, MIRAGE_ACTION_OPTIONS } from '../lense/cli-options.mjs';
import { MIRAGE_TOOL_USAGE_EXIT } from '../mirage/tool-registry.mjs';
import { routes, parseInvocation } from './helpers/cli-inventory.mjs';
import { boundedCommand } from './helpers/bounded-command.mjs';
import { tempDirSync } from './fixture.mjs';

const batch = fileURLToPath(new URL('./helpers/cli-batch.mjs', import.meta.url));
const textOnlyErrors = new Set([
  'demo',
  'acceptance',
  'baseline-suite',
  'enrich-reference',
  'parity-suite',
  'reference-parity',
  'verify',
]);

test('action help covers the registered actions and every route parses independently', () => {
  assert.deepEqual(new Set(lenseActions('agent')), new Set(AGENT_ACTIONS));
  assert.deepEqual(new Set(lenseActions('mirage')), new Set(Object.keys(MIRAGE_ACTION_OPTIONS)));
  assert.deepEqual(new Set(lenseActions('model-driven')), new Set(['dev', 'inspect']));
  assert.equal(new Set(routes).size, routes.length);
  for (const route of routes) {
    const words = route.split(' ');
    assert.equal(parseInvocation([...words, '--help']).route, route);
    assert.throws(() => parseInvocation([...words, '--invented-bogus']), /--invented-bogus/, route);
  }
});

function expectHelp({ route, help, jsonHelp }) {
  assert.equal(help.status, 0, route);
  assert.equal(help.stderr, '', route);
  const usage = route.startsWith('lense agent ') ? JSON.parse(help.stdout).usage : help.stdout;
  assert.match(usage, /Usage:\s+paqvilo /, route);
  const canonical = route.replace(/^lense mirage /, 'mirage ').replace(/^(lense|mirage) setup$/, 'setup');
  const [group, name, action] = canonical.split(' ');
  assert.ok(usage.includes('paqvilo ' + [group, name].filter(Boolean).join(' ')), route);
  if (action) assert.ok(usage.includes(action), route);
  if (route.startsWith('lense ') && route !== 'lense setup') {
    assert.equal(jsonHelp.status, 0, route);
    assert.equal(jsonHelp.stderr, '', route);
    const document = JSON.parse(jsonHelp.stdout);
    assert.equal(document.command, 'help', route);
    assert.equal(document.ok, true, route);
    assert.equal(document.usage.trim(), usage.trim(), route);
  }
}

function expectRefusal(route, result, json) {
  const [group, command] = route.split(' ');
  let status = 1;
  if (group === 'mirage') status = command === 'preflight' ? 2 : (MIRAGE_TOOL_USAGE_EXIT[command] ?? 1);
  assert.equal(result.status, status, route);
  if (json) {
    assert.equal(result.stderr, '', route);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'unsupported_option', route);
    assert.match(error.message, /--invented-bogus/, route);
  } else {
    assert.equal(result.stdout, '', route);
    assert.match(result.stderr.trimEnd(), /^[^\r\n]*--invented-bogus[^\r\n]*$/, route);
  }
}

function expectMissingInput(route, missing) {
  const command = route.split(' ')[1];
  assert.equal(missing.status, 1, route);
  assert.equal(missing.stderr, '', route);
  const { ok, error } = JSON.parse(missing.stdout);
  assert.equal(ok, false, route);
  assert.equal(error.code, 'DATAVERSE_COMMAND_FAILED', route);
  assert.equal(error.message, '--' + DATAVERSE_COMMAND_OPTIONS[command].required[0] + ' required for ' + route);
}

test('each CLI entry reports help, error streams and exit codes before any operation', async (t) => {
  const cwd = tempDirSync('paqvilo-entry-contracts-');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
  const { stdout, stderr, status } = await boundedCommand(t, process.execPath, [batch], { cwd, env });
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  const results = stdout
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    results.map((result) => result.route),
    routes,
  );
  for (const result of results) {
    const { route, refusal, beside, json, missing } = result;
    const [group, command] = route.split(' ');
    expectHelp(result);
    expectRefusal(route, refusal, route.startsWith('lense agent '));
    expectRefusal(route, beside, route.startsWith('lense agent '));
    expectRefusal(route, json, group !== 'mirage' || !textOnlyErrors.has(command));
    if (group === 'dataverse') expectMissingInput(route, missing);
  }
  assert.deepEqual(fs.readdirSync(cwd), []);
  t.diagnostic(`Checked ${results.length} command/action entries in one child process.`);
});
