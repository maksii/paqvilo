// @test-kind security: a stored process instance answers a second create only for a caller who may create one; the steps on the Create run first
// Tables, people and ids are invented; loopback only.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { envelope, NS } from '../lib/dataverse-soap-xml.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const id = (n) => `83000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [FLOW, STAGE, ORDER] = [1, 11, 90].map(id);
const guid = { dataverseType: 'uniqueidentifier' };
const lookup = (table) => ({ dataverseType: 'lookup', targets: [table] });
const relationship = (from, entity, to) => [from, { entity, from, to, many: false }];
const CRM = 'Microsoft.Dynamics.CRM';
const refId = (value) => value?.id ?? value;

const mappings = {
  x_order: {
    logicalName: 'x_order',
    entitySet: 'x_orders',
    idColumn: 'x_orderid',
    nameColumn: 'x_name',
    ownership: 'UserOwned',
    fields: { x_orderid: guid, x_name: { dataverseType: 'nvarchar' }, ownerid: { dataverseType: 'lookup' } },
  },
  x_flow: {
    logicalName: 'x_flow',
    entitySet: 'x_flows',
    idColumn: 'businessprocessflowinstanceid',
    fields: {
      businessprocessflowinstanceid: guid,
      x_comment: { dataverseType: 'nvarchar' },
      processid: lookup('workflow'),
      activestageid: lookup('processstage'),
      bpf_x_orderid: lookup('x_order'),
      traversedpath: { dataverseType: 'nvarchar', maxLength: 1250 },
      statecode: { dataverseType: 'state' },
      statuscode: { dataverseType: 'status', statuses: [{ value: 1, state: 0 }] },
    },
    relationships: Object.fromEntries([
      relationship('processid', 'workflow', 'workflowid'),
      relationship('activestageid', 'processstage', 'processstageid'),
      relationship('bpf_x_orderid', 'x_order', 'x_orderid'),
    ]),
  },
};

