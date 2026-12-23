// @test-kind observation: the status, code, text and stored link of every write are those of the Dataverse Web API and Organization service for a caller without read on four secured lookups, one per create and update permission, recorded 2026-12-24, two runs
// Writes of a secured lookup: every write of the link needs the update permission on the child's lookup, from the child, from
// the parent or by a message. Only a lookup in the body of the child's own POST needs the create permission.
// Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createSelfSignedCertificate } from '../lib/dataverse-tls.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { startSecuredOrganization, APPS } from './support/secured-reads.mjs';
import { execute, pair, refValue, valueEl } from './support/soap-requests.mjs';

const id = (n) => `66666666-6666-4666-8666-000000000${n}`;
const [A, X, K, NEW_BOX, NEW_PART] = [101, 102, 201, 301, 302].map(id);
const CALLER_APP = '66666666-6666-4666-8666-666666666660';
// The four lookups by the caller's permissions: neither, create only, update only, both.
const RIGHTS = { x_none: [0, 0], x_create: [4, 0], x_update: [0, 4], x_all: [4, 4] };
const LOOKUPS = Object.keys(RIGHTS);
const secured = (type, targets) => ({
  dataverseType: type,
  targets,
  columnMetadata: { type, isCustomField: true, isSecured: true },
});
const table = (logicalName, entitySet, fields, relationships) => ({
  logicalName,
  entitySet,
  idColumn: `${logicalName}id`,
  nameColumn: 'x_name',
  fields: { x_name: { dataverseType: 'nvarchar' }, ...fields },
  relationships,
});
const byLookup = (value) => Object.fromEntries(LOOKUPS.map((name) => value(name)));
const mappings = {
  x_box: table(
    'x_box',
    'x_boxes',
    {},
    byLookup((name) => [
      `${name}_parts`,
      { entity: 'x_part', from: 'x_boxid', to: name, many: true, schemaName: `x_box_part_${name}`, partner: name },
    ]),
  ),
  x_part: table(
    'x_part',
    'x_parts',
    {
      ...byLookup((name) => [name, secured('lookup', ['x_box'])]),
      x_cust: secured('customer', ['account', 'contact']),
    },
    {
      ...byLookup((name) => [
        name,
        {
          entity: 'x_box',
          from: name,
          to: 'x_boxid',
          many: false,
          schemaName: `x_box_part_${name}`,
          partner: `${name}_parts`,
        },
      ]),
      x_cust_account: { entity: 'account', from: 'x_cust', to: 'accountid', many: false },
    },
  ),
  account: {
    ...table('account', 'accounts', {}, {}),
    nameColumn: 'name',
    fields: { name: { dataverseType: 'nvarchar' } },
  },
};

let organization, user;
before(async () => {
  organization = await startSecuredOrganization({
    envPrefix: 'PAQ_HIDDEN_LOOKUP_WRITES',
    mappings,
    tls: createSelfSignedCertificate(),
    apps: { admin: APPS.admin, caller: { appId: CALLER_APP, role: 'System Customizer' } },
  });
  const { tables } = organization.store.state;
  user = tables.systemuser.find((row) => row.applicationid === CALLER_APP).systemuserid;
  await organization.store.transact(() => {
    const { tables: rows } = organization.store.state;
    const profile = { id: id(901) };
    (rows.fieldsecurityprofile ??= []).push({ fieldsecurityprofileid: profile.id, name: 'Invented' });
    (rows.systemuserprofiles ??= []).push({
      systemuserprofileid: id(902),
      systemuserid: { id: user },
      fieldsecurityprofileid: profile,
    });
    for (const [n, name] of LOOKUPS.entries())
      (rows.fieldpermission ??= []).push({
        fieldpermissionid: id(910 + n),
        fieldsecurityprofileid: profile,
        entityname: 'x_part',
        attributelogicalname: name,
        canread: 0,
        cancreate: RIGHTS[name][0],
        canupdate: RIGHTS[name][1],
        canreadunmasked: 0,
      });
  });
});
after(() => organization?.close());

// The rows of one write: the parents A and X and the child K, whose lookup names `parent`.
const reset = (lookup, parent) =>
  organization.store.transact(() => {
    const { tables } = organization.store.state;
    tables.x_box = [A, X].map((x_boxid, n) => ({ x_boxid, x_name: 'AX'[n], versionnumber: n + 1 }));
    tables.x_part = [
      { x_partid: K, x_name: 'K', versionnumber: 9, [lookup]: parent ? { id: parent, logical_name: 'x_box' } : null },
    ];
    tables.account = [{ accountid: A, name: 'Contoso', versionnumber: 3, ownerid: { id: user } }];
  });
