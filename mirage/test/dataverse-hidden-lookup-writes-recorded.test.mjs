// @test-kind observation: the status, code, text and stored link of every write are those of the Dataverse Web API and Organization service for a caller without read on four secured lookups, one per create and update permission, recorded 2026-12-24, two runs
// Writes of a secured lookup: every write of the link needs the update permission on the child's lookup, from the child, from
// the parent or by a message. Only a lookup in the body of the child's own POST needs the create permission.
// Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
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
import { execute, pair, refValue, valueEl } from './support/soap-requests.mjs';

before(() => start('PAQ_HIDDEN_LOOKUP_WRITES'));
after(stop);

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

// @test-kind security: the recorded rule (every write of the link is an update of the child's secured lookup) on more ways: a new parent that binds a stored child (recorded with the tests below), a navigation property with another name than its column, and the SDK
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

// @test-kind security: a new parent posted to a stored child is refused with the recorded 404 without the update permission, and neither the parent nor the link stays
test('a new parent posted to a stored child needs the update permission and stays only with its link', async () => {
  for (const lookup of LOOKUPS)
    for (const parent of [null, A, X]) {
      await reset(lookup, parent);
      const answer = await web('POST', `x_parts(${K})/${lookup}`, { x_boxid: NEW_BOX, x_name: 'New' })();
      const label = `${lookup}, linked to ${parent}`;
      const { boxes, child } = stored();
      const allowed = RIGHTS[lookup][1] !== 0;
      assert.deepEqual(
        answer,
        allowed ? { status: 204 } : missing(lookup, ['x_box', NEW_BOX], 'Referencing', ['x_part', K]),
        label,
      );
      assert.equal(linkOf(child, lookup), allowed ? NEW_BOX : parent, label);
      assert.equal(child.versionnumber === 9, !allowed, `${label}: a refused write leaves the child as it was`);
      assert.deepEqual(
        boxes.map((row) => row.x_boxid),
        allowed ? [A, X, NEW_BOX] : [A, X],
        `${label}: the new parent of a refused link is taken back`,
      );
    }
});

test('a new parent takes stored children only with the update permission, all or none of them', async () => {
  const SECOND = NEW_PART;
  const post = (lookup, ids) =>
    web('POST', 'x_boxes', {
      x_boxid: NEW_BOX,
      x_name: 'New',
      [`${lookup}_parts@odata.bind`]: ids.map((child) => `/x_parts(${child})`),
    })();
  for (const lookup of LOOKUPS)
    for (const [ids, parent] of [
      [[K], null],
      [[K], X],
      [[SECOND, K], X],
    ]) {
      await reset(lookup, parent);
      await organization.store.transact(() => {
        organization.store.state.tables.x_part.push({ x_partid: SECOND, x_name: 'S', [lookup]: null });
      });
      const allowed = RIGHTS[lookup][1] !== 0;
      const label = `${lookup}, ${ids.length} children, linked to ${parent}`;
      assert.deepEqual(await post(lookup, ids), allowed ? { status: 204 } : noUpdate(lookup), label);
      const { boxes, children } = stored();
      const links = children.map((row) => linkOf(row, lookup));
      assert.deepEqual(links, allowed ? [NEW_BOX, ids.length > 1 ? NEW_BOX : null] : [parent, null], label);
      assert.equal(boxes.length, allowed ? 3 : 2, label);
    }
  for (const lookup of LOOKUPS) {
    await reset(lookup, null);
    const { status, code, message } = await post(lookup, []);
    assert.deepEqual([status, code], [400, '0x80048d19'], lookup);
    assert.match(
      message,
      /^Error identified in Payload provided by the user for Entity :'x_boxes', For more information on this error please follow this help link https:\/\/go\.microsoft\.com\/fwlink\/\?linkid=2195293 {2}----> {2}InnerException : Microsoft\.OData\.ODataException: The value of 'odata\.bind' property annotation is an empty array\. The 'odata\.bind' property annotation must have a non-empty array as its value\./,
    );
    assert.equal(stored().boxes.length, 2);
  }
});
