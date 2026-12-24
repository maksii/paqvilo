// @test-kind observation: a plug-in's writes of a secured lookup and a step that adds the lookup to the Target answer as Dataverse did, recorded 2026-12-24, two runs
// A secured lookup in the plug-in pipeline: the service of the calling user, the system service, and a step that adds the
// lookup to the caller's write. The services were recorded in the plug-in of a custom API; here a step of another table
// calls them. Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import {
  A,
  K,
  LOOKUPS,
  NEW_PART,
  RIGHTS,
  X,
  linkOf,
  noCreate,
  noUpdate,
  organization,
  reset,
  start,
  stop,
  stored,
  web,
} from './support/hidden-lookups.mjs';

// The steps: one on the parent, whose plug-in writes the child, and one per stage of the child's own create and update.
const STEPS = [
  ['x_box', 'Update', 40],
  ['x_part', 'Create', 10],
  ['x_part', 'Create', 20],
  ['x_part', 'Update', 10],
  ['x_part', 'Update', 20],
].map(([entity, message, stage], n) => ({
  id: `66666666-6666-4666-8666-00000000040${n}`,
  name: `${message} ${stage}`,
  entity,
  message,
  stage,
  enabled: true,
  rank: 1,
  mode: 0,
  typeName: 'Invented.Parts',
  assemblyId: 'invented',
  supportedDeployment: 0,
  filteringAttributes: [],
  images: [],
}));
let run = {},
  backend;
before(async () => {
  await start('PAQ_SECURED_LOOKUP_PLUGINS');
  const handlers = new Map(
    STEPS.map(({ id, entity, stage }) => [id, (context) => run[`${entity} ${stage}`]?.(context)]),
  );
  const items = pluginCatalogue({
    plugins: { steps: STEPS },
    handlers,
    overrides: {},
    uploadedAssemblies: 'placeholder',
  });
  backend = await createOrganizationBackend({ store: organization.store, handlers, items: () => items });
});
after(async () => {
  await backend?.close();
  await stop();
});

const box = (boxId) => ({ id: boxId, logical_name: 'x_box' });
// A plug-in on a write the caller may make: its main effect is the write of the child.
const WRITES = {
  'Update of an empty lookup': [null, (service, name) => service.update('x_part', K, { [name]: box(A) }), A],
  'Update of a set lookup': [X, (service, name) => service.update('x_part', K, { [name]: box(A) }), A],
  'Update to null': [X, (service, name) => service.update('x_part', K, { [name]: null }), null],
  Create: [X, (service, name) => service.create('x_part', { x_partid: NEW_PART, x_name: 'new', [name]: box(A) }), A],
};
const callPlugin = web('PATCH', `x_boxes(${X})`, { x_name: 'changed' });
const nothingWritten = (lookup, parent, label) => {
  const { boxes, children, child } = stored();
  assert.equal(linkOf(child, lookup), parent, label);
  assert.equal(children.length, 1, label);
  assert.equal(boxes[1].x_name, 'X', label);
};

test("the calling user's service needs the permission of the write, the system service none", async () => {
  for (const [what, [parent, write, linked]] of Object.entries(WRITES))
    for (const lookup of LOOKUPS)
      for (const system of [false, true]) {
        await reset(lookup, parent);
        run = {
          'x_box 40': (context) => void write(system ? context.organizationService(null) : context.service, lookup),
        };
        const label = `${what}, ${lookup}, ${system ? 'system' : 'caller'}`;
        const answer = await callPlugin();
        const create = what === 'Create';
        if (system || RIGHTS[lookup][create ? 0 : 1]) {
          assert.deepEqual(answer, { status: 204 }, label);
          const row = stored().children.find((item) => item.x_partid === (create ? NEW_PART : K));
          assert.equal(linkOf(row, lookup), linked, label);
        } else {
          assert.deepEqual(answer, (create ? noCreate : noUpdate)(lookup), label);
          nothingWritten(lookup, parent, label);
        }
      }
});

test('a plug-in that catches the refusal and goes on ends the whole write', async () => {
  for (const [what, [parent, write]] of Object.entries(WRITES)) {
    await reset('x_none', parent);
    let caught = null;
    run = {
      'x_box 40': ({ service }) => {
        try {
          write(service, 'x_none');
        } catch (error) {
          caught = error;
        }
      },
    };
    assert.deepEqual(
      await callPlugin(),
      {
        status: 400,
        code: '0x8009000c',
        message:
          'ISV code reduced the open transaction count. Custom plug-ins should not catch exceptions from OrganizationService calls and continue processing.',
      },
      what,
    );
    assert.equal(caught.message, (what === 'Create' ? noCreate : noUpdate)('x_none').message);
    nothingWritten('x_none', parent, what);
  }
});

