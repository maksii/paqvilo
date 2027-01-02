// @test-kind security: a bind in the portal Web API tells a visitor without the rights nothing about the row it names; each position is recorded in the replay suite portal-webapi/upstream-bind-rights
import test from 'node:test';
import assert from 'node:assert/strict';
import { openUpstreamSite } from './parity/upstream-fixture-site.mjs';

const [UPPER, PARENT, CHILD] = ['ctso_upbupperrow', 'ctso_upbparentrow', 'ctso_upbchildrow'];
const id = (n) => `c5c5c5c5-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [FIRST, SECOND, MISSING] = [id(8801), id(8802), id(8899)];
const [OWN_CHILD, LOOSE_CHILD] = [id(8821), id(8823)];
const bind = (key, table = PARENT) => ({ 'ctso_up@odata.bind': `/${table}s(${key})` });

async function openSite(t, phase, options = {}) {
  const site = await openUpstreamSite({ family: `binds-${phase}`, dataModel: 'standard', ...options });
  t.after(() => site.close());
  const answer = ({ status, body }) => ({ status, error: body?.error ?? null });
  return {
    site,
    create: async (body) => answer(await site.portal('POST', `/_api/${CHILD}s`, { ctso_name: 'bind new', ...body })),
    update: async (key, body) => answer(await site.portal('PATCH', `/_api/${CHILD}s(${key})`, body)),
    rows: async () =>
      (
        await site.organization('GET', `${CHILD}s?$select=ctso_name,ctso_shown,_ctso_up_value&$orderby=ctso_name`)
      ).body.value.map(({ ctso_name: name, ctso_shown: shown, _ctso_up_value: parent }) => [name, shown, parent]),
  };
}
const codeOf = ({ status, error }) => [status, error?.code ?? null];

// Cases <model>:no-append, no-appendto, full, parent-both, no-parent-permission, no-parent-read and column-unlisted.
for (const phase of [
  'no-append',
  'no-appendto',
  'full',
  'parent-both',
  'no-parent-permission',
  'no-parent-read',
  'column-unlisted',
])
  test(`without Append To on the written table a bind does not tell whether the row exists: ${phase}`, async (t) => {
    const { create, update, rows } = await openSite(t, phase);
    const before = await rows();
    const other = { ctso_shown: 'after' };
    const existing = [await create(bind(FIRST)), await update(LOOSE_CHILD, { ...other, ...bind(FIRST) })];
    const missing = [await create(bind(MISSING)), await update(LOOSE_CHILD, { ...other, ...bind(MISSING) })];
    assert.deepEqual(existing.map(codeOf), [
      [403, '90040106'],
      [403, '90040106'],
    ]);
    assert.deepEqual(missing, existing);
    assert.deepEqual(await rows(), before, 'nothing of a refused request is written');
  });

// Cases <model>:shape-b-roleless-parent-scope:PATCH bind, PATCH bind missing parent and PATCH without bind.
test('without Write on the row an update does not tell whether the bound row exists', async (t) => {
  const { update, rows } = await openSite(t, 'shape-b-roleless-parent-scope');
  const before = await rows();
  const answers = [];
  for (const body of [bind(FIRST), bind(SECOND), bind(MISSING), { ctso_shown: 'after' }])
    answers.push(await update(LOOSE_CHILD, body));
  assert.deepEqual(codeOf(answers[0]), [403, '90040102']);
  for (const answer of answers) assert.deepEqual(answer, answers[0]);
  assert.deepEqual(await rows(), before);
});

// The same answers as the recorded ones of a permission that gives nothing (one run, 2027-01-01, standard data model).
test('without Create or Write a bind does not tell whether the row exists', async (t) => {
  const { create, update, rows } = await openSite(t, 'full', { roles: [] });
  const before = await rows();
  for (const [send, code] of [
    [create, '90040103'],
    [(body) => update(LOOSE_CHILD, body), '90040102'],
  ]) {
    const existing = await send(bind(FIRST));
    assert.deepEqual(codeOf(existing), [403, code]);
    assert.deepEqual(await send(bind(MISSING)), existing);
  }
  assert.deepEqual(await rows(), before);
});

// @test-kind unproven: a bind inside a nested new row was not recorded; Mirage asks Create on the outer row first there too
test('without Create a bind inside a nested row does not tell whether the row exists', async (t) => {
  const { create } = await openSite(t, 'full', { roles: [] });
  const nested = (key) => ({ ctso_up: { ctso_name: 'bind nested', ...bind(key, UPPER) } });
  const existing = await create(nested(id(8811)));
  assert.deepEqual(codeOf(existing), [403, '90040103']);
  assert.deepEqual(await create(nested(MISSING)), existing);
});

// @test-kind unproven: Append To with a narrower scope than Write was not recorded; Mirage asks it for the stored row
test('Append To that reaches neither the stored nor the changed row refuses a missing and an existing row alike', async (t) => {
  const { update } = await openSite(t, 'local-narrow-append-to');
  const existing = await update(LOOSE_CHILD, bind(SECOND));
  assert.deepEqual(codeOf(existing), [403, '90040106']);
  assert.deepEqual(await update(LOOSE_CHILD, bind(MISSING)), existing);
  assert.equal((await update(OWN_CHILD, bind(FIRST))).status, 204);
});

// @test-kind unproven: a create that only a Parent scope permission gives, without Append To, was not recorded with a bind
test('a Parent scope create without Append To does not tell whether the bound row exists', async (t) => {
  for (const [phase, code] of [
    ['local-parent-create', '90040106'],
    ['local-parent-create-column-unlisted', '90040101'],
  ]) {
    const { create, rows } = await openSite(t, phase);
    const before = await rows();
    const existing = await create(bind(FIRST));
    assert.deepEqual(codeOf(existing), [403, code], phase);
    assert.deepEqual(await create(bind(MISSING)), existing, phase);
    assert.deepEqual(await rows(), before);
  }
});

// Cases <model>:reversed: the visitor may link the row, and a missing one answers the 404 of its key.
test('a visitor with Append To and Append links the row and is told that a missing one does not exist', async (t) => {
  const { create, update } = await openSite(t, 'reversed');
  assert.equal((await create(bind(FIRST))).status, 204);
  assert.equal((await update(LOOSE_CHILD, bind(SECOND))).status, 204);
  assert.deepEqual(codeOf(await create(bind(MISSING))), [404, '9004010D']);
  assert.deepEqual(codeOf(await update(LOOSE_CHILD, bind(MISSING))), [404, '9004010D']);
});
