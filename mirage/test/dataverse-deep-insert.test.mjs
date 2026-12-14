// @test-kind observation: Dataverse v9.2 sandbox Web API POST, change sets and lookup readbacks on 2026-12-14 with explicit ids, nested binds and empty or malformed references.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspectMultipart } from '../dataverse-parity.mjs';
import { API, specimenApi } from './support/specimen-api.mjs';

async function fixture(t, batch) {
  const { store, request } = await specimenApi(t, { fields: { ownerlink: { dataverseType: 'lookup' } } });
  const { specimen, specimenpart } = store.state.mappings;
  specimen.relationships.ownerlink = { entity: 'specimen', from: 'ownerlink', to: 'specimenid', many: false };
  specimenpart.fields.parentid = { dataverseType: 'lookup' };
  specimenpart.fields.relatedid = { dataverseType: 'lookup' };
  specimenpart.relationships = {
    specimen: { entity: 'specimen', from: 'specimenid', to: 'specimenid', many: false },
    parent: { entity: 'specimenpart', from: 'parentid', to: 'specimenpartid', many: false },
    related: { entity: 'specimenpart', from: 'relatedid', to: 'specimenpartid', many: false },
    children: { entity: 'specimenpart', from: 'specimenpartid', to: 'parentid', many: true },
  };
  async function create(data) {
    const body = JSON.stringify(data);
    if (!batch) {
      const response = await request('specimens', {
        method: 'POST',
        headers: { 'content-type': 'application/json', prefer: 'return=representation' },
        body,
      });
      return { status: response.status, json: await response.json() };
    }
    const response = await request('$batch', {
      method: 'POST',
      headers: { 'content-type': 'multipart/mixed; boundary=batch' },
      body: [
        '--batch',
        'Content-Type: multipart/mixed; boundary=cs',
        '',
        '--cs',
        'Content-Type: application/http',
        'Content-Transfer-Encoding: binary',
        'Content-ID: 1',
        '',
        `POST ${API}specimens HTTP/1.1`,
        'Content-Type: application/json',
        'Prefer: return=representation',
        '',
        body,
        '--cs--',
        '--batch--',
        '',
      ].join('\r\n'),
    });
    const { parts } = inspectMultipart(Buffer.from(await response.arrayBuffer()), response.headers.get('content-type'));
    const result = parts[0].multipart?.parts[0] ?? parts[0];
    assert.equal(response.status, result.status >= 400 ? result.status : 200);
    return result;
  }
  return { store, create };
}

