import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { clrSdk, compileClr } from './fixtures/clr-sdk.mjs';

// The server's modules load with the first simulator: a test that takes only the files or names of this fixture starts none.
const createSimulator = async (options) => (await import('../server.mjs')).createSimulator(options);

export const pluginId = (n) => `d5100000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const assemblyXml = `<PluginAssembly PluginAssemblyId="{${pluginId(1)}}"><Name>Invented.WidgetRules</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><PluginTypes><PluginType PluginTypeId="{${pluginId(2)}}"><TypeName>Invented.WidgetRules.Validate</TypeName></PluginType></PluginTypes></PluginAssembly>`;
export function stepXml(
  n,
  { message = 'Create', entity = 'fx_widget', stage = 10, rank = 1, mode = 0, attributes = '', enabled = true } = {},
) {
  return `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${pluginId(n)}}"><Name>Widget step ${n}</Name><PluginTypeId>${pluginId(2)}</PluginTypeId><SdkMessageName>${message}</SdkMessageName><PrimaryEntity>${entity}</PrimaryEntity><Stage>${stage}</Stage><Rank>${rank}</Rank><Mode>${mode}</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>${enabled ? 0 : 1}</StateCode><FilteringAttributes>${attributes}</FilteringAttributes></SdkMessageProcessingStep>`;
}
export const pluginStepsXml = [
  stepXml(3),
  stepXml(4, { stage: 20, rank: 2 }),
  stepXml(5, { stage: 20, rank: 1 }),
  stepXml(6, { stage: 40 }),
  stepXml(7, { message: 'Update', attributes: 'fx_title' }),
  stepXml(8, { message: 'Update', stage: 20, attributes: 'fx_title' }),
  stepXml(9, { message: 'Update', stage: 40, mode: 1 }),
  stepXml(10, { enabled: false }),
  stepXml(11, { entity: 'fx_other' }),
];
/**
 * Write `files` (paths relative to `dir`) and start a simulator over dir/portal and dir/solution whose trusted data pack
 * `packId` is dir/pack.mjs; `options` add to or replace the simulator options. `dir` is the project folder, so the
 * simulator keeps its local folders (.paqvilo, the CLR cache it sweeps at a start) there and not in the checkout. The
 * simulator keeps its state in memory: a test that restarts it or reads its state file names a `stateFile` in `options`.
 */
export async function packSiteSimulator(dir, files, packId, options = {}) {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  return createSimulator({
    sourceDir: path.join(dir, 'portal'),
    solutionRoots: [path.join(dir, 'solution')],
    projectRoot: dir,
    watch: false,
    dataPacks: [{ id: packId, module: path.join(dir, 'pack.mjs') }],
    ...options,
  });
}

// `simulator: false` writes the portal and Solution sources only, for tests that read them without a running host.
// `stateFile: true` keeps the state of the simulator in dir/state.json, for a test that restarts it or reads the file.
export async function pluginFixture(t, { simulator = true, stateFile = false } = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paqvilo-plugins-')));
  const portal = path.join(dir, 'portal'),
    solution = path.join(dir, 'solution');
  const files = {
    'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Widget plugin fixture',
    'portal/Editor.webrole.yml': 'adx_webroleid: editor-role\nadx_name: Editor',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented plugin fixture</p>',
    'portal/Webapi-enabled.sitesetting.yml':
      'adx_sitesettingid: api-enabled\nadx_name: Webapi/fx_widget/enabled\nadx_value: true',
    'portal/Webapi-fields.sitesetting.yml':
      'adx_sitesettingid: api-fields\nadx_name: Webapi/fx_widget/fields\nadx_value: fx_widgetid,fx_title,fx_note',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedPlugins</UniqueName></SolutionManifest></ImportExportXml>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    ...Object.fromEntries(
      pluginStepsXml.map((xml, index) => [`solution/SdkMessageProcessingSteps/${pluginId(index + 3)}.xml`, xml]),
    ),
  };
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  if (!simulator) {
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return { dir, portal, solution, app: null };
  }
  const app = await createSimulator({
    sourceDir: portal,
    solutionRoots: [solution],
    projectRoot: dir,
    ...(stateFile ? { stateFile: path.join(dir, 'state.json') } : {}),
    watch: false,
    initial: {
      version: 1,
      mappings: {
        fx_widget: {
          entitySet: 'fx_widgets',
          idColumn: 'fx_widgetid',
          fields: { fx_title: { type: 'string' }, fx_note: { type: 'string' } },
        },
      },
      tables: { fx_widget: [] },
      plugins: [],
      permissions: [
        { entity: 'fx_widget', scope: 'global', operations: ['read', 'create', 'update', 'delete'], roles: ['Editor'] },
      ],
      settings: { permissionMode: 'enforce' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identityScope: 'configured',
        identity: { id: 'editor', roles: ['Editor'] },
        live: {},
        endpoints: [],
      },
    },
  });
  // Runtimes a test adds with ownedFixture(t).add, such as one restarted from these sources, close before dir goes.
  ownedFixture(t).add(() => app.close());
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, portal, solution, app };
}

