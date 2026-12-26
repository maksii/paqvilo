// @test-kind observation: a hosted Power Pages web template (en-US, signed in) rendered `"{{ row.<DateTime column> | json }}"` as the column's plain output text inside the template's quotes, like `{{ row.<other DateTime column> }}` beside it, and the body parsed as JSON; date-only-format DateTime columns rendered as midnight ("1/1/2026 12:00:00 AM"); recorded again 2026-11-08 and 2026-12-22: the filter hands on every input
import assert from 'node:assert/strict';
import test from 'node:test';
import { drainFixture } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const id = (n) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;

test('json hands on a DateTime column (date-only stored too) as its plain Liquid output, like every other value', async (t) => {
  const closers = [];
  t.after(() => drainFixture(closers));
  const fetch = `<fetch><entity name="x_item"><attribute name="x_start"/><attribute name="x_end"/><attribute name="x_name"/><attribute name="x_due"/><attribute name="x_code"/><order attribute="x_itemid"/></entity></fetch>`;
  const source =
    `{% fetchxml q %}${fetch}{% endfetchxml %}{% assign row = q.results.entities[0] %}` +
    `{"start": "{{ row.x_start | json }}", "end": "{{ row.x_end }}", "name": "{{ row.x_name | json }}",` +
    ` "due": "{{ row.x_due | json }}", "dueText": "{{ row.x_due }}", "code": "{{ row.x_code | json }}",` +
    ` "missing": "{{ row.x_missing | json }}", "number": {{ 2 | json }}, "flag": {{ true | json }}}`;
  const files = monitorPortal({ name: 'Dates', fields: 'x_name,x_start,x_end,x_due,x_code', source });
  files['Main.pagetemplate.yml'] += '\nadx_usewebsiteheaderandfooter: false';
  files['Main.webtemplate.yml'] += '\nadx_mimetype: application/json';
  const state = monitorState({
    rows: [
      {
        x_itemid: id(1),
        x_name: 'a',
        x_start: '2025-08-27T00:00:00Z',
        x_end: '2025-08-28T13:05:00Z',
        x_due: '2026-01-01',
        x_code: '2026-01-01',
      },
    ],
  });
  state.mappings.x_item.fields = {
    x_name: { dataverseType: 'nvarchar' },
    x_start: { dataverseType: 'datetime' },
    x_end: { dataverseType: 'datetime' },
    x_due: { dataverseType: 'datetime' },
    x_code: { dataverseType: 'nvarchar' },
  };
  state.permissions.push({
    id: 'read-items',
    entity: 'x_item',
    scope: 'global',
    operations: ['read'],
    roleIds: ['anonymous'],
  });
  const { sim } = await startMonitorRuntime(closers, { prefix: 'liquid-json-datetime-', files, state });
  const response = await globalThis.fetch(`${sim.url}/`);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /"start": "8\/27\/2025 12:00:00 AM"/, body);
  assert.deepEqual(JSON.parse(body), {
    start: '8/27/2025 12:00:00 AM',
    end: '8/28/2025 1:05:00 PM',
    name: 'a',
    due: '1/1/2026 12:00:00 AM',
    dueText: '1/1/2026 12:00:00 AM',
    code: '2026-01-01',
    missing: '',
    number: 2,
    flag: true,
  });
});
