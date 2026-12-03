// @test-kind security: the key of the .NET host's ProtectedData is private to its user, complete before any host can read it, and refused when another user owns it, can open it or could have placed it
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildClrCompatAssemblies } from '../lib/clr-compat.mjs';
import { dotnetBuildInputs } from '../lib/clr-dotnet.mjs';
import { clrToolchain } from '../lib/clr-toolchain.mjs';
import { CLR_SKIP, compileClr, hostCommand } from './fixtures/clr-sdk.mjs';

const SKIP = CLR_SKIP || (process.platform === 'win32' && 'the .NET Framework host uses DPAPI');
// hang guard only: a blocked synchronous child cannot be ended by the test runner
const CLI_HANG_GUARD_MS = 170_000;

// Each "host" is a load context with its own copy of the assembly, so its static state is its own, as in a process. They
// protect data at the same moment, and then every host must read what every other one wrote. Several hosts do so again
// without a key, now that their code is compiled and they meet closely. Without hosts the program writes the user's data
// folder.
const SOURCE = `using System;using System.Collections.Generic;using System.IO;using System.Linq;using System.Reflection;using System.Runtime.Loader;using System.Threading;
public static class Hosts{
 static object Call(Type type,string method,byte[] data){var scope=type.Assembly.GetType("System.Security.Cryptography.DataProtectionScope");try{return type.GetMethod(method).Invoke(null,new object[]{data,null,Enum.ToObject(scope,0)});}catch(TargetInvocationException e){return e.InnerException.GetType().Name+": "+e.InnerException.Message;}}
 static Type Host(string file){return new AssemblyLoadContext(null).LoadFromAssemblyPath(file).GetType("System.Security.Cryptography.ProtectedData");}
 public static void Main(string[] args){
  int count=int.Parse(args[1]);var answers=new HashSet<string>();
  var data=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData,Environment.SpecialFolderOption.DoNotVerify);
  if(count==0){Console.WriteLine(data);return;}
  var hosts=Enumerable.Range(0,count).Select(n=>Host(args[0])).ToArray();var written=new object[count];var gate=new Barrier(count);
  for(int round=0;round<(count>1?300:1);round++){
  if(round>0)Directory.Delete(Path.Combine(data,"paqvilo"),true);
  var threads=Enumerable.Range(0,count).Select(n=>new Thread(()=>{gate.SignalAndWait();written[n]=Call(hosts[n],"Protect",new byte[]{1,2,3});})).ToArray();
  foreach(var thread in threads)thread.Start();foreach(var thread in threads)thread.Join();
  foreach(var value in written)foreach(var host in hosts){var read=value is byte[]?Call(host,"Unprotect",(byte[])value):value;answers.Add(read is byte[]?string.Join(",",(byte[])read):(string)read);}
  }
  foreach(var answer in answers)Console.WriteLine(answer.Replace("\\r\\n",""));
 }
}`;

