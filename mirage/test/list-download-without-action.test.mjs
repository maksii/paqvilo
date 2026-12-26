// @test-kind observation: the download services of a list that offers no download, three recorded runs; invented tables
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, joinedViewSite, view } from './support/joined-view-site.mjs';

test('a list without a download action answers both download services, with the joined values of its view', async (t) => {
  const site = await joinedViewSite(t, { views: { cases: view(join('x_case')) } });
  const page = (await site.get('/cases-list/')).body;
  const encoded = /data-view-layouts="([^"]*)"/.exec(page)[1];
  const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  // The grid script draws the download button from a view action of type 8.
  assert.deepEqual(
    (layout.Configuration.ViewActionLinks ?? []).filter((action) => action.Type === 8),
    [],
  );

  const csv = await site.download('cases');
  assert.match(csv, /\n"F1","X1",\r\n"F2","X3",/);
  const { body, sheet } = await site.excel('cases');
  assert.deepEqual([body.success, typeof body.sessionKey], [true, 'string']);
  assert.match(sheet, />X3</);
});
