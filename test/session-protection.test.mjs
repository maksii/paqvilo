// @test-kind security: saved portal sign-ins and the agent token are never left readable by other accounts of a Windows computer
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { openBrowser, sessionFileFor } from '../lense/browser.mjs';
import { prepareOwnedDiscovery } from '../lense/agent-discovery.mjs';
import { tempDirSync } from './fixture.mjs';

const ORIGIN = 'https://portal.example.test';
const VALUE = 'invented-cookie-value';
const windows = process.platform === 'win32';
const onWindows = { skip: !windows && 'Windows file permissions' };
const cookie = (domain = 'portal.example.test') => ({ name: 'session', value: VALUE, domain, path: '/', expires: -1 });

function profileFixture(t) {
  const dir = tempDirSync('paqvilo-session-protection-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profileDir = path.join(dir, 'profile');
  return { dir, profileDir, file: sessionFileFor(profileDir, [ORIGIN]) };
}

// One Lense run with a fake browser that holds `live`; returns the cookies that were restored into it.
async function run(t, { dir, profileDir }, live) {
  const restored = [];
  const context = Object.assign(new EventEmitter(), {
    cookies: async () => live ?? restored,
    addCookies: async (cookies) => restored.push(...cookies),
    close: async () => context.emit('close'),
  });
  const launch = t.mock.method(chromium, 'launchPersistentContext', async () => context);
  const opened = await openBrowser(
    {
      configDir: dir,
      siteName: 'test',
      envName: 'dev',
      origin: ORIGIN,
      browser: { channel: 'chromium', headless: true },
    },
    { profileDir },
  );
  await opened.close();
  launch.mock.restore();
  return restored;
}

test('a saved sign-in is restored at the next start and is not readable on Windows', async (t) => {
  const fixture = profileFixture(t);
  await run(t, fixture, [cookie()]);
  const text = fs.readFileSync(fixture.file, 'utf8');
  assert.equal(text.includes(VALUE), !windows, 'macOS and Linux keep the owner-only plain file');
  if (!windows) assert.equal(fs.statSync(fixture.file).mode & 0o777, 0o600);
  assert.deepEqual(await run(t, fixture), [cookie()]);
  assert.equal(fs.readFileSync(fixture.file, 'utf8'), text, 'an unchanged session is not written again');
});

test('a record changed in the file is not restored', onWindows, async (t) => {
  const fixture = profileFixture(t);
  await run(t, fixture, [cookie()]);
  const [record] = JSON.parse(fs.readFileSync(fixture.file, 'utf8'));
  const bytes = Buffer.from(record.sealed, 'base64');
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(fixture.file, JSON.stringify([{ ...record, sealed: bytes.toString('base64') }]));
  assert.deepEqual(await run(t, fixture, []), []);
});

test('plain files of earlier versions are encrypted and their sign-ins are kept', onWindows, async (t) => {
  const fixture = profileFixture(t);
  const other = sessionFileFor(fixture.profileDir, ['https://other.example.test']);
  fs.writeFileSync(fixture.file, JSON.stringify([cookie()]));
  fs.writeFileSync(other, JSON.stringify([cookie('other.example.test')]));
  assert.deepEqual(await run(t, fixture), [cookie()]);
  for (const file of [fixture.file, other]) assert.equal(fs.readFileSync(file, 'utf8').includes(VALUE), false);
  assert.deepEqual(await run(t, fixture), [cookie()]);
});

// A process whose PATH has no powershell.exe cannot reach Windows data protection.
const UNPROTECTED = `
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright-core';
import { openBrowser } from './lense/browser.mjs';
const [dir, profileDir, origin, live] = process.argv.slice(1);
const context = Object.assign(new EventEmitter(), {
  cookies: async () => JSON.parse(live),
  addCookies: async (cookies) => console.log('restored ' + cookies.length),
  close: async () => context.emit('close'),
});
chromium.launchPersistentContext = async () => context;
const opened = await openBrowser(
  { configDir: dir, siteName: 'test', envName: 'dev', origin, browser: { channel: 'chromium', headless: true } },
  { profileDir },
);
await opened.close();
`;

test(
  'when Windows cannot encrypt, the session goes on, nothing readable stays and one message says so',
  onWindows,
  (t) => {
    const fixture = profileFixture(t);
    fs.writeFileSync(fixture.file, JSON.stringify([cookie()]));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
    const live = JSON.stringify([{ ...cookie(), name: 'renewed' }]);
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', UNPROTECTED, fixture.dir, fixture.profileDir, ORIGIN, live],
      {
        cwd: path.join(import.meta.dirname, '..'),
        env: { ...env, PATH: fixture.dir },
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    assert.equal(status, 0, stderr);
    assert.equal(stdout.trim(), 'restored 1', 'the running session keeps its sign-in');
    assert.equal(
      stderr.trim(),
      'The portal sign-in is not saved: Windows could not encrypt it. Sign in again at the next start.',
    );
    assert.deepEqual(
      fs.readdirSync(fixture.dir).filter((name) => name.includes('.session.')),
      [],
    );
  },
);

test('only the current user can read the agent discovery file', onWindows, async (t) => {
  const { dir } = profileFixture(t);
  const file = path.join(dir, 'agents', 'fixture.json');
  const { write, release } = prepareOwnedDiscovery(file);
  t.after(release);
  await write({ token: 'invented' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { token: 'invented' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['fixture.json']);
  const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe');
  const entries = execFileSync(icacls, [file], { encoding: 'utf8' })
    .replace(file, '')
    .split(/\r?\n\s*\r?\n/)[0];
  assert.match(entries.trim(), /^[^\r\n]+\\[^\\:\r\n]+:\(F\)$/, 'one entry, not inherited');
  await assert.rejects(prepareOwnedDiscovery(file).write({}), { code: 'EEXIST' });
});
