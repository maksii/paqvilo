// @test-kind contract: one runtime start builds the warmed portal source indexes once, also when a start-up preset replaces the renderer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';

const pack = {
  id: 'invented-index-warm',
  name: 'Invented index warm',
  description: 'Invented',
  matches: () => true,
  presets: () => ({
    seeded: {
      name: 'Invented seeded items',
      createOwned({ records }) {
        return {
          mappings: { item: { idColumn: 'itemid', entitySet: 'items' } },
          tables: { item: records.table([{ itemid: 'one', name: 'Invented' }], { primaryKey: 'itemid' }) },
        };
      },
    },
  }),
};

async function start(t, preset) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'invented-index-warm-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'website.yml'), 'adx_websiteid: invented\nadx_name: Invented index warm');
  const sim = await createSimulator({
    sourceDir: root,
    stateFile: path.join(root, 'state.json'),
    watch: false,
    port: 0,
    packs: [pack],
    ...(preset ? { preset } : {}),
  });
  t.after(() => sim.close());
  const status = (await (await fetch(sim.url + '/__sim/api/state?summary=1')).json()).status;
  return { sim, timings: status.bootstrap.timings };
}

test('a start with a preset warms the source indexes of its final renderer once', async (t) => {
  const { timings } = await start(t, 'seeded');
  assert.equal(timings.sourceIndexWarmups, 1);
  assert.ok(Number.isFinite(timings.sourceIndexMs));
});

test('a start without a preset warms once, and a later reload warms its new renderer again', async (t) => {
  const { sim, timings } = await start(t);
  assert.equal(timings.sourceIndexWarmups, 1);
  await sim.reload();
  const after = (await (await fetch(sim.url + '/__sim/api/state?summary=1')).json()).status.bootstrap.timings;
  assert.equal(after.sourceIndexWarmups, 2);
});
