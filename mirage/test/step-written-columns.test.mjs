// @test-kind observation: a step that writes a secured column or adds a lookup answers as Dataverse did, recorded 2026-12-24, two runs
// What a synchronous step at stage 10 or 20 writes into the Target, with the rights of the caller of the request: column
// security for a secured text, Append and AppendTo for a lookup. Invented schema and values, loopback only.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import {
  A,
  K,
  NEW_PART,
  X,
  linkOf,
  noCreate,
  noUpdate,
  organization,
  reset,
  start,
  stop,
  stored,
  user,
  web,
} from './support/hidden-lookups.mjs';

// The caller may create x_first and not update it, and update x_second and not create it.
const grants = { x_first: [4, 0], x_second: [0, 4] };
const steps = ['Create', 'Update', 'CreateMultiple', 'UpdateMultiple'].flatMap((message) =>
  [10, 20].map((stage) => ({ message, stage })),
);
let run = {},
  runAs = null,
  backend,
  administrator;
before(async () => {
  await start('PAQ_STEP_WRITTEN_COLUMNS');
  await organization.store.transact(() => {
    const { tables, mappings } = organization.store.state;
    const profile = tables.fieldsecurityprofile.find((row) => row.name === 'Invented');
    for (const [n, [name, [cancreate, canupdate]]] of Object.entries(grants).entries()) {
      mappings.x_part.fields[name] = structuredClone(mappings.x_part.fields.x_note);
      const permission = {
        fieldpermissionid: `77777777-7777-4777-8777-00000000050${n}`,
        fieldsecurityprofileid: { id: profile.fieldsecurityprofileid },
        entityname: 'x_part',
        attributelogicalname: name,
        canread: 0,
        cancreate,
        canupdate,
        canreadunmasked: 0,
      };
      tables.fieldpermission = [...tables.fieldpermission, permission];
    }
  });
  administrator = organization.store.state.tables.systemuser.find(
    (row) => row.applicationid === '55555555-5555-4555-8555-555555555555',
  ).systemuserid;
  const registered = steps.map(({ message, stage }, n) => ({
    id: `77777777-7777-4777-8777-00000000040${n}`,
    name: `${message} ${stage}`,
    entity: 'x_part',
    message,
    stage,
    enabled: true,
    rank: 1,
    mode: 0,
    typeName: `Contoso.${message}${stage}`,
    assemblyId: 'contoso',
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
  }));
  const handlers = new Map(
    registered.map(({ typeName, message, stage }) => [typeName, (context) => run[`${message} ${stage}`]?.(context)]),
  );
  backend = await createOrganizationBackend({
    store: organization.store,
    handlers,
    items: () =>
      pluginCatalogue({
        plugins: { steps: registered.map((step) => ({ ...step, impersonatingUserId: runAs })) },
        handlers,
        overrides: {},
        uploadedAssemblies: 'placeholder',
      }),
  });
});
after(async () => {
  await backend?.close();
  await stop();
});

beforeEach(async () => {
  run = {};
  runAs = null;
  await reset('x_all', null);
});

const setTo = (target) => () => ({ target });
const create = (more) => web('POST', 'x_parts', { x_partid: NEW_PART, x_name: 'new', ...more });
const update = (more) => web('PATCH', `x_parts(${K})`, { x_name: 'changed', ...more });
const newRow = () => stored().children.find((row) => row.x_partid === NEW_PART);
const nothingWritten = (label) => {
  assert.equal(newRow(), undefined, label);
  assert.equal(stored().child.x_name, 'K', label);
};

test('a secured column in the request of a caller who may not write it is refused', async () => {
  assert.deepEqual(await create({ x_second: 'sent' })(), noCreate('x_second'));
  assert.deepEqual(await update({ x_first: 'sent' })(), noUpdate('x_first'));
  nothingWritten();
});

test('a secured column that a step sets is checked as one the caller sent', async () => {
  for (const stage of [10, 20]) {
    for (const value of ['step', null]) {
      const label = `stage ${stage}, ${value}`;
      run = { [`Create ${stage}`]: setTo({ x_second: value }), [`Update ${stage}`]: setTo({ x_first: value }) };
      assert.deepEqual(await create()(), noCreate('x_second'), label);
      assert.deepEqual(await update()(), noUpdate('x_first'), label);
      nothingWritten(label);
    }
    run = { [`Create ${stage}`]: setTo({ x_first: 'step' }), [`Update ${stage}`]: setTo({ x_second: 'step' }) };
    assert.deepEqual(await create()(), { status: 204 });
    assert.deepEqual(await update()(), { status: 204 });
    assert.equal(newRow().x_first, 'step');
    assert.equal(stored().child.x_second, 'step');
    await reset('x_all', null);
  }
});

test('a step that clears a stored secured value is refused', async () => {
  for (const stage of [10, 20]) {
    await organization.store.transact(() => {
      organization.store.state.tables.x_part[0].x_first = 'stored';
    });
    run = { [`Update ${stage}`]: setTo({ x_first: null }) };
    assert.deepEqual(await update()(), noUpdate('x_first'));
    assert.equal(stored().child.x_first, 'stored');
  }
});

test('a step that overwrites the secured column of the caller does not lift the refusal', async () => {
  for (const stage of [10, 20]) {
    run = { [`Create ${stage}`]: setTo({ x_second: 'step' }) };
    assert.deepEqual(await create({ x_second: 'sent' })(), noCreate('x_second'));
    nothingWritten();
  }
});