describe('a second instance of a flow for the same record', () => {
  let org, steps, stored;
  const tables = () => org.store.state.tables;
  const columns = { 'bpf_x_orderid@odata.bind': `/x_orders(${ORDER})`, x_comment: 'of the caller' };
  const soapCreate = (who) =>
    org.soap(
      who,
      envelope(
        `<Create xmlns="${NS.svc}"><entity><a:Attributes><a:KeyValuePairOfstringanyType><b:key>bpf_x_orderid</b:key><b:value i:type="a:EntityReference"><a:Id>${ORDER}</a:Id><a:LogicalName>x_order</a:LogicalName></b:value></a:KeyValuePairOfstringanyType></a:Attributes><a:LogicalName>x_flow</a:LogicalName></entity></Create>`,
      ),
    );
  const batch = async (who, changeset) => {
    const part = [
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      ...(changeset ? ['Content-ID: 1'] : []),
      '',
      `POST ${org.transport.origin}/api/data/v9.2/x_flows HTTP/1.1`,
      'Content-Type: application/json',
      '',
      JSON.stringify(columns),
    ];
    const inner = ['Content-Type: multipart/mixed; boundary=c', '', '--c', ...part, '--c--'];
    const response = await fetch(`${org.transport.origin}/api/data/v9.2/$batch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${org.tokens[who]}`, 'content-type': 'multipart/mixed; boundary=b' },
      body: ['--b', ...(changeset ? inner : part), '--b--', ''].join('\r\n'),
    });
    return { status: response.status, text: await response.text() };
  };
  const create = (who) => org.call(who, 'POST', 'x_flows', columns);
  const refused = (text, name) => {
    assert.match(text, /0x80040220|-2147220960/, name);
    assert.match(text, /prvCreatex_flow/i, name);
  };
  const setSteps = (active) =>
    org.store.setPluginPipeline(
      ({ entity, operation, stage }) => void (entity === 'x_flow' && steps.push(`${operation} ${stage}`)),
      () => active,
      () => false,
    );

  before(async () => {
    org = await startSecuredOrganization({
      envPrefix: 'BPF_ACCESS',
      apps: { admin: APPS.admin, basic: APPS.basic },
      mappings,
    });
    await org.store.transact(() => {
      const clientdata = JSON.stringify({ stages: [{ stageid: STAGE, stagename: 'Stage 1' }] });
      (tables().workflow ??= []).push({
        ...{ workflowid: FLOW, name: 'x_flow', uniquename: 'x_flow', processorder: 1, category: 4, type: 1 },
        ...{ statecode: 1, statuscode: 2, primaryentity: 'x_order', clientdata },
      });
      (tables().processstage ??= []).push({ processstageid: STAGE, stagename: 'Stage 1', processid: FLOW });
    });
    const made = await org.call('basic', 'POST', 'x_orders', { x_orderid: ORDER, x_name: 'Invented' });
    assert.equal(made.status, 201, made.text);
    assert.equal(tables().x_flow.length, 1);
    // The caller lacks Create on the instance table, and nothing else.
    await org.store.transact(() => {
      const { privilege, systemuser, systemuserroles, roleprivileges } = tables();
      const named = (name) => privilege.find((row) => row.name.toLowerCase() === name).privilegeid;
      const { systemuserid } = systemuser.find((row) => row.fullname === 'Invented basic');
      const roles = systemuserroles.filter((row) => refId(row.systemuserid) === systemuserid);
      const read = roleprivileges.find(
        (row) =>
          roles.some((role) => refId(role.roleid) === refId(row.roleid)) &&
          refId(row.privilegeid) === named('prvreadx_flow'),
      );
      const privilegeid = named('prvappendx_flow');
      roleprivileges.push({
        ...read,
        roleprivilegeid: id(700),
        privilegeid: read.privilegeid?.id ? { ...read.privilegeid, id: privilegeid } : privilegeid,
        privilegedepthmask: 8,
      });
    });
    stored = structuredClone(tables().x_flow);
  });
  after(() => org?.close());

  for (const active of [false, true])
    test(`is refused without the Create privilege, ${active ? 'with' : 'without'} a step on the Create`, async () => {
      steps = [];
      setSteps(active);
      const one = await create('basic');
      assert.equal(one.status, 403, one.text);
      refused(one.text, 'POST');
      const bulk = await org.call('basic', 'POST', `x_flows/${CRM}.CreateMultiple`, {
        Targets: [{ '@odata.type': `${CRM}.x_flow`, ...columns }],
      });
      assert.equal(bulk.status, 403, bulk.text);
      refused(bulk.text, 'CreateMultiple');
      refused((await soapCreate('basic')).text, 'SOAP');
      for (const changeset of [false, true]) refused((await batch('basic', changeset)).text, `$batch ${changeset}`);
      assert.deepEqual([...new Set(steps)], active ? ['create 10'] : []);
      assert.deepEqual(tables().x_flow, stored);
    });

  test('answers with the stored one for a caller who may create, after PreValidation', async () => {
    const instance = stored[0].businessprocessflowinstanceid;
    for (const active of [false, true]) {
      steps = [];
      setSteps(active);
      const one = await create('admin');
      assert.deepEqual([one.status, one.body.businessprocessflowinstanceid], [201, instance]);
      const viaSoap = await soapCreate('admin');
      assert.equal(viaSoap.status, 200, viaSoap.text);
      assert.ok(viaSoap.text.includes(instance), viaSoap.text);
      for (const changeset of [false, true]) {
        const { text } = await batch('admin', changeset);
        assert.match(text, /HTTP\/1.1 204/);
        assert.ok(text.includes(instance), text);
      }
      assert.deepEqual(steps, active ? Array(4).fill('create 10') : []);
      assert.deepEqual(tables().x_flow, stored);
    }
  });
});
