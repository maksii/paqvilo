// @test-kind observation: live recordings of 2026-12-23 (two agreeing runs, fresh rows): naming an owner never asks for Append or AppendTo, and Assign only for a change of owner; another lookup asks for AppendTo, then Append
// Tables, people and roles are invented; loopback only. The write paths the recordings do not cover carry a kind of their own.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { envelope, NS } from '../lib/dataverse-soap-xml.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { CRM, startOrderPeople } from './support/order-access.mjs';

const EMPTY = '00000000-0000-0000-0000-000000000000';
const line = {
  logicalName: 'x_line',
  entitySet: 'x_lines',
  idColumn: 'x_lineid',
  nameColumn: 'x_name',
  ownership: 'UserOwned',
  dataverseMetadata: { schemaName: 'x_line' },
  fields: {
    x_name: { dataverseType: 'nvarchar' },
    x_orderid: { dataverseType: 'lookup' },
    ownerid: { dataverseType: 'owner' },
  },
  relationships: {
    x_orderid: { schemaName: 'x_order_lines', entity: 'x_order', from: 'x_orderid', to: 'x_orderid', many: false },
  },
};

// The member holds a role through the team T: the rights on x_order at the depth, and `extra`. `other` reads the tables.
async function startMember(rights, { depth = 'Basic', isinherited = 1, extra = [] } = {}) {
  const org = await startOrderPeople(['admin', 'member', 'other'], { mappings: { x_line: line } });
  const reads = { rights: ['Read'], extra: ['prvReadx_line', 'prvReadNote'], extraDepth: 'Basic' };
  await org.assign('other', await org.role('Readers', 'Basic', reads));
  const orders = await org.role('Orders', depth, { rights, isinherited, extra, extraDepth: depth });
  const teamid = await org.team('T', ['member'], orders);
  const owners = {
    member: { id: org.uid.member, logical_name: 'systemuser', path: `systemusers(${org.uid.member})` },
    T: { id: teamid, logical_name: 'team', path: `teams(${teamid})` },
    other: { id: org.uid.other, logical_name: 'systemuser', path: `systemusers(${org.uid.other})` },
    admin: { id: org.uid.admin, logical_name: 'systemuser', path: `systemusers(${org.uid.admin})` },
  };
  const rows = (table = 'x_order') => org.store.tableRows(table);
  return {
    ...org,
    owners,
    rows,
    as: (...request) => org.call('member', ...request),
    bind: (owner) => ({ 'ownerid@odata.bind': `/${owners[owner].path}` }),
    lastOwner: (table) => rows(table).at(-1).ownerid.id,
  };
}
// A Target of the Organization service.
const sdkEntity = (logicalName, id, attributes) => ({ $type: 'Entity', logicalName, id, attributes });
const sdkReference = (logicalName, id) => ({ $type: 'EntityReference', logicalName, id, name: null });
// Sends one call of a plug-in's service as the member, answered as a Web API refusal is.
const asPlugin = (org, method, entity) => {
  const profile = { userId: org.uid.member, evidence: 'Invented run-as step', grants: [] };
  const message = { method, userId: org.uid.member, arguments: [entity] };
  try {
    org.store.withOperationContext(() => dispatchSdkCall({ store: org.store, profile, message }));
    return { status: 200 };
  } catch (error) {
    return { status: error.status, body: { error: { code: error.details?.innerCode, message: error.message } } };
  }
};

const missing = (answer, privilege) => {
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.error.code, '0x80040220', answer.body.error.message);
  assert.ok(answer.body.error.message.includes(`is missing ${privilege} privilege`), answer.body.error.message);
};

for (const [title, rights, options, allowed, refused] of [
  ['Create and Read of team privileges only', ['Create', 'Read'], { isinherited: 0 }, ['T'], ['member', 'admin']],
  ['Create, Read and Write', ['Create', 'Read', 'Write'], {}, ['member', 'T'], ['other', 'admin']],
  [
    'Create and Read of team privileges only at Global depth',
    ['Create', 'Read'],
    { isinherited: 0, depth: 'Global' },
    ['member', 'T', 'admin'],
    [],
  ],
])
  test(`a member with ${title} names each owner that Create reaches, and no other`, async (t) => {
    const org = await startMember(rights, options);
    t.after(() => org.close());
    for (const owner of allowed) {
      const { status, body } = await org.as('POST', 'x_orders', { x_name: owner, ...org.bind(owner) });
      assert.equal(status, 201, `${owner}: ${JSON.stringify(body)}`);
      assert.deepEqual([body._ownerid_value, body._createdby_value], [org.owners[owner].id, org.uid.member]);
    }
    for (const owner of refused) {
      const { status, body } = await org.as('POST', 'x_orders', { x_name: owner, ...org.bind(owner) });
      assert.deepEqual([status, body.error.code], [403, '0x80048306'], `${owner}: ${body.error.message}`);
      assert.match(body.error.message, /does not have CreateAccess/);
    }
    assert.equal(org.rows().length, allowed.length, 'a refusal leaves no row');
  });

