// The invented Solution of the tests of corrections that change a Solution: a table, a plug-in assembly with a step whose
// type is missing, a cloud flow and a connection reference, beside the files of correctionsSite.
import path from 'node:path';
import { resolveCorrections } from '../../lib/corrections-settings.mjs';
import { correctionsReport } from '../../lib/corrections-report.mjs';
import { loadPortalProfile, resolveDeploymentProfiles, withDefinedVariables } from '../../lib/deployment-profiles.mjs';
import { loadOrganizationSources } from '../../lib/solution-runtime-source.mjs';
import { correctionsSite } from './corrections-site.mjs';

const id = (digit) => `${String(digit).repeat(8)}-2222-4222-8222-222222222222`;
export const SOLUTION_ID = { assembly: id(1), audit: id(2), check: id(3), step: id(4), flow: id(5), good: id(6) };

const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName></attribute>`;
const table = (name) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><EntitySetName>${name}s</EntitySetName><PrimaryIdAttribute>${name}id</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><attributes>${attribute(`${name}id`, 'primarykey')}${attribute('x_name', 'nvarchar')}</attributes></entity></EntityInfo></Entity>`;
const step = (stepId, name, type) =>
  `<SdkMessageProcessingStep Name="${name}" SdkMessageProcessingStepId="${stepId}">${type}<SdkMessageName>Update</SdkMessageName><PrimaryEntity>x_order</PrimaryEntity><Stage>20</Stage><Rank>1</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><Configuration>kept</Configuration></SdkMessageProcessingStep>`;

export const FLOW = {
  properties: {
    connectionReferences: {
      shared_mail: { connection: { connectionReferenceLogicalName: 'x_OldMail' }, runtimeSource: 'embedded' },
    },
    definition: {
      triggers: {
        manual: { type: 'Request', kind: 'Http', conditions: [{ expression: '@equals(1, 2)' }] },
      },
      actions: {
        Compose: { type: 'Compose', inputs: { limit: 9007199254740993n, to: 'old@example.com' } },
        Reply: { type: 'Response', inputs: { statusCode: 200, body: "@outputs('Compose')" } },
      },
    },
  },
};
const json = (value) =>
  JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? JSON.rawJSON(String(item)) : item), 2);

export const SOLUTION_FILES = {
  'solution/Entities/x_order/Entity.xml': table('x_order'),
  'solution/Entities/x_section/Entity.xml': table('x_section'),
  'solution/PluginAssemblies/Rules/Rules.dll.data.xml': `<PluginAssembly FullName="Contoso.Rules, Version=1.0.0.0, Culture=neutral" PluginAssemblyId="${SOLUTION_ID.assembly}"><PluginTypes><PluginType Name="Contoso.Rules.Audit" PluginTypeId="${SOLUTION_ID.audit}"/><PluginType Name="Contoso.Rules.Check" PluginTypeId="${SOLUTION_ID.check}"/></PluginTypes></PluginAssembly>`,
  'solution/SdkMessageProcessingSteps/a.xml': step(SOLUTION_ID.step, 'Check orders', ''),
  'solution/SdkMessageProcessingSteps/b.xml': step(
    SOLUTION_ID.good,
    'Audit orders',
    `<PluginTypeId>${SOLUTION_ID.audit}</PluginTypeId>`,
  ),
  'solution/Workflows/Notify.json': json(FLOW),
  'solution/Workflows/Notify.json.data.xml': `<Workflow WorkflowId="{${SOLUTION_ID.flow}}" Name="Notify buyer"><JsonFileName>/Workflows/Notify.json</JsonFileName><Category>5</Category><StateCode>1</StateCode></Workflow>`,
  'solution/Other/Customizations.xml':
    '<ImportExportXml><connectionreferences><connectionreference connectionreferencelogicalname="x_Mail"><connectionreferencedisplayname>Mail</connectionreferencedisplayname><connectorid>/providers/Microsoft.PowerApps/apis/shared_office365</connectorid></connectionreference></connectionreferences></ImportExportXml>',
};

/** A site with that Solution. `read(entries, options)` reads the sources as a runtime does: `{ sources, active, row(id) }`. */
export async function correctedSolution(t, { files = {}, ...options } = {}) {
  const site = await correctionsSite(t, { ...options, files: { ...SOLUTION_FILES, ...files } });
  const roots = [path.join(site.root, 'solution')];
  const read = async (entries, { profile = null, apply, solutionRoots = roots } = {}) => {
    await site.writeCorrections(entries);
    const loaded = await loadPortalProfile({
      deploymentProfiles: resolveDeploymentProfiles({ ...site.deploymentProfiles, default: profile }, site.root),
      corrections: { ...resolveCorrections('corrections/site.yml', site.root), ...(apply ? { apply } : {}) },
    });
    const sources = await loadOrganizationSources({ solutionRoots, profiles: loaded });
    const active = withDefinedVariables(loaded, sources.solutionData.environmentVariables);
    const report = correctionsReport(active);
    return { sources, active, report, row: (name) => report.entries.find((item) => item.id === name) };
  };
  return { ...site, roots, read };
}
