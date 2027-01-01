// @test-kind contract: Paqvilo's own composition of a kept state with changed sources (mirage/docs/bootstrap-and-sources.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { ID, SITE, editAndSettle, writeSite } from './support/content-reload-site.mjs';

const template = 'portal/web-templates/main/Main.webtemplate.source.html';
const solutionTable = 'solution/Entities/x_task/Entity.xml';
const id = (number) => `abcd000${number}-1111-4111-8111-111111111111`;
const query = (name) =>
  `{% fetchxml more %}<fetch><entity name="${name}"><attribute name="${name}id"/></entity></fetch>{% endfetchxml %}[${name} {{ more.results.entities.size }}]`;
/** One record of each kind that names a table, each with a table of its own, and a new Solution table. */
const ADDED = {
  [template]: SITE[template].replace('</body>', `${query('x_widget')}</body>`),
  'portal/lists/Items.list.yml': `adx_entitylistid: ${id(1)}\nadx_name: Items\nadx_entityname: x_listed\nadx_pagesize: 10\n`,
  'portal/basic-forms/item/Item.basicform.yml': `adx_entityformid: ${id(2)}\nadx_name: Item\nadx_entityname: x_formed\nadx_mode: 100000000\n`,
  'portal/table-permissions/Item.tablepermission.yml': `adx_entitypermissionid: ${id(3)}\nadx_entityname: Read items\nadx_entitylogicalname: x_permitted\nadx_scope: 756150000\nadx_read: true\nadx_entitypermission_webrole:\n- ${ID.role}\n`,
  'portal/sitesetting.yml': `${SITE['portal/sitesetting.yml']}- adx_name: Webapi/x_served/enabled\n  adx_value: true\n  adx_sitesettingid: ${id(4)}\n`,
  'solution/Entities/x_solved/Entity.xml': SITE[solutionTable].replaceAll('x_task', 'x_solved'),
};
const INFERRED = ['x_formed', 'x_listed', 'x_permitted', 'x_served', 'x_widget'];
const writeAll = async (site, files) => {
  for (const [name, text] of Object.entries(files)) await site.write(name, text);
};
const api = async (app, route) => (await fetch(`${app.url}/_sim/api${route}`)).json();
const reported = async (app) =>
  (await api(app, '/diagnostics')).diagnostics
    .filter(({ code }) => code === 'TABLE_METADATA_MISSING')
    .map(({ entity }) => entity)
    .sort();
const mappingsOf = ({ store }, names) =>
  Object.fromEntries(names.map((name) => [name, structuredClone(store.state.mappings[name])]));

/** What a page, the state and the findings show of the tables the sources name since. */
async function assertAdded(app) {
  assert.match(await (await fetch(app.url)).text(), /\[x_widget 0\]/);
  for (const name of [...INFERRED, 'x_solved']) assert.deepEqual([...app.store.state.tables[name]], [], name);
  assert.equal(app.store.state.mappings.x_solved.inferred, false, 'a Solution table has its declared mapping');
  assert.deepEqual(await reported(app), INFERRED);
}

test('a kept state gets the tables its sources name since, as a new state has them, and keeps what it has', async (t) => {
  const site = await writeSite(t, { [template]: SITE[template].replace('</body>', `${query('x_older')}</body>`) });
  const first = await site.start('kept', { tasks: [{ x_taskid: id(9), x_name: 'Kept row' }] });
  assert.deepEqual(await reported(first), ['x_older']);
  // The visitor of /_sim gave the table another entity set: neither the start nor the finding goes back to the inferred.
  await first.store.transact(() => {
    first.store.state.mappings.x_older = { entitySet: 'x_oldies', idColumn: 'x_key', userConfigured: true };
    first.store.state.tables.x_older = [{ x_key: id(8), x_name: 'Kept too' }];
  });
  const before = mappingsOf(first, ['x_task', 'x_older']);
  await first.close();

  await writeAll(site, { ...ADDED, [template]: SITE[template].replace('</body>', `${query('x_widget')}</body>`) });
  await site.write(
    'portal/web-templates/older/Older.webtemplate.yml',
    `adx_name: Older\nadx_webtemplateid: ${id(5)}\n`,
  );
  await site.write('portal/web-templates/older/Older.webtemplate.source.html', query('x_older'));
  const kept = await site.start('kept');
  await assertAdded(kept);
  assert.deepEqual(mappingsOf(kept, ['x_task', 'x_older']), before);
  assert.deepEqual(
    [kept.store.state.tables.x_task, kept.store.state.tables.x_older].map((rows) => rows.map(({ x_name }) => x_name)),
    [['Kept row'], ['Kept too']],
  );
  const added = mappingsOf(kept, [...INFERRED, 'x_solved']);
  await kept.close();
  const fresh = await site.start('new');
  assert.deepEqual(added, mappingsOf(fresh, [...INFERRED, 'x_solved']), 'a kept and a new state agree');
});

