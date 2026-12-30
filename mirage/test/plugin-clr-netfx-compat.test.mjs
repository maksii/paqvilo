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

// An invented plug-in that writes what further .NET Framework calls answer, one line each, to the file the created row
// names: query strings, the ASP.NET cache, data protection and encodings.
const DETAILS = String.raw`using System;using System.Collections;using System.Collections.Generic;using System.IO;using System.Linq;using System.Security.Cryptography;using System.Text;using System.Web;using System.Web.Caching;using Microsoft.Xrm.Sdk;namespace Invented {
public sealed class Details:IPlugin {readonly StringBuilder lines=new StringBuilder();
 static string Codes(string text){return string.Join(".",text.Select(c=>((int)c).ToString("x")).ToArray());}
 void Line(string name,Func<object> call){string text;try{text=Convert.ToString(call(),System.Globalization.CultureInfo.InvariantCulture);}catch(Exception e){text=e.GetType().Name+" "+e.HResult.ToString("x8")+" "+e.Message;}lines.Append(name).Append(": ").Append(text.Replace("\r\n","|")).Append('\n');}
 public void Execute(IServiceProvider p){
  var c=(IPluginExecutionContext)p.GetService(typeof(IPluginExecutionContext));var target=(Entity)c.InputParameters["Target"];
  Line("query",()=>{var q=HttpUtility.ParseQueryString("a=1&b&=c");q["name"]="Zo\u00eb M\u00fcller";q["empty"]="";q.Add("a","2");return q.GetType().FullName+" "+q;});
  Line("query null",()=>HttpUtility.ParseQueryString(null));
  Line("path",()=>HttpUtility.UrlPathEncode("http://h\u00e9/a\u007f b?c d"));
  Line("query separator",()=>HttpUtility.ParseQueryString("&a=1")+" "+HttpUtility.ParseQueryString("&&a=1")+" "+HttpUtility.ParseQueryString("a=1&&b=2"));
  Line("invalid UTF-8",()=>Codes(HttpUtility.UrlDecode("%ED%A0%80 %E0%80 %F4%90%41"))+" "+Codes(HttpUtility.ParseQueryString("a=%ED%A0%80")["a"]));
  Line("entities",()=>Codes(HttpUtility.HtmlDecode("&#0; &#55357;"))+" "+Codes(HttpUtility.HtmlDecode("&#65535;&#128512;"))+" "+Codes(HttpUtility.HtmlEncode("\ud83d"))+" "+HttpUtility.HtmlEncode("\ud83d\ude00"));
  Line("status code",()=>string.Join(" ",new[]{new HttpException("m"),new HttpException(404,"m"),new HttpException(403,"m",7),new HttpException(402,"m",new Exception()),new HttpException(0,"m",new HttpException(409,"m")),new HttpException("m",new UnauthorizedAccessException())}.Select(e=>e.GetHttpCode()+"/"+e.ErrorCode.ToString("x")).ToArray()));
  Line("encode",()=>HttpUtility.UrlEncode("a b&c\u00e9")+" "+HttpUtility.HtmlEncode("<\u00e9>")+" "+HttpUtility.JavaScriptStringEncode("'<"));
  var cache=HttpRuntime.Cache;var never=Cache.NoAbsoluteExpiration;var fixedTime=Cache.NoSlidingExpiration;
  cache["details root"]=1;
  Line("shared dependency",()=>{var d=new CacheDependency(null,new[]{"details root"});cache.Insert("details 1",1,d);cache.Insert("details 2",2,d);return null;});
  Line("changed dependency",()=>{var d=new CacheDependency(null,new[]{"details root"});var before=d.HasChanged;cache["details root"]=2;return before+" "+d.HasChanged+" "+cache["details 1"];});
  Line("disposed dependency",()=>{var d=new CacheDependency(null,new[]{"details root"});var e=new CacheDependency(null,new[]{"details root"});d.Dispose();cache["details root"]=3;e.Dispose();return d.HasChanged+" "+e.HasChanged;});
  Line("priority",()=>{cache.Insert("details 3",1,null,never,fixedTime,(CacheItemPriority)0,null);return null;});
  Line("sliding",()=>{cache.Insert("details 3",1,null,never,TimeSpan.FromDays(366));return null;});
  CacheItemUpdateCallback update=(string key,CacheItemUpdateReason reason,out object value,out CacheDependency dependency,out DateTime absolute,out TimeSpan sliding)=>{value=null;dependency=null;absolute=never;sliding=fixedTime;};
  Line("update without expiration",()=>{cache.Insert("details 4",1,null,never,fixedTime,update);return null;});
  Line("update entry",()=>{cache.Insert("details 4",1,null,DateTime.UtcNow.AddHours(1),fixedTime,update);return string.Join(",",cache.Cast<DictionaryEntry>().Select(e=>(string)e.Key).Where(k=>k.Contains("details 4")).ToArray())+" "+(new Cache().Count==cache.Count);});
  Line("relative dependency",()=>new CacheDependency("relative.txt"));
  Line("missing folder",()=>{try{return new CacheDependency(Path.Combine(Path.GetTempPath(),"paqvilo-no-such-folder","file.txt"));}catch(HttpException e){return e.Message.Replace(Path.GetTempPath(),"");}});
  var user=DataProtectionScope.CurrentUser;var blob=ProtectedData.Protect(new byte[]{1,2,3},null,user);
  Line("entropy",()=>ProtectedData.Unprotect(blob,new byte[0],user).Length);
  Line("other entropy",()=>ProtectedData.Unprotect(blob,new byte[]{1},user).Length);
  Line("scope",()=>ProtectedData.Unprotect(ProtectedData.Protect(new byte[]{1},null,DataProtectionScope.LocalMachine),null,user).Length);
  Line("followed",()=>ProtectedData.Unprotect(blob.Concat(new byte[]{9}).ToArray(),null,user).Length);
  Line("empty blob",()=>ProtectedData.Unprotect(new byte[0],null,user).Length);
  Line("invalid blob",()=>ProtectedData.Unprotect(new byte[300],null,user).Length);
  Line("memory",()=>{var data=Enumerable.Range(0,32).Select(n=>(byte)n).ToArray();ProtectedMemory.Protect(data,MemoryProtectionScope.SameProcess);var changed=data[1]!=1||data[2]!=2||data[3]!=3;ProtectedMemory.Unprotect(data,MemoryProtectionScope.SameProcess);return changed+" "+data.Select((b,n)=>b==n).All(same=>same);});
  Line("memory length",()=>{ProtectedMemory.Protect(new byte[15],MemoryProtectionScope.SameProcess);return null;});
  Line("signed xml",()=>new System.Security.Cryptography.Xml.SignedXml().GetType().Name+" "+new System.Security.Cryptography.Pkcs.ContentInfo(new byte[]{1}).Content.Length);
  Line("encodings",()=>Encoding.GetEncoding(0).CodePage+" "+Encoding.GetEncodings().Single(e=>e.CodePage==57002).GetEncoding().WebName);
  File.WriteAllText((string)target["name"],lines.ToString(),new UTF8Encoding(false));
}}}`;

