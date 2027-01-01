// @test-kind contract: a renamed rule or operation in a companion's overrides is named by the start that refuses it.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createSimulator } from '../mirage/api.mjs';
import { closeMatches } from '../mirage/lib/close-matches.mjs';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { ownedClose } from '../mirage/testing/owned-fixture.mjs';
import { pluginFixture } from '../mirage/test/plugin-fixture.mjs';

const service = `
import http from 'node:http';
http.createServer((request, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
`;
const worker = { name: 'worker', command: [process.execPath, 'service.mjs'], port: 0, readinessPath: '/' };

test('close matches are the nearest known names, without distant ones', () => {
  const rules = ['notify-owner', 'notify-owners', 'archive-case', 'x'];
  assert.deepEqual(closeMatches('Notify-Owner', rules), ['notify-owner', 'notify-owners']);
  assert.deepEqual(closeMatches('archiv-case', rules), ['archive-case']);
  assert.deepEqual(closeMatches('no-such-rule', rules), []);
});

test('an unknown rule or operation of a companion names the service, the key and close matches', async (t) => {
  const { app: initial, dir, portal, solution } = await pluginFixture(t);
  const seeded = initial.store.snapshot();
  seeded.plugins = [{ id: 'notify-owner', entity: 'contact', operations: ['create'], validate: [] }];
  const known = (await (await fetch(initial.url + '/_sim/api/operations')).json()).items.find((item) =>
    item.key.startsWith('plugin-step:'),
  ).key;
  await initial.close();
  await fs.writeFile(path.join(dir, 'service.mjs'), service);
  const close = known.slice(0, -1) + (known.endsWith('0') ? '1' : '0');
  const attempts = [
    [
      { pluginRules: { 'no-such-rule': false } },
      ["Companion service worker: pluginRules names an unknown rule 'no-such-rule'."],
    ],
    [
      { operations: { [close + 'f']: { mode: 'disabled' } } },
      [`Companion service worker: operations names an unknown operation '${close}f'.`, 'Close matches: ', known],
    ],
    [
      { pluginRules: { 'notify-owners': false } },
      ["Companion service worker: pluginRules names an unknown rule 'notify-owners'. Close matches: notify-owner."],
    ],
  ];
  for (const [overrides, expected] of attempts) {
    const startupProfile = parseSetting(
      'profiles',
      { team: { companionServices: [{ ...worker, ...overrides }] } },
      { base: dir },
    ).team;
    const started = createSimulator({
      sourceDir: portal,
      projectRoot: dir,
      solutionRoots: [solution],
      initial: structuredClone(seeded),
      port: 0,
      watch: false,
      startupProfile,
    }).then((simulator) => ownedClose(t, simulator));
    await assert.rejects(started, (error) => {
      for (const text of expected) assert.ok(error.message.includes(text), error.message);
      return true;
    });
  }
});
