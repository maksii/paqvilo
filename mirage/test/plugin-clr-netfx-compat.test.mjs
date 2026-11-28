// @test-kind observation: expected values are the .NET Framework results recorded in mirage/test/parity/cases/netfx-json (JavaScriptSerializer) and by two runs of a capability probe plug-in registered in a Dataverse sandbox on 2026-11-28 (System.Web cache and context, code pages 1252 and UTF-7, empty AppSettings, MemoryCache, WCF bindings, en-US number and date formats, SystemDefault TLS, SqlConnectionStringBuilder, CodeDomProvider); on Windows the same assertions run against the .NET Framework host itself
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { prepareClrRuntime, closeClrHostPool } from '../lib/plugin-clr.mjs';
import { clrToolchain } from '../lib/clr-toolchain.mjs';
import { dotnetBuildInputs } from '../lib/clr-dotnet.mjs';
import { buildClrCompatAssemblies } from '../lib/clr-compat.mjs';
import { attachClrSteps } from './fixtures/plugin-pipeline.mjs';
import { CLR_SKIP, clrSdk, compileClr, retypeClrRuntime } from './fixtures/clr-sdk.mjs';

const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOTNET = clrToolchain()?.kind === 'dotnet';
const RESULTS = [
  'serialized',
  'deserialized',
  'config',
  'cache',
  'encoding',
  'binding',
  'http',
  'web',
  'binary',
  'protected',
  'formats',
  'tls',
  'data',
];

// An invented plug-in that calls the .NET Framework APIs modern .NET does not ship by itself. C# 5: the .NET Framework
// compiler builds it on Windows.
const SOURCE = `using System;using System.Collections;using System.Collections.Generic;using Microsoft.Xrm.Sdk;namespace Invented {
[System.ServiceModel.ServiceContract] public interface IEcho {[System.ServiceModel.OperationContract] string Echo(string text);}
public sealed class Compat:IPlugin {public void Execute(IServiceProvider p){
 var c=(IPluginExecutionContext)p.GetService(typeof(IPluginExecutionContext));var target=(Entity)c.InputParameters["Target"];
 var json=new System.Web.Script.Serialization.JavaScriptSerializer();
 var bag=new Dictionary<string,object>();bag["name"]="<b>";bag["when"]=new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc);bag["amount"]=1.50m;bag["ratio"]=1.0/3;
 target["serialized"]=json.Serialize(bag);
 var read=json.Deserialize<Dictionary<string,object>>("{\\"items\\":[1,2.5,\\"x\\"],\\"when\\":\\"\\\\/Date(86400000)\\\\/\\"}");
 var items=(ArrayList)read["items"];
 target["deserialized"]=items.Count+"|"+items[1].GetType().Name+"|"+((DateTime)read["when"]).ToString("o");
 target["config"]=System.Configuration.ConfigurationManager.AppSettings.Count.ToString();
 System.Runtime.Caching.MemoryCache.Default.Set("invented","cached",DateTimeOffset.UtcNow.AddMinutes(1));
 target["cache"]=(string)System.Runtime.Caching.MemoryCache.Default.Get("invented");
 target["encoding"]=System.Text.Encoding.GetEncoding(1252).GetBytes("\\u00e9")[0]+"|"+System.Text.Encoding.GetEncoding("iso-8859-1").WebName;
 var factory=new System.ServiceModel.ChannelFactory<IEcho>(new System.ServiceModel.BasicHttpBinding(System.ServiceModel.BasicHttpSecurityMode.Transport),new System.ServiceModel.EndpointAddress("https://service.invalid/echo"));
 target["binding"]=factory.Endpoint.Binding.Name+"|"+factory.Endpoint.Address.Uri.Host;
 target["http"]=System.Web.HttpUtility.UrlEncode("a b&c");
 System.Web.HttpRuntime.Cache.Insert("invented","web cached");
 target["web"]=(string)System.Web.HttpRuntime.Cache["invented"]+"|"+(System.Web.HttpContext.Current==null)+"|"+(System.Web.HttpRuntime.AppDomainAppId==null)+"|"+System.Text.Encoding.GetEncoding("utf-7").WebName;
 var formatter=new System.Runtime.Serialization.Formatters.Binary.BinaryFormatter();var stream=new System.IO.MemoryStream();formatter.Serialize(stream,new List<int>{1,2,3});stream.Position=0;
 target["binary"]=((List<int>)formatter.Deserialize(stream)).Count.ToString();
 var secret=System.Security.Cryptography.ProtectedData.Protect(new byte[]{1,2,3},new byte[]{9},System.Security.Cryptography.DataProtectionScope.CurrentUser);
 target["protected"]=string.Join(",",System.Security.Cryptography.ProtectedData.Unprotect(secret,new byte[]{9},System.Security.Cryptography.DataProtectionScope.CurrentUser));
 var us=System.Globalization.CultureInfo.GetCultureInfo("en-US");
 target["formats"]=(-1234.5m).ToString("C")+"|"+1234.5m.ToString("N")+"|"+0.125m.ToString("P")+"|"+string.Join(";",System.Globalization.CultureInfo.CurrentCulture.DateTimeFormat.GetAllDateTimePatterns('t'))+"|"+us.NumberFormat.NumberDecimalDigits+"|"+us.NumberFormat.CurrencyNegativePattern+"|"+new DateTime(2026,1,2,15,4,5).ToString("f");
 target["tls"]=System.Net.ServicePointManager.SecurityProtocol.ToString();
 target["data"]=new System.Data.SqlClient.SqlConnectionStringBuilder("Server=x;Database=y").InitialCatalog+"|"+System.CodeDom.Compiler.CodeDomProvider.CreateProvider("CSharp").FileExtension;
}}}`;

