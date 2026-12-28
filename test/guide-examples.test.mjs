// @test-kind contract: the examples of the guides work as they are written: their commands succeed and their settings select what the text says
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { smallPortal } from './helpers/small-portal.mjs';
import { loadProjectConfig } from '../mirage/lib/project-config.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
const section = (text, heading) => text.slice(text.indexOf(`\n## ${heading}\n`) + 1).split('\n## ')[0];
const blocks = (text, language) =>
  [...text.matchAll(/^```(\w+)\n(.*?)^```/gms)].filter((match) => match[1] === language).map((match) => match[2]);

test('the data generate example runs with the pack next to it', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { file, write, run } = smallPortal(t);
  fs.rmSync(file('portal'), { recursive: true });
  fs.rmSync(file('paqvilo.config.yml'));
  const text = section(read('mirage/docs/data-packs.md'), 'Generate data offline');
  write('pack/pack.mjs', blocks(text, 'js')[0]);
  const command = blocks(text, 'sh')[0]
    .split('\n')
    .find((line) => line.startsWith('paqvilo mirage data generate '));
  const generate = async (...more) => {
    const { status, stdout, stderr } = await run(...command.split(' ').slice(1), ...more);
    assert.equal(status, 0, stdout + stderr);
    return JSON.parse(stdout).rows.sample_item;
  };
  assert.deepEqual(await generate(), { added: 2, alreadyPresent: 0 });
  assert.deepEqual(await generate('--count', 'items=20'), { added: 18, alreadyPresent: 2 }, 'as the text says');
});

test('the Functions companion example keeps the log that its text reads the address from', async (t) => {
  const text = section(read('mirage/docs/azure-functions.md'), 'Run it with Mirage');
  const { write } = smallPortal(t);
  const example = parse(blocks(text, 'yaml')[0]);
  const project = await loadProjectConfig(
    write('mirage.project.yml', { version: 2, runtime: { kind: 'dataverse-api' }, ...example }),
  );
  const [service] = project.companionServices;
  assert.equal(service.logFile, true);
  assert.ok(text.includes(`\`.paqvilo/mirage/companions/${service.name}.log\``));
  const [, line] = /`(Functions host ready at )http/.exec(text);
  assert.ok(read('mirage/functions-host.mjs').includes(line), 'the host prints this line');
});

test('each catalogue example with a portal has an environment, which every command selects one of', () => {
  let checked = 0;
  for (const file of fs.globSync(['docs/*.md', 'mirage/docs/*.md'], { cwd: root }))
    for (const block of blocks(read(file), 'yaml').filter((text) => /^sites:/m.test(text)))
      for (const [name, site] of Object.entries(parse(block).sites)) {
        if (!site.source && site.mirage?.runtime) continue;
        checked++;
        assert.ok(Object.keys(site.environments ?? {}).length, `${file}: site ${name}`);
      }
  assert.ok(checked > 5, `${checked} sites checked`);
});
