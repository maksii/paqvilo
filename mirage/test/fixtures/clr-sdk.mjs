// Original-DLL fixtures need a plug-in host toolchain (the Windows .NET Framework compiler, or a .NET 10+ SDK on macOS and
// Linux) and the verified public Microsoft.Xrm.Sdk.dll. Without a toolchain these tests skip. On Windows, where CI prepares
// the SDK fixture, a missing one fails instead of skipping; on macOS and Linux they also skip until it is prepared (npm
// run ci:prepare -- --suite mirage --unit) or named by PAQ_TEST_XRM_SDK.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after } from 'node:test';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compileCached, compileCacheKey, compilerIdentity, fileDigest } from '../../lib/compile-cache.mjs';
import { clrHostCommand, clrToolchain, removeClrHostLeftovers } from '../../lib/clr-toolchain.mjs';
import {
  dotnetBuildInputs,
  dotnetCompile,
  writeDotnetRuntimeConfig,
} from '../../lib/clr-dotnet.mjs';
import { releaseOwnedFixture } from '../../testing/owned-fixture.mjs';

// The location `npm run ci:prepare -- --suite mirage --unit` restores; PAQ_TEST_XRM_SDK overrides it.
const PREPARED_SDK = fileURLToPath(
  new URL('../../../.paqvilo/ci/sdk-reference/reference/lib/net462/Microsoft.Xrm.Sdk.dll', import.meta.url),
);

const sdkPrepared = () => fs.existsSync(path.resolve(process.env.PAQ_TEST_XRM_SDK || PREPARED_SDK));
// Parity tests whose oracle is a .NET Framework program they compile with the Windows compiler or start directly: their
// recorded expectations are .NET Framework runs, so they stay on Windows. Each test file runs in its own process, so the
// started file names the test that imported this fixture; every other CLR test also runs on the .NET host.
const NETFX_ORACLE_TESTS = new Set([
  'dataverse-soap-sdk-values.test.mjs',
  'plugin-query-paging.test.mjs',
  'webhook-message-values.test.mjs',
  'webhook-sdk-values.test.mjs',
]);
const netfxOracle = NETFX_ORACLE_TESTS.has(path.basename(process.argv[1] ?? ''));
// Compile the reference programs for Framework even when the plug-in host runs on modern .NET.
const TOOLCHAIN =
  netfxOracle && process.platform === 'win32'
    ? clrToolchain({ env: { WINDIR: process.env.WINDIR, PAQVILO_CLR_RUNTIME: 'netfx' } })
    : clrToolchain();
const DOTNET = TOOLCHAIN?.kind === 'dotnet';
/** Whether the fixture uses .NET Framework, whose HTTP stack differs from modern .NET. */
export const CLR_FRAMEWORK = Boolean(TOOLCHAIN) && !DOTNET;
export const CLR_SKIP =
  (!TOOLCHAIN && 'CLR plugin hosts need the .NET Framework compiler (Windows) or a .NET 10+ SDK') ||
  (process.platform !== 'win32' && netfxOracle && 'this parity test runs .NET Framework oracle programs, on Windows') ||
  (process.platform !== 'win32' &&
    !sdkPrepared() &&
    'CLR plugin hosts on macOS and Linux need the prepared SDK fixture');

// A pooled host runs from a folder of the test that prepared its runtime until its pool is closed, and Windows refuses to
// remove that folder meanwhile (testing/owned-fixture.mjs removeFixtureDirectory). Nothing closes the pool of a runtime a
// test prepared itself but that test (support/clr-workspace.mjs does it in the right order), so a test file that uses
// this fixture fails at its end when a pooled host it started still runs. Each test file runs in its own process; a
// helper process that imports this fixture is no test file and gets no check.
//
// node:test gives a hook that is registered while a test runs to that test, and runs it before the hooks the test
// registers later. So for a test that imports this fixture itself (to set the environment the fixture reads when it
// loads), the check comes at the end of that test and before the cleanup of the test's owner: it has the owner release
// first what the test owns, which also happens when the check then fails.
if (TOOLCHAIN && /\.test\.mjs$/.test(process.argv[1] ?? ''))
  after(async (context) => {
    await releaseOwnedFixture(context);
    const { clrHostPoolStatus } = await import('../../lib/plugin-clr.mjs');
    const hosts = clrHostPoolStatus();
    // node:test reports a failed hook of the file itself but lets the process end with 0.
    if (hosts.length) process.exitCode = 1;
    assert.deepEqual(
      hosts,
      [],
      'A pooled CLR host still runs at the end of this test file. Close the pool of every runtime the file prepared ' +
        '(closeClrHostPool({ runtime }), or prepare it through support/clr-workspace.mjs) before its folder is removed.',
    );
  });

