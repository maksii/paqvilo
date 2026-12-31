// A portal simulator over an invented Solution whose one plug-in assembly is compiled from C#, with the local Dataverse
// API listening and one System Administrator application signed in.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { clrSdk, compileClr } from '../fixtures/clr-sdk.mjs';
import { clientCredentialsCall, clientCredentialsSoap } from './web-api.mjs';

export const clrId = (n) => `d5200000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NAME = 'Contoso.Plugins';

const assemblyXml = (types) =>
  `<PluginAssembly PluginAssemblyId="{${clrId(1)}}"><Name>${NAME}</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><FileName>/PluginAssemblies/${NAME}/${NAME}.dll</FileName><PluginTypes>${types
    .map(
      (type, index) =>
        `<PluginType PluginTypeId="{${clrId(10 + index)}}"><TypeName>${NAME}.${type}</TypeName></PluginType>`,
    )
    .join('')}</PluginTypes></PluginAssembly>`;

// The plug-in classes extend Step, which resolves the services every one of them needs.
const program = (source) => `using System; using System.Linq; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace ${NAME} {
  public abstract class Step : IPlugin {
    public void Execute(IServiceProvider services) {
      var ctx = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var factory = (IOrganizationServiceFactory)services.GetService(typeof(IOrganizationServiceFactory));
      Run(ctx, factory.CreateOrganizationService(ctx.UserId));
    }
    protected abstract void Run(IPluginExecutionContext ctx, IOrganizationService svc);
  }
${source}
}`;

/** One exported step: `type` is its class name; `message` is a message name or `{ id }`, a bare SdkMessageId. */
const stepXml = (types, { n, type, message = 'Create', entity, stage = 40, mode = 0, rank = 1, attributes = '' }) =>
  `<SdkMessageProcessingStep SdkMessageProcessingStepId="{${clrId(n)}}"><Name>${type} ${n}</Name><PluginTypeId>${clrId(10 + types.indexOf(type))}</PluginTypeId>${
    message.id ? `<SdkMessageId>{${message.id}}</SdkMessageId>` : `<SdkMessageName>${message}</SdkMessageName>`
  }${entity ? `<PrimaryEntity>${entity}</PrimaryEntity>` : ''}<Stage>${stage}</Stage><Rank>${rank}</Rank><Mode>${mode}</Mode><SupportedDeployment>0</SupportedDeployment><StateCode>0</StateCode><FilteringAttributes>${attributes}</FilteringAttributes></SdkMessageProcessingStep>`;

/**
 * Writes and compiles the project of clrSolution without starting it. Answers `{ dir, options }`: the simulator options of a
 * portal over it, for a test that starts it more than once or on another host. `references` are more assemblies to compile with.
 */
export async function clrProject(t, { source, types, steps, files = {}, references = [] }) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-clr-solution-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  const all = {
    'portal/website.yml': 'adx_websiteid: fixture\nadx_name: Invented plug-in site',
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/Home.webpage.copy.html': '<p>Invented plug-in site</p>',
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>ContosoPlugins</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    [`solution/PluginAssemblies/${NAME}/${NAME}.xml`]: assemblyXml(types),
    ...Object.fromEntries(
      steps.map((step) => [`solution/SdkMessageProcessingSteps/${clrId(step.n)}.xml`, stepXml(types, step)]),
    ),
    'Plugins.cs': program(source),
    ...files,
  };
  for (const [name, body] of Object.entries(all)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body);
  }
  compileClr(path.join(dir, 'Plugins.cs'), path.join(dir, 'solution/PluginAssemblies', NAME, `${NAME}.dll`), {
    references: [clrSdk(), 'System.Net.Http.dll', 'System.Runtime.Serialization.dll', ...references],
  });
  return {
    dir,
    options: {
      sourceDir: path.join(dir, 'portal'),
      solutionRoots: [path.join(dir, 'solution')],
      // The project folder: the uploaded assemblies run from its .paqvilo/plugin-assemblies, not from the checkout's.
      projectRoot: dir,
      stateFile: path.join(dir, 'state.json'),
      port: 0,
      watch: false,
      uploadedAssemblies: 'clr',
      dataverse: { enabled: true, port: 0, asyncStartDelayMs: 0 },
      ...(files['pack.mjs'] ? { dataPacks: [{ id: 'contoso-pack', module: path.join(dir, 'pack.mjs') }] } : {}),
    },
  };
}

/**
 * `source` is C# with one class per name in `types`, each extending Step and overriding Run(ctx, svc); `steps` register them
 * (stepXml above); `files` are more files by path relative to the fixture folder (`solution/...`, `portal/...`,
 * `pack.mjs`, a data pack when present); `options` add to the simulator options (a function gets the fixture folder).
 * Answers `{ app, dir, start, call, soap }`, where `call(method, suffix, body)` is a Web API request of the signed-in
 * application and `soap(action, envelope)` one to the Organization service; `start()` starts the same project again
 * after `app.close()`.
 */
export async function clrSolution(t, { options = {}, ...project }) {
  const { dir, options: defaults } = await clrProject(t, project);
  const start = async () => {
    const host = await createSimulator({ ...defaults, ...(typeof options === 'function' ? options(dir) : options) });
    ownedFixture(t).add(() => host.close());
    return host;
  };
  const app = await start();
  const appId = clrId(100);
  const created = await fetch(app.url + '/_sim/api/dataverse/applications', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ appId, displayName: 'Contoso caller', roles: ['System Administrator'] }),
  });
  if (created.status !== 201) throw new Error('Application not created: ' + (await created.text()));
  const { secret } = await created.json();
  const call = await clientCredentialsCall(app.dataverse, appId, secret);
  return { app, dir, start, call, soap: await clientCredentialsSoap(app.dataverse, appId, secret) };
}

/** A `pack.mjs` whose only preset, `contoso`, holds `body` (JSON data). */
export const presetPack = (body) =>
  `export default { id: 'contoso-pack', name: 'Contoso', description: 'Invented rows', matches: () => true,
  presets: () => ({ contoso: ${JSON.stringify({ name: 'Contoso', description: 'Invented rows', ...body })} }) };\n`;
