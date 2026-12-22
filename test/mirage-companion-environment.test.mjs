// @test-kind security: only explicit environment names reach a companion and startup diagnostics stay bounded and redacted.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { parseSetting } from '../mirage/lib/config-keys.mjs';
import { startCompanions } from '../mirage/lib/companion-services.mjs';
import { captureCompanionStderr } from '../mirage/lib/companion-stderr.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../mirage/testing/owned-fixture.mjs';
import { companionEnvironment } from '../mirage/lib/companion-environment.mjs';
import { tempDir } from './fixture.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

const worker = { name: 'worker', command: [process.execPath, 'start.mjs'], port: 0 };
const parse = (options) =>
  parseSetting('profiles', { team: { companionServices: [{ ...worker, ...options }] } }).team.companionServices[0];

test('passEnv rejects malformed, reserved, repeated and conflicting names before launch', () => {
  for (const passEnv of [
    null,
    '*',
    {},
    [false],
    [''],
    ['VALUE=override'],
    ['x\n'],
    ['X', 'x'],
    ['mirage_csrf'],
    ['MIRAGE_CLIENT_SECRET'],
    ['PAQVILO_CODE_APP'],
    ['PORT'],
    ['NODE_OPTIONS'],
    ['LD_PRELOAD'],
    ['DYLD_INSERT_LIBRARIES'],
    ['__proto__'],
    ['constructor'],
    ['local'],
  ])
    assert.throws(() => parse({ passEnv, env: { LOCAL: 'fixed' } }), /passEnv/);
  assert.throws(() => parse({ captureStderr: 'yes' }), /captureStderr/);
  assert.deepEqual(parse({ passEnv: ['CUSTOM_ROOT'] }).passEnv, ['CUSTOM_ROOT']);
});

test('a credential label cannot mask just the prefix of a declared value and reveal the suffix', () => {
  for (const delimiter of [' ', '&', ';']) {
    const stream = new PassThrough();
    const env = { MIRAGE_CLIENT_SECRET: 'example' + delimiter + '+/synthetic', FLAG: 'B' };
    const capture = captureCompanionStderr({ captureStderr: true, devServer: { env } }, stream);
    stream.write('MIRAGE_CLIENT_SECRET=' + env.MIRAGE_CLIENT_SECRET + '\nBearer confidential\nstartup failed');
    assert.doesNotMatch(capture.text(), /example|synthetic|confidential/);
    assert.match(capture.text(), /\[redacted\].*\n.*\[redacted\].*\nstartup failed/);
    capture.detach();
    stream.end();
  }
});

test('capture redacts split, encoded and cross-service credentials before clipping and detaches on readiness', () => {
  const stream = new PassThrough();
  const value = 'fuñction /example+ ';
  const app = { captureStderr: true, devServer: { env: { USER_SETTING: value } } };
  const peer = { devServer: { env: { MIRAGE_CLIENT_SECRET: 'peer-value' } } };
  const capture = captureCompanionStderr(app, stream, [app, peer], [{ csrf: 'admin-marker' }]);
  const message = Buffer.from(
    'x'.repeat(8500) +
      'truncated secret\n' +
      'https://name:hidden@example.invalid\n' +
      encodeURIComponent(value) +
      '\n' +
      new URLSearchParams({ v: value }) +
      '\n' +
      'peer-value admin-marker\n' +
      value,
  );
  const boundary = message.lastIndexOf('ñ') + 1;
  stream.write(message.subarray(0, boundary));
  stream.write(message.subarray(boundary));
  assert.equal(
    capture.text(),
    'https://[redacted]@example.invalid\n[redacted]\nv=[redacted]\n[redacted] [redacted]\n[redacted]',
  );
  stream.write('\n' + 'b'.repeat(1400));
  assert.equal(capture.text(), 'b'.repeat(1000));
  capture.detach();
  stream.write('post-startup output');
  assert.equal(capture.text(), '');
  assert.equal(stream.listenerCount('data'), 0);
  stream.end();
});

const report = `
import fs from 'node:fs';
import http from 'node:http';
fs.writeFileSync('environment.json', JSON.stringify(process.env));
http.createServer((request, response) => response.end()).listen(process.env.PORT, '127.0.0.1');
`;

