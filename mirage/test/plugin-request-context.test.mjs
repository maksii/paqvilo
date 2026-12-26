// @test-kind observation: which Create steps a filter admits, the parents of a Create inside a PATCH the write of a read step and a failed asynchronous step, recorded 2026-12-24, two runs
// Steps on one table of its own, driven over the Dataverse Web API by an application user with full rights. Invented schema
// and values, loopback only.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `88888888-8888-4888-8888-${String(n).padStart(12, '0')}`;
const BOX = id(1);
const text = { dataverseType: 'nvarchar' };
const mappings = {
  x_box: {
    logicalName: 'x_box',
    entitySet: 'x_boxes',
    idColumn: 'x_boxid',
    nameColumn: 'x_name',
    fields: {
      x_name: text,
      x_text: text,
      x_number: { dataverseType: 'int' },
      statecode: { dataverseType: 'state' },
      statuscode: { dataverseType: 'status' },
      createdon: { dataverseType: 'datetime' },
      createdby: { dataverseType: 'lookup', targets: ['systemuser'] },
      ownerid: { dataverseType: 'owner', targets: ['systemuser', 'team'] },
    },
  },
  x_log: {
    logicalName: 'x_log',
    entitySet: 'x_logs',
    idColumn: 'x_logid',
    nameColumn: 'x_name',
    fields: { x_name: text },
  },
};

let organization,
  backend,
  steps = [],
  handlers = new Map();
before(async () => {
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_REQUEST_CONTEXT',
    mappings,
    apps: { admin: APPS.admin },
  });
  backend = await createOrganizationBackend({
    store: organization.store,
    // The steps of a test are registered while the organization runs.
    handlers: { get: (name) => handlers.get(name), has: (name) => handlers.has(name) },
    items: () => pluginCatalogue({ plugins: { steps }, handlers, overrides: {}, uploadedAssemblies: 'placeholder' }),
  });
});
after(async () => {
  await backend?.close();
  await organization?.close();
});
beforeEach(() =>
  organization.store.transact(() => {
    steps = [];
    handlers = new Map();
    const { tables } = organization.store.state;
    tables.x_box = [{ x_boxid: BOX, x_name: 'stored', versionnumber: 1 }];
    tables.x_log = [];
  }),
);

function register(entity, message, stage, handler, more = {}) {
  const n = steps.length + 100;
  steps.push({
    id: id(n),
    name: `Contoso ${n}`,
    entity,
    message,
    stage,
    enabled: true,
    rank: 1,
    mode: 0,
    typeName: `Contoso.Step${n}`,
    assemblyId: 'contoso',
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
    ...more,
  });
  handlers.set(`Contoso.Step${n}`, handler);
}
const call = (method, route, body) => organization.call('admin', method, route, body);
const post = async (body) => assert.equal((await call('POST', 'x_boxes', body)).status, 201);

const ALWAYS = ['x_boxid', 'statecode', 'statuscode', 'ownerid', 'createdon'];
const BODIES = [
  [{ x_name: 'name only' }, []],
  [{ x_name: 'value', x_text: 'Contoso' }, ['x_text', 'x_text,x_number']],
  [{ x_name: 'null', x_text: null }, ['x_text', 'x_text,x_number']],
  [{ x_name: 'empty', x_text: '' }, ['x_text', 'x_text,x_number']],
  [{ x_name: 'number', x_number: 1 }, ['x_text,x_number']],
];
const FILTERS = [...ALWAYS, 'x_text', 'x_text,x_number'];
const filteredSteps = (stage, ran, more) => {
  for (const filter of FILTERS)
    register('x_box', 'Create', stage, ({ target }) => void ran.push([target.x_name, filter]), {
      filteringAttributes: filter.split(','),
      ...more,
    });
};
const byFilter = (ran, name) => ran.filter(([row]) => row === name).map(([, filter]) => filter);