test('one refused row fails a whole bulk request', async () => {
  const bulk = (message, rows) =>
    web('POST', `x_parts/Microsoft.Dynamics.CRM.${message}`, {
      Targets: rows.map((row) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.x_part', ...row })),
    });
  const other = '66666666-6666-4666-8666-000000000303';
  const cases = [
    ['Create', 'x_second', noCreate, [NEW_PART, other]],
    ['Update', 'x_first', noUpdate, [other, K]],
  ];
  for (const [message, column, refusal, ids] of cases)
    for (const stage of [10, 20])
      for (const bulkStep of [false, true]) {
        const label = `${message}, stage ${stage}, ${bulkStep ? 'bulk step' : 'row step'}`;
        await reset('x_all', null);
        if (message === 'Update')
          await organization.store.transact(() => {
            organization.store.state.tables.x_part.push({ x_partid: other, x_name: 'O', versionnumber: 8 });
          });
        run = bulkStep
          ? {
              [`${message}Multiple ${stage}`]: ({ targets: [first, second] }) => ({
                targets: [first, { ...second, attributes: { ...second.attributes, [column]: 'step' } }],
              }),
            }
          : {
              [`${message} ${stage}`]: ({ target }) =>
                target.x_name === 'two' ? { target: { [column]: 'step' } } : {},
            };
        const send = bulk(`${message}Multiple`, [
          { x_partid: ids[0], x_name: 'one' },
          { x_partid: ids[1], x_name: 'two' },
        ]);
        assert.deepEqual(await send(), refusal(column), label);
        assert.deepEqual(
          stored().children.map((row) => row.x_name),
          message === 'Update' ? ['K', 'O'] : ['K'],
          label,
        );
      }
});

test('the caller of the request counts, not the user a step runs as', async () => {
  const seen = [];
  const both = (stage) => ({
    [`Create ${stage}`]: ({ context }) => (seen.push(context.UserId), { target: { x_second: 'step' } }),
    [`Update ${stage}`]: ({ context }) => (seen.push(context.UserId), { target: { x_first: 'step' } }),
  });
  const asAdministrator = async (method, route, body) => (await organization.call('admin', method, route, body)).status;
  for (const stage of [10, 20]) {
    await reset('x_all', null);
    run = both(stage);
    runAs = administrator;
    assert.deepEqual(await create()(), noCreate('x_second'));
    assert.deepEqual(await update()(), noUpdate('x_first'));
    nothingWritten();
    runAs = user;
    seen.length = 0;
    assert.equal(await asAdministrator('POST', 'x_parts', { x_partid: NEW_PART, x_name: 'new' }), 201);
    assert.equal(await asAdministrator('PATCH', `x_parts(${K})`, { x_name: 'changed' }), 200);
    assert.deepEqual(seen, [user, user]);
    assert.equal(newRow().x_second, 'step');
    assert.equal(stored().child.x_first, 'step');
  }
});

// Runs `work` while the caller's role lacks one privilege.
async function without(privilege, work) {
  const { store } = organization;
  let removed;
  await store.transact(() => {
    const { tables } = store.state;
    const { privilegeid } = tables.privilege.find((row) => row.name.toLowerCase() === privilege);
    removed = tables.roleprivileges;
    tables.roleprivileges = removed.filter((row) => (row.privilegeid?.id ?? row.privilegeid) !== privilegeid);
    assert.notEqual(tables.roleprivileges.length, removed.length, privilege);
  });
  try {
    await work();
  } finally {
    await store.transact(() => {
      store.state.tables.roleprivileges = removed;
    });
  }
}
const box = { id: A, logical_name: 'x_box' };
const PRIVILEGES = ['prvappendtox_box', 'prvappendx_part'];
const refusedLink = ({ status, code, message }, privilege, label) => {
  assert.deepEqual([status, code], [403, '0x80040220'], label);
  assert.match(message.toLowerCase(), new RegExp(privilege), label);
};

test('a lookup that a stage 10 step adds to a create needs Append and AppendTo, one of a stage 20 step does not', async () => {
  for (const privilege of PRIVILEGES)
    await without(privilege, async () => {
      const sent = { 'x_all@odata.bind': `/x_boxes(${A})` };
      refusedLink(await create(sent)(), privilege, 'sent on create');
      refusedLink(await update(sent)(), privilege, 'sent on update');
      let later = 0;
      run = { 'Create 10': setTo({ x_all: box }), 'Create 20': () => void later++ };
      refusedLink(await create()(), privilege, 'stage 10');
      assert.equal(later, 0);
      nothingWritten();
      run = { 'Create 20': setTo({ x_all: box }), 'Update 20': setTo({ x_all: box }) };
      assert.deepEqual(await create()(), { status: 204 });
      assert.deepEqual(await update()(), { status: 204 });
      assert.equal(linkOf(newRow(), 'x_all'), A);
      assert.equal(linkOf(stored().child, 'x_all'), A);
      await reset('x_all', null);
    });
  run = { 'Create 10': setTo({ x_all: box }) };
  assert.deepEqual(await create()(), { status: 204 });
  assert.equal(linkOf(newRow(), 'x_all'), A);
});

// @test-kind unproven: what Mirage keeps for the neighbours of the recorded create; none of them is recorded
test('a stage 10 lookup on an update, on an upsert, and one that replaces or clears a sent lookup are not asked for', async () => {
  await without('prvappendtox_box', async () => {
    run = { 'Create 10': setTo({ x_all: box }), 'Update 10': setTo({ x_all: box }) };
    assert.deepEqual(await update()(), { status: 204 });
    assert.equal(linkOf(stored().child, 'x_all'), A);
    assert.deepEqual(await web('PATCH', `x_parts(${NEW_PART})`, { x_name: 'new' })(), { status: 204 });
    assert.equal(linkOf(newRow(), 'x_all'), A);
    await reset('x_all', X);
    run = { 'Create 10': setTo({ x_all: null }) };
    assert.deepEqual(await create()(), { status: 204 });
    assert.equal(linkOf(newRow(), 'x_all'), null);
  });
});