test('a companion gets the program folders and the machine names of its runtime, and none of its credentials', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-companion-env-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  await fs.writeFile(path.join(directory, 'start.mjs'), report);
  const kept = [
    ...['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'NUGET_PACKAGES'],
    ...['OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS'],
  ];
  const credentials = [
    ...['NuGetPackageSourceCredentials_contoso', 'NUGET_API_KEY', 'VSS_NUGET_EXTERNAL_FEED_ENDPOINTS'],
    ...['CTSO_TOKEN', 'AZURE_STORAGE_CONNECTION_STRING'],
  ];
  for (const name of [...kept, ...credentials]) {
    if (Object.hasOwn(process.env, name)) continue;
    process.env[name] = 'invented value of ' + name;
    ownedFixture(t).add(() => delete process.env[name]);
  }
  const service = { ...parse({ env: { MSBUILDDISABLENODEREUSE: '0' } }), dir: directory };
  const companions = await startCompanions([service], {
    attach: async () => {},
    onFailure() {},
    onRestoreFailure() {},
  });
  await companions.close();
  const received = JSON.parse(await fs.readFile(path.join(directory, 'environment.json'), 'utf8'));
  // The case of a name can differ between two Windows processes.
  const values = new Map(Object.entries(received).map(([name, value]) => [name.toUpperCase(), value]));
  for (const name of kept) assert.equal(values.get(name.toUpperCase()), process.env[name], name);
  for (const name of credentials) assert.equal(values.has(name.toUpperCase()), false, name);
  if (process.platform === 'win32')
    for (const name of ['SystemDrive', 'windir', 'USERNAME'])
      assert.equal(values.get(name.toUpperCase()), process.env[name]);
  assert.equal(values.get('DOTNET_CLI_USE_MSBUILD_SERVER'), '0');
  assert.equal(values.get('MSBUILDDISABLENODEREUSE'), '0', 'the env of the service wins');
});

test(
  'a Windows companion reads its own settings in any spelling (win32 only)',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-companion-names-'));
    ownedFixture(t).remove(() => removeFixtureDirectory(directory));
    await fs.writeFile(path.join(directory, 'start.mjs'), report);
    await fs.writeFile(path.join(directory, '.env'), 'Ctso_File_Setting=file\n');
    const shared = process.env.DOTNET_CLI_USE_MSBUILD_SERVER;
    ownedFixture(t).add(() => {
      delete process.env.DOTNET_CLI_USE_MSBUILD_SERVER;
      if (shared !== undefined) process.env.DOTNET_CLI_USE_MSBUILD_SERVER = shared;
    });
    process.env.DOTNET_CLI_USE_MSBUILD_SERVER = 'shell';
    const passEnv = ['dotnet_Cli_Use_Msbuild_Server', 'CTSO_FILE_SETTING'];
    const env = { path: 'contoso-tools', useSharedCompilation: 'true', port: '1', mirage_csrf: 'own' };
    const companions = await startCompanions([{ ...parse({ passEnv, env }), dir: directory }], {
      csrf: 'issued',
      attach: async () => {},
      onFailure() {},
      onRestoreFailure() {},
    });
    await companions.close();
    const received = Object.entries(JSON.parse(await fs.readFile(path.join(directory, 'environment.json'), 'utf8')));
    const valuesOf = (wanted) => received.filter(([name]) => name.toUpperCase() === wanted).map(([, value]) => value);
    assert.deepEqual(valuesOf('PATH'), ['contoso-tools'], 'env replaces an inherited name');
    assert.deepEqual(valuesOf('USESHAREDCOMPILATION'), ['true'], 'env replaces a default');
    assert.deepEqual(valuesOf('DOTNET_CLI_USE_MSBUILD_SERVER'), ['shell'], 'passEnv replaces a default');
    assert.deepEqual(valuesOf('CTSO_FILE_SETTING'), ['file'], 'passEnv finds the name in the .env file');
    assert.notDeepEqual(valuesOf('PORT'), ['1'], 'the allocated port stays');
    assert.deepEqual(valuesOf('MIRAGE_CSRF'), ['issued'], 'the names Mirage supplies stay its own');
  },
);