// .NET (macOS, Linux): the reference assemblies, package assemblies and C# compiler of the installed SDK, resolved once.
let inputs;
const dotnetInputs = () => (inputs ??= dotnetBuildInputs(TOOLCHAIN));
// A framework assembly named without a path (System.ServiceModel.dll) is a .NET Framework reference: under .NET the
// resolved reference set already holds it (or its facade), so only file references are passed on.
const fileReference = (reference) => path.isAbsolute(reference) && fs.existsSync(reference);
// Paqvilo's System.Web defines HttpUtility itself, so a build that references it leaves .NET's out. A file reference
// replaces the resolved reference of the same file name (a fixture built against its own copy of a framework assembly).
function compileInputs(references) {
  const files = new Set(references.filter(fileReference).map((file) => path.basename(file).toLowerCase()));
  const all = dotnetInputs();
  const left = (file) => {
    const name = path.basename(file).toLowerCase();
    return !files.has(name) && !(files.has('system.web.dll') && name === 'system.web.httputility.dll');
  };
  return all.compile.every(left) ? all : { ...all, compile: all.compile.filter(left) };
}

/** Under .NET a fixture executable runs through dotnet: its runtime configuration and the package assemblies it may bind
 * (the WCF client) are placed beside it once. */
function prepareExecutable(executable) {
  if (!DOTNET) return;
  const folder = path.dirname(executable),
    config = path.join(folder, path.basename(executable, path.extname(executable)) + '.runtimeconfig.json');
  if (!fs.existsSync(config)) writeDotnetRuntimeConfig(executable);
  for (const file of dotnetInputs().runtime) {
    const beside = path.join(folder, path.basename(file));
    if (!fs.existsSync(beside)) fs.copyFileSync(file, beside);
  }
}

/**
 * The files a hand-built runtime lists beside its stand-in host `executable` (before the host itself): under .NET its
 * runtime configuration and package assemblies, which Mirage copies into each execution snapshot; none on Windows.
 */
export function toolchainPaths(executable) {
  if (!DOTNET) return [];
  prepareExecutable(executable);
  const folder = path.dirname(executable);
  return [
    path.join(folder, path.basename(executable, path.extname(executable)) + '.runtimeconfig.json'),
    ...dotnetInputs().runtime.map((file) => path.join(folder, path.basename(file))),
  ];
}

/** The command and arguments that start a compiled fixture executable: itself on Windows, through dotnet under .NET. */
export function hostCommand(executable, args = []) {
  prepareExecutable(executable);
  return clrHostCommand(TOOLCHAIN?.launcher ?? null, executable, args);
}

/** Removes what the .NET runtime of a fixture process `child` that a test ended left in the temporary folder. */
export function removeHostLeftovers(child) {
  removeClrHostLeftovers(TOOLCHAIN?.launcher ?? null, child.pid);
}

export function clrSdk() {
  const sdk = path.resolve(process.env.PAQ_TEST_XRM_SDK || PREPARED_SDK);
  if (!fs.existsSync(sdk))
    throw new Error(
      `CLR SDK fixture missing at ${sdk}; run npm run ci:prepare -- --suite mirage --unit or set PAQ_TEST_XRM_SDK.`,
    );
  return sdk;
}