for (const batch of [false, true]) {
  const transport = batch ? 'change set' : 'direct POST';
  // @test-kind observation+contract: Dataverse v9.2 POST and parent lookup readback on 2026-12-14. Mirage keeps the same audit columns and plug-in order as an implicit link.
  test(`a redundant parent bind preserves the deep insert pipeline and audit stamps (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const phases = [];
    store.setPluginPipeline(({ entity, operation, stage, record }) => {
      if (operation === 'create') phases.push([entity, stage, record.name]);
    });
    async function insert(bind) {
      phases.length = 0;
      const specimenid = randomUUID();
      const link = bind ? { 'specimen@odata.bind': `/specimens(${specimenid})` } : {};
      const result = await create({ specimenid, name: 'W', parts: [{ name: 'P', ...link }] });
      assert.equal(result.status, 201);
      const root = store.state.tables.specimen.find((row) => row.specimenid === specimenid);
      const parts = store.state.tables.specimenpart.filter((row) => row.specimenid?.id === specimenid);
      assert.equal(parts.length, 1);
      const [part] = parts;
      assert.equal(part.name, 'P');
      assert.ok(part.createdby?.id);
      assert.equal(part.createdby.id, root.createdby.id);
      assert.ok(part.versionnumber > root.versionnumber);
      return { phases: [...phases], owner: part.ownerid, creator: part.createdby, modifier: part.modifiedby };
    }
    const control = await insert(false);
    assert.equal(control.phases.length, 6);
    assert.deepEqual(await insert(true), control);
  });
  test(`a deep insert can bind a grandchild to its grandparent (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const specimenid = randomUUID();
    const p = randomUUID();
    const result = await create({
      specimenid,
      name: 'W',
      parts: [
        { specimenpartid: p, name: 'P', children: [{ name: 'Q', 'specimen@odata.bind': `/specimens(${specimenid})` }] },
      ],
    });
    assert.equal(result.status, 201);
    const child = store.state.tables.specimenpart.find((row) => row.parentid?.id === p);
    assert.equal(child.specimenid.id, specimenid);
  });
  test(`a single-valued grandchild can bind to a stored grandparent (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const specimenid = randomUUID();
    const result = await create({
      specimenid,
      name: 'W',
      parts: [{ name: 'P', parent: { name: 'Q', 'specimen@odata.bind': `/specimens(${specimenid})` } }],
    });
    assert.equal(result.status, 201);
    const parts = store.state.tables.specimenpart;
    const child = parts.find((row) => row.name === 'P');
    const nested = parts.find((row) => row.specimenpartid === child.parentid.id);
    assert.equal(nested.name, 'Q');
    assert.equal(nested.specimenid.id, specimenid);
  });
  // @test-kind observation: Dataverse v9.2 POST and change set readbacks on 2026-12-14 with distinct outward and return lookups.
  test(`a single-valued grandchild can reference an earlier part or its own container (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    for (const backToContainer of [false, true]) {
      const first = randomUUID();
      const second = randomUUID();
      const id = backToContainer ? second : first;
      const result = await create({
        specimenid: randomUUID(),
        name: 'W',
        parts: [
          { specimenpartid: first, name: 'First' },
          {
            specimenpartid: second,
            name: 'Second',
            related: { name: 'Q', 'parent@odata.bind': `/specimenparts(${id})` },
          },
        ],
      });
      assert.equal(result.status, 201);
      const parts = store.state.tables.specimenpart;
      const container = parts.find((row) => row.specimenpartid === second);
      const nested = parts.find((row) => row.specimenpartid === container.relatedid.id);
      assert.equal(nested.name, 'Q');
      assert.equal(nested.parentid.id, id);
      assert.equal(nested.parentid.logical_name, 'specimenpart');
    }
  });
  // @test-kind observation: Dataverse v9.2 direct POST and change set on 2026-12-14 with a cycle on a single lookup.
  test(`a return through the same single-valued lookup fails (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const id = randomUUID();
    const result = await create({
      name: 'W',
      parts: [{ specimenpartid: id, name: 'P', parent: { name: 'Q', 'parent@odata.bind': `/specimenparts(${id})` } }],
    });
    assert.equal(result.status, 404);
    assert.equal(result.json.error.code, '0x80040217');
    assert.equal(store.state.tables.specimen.length, 1);
    assert.equal(store.state.tables.specimenpart.length, 1);
  });
  // @test-kind observation+contract: Dataverse v9.2 POST and sibling lookup readback on 2026-12-14. Mirage keeps the document order of Create steps.
  test(`a nested lookup can reference an earlier sibling (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const specimenid = randomUUID();
    const p = randomUUID(),
      q = randomUUID();
    const phases = [];
    store.setPluginPipeline(({ operation, stage, record }) => {
      if (operation === 'create' && stage === 10) phases.push(record.name);
    });
    const result = await create({
      specimenid,
      name: 'W',
      parts: [
        { specimenpartid: p, name: 'Carton' },
        { specimenpartid: q, name: 'Blister', 'parent@odata.bind': `/specimenparts(${p})` },
      ],
    });
    assert.equal(result.status, 201);
    assert.deepEqual(phases, ['W', 'Carton', 'Blister']);
    const child = store.state.tables.specimenpart.find((row) => row.specimenpartid === q);
    assert.equal(child.parentid.id, p);
    assert.equal(child.specimenid.id, specimenid);
  });
  test(`an unresolved nested lookup rolls back the entire insert (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const p = randomUUID();
    for (const parts of [
      [{ name: 'P', 'specimen@odata.bind': `/specimens(${randomUUID()})` }],
      [
        { name: 'Blister', 'parent@odata.bind': `/specimenparts(${p})` },
        { specimenpartid: p, name: 'Carton' },
      ],
    ]) {
      const result = await create({ specimenid: randomUUID(), name: 'W', parts });
      assert.equal(result.status, 404);
      assert.equal(result.json.error.code, '0x80040217');
      assert.equal(store.state.tables.specimen.length, 1);
      assert.equal(store.state.tables.specimenpart.length, 1);
    }
  });
  test(`an empty create bind leaves the lookup unset and a malformed reference still fails (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const result = await create({ name: 'W', 'ownerlink@odata.bind': '' });
    assert.equal(result.status, 201);
    assert.equal(result.json._ownerlink_value, null);
    assert.equal(store.state.tables.specimen.at(-1).ownerlink ?? null, null);
    const malformed = await create({ name: 'X', 'ownerlink@odata.bind': '/specimens(not-a-guid)' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.error.code, '0x80060888');
    assert.equal(store.state.tables.specimen.length, 2);
  });
  // @test-kind contract: empty values must still go through the Web API's declared navigation check.
  test(`empty binds on undeclared navigations still fail (${transport})`, async (t) => {
    const { store, create } = await fixture(t, batch);
    const invalid = { 'wrongNav@odata.bind': '' };
    for (const body of [invalid, { parts: [invalid] }]) {
      const result = await create(body);
      assert.equal(result.status, 400);
      assert.equal(result.json.error.code, '0x80048d19');
      assert.match(result.json.error.message, /undeclared property 'wrongNav'/);
      assert.equal(store.state.tables.specimen.length, 1);
      assert.equal(store.state.tables.specimenpart.length, 1);
    }
  });
}
