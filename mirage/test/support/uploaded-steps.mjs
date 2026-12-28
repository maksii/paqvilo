// Plug-in steps of an uploaded assembly beside one without content, on either runtime host.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { connectRuntime } from '../../testing/runtime.mjs';
import { buildAssembly } from '../clr-assembly-fixture.mjs';
import { disableSteps, pluginFixture, pluginId } from '../plugin-fixture.mjs';

const UPLOADED_TYPE = 'Invented.WidgetRules.Validate';
const PLAIN_TYPE = 'Invented.PlainRules.Check';
export const step = (n) => `plugin-step:${pluginId(n)}`;

// An assembly image that declares the type stands in for compiled bytes: no step runs in these tests.
const assemblyXml = (id, type, { file } = {}) => {
  const name = type.slice(0, type.lastIndexOf('.'));
  const content = file ? `<FileName>/PluginAssemblies/${name}/${name}.dll</FileName>` : '';
  return `<PluginAssembly PluginAssemblyId="{${pluginId(id)}}"><Name>${name}</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType>${content}<PluginTypes><PluginType PluginTypeId="{${pluginId(id + 1)}}"><TypeName>${type}</TypeName></PluginType></PluginTypes></PluginAssembly>`;
};

// Steps 3 to 9 run the uploaded assembly and step 10 is disabled; step 11 belongs to an assembly without content.
async function uploadedStepSources(t) {
  const fixture = await pluginFixture(t);
  const initial = fixture.app.store.snapshot();
  await fixture.app.close();
  const write = async (type, id, dll) => {
    const name = type.slice(0, type.lastIndexOf('.'));
    const folder = path.join(fixture.solution, 'PluginAssemblies', name);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, `${name}.xml`), assemblyXml(id, type, { file: dll }));
    if (dll) await fs.writeFile(path.join(folder, `${name}.dll`), dll);
  };
  await write(
    UPLOADED_TYPE,
    1,
    buildAssembly({
      name: 'Invented.WidgetRules',
      typeRefs: ['System.Object', 'Microsoft.Xrm.Sdk.IPlugin'],
      typeDefs: [{ full: UPLOADED_TYPE, base: 'System.Object', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] }],
    }),
  );
  await write(PLAIN_TYPE, 21);
  const plain = path.join(fixture.solution, 'SdkMessageProcessingSteps', `${pluginId(11)}.xml`);
  await fs.writeFile(plain, (await fs.readFile(plain, 'utf8')).replace(pluginId(2), pluginId(22)));
  await disableSteps(fixture.solution, 10, 10);
  return { ...fixture, initial };
}

async function started(t, options) {
  const sim = await createSimulator({ watch: false, ...options });
  ownedFixture(t).add(() => sim.close());
  return { sim, runtime: await connectRuntime({ origin: sim.url }) };
}

/** The steps in a Power Pages runtime: `{ dir, portal, solution, sim, runtime }`. */
export async function uploadedSteps(t, options = {}) {
  const { dir, portal, solution, initial } = await uploadedStepSources(t);
  const host = await started(t, {
    sourceDir: portal,
    solutionRoots: [solution],
    initial: { ...initial, ...options.state },
    ...options.simulator,
  });
  return { dir, portal, solution, ...host };
}

/** The same steps in a standalone Dataverse runtime. */
export async function standaloneUploadedSteps(t, options = {}) {
  const { dir, solution } = await uploadedStepSources(t);
  const host = await started(t, {
    port: 0,
    projectRoot: dir,
    solutionRoots: [solution],
    runtime: { kind: 'dataverse-api' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    simulation: { level: 'dry-run' },
    ...options,
  });
  return { dir, solution, ...host };
}
