// @test-kind observation: expected values are mirage/lib/clr-sandbox-cultures.json, every culture's number and date formats as two runs of a capability probe plug-in registered in a Dataverse sandbox recorded them on 2026-11-28 (identical runs); the same assertions run against the .NET Framework host on Windows and the .NET host on macOS and Linux
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { prepareClrRuntime, closeClrHostPool } from '../lib/plugin-clr.mjs';
import { attachClrSteps } from './fixtures/plugin-pipeline.mjs';
import { clrToolchain } from '../lib/clr-toolchain.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';

const DOTNET = clrToolchain()?.kind === 'dotnet';
const id = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const table = JSON.parse(await fs.readFile(new URL('../lib/clr-sandbox-cultures.json', import.meta.url), 'utf8'));

// An invented plug-in that writes, for each culture its configuration names, every writable number and date format value
// of CultureInfo.GetCultureInfo and the date format values of new CultureInfo, to the file the created row names.
// Values are base64 of their UTF-8 text, lists joined with U+001F. C# 5: the .NET Framework compiler builds it on Windows.
const SOURCE = `using System;using System.Collections;using System.Collections.Generic;using System.Globalization;using System.IO;using System.Text;using Microsoft.Xrm.Sdk;namespace Invented {
public sealed class Cultures:IPlugin {readonly string names;public Cultures(string unsecure,string secure){names=unsecure;}
 public void Execute(IServiceProvider p){
  var c=(IPluginExecutionContext)p.GetService(typeof(IPluginExecutionContext));var target=(Entity)c.InputParameters["Target"];var lines=new StringBuilder();
  Write(lines,"en-US","current",CultureInfo.CurrentCulture,true);
  foreach(var name in names.Split(',')){
   CultureInfo found;try{found=CultureInfo.GetCultureInfo(name);}catch(CultureNotFoundException){lines.Append(name).Append(" missing\\n");continue;}
   lines.Append(name).Append(" name ").Append(found.Name).Append(' ').Append(found.Calendar.GetType().Name).Append('\\n');
   Write(lines,name,"get",found,true);Write(lines,name,"new",new CultureInfo(name),false);
  }
  File.WriteAllText((string)target["name"],lines.ToString(),new UTF8Encoding(false));
 }
 static void Write(StringBuilder lines,string name,string kind,CultureInfo culture,bool numbers){
  if(numbers)foreach(var p in typeof(NumberFormatInfo).GetProperties())if(p.CanWrite&&p.GetIndexParameters().Length==0)Line(lines,name,kind,"nf."+p.Name,p.GetValue(culture.NumberFormat,null));
  foreach(var p in typeof(DateTimeFormatInfo).GetProperties())if(p.CanWrite&&p.GetIndexParameters().Length==0&&p.Name!="Calendar")Line(lines,name,kind,"df."+p.Name,p.GetValue(culture.DateTimeFormat,null));
  foreach(var f in "dDtTy")Line(lines,name,kind,"all."+f,culture.DateTimeFormat.GetAllDateTimePatterns(f));
 }
 static void Line(StringBuilder lines,string name,string kind,string property,object value){
  string text;var list=value as IEnumerable;
  if(list!=null&&!(value is string)){var items=new List<string>();foreach(var item in list)items.Add(Convert.ToString(item,CultureInfo.InvariantCulture));text=string.Join(((char)31).ToString(),items.ToArray());}
  else text=Convert.ToString(value,CultureInfo.InvariantCulture);
  lines.Append(name).Append(' ').Append(kind).Append(' ').Append(property).Append(' ').Append(Convert.ToBase64String(Encoding.UTF8.GetBytes(text))).Append('\\n');
 }
}
// Writes the cultures the host has built so far, before and after it looks one up, then drops .NET's culture caches.
public sealed class Lazy:IPlugin {
 static string Built(){foreach(var assembly in AppDomain.CurrentDomain.GetAssemblies()){if(assembly.GetName().Name!="paqvilo-plugin-host")continue;foreach(var type in assembly.GetTypes()){var field=type.GetField("SandboxCultureNames",System.Reflection.BindingFlags.Static|System.Reflection.BindingFlags.NonPublic);if(field==null)continue;var names=new List<string>(((IDictionary<string,bool>)field.GetValue(null)).Keys);names.Sort(StringComparer.Ordinal);return string.Join(",",names.ToArray());}}return "no host";}
 public void Execute(IServiceProvider p){
  var c=(IPluginExecutionContext)p.GetService(typeof(IPluginExecutionContext));var target=(Entity)c.InputParameters["Target"];
  var before=Built();var polish=CultureInfo.GetCultureInfo("pl-PL");
  File.WriteAllText((string)target["name"],before+"\\n"+Built()+"\\n"+string.Join("|",polish.DateTimeFormat.GetAllDateTimePatterns('D'))+"\\n"+string.Join("|",CultureInfo.CurrentCulture.DateTimeFormat.GetAllDateTimePatterns('t'))+"\\n"+CultureInfo.GetCultureInfo("en-US").NumberFormat.CurrencyNegativePattern,new UTF8Encoding(false));
  CultureInfo.GetCultureInfo("en-US").ClearCachedData();
 }
}
// Invocations that start together after .NET's culture caches were dropped, as nested ones can: writes how often the
// host's record of its caches differs from the caches .NET uses.
public sealed class Together:IPlugin {
 public void Execute(IServiceProvider p){
  var c=(IPluginExecutionContext)p.GetService(typeof(IPluginExecutionContext));var target=(Entity)c.InputParameters["Target"];
  var flags=System.Reflection.BindingFlags.Static|System.Reflection.BindingFlags.NonPublic;Type host=null;
  foreach(var assembly in AppDomain.CurrentDomain.GetAssemblies())if(assembly.GetName().Name=="paqvilo-plugin-host")foreach(var type in assembly.GetTypes())if(type.GetField("SandboxCultureNames",flags)!=null)host=type;
  var place=(Action)Delegate.CreateDelegate(typeof(Action),host.GetMethod("InstallSandboxCultures",flags));var placed=(IDictionary)host.GetField("PlacedCaches",flags).GetValue(null);
  var caches=new Dictionary<string,System.Reflection.FieldInfo>();foreach(string name in placed.Keys)caches[name]=(name=="s_cachedCultures"?typeof(CultureInfo).Assembly.GetType("System.Globalization.CultureData"):typeof(CultureInfo)).GetField(name,flags);
  int differing=0;
  for(int round=0;round<300;round++){
   foreach(var cache in caches.Values)cache.SetValue(null,null);
   var gate=new System.Threading.Barrier(6);var threads=new List<System.Threading.Thread>();
   for(int n=0;n<6;n++)threads.Add(new System.Threading.Thread(()=>{gate.SignalAndWait();place();}));
   foreach(var thread in threads)thread.Start();foreach(var thread in threads)thread.Join();
   foreach(var cache in caches)if(cache.Value.GetValue(null)!=placed[cache.Key])differing++;
  }
  File.WriteAllText((string)target["name"],caches.Count+" caches, "+differing+" differing");
 }
}}`;

