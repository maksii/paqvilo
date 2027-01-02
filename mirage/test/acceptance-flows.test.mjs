// @test-kind contract: an acceptance flow with a key the runner would ignore is Paqvilo's own refusal before a run
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runAcceptance } from '../acceptance.mjs';
import { assertAcceptanceStep, validateAcceptanceFlows } from '../lib/acceptance-flows.mjs';

const flow = (step, more) => [{ name: 'Orders', steps: [{ action: 'navigate', path: '/' }, step], ...more }];
const refusal = (flows) => {
  try {
    validateAcceptanceFlows(flows);
  } catch (error) {
    return error.message;
  }
  return null;
};

test('a step whose check would be skipped is refused with the flow, the step and the key', () => {
  for (const [step, message] of [
    [{ action: 'text', selector: 'h1', text: 'Invoices' }, /^step 2 \(text\) of flow 'Orders' would ignore 'text'/],
    [{ action: 'text', selector: 'h1', expected: 'Invoices' }, /does not know the option 'expected'/],
    [{ action: 'text', selector: 'h1' }, /needs the expected text as 'value'/],
    [{ action: 'text', role: 'heading' }, /needs the expected text as 'value'/],
    [{ action: 'text', selector: 'h1', value: '' }, /takes a non-empty text as 'value'/],
    [{ action: 'visible', selector: 'h1', text: 'Invoices' }, /would ignore 'text' beside 'selector'/],
    [{ action: 'visible', selector: 'h1', name: 'Invoices' }, /would ignore 'name' beside 'selector'/],
    [{ action: 'text', selector: 'h1', value: 'Orders', exact: true }, /would ignore 'exact' beside 'selector'/],
    [{ action: 'visible', selector: 'h1', visible: 'false' }, /takes true or false as 'visible'/],
    [{ action: 'check', selector: '#a', checked: 'false' }, /takes true or false as 'checked'/],
    [{ action: 'value', selector: '#a' }, /needs a string as 'value'/],
    [{ action: 'value', selector: '#a', value: '', contains: true }, /needs a non-empty 'value' with 'contains'/],
    [{ action: 'record', entity: 'x_item', field: { name: 'nope' }, count: 3 }, /'field' \(did you mean 'fields'\?\)/],
    [{ action: 'record', entity: 'x_item', contains: { name: '' } }, /object of non-empty strings as 'contains'/],
    [{ action: 'record', entity: 'x_item', count: '3' }, /takes an integer of 0 or more as 'count'/],
    [{ action: 'url', path: '/', query: 'x=1' }, /does not know the option 'query'/],
    [{ action: 'url', path: '/', value: '1' }, /needs 'queryName' and 'value' together/],
    [{ action: 'navigate', path: '/', statuss: 404 }, /'statuss' \(did you mean 'status'\?\)/],
    [{ action: 'click' }, /needs a selector, role, label or text/],
    [{ action: 'reveal', selector: '#a', trigger: { selector: '#b', text: 'More' } }, /trigger of step 2 .* 'text'/],
    [{ action: 'visble', selector: 'h1' }, /'visble' in step 2 of flow 'Orders' \(did you mean 'visible'\?\)/],
    [{ action: 'constructor' }, /Unsupported acceptance action 'constructor'/],
    [null, /step 2 of flow 'Orders' must be an object/],
  ])
    assert.match(String(refusal(flow(step))), message, JSON.stringify(step));
});

test('a flow key that would be ignored is refused', () => {
  const step = { action: 'settle' };
  assert.match(refusal(flow(step, { mode: 'Live' })), /takes 'local' or 'live' as 'mode'/);
  assert.match(
    refusal(flow(step, { allowedHttpStatus: [404] })),
    /'allowedHttpStatus' \(did you mean 'allowedHttpStatuses'\?\)/,
  );
  assert.match(refusal(flow(step, { allowedHttpStatuses: ['404'] })), /array of HTTP statuses/);
  assert.match(
    refusal(flow(step, { allowQuickViewReloads: true })),
    /: remove allowQuickViewReloads, because .* passes by default/,
  );
  assert.match(refusal([{ steps: [] }]), /flow 1 must be an object with a non-empty name/);
  assert.match(refusal([{ name: 'Orders' }]), /needs an array of steps/);
});

test('steps that check something are accepted, a locator without a value and a pure count included', () => {
  const item = { entity: 'x_item' };
  for (const step of [
    { action: 'text', text: 'Orders' },
    { action: 'text', role: 'heading', name: 'Orders', exact: false },
    { action: 'text', selector: 'h1', value: 5, description: 'Five orders', timeout: 100 },
    { action: 'visible', label: 'Name', visible: false, frame: ['#outer', '#inner'] },
    { action: 'value', selector: '#a', value: '' },
    { action: 'fill', selector: '#a', value: '', mutation: true },
    { action: 'select', selector: '#a', value: ['1', '2'] },
    { action: 'check', selector: '#a' },
    { action: 'record', ...item, count: 3 },
    { action: 'waitRecord', ...item, fields: { name: null }, contains: { note: 'a' }, variable: 'v', idColumn: 'id' },
    { action: 'url', path: '/done', queryName: 'id', value: '{{v}}', waitUntil: 'load' },
    { action: 'richtext', field: 'x_note', value: '', mode: 'adapter' },
    { action: 'reveal', selector: '#a', trigger: { role: 'button', name: 'More' } },
    { action: 'identity', contactId: 'c', roles: [] },
    { action: 'preset', id: 'demo' },
    { action: 'screenshot', name: 'done' },
    { action: 'load' },
  ])
    assert.equal(refusal(flow(step)), null, JSON.stringify(step));
});

test('a variable that expands to nothing leaves no step without a check', () => {
  const step = { action: 'text', selector: 'h1', value: '{{title}}' };
  assertAcceptanceStep(step, 'Orders', 0);
  assert.throws(() => assertAcceptanceStep({ ...step, value: '' }, 'Orders', 0), /takes a non-empty text as 'value'/);
});

test('a refused flow writes no evidence folder and asks the runtime nothing', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-acceptance-flows-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outputDir = path.join(root, 'evidence');
  // Port 1 answers nothing: a run that got this far would name the origin instead.
  const options = { localUrl: 'http://127.0.0.1:1', outputDir };
  await assert.rejects(runAcceptance({ ...options, flows: flow({ action: 'text', selector: 'h1' }) }), {
    name: 'TypeError',
    message: /needs the expected text/,
  });
  await assert.rejects(
    runAcceptance({
      ...options,
      flows: flow({ action: 'settle' }),
      expectedPageErrors: [{ message: 'x', page: '/', script: '/a.js', evidence: 'Seen.', flwo: 'Orders' }],
    }),
    /expectedPageErrors\[0\] does not know the option 'flwo' \(did you mean 'flow'\?\)/,
  );
  const plan = path.join(root, 'flows.json');
  await fs.writeFile(plan, JSON.stringify(flow({ action: 'visble', selector: 'h1' })));
  const program = path.join(import.meta.dirname, '..', 'acceptance.mjs');
  await assert.rejects(
    promisify(execFile)(process.execPath, [
      program,
      ...['--local', options.localUrl, '--plan', plan, '--output', outputDir],
    ]),
    { code: 1, stderr: /'visble' in step 2 of flow 'Orders' \(did you mean 'visible'\?\)/ },
  );
  await assert.rejects(fs.stat(outputDir), { code: 'ENOENT' });
});
