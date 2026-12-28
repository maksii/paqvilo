// @test-kind contract: an exported file older than its registrations does not define the registered type; native would fail
// to load it (0x80040224), so the step is unsupported from the start with that reason instead of failing at its first run.
// Invented schema, assembly and identities only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { disableSteps, pluginFixture, pluginId } from './plugin-fixture.mjs';

const FOLDER = 'PluginAssemblies/Invented.WidgetRules';
const exportedAssemblyXml = `<PluginAssembly PluginAssemblyId="{${pluginId(1)}}"><Name>Invented.WidgetRules</Name><Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType><FileName>/${FOLDER}/Invented.WidgetRules.dll</FileName><PluginTypes><PluginType PluginTypeId="{${pluginId(2)}}"><TypeName>Invented.WidgetRules.Validate</TypeName></PluginType></PluginTypes></PluginAssembly>`;
// The registration names Invented.WidgetRules.Validate; the compiled file defines another type.
const renamedSource = `using System; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
  public sealed class RenamedValidate : IPlugin {
    public void Execute(IServiceProvider services) { }
  }
}`;

test(
  'a registered type the exported assembly file does not define is reported and unsupported',
  { skip: CLR_SKIP },
  async (t) => {
    const fixture = await pluginFixture(t);
    const initial = fixture.app.store.snapshot();
    await fixture.app.close();
    await disableSteps(fixture.solution, 4, 11);
    const folder = path.join(fixture.solution, FOLDER);
    await fs.writeFile(path.join(folder, 'Invented.WidgetRules.xml'), exportedAssemblyXml);
    const file = path.join(fixture.dir, 'Renamed.cs');
    await fs.writeFile(file, renamedSource);
    compileClr(file, path.join(folder, 'Invented.WidgetRules.dll'), {
      references: [clrSdk(), 'System.Runtime.Serialization.dll'],
    });
    const app = await createSimulator({
      sourceDir: fixture.portal,
      solutionRoots: [fixture.solution],
      initial,
      watch: false,
    });
    ownedFixture(t).add(() => app.close());

    const { diagnostics } = await (await fetch(app.url + '/__sim/api/diagnostics')).json();
    const note = diagnostics.find((item) => item.code === 'PLUGIN_TYPE_NOT_IN_ASSEMBLY');
    assert.ok(note, 'missing type diagnostic');
    assert.match(note.message, /Invented\.WidgetRules\.Validate is not defined in the exported assembly file/);
    const { items } = await (await fetch(app.url + '/__sim/api/operations')).json();
    const step = items.find((item) => item.kind === 'plugin-step' && item.id === note.stepId);
    assert.match(step.unsupported, /is not defined in the exported assembly file/);
    // The default clr choice refuses with that reason, as every unsupported clr step does (no load attempt).
    const refused = await fetch(app.url + '/_api/fx_widgets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
      body: JSON.stringify({ fx_title: 'Missing type' }),
    });
    assert.equal(refused.status, 501);
    assert.match(await refused.text(), /is not defined in the exported assembly file/);
  },
);