describe('a member with Basic Create, Read and Write and no Append, AppendTo or Assign', () => {
  let org;
  before(async () => {
    const extra = ['prvCreatex_line', 'prvReadx_line', 'prvCreateNote', 'prvReadNote'];
    org = await startMember(['Create', 'Read', 'Write'], { extra });
    // The service of a plug-in reads each row that a Target refers to, its owner included.
    await org.assign(
      'member',
      await org.role('People', 'Global', { rights: [], extra: ['prvReadUser', 'prvReadTeam'] }),
    );
  });
  after(() => org?.close());
  const typed = (value) => ({ '@odata.type': `${CRM}.x_order`, ...value });
  // Each path writes one order for the owner: it is stored for the team, and refused without a row for a stranger.
  const PATHS = {
    upsert: (owner) =>
      org.as('PATCH', `x_orders(${crypto.randomUUID()})`, { x_name: 'upsert', ...org.bind(owner) }).then(answered),
    CreateMultiple: (owner) => bulk('CreateMultiple', { x_name: 'bulk', ...org.bind(owner) }),
    UpsertMultiple: (owner) =>
      bulk('UpsertMultiple', { x_orderid: crypto.randomUUID(), x_name: 'bulk', ...org.bind(owner) }),
    'change set': (owner) => batch({ x_name: 'batch', ...org.bind(owner) }),
    'SOAP Create': (owner) => soap(org.owners[owner]),
    'plug-in service': async (owner) => {
      const { id, logical_name } = org.owners[owner];
      const attributes = { x_name: 'plug-in', ownerid: sdkReference(logical_name, id) };
      return answered(asPlugin(org, 'Create', sdkEntity('x_order', EMPTY, attributes)));
    },
  };
  // The error text of an answer, or nothing.
  const answered = ({ body }) => body?.error?.message ?? '';
  const bulk = async (message, target) =>
    answered(await org.as('POST', `x_orders/${CRM}.${message}`, { Targets: [typed(target)] }));
  const batch = async (value) => {
    const text = await send('api/data/v9.2/$batch', 'multipart/mixed; boundary=outer', [
      '--outer',
      'Content-Type: multipart/mixed; boundary=inner',
      '',
      '--inner',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      'Content-ID: 1',
      '',
      `POST ${org.api.origin}/api/data/v9.2/x_orders HTTP/1.1`,
      'Content-Type: application/json',
      '',
      JSON.stringify(value),
      '--inner--',
      '--outer--',
      '',
    ]);
    return text.includes('HTTP/1.1 204') ? '' : text;
  };
  const soap = async ({ id, logical_name }) => {
    const pair = (key, value) =>
      `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`;
    const owner = `<b:value i:type="a:EntityReference"><a:Id>${id}</a:Id><a:LogicalName>${logical_name}</a:LogicalName></b:value>`;
    const text = await send('XRMServices/2011/Organization.svc/web', 'text/xml; charset=utf-8', [
      envelope(
        `<Create xmlns="${NS.svc}"><entity><a:Attributes>${pair('x_name', '<b:value i:type="c:string">soap</b:value>')}` +
          `${pair('ownerid', owner)}</a:Attributes><a:Id>${EMPTY}</a:Id><a:LogicalName>x_order</a:LogicalName></entity></Create>`,
      ),
    ]);
    return text.includes('CreateResult') ? '' : text;
  };
  const send = async (path, type, lines) => {
    const response = await fetch(`${org.api.origin}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${org.tokens.member}`, 'content-type': type },
      body: lines.join('\r\n'),
    });
    return response.text();
  };

  // @test-kind security: the recorded rule holds on every write path: Create alone names the owner, and never one it does not reach
  for (const [name, write] of Object.entries(PATHS))
    test(`gives a row to its team and to no stranger by ${name}`, async () => {
      const count = org.rows().length;
      assert.equal(await write('T'), '');
      assert.equal(org.rows().length, count + 1);
      assert.equal(org.lastOwner(), org.owners.T.id);
      assert.match(await write('other'), /does not have CreateAccess/);
      assert.equal(org.rows().length, count + 1, 'the refusal leaves no row');
    });

  // @test-kind security: a note uploaded in blocks is a create, whose owner has to be within reach of Create
  test('gives a note uploaded in blocks to its team and to no stranger', async () => {
    const upload = async (owner) => {
      const Target = { '@odata.type': `${CRM}.annotation`, annotationid: crypto.randomUUID(), subject: 'Invented' };
      const init = await org.as('POST', 'InitializeAnnotationBlocksUpload', { Target });
      assert.equal(init.status, 200, JSON.stringify(init.body));
      const { FileContinuationToken } = init.body;
      const BlockId = Buffer.from('block-0').toString('base64');
      const BlockData = Buffer.from('text').toString('base64');
      await org.as('POST', 'UploadBlock', { BlockId, BlockData, FileContinuationToken });
      return org.as('POST', 'CommitAnnotationBlocksUpload', {
        Target: { ...Target, filename: 'a.txt', ...org.bind(owner) },
        BlockList: [BlockId],
        FileContinuationToken,
      });
    };
    const made = await upload('T');
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(org.lastOwner('annotation'), org.owners.T.id);
    assert.match(answered(await upload('other')), /does not have CreateAccess/);
    assert.equal(org.rows('annotation').length, 1);
  });

  // @test-kind security: each row of an imported file is a create of its own
  test('imports a row of a file for its team and none for a stranger', async () => {
    const [importid, importfileid] = [crypto.randomUUID(), crypto.randomUUID()];
    const ownerid = { id: org.uid.member, logical_name: 'systemuser' };
    const imports = ['CreateImport', 'ReadImport', 'WriteImport', 'ReadImportFile', 'WriteImportFile'].map(
      (n) => `prv${n}`,
    );
    await org.assign('member', await org.role('Importers', 'Basic', { rights: [], extra: imports }));
    await org.store.transact(() => {
      org.store.state.tables.import = [{ importid, name: 'Orders', ownerid }];
      org.store.state.tables.importfile = [
        {
          importfileid,
          importid,
          targetentityname: 'x_order',
          processingstatus: 8,
          content: `x_name,ownerid\nimported,${org.owners.T.id}\nfor a stranger,${org.owners.other.id}\n`,
          isfirstrowheader: true,
          ownerid,
        },
      ];
    });
    const answer = await org.as('POST', `imports(${importid})/${CRM}.ImportRecordsImport`, {});
    assert.ok(answer.status < 300, JSON.stringify(answer.body));
    await org.store.scheduler.drain();
    const [file] = org.rows('importfile');
    assert.deepEqual([file.successcount, file.failurecount], [1, 1]);
    assert.equal(org.lastOwner(), org.owners.T.id);
    assert.equal(org.rows().at(-1).x_name, 'imported');
  });

  // @test-kind security: a nested row with its own owner is a create of its own
  test('gives a nested row only to an owner within reach', async (t) => {
    const extra = ['Create', 'Read', 'Append', 'AppendTo'].map((right) => `prv${right}x_line`);
    const wide = await startMember(['Create', 'Read', 'Append', 'AppendTo'], { extra });
    t.after(() => wide.close());
    const nest = (owner) =>
      wide.as('POST', 'x_lines', {
        x_name: 'line',
        ...wide.bind('T'),
        x_orderid: { x_name: 'nested', ...wide.bind(owner) },
      });
    const made = await nest('T');
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(wide.lastOwner(), wide.owners.T.id);
    assert.match(answered(await nest('other')), /does not have CreateAccess/);
    assert.deepEqual([wide.rows().length, wide.rows('x_line').length], [1, 1]);
  });
});