test('a lookup that a step adds to the Target is checked as one the caller sent', async () => {
  for (const stage of [10, 20])
    for (const lookup of LOOKUPS) {
      for (const [parent, added] of [
        [null, box(A)],
        [X, box(A)],
        [X, null],
      ]) {
        await reset(lookup, parent);
        run = { [`x_part ${stage}`]: () => ({ target: { [lookup]: added } }) };
        const label = `PATCH, stage ${stage}, ${lookup}, ${parent} to ${added?.id}`;
        const answer = await web('PATCH', `x_parts(${K})`, { x_name: 'changed' })();
        const allowed = RIGHTS[lookup][1] !== 0;
        assert.deepEqual(answer, allowed ? { status: 204 } : noUpdate(lookup), label);
        assert.equal(linkOf(stored().child, lookup), allowed ? (added?.id ?? null) : parent, label);
        assert.equal(stored().child.x_name, allowed ? 'changed' : 'K', label);
      }
      await reset(lookup, null);
      run = { [`x_part ${stage}`]: () => ({ target: { [lookup]: box(A) } }) };
      const label = `POST, stage ${stage}, ${lookup}`;
      const answer = await web('POST', 'x_parts', { x_partid: NEW_PART, x_name: 'new' })();
      const row = stored().children.find((item) => item.x_partid === NEW_PART);
      if (RIGHTS[lookup][0]) {
        assert.deepEqual(answer, { status: 204 }, label);
        assert.equal(linkOf(row, lookup), A, label);
      } else {
        assert.deepEqual(answer, noCreate(lookup), label);
        assert.equal(row, undefined, label);
      }
    }
});

test('a step that adds nothing changes nothing', async () => {
  run = {};
  for (const lookup of LOOKUPS) {
    await reset(lookup, X);
    assert.deepEqual(await web('PATCH', `x_parts(${K})`, { x_name: 'changed' })(), { status: 204 });
    assert.equal(linkOf(stored().child, lookup), X);
  }
});

// @test-kind unproven: the recorded rule of a lookup that a step adds, on another secured column and on the rows of a bulk message; neither is recorded
test('another secured column that a step adds, and a row of a bulk message, follow the same rule', async () => {
  const bulk = (message, row) =>
    web('POST', `x_parts/Microsoft.Dynamics.CRM.${message}`, {
      Targets: [{ '@odata.type': 'Microsoft.Dynamics.CRM.x_part', x_name: 'changed', ...row }],
    });
  const update = web('PATCH', `x_parts(${K})`, { x_name: 'changed' });
  const create = web('POST', 'x_parts', { x_partid: NEW_PART, x_name: 'new' });
  const cases = [
    [{ x_note: 'added' }, update, noUpdate('x_note')],
    [{ x_note: 'added' }, create, noCreate('x_note')],
    [{ x_none: box(A) }, bulk('UpdateMultiple', { x_partid: K }), noUpdate('x_none')],
    [{ x_create: box(A) }, bulk('UpdateMultiple', { x_partid: K }), noUpdate('x_create')],
    [{ x_none: box(A) }, bulk('CreateMultiple', { x_partid: NEW_PART }), noCreate('x_none')],
    [{ x_update: box(A) }, bulk('CreateMultiple', { x_partid: NEW_PART }), noCreate('x_update')],
    [{ x_all: box(A) }, bulk('UpdateMultiple', { x_partid: K }), { status: 204 }],
    [{ x_all: box(A) }, bulk('CreateMultiple', { x_partid: NEW_PART }), { status: 200 }],
  ];
  for (const stage of [10, 20])
    for (const [target, send, expected] of cases) {
      const label = `stage ${stage}, ${JSON.stringify(target)}, ${expected.message ?? 'allowed'}`;
      await reset('x_none', X);
      run = { [`x_part ${stage}`]: () => ({ target }) };
      assert.deepEqual(await send(), expected, label);
      const { child, children } = stored();
      if (expected.status === 403) assert.deepEqual([child.x_name, child.x_note, children.length], ['K', undefined, 1]);
      else assert.equal(linkOf(children.at(-1), 'x_all'), A, label);
    }
});