async function prepare(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paq-clr-protecteddata-')));
  ownedFixture(t).add(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const into = path.join(root, 'compat'),
    source = path.join(root, 'Hosts.cs'),
    executable = path.join(root, 'Hosts.exe');
  await fs.mkdir(into);
  const toolchain = clrToolchain();
  const assembly = buildClrCompatAssemblies(toolchain, dotnetBuildInputs(toolchain), { into }).find(
    (file) => file.name === 'System.Security.Cryptography.ProtectedData',
  ).path;
  await fs.writeFile(source, SOURCE);
  compileClr(source, executable, { target: 'exe' });
  /** What the hosts of the user with this home folder answer, each different answer once. */
  const run = (home, hosts = 1) => {
    const result = spawnSync(...hostCommand(executable, [assembly, String(hosts)]), {
      encoding: 'utf8',
      timeout: CLI_HANG_GUARD_MS,
      // The data folder is XDG_DATA_HOME on Linux and is under CFFIXED_USER_HOME on macOS.
      env: { ...process.env, XDG_DATA_HOME: home, CFFIXED_USER_HOME: home },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n');
  };
  /** A new home folder, and the folder its key is in. */
  const user = async (name) => {
    const home = path.join(root, name);
    await fs.mkdir(home);
    let data = run(home, 0)[0];
    // macOS leaves the /private before /var out.
    if (home.startsWith('/private/') && !data.startsWith('/private/')) data = '/private' + data;
    assert.ok(!path.relative(home, data).startsWith('..'), `the test never uses the key of the real user (${data})`);
    return { home, folder: path.join(data, 'paqvilo', 'protecteddata') };
  };
  return { run, user };
}
const mode = async (file) => ((await fs.lstat(file)).mode & 0o777).toString(8);

test('hosts that start together share one complete key that only their user can open', { skip: SKIP }, async (t) => {
  const { run, user } = await prepare(t);
  const { home, folder } = await user('together'),
    key = path.join(folder, 'key');
  assert.deepEqual(run(home, 12), ['1,2,3']);
  assert.deepEqual(await fs.readdir(path.dirname(folder)), ['protecteddata'], 'no unused draft is left');
  assert.deepEqual([await mode(folder), await mode(key)], ['700', '600']);
  assert.equal((await fs.stat(key)).size, 64);
});

test(
  'the key draft a killed host left is removed, and one a host may be writing is kept',
  { skip: SKIP },
  async (t) => {
    const { run, user } = await prepare(t);
    const { home, folder } = await user('drafts');
    const draft = async (digit, hours) => {
      const left = folder + '-' + digit.repeat(32);
      await fs.mkdir(left, { recursive: true });
      await fs.writeFile(path.join(left, 'key'), 'invented');
      const time = new Date(Date.now() - hours * 3_600_000);
      await fs.utimes(left, time, time);
    };
    const left = () => fs.readdir(path.dirname(folder)).then((names) => names.sort());
    await draft('a', 2);
    await draft('b', 0);
    assert.deepEqual(run(home), ['1,2,3']);
    assert.deepEqual(await left(), ['protecteddata', 'protecteddata-' + 'b'.repeat(32)]);
    await draft('c', 2);
    assert.deepEqual(run(home), ['1,2,3'], 'a host that finds the key removes drafts too');
    assert.deepEqual(await left(), ['protecteddata', 'protecteddata-' + 'b'.repeat(32)]);
  },
);

test(
  "a key that is incomplete, shared with others or not the user's is refused and kept",
  { skip: SKIP },
  async (t) => {
    const { run, user } = await prepare(t);
    const cases = {
      'incomplete key': [(folder, key) => fs.truncate(key, 10), /key is not a complete key\./],
      'empty key': [(folder, key) => fs.truncate(key, 0), /key is not a complete key\./],
      'readable key': [(folder, key) => fs.chmod(key, 0o644), /key is not a private file of this user\./],
      'open folder': [(folder) => fs.chmod(folder, 0o770), /protecteddata is not a private folder of this user\./],
      'linked folder': [
        async (folder) => {
          await fs.rename(folder, folder + '-elsewhere');
          await fs.symlink(folder + '-elsewhere', folder);
        },
        /protecteddata is not a private folder of this user\./,
      ],
      'linked key': [
        async (folder, key) => {
          await fs.rename(key, key + '-elsewhere');
          await fs.symlink(key + '-elsewhere', key);
        },
        /key is not a private file of this user\./,
      ],
    };
    // Only root can give a file to another user.
    if (process.getuid?.() === 0) {
      cases["another user's key"] = [
        (folder, key) => fs.chown(key, 65534, 65534),
        /key is not a private file of this user\./,
      ];
      cases["another user's folder"] = [
        (folder) => fs.chown(folder, 65534, 65534),
        /protecteddata is not a private folder of this user\./,
      ];
    }
    for (const [name, [change, reason]] of Object.entries(cases))
      await t.test(name, async () => {
        const { home, folder } = await user(name.replace(/\W/g, '-')),
          key = path.join(folder, 'key');
        assert.deepEqual(run(home), ['1,2,3']);
        await change(folder, key);
        const before = await fs.readFile(key);
        const answers = run(home);
        assert.equal(answers.length, 1);
        assert.match(answers[0], /^CryptographicException: ProtectedData cannot use its key folder /);
        assert.match(answers[0], reason);
        assert.deepEqual(await fs.readFile(key), before, 'the key is not replaced: data it protected stays readable');
      });
  },
);