const stored = () => {
  const { x_box: boxes, x_part: children } = organization.store.state.tables;
  return { boxes, children, child: children.find((row) => row.x_partid === K) };
};
const linkOf = (row, lookup) => row[lookup]?.id ?? row[lookup] ?? null;

const refused = (operation, code) => (lookup) => ({
  status: 403,
  code,
  message: `Caller user with Id ${user} does not have ${operation} permissions to a ${lookup} secured field on entity x_part. The requested operation could not be completed.`,
});
const noUpdate = refused('update', '0x8004f507');
const noCreate = refused('create', '0x8004f502');
// A Web API write without a Prefer header, as recorded.
const web = (method, route, body) => async () => {
  const response = await fetch(`${organization.transport.origin}/api/data/v9.2/${route}`, {
    method,
    headers: { authorization: `Bearer ${organization.tokens.caller}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (response.status < 400) return { status: response.status };
  const { code, message } = JSON.parse(text).error;
  return { status: response.status, code, message };
};
// The fault of a SOAP answer is HTTP 500 with the code and text of the Web API.
const faultOf = ({ status, text }) =>
  status === 200
    ? { status }
    : {
        status: status === 500 ? 403 : status,
        code: `0x${(Number(/<ErrorCode>([^<]*)/.exec(text)?.[1]) >>> 0).toString(16)}`,
        message: /<Message>([^<]*)/.exec(text)?.[1],
      };
const to = (box) => `/x_boxes(${box})`;
const refTo = (route) => ({ '@odata.id': `${organization.transport.origin}/api/data/v9.2/${route}` });

const references = (logicalName, rowId) =>
  valueEl(
    'a:EntityReferenceCollection',
    `<a:EntityReference><a:Id>${rowId}</a:Id><a:LogicalName>${logicalName}</a:LogicalName><a:Name i:nil="true"/></a:EntityReference>`,
  );
const relate = (message, lookup, fromParent) => async () => {
  const [target, related] = [
    ['x_box', A],
    ['x_part', K],
  ].sort(() => (fromParent ? 0 : -1));
  return faultOf(
    await organization.soap(
      'caller',
      execute(`${message}Request`, message, [
        pair('Target', refValue(...target)),
        pair(
          'Relationship',
          valueEl(
            'a:Relationship',
            `<a:PrimaryEntityRole>${fromParent ? 'Referenced' : 'Referencing'}</a:PrimaryEntityRole><a:SchemaName>x_box_part_${lookup}</a:SchemaName>`,
          ),
        ),
        pair('RelatedEntities', references(...related)),
      ]),
    ),
  );
};

// Every write of a stored link, with the parent an allowed caller leaves.
const WRITES = {
  'PATCH with a bind': (name) => [web('PATCH', `x_parts(${K})`, { [`${name}@odata.bind`]: to(A) }), A],
  'PATCH with a bind to null': (name) => [web('PATCH', `x_parts(${K})`, { [`${name}@odata.bind`]: null }), null],
  'PATCH with null': (name) => [web('PATCH', `x_parts(${K})`, { [name]: null }), null],
  'PATCH beside a visible column': (name) => [
    web('PATCH', `x_parts(${K})`, { x_name: 'changed', [`${name}@odata.bind`]: to(A) }),
    A,
  ],
  'PUT of the reference': (name) => [web('PUT', `x_parts(${K})/${name}/$ref`, refTo(`x_boxes(${A})`)), A],
  'DELETE of the reference': (name) => [web('DELETE', `x_parts(${K})/${name}/$ref`), null],
  'POST to the collection': (name) => [web('POST', `x_boxes(${A})/${name}_parts/$ref`, refTo(`x_parts(${K})`)), A],
  'DELETE from the collection': (name) => [web('DELETE', `x_boxes(${A})/${name}_parts(${K})/$ref`), null],
  'Associate from the parent': (name) => [relate('Associate', name, true), A],
  'Associate from the child': (name) => [relate('Associate', name, false), A],
  'Disassociate from the parent': (name) => [relate('Disassociate', name, true), null],
  'Disassociate from the child': (name) => [relate('Disassociate', name, false), null],
};
const STATES = { 'not linked': null, linked: A, 'linked to another parent': X };

for (const [what, write] of Object.entries(WRITES))
  test(`${what} needs the update permission on the lookup`, async () => {
    for (const lookup of LOOKUPS)
      for (const [state, parent] of Object.entries(STATES)) {
        await reset(lookup, parent);
        const [send, linked] = write(lookup);
        const answer = await send();
        const { child } = stored();
        const label = `${lookup}, ${state}`;
        if (RIGHTS[lookup][1]) {
          assert.deepEqual(answer, { status: what.includes('ssociate') ? 200 : 204 }, label);
          assert.equal(linkOf(child, lookup), linked, label);
        } else {
          assert.deepEqual(answer, noUpdate(lookup), label);
          assert.equal(linkOf(child, lookup), parent, label);
          assert.equal(child.x_name, 'K', label);
          assert.equal(child.versionnumber, 9, label);
        }
      }
  });

// @test-kind security: no write of the link answers a caller something about the hidden value (Dataverse, recorded 2026-12-24, two runs: the same status, code and text for a link that exists, that does not, and that names another parent)
test('the answer to a write of a hidden link does not depend on the link', async () => {
  for (const [what, write] of Object.entries(WRITES))
    for (const lookup of LOOKUPS) {
      const answers = [];
      for (const parent of Object.values(STATES)) {
        await reset(lookup, parent);
        answers.push(await write(lookup)[0]());
      }
      assert.deepEqual(answers[1], answers[0], `${what}, ${lookup}`);
      assert.deepEqual(answers[2], answers[0], `${what}, ${lookup}`);
    }
});

test('the POST of a child needs the create permission for a lookup it sets, and none for one it leaves empty', async () => {
  for (const lookup of LOOKUPS) {
    const [create] = RIGHTS[lookup];
    await reset(lookup, null);
    const answer = await web('POST', 'x_parts', {
      x_partid: NEW_PART,
      x_name: 'new',
      [`${lookup}@odata.bind`]: to(A),
    })();
    const row = stored().children.find((item) => item.x_partid === NEW_PART);
    if (create) {
      assert.deepEqual(answer, { status: 204 }, lookup);
      assert.equal(linkOf(row, lookup), A);
    } else {
      assert.deepEqual(answer, noCreate(lookup));
      assert.equal(row, undefined);
    }
    for (const body of [{}, { [`${lookup}@odata.bind`]: null }]) {
      await reset(lookup, null);
      assert.equal((await web('POST', 'x_parts', { x_name: 'new', ...body })()).status, 204, lookup);
    }
  }
});

const missing = (lookup, [related, relatedId], role, [entity, rowId]) => ({
  status: 404,
  code: '0x80040217',
  message: `The ${related} (Id = ${relatedId}) in the "x_box_part_${lookup}.${role}" relationship with the ${entity} (Id = ${rowId}) doesn't exist.`,
});
const GUID = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/g;

test('a new row linked to a new or a stored row in one request needs the update permission', async () => {
  const child = { x_partid: NEW_PART, x_name: 'new part' };
  const box = { x_boxid: NEW_BOX, x_name: 'new box' };
  for (const lookup of LOOKUPS) {
    const [create, update] = RIGHTS[lookup];
    const requests = [
      ['x_boxes', { ...box, [`${lookup}_parts`]: [child] }, NEW_BOX],
      [`x_boxes(${A})/${lookup}_parts`, child, A],
      ['x_parts', { ...child, [lookup]: box }, NEW_BOX],
    ];
    for (const [route, body, parent] of requests) {
      await reset(lookup, null);
      const answer = await web('POST', route, body)();
      const { boxes, children } = stored();
      const label = `${lookup}, ${route}`;
      if (update) {
        assert.deepEqual(answer, { status: 204 }, label);
        assert.equal(
          linkOf(
            children.find((row) => row.x_partid === NEW_PART),
            lookup,
          ),
          parent,
          label,
        );
        continue;
      }
      const [part, whole] = [
        ['x_part', NEW_PART],
        ['x_box', parent],
      ];
      assert.deepEqual(
        answer,
        route === 'x_parts' ? missing(lookup, whole, 'Referencing', part) : missing(lookup, part, 'Referenced', whole),
        label,
      );
      assert.deepEqual([boxes.length, children.length], [2, 1], label);
    }
    // Without ids in the body the answer is the same, with the ids the rows would have had.
    await reset(lookup, null);
    const unnamed = await web('POST', 'x_boxes', {
      x_name: 'new box',
      [`${lookup}_parts`]: [{ x_name: 'new part' }],
    })();
    if (!update)
      assert.equal(
        unnamed.message.replace(GUID, '*'),
        missing(lookup, ['x_part', '*'], 'Referenced', ['x_box', '*']).message,
      );
    // A child that binds the lookup itself needs the create permission as well, and is linked to its new parent.
    await reset(lookup, null);
    const bound = await web('POST', 'x_boxes', {
      ...box,
      [`${lookup}_parts`]: [{ ...child, [`${lookup}@odata.bind`]: to(A) }],
    })();
    const row = stored().children.find((item) => item.x_partid === NEW_PART);
    if (!create) assert.deepEqual(bound, noCreate(lookup));
    else if (!update) assert.deepEqual(bound, missing(lookup, ['x_part', NEW_PART], 'Referenced', ['x_box', NEW_BOX]));
    else assert.equal(linkOf(row, lookup), NEW_BOX);
    if (!create || !update) assert.deepEqual([stored().boxes.length, stored().children.length], [2, 1]);
    // A PATCH of the parent takes no new child, whatever the permissions.
    assert.deepEqual(await web('PATCH', `x_boxes(${A})`, { [`${lookup}_parts`]: [child] })(), {
      status: 400,
      code: '0x80060888',
      message: 'Deep update of navigation properties is not allowed.',
    });
  }
});

test('deleting the parent empties the hidden lookup for every caller', async () => {
  for (const lookup of LOOKUPS) {
    await reset(lookup, A);
    assert.equal((await web('DELETE', `x_boxes(${X})`)()).status, 204);
    assert.equal(linkOf(stored().child, lookup), A);
    assert.equal((await web('DELETE', `x_boxes(${A})`)()).status, 204);
    assert.equal(linkOf(stored().child, lookup), null);
  }
});

// @test-kind security: the recorded rule (every write of the link is an update of the child's secured lookup) on the ways that are not recorded: a new parent that binds stored children, a navigation property with another name than its column, and the SDK
test('no other way writes a hidden link', async () => {
  for (const lookup of LOOKUPS) {
    const update = RIGHTS[lookup][1] === 4;
    await reset(lookup, null);
    const box = { x_boxid: NEW_BOX, x_name: 'new box', [`${lookup}_parts@odata.bind`]: [`/x_parts(${K})`] };
    const answer = await web('POST', 'x_boxes', box)();
    assert.equal(answer.status, update ? 204 : 403, `${lookup}: ${JSON.stringify(answer)}`);
    assert.equal(linkOf(stored().child, lookup), update ? NEW_BOX : null, lookup);

    const service = localOrganizationService(organization.store, {
      userId: user,
      evidence: 'invented lookup security test',
      dataverseSecurity: organization.store.state.tables.systemuser.find((row) => row.systemuserid === user),
      grants: [],
    });
    const relationship = (role) => ({
      $type: 'Relationship',
      schemaName: `x_box_part_${lookup}`,
      primaryEntityRole: role,
    });
    const rows = (logicalName, rowId) => ({
      $type: 'EntityReferenceCollection',
      values: [{ $type: 'EntityReference', logicalName, id: rowId }],
    });
    for (const associate of [true, false])
      for (const target of [
        ['x_box', A, relationship('Referenced'), rows('x_part', K)],
        ['x_part', K, relationship('Referencing'), rows('x_box', A)],
      ]) {
        await reset(lookup, X);
        const write = () => organization.store.transact(() => service.associate(...target, associate));
        if (update) await write();
        else
          await assert.rejects(write, (error) => {
            assert.equal(error.message, noUpdate(lookup).message);
            return true;
          });
        const expected = associate ? A : null;
        assert.equal(linkOf(stored().child, lookup), update ? expected : X, `${lookup} ${target[0]} ${associate}`);
      }
  }
  await reset('x_none', null);
  const customer = { 'x_cust_account@odata.bind': `/accounts(${A})` };
  assert.deepEqual(await web('PATCH', `x_parts(${K})`, customer)(), noUpdate('x_cust'));
  assert.deepEqual(await web('POST', 'x_parts', { x_name: 'new', ...customer })(), noCreate('x_cust'));
  assert.equal(stored().child.x_cust ?? null, null);
});
