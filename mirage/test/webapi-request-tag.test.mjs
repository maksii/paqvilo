// @test-kind observation: recorded on a hosted Power Pages site and its organization, 2026-12-24, two agreeing runs: which part of a request reaches the shared variables of a plug-in as `tag`
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { drainFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';
import { clientCredentialsCall } from './support/web-api.mjs';

const id = (n) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STEP = id(3);
const APP = id(4);
const SOLUTION = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedTag</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'PluginAssemblies/Invented.Tag/Invented.Tag.xml': `<PluginAssembly PluginAssemblyId="{${id(1)}}"><Name>Invented.Tag</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes><PluginType PluginTypeId="{${id(2)}}" Name="Invented.Tag.Item"/></PluginTypes></PluginAssembly>`,
  [`SdkMessageProcessingSteps/${STEP}.xml`]: `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${STEP}}"><Name>Item pre-operation</Name><PluginTypeId>${id(2)}</PluginTypeId><SdkMessageName>Create</SdkMessageName><PrimaryEntity>x_item</PrimaryEntity><Stage>20</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode></SdkMessageProcessingStep>`,
};
const HEADERS = [
  {},
  { tag: 'x' },
  { 'MSCRM.tag': 'x' },
  { tag: 'x', 'MSCRM.tag': 'y' },
  { 'MSCRM.SharedVariable.tag': 'x' },
];

test('only ?tag= of a request to the organization reaches the shared variables; a portal request cannot send it', async (t) => {
  const closers = [];
  t.after(() => drainFixture(closers));
  const solution = await makeTemporaryDirectory(path.join(os.tmpdir(), 'request-tag-solution-'));
  closers.push(() => fs.rm(solution, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(SOLUTION)) {
    await fs.mkdir(path.dirname(path.join(solution, name)), { recursive: true });
    await fs.writeFile(path.join(solution, name), text);
  }
  const variable = `PAQVILO_REQUEST_TAG_${process.pid}`;
  process.env[variable] = 'invented';
  closers.push(() => delete process.env[variable]);
  const tags = [];
  const state = monitorState();
  state.mappings.x_item.fields = { x_name: { dataverseType: 'string' } };
  const { sim } = await startMonitorRuntime(closers, {
    prefix: 'request-tag-',
    files: monitorPortal({ name: 'Tag', source: '<p>Invented</p>' }),
    state,
    solutionRoots: [solution],
    packs: [
      {
        id: 'invented-tag',
        name: 'Invented tag',
        description: 'Keeps the tag that a step receives',
        matches: () => true,
        presets: () => ({}),
        pluginSteps: { [STEP]: ({ sharedVariables }) => void tags.push(sharedVariables.tag ?? null) },
      },
    ],
    dataverse: {
      enabled: true,
      tls: false,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Invented', secretEnvironmentVariable: variable, roles: ['System Administrator'] },
      ],
    },
  });
  const portal = (suffix, headers = {}, method = 'POST') =>
    fetch(`${sim.url}/_api/x_items${suffix}`, {
      method,
      headers: { 'content-type': 'application/json', __requestverificationtoken: sim.csrf, ...headers },
      body: '{"x_name":"One"}',
    });
  const organization = await clientCredentialsCall(sim.dataverse, APP, 'invented');
  for (const headers of HEADERS) {
    assert.equal((await portal('', headers)).status, 204);
    assert.equal((await organization('POST', 'x_items', { x_name: 'Two' }, headers)).status, 204);
  }
  assert.deepEqual(tags.splice(0), Array(HEADERS.length * 2).fill(null));

  const rows = structuredClone(sim.store.tableRows('x_item'));
  for (const [suffix, method] of [
    ['?tag=x', 'POST'],
    [`(${rows[0].x_itemid})?tag=x`, 'PATCH'],
  ]) {
    const refused = await portal(suffix, {}, method);
    assert.equal(refused.status, 400, method);
    const { code, message } = (await refused.json()).error;
    assert.deepEqual([code, message], ['9004010B', 'The tag query parameter is not supported']);
  }
  assert.deepEqual(sim.store.tableRows('x_item'), rows, 'a refused request writes nothing');
  assert.deepEqual(tags, [], 'a refused request runs no step');

  assert.equal((await organization('POST', 'x_items?tag=x', { x_name: 'Three' })).status, 204);
  assert.deepEqual(tags, ['x']);
});