const CSC = TOOLCHAIN?.compiler ?? 'csc';
// hang guard only: a blocked synchronous child cannot be ended by the test runner
const CLI_HANG_GUARD_MS = 170_000;

// The stored keys strongNameKey handed out in this process, by the hash of their bytes.
const storedKeys = new Set();
// A strong-name public key as an assembly holds it: the signature and hash algorithm ids, the length of the rest and an
// RSA1 blob. A build signed later (delay signing) takes one from an existing assembly, so it is the same in every run.
const PUBLIC_KEY_START = Buffer.from('0024000004800000', 'hex');
const publicKeyOnly = (bytes) =>
  bytes.length > 12 && bytes.subarray(0, 8).equals(PUBLIC_KEY_START) && bytes.length === 12 + bytes.readUInt32LE(8);

/** Compiles invented C# with the host toolchain's compiler (the .NET Framework compiler, or the SDK's csc under .NET); `references` are DLL paths or framework DLL names and `keyFile` an
 * optional strong-name key (strongNameKey). The output is taken from the toolkit's compile cache when the same source,
 * references, key, options and compiler built it before (lib/compile-cache.mjs); `run` and `cache` replace the compiler
 * start and the cache folder. */
export function compileClr(source, out, { target = 'library', references = [], keyFile, run = spawnSync, cache } = {}) {
  const name = path.basename(out);
  // A reference is a file (keyed by its bytes) or the name of a framework assembly the compiler resolves itself.
  const referenceKey = (reference) =>
    fs.existsSync(reference) ? path.basename(reference) + '=' + fileDigest(reference) : reference;
  const key = keyFile ? fs.readFileSync(keyFile) : null;
  // The stored key and the public key of an existing assembly sign the same build in every run, so the output is cached
  // under the key's bytes. Any other key is new per run: its output is never asked for again and skips the cache.
  const lasting = !key || publicKeyOnly(key) || storedKeys.has(compileCacheKey([key]));
  const cacheRoot = lasting ? cache : false;
  compileCached({
    ...(cacheRoot === undefined ? {} : { root: cacheRoot }),
    key: compileCacheKey([
      'clr-fixture/1',
      DOTNET ? 'dotnet:' + TOOLCHAIN.sdkVersion + ':' + compilerIdentity(dotnetInputs().csc) : compilerIdentity(CSC),
      target,
      // The assembly's identity is its output file name.
      name,
      fs.readFileSync(source),
      key ?? '',
      ...references.map(referenceKey),
    ]),
    files: [name],
    into: path.dirname(out),
    build(folder) {
      const build = DOTNET
        ? dotnetCompile(TOOLCHAIN, compileInputs(references), {
            out: path.join(folder, name),
            target,
            sources: [...(keyFile ? ['/keyfile:' + keyFile] : []), source],
            references: references.filter(fileReference),
            defines: ['PAQVILO_CORECLR'],
            run,
            timeout: CLI_HANG_GUARD_MS,
          })
        : run(
            CSC,
            [
              '/nologo',
              '/target:' + target,
              '/out:' + path.join(folder, name),
              ...(keyFile ? ['/keyfile:' + keyFile] : []),
              ...references.map((reference) => '/reference:' + reference),
              source,
            ],
            { shell: false, windowsHide: true, encoding: 'utf8', timeout: CLI_HANG_GUARD_MS },
          );
      if (build.status !== 0)
        throw new Error('C# fixture build failed: ' + (build.error?.message ?? build.stdout + build.stderr));
    },
  });
  // An executable fixture may be started by Mirage itself (a stand-in host), not only through hostCommand.
  if (target === 'exe') prepareExecutable(out);
  return out;
}

const KEY_BITS = 1024;
// A PRIVATEKEYBLOB of that size: the header, the modulus, five numbers of half its size and the private exponent.
const KEY_BYTES = 20 + (KEY_BITS / 8) * 2 + (KEY_BITS / 16) * 5;
// The strong-name key of this checkout's invented fixture assemblies, inside the ignored compile cache whose signed
// entries it names (.paqvilo/ is never committed). It is a test fixture key made on first use, not a secret of any
// system: nothing but assemblies compiled from invented test sources is ever signed with it.
const KEY_STORE = fileURLToPath(new URL('../../../.paqvilo/cache/compile/test-signing-key.snk', import.meta.url));

