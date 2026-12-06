// @test-kind compatibility: a .NET Framework plug-in (or a library it uses, such as a JSON serializer's .NET Framework build) that touches a code access security type, which mscorlib defines on the .NET Framework sandbox, runs on the modern .NET host, which takes those types from Microsoft's System.Security.Permissions package
// The plug-in is compiled against its own stand-in System.Security.Permissions.dll (the .NET Framework reference a
// library like that binds through mscorlib); only the plug-in is in the Solution export, so the host must supply the
// assembly. Invented schema, assembly and types only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { clrToolchain } from '../lib/clr-toolchain.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { disableSteps, pluginFixture, pluginId } from './plugin-fixture.mjs';

const NAME = 'Invented.WidgetRules';
const FOLDER = `PluginAssemblies/${NAME}`;
const SKIP =
  CLR_SKIP ||
  (clrToolchain()?.kind !== 'dotnet' && 'the .NET Framework host has the code access security types in mscorlib');
const registration = () =>
  `<PluginAssembly PluginAssemblyId="{${pluginId(1)}}"><Name>${NAME}</Name>` +
  `<Version>1.0.0.0</Version><IsolationMode>2</IsolationMode><SourceType>0</SourceType>` +
  `<FileName>/${FOLDER}/${NAME}.dll</FileName>` +
  `<PluginTypes><PluginType PluginTypeId="{${pluginId(2)}}"><TypeName>${NAME}.Validate</TypeName></PluginType></PluginTypes></PluginAssembly>`;

// The members the plug-in uses, with the shapes of the package's types (ReflectionPermissionFlag.MemberAccess = 2).
const STAND_IN = `namespace System.Security.Permissions {
  public enum ReflectionPermissionFlag { NoFlags = 0, MemberAccess = 2 }
  public sealed class ReflectionPermission {
    public ReflectionPermission(ReflectionPermissionFlag flag) { }
    public void Demand() { }
    public bool IsUnrestricted() { return true; }
  }
}`;
// A serializer's dynamic-code check: demand member access, as a .NET Framework library does before emitting IL.
const PLUGIN = `using System; using Microsoft.Xrm.Sdk; using System.Security.Permissions;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
  public sealed class Validate : IPlugin {
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var permission = new ReflectionPermission(ReflectionPermissionFlag.MemberAccess);
      permission.Demand();
      ((Entity)context.InputParameters["Target"])["fx_note"] = "demanded unrestricted=" + permission.IsUnrestricted();
    }
  }
}`;

test('a plug-in that demands a code access permission runs on the modern .NET host', { skip: SKIP }, async (t) => {
  const fixture = await pluginFixture(t),
    initial = fixture.app.store.snapshot();
  await fixture.app.close();
  await disableSteps(fixture.solution, 4, 11);
  const folder = path.join(fixture.solution, FOLDER),
    standIn = path.join(fixture.dir, 'stand-in', 'System.Security.Permissions.dll');
  await fs.mkdir(path.dirname(standIn));
  await fs.writeFile(path.join(folder, `${NAME}.xml`), registration());
  await fs.writeFile(path.join(fixture.dir, 'stand-in.cs'), STAND_IN);
  compileClr(path.join(fixture.dir, 'stand-in.cs'), standIn);
  await fs.writeFile(path.join(fixture.dir, 'plugin.cs'), PLUGIN);
  compileClr(path.join(fixture.dir, 'plugin.cs'), path.join(folder, `${NAME}.dll`), {
    references: [clrSdk(), standIn],
  });
  const app = await createSimulator({
    sourceDir: fixture.portal,
    solutionRoots: [fixture.solution],
    initial,
    watch: false,
  });
  ownedFixture(t).add(() => app.close());
  const response = await fetch(app.url + '/_api/fx_widgets', {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ fx_title: 'Permitted' }),
  });
  const { diagnostics } = await (await fetch(app.url + '/__sim/api/diagnostics')).json();
  assert.equal(
    response.status,
    204,
    (await response.clone().text()) +
      JSON.stringify(diagnostics.filter((note) => /^PLUGIN_(STEP|CLR)/.test(note.code))),
  );
  // The package's permission is not unrestricted: the stand-in (which answers true) was not loaded.
  assert.equal(app.store.snapshot().tables.fx_widget.at(-1).fx_note, 'demanded unrestricted=False');
});