test('a filter on the key, the state, the owner or the creation time admits every Create, one on another column a sent one', async () => {
  const ran = [];
  filteredSteps(20, ran);
  for (const [body, expected] of BODIES) {
    await post(body);
    assert.deepEqual(byFilter(ran, body.x_name).toSorted(), [...ALWAYS, ...expected].toSorted(), body.x_name);
  }
  ran.length = 0;
  const { status } = await call('POST', 'x_boxes/Microsoft.Dynamics.CRM.CreateMultiple', {
    Targets: BODIES.map(([body]) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.x_box', ...body })),
  });
  assert.equal(status, 200);
  for (const [body, expected] of BODIES)
    assert.deepEqual(byFilter(ran, body.x_name).toSorted(), [...ALWAYS, ...expected].toSorted(), body.x_name);
});

// @test-kind contract: a step that a platform column admits is in the transaction of its Create as any other step
test('a lone step filtered on a platform column runs and takes its own writes back when it throws', async () => {
  for (const filter of ALWAYS) {
    steps = [];
    register(
      'x_box',
      'Create',
      20,
      ({ service }) => {
        service.create('x_log', { x_name: filter });
        throw new Error(`Contoso refuses ${filter}`);
      },
      { filteringAttributes: [filter] },
    );
    const { status, text } = await call('POST', 'x_boxes', { x_name: 'name only' });
    assert.equal(status, 400);
    assert.ok(text.includes(`Contoso refuses ${filter}`), text);
    assert.deepEqual(names('x_log'), []);
    assert.deepEqual(names('x_box'), ['stored']);
  }
});

test('an asynchronous step is queued in the cases in which a synchronous one runs', async () => {
  const ran = [];
  filteredSteps(40, ran, { mode: 1 });
  for (const [body, expected] of BODIES) {
    await post(body);
    await backend.settle();
    assert.deepEqual(byFilter(ran, body.x_name).toSorted(), [...ALWAYS, ...expected].toSorted(), body.x_name);
  }
});

// The messages and stages above the frames of the inner Create. A JavaScript handler sees that Create's stage 10 where a
// compiled step sees its stage 30 (plugin-sdk-parent.test.mjs), so its own frames are left out.
const chainOf = (context) =>
  context
    ? [`${context.MessageName} ${context.Stage}`, ...chainOf(context.ParentContext?.values ?? context.ParentContext)]
    : [];
const patchBox = async (ifMatch) => {
  const response = await fetch(`${organization.transport.origin}/api/data/v9.2/x_boxes(${BOX})`, {
    method: 'PATCH',
    headers: {
      authorization: `Bearer ${organization.tokens.admin}`,
      'content-type': 'application/json',
      ...(ifMatch ? { 'if-match': '*' } : {}),
    },
    body: JSON.stringify({ x_name: 'changed' }),
  });
  assert.equal(response.status, 204, await response.text());
};
const recordChains = (stage) => {
  const chains = [];
  register('x_box', 'Update', stage, ({ service }) => void service.create('x_log', { x_name: 'inner' }));
  for (const inner of [10, 20, 40])
    register(
      'x_log',
      'Create',
      inner,
      ({ context }) => void chains.push(chainOf(context).filter((frame) => !frame.startsWith('Create'))),
    );
  return chains;
};

for (const stage of [10, 20, 40])
  test(`a Create inside a PATCH without If-Match has the Upsert above it, from a stage ${stage} step`, async () => {
    const chains = recordChains(stage);
    await patchBox(false);
    assert.deepEqual(chains, [['Upsert 30'], ['Upsert 30'], ['Upsert 30']]);
  });

test('a Create inside a PATCH with If-Match has the stage 10 Update above it', async () => {
  const chains = recordChains(10);
  await patchBox(true);
  assert.deepEqual(chains, [['Update 10'], ['Update 10'], ['Update 10']]);
});

const names = (table) => organization.store.snapshot().tables[table].map((row) => row.x_name);
test('a row that a RetrieveMultiple step creates stays when the step then throws', async () => {
  let inTransaction;
  register('x_box', 'RetrieveMultiple', 40, ({ context, service }) => {
    inTransaction = context.IsInTransaction;
    service.create('x_log', { x_name: 'written by the read' });
    throw new Error('Contoso refuses this read');
  });
  const { status, body } = await call('GET', "x_boxes?$filter=x_name eq 'stored'");
  assert.equal(status, 400);
  assert.match(body.error.message, /Contoso refuses this read/);
  assert.equal(inTransaction, false);
  assert.deepEqual(names('x_log'), ['written by the read']);
});

test('an asynchronous step that throws leaves the row and a failed job with the code and the text', async () => {
  const invalid = Object.assign(new Error('Contoso refuses this job'), {
    pluginFault: 'InvalidPluginExecutionException',
  });
  for (const error of [new Error('Contoso failed'), invalid]) {
    steps = [];
    register(
      'x_box',
      'Create',
      40,
      () => {
        throw error;
      },
      { mode: 1 },
    );
    await post({ x_name: error.message });
    await backend.settle();
    assert.ok(names('x_box').includes(error.message));
    const [job, ...others] = organization.store
      .snapshot()
      .tables.asyncoperation.filter((row) => row.friendlymessage === error.message);
    assert.equal(others.length, 0);
    assert.deepEqual([job.statecode, job.statuscode, job.errorcode, job.retrycount], [3, 31, -2147220891, 0]);
  }
});