// @test-kind contract: passEnv reads the companion's .env as its editor saved it, or refuses the file by name
test('passEnv reads a .env with a byte order mark and refuses one saved as UTF-16', async (t) => {
  const dir = await tempDir('paqvilo-companion-env-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const service = { name: 'worker', dir, command: worker.command, passEnv: ['CTSO_FIRST', 'CTSO_KEY'], devServer: {} };
  const file = path.join(dir, '.env');
  await fs.writeFile(file, '\uFEFFCTSO_FIRST=one\nCTSO_KEY="line\\nbreak"\n');
  assert.deepEqual({ ...companionEnvironment(service) }, { CTSO_FIRST: 'one', CTSO_KEY: 'line\nbreak' });
  await fs.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('CTSO_FIRST=one', 'utf16le')]));
  assert.throws(() => companionEnvironment(service), { message: `${file} is saved as UTF-16. Save it as UTF-8.` });
});

const script = `
import fs from 'node:fs';
const { CUSTOM_ROOT, LOCAL_SETTING, MIRAGE_CLIENT_SECRET, MIRAGE_CSRF, MIRAGE_CLIENT_ID, MIRAGE_AUTHORITY_URL } = process.env;
const received = {
  shell: CUSTOM_ROOT === 'local-path-overrides-file',
  file: LOCAL_SETTING === 'file value',
  excluded: !process.env.UNRELATED_VALUE && !process.env.OTHER_FILE_VALUE && !process.env.ABSENT_SETTING,
  provisioned: Boolean(MIRAGE_CLIENT_SECRET && MIRAGE_CSRF && MIRAGE_CLIENT_ID && MIRAGE_AUTHORITY_URL),
};
fs.writeFileSync('receipt.json', JSON.stringify(received));
console.log('stdout stays private');
console.error('older omitted line', 'a'.repeat(32000));
for(let i = 0; i < 8; i++) console.error('discard this line', i);
console.error(CUSTOM_ROOT, LOCAL_SETTING, process.env.STATIC_VALUE);
console.error(MIRAGE_CLIENT_SECRET, MIRAGE_CSRF, MIRAGE_CLIENT_ID, MIRAGE_AUTHORITY_URL);
console.error('Authorization: Bearer synthetic-login-credential');
console.error('api_key=local-signature-value');
fs.writeSync(2,'last useful diagnostic');
process.exitCode = 17;`;

test('a failed companion only reports its final sanitized stderr lines when explicitly requested', async (t) => {
  const { directory, defaults, run } = await workspace(t);
  const companion = {
    ...worker,
    entraAuthority: 'local',
    clientId: '11111111-2222-4333-8444-555555555555',
    passEnv: ['CUSTOM_ROOT', 'LOCAL_SETTING', 'ABSENT_SETTING'],
    env: { STATIC_VALUE: 'inline-value' },
  };
  const mirage = {
    port: 0,
    dataverse: { enabled: true, port: 0, applications: [{ appId: companion.clientId, displayName: 'Fixture' }] },
    profiles: {
      visible: { companionServices: [{ ...companion, captureStderr: true }] },
      quiet: { companionServices: [companion] },
    },
  };
  const catalogue = path.join(directory, 'catalogue.json');
  await fs.writeFile(
    catalogue,
    JSON.stringify({
      sourceRoot: defaults,
      sites: { portal: { source: 'portal', environments: { dev: 'https://test.invalid' }, mirage } },
    }),
  );
  await fs.writeFile(path.join(directory, 'start.mjs'), script);
  await fs.writeFile(
    path.join(directory, '.env'),
    'CUSTOM_ROOT=original\nLOCAL_SETTING="file value"\nOTHER_FILE_VALUE=hidden\n',
  );
  for (const profile of ['visible', 'quiet']) {
    const { stdout, stderr, status } = await run(
      ['mirage', 'start', '--config', catalogue, '--site', 'portal', '--profile', profile, '--json'],
      { CUSTOM_ROOT: 'local-path-overrides-file', UNRELATED_VALUE: 'private' },
    );
    const message = stdout + stderr;
    assert.notEqual(status, 0);
    assert.match(message, /Companion service worker exited \(17\)/);
    const received = JSON.parse(await fs.readFile(path.join(directory, 'receipt.json'), 'utf8'));
    assert.deepEqual(received, { shell: true, file: true, excluded: true, provisioned: true });
    assert.doesNotMatch(
      message,
      /discard this line|older omitted line|stdout stays private|synthetic-login-credential|local-signature-value|inline-value|file value|local-path-overrides-file/,
    );
    if (profile === 'visible') {
      assert.match(message, /last useful diagnostic/);
      assert.match(message, /\[redacted\] \[redacted\] \[redacted\] \[redacted\]/);
    } else assert.doesNotMatch(message, /last useful diagnostic/);
  }
});
