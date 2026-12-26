// @test-kind observation: live cov8b-writes/1797669594674 writes.r8b-download-size.* (whole, column and Range reads of files from 1 byte to 4 MB + 1), on an invented table
// A whole file download is sent with its length up to 64 KB and streamed from 1 MB; a Range read always has its length and
// reads at most one 4 MB chunk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';

const ITEM = '6f000000-0000-4000-8000-000000000001';
const CHUNK = 4194304;

test('a whole file download streams from 1 MB; a Range read keeps its length and is held to one chunk', async (t) => {
  const host = await contractModuleFixture(t, {
    extension: { name: 'invented-none', install() {} },
    mappings: {
      sample: {
        logicalName: 'sample',
        entitySet: 'samples',
        idColumn: 'sampleid',
        nameColumn: 'name',
        fields: { name: { type: 'string' }, attachment: { dataverseType: 'file', MaxSizeInKB: 10240 } },
      },
    },
    tables: { sample: [{ sampleid: ITEM, name: 'kept' }] },
  });
  const url = `${host.server.origin}/api/data/v9.2/samples(${ITEM})/attachment`;
  const get = (headers = {}) => fetch(`${url}/$value`, { headers: { authorization: host.bearer, ...headers } });
  for (const [size, length] of [
    [65536, '65536'],
    [1048576, null],
    [CHUNK + 1, null],
  ]) {
    const put = await fetch(url, {
      method: 'PATCH',
      headers: { authorization: host.bearer, 'content-type': 'application/octet-stream', 'x-ms-file-name': 'a.bin' },
      body: Buffer.alloc(size, 0x41),
    });
    assert.equal(put.status, 204);
    const whole = await get();
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-length'), length, `whole ${size}`);
    assert.equal((await whole.arrayBuffer()).byteLength, size);
    const first = await get({ range: 'bytes=0-0' });
    assert.equal(first.status, 206);
    assert.equal(first.headers.get('content-length'), '1');
    assert.equal(first.headers.get('content-range'), `bytes 0-0/${size}`);
    await first.arrayBuffer();
    const all = await get({ range: `bytes=0-${size - 1}` });
    if (size <= CHUNK) {
      assert.equal(all.status, 206);
      assert.equal(all.headers.get('content-length'), String(size));
      await all.arrayBuffer();
    } else {
      assert.equal(all.status, 416);
      assert.deepEqual((await all.json()).error, {
        code: '0x80090000',
        message: 'Chunk range used in this call is either not valid or it is bigger than allowed 4 MB.',
      });
    }
  }
});
