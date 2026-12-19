// @test-kind observation: live cov8-writes/1797664601445 writes.r8-chunked-upload-multi-chunk-206 (its .repeated, .out-of-order, .overlap, .gap and .reused steps), writes.r8-chunked-upload-over-column-limit, writes.r8-downloadblock-negative-offset and writes.r8-ieee754-decimal-on-row (.decimal.ct.put.number, .big.*), on an invented table
// Range uploads committed from blocks named by where they start, the column limit at the commit, DownloadBlock lengths and
// Int64 and Decimal values under IEEE754Compatible.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const ITEM = '6d000000-0000-4000-8000-000000000001';
const CHUNK = 4194304;
const MISSING = {
  code: '0x80090006',
  message:
    'Commit file operation failed. Either the specified block list is invalid or some chunk(s) are missing to upload.',
};
const IEEE = 'application/json; IEEE754Compatible=true';

async function fixture(t) {
  return contractModuleFixture(t, {
    extension: { name: 'invented-none', install() {} },
    mappings: {
      sample: {
        logicalName: 'sample',
        entitySet: 'samples',
        idColumn: 'sampleid',
        nameColumn: 'name',
        fields: {
          name: { type: 'string' },
          amount: { dataverseType: 'decimal', precision: 2 },
          big: { dataverseType: 'bigint' },
          large: { dataverseType: 'file', MaxSizeInKB: 10240 },
          small: { dataverseType: 'file', MaxSizeInKB: 1 },
        },
      },
    },
    tables: { sample: [{ sampleid: ITEM, name: 'kept' }] },
  });
}
const errorOf = async (response, status) => {
  assert.equal(response.status, status);
  return (await response.json()).error;
};
const row = (host) => host.store.state.tables.sample[0];

// A chunked upload session of one column: send(from, to, total, byte) PATCHes one chunk of that byte to its Location.
async function session(host, column) {
  const opened = await host.request('PATCH', `/samples(${ITEM})/${column}`, null, {
    'x-ms-transfer-mode': 'chunked',
    'x-ms-file-name': 'a.bin',
  });
  assert.equal(opened.status, 200);
  const location = new URL(opened.headers.get('location'));
  return (from, to, total, byte) =>
    fetch(location, {
      method: 'PATCH',
      headers: {
        authorization: host.bearer,
        'content-type': 'application/octet-stream',
        'x-ms-file-name': 'a.bin',
        'content-range': `bytes ${from}-${to}/${total}`,
      },
      body: Buffer.alloc(to - from + 1, byte),
    });
}
async function bytesOf(host, column, range) {
  const response = await host.request('GET', `/samples(${ITEM})/${column}/$value`, undefined, { range });
  assert.equal(response.status, 206);
  return Buffer.from(await response.arrayBuffer()).toString();
}