async function compatRuntime(t, { dependency, code = SOURCE, typeName = 'Invented.Compat' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paq-clr-compat-'));
  ownedFixture(t).add(async () => {
    await closeClrHostPool();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const sdk = clrSdk(),
    source = path.join(root, 'Compat.cs'),
    assembly = path.join(root, 'Compat.dll');
  await fs.writeFile(source, code);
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
  // An invented assembly of each name: the host never binds it.
  const dependencies = dependency ? ['System.Web.Extensions', 'System.CodeDom', 'System.Text.Json'] : [];
  for (const name of dependencies) {
    const file = path.join(root, name + '.cs');
    await fs.writeFile(file, '[assembly: System.Reflection.AssemblyVersion("99.0.0.0")]');
    compileClr(file, path.join(root, name + '.dll'));
  }
  return prepareClrRuntime({
    trust: 'execute-local-assembly',
    root,
    assembly: 'Compat.dll',
    dependencies: dependencies.map((name) => name + '.dll'),
    typeName,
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

test(
  'query strings, the ASP.NET cache, data protection and encodings answer as on the .NET Framework',
  { skip: CLR_SKIP },
  async (t) => {
    const runtime = await compatRuntime(t, { code: DETAILS, typeName: 'Invented.Details' });
    const store = fixture();
    const mounted = await attachClrSteps(t, { store, steps: [{ ...step, typeName: 'Invented.Details' }], runtime });
    const out = path.join(path.dirname(path.dirname(runtime.directory)), 'details.txt');
    await store.create('widget', { name: out }, { admin: true, systemUserId: id(1) });
    await mounted.backend.close();
    // Microsoft's modern Windows package omits the trailing CRLF in DPAPI exception messages.
    const ending = DOTNET && process.platform === 'win32' ? '' : '|';
    assert.deepEqual((await fs.readFile(out, 'utf8')).trim().split('\n'), [
      'query: System.Web.HttpValueCollection a=1&a=2&b&=c&name=Zo%u00eb+M%u00fcller&empty=',
      'query null: ArgumentNullException 80004003 Value cannot be null.|Parameter name: query',
      'path: http://h%c3%a9/a%7f%20b?c d',
      'query separator: a=1 &&a=1 a=1&&b=2',
      'invalid UTF-8: fffd.fffd.20.fffd.20.fffd.41 fffd.fffd',
      'entities: 0.20.26.23.35.35.33.35.37.3b ffff.d83d.de00 fffd &#128512;',
      'status code: 500/80004005 404/80004005 403/7 402/80004005 409/80004005 401/80004005',
      'encode: a+b%26c%c3%a9 &lt;&#233;&gt; \\u0027\\u003c',
      'shared dependency: InvalidOperationException 80131509 An attempt was made to reference a CacheDependency object from more than one Cache entry.',
      'changed dependency: False True ',
      'disposed dependency: False True',
      'priority: ArgumentOutOfRangeException 80131502 Specified argument was out of the range of valid values.|Parameter name: priority',
      'sliding: ArgumentOutOfRangeException 80131502 Specified argument was out of the range of valid values.|Parameter name: slidingExpiration',
      'update without expiration: ArgumentException 80070057 One of the following parameters must be specified: dependencies, absoluteExpiration, slidingExpiration.',
      'update entry: details 4 True',
      'relative dependency: ArgumentException 80070057 Absolute path information is required.',
      "missing folder: Directory 'paqvilo-no-such-folder' does not exist. Failed to start monitoring file changes.",
      'entropy: 3',
      'other entropy: CryptographicException 8007000d The data is invalid.' + ending,
      'scope: 1',
      'followed: 3',
      'empty blob: CryptographicException 80070057 The parameter is incorrect.' + ending,
      'invalid blob: CryptographicException 8007000d The data is invalid.' + ending,
      'memory: True True',
      'memory length: CryptographicException 80131430 The length of the data should be a multiple of 16 bytes.',
      'signed xml: SignedXml 1',
      'encodings: 1252 x-iscii-de',
    ]);
  },
);

// @test-kind contract: an assembly the .NET host toolchain supplies is bound from the toolchain, not from the plug-in's dependencies, whose .NET Framework build only forwards to assemblies modern .NET lacks (Paqvilo's runtime file rules)
test(
  'the .NET host runs a plug-in that ships an assembly the host supplies, and prefers shared framework assemblies to its other dependencies',
  { skip: CLR_SKIP || (!DOTNET && 'the .NET Framework host places no assemblies of its own') },
  async (t) => {
    const runtime = await compatRuntime(t, { dependency: true });
    for (const name of ['System.Web.Extensions.dll', 'System.CodeDom.dll'])
      assert.deepEqual(
        runtime.files.filter((file) => path.basename(file.path) === name).map((file) => file.toolchain),
        [true],
        name + " is the host toolchain's",
      );
    const manifest = JSON.parse(
      await fs.readFile(runtime.files.find((file) => file.path.endsWith('.deps.json')).path, 'utf8'),
    );
    const assets = Object.values(Object.values(manifest.targets)[0])[0].runtime;
    // A version would place the plug-in's copy above an older one of the shared framework.
    assert.deepEqual(assets['System.Text.Json.dll'], {});
    const store = fixture();
    const mounted = await attachClrSteps(t, { store, steps: [step], runtime });
    await store.create('widget', { name: 'Invented' }, { admin: true, systemUserId: id(1) });
    assert.equal(store.tableRows('widget')[0].web, 'web cached|True|True|utf-7');
    await mounted.backend.close();
  },
);
