// @test-kind contract: Paqvilo's own rule that trusted pack code cannot edit the Solution definitions a runtime keeps between reloads
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { importSolutionData } from '../lib/solution-data.mjs';
import { importSolutionMetadata } from '../lib/solution-metadata.mjs';
import { buildSolutionSchema, scanSolutionSources } from '../lib/solution-schema.mjs';
import { SITE, writeSite } from './support/content-reload-site.mjs';

const ENTITY = 'solution/Entities/x_task/Entity.xml';
const labels = (text) => `<labels><label description="${text}" languagecode="1033"/></labels>`;
const choice = (inner) =>
  `<attribute PhysicalName="x_state"><Name>x_state</Name><LogicalName>x_state</LogicalName><Type>picklist</Type><displaynames><displayname description="State" languagecode="1033"/></displaynames>${inner}</attribute>`;
const FILES = {
  [ENTITY]: SITE[ENTITY].replace(
    '</attributes>',
    `${choice(`<optionset Name="x_task_x_state"><OptionSetType>picklist</OptionSetType><IsGlobal>0</IsGlobal><options><option value="1">${labels('Open')}</option></options></optionset>`)}</attributes>`,
  ),
};

/** Every object that can be reached from `root`, with one path to it. */
function reachable(root) {
  const found = new Map(),
    pending = [[root, '']];
  while (pending.length) {
    const [value, at] = pending.pop();
    if (!value || typeof value !== 'object' || found.has(value)) continue;
    found.set(value, at);
    const entries = value instanceof Map ? [...value] : Object.entries(value);
    for (const [name, child] of entries) pending.push([child, `${at}.${String(name)}`]);
  }
  return found;
}

test('the definitions share no object with the metadata that packs receive', async (t) => {
  const { dir } = await writeSite(t, FILES);
  const roots = [path.join(dir, 'solution')];
  const scan = await scanSolutionSources(roots);
  const schema = buildSolutionSchema(scan);
  const given = reachable(await importSolutionData(roots, { scan, schema }));
  const kept = reachable(await importSolutionMetadata(roots, { scan, schema }));
  assert.ok(
    [...kept.values()].some((at) => at.endsWith('x_state.columnMetadata.optionSet.options.0')),
    'a real choice',
  );
  const shared = [...kept].filter(([value]) => given.has(value)).map(([value, at]) => `${at} is ${given.get(value)}`);
  assert.deepEqual(shared, []);
});
