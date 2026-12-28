// The featured tools: Refract's top-ten qualification checkpoint (docs/qualification/top-ten-checkpoint.md in
// paqvilo-refract), pinned to the releases it qualified. Shared by the Prism server, its UI and PPTB packages.

const QUALIFICATION = 'https://github.com/maksii/paqvilo-refract/blob/main/docs/qualification/';

export const FEATURED_TOOLS = Object.freeze(
  [
    {
      rank: 1,
      id: 'fetchxml-builder',
      packageId: 'Cinteros.Xrm.FetchXmlBuilder',
      name: 'FetchXML Builder',
      version: '1.2026.9.2',
      sha256: '2581825efee09f776f4891d108f15c788d6b18e80b5731adcb26fb0deaed0435',
      factory: 'Rappen.XTB.FetchXmlBuilder.FetchXMLBuilderPlugin',
      writes: true,
      summary: 'Build, run and convert FetchXML queries, save views and publish changes.',
      openCoverage: 'Hosted publisher services and desktop Excel are unverified.',
      evidence: 'rank-01-fetchxml-builder.md',
    },
    {
      rank: 2,
      id: 'plugin-registration',
      packageId: 'Xrm.Sdk.PluginRegistration',
      name: 'Plugin Registration',
      version: '3.2026.11.31',
      sha256: '802c47ec3cab5fca6dca3c568c9e0617f3745339e7b12155a2ad46ee0f1e6c18',
      factory: 'Xrm.Sdk.PluginRegistration.Plugin',
      writes: true,
      summary: 'Register assemblies, packages, steps, images, custom APIs and web hooks.',
      openCoverage: 'Advanced editors and broader assembly intake are unverified; the release ships no Profiler.',
      evidence: 'rank-02-plugin-registration.md',
    },
    {
      rank: 3,
      id: 'plugin-trace-viewer',
      packageId: 'Cinteros.XrmToolBox.PluginTraceViewer',
      name: 'Plugin Trace Viewer',
      version: '1.2026.1.1',
      sha256: '284b84163193ff8d4bdd99d5e7155eb0981c97ce2f205398a8f254269b35d01f',
      factory: 'Cinteros.XTB.PluginTraceViewer.PluginTraceViewerPlugin',
      writes: true,
      summary: 'Filter, read and delete plug-in trace logs.',
      openCoverage: 'Trace rows from online Dataverse and desktop Excel are unverified.',
      evidence: 'rank-03-plugin-trace-viewer.md',
    },
    {
      rank: 4,
      id: 'ribbon-workbench',
      packageId: 'RibbonWorkbench2016',
      name: 'Ribbon Workbench',
      version: '3.1.647.1',
      sha256: '499d26723107a5e7da81bee06f098495f72a791fb65977da753492e7f3fd077d',
      factory: 'RibbonWorkbenchAppHost.Plugin',
      writes: true,
      requiresLicense: true,
      embeddedBrowser: true,
      summary: 'Edit command bars and ribbons of a solution and publish them.',
      openCoverage: 'Online Dataverse and alternate publication job states are unverified.',
      evidence: 'rank-04-ribbon-workbench.md',
    },
    {
      rank: 5,
      id: 'early-bound-generator',
      packageId: 'DLaB.Xrm.EarlyBoundGenerator',
      name: 'Early Bound Generator',
      version: '1.2023.12.6',
      sha256: 'acf4b7c812f5ba12d92719e3a15ecd3c9b3300297c3724a1dfb4096baa014574',
      factory: 'DLaB.EarlyBoundGenerator.EarlyBoundGenerator',
      writes: false,
      summary: 'Generate early-bound C# classes for tables, choices and actions.',
      openCoverage: 'Hosted Dataverse, TFS and third-party generator extensions are unverified.',
      evidence: 'rank-05-early-bound-generator.md',
    },
    {
      rank: 6,
      id: 'bulk-data-updater',
      packageId: 'Cinteros.XrmToolBox.BulkDataUpdater',
      name: 'Bulk Data Updater',
      version: '1.2025.8.1',
      sha256: '8fb1f56f3e1e42b315aed186f466cdae4b0902d3a558297b3def2d0cbf81bbce',
      factory: 'Cinteros.XTB.BulkDataUpdater.BulkDataUpdaterTool',
      writes: true,
      summary: 'Update, assign, change state of or delete many records at once.',
      openCoverage: 'Updates to online Dataverse and the broader range of field types are unverified.',
      evidence: 'rank-06-bulk-data-updater.md',
    },
    {
      rank: 7,
      id: 'sql-4-cds',
      packageId: 'MarkMpn.SQL4CDS',
      name: 'SQL 4 CDS',
      version: '10.4.4',
      sha256: '78cc1286aa4262c43641f13b96abe2ca3d3ebe106fa2e35afd60a40f4a0788b8',
      factory: 'MarkMpn.Sql4Cds.Plugin',
      writes: true,
      summary: 'Query and change Dataverse data with SQL.',
      openCoverage: 'Changes to online Dataverse, direct TDS and live Copilot are unverified.',
      evidence: 'rank-07-sql4cds.md',
    },
    {
      rank: 8,
      id: 'webresources-manager',
      packageId: 'MsCrmTools.WebResourcesManager',
      name: 'WebResources Manager',
      version: '2.2026.9.25',
      sha256: '294f8ee2de4345a33a57a3872b3610a52d1d06f6c8644774532457ff58f9fede',
      factory: 'MscrmTools.WebresourcesManager.MyPlugin',
      writes: true,
      summary: 'Edit, upload and publish web resources and manage their solutions.',
      openCoverage: 'Hosted publication layers and external compare are unverified.',
      evidence: 'rank-08-webresources-manager.md',
    },
    {
      rank: 9,
      id: 'data-transporter',
      packageId: 'Colso.Xrm.DataTransporter',
      name: 'Data Transporter',
      version: '1.2023.7.1',
      sha256: '4f6ddfd25d21af9e5f70e0783d9c3c4c9e06ac92049387a7a3d30d7ce660890c',
      factory: 'Colso.DataTransporter.Plugin',
      writes: true,
      summary: 'Copy records between two organizations with mappings and filters.',
      openCoverage: 'Transfers to online Dataverse, bulk delete and relationship changes are unverified.',
      evidence: 'rank-09-data-transporter.md',
    },
    {
      rank: 10,
      id: 'metadata-browser',
      packageId: 'MsCrmTools.MetadataBrowser',
      name: 'Metadata Browser',
      version: '1.2025.7.27',
      sha256: 'c9db663ec401c9865df7888fc247dda87e62d1ffc30de4a9a75eccc8f725903b',
      factory: 'MsCrmTools.MetadataBrowser.Plugin',
      writes: false,
      summary: 'Browse tables, columns, relationships and choices; export them.',
      openCoverage: 'Desktop spreadsheet launch is unverified.',
      evidence: 'rank-10-metadata-browser.md',
    },
  ].map((tool) =>
    Object.freeze({
      requiresLicense: false,
      embeddedBrowser: false,
      // Refract's checkpoint qualifies named workflows, so every tool has open ones.
      fullyVerified: false,
      ...tool,
      evidenceUrl: QUALIFICATION + tool.evidence,
    }),
  ),
);

/** The featured entry for a package id, compared case-insensitively, or null. */
export const featuredTool = (packageId) =>
  FEATURED_TOOLS.find((tool) => tool.packageId.toLowerCase() === String(packageId ?? '').toLowerCase()) ?? null;

// A repository can publish different bytes under the same package name and version.
export function qualifiedTool({ packageId, version, sha256 }) {
  const tool = featuredTool(packageId);
  return tool && tool.version === version && typeof sha256 === 'string' && tool.sha256 === sha256.toLowerCase()
    ? tool
    : null;
}
