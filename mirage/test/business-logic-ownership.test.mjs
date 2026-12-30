// @test-kind contract: Paqvilo bypass ownership: only observed settings protect steps; unknown ownership is diagnosed without exposing evidence
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { observedConfig } from '../lib/project-config.mjs';
import { parsePluginDocument } from '../lib/solution-plugin-document.mjs';
import { importSolutionPlugins } from '../lib/solution-plugin-metadata.mjs';
import { pluginBypassOwnership, pluginStepBypassed } from '../lib/plugin-bypass.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { composeOrganizationHost } from '../lib/organization-host.mjs';

const id = '30000000-0000-0000-0000-000000000001';
const source = () => [
  {
    documents: [
      {
        file: '/invented/step.xml',
        facts: {
          plugins: parsePluginDocument(
            `<SdkMessageProcessingStep SdkMessageProcessingStepId="${id}" Name="Microsoft-looking local name" SdkMessageName="Create" PrimaryEntity="x_item" Stage="20" Rank="1" Mode="0" SupportedDeployment="0" CustomizationLevel="0"/>`,
          ),
        },
      },
    ],
  },
];
test('source customization metadata is retained but only stated ownership controls protected bypass', () => {
  const unknown = importSolutionPlugins(source()).steps[0];
  assert.equal(unknown.customizationLevel, 0);
  assert.equal(pluginBypassOwnership(unknown).kind, 'unknown');
  const diagnostics = [];
  assert.equal(
    pluginStepBypassed(unknown, { bypassCustomPlugins: true }, (entry) => diagnostics.push(entry)),
    true,
  );
  assert.equal(diagnostics[0].code, 'PLUGIN_BYPASS_OWNERSHIP_UNKNOWN');
  const observed = observedConfig({
    evidence: 'Invented ownership capture',
    businessLogicOwnership: { [id]: { kind: 'microsoft', evidence: 'Invented exact publisher ownership evidence' } },
  });
  const protectedStep = importSolutionPlugins(source(), { businessLogicOwnership: observed.businessLogicOwnership })
    .steps[0];
  assert.equal(pluginBypassOwnership(protectedStep).kind, 'microsoft');
  assert.equal(pluginStepBypassed(protectedStep, { bypassCustomPlugins: true, bypassStepIds: [id] }), false);
  const { businessLogicOwnership } = observedConfig({ businessLogicOwnership: { [id]: { kind: 'microsoft' } } });
  assert.deepEqual(businessLogicOwnership, observed.businessLogicOwnership);
});

test('the existing host capability inventory exposes unqualified ownership without leaking evidence values', async (t) => {
  const store = await new DataStore({ state: emptyState() }).init();
  const plugins = importSolutionPlugins(source());
  const host = await composeOrganizationHost({
    store,
    sources: { plugins: () => plugins, workflows: () => [], layers: () => [] },
  });
  ownedFixture(t).add(() => host.close());
  const record = host
    .capabilities()
    .list()
    .find((item) => item.name === 'source-plugin-bypass-ownership');
  assert.equal(record.level, 'contract');
  assert.equal(record.seams.diagnostic, 'PLUGIN_BYPASS_OWNERSHIP_UNKNOWN');
  assert.equal(record.seams.steps[0].kind, 'unknown');
  assert.equal(record.seams.steps[0].customizationLevel, 0);
});
