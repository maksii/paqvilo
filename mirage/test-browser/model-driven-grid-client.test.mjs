// @test-kind compatibility: Microsoft Learn, clientapi/reference/grids, GridControl, Grid and GridRow on a form subgrid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { modelDrivenFixture } from '../test/model-driven-fixture.mjs';
import { sharedBrowser } from './shared-browser.mjs';

const browser = sharedBrowser();

test('a related grid exposes only the current page, live selection, and load events across refresh and sort', async (t) => {
  const parent = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const child = (index) => ({
    x_childid: 'dddddddd-dddd-4ddd-8ddd-' + String(index).padStart(12, '0'),
    x_parentid: parent,
    x_name: 'Child ' + String(index).padStart(2, '0'),
  });
  const { origin } = await modelDrivenFixture(t, {
    initial: {
      tables: {
        x_item: [{ x_itemid: parent, x_name: 'Copper' }],
        x_child: [...Array.from({ length: 11 }, (_, index) => child(index)), { ...child(12), x_parentid: null }],
      },
    },
  });
  const page = await browser.page(t);
  await page.goto(origin + '/main.aspx?appname=x_example&pagetype=entityrecord&etn=x_item&id=' + parent);
  const tab = page.getByRole('tab', { name: 'Related items', exact: true });
  await tab.waitFor();
  await page.waitForFunction(() => Boolean(globalThis.Xrm?.Page));
  const info = await page.evaluate(() => {
    const form = globalThis.Xrm.Page;
    const control = form.getControl('children');
    if (!control) return null;
    globalThis.loads = [];
    globalThis.childGrid = control;
    globalThis.observe = (event) => {
      const grid = event.getEventSource().getGrid();
      globalThis.loads.push([
        event.getFormContext() === form,
        event.getEventSource() === control,
        grid.getRows().getLength(),
        grid.getTotalRecordCount(),
      ]);
    };
    control.addOnLoad(globalThis.observe);
    return [
      control.getName(),
      control.getGridType(),
      control.getControlType(),
      control.getEntityName(),
      form.ui.controls.get('children') === control,
      form.getAttribute('children'),
    ];
  });
  assert.deepEqual(info, ['children', 2, 'subgrid', 'x_child', true, null]);
  await tab.click();
  await page.waitForFunction(() => globalThis.loads.length >= 1);
  assert.deepEqual(await page.evaluate(() => globalThis.loads), [[true, true, 10, 11]]);
  const panel = page.locator('.related-grid');
  const first = panel.locator('tbody tr').first();
  const name = await first.getByRole('button').innerText();
  await first.getByRole('checkbox').check();
  const selected = await page.evaluate(() => {
    const grid = globalThis.childGrid.getGrid();
    const row = grid.getSelectedRows().get(0);
    return [
      row === grid.getRows().get(0),
      row.getData().getEntity() === row.data.entity,
      row.data.entity.getEntityReference(),
    ];
  });
  const index = Number(name.split(' ')[1]);
  assert.deepEqual(selected, [true, true, { id: '{' + child(index).x_childid + '}', name, entityType: 'x_child' }]);
  assert.deepEqual(
    await page.evaluate(() => {
      const rows = globalThis.childGrid.getGrid().getRows();
      const { attributes } = rows.get(0).data.entity;
      const field = attributes.get('x_name');
      return [
        attributes.getLength(),
        field.getName(),
        field.getValue(),
        field.getRequiredLevel(),
        field.controls.getLength(),
        field.controls.get(0).getDisabled(),
        attributes.get('x_parentid'),
        rows.get((row) => row.data.entity.attributes.get(0).getValue() === field.getValue()).length,
      ];
    }),
    [1, 'x_name', name, 'required', 1, true, null, 1],
  );
  await panel.getByRole('button', { name: /Next related records/ }).click();
  await page.waitForFunction(() => globalThis.loads.length >= 2);
  assert.deepEqual(await page.evaluate(() => globalThis.loads[1]), [true, true, 1, 11]);
  assert.equal(await page.evaluate(() => globalThis.childGrid.getGrid().getSelectedRows().getLength()), 0);
  await panel.locator('thead button').first().click();
  await page.waitForFunction(() => globalThis.loads.length >= 3);
  await page.evaluate(() => globalThis.childGrid.refresh());
  await page.waitForFunction(() => globalThis.loads.length >= 4);
  await page.evaluate(() => {
    globalThis.childGrid.removeOnLoad(globalThis.observe);
    globalThis.childGrid.addOnLoad(() => {
      globalThis.reloaded = true;
    });
    globalThis.childGrid.refresh();
  });
  await page.waitForFunction(() => globalThis.reloaded);
  assert.equal(await page.evaluate(() => globalThis.loads.length), 4);
  await page.getByRole('tab', { name: 'General', exact: true }).click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => globalThis.childGrid.getGrid().getRows().getLength()), 0);
  await page.evaluate(() => {
    globalThis.reloaded = false;
  });
  await tab.click();
  await page.waitForFunction(() => globalThis.reloaded);
  assert.equal(await page.evaluate(() => globalThis.childGrid === globalThis.Xrm.Page.getControl('children')), true);
});