for (const [scope, edits] of [
  ['template', { [template]: ADDED[template] }],
  ['list', { 'portal/lists/Items.list.yml': ADDED['portal/lists/Items.list.yml'] }],
  ['basic form', { 'portal/basic-forms/item/Item.basicform.yml': ADDED['portal/basic-forms/item/Item.basicform.yml'] }],
])
  test(`a watched ${scope} that names another table adds it, and its finding leaves with it`, async (t) => {
    const site = await writeSite(t);
    const app = await site.start('watched', { watch: true, tasks: [{ x_taskid: id(9), x_name: 'Kept row' }] });
    assert.deepEqual(await reported(app), []);
    await editAndSettle(app, () => writeAll(site, edits));
    const [name] = await reported(app);
    assert.ok(INFERRED.includes(name), name);
    assert.deepEqual([...app.store.state.tables[name]], []);
    assert.equal(app.store.state.tables.x_task[0].x_name, 'Kept row');
    if (scope !== 'template') return;
    assert.match(await (await fetch(app.url)).text(), /\[x_widget 0\]/);
    await editAndSettle(app, () => site.write(template, SITE[template]));
    assert.deepEqual(await reported(app), []);
    assert.ok(app.store.state.mappings.x_widget, 'the table and its rows stay');
  });

for (const level of ['dry-run', 'simulation', 'deep'])
  test(`the tables of changed sources are added at simulation level ${level}`, async (t) => {
    const site = await writeSite(t);
    const pack = {
      id: 'contoso',
      name: 'Contoso',
      description: 'Invented pack',
      matches: () => true,
      presets: () => ({}),
    };
    const options = { simulation: { level }, packs: [pack] };
    let app = await site.start('level', options);
    if (level !== 'dry-run') {
      await app.close();
      await writeAll(site, ADDED);
      app = await site.start('level', options);
    } else {
      await writeAll(site, ADDED);
      const csrf = app.state({ summary: true }).csrf;
      const reload = await fetch(`${app.url}/_sim/api/reload`, { method: 'POST', headers: { 'x-sim-csrf': csrf } });
      assert.equal(reload.status, 200, await reload.text());
    }
    await assertAdded(app);
    await app.store.transact(() => {});
  });

test('reading an inferred FetchXML table identifies the tag on the page even when permissions give no rows', async (t) => {
  const misspelled = query('x_taks');
  const joined = query('x_task').replace(
    '</entity>',
    '<link-entity name="x_widgte" from="x_widgteid" to="x_taskid"/></entity>',
  );
  const site = await writeSite(t, {
    [template]: SITE[template].replace('</body>', `\n${misspelled}\n${joined}\n</body>`),
  });
  const app = await site.start('typo');
  const findings = async () =>
    (await api(app, '/diagnostics')).diagnostics.filter(({ code }) => code === 'LIQUID_FETCH_INFERRED_TABLE');
  assert.deepEqual(await findings(), []);
  for (let visit = 0; visit < 2; visit++) assert.match(await (await fetch(app.url)).text(), /\[x_taks 0\]/);
  const items = await findings();
  assert.deepEqual(
    items.map(({ table, line }) => [table, line]),
    [
      ['x_taks', 2],
      ['x_widgte', 3],
    ],
    'a declared empty table has no warning',
  );
  const [{ table, variable, line, template: name, count, message }] = items;
  assert.deepEqual(
    { table, variable, line, name, count },
    { table: 'x_taks', variable: 'more', line: 2, name: 'Main', count: 2 },
  );
  assert.match(message, /x_taks.*spelling/);
});
