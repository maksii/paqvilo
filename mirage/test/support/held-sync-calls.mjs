// Runs one synchronous call of the product in a process of its own (held-output-sync.test.mjs), because one that waits for
// a held output blocks its whole process. Every program the call starts runs through LEAVE_HOLDER, which leaves a process
// that holds its output. `dotnet` is an invented SDK: its version is 10.0.100, and whatever else it is asked fails.
// Arguments: the name of the call, an empty folder and the program LEAVE_HOLDER. Prints the answer as JSON.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const [call, dir, leaveHolder] = process.argv.slice(2);
const DOTNET = `if (process.argv[1] === '--version') console.log('10.0.100');
else { console.log('invented compiler output'); console.error('invented compiler error'); process.exitCode = 1; }`;
const programs = [];
for (const name of ['spawnSync', 'execFileSync']) {
  const original = childProcess[name];
  childProcess[name] = (file, args, options) => {
    const program = path.basename(file).replace(/\.exe$/i, '');
    programs.push(program);
    const command = program === 'dotnet' ? [process.execPath, '-e', DOTNET, '--', ...args] : [file, ...args];
    return original(process.execPath, [leaveHolder, ...command], options);
  };
}
syncBuiltinESMExports();

const load = (file) => import(new URL(`../../../${file}`, import.meta.url).href);
const write = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
  return path.join(dir, file);
};
/** The message of the error that `start` throws. */
const failure = (start) => {
  try {
    start();
  } catch (error) {
    return error.message;
  }
  throw new Error('The invented compiler does not compile.');
};
async function inventedSdk() {
  write('sdk-root/sdk/10.0.100/Roslyn/bincore/csc.dll', 'invented');
  write('sdk-root/sdk/10.0.100/ref/netstandard.dll', 'invented');
  fs.chmodSync(write(process.platform === 'win32' ? 'sdk-root/dotnet.exe' : 'sdk-root/dotnet', 'invented'), 0o755);
  const env = { ...process.env, DOTNET_ROOT: path.join(dir, 'sdk-root'), NUGET_PACKAGES: path.join(dir, 'packages') };
  const { dotnetToolchain } = await load('mirage/lib/clr-toolchain.mjs');
  return { env, toolchain: dotnetToolchain({ env }) };
}

const calls = {
  async identity() {
    const { processIdentity } = await load('lense/process-identity.mjs');
    return processIdentity(process.ppid);
  },
  async git() {
    const { GitBaseline } = await load('lense/git.mjs');
    const checkout = process.env.PAQ_TEST_CHECKOUT;
    const shown = new GitBaseline(checkout, 'HEAD').show(path.join(checkout, 'Home.webpage.yml'));
    const preloaded = new GitBaseline(checkout, 'HEAD');
    preloaded.preload([path.join(checkout, 'Home.webpage.yml')]);
    const absent = new GitBaseline(checkout, 'refs/heads/absent');
    return {
      shown,
      preloaded: preloaded.show(path.join(checkout, 'Home.webpage.yml')),
      absent: absent.available,
    };
  },
  async vault() {
    const { flowVault } = await load('mirage/lib/flow-vault.mjs');
    const vault = flowVault(path.join(dir, 'state'));
    return vault.open(vault.seal({ invented: true }));
  },
  async certificate() {
    const { ensureCertificate } = await load('mirage/lib/dataverse-tls.mjs');
    const file = path.join(dir, 'mirage.pem');
    const created = await ensureCertificate(file);
    // Read again, with the tools that list permissions.
    return created.fingerprint256 === (await ensureCertificate(file)).fingerprint256;
  },
  async connectorSdk() {
    const { dotnetSdk } = await load('mirage/lib/custom-connector-script.mjs');
    return dotnetSdk('dotnet');
  },
  async connectorBuildEnd() {
    const { killProcessTree } = await load('mirage/lib/custom-connector-script.mjs');
    const build = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    return killProcessTree(build);
  },
  async compilers() {
    const { env, toolchain } = await inventedSdk();
    const { dotnetBuildInputs } = await load('mirage/lib/clr-dotnet.mjs');
    const { buildClrCompatAssemblies } = await load('mirage/lib/clr-compat.mjs');
    const { nugetPackageFiles } = await load('mirage/lib/clr-nuget.mjs');
    const { outboundGuard } = await load('mirage/lib/outbound-guard.mjs');
    const { buildStartupHook } = await load('mirage/lib/functions-app.mjs');
    const inputs = { csc: 'csc.dll', compile: [] };
    write('sdk-root/shared/Invented.App/10.0.0/readme.txt', '');
    const framework = { name: 'Invented.App', version: '10.0.0' };
    write('app/Invented.runtimeconfig.json', JSON.stringify({ runtimeOptions: { framework } }));
    const app = { root: path.join(dir, 'app'), worker: path.join(dir, 'app', 'Invented.dll') };
    return {
      inputs: failure(() => dotnetBuildInputs(toolchain, { cacheRoot: false })),
      compat: failure(() => buildClrCompatAssemblies(toolchain, inputs, { into: dir, cacheRoot: false })),
      package: failure(() => nugetPackageFiles('Invented.Package', '1.0.0', ['lib/Invented.dll'], { env })),
      guard: failure(() => outboundGuard([], { toolchain })),
      hook: failure(() => buildStartupHook(app, dir, { toolchain })),
    };
  },
  async host() {
    const { buildClrRuntime } = await load('mirage/lib/plugin-clr.mjs');
    const read = (file) => ({ path: file, bytes: fs.readFileSync(file) });
    const sdk = process.env.PAQ_TEST_XRM_SDK;
    const userId = '00000000-0000-4000-8000-000000000001';
    const descriptor = {
      trust: 'execute-local-assembly',
      root: dir,
      assembly: 'Invented.dll',
      typeName: 'Invented.Probe',
      sdkRoot: path.dirname(sdk),
      sdkAssembly: path.basename(sdk),
      cacheRoot: path.join(dir, 'cache'),
      context: { initiatingUserId: userId, organizationId: userId, businessUnitId: userId },
      serviceProfile: { userId, evidence: 'Invented fixture that is compiled only', grants: [] },
    };
    // The SDK's bytes stand in for the plug-in: only the host is compiled.
    const runtime = buildClrRuntime(
      descriptor,
      { assembly: { bytes: fs.readFileSync(sdk), name: 'Invented.dll' }, sdk: read(sdk) },
      { compileCache: path.join(dir, 'compiled') },
    );
    return path.basename(runtime.executable);
  },
  async output() {
    const { runSync } = await load('lense/child-output.mjs');
    const text = { encoding: 'utf8' };
    const node = (program, options) => runSync(process.execPath, ['-e', program], options);
    const large = node(`require('node:fs').writeSync(1, Buffer.alloc(${20 << 20}, 'abcdefg'))`);
    const failed = node(`console.log('out'); console.error('err'); process.exitCode = 3`, text);
    const echoed = node(`process.stdin.pipe(process.stdout)`, { ...text, input: 'given' });
    const ended = node(`console.log('half'); setTimeout(() => {}, 8000)`, { ...text, timeout: 3000 });
    return {
      large: large.stdout.equals(Buffer.alloc(20 << 20, 'abcdefg')),
      failed: [failed.status, failed.stdout, failed.stderr],
      echoed: echoed.stdout,
      ended: [ended.status, ended.error?.code],
    };
  },
};

const answer = await calls[call]();
process.stdout.write(JSON.stringify({ answer, programs }));
