// @test-kind compatibility: a Framework plug-in runs synchronously on Windows with the optional .NET host and stays in UTC across pooled calls.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { DOTNET_MIN_MAJOR } from '../lib/clr-toolchain.mjs';
import { createSimulator } from '../server.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const source = `using System;
using System.Security.Cryptography;
using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace Invented.WidgetRules {
  public sealed class Validate : IPlugin {
    static int calls;
    public void Execute(IServiceProvider services) {
      if (typeof(ProtectedData).Assembly.GetName().GetPublicKeyToken().Length == 0)
        throw new InvalidOperationException("Expected the Windows ProtectedData package.");
      var data = ProtectedData.Protect(new byte[]{42}, null, DataProtectionScope.CurrentUser);
      if (ProtectedData.Unprotect(data, null, DataProtectionScope.CurrentUser)[0] != 42)
        throw new InvalidOperationException("DPAPI round trip failed.");
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      var target = (Entity)context.InputParameters["Target"];
      target["fx_title"] = target["fx_title"] + "-" + (++calls);
      target["fx_note"] = Environment.Version.Major + "|" + TimeZoneInfo.Local.Id + "|" +
        DateTimeOffset.Now.Offset.TotalMinutes + "|" + DateTime.UtcNow.ToLocalTime().Kind;
      TimeZoneInfo.ClearCachedData();
    }
  }
}`;

test(
  'Windows runs a synchronous Framework plug-in on .NET and restores UTC after a cache clear',
  {
    skip: process.platform !== 'win32' && 'requires the Windows .NET Framework compiler',
  },
  async (t) => {
    for (const key of ['PAQVILO_CLR_RUNTIME', 'PAQVILO_XRM_SDK']) {
      const previous = process.env[key];
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    // The fixture selects its compiler on import. Build the original DLL with the Windows default.
    delete process.env.PAQVILO_CLR_RUNTIME;
    const { CLR_FRAMEWORK, clrSdk, compileClr } = await import('./fixtures/clr-sdk.mjs');
    const { disableSteps, pluginFixture, registerAssemblyFile } = await import('./plugin-fixture.mjs');
    assert.equal(CLR_FRAMEWORK, true);
    const { app, dir, portal, solution } = await pluginFixture(t);
    const initial = app.store.snapshot();
    await app.close();
    await disableSteps(solution, 4, 11);
    const file = path.join(dir, 'Validate.cs');
    await fs.writeFile(file, source);
    const dll = compileClr(file, path.join(dir, 'Invented.WidgetRules.dll'), {
      references: [clrSdk(), 'System.Security.dll'],
    });
    await registerAssemblyFile(solution, await fs.readFile(dll));

    process.env.PAQVILO_CLR_RUNTIME = 'dotnet';
    process.env.PAQVILO_XRM_SDK = clrSdk();
    const sim = await createSimulator({
      sourceDir: portal,
      solutionRoots: [solution],
      projectRoot: dir,
      initial,
      watch: false,
      uploadedAssemblies: 'clr',
    });
    ownedFixture(t).add(() => sim.close());
    for (const call of [1, 2]) {
      const response = await fetch(sim.url + '/_api/fx_widgets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: sim.csrf },
        body: JSON.stringify({ fx_title: 'widget' }),
      });
      assert.equal(response.status, 204, await response.text());
      const { fx_title, fx_note } = sim.store.tableRows('fx_widget').at(-1);
      assert.equal(fx_title, 'widget-' + call);
      const [major, ...clock] = fx_note.split('|');
      assert.ok(Number(major) >= DOTNET_MIN_MAJOR, fx_note);
      assert.deepEqual(clock, ['UTC', '0', 'Local']);
      t.diagnostic(`Call ${call} ran on .NET ${major} in ${clock[0]}`);
    }
  },
);