test('a range upload commits the blocks it holds by where they start; a chunk sent again replaces its block', async (t) => {
  const host = await fixture(t);
  const send = await session(host, 'large');
  const first = await send(0, CHUNK - 1, CHUNK + 5, 0x41);
  assert.equal(first.status, 206);
  assert.equal(first.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal((await send(0, CHUNK - 1, CHUNK + 5, 0x44)).status, 206);
  assert.equal((await send(CHUNK, CHUNK + 4, CHUNK + 5, 0x42)).status, 204);
  assert.equal(await bytesOf(host, 'large', 'bytes=0-3'), 'DDDD');
  assert.equal(await bytesOf(host, 'large', 'bytes=4194300-4194308'), 'DDDDBBBBB');
  // The completed session holds no block: its last chunk alone misses one; a first chunk opens it again.
  assert.deepEqual(await errorOf(await send(CHUNK, CHUNK + 4, CHUNK + 5, 0x43), 400), MISSING);
  assert.equal((await send(0, CHUNK - 1, CHUNK + 5, 0x43)).status, 206);
  assert.equal(await bytesOf(host, 'large', 'bytes=0-3'), 'DDDD');
});

test('a last chunk before the others misses a block; a gap or an overlap commits the blocks held', async (t) => {
  const host = await fixture(t);
  const early = await session(host, 'large');
  assert.deepEqual(await errorOf(await early(CHUNK, CHUNK + 4, CHUNK + 5, 0x42), 400), MISSING);
  assert.equal((await early(0, CHUNK - 1, CHUNK + 5, 0x41)).status, 206);
  assert.equal(row(host).large ?? null, null);
  const gap = await session(host, 'large');
  assert.equal((await gap(0, CHUNK - 1, CHUNK + 11, 0x41)).status, 206);
  assert.equal((await gap(CHUNK + 6, CHUNK + 10, CHUNK + 11, 0x42)).status, 204);
  assert.equal(await bytesOf(host, 'large', 'bytes=4194300-4194310'), 'AAAABBBBB');
  const overlap = await session(host, 'large');
  assert.equal((await overlap(0, CHUNK - 1, CHUNK + 9, 0x41)).status, 206);
  assert.equal((await overlap(CHUNK - 4, CHUNK + 8, CHUNK + 9, 0x42)).status, 204);
  assert.equal(await bytesOf(host, 'large', 'bytes=4194296-4194312'), 'AAAAAAAABBBBBBBBB');
});

test('a range upload is held to the column limit at its last chunk only', async (t) => {
  const host = await fixture(t);
  const send = await session(host, 'small');
  assert.equal((await send(0, CHUNK - 1, CHUNK + 1, 0x41)).status, 206);
  assert.deepEqual(await errorOf(await send(CHUNK, CHUNK, CHUNK + 1, 0x42), 400), {
    code: '0x80044a02',
    message: 'Attachment file size is too big.',
  });
  assert.equal(row(host).small ?? null, null);
  const exact = await session(host, 'small');
  assert.equal((await exact(0, 1023, 1024, 0x41)).status, 204);
});

test('DownloadBlock answers the whole file for a negative BlockLength, wherever it starts', async (t) => {
  const host = await fixture(t);
  const send = await session(host, 'large');
  await send(0, 9, 10, 0x30);
  const init = await host.json(
    await host.request('POST', '/InitializeFileBlocksDownload', {
      Target: { '@odata.type': 'Microsoft.Dynamics.CRM.sample', sampleid: ITEM },
      FileAttributeName: 'large',
    }),
    200,
  );
  for (const [Offset, BlockLength] of [
    [0, -1],
    [5, -3],
  ]) {
    const block = await host.json(
      await host.request('POST', '/DownloadBlock', {
        Offset,
        BlockLength,
        FileContinuationToken: init.FileContinuationToken,
      }),
      200,
    );
    assert.equal(Buffer.from(block.Data, 'base64').length, 10);
  }
});

test('an Int64 follows IEEE754Compatible as a Decimal does; a property PUT reads its value untyped', async (t) => {
  const host = await fixture(t);
  const write = (method, path, body, type = 'application/json') =>
    fetch(`${host.server.origin}/api/data/v9.2${path}`, {
      method,
      headers: { authorization: host.bearer, 'content-type': type },
      body,
    });
  const conflict = async (response) => {
    const error = await errorOf(response, 400);
    assert.equal(error.code, '0x80048d19');
    assert.ok(error.message.includes("target type 'Edm.Int64' because of conflict"), error.message);
  };
  await conflict(await write('PATCH', `/samples(${ITEM})`, '{"big":"-42"}'));
  await conflict(await write('PATCH', `/samples(${ITEM})`, '{"big":-42}', IEEE));
  assert.equal((await write('PATCH', `/samples(${ITEM})`, '{"big":"-42"}', IEEE)).status, 204);
  assert.equal(Number(row(host).big?.value ?? row(host).big), -42);
  assert.equal((await write('PATCH', `/samples(${ITEM})`, '{"big":7}')).status, 204);
  for (const [body, found] of [
    ['{"value":"9007199254740993"}', 'System.String'],
    ['{"value":9007199254740993}', 'System.Double'],
  ])
    for (const type of ['application/json', IEEE])
      assert.deepEqual(await errorOf(await write('PUT', `/samples(${ITEM})/big`, body, type), 400), {
        code: '0x80040203',
        message: `Type Mismatch: Type of Attribute: sample.big is: System.Int64. However, Type of passed-in value is: ${found}`,
      });
  assert.equal(Number(row(host).big?.value ?? row(host).big), 7);
  for (const type of ['application/json', IEEE])
    assert.equal((await write('PUT', `/samples(${ITEM})/amount`, '{"value":12.5}', type)).status, 204);
  assert.equal(Number(row(host).amount?.value ?? row(host).amount), 12.5);
});
