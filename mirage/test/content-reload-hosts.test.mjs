// @test-kind contract: Paqvilo's own source reload, documented in mirage/docs/bootstrap-and-sources.md: the content reload with several portals and with a storage adapter gives what a full reload gives
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { editAndSettle, equal, observed, siblingPortal, writeSite } from './support/content-reload-site.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
const TASK = '33330001-1111-4111-8111-111111111111';

/** Edits of one export that change content, a projected row and the set of projected rows. */
const edits = (site, folder) => {
  const template = `${folder}/web-templates/main/Main.webtemplate.source.html`,
    snippets = `${folder}/content-snippets`;
  return {
    template: async () => site.write(template, (await site.read(template)).replace('<main>', '<main class="edited">')),
    snippet: () => site.write(`${snippets}/greeting/Greeting.en-US.contentsnippet.value.html`, 'Welcome'),
    'new snippet': () =>
      site.write(
        `${snippets}/late/Late.en-US.contentsnippet.yml`,
        `adx_name: Late\nadx_contentsnippetid: 66660009-1111-4111-${folder === 'portal' ? '8111' : '9111'}-111111111111\nadx_value: x\n`,
      ),
  };
};
const snippetRows = (app) => app.store.state.tables.adx_contentsnippet.length;

/** Every edit gets the short reload, and a full reload afterwards changes nothing for any of the portals `apps`. */
async function assertContentReloads(app, steps, apps = [app]) {
  for (const [name, edit] of Object.entries(steps))
    assert.equal((await editAndSettle(app, edit)).scope, 'portal-content', name);
  const page = await (await fetch(app.url)).text();
  assert.match(page, /<main class="edited">.*<i>Welcome<\/i>/s);
  const short = await Promise.all(apps.map(observed));
  await app.reload();
  const full = await Promise.all(apps.map(observed));
  short.forEach((state, index) => equal(state, full[index], `portal ${index + 1}`));
}

test(
  'each portal of a shared organization gets the short reload, and the others keep their rows',
  guarded,
  async (t) => {
    const site = await writeSite(t, siblingPortal('other'));
    const owner = await site.start('state', {
      watch: true,
      additionalPortals: [{ sourceDir: path.join(site.dir, 'other') }],
    });
    const [member] = owner.additionalPortals;
    const apps = [owner, member];
    // The first full reload of a runtime adds platform rows that its start does not have, without any edit.
    await owner.reload();
    assert.equal(snippetRows(owner), 2);
    await assertContentReloads(member, edits(site, 'other'), apps);
    assert.equal(snippetRows(owner), 3);
    assert.doesNotMatch(await (await fetch(owner.url)).text(), /class="edited"/, 'the other portal is unchanged');
    await assertContentReloads(owner, edits(site, 'portal'), apps);
    assert.equal(snippetRows(owner), 4);
  },
);

for (const level of ['dry-run', 'simulation'])
  test(`a runtime with ${level} storage gets the short reload, and later saves stay possible`, guarded, async (t) => {
    const site = await writeSite(t, {
      'pack/data.json': JSON.stringify({ tasks: [{ x_taskid: TASK, x_name: 'First task' }] }),
      'pack/pack.mjs':
        "export default { id: 'invented', name: 'Invented', description: 'Invented fixture', matches: () => true, presets: () => ({}), dataFiles: [{ file: 'data.json', tables: { x_task: { path: ['tasks'], idColumn: 'x_taskid' } } }] };",
    });
    const app = await site.start('state', {
      watch: true,
      simulation: { level },
      dataPacks: [{ module: path.join(site.dir, 'pack/pack.mjs') }],
    });
    await app.reload();
    const changedTables = async () =>
      (await (await fetch(app.url + '/_sim/api/status')).json()).simulation.dirtyTables.filter((table) =>
        table.startsWith('adx_'),
      );
    assert.deepEqual(await changedTables(), []);
    const { template, ...others } = edits(site, 'portal');
    assert.equal((await editAndSettle(app, template)).scope, 'portal-content');
    assert.deepEqual(await changedTables(), ['adx_webtemplate'], 'the report follows the reload');
    await assertContentReloads(app, others);
    await editAndSettle(app, () => site.write('portal/web-templates/shared/Shared.webtemplate.source.html', 'Again'));
    await app.store.transact(() => {
      app.store.tableRows('x_task').find((row) => row.x_taskid === TASK).x_name = 'Renamed';
    });
    // This one saves the whole state.
    const configured = await fetch(`${app.adminOrigin}/_sim/api/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ externalAssets: true }),
    });
    assert.equal(configured.status, 200, await configured.text());
    const saved = JSON.parse(await site.read('pack/data.json')).tasks[0].x_name;
    assert.equal(saved, level === 'simulation' ? 'Renamed' : 'First task');
  });
