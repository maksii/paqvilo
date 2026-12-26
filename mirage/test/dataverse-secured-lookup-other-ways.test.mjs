// @test-kind security: the recorded rule of a direct write (the update permission for a stored row, the create permission for a new one) on the messages, batches and flow actions that are not recorded
// Writes of a secured lookup by a message that holds the write: bulk messages, batches, ExecuteMultiple, Merge, an import and
// the Dataverse actions of a flow. Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createConnectorRuntime } from '../lib/connector-runtime.mjs';
import {
  A,
  K,
  LOOKUPS,
  NEW_BOX,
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
  user,
  web,
} from './support/hidden-lookups.mjs';
import { entityValue, execute, pair, refValue } from './support/soap-requests.mjs';

before(() => start('PAQ_SECURED_LOOKUP_WAYS'));
after(stop);

const MS = 'Microsoft.Dynamics.CRM';
const flow = (operationId, parameters) => async () => {
  const connectors = createConnectorRuntime({ store: organization.store });
  const principal = {
    userId: user,
    evidence: 'invented flow owner',
    dataverseSecurity: organization.store.state.tables.systemuser.find((row) => row.systemuserid === user),
    grants: [],
  };
  try {
    const answer = await connectors.invoke({
      connectorId: 'shared_commondataserviceforapps',
      operationId,
      parameters,
      context: { principal },
    });
    return { status: 200, answer };
  } catch (error) {
    return { status: error.status, code: error.details?.innerCode ?? error.code, message: error.message };
  }
};
const batch = (method, route, body) => async () => {
  const response = await fetch(`${organization.transport.origin}/api/data/v9.2/$batch`, {
    method: 'POST',
    headers: { authorization: `Bearer ${organization.tokens.caller}`, 'content-type': 'multipart/mixed;boundary=b' },
    body: [
      '--b',
      'Content-Type: multipart/mixed;boundary=c',
      '',
      '--c',
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      'Content-ID: 1',
      '',
      `${method} /api/data/v9.2/${route} HTTP/1.1`,
      'Content-Type: application/json',
      '',
      JSON.stringify(body),
      '--c--',
      '--b--',
      '',
    ].join('\r\n'),
  });
  const text = await response.text();
  return { status: Number(/HTTP\/1.1 (\d+)/.exec(text)?.[1]), message: text };
};
const LISTS = 'http://schemas.microsoft.com/xrm/2012/Contracts';
const many = (message, lookup) => async () => {
  const request = `<a:OrganizationRequest i:type="a:UpdateRequest"><a:Parameters>${pair('Target', entityValue('x_part', [pair(lookup, refValue('x_box', A))], `<a:Id>${K}</a:Id>`))}</a:Parameters><a:RequestName>Update</a:RequestName></a:OrganizationRequest>`;
  const settings = `<b:value xmlns:l="${LISTS}" i:type="l:ExecuteMultipleSettings"><l:ContinueOnError>true</l:ContinueOnError><l:ReturnResponses>true</l:ReturnResponses></b:value>`;
  const { status, text } = await organization.soap(
    'caller',
    execute('OrganizationRequest', message, [
      pair('Requests', `<b:value xmlns:l="${LISTS}" i:type="l:OrganizationRequestCollection">${request}</b:value>`),
      ...(message === 'ExecuteMultiple' ? [pair('Settings', settings)] : []),
    ]),
  );
  return { status, message: text };
};
const WAYS = {
  UpdateMultiple: (n) => [
    web('POST', `x_parts/${MS}.UpdateMultiple`, {
      Targets: [{ '@odata.type': `${MS}.x_part`, x_partid: K, [`${n}@odata.bind`]: `/x_boxes(${A})` }],
    }),
    'update',
  ],
  'UpsertMultiple of a stored row': (n) => [
    web('POST', `x_parts/${MS}.UpsertMultiple`, {
      Targets: [{ '@odata.type': `${MS}.x_part`, x_partid: K, [`${n}@odata.bind`]: `/x_boxes(${A})` }],
    }),
    'update',
  ],
  'UpsertMultiple of a new row': (n) => [
    web('POST', `x_parts/${MS}.UpsertMultiple`, {
      Targets: [
        { '@odata.type': `${MS}.x_part`, x_partid: NEW_PART, x_name: 'n', [`${n}@odata.bind`]: `/x_boxes(${A})` },
      ],
    }),
    'create',
  ],
  CreateMultiple: (n) => [
    web('POST', `x_parts/${MS}.CreateMultiple`, {
      Targets: [
        { '@odata.type': `${MS}.x_part`, x_partid: NEW_PART, x_name: 'n', [`${n}@odata.bind`]: `/x_boxes(${A})` },
      ],
    }),
    'create',
  ],
  'PATCH that creates the row': (n) => [
    web('PATCH', `x_parts(${NEW_PART})`, { x_name: 'n', [`${n}@odata.bind`]: `/x_boxes(${A})` }),
    'create',
  ],
  'a change set': (n) => [batch('PATCH', `x_parts(${K})`, { [`${n}@odata.bind`]: `/x_boxes(${A})` }), 'update'],
  'a change set with a new row': (n) => [
    batch('POST', 'x_parts', { x_partid: NEW_PART, [`${n}@odata.bind`]: `/x_boxes(${A})` }),
    'create',
  ],
  ExecuteMultiple: (n) => [many('ExecuteMultiple', n), 'update'],
  ExecuteTransaction: (n) => [many('ExecuteTransaction', n), 'update'],
  'Add a new row in a flow': (n) => [
    flow('CreateRecord', {
      entityName: 'x_parts',
      'item/x_partid': NEW_PART,
      [`item/${n}@odata.bind`]: `/x_boxes(${A})`,
    }),
    'create',
  ],
  'Add a new row that takes a stored one in a flow': (n) => [
    flow('CreateRecord', {
      entityName: 'x_boxes',
      'item/x_boxid': NEW_BOX,
      [`item/${n}_parts@odata.bind`]: [`/x_parts(${K})`],
    }),
    'update',
    NEW_BOX,
  ],
  'Update a row in a flow': (n) => [
    flow('UpdateRecord', { entityName: 'x_parts', recordId: K, [`item/${n}@odata.bind`]: `/x_boxes(${A})` }),
    'update',
  ],
  'Relate rows in a flow': (n) => [
    flow('AssociateEntities', {
      entityName: 'x_boxes',
      recordId: A,
      associationEntityRelationship: `x_box_part_${n}`,
      '@odata.id': `x_parts(${K})`,
    }),
    'update',
  ],
  'Unrelate rows in a flow': (n) => [
    flow('DisassociateEntities', {
      entityName: 'x_boxes',
      recordId: X,
      associationEntityRelationship: `x_box_part_${n}`,
      $id: `x_parts(${K})`,
    }),
    'update',
    null,
  ],
  'Changeset in a flow': (n) => [
    flow('ExecuteChangeset', {
      requests: [
        {
          operationId: 'UpdateRecord',
          parameters: { entityName: 'x_parts', recordId: K, item: { [`${n}@odata.bind`]: `/x_boxes(${A})` } },
        },
      ],
    }),
    'update',
  ],
};

