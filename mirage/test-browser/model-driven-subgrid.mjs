import assert from 'node:assert/strict';

/** Create a child from Copper's related grid and read it back through the table API. */
export async function createCopperChild(page, origin, name) {
  await page.locator('[data-action=new-related]').click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  assert.equal(await page.getByLabel('Parent', { exact: true }).inputValue(), 'Copper');
  const [createdResponse] = await Promise.all([
    page.waitForResponse(
      (response) => response.url().includes('/_apps/api/tables/x_child') && response.request().method() === 'POST',
    ),
    page.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  assert.equal(createdResponse.status(), 201, await createdResponse.text());
  await page.getByRole('heading', { name, exact: true }).waitFor();
  const result = await (await fetch(origin + '/_apps/api/tables/x_child')).json();
  const created = result.rows.find((row) => row.x_name === name);
  const record = await (await fetch(origin + '/_apps/api/tables/x_child/' + created.x_childid)).json();
  return { created, record };
}