/** Exports `bytes` as the registered assembly's DLL, so its steps run them. */
export async function registerAssemblyFile(solution, bytes) {
  const folder = path.join(solution, 'PluginAssemblies/Invented.WidgetRules');
  const registration = path.join(folder, 'Invented.WidgetRules.xml');
  await fs.writeFile(path.join(folder, 'Invented.WidgetRules.dll'), bytes);
  await fs.writeFile(
    registration,
    (await fs.readFile(registration, 'utf8')).replace(
      '<PluginTypes>',
      '<FileName>/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.dll</FileName><PluginTypes>',
    ),
  );
}

/** Disables the fixture's exported steps from..to, so only the remaining registrations run. */
export async function disableSteps(solution, from, to) {
  for (let n = from; n <= to; n++) {
    const file = path.join(solution, 'SdkMessageProcessingSteps', pluginId(n) + '.xml');
    await fs.writeFile(
      file,
      (await fs.readFile(file, 'utf8')).replace('<StateCode>0</StateCode>', '<StateCode>1</StateCode>'),
    );
  }
}

/**
 * Compiles invented C# for Invented.WidgetRules.Validate, registers it for `steps` (default step 3) through an explicit pack and starts
 * a simulator over the fixture's sources; the runtime closes before the fixture directory is removed.
 */
export async function originalStepSimulator(t, fixture, initial, { source, evidence, grants = [], steps = [3] }) {
  const sdk = clrSdk(),
    sourceFile = path.join(fixture.dir, 'Original.cs'),
    assembly = path.join(fixture.dir, 'Invented.WidgetRules.dll'),
    pack = path.join(fixture.dir, 'original-step-pack.mjs'),
    user = '10000000-0000-0000-0000-000000000001';
  await fs.writeFile(sourceFile, source);
  compileClr(sourceFile, assembly, { references: [sdk, 'System.Runtime.Serialization.dll'] });
  const descriptor = {
    trust: 'execute-local-assembly',
    root: fixture.dir,
    assembly: path.basename(assembly),
    typeName: 'Invented.WidgetRules.Validate',
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    cacheRoot: path.join(fixture.dir, 'cache'),
    context: { initiatingUserId: user, organizationId: user, businessUnitId: user },
    serviceProfile: { userId: user, evidence, grants },
  };
  await fs.writeFile(
    pack,
    'export default {id:"invented-original-step",name:"Invented original step",description:"Owned original CLR step fixture",matches:()=>true,presets:()=>({}),pluginRuntimes:' +
      JSON.stringify(Object.fromEntries(steps.map((n) => [pluginId(n), descriptor]))) +
      '};',
  );
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    projectRoot: fixture.dir,
    initial,
    watch: false,
    dataPacks: [{ id: 'invented-original-step', module: pack }],
  });
  ownedFixture(t).add(() => app.close());
  return app;
}