for (const [held, refusal] of [
  [[], 'prvAppendTox_order'],
  [['Append'], 'prvAppendTox_order'],
  [['AppendTo'], 'prvAppendx_line'],
  [['Append', 'AppendTo'], null],
])
  describe(`a member with ${held.join(' and ') || 'neither Append nor AppendTo'} who sets a lookup`, () => {
    let org, bind, attributes, lineid;
    before(async () => {
      const rights = ['Create', 'Read', ...held.filter((right) => right === 'AppendTo')];
      const lines = ['Create', 'Read', 'Write', ...held.filter((right) => right === 'Append')];
      org = await startMember(rights, { extra: lines.map((right) => `prv${right}x_line`) });
      const order = await org.order('mine', org.owners.member.path);
      bind = { 'x_orderid@odata.bind': `/x_orders(${order})` };
      attributes = { x_orderid: sdkReference('x_order', order) };
      lineid = (await org.must('POST', 'x_lines', { x_name: 'line', ...org.bind('member') })).x_lineid;
    });
    after(() => org?.close());
    const answers = (answer) => {
      if (refusal) missing(answer, refusal);
      else assert.ok(answer.status < 300, JSON.stringify(answer.body));
    };

    test(refusal ? `is told that a create needs ${refusal}` : 'creates the row', async () => {
      const count = org.rows('x_line').length;
      answers(await org.as('POST', 'x_lines', { x_name: 'line', ...bind }));
      answers(await org.as('POST', 'x_lines', { x_name: 'line', ...org.bind('T'), ...bind }));
      assert.equal(org.rows('x_line').length, count + (refusal ? 0 : 2));
    });

    // @test-kind security+observation: recorded live 2026-12-23, two equal runs: create, update and the service of a plug-in ask for AppendTo on the row that is named, then for Append (replayed by dataverse-webapi/upstream-lookup-privileges); the other write paths follow them
    test('gets the same answer on the other write paths', async () => {
      const Targets = [{ '@odata.type': `${CRM}.x_line`, x_name: 'line', ...bind }];
      const written = [
        await org.as('PATCH', `x_lines(${crypto.randomUUID()})`, { x_name: 'line', ...bind }),
        await org.as('POST', `x_lines/${CRM}.CreateMultiple`, { Targets }),
        await org.as('PATCH', `x_lines(${lineid})`, bind),
        asPlugin(org, 'Create', sdkEntity('x_line', EMPTY, attributes)),
        asPlugin(org, 'Update', sdkEntity('x_line', lineid, attributes)),
      ];
      written.forEach(answers);
      assert.equal(written.filter(({ status }) => status === 403).length, refusal ? written.length : 0);
    });
  });

