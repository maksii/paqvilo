// Shared setup of the invented classic list workflow fixtures (Node and browser tests).
import { createSimulator } from '../../server.mjs';

/**
 * Seeds published, on-demand, real-time classic workflows on contoso_widget and the Widgets list schema, then starts a
 * simulator over `dir` with the trusted handler pack `pack`. `otherTable` names workflows of the same kind on contact;
 * `observed` is the site's observed behaviour (lib/project-config.mjs observedConfig). `entity` is the table of the
 * Widgets list and its workflows, `schemas` those of further forms,
 * `solutionRoots` the Solutions that export a workflow.
 */
export function startListWorkflowSimulator({
  dir,
  state,
  workflowIds,
  pack,
  otherTable = [],
  observed = null,
  entity = 'contoso_widget',
  schemas = {},
  solutionRoots = [],
}) {
  state.tables.workflow = [...workflowIds, ...otherTable].map((workflowid) => ({
    workflowid,
    name: 'Invented list workflow',
    category: 0,
    type: 1,
    mode: 1,
    ondemand: true,
    primaryentity: otherTable.includes(workflowid) ? 'contact' : entity,
    statecode: 1,
    statuscode: 2,
  }));
  state.simulator = {
    componentSchemas: {
      Widgets: { entity, fields: [{ name: entity === 'contact' ? 'fullname' : 'name', label: 'Widget' }] },
      ...schemas,
    },
    ...(observed ? { observed } : {}),
  };
  return createSimulator({
    sourceDir: dir,
    projectRoot: dir,
    solutionRoots,
    watch: false,
    port: 0,
    initial: state,
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    dataPacks: [{ module: pack }],
  });
}
