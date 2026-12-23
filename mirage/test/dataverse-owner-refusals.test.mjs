// @test-kind observation: live recordings of 2026-12-23 (two agreeing runs, fresh rows): whom a refused owner names on an assignment and on a create, creates under impersonation, and a synchronous step that sets the owner of a new row
// Tables, people and roles are invented; loopback only.
import test, { after, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { envelope, NS } from '../lib/dataverse-soap-xml.mjs';
import { startOrderPeople } from './support/order-access.mjs';

const EMPTY = '00000000-0000-0000-0000-000000000000';
const PLAIN = { prefer: 'odata.maxpagesize=50' };
const PEOPLE = ['prvReadUser', 'prvReadTeam', 'prvAppendToUser', 'prvAppendToTeam'];
const BASIC = ['Create', 'Read', 'Write', 'Delete', 'Append', 'AppendTo', 'Assign'];

describe('the owner of a row', () => {
  let org;
  let user, team, holder, bare;
  const steps = [];

  before(async () => {
    org = await startOrderPeople(['admin', 'member', 'other', 'keeper', 'reader']);
    const people = await org.role('People', 'Basic', { rights: [], extra: PEOPLE });
    const orders = await org.role('Orders', 'Basic', { rights: BASIC });
    const noAssign = await org.role('No assign', 'Basic', { rights: BASIC.filter((right) => right !== 'Assign') });
    for (const who of ['member', 'keeper', 'reader']) await org.assign(who, people);
    // `other` holds a role, none for the table; `reader` may do nothing but look at people.
    await org.assign('other', people);
    await org.assign('member', orders);
    await org.assign('keeper', noAssign);
    user = (who) => ({ id: org.uid[who], logical_name: 'systemuser' });
    team = Object.fromEntries(
      await Promise.all(
        [
          ['T', ['member'], orders],
          ['foreign', [], orders],
          ['roles only', [], people],
          ['bare', [], null],
        ].map(async ([name, members, role]) => [
          name,
          { id: await org.team(name, members, role), logical_name: 'team' },
        ]),
      ),
    );
    holder = team.T;
    bare = team.bare;
    org.store.setPluginPipeline(
      (context) => steps.forEach((step) => step(context)),
      () => steps.length > 0,
    );
  });
  after(() => org?.close());
  beforeEach(() => (steps.length = 0));

  const path = ({ id, logical_name }) => `${logical_name}s(${id})`;
  const bind = (owner) => (owner ? { 'ownerid@odata.bind': `/${path(owner)}` } : {});
  const rows = () => org.store.state.tables.x_order;
  const ownerOf = (id) => rows().find((row) => row.x_orderid === id)?.ownerid?.id;
  const patch = (who, id, owner) => org.call(who, 'PATCH', `x_orders(${id})`, bind(owner), PLAIN);
  const create = (who, owner, headers = {}) =>
    org.call(who, 'POST', 'x_orders', { x_name: 'new', ...bind(owner) }, { ...PLAIN, ...headers });
  const reference = (key, type, id) =>
    `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key><b:value i:type="a:EntityReference"><a:Id>${id}</a:Id>` +
    `<a:LogicalName>${type}</a:LogicalName></b:value></a:KeyValuePairOfstringanyType>`;
  const assign = async (who, id, owner) => {
    const response = await fetch(`${org.api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: { authorization: `Bearer ${org.tokens[who]}`, 'content-type': 'text/xml; charset=utf-8' },
      body: envelope(
        `<Execute xmlns="${NS.svc}"><request i:type="a:AssignRequest"><a:Parameters>` +
          `${reference('Target', 'x_order', id)}${reference('Assignee', owner.logical_name, owner.id)}` +
          '</a:Parameters><a:RequestName>Assign</a:RequestName></request></Execute>',
      ),
    });
    return {
      status: response.status,
      text: (await response.text()).replaceAll('&apos;', "'").replaceAll('&#39;', "'"),
    };
  };

  // The refusal of an owner whose roles do not let it read the table: it names that owner, and the caller only as Caller.
  const missingRead = (owner, caller) =>
    owner.logical_name === 'team'
      ? new RegExp(
          String.raw`Principal team \(Id=${owner.id}, type=9, teamType=0, privilegeCount=\d+, MetadataCachePrivilegesCount=\d+, ` +
            String.raw`businessUnitId=${org.root}\), is missing prvReadx_order privilege \(Id=[-\w]{36}\) on OTC=\d+ for entity ` +
            String.raw`'x_order' \(LocalizedName='x order'\)(?: in Business Unit: .+? \(Id=${org.root}\))?\. ` +
            String.raw`context\.Caller=${org.uid[caller]}\. Consider adding missed privilege to one of the principal \(user/team\) roles\.`,
        )
      : new RegExp(
          String.raw`Principal user \(Id=${owner.id}, type=8, roleCount=1, privilegeCount=\d+.*?\), is missing prvReadx_order ` +
            String.raw`privilege \(Id=[-\w]{36}\) on OTC=\d+ for entity 'x_order' \(LocalizedName='x order'\)` +
            String.raw`(?: in Business Unit: .+? \(Id=${org.root}\))?\. context\.Caller=${org.uid[caller]}\. ` +
            String.raw`Consider adding missed privilege to one of the principal \(user/team\) roles\.`,
        );
  const refused = ({ status, body }, code, expected, message) => {
    assert.equal(`${status} ${body?.error?.code}`, code, message ?? JSON.stringify(body));
    assert.match(body.error.message, expected);
    return body.error.message;
  };
  const faulted = ({ status, text }, code, expected) => {
    assert.equal(status, 500, text);
    assert.match(text, new RegExp(String.raw`ErrorCode>${code}<`));
    assert.match(text, expected);
  };
  const access = (right, who, id) =>
    new RegExp(`user with id ${org.uid[who]} does not have ${right}Access right\\(s\\) for record with id ${id} `);
  const OWNERS = () => [
    [user('other'), '403 0x80040299', -2147220839],
    [team['roles only'], '403 0x80040299', -2147220839],
    [bare, '400 0x80042f0a', -2147209462],
  ];

  test('is given away by an assignment, also when the caller loses the row', async () => {
    for (const from of [user('member'), holder])
      for (const to of [user('admin'), user('keeper'), team.foreign]) {
        const [first, second] = [await org.order('a', path(from)), await org.order('b', path(from))];
        const answer = await patch('member', first, to);
        assert.equal(answer.status, 204, JSON.stringify(answer.body));
        assert.equal(ownerOf(first), to.id);
        const soap = await assign('member', second, to);
        assert.equal(soap.status, 200, soap.text);
        assert.equal(ownerOf(second), to.id);
        refused(
          await org.call('member', 'GET', `x_orders(${first})`),
          '403 0x80048306',
          access('Read', 'member', first),
        );
      }
  });

  test('has to read the table: the refusal of an assignment names it, whoever assigns', async () => {
    for (const caller of ['member', 'admin'])
      for (const [owner, web, soap] of OWNERS()) {
        const id = await org.order('kept', path(user('member')));
        const text = refused(await patch(caller, id, owner), web, missingRead(owner, caller));
        assert.doesNotMatch(text, /More details|Business Unit:|Read Privilege Check/);
        faulted(await assign(caller, id, owner), soap, missingRead(owner, caller));
        assert.equal(ownerOf(id), org.uid.member);
      }
  });

  test('is not changed by a caller without the privilege or without the row, whom the refusal names', async () => {
    const own = await org.order('own', path(user('keeper')));
    const missing = new RegExp(
      String.raw`Principal user \(Id=${org.uid.keeper}, .*is missing prvAssignx_order privilege`,
    );
    refused(await patch('keeper', own, user('member')), '403 0x80040220', missing);
    faulted(await assign('keeper', own, user('member')), -2147220960, missing);
    const foreign = await org.order('foreign', path(user('admin')));
    const write = refused(
      await patch('member', foreign, user('member')),
      '403 0x80048306',
      access('Write', 'member', foreign),
    );
    assert.equal(JSON.parse(write.split(' More details: ')[1]).OwnerPrincipal.PrincipalId, org.uid.admin);
    faulted(await assign('member', foreign, user('member')), -2147187962, access('Read', 'member', foreign));
    assert.equal(ownerOf(own), org.uid.keeper);
    assert.equal(ownerOf(foreign), org.uid.admin);
  });

  test('has to read the table for a new row too, whoever creates it', async () => {
    const count = rows().length;
    for (const [owner, web] of OWNERS()) {
      const text = refused(await create('admin', owner), web, missingRead(owner, 'admin'));
      assert.ok(text.startsWith('Read Privilege Check For Owner failed with exception: Principal '), text);
      assert.match(text, /\(LocalizedName='x order'\) in Business Unit: .+ \(Id=/);
    }
    assert.equal(rows().length, count);
  });

  // @test-kind compatibility: a user row of an initial state may name no business unit; the recorded refusal then leaves the unit out
  test('is refused by a create and an update alike when its row names no business unit', async () => {
    const owner = { id: '11111111-2222-4333-8444-555555555510', logical_name: 'systemuser' };
    await org.store.transact(() => {
      org.store.state.tables.systemuser.push({ systemuserid: owner.id, fullname: 'Without a unit' });
    });
    const id = await org.order('kept', path(user('member')));
    const count = rows().length;
    for (const answer of [await create('admin', owner), await patch('admin', id, owner)]) {
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      const { code, message } = answer.body.error;
      assert.equal(code, '0x80040299');
      assert.ok(message.includes(`Principal user (Id=${owner.id}, `), message);
      assert.match(message, /is missing prvReadx_order privilege/);
      assert.doesNotMatch(message, /Business Unit/);
    }
    assert.equal(rows().length, count);
    assert.equal(ownerOf(id), org.uid.member);
  });

  test('is the impersonated user or an owner that user reaches, and the caller is kept as the one on whose behalf', async () => {
    const as = (who) => ({ MSCRMCallerID: org.uid[who] });
    const stamps = async (id) => {
      const columns = ['createdby', 'modifiedby', 'createdonbehalfby', 'modifiedonbehalfby', 'ownerid'];
      const row = await org.must('GET', `x_orders(${id})?$select=${columns.map((name) => `_${name}_value`).join()}`);
      return columns.map((name) => row[`_${name}_value`]);
    };
    const { member, admin } = org.uid;
    for (const owner of [null, user('member')]) {
      assert.equal((await create('admin', owner, as('member'))).status, 204);
      const id = rows().at(-1).x_orderid;
      assert.deepEqual(await stamps(id), [member, member, admin, admin, member]);
      const changed = await org.call(
        'admin',
        'PATCH',
        `x_orders(${id})`,
        { x_name: 'c' },
        { ...PLAIN, ...as('member') },
      );
      assert.equal(changed.status, 204);
      assert.deepEqual(await stamps(id), [member, member, admin, admin, member]);
    }
    assert.equal((await create('member', null)).status, 204);
    assert.deepEqual(await stamps(rows().at(-1).x_orderid), [member, member, null, null, member]);

    const count = rows().length;
    const text = refused(
      await create('admin', user('admin'), as('member')),
      '403 0x80048306',
      access('Create', 'member', EMPTY),
    );
    assert.equal(JSON.parse(text.split(' More details: ')[1]).OwnerPrincipal.PrincipalId, admin);
    const missing = new RegExp(
      String.raw`Principal user \(Id=${org.uid.reader}, .*is missing prvCreatex_order privilege`,
    );
    for (const owner of [null, user('reader'), user('member'), bare])
      refused(await create('admin', owner, as('reader')), '403 0x80040220', missing);
    assert.equal(rows().length, count);
  });

  // A synchronous step on Create that names the owner in its Target, at PreValidation or PreOperation.
  const naming = (stage, owner) => {
    steps.length = 0;
    steps.push((context) => {
      if (context.operation === 'create' && context.stage === stage) context.target.ownerid = { ...owner };
    });
  };

  test('may be named by a synchronous step, for an owner the calling user reaches', async () => {
    for (const stage of [10, 20]) {
      for (const owner of [holder, user('member')]) {
        naming(stage, owner);
        const answer = await create('member', null);
        assert.equal(answer.status, 204, `${stage}: ${JSON.stringify(answer.body)}`);
        const row = rows().at(-1);
        assert.equal(row.ownerid.id, owner.id);
        assert.equal(row.owningteam?.id ?? null, owner === holder ? holder.id : null);
        assert.equal(row.owninguser?.id ?? null, owner === holder ? null : org.uid.member);
      }
      const count = rows().length;
      naming(stage, user('admin'));
      refused(await create('member', null), '403 0x80048306', access('Create', 'member', EMPTY), `stage ${stage}`);
      for (const [owner, web] of OWNERS()) {
        naming(stage, owner);
        refused(await create('member', null), web, missingRead(owner, 'member'), `stage ${stage}`);
      }
      assert.equal(rows().length, count, 'no refusal leaves a row');
    }
  });

  test('is checked as sent between PreValidation and PreOperation, so only an earlier step corrects it', async () => {
    for (const owner of [holder, user('member')]) {
      naming(10, owner);
      const answer = await create('member', user('admin'));
      assert.equal(answer.status, 204, JSON.stringify(answer.body));
      assert.equal(rows().at(-1).ownerid.id, owner.id);
      naming(20, owner);
      const text = refused(await create('member', user('admin')), '403 0x80048306', access('Create', 'member', EMPTY));
      assert.equal(JSON.parse(text.split(' More details: ')[1]).OwnerPrincipal.PrincipalId, org.uid.admin);
    }
  });
});