async function compatRuntime(t, { dependency } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paq-clr-compat-'));
  ownedFixture(t).add(async () => {
    await closeClrHostPool();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const sdk = clrSdk(),
    source = path.join(root, 'Compat.cs'),
    assembly = path.join(root, 'Compat.dll');
  await fs.writeFile(source, SOURCE);
  // Under .NET the plug-in compiles against the compatible System.Web.Extensions; on Windows against the .NET Framework's.
  const toolchain = clrToolchain();
  const compat = DOTNET
    ? buildClrCompatAssemblies(toolchain, dotnetBuildInputs(toolchain), {
        into: await fs.mkdtemp(path.join(root, 'compat-')),
      })
        // The package's ProtectedData reference has the same API; the compatible copy is bound at run time.
        .filter((file) => file.name !== 'System.Security.Cryptography.ProtectedData')
        .map((file) => file.path)
    : ['System.Web.Extensions.dll'];
  compileClr(source, assembly, {
    references: [
      sdk,
      ...compat,
      'System.Web.dll',
      'System.Configuration.dll',
      'System.Runtime.Caching.dll',
      'System.ServiceModel.dll',
      'System.Security.dll',
    ],
  });
  if (dependency) await fs.copyFile(compat[0], path.join(root, path.basename(compat[0])));
  return prepareClrRuntime({
    trust: 'execute-local-assembly',
    root,
    assembly: 'Compat.dll',
    ...(dependency ? { dependencies: [path.basename(compat[0])] } : {}),
    typeName: 'Invented.Compat',
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    cacheRoot: path.join(root, 'cache'),
    serviceProfile: { userId: id(1), evidence: 'Invented compatibility backend', grants: [] },
    context: { initiatingUserId: id(1), organizationId: id(1), businessUnitId: id(1) },
  });
}

function fixture() {
  const fields = Object.fromEntries(
    ['name', ...RESULTS].map((field) => [field, { dataverseType: 'nvarchar', maxLength: 4000 }]),
  );
  return new DataStore({
    state: {
      mappings: { widget: { logicalName: 'widget', entitySet: 'widgets', idColumn: 'widgetid', fields } },
      tables: { widget: [] },
      settings: { permissionMode: 'permissive' },
    },
  });
}

const step = {
  id: id(20),
  name: 'Invented compatibility step',
  entity: 'widget',
  message: 'Create',
  typeName: 'Invented.Compat',
  assemblyId: 'invented',
  enabled: true,
  stage: 20,
  rank: 1,
  mode: 0,
  supportedDeployment: 0,
  images: [],
  filteringAttributes: [],
};

test(
  'an original .NET Framework plug-in uses JavaScriptSerializer, ConfigurationManager, MemoryCache, code page 1252 and WCF bindings as on the .NET Framework',
  { skip: CLR_SKIP },
  async (t) => {
    const runtime = await compatRuntime(t);
    const compat = runtime.files.filter((file) => path.basename(file.path) === 'System.Web.Extensions.dll');
    if (DOTNET)
      assert.deepEqual(
        compat.map((file) => file.toolchain),
        [true],
        "the compatible assembly is the host toolchain's",
      );
    else assert.deepEqual(compat, [], 'the .NET Framework host binds its own System.Web.Extensions');
    if (DOTNET) {
      const manifest = JSON.parse(
        await fs.readFile(runtime.files.find((file) => file.path.endsWith('.deps.json')).path, 'utf8'),
      );
      const assets = Object.values(Object.values(manifest.targets)[0])[0].runtime;
      // Above the shared framework's System.Web facade (4.0.0.0) and Formatters stub (8.1.0.0), so these copies are bound.
      assert.deepEqual(assets['System.Web.dll'], { assemblyVersion: '4.0.0.1' });
      assert.deepEqual(assets['System.Runtime.Serialization.Formatters.dll'], { assemblyVersion: '10.0.0.0' });
      assert.ok(assets['paqvilo-plugin-host.exe'], 'the host is listed');
      assert.equal(
        assets['Compat.dll'],
        undefined,
        'the plug-in is loaded by path only, as Dataverse loads it from bytes',
      );
    }
    for (const persistentHost of [false, true]) {
      const store = fixture();
      const mounted = await attachClrSteps(t, {
        store,
        steps: [step],
        runtime: retypeClrRuntime(runtime, { persistentHost }),
      });
      await store.create('widget', { name: 'Invented' }, { admin: true, systemUserId: id(1) });
      const [row] = store.tableRows('widget');
      const label = persistentHost ? 'pooled' : 'isolated';
      assert.deepEqual(
        Object.fromEntries(RESULTS.map((field) => [field, row[field]])),
        {
          serialized: '{"name":"\\u003cb\\u003e","when":"\\/Date(0)\\/","amount":1.50,"ratio":0.33333333333333331}',
          deserialized: '3|Decimal|1970-01-02T00:00:00.0000000Z',
          config: '0',
          cache: 'cached',
          encoding: '233|iso-8859-1',
          binding: 'BasicHttpBinding|service.invalid',
          http: 'a+b%26c',
          web: 'web cached|True|True|utf-7',
          binary: '3',
          protected: '1,2,3',
          formats: '($1,234.50)|1,234.50|12.50%|h:mm tt;hh:mm tt;H:mm;HH:mm|2|0|Friday, January 2, 2026 3:04 PM',
          tls: 'SystemDefault',
          data: 'y|cs',
        },
        label,
      );
      await mounted.backend.close();
    }
  },
);

// @test-kind contract: the compatible assemblies are the host toolchain's; a plug-in dependency is never replaced by one (Paqvilo's runtime file rules)
test(
  'a plug-in dependency named like a compatible assembly is refused instead of replaced on the .NET host',
  { skip: CLR_SKIP || (!DOTNET && 'the .NET Framework host places no compatible assembly') },
  async (t) => {
    await assert.rejects(compatRuntime(t, { dependency: true }), /CLR dependency filenames must be unique/);
  },
);