/** The table's values of one culture by property, and its default calendar. */
function sandbox(name) {
  const row = table.cultures[name];
  return {
    calendar: table.values[row[1]],
    values: Object.fromEntries(table.properties.map((property, i) => [property, table.values[row[i + 2]]])),
  };
}

/** A store whose widget creation runs the invented plug-in type. */
async function mount(t, type, { configuration, persistentHost = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paq-clr-cultures-'));
  ownedFixture(t).add(async () => {
    await closeClrHostPool();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const sdk = clrSdk(),
    source = path.join(root, 'Cultures.cs');
  await fs.writeFile(source, SOURCE);
  compileClr(source, path.join(root, 'Cultures.dll'), { references: [sdk] });
  const runtime = await prepareClrRuntime({
    trust: 'execute-local-assembly',
    root,
    assembly: 'Cultures.dll',
    typeName: 'Invented.' + type,
    unsecureConfiguration: configuration,
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    persistentHost,
    cacheRoot: path.join(root, 'cache'),
    serviceProfile: { userId: id(1), evidence: 'Invented culture backend', grants: [] },
    context: { initiatingUserId: id(1), organizationId: id(1), businessUnitId: id(1) },
  });
  const store = new DataStore({
    state: {
      mappings: {
        widget: {
          logicalName: 'widget',
          entitySet: 'widgets',
          idColumn: 'widgetid',
          fields: { name: { dataverseType: 'nvarchar', maxLength: 4000 } },
        },
      },
      tables: { widget: [] },
      settings: { permissionMode: 'permissive' },
    },
  });
  const mounted = await attachClrSteps(t, {
    store,
    steps: [
      {
        id: id(20),
        name: 'Invented culture step',
        entity: 'widget',
        message: 'Create',
        typeName: 'Invented.' + type,
        assemblyId: 'invented',
        enabled: true,
        stage: 20,
        rank: 1,
        mode: 0,
        supportedDeployment: 0,
        images: [],
        filteringAttributes: [],
        configuration,
      },
    ],
    runtime,
  });
  return { root, store, mounted };
}

test(
  'GetCultureInfo, the current culture and, under .NET, the date formats of new CultureInfo answer the sandbox culture data',
  { skip: CLR_SKIP },
  async (t) => {
    const names = Object.keys(table.cultures);
    const { root, store, mounted } = await mount(t, 'Cultures', { configuration: names.join(',') });
    const out = path.join(root, 'cultures.txt');
    await store.create('widget', { name: out }, { admin: true, systemUserId: id(1) });
    await mounted.backend.close();
    const local = {};
    for (const line of (await fs.readFile(out, 'utf8')).split('\n').filter(Boolean)) {
      const [name, kind, ...rest] = line.split(' ');
      const culture = (local[name] ??= { get: {}, new: {}, current: {} });
      if (kind === 'missing') culture.missing = true;
      else if (kind === 'name') [culture.name, culture.calendar] = rest;
      else culture[kind][rest[0]] = Buffer.from(rest[1], 'base64').toString('utf8');
    }
    // Every differing value of every culture, so a failure lists them all.
    const compared = [],
      differing = {};
    const compare = (label, actual, expected, prefixes) => {
      for (const [key, value] of Object.entries(expected))
        if (prefixes.some((prefix) => key.startsWith(prefix)) && actual[key] !== value)
          differing[`${label} ${key}`] = { local: actual[key], sandbox: value };
    };
    for (const name of names) {
      const culture = local[name];
      // A culture the local data lacks, or maps to another one, stays as the local data answers it.
      if (culture.missing || culture.name.toLowerCase() !== name.toLowerCase()) continue;
      const expected = sandbox(name);
      const dates = culture.calendar === expected.calendar;
      compare(`GetCultureInfo("${name}")`, culture.get, expected.values, dates ? ['nf.', 'df.', 'all.'] : ['nf.']);
      // The .NET Framework reads a new CultureInfo's date formats from Windows every time (user overrides).
      if (dates && DOTNET) compare(`new CultureInfo("${name}")`, culture.new, expected.values, ['df.', 'all.']);
      compared.push(name);
    }
    compare('the current culture', local['en-US'].current, sandbox('en-US').values, ['']);
    assert.deepEqual(differing, {});
    for (const name of ['en-US', 'fr-FR', 'de-DE', 'en-GB', 'ja-JP', 'uk-UA', 'ar-SA', 'hi-IN', 'zh-CN', 'zh-Hans-HK'])
      assert.ok(compared.includes(name), `${name} answers the sandbox data`);
  },
);

test(
  'the host builds a culture when it is first looked up, and the next execution answers the sandbox data after ClearCachedData',
  { skip: CLR_SKIP },
  async (t) => {
    const { root, store, mounted } = await mount(t, 'Lazy', { persistentHost: true });
    const executions = [];
    for (const name of ['first.txt', 'second.txt']) {
      const out = path.join(root, name);
      await store.create('widget', { name: out }, { admin: true, systemUserId: id(1) });
      executions.push((await fs.readFile(out, 'utf8')).split('\n'));
    }
    await mounted.backend.close();
    const patterns = (name, format) => sandbox(name).values['all.' + format].split('\u001f').join('|');
    const answers = [
      patterns('pl-PL', 'D'),
      patterns('en-US', 't'),
      sandbox('en-US').values['nf.CurrencyNegativePattern'],
    ];
    assert.deepEqual(executions, [
      ['en-US', 'en-US,pl-PL', ...answers],
      ['en-US,pl-PL', 'en-US,pl-PL', ...answers],
    ]);
  },
);

// @test-kind contract: the .NET host places its culture caches under a lock, as invocations of a pooled host run at the same time
test(
  'invocations that start together leave one set of culture caches in place',
  { skip: CLR_SKIP || (!DOTNET && 'the .NET Framework host keeps no record of its caches') },
  async (t) => {
    const { root, store, mounted } = await mount(t, 'Together');
    const out = path.join(root, 'together.txt');
    await store.create('widget', { name: out }, { admin: true, systemUserId: id(1) });
    await mounted.backend.close();
    assert.equal(await fs.readFile(out, 'utf8'), '3 caches, 0 differing');
  },
);
