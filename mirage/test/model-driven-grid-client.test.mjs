// @test-kind contract: Mirage keeps grid callbacks and visible page values isolated from the parent form.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFormClientRuntime } from '../lib/model-driven/client-runtime.mjs';
import { compileForm } from '../lib/model-driven/solution.mjs';

const table = {
  entity: 'x_row',
  idColumn: 'x_rowid',
  nameColumn: 'x_title',
  fields: {
    x_title: { type: 'text' },
    x_private: { type: 'text' },
    x_choices: { type: 'multiselect' },
    x_date: { type: 'date', requiredLevel: 'recommended' },
    x_contact: { type: 'lookup', targets: ['x_user'] },
  },
};
const row = {
  x_rowid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  x_title: 'A',
  x_private: 'Not in the view',
  x_choices: [1, 3],
  x_date: '2021-03-04T00:00:00Z',
  x_contact: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'D' },
};

function parentForm() {
  return compileForm(
    {
      id: 'parent',
      xml: `<form>
    <tabs><tab name="main"><columns><column><sections><section><rows><row>
      <cell><control id="children" classid="{E7A81278-8635-4d9e-8D4D-59480B391C5B}"><parameters><TargetEntityType>x_row</TargetEntityType></parameters></control>
        <events>
          <event name="onsave"><Handlers><Handler libraryName="x_child.js" functionName="childSave"/></Handlers></event>
          <event name="onchange" attribute="x_title"><Handlers><Handler libraryName="x_child.js" functionName="childChange"/></Handlers></event>
        </events>
      </cell>
      <cell><control id="title" datafieldname="x_title"/>
        <events><event name="onchange" attribute="x_title"><Handlers><Handler libraryName="x_parent.js" functionName="parentChange"/></Handlers></event></events>
      </cell>
    </row></rows></section></sections></column></columns></tab></tabs>
    <events><event name="onsave"><Handlers><Handler libraryName="x_parent.js" functionName="parentSave"/></Handlers></event></events>
  </form>`,
    },
    table.fields,
  );
}

test('a grid cell handler must never be dispatched as a parent form save or column change', () => {
  const form = parentForm();
  assert.deepEqual(
    form.clientEvents.flatMap((event) => event.handlers.map((handler) => handler.functionName)),
    ['parentChange', 'parentSave'],
  );
  assert.equal(form.dependencies.events.length, 4);
});

test('grid values use form types, expose only view columns and cannot mutate source lookup or choice values', async () => {
  const runtime = createFormClientRuntime({ form: parentForm(), table, record: row, controlNames: () => [] });
  const tab = new AbortController();
  const load = runtime.bindSubgrid('children', { signal: tab.signal });
  await load({ table, rows: [row], columns: ['x_date', 'x_contact', 'x_choices'] });
  const grid = runtime.formContext.getControl('children').getGrid();
  const { attributes } = grid.getRows().get('{' + row.x_rowid.toUpperCase() + '}').data.entity;
  assert.equal(attributes.get('x_private'), null);
  assert.equal(attributes.get('x_date').getValue().toISOString(), '2021-03-04T00:00:00.000Z');
  assert.equal(attributes.get('x_date').getRequiredLevel(), 'recommended');
  const lookup = attributes.get('x_contact');
  assert.equal(lookup.getRequiredLevel(), 'none');
  assert.deepEqual(lookup.getValue(), [{ id: '{' + row.x_contact.id + '}', entityType: 'x_user', name: 'D' }]);
  lookup.getValue()[0].name = 'changed';
  const choices = attributes.get('x_choices');
  choices.getValue().pop();
  assert.deepEqual(choices.getValue(), [1, 3]);
  assert.equal(lookup.getValue()[0].name, 'D');
  assert.throws(() => choices.setValue([]), /setValue/);
  tab.abort();
  runtime.destroy();
});

test('a tab switch while a load handler awaits cannot dispatch the remaining callbacks on the new page', async () => {
  const runtime = createFormClientRuntime({ form: parentForm(), table, record: row, controlNames: () => [] });
  const control = runtime.formContext.getControl('children');
  const first = new AbortController(),
    next = new AbortController();
  const { promise, resolve } = Promise.withResolvers();
  const seen = [];
  const delay = () => promise;
  control.addOnLoad(delay);
  control.addOnLoad((event) => seen.push(event.getEventSource().getGrid().getTotalRecordCount()));
  const load = runtime.bindSubgrid('children', { signal: first.signal });
  const pending = load({ table, rows: [row] });
  first.abort();
  control.removeOnLoad(delay);
  const attach = runtime.bindSubgrid('children', { signal: next.signal });
  await attach({ table, rows: [], total: 0 });
  resolve();
  await pending;
  await load({ table, rows: [row] });
  assert.deepEqual(seen, [0]);
  assert.equal(control.getGrid().getRows().getLength(), 0);
  next.abort();
  runtime.destroy();
  assert.throws(() => control.getGrid(), /disposed/);
});