for (const assign of [false, true])
  test(`a member ${assign ? 'with' : 'without'} Assign, and without Append and AppendTo, names the owner of a stored row`, async (t) => {
    const rights = ['Create', 'Read', 'Write', ...(assign ? ['Assign'] : [])];
    const org = await startMember(rights, { depth: 'Global' });
    t.after(() => org.close());
    const ways = {
      PATCH: (id, owner) => org.as('PATCH', `x_orders(${id})`, org.bind(owner)),
      UpsertMultiple: (id, owner) => {
        const Targets = [{ '@odata.type': `${CRM}.x_order`, x_orderid: id, ...org.bind(owner) }];
        return org.as('POST', `x_orders/${CRM}.UpsertMultiple`, { Targets });
      },
      'plug-in service': (id, owner) => {
        const ownerid = sdkReference(org.owners[owner].logical_name, org.owners[owner].id);
        return asPlugin(org, 'Update', sdkEntity('x_order', id, { ownerid }));
      },
    };
    await org.assign(
      'member',
      await org.role('People', 'Global', { rights: [], extra: ['prvReadUser', 'prvReadTeam'] }),
    );
    for (const [way, change] of Object.entries(ways))
      for (const owner of ['member', 'T', 'admin']) {
        const id = await org.order(way, org.owners.member.path);
        const answer = await change(id, owner);
        // The present owner is no change, which needs no Assign.
        const allowed = assign || owner === 'member';
        if (allowed) assert.ok(answer.status < 300, `${way} ${owner}: ${JSON.stringify(answer.body)}`);
        else missing(answer, 'prvAssignx_order');
        const stored = org.rows().find((row) => row.x_orderid === id).ownerid.id;
        assert.equal(stored, org.owners[allowed ? owner : 'member'].id, `${way} ${owner}`);
      }
  });

// @test-kind security: the owner of a new row is the caller when none is named, in a bulk request as in a single one
test('a member with Basic Create creates its own rows with CreateMultiple', async (t) => {
  const org = await startMember(['Create', 'Read']);
  t.after(() => org.close());
  const Targets = [{ '@odata.type': `${CRM}.x_order`, x_name: 'bulk' }];
  const answer = await org.as('POST', `x_orders/${CRM}.CreateMultiple`, { Targets });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(org.lastOwner(), org.uid.member);
});
