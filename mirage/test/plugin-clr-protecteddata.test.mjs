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

const SKIP =
  CLR_SKIP ||
  (process.platform !== 'linux' &&
    'only Linux lets a test choose the folder of the user (XDG_DATA_HOME) the key is in');
// hang guard only: a blocked synchronous child cannot be ended by the test runner
const CLI_HANG_GUARD_MS = 170_000;

// Each "host" is a load context with its own copy of the assembly, so its static state is its own, as in a process. They
// protect data at the same moment in a new data folder per round; then every host must read what every other one wrote.
const SOURCE = `using System;using System.Collections.Generic;using System.IO;using System.Linq;using System.Reflection;using System.Runtime.Loader;using System.Threading;
public static class Hosts{
 static object Call(Type type,string method,byte[] data){var scope=type.Assembly.GetType("System.Security.Cryptography.DataProtectionScope");try{return type.GetMethod(method).Invoke(null,new object[]{data,null,Enum.ToObject(scope,0)});}catch(TargetInvocationException e){return e.InnerException.GetType().Name+": "+e.InnerException.Message;}}
 static Type Host(string file){return new AssemblyLoadContext(null).LoadFromAssemblyPath(file).GetType("System.Security.Cryptography.ProtectedData");}
 public static void Main(string[] args){
  int rounds=int.Parse(args[2]),count=int.Parse(args[3]);var answers=new HashSet<string>();
  for(int round=0;round<rounds;round++){
   var home=Path.Combine(args[1],"round-"+round);Directory.CreateDirectory(home);
   if(rounds>1)foreach(var name in new[]{"XDG_DATA_HOME","TMPDIR"})Environment.SetEnvironmentVariable(name,home);
   var hosts=Enumerable.Range(0,count).Select(n=>Host(args[0])).ToArray();var written=new object[count];var gate=new Barrier(count);
   var threads=Enumerable.Range(0,count).Select(n=>new Thread(()=>{gate.SignalAndWait();written[n]=Call(hosts[n],"Protect",new byte[]{1,2,3});})).ToArray();
   foreach(var thread in threads)thread.Start();foreach(var thread in threads)thread.Join();
   foreach(var value in written)foreach(var host in hosts){var read=value is byte[]?Call(host,"Unprotect",(byte[])value):value;answers.Add(read is byte[]?string.Join(",",(byte[])read):(string)read);}
  }
  foreach(var answer in answers)Console.WriteLine(answer.Replace("\\r\\n",""));
 }
}`;

async function prepare(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paq-clr-protecteddata-'));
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
  /** What the hosts answer, each different answer once. */
  const run = (home, rounds = 1, hosts = 1) => {
    const result = spawnSync(...hostCommand(executable, [assembly, home, String(rounds), String(hosts)]), {
      encoding: 'utf8',
      timeout: CLI_HANG_GUARD_MS,
      env: { ...process.env, XDG_DATA_HOME: home, TMPDIR: home },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split('\n');
  };
  return { root, run };
}
const mode = async (file) => ((await fs.lstat(file)).mode & 0o777).toString(8);

test('hosts that start together share one complete key that only their user can open', { skip: SKIP }, async (t) => {
  const { root, run } = await prepare(t);
  const home = path.join(root, 'together'),
    rounds = 15;
  await fs.mkdir(home);
  assert.deepEqual(run(home, rounds, 10), ['1,2,3']);
  for (let round = 0; round < rounds; round++) {
    const folder = path.join(home, 'round-' + round, 'paqvilo');
    assert.deepEqual(await fs.readdir(folder), ['protecteddata'], 'no unused draft is left');
    const key = path.join(folder, 'protecteddata', 'key');
    assert.deepEqual([await mode(path.dirname(key)), await mode(key)], ['700', '600']);
    assert.equal((await fs.stat(key)).size, 64);
  }
});

test(
  "a key that is incomplete, shared with others or not the user's is refused and kept",
  { skip: SKIP },
  async (t) => {
    const { root, run } = await prepare(t);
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
        const home = path.join(root, name.replace(/\W/g, '-')),
          folder = path.join(home, 'paqvilo', 'protecteddata'),
          key = path.join(folder, 'key');
        await fs.mkdir(home);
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
