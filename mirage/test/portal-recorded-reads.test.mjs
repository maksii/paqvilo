// Two reads of a portal: a /_api filter that compares a text function, and a web file asked for with a Range header.
// @test-kind observation: recorded 2026-12-22, two runs: /_api text functions compared with true and false, and Range requests for a text and a PNG web file; an invented site
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPortalSite } from './portal-webapi-site-fixture.mjs';

const G = (n) => `0dec2204-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const TEXT = 'Contoso price list';
const webFile = (name, type) =>
  `adx_webfileid: ${name}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_parentpageid: home\nmimetype: ${type}`;

test('a portal ignores the comparison of a text function and the Range header of a web file', async (t) => {
  const call = await startPortalSite(t, {
    name: 'recorded-reads',
    settings: { 'Webapi/x_order/enabled': 'true', 'Webapi/x_order/fields': 'x_name' },
    files: {
      'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
      'Home.webpage.copy.html': '<p>Contoso</p>',
      'prices.txt.webfile.yml': webFile('prices.txt', 'text/plain'),
      'prices.txt': TEXT,
      'logo.png.webfile.yml': webFile('logo.png', 'image/png'),
      'logo.png': PNG,
    },
    initial: {
      mappings: {
        x_order: {
          entitySet: 'x_orders',
          idColumn: 'x_orderid',
          nameColumn: 'x_name',
          fields: { x_name: { dataverseType: 'nvarchar', maxLength: 100 } },
        },
      },
      tables: {
        x_order: [
          { x_orderid: G(1), x_name: 'Alpha' },
          { x_orderid: G(2), x_name: 'Beta' },
          { x_orderid: G(3), x_name: null },
        ],
      },
      permissions: [{ id: 'orders', entity: 'x_order', scope: 'global', roles: ['Member'], operations: ['read'] }],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        identity: { id: G(99), contactId: G(99), roles: ['Member'] },
        live: {},
        endpoints: [],
      },
    },
  });
  const names = async (filter) => {
    const answer = await call(`/_api/x_orders?$select=x_name&$filter=${encodeURIComponent(filter)}`);
    assert.equal(answer.status, 200, `${filter}: ${JSON.stringify(answer.json)}`);
    return answer.json.value.map((row) => row.x_name ?? null);
  };
  for (const text of ["startswith(x_name,'a')", "endswith(x_name,'PHA')", "contains(x_name,'LPH')"]) {
    for (const comparison of ['', ' eq true', ' eq false', ' ne true', ' ne false'])
      assert.deepEqual(await names(text + comparison), ['Alpha'], text + comparison);
    assert.deepEqual((await names(`not ${text}`)).sort(), ['Beta', null], `not ${text}`);
  }

  for (const [name, content] of [
    ['prices.txt', Buffer.from(TEXT)],
    ['logo.png', PNG],
  ])
    for (const range of [undefined, 'bytes=0-3', 'bytes=4-', 'bytes=-4', 'bytes=0-1,4-5', 'bytes=9999-', 'bytes=abc']) {
      const response = await fetch(`${call.url}/${name}`, { headers: range ? { range } : {} });
      assert.equal(response.status, 200, `${name} ${range}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), content, `${name} ${range}`);
      assert.equal(response.headers.get('content-range'), null, `${name} ${range}`);
      assert.equal(response.headers.get('accept-ranges'), null, `${name} ${range}`);
    }
});
