// @test-kind contract: the clock example of the plug-in guide runs as it is written, on an invented Solution export
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { childTest, docBlocks, linkPackage } from './helpers/doc-example.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { smallPortal } from './helpers/small-portal.mjs';

const step = (stepId, entity) =>
  `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${stepId}}"><Name>Follow-up of ${entity}</Name><PluginTypeId>7a1d0000-0000-4000-8000-000000000002</PluginTypeId><SdkMessageName>Create</SdkMessageName><PrimaryEntity>${entity}</PrimaryEntity><Stage>40</Stage><Rank>1</Rank><Mode>1</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode></SdkMessageProcessingStep>`;

test('the example with a clock of the test passes, and fails without the time it moves', async (t) => {
  const { directory, file, write } = smallPortal(t);
  linkPackage(directory);
  const [pack, example] = docBlocks('mirage/docs/dataverse-plugins.md', 'Test asynchronous steps with your own clock');
  write('orders.mjs', pack);
  write('orders.test.mjs', example);
  const [orderStep, invoiceStep] = pack.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g);
  write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Orders</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  write(
    'solution/PluginAssemblies/Contoso.Orders/Contoso.Orders.xml',
    '<PluginAssembly PluginAssemblyId="{7a1d0000-0000-4000-8000-000000000001}"><Name>Contoso.Orders</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes><PluginType PluginTypeId="{7a1d0000-0000-4000-8000-000000000002}"><TypeName>Contoso.Orders.FollowUp</TypeName></PluginType></PluginTypes></PluginAssembly>',
  );
  write(`solution/SdkMessageProcessingSteps/${orderStep}.xml`, step(orderStep, 'x_order'));
  write(`solution/SdkMessageProcessingSteps/${invoiceStep}.xml`, step(invoiceStep, 'x_invoice'));
  write('mirage.project.yml', {
    version: 2,
    defaultPortal: 'contoso',
    portals: [{ id: 'contoso', source: './portal' }],
    solutions: ['./solution'],
    dataPacks: ['./orders.mjs'],
    preset: 'orders',
  });

  const run = await childTest(directory, 'orders.test.mjs');
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /^# pass 1$/m);

  // The text below the example: with a frozen time the chain needs settle() only, and the delayed rule an advance.
  const { createSimulator } = await import('../mirage/api.mjs');
  const app = await createSimulator({ projectFile: file('mirage.project.yml'), port: 0, watch: false });
  ownedFixture(t).add(() => app.close());
  await app.time.set('2026-12-31T22:00:00Z', { frozen: true });
  await app.store.create('x_order', { x_name: 'Bikes' }, { admin: true });
  await app.settle();
  assert.equal(app.store.tableRows('x_log')[0]?.x_name, 'Invoice for Bikes');
  assert.equal(app.store.tableRows('x_order')[0].x_status, undefined);
  await app.time.advance('1m');
  assert.equal(app.store.tableRows('x_order')[0].x_status, 'shipped');

  fs.writeFileSync(file('orders.test.mjs'), example.replace('await scheduler.advance(ms);', ''));
  const still = await childTest(directory, 'orders.test.mjs');
  assert.equal(still.status, 1, 'nothing runs while the clock stands');
});