// The stored link a refused write leaves is X; an ExecuteMultiple answers 200 with the fault in its item.
test('a message, a batch and a flow action need the permission of the write they hold', async () => {
  for (const [what, way] of Object.entries(WAYS))
    for (const lookup of LOOKUPS) {
      await reset(lookup, X);
      const [send, needed, parent = A] = way(lookup);
      const answer = await send();
      const creates = needed === 'create';
      const row = stored().children.find((item) => item.x_partid === (creates ? NEW_PART : K));
      const label = `${what}, ${lookup}: ${answer.status} ${answer.message ?? ''}`;
      if (RIGHTS[lookup][creates ? 0 : 1]) {
        assert.ok(answer.status < 300, label);
        assert.equal(linkOf(row, lookup), parent, label);
      } else {
        assert.ok(answer.message.includes((creates ? noCreate : noUpdate)(lookup).message), label);
        assert.equal(row && linkOf(row, lookup), creates ? undefined : X, label);
      }
    }
});

test('a merge does not move a child by a lookup the caller may not update', async () => {
  const SECOND = X;
  const account = (accountid) => ({ '@odata.type': `${MS}.account`, accountid });
  for (const lookup of ['x_cust', 'x_open']) {
    await reset('x_none', null);
    await organization.store.transact(() => {
      const { tables } = organization.store.state;
      const ownerid = { id: user, logical_name: 'systemuser' };
      tables.account = [A, SECOND].map((accountid) => ({ accountid, name: 'Contoso', statecode: 0, ownerid }));
      tables.x_part[0][lookup] = { id: SECOND, logical_name: 'account' };
    });
    const body = { Target: account(A), Subordinate: account(SECOND), PerformParentingChecks: false };
    const answer = await web('POST', 'Merge', body)();
    const secured = lookup === 'x_cust';
    assert.deepEqual(answer, secured ? noUpdate(lookup) : { status: 204 });
    assert.equal(linkOf(stored().child, lookup), secured ? SECOND : A);
    const states = organization.store.state.tables.account.map((row) => row.statecode);
    assert.deepEqual(states, secured ? [0, 0] : [0, 1], 'a refused merge changes nothing');
  }
});

test('an import creates the rows of its caller', async () => {
  const post = async (route, body) => {
    const answer = await organization.call('caller', 'POST', route, body);
    assert.ok(answer.status < 300, `${route}: ${answer.text}`);
    return answer.body;
  };
  const run = async (route, body) => {
    const { asyncoperationid } = await post(route, body);
    for (let attempt = 0; attempt < 400; attempt++) {
      const jobs = organization.store.state.tables.asyncoperation;
      if (jobs.find((row) => row.asyncoperationid === asyncoperationid)?.statecode === 3) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail('The job did not end.');
  };
  for (const lookup of LOOKUPS) {
    await reset(lookup, null);
    const { importid } = await post('imports', { name: 'Parts', modecode: 0 });
    await post('importfiles', {
      name: 'parts.csv',
      source: 'parts.csv',
      content: `x_name,${lookup}\nfree,\nlinked,${A}`,
      isfirstrowheader: true,
      filetypecode: 0,
      fielddelimitercode: 2,
      datadelimitercode: 1,
      sourceentityname: 'x_part',
      targetentityname: 'x_part',
      processcode: 1,
      usesystemmap: true,
      enableduplicatedetection: false,
      'importid@odata.bind': `/imports(${importid})`,
    });
    await run(`imports(${importid})/${MS}.ParseImport`, {});
    await run('TransformImport', { ImportId: importid });
    await run(`imports(${importid})/${MS}.ImportRecordsImport`, {});
    const names = stored().children.map((row) => row.x_name);
    assert.deepEqual(names, RIGHTS[lookup][0] ? ['K', 'free', 'linked'] : ['K', 'free'], lookup);
  }
});