const wholeKey = (bytes) => bytes.length === KEY_BYTES && bytes.readUInt32LE(8) === 0x32415352;
function readStoredKey(store) {
  try {
    const bytes = fs.readFileSync(store);
    return wholeKey(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * The key in `store`, made there when no whole key is stored yet; null when the folder cannot be written (a read-only
 * checkout). Several test processes start at once: each writes its key under a private name and publishes it with a
 * hard link, which the system refuses once the name exists, so every process reads the key of the first one and no
 * reader ever sees a key that is still being written.
 */
function storedKey(store) {
  const stored = readStoredKey(store);
  if (stored) return stored;
  const scratch = `${store}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.writeFileSync(scratch, newKey(), { flag: 'wx' });
  } catch {
    return null;
  }
  try {
    fs.linkSync(scratch, store);
  } catch (error) {
    // The name exists: another process published first, and its key is the one. A stored file that is not a whole
    // key, or a file system without hard links, gets this key by a rename, which replaces the name in one step.
    if (error.code !== 'EEXIST' || !readStoredKey(store)) {
      try {
        fs.renameSync(scratch, store);
      } catch {
        /* The name is held or was published meanwhile: the read below decides. */
      }
    }
  } finally {
    fs.rmSync(scratch, { force: true });
  }
  return readStoredKey(store);
}

/**
 * Writes an RSA strong-name key pair (a CryptoAPI PRIVATEKEYBLOB, the .snk format csc /keyfile reads) to `file`, so an
 * invented fixture assembly can be strong-name signed as plug-in registration requires. It is the checkout's one stored
 * test key (`store` names another place for it), so the signed build and the builds that reference it come from the
 * compile cache in the next run. `fresh: true` writes a new key that no other caller has, for a test about two keys.
 */
export function strongNameKey(file, { fresh = false, store = KEY_STORE } = {}) {
  const stored = fresh ? null : storedKey(store);
  if (stored) storedKeys.add(compileCacheKey([stored]));
  fs.writeFileSync(file, stored ?? newKey());
  return file;
}

function newKey() {
  const bits = KEY_BITS,
    { privateKey } = generateKeyPairSync('rsa', { modulusLength: bits }),
    jwk = privateKey.export({ format: 'jwk' });
  const little = (value, size) => {
    const big = Buffer.from(value, 'base64url'),
      padded = Buffer.concat([Buffer.alloc(Math.max(0, size - big.length)), big]);
    return Buffer.from(padded).reverse();
  };
  const header = Buffer.alloc(20);
  header.writeUInt8(0x07, 0); // PRIVATEKEYBLOB
  header.writeUInt8(0x02, 1);
  header.writeUInt32LE(0x2400, 4); // CALG_RSA_SIGN
  header.writeUInt32LE(0x32415352, 8); // 'RSA2'
  header.writeUInt32LE(bits, 12);
  header.writeUInt32LE(Buffer.from(jwk.e, 'base64url').readUIntBE(0, Buffer.from(jwk.e, 'base64url').length), 16);
  const half = bits / 16;
  return Buffer.concat([
    header,
    little(jwk.n, bits / 8),
    little(jwk.p, half),
    little(jwk.q, half),
    little(jwk.dp, half),
    little(jwk.dq, half),
    little(jwk.qi, half),
    little(jwk.d, bits / 8),
  ]);
}

/** One prepared host serves another type or profile from the same assembly; prepareClrRuntime is covered separately. */
export const retypeClrRuntime = (runtime, overrides) => ({
  ...runtime,
  descriptor: { ...runtime.descriptor, ...overrides },
  provenance: { ...runtime.provenance, typeName: overrides.typeName ?? runtime.provenance.typeName },
});
