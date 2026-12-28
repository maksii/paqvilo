// @test-kind security: every portal site signs with a key of its own that stays private to the state directory. Real sites hold their own site certificate (https://learn.microsoft.com/power-pages/security/oauth-implicit-grant-flow); the key file and its messages are Paqvilo's own contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSimulator } from '../server.mjs';
import { runtimeOptions } from '../lib/config-keys.mjs';
import { additionalPortalOptions } from '../lib/shared-organization.mjs';
import { copyState } from '../lib/state-copy.mjs';
import { loadConfig } from '../../lense/config.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { oneContactState, pemBody, verifies } from './support/signed-tokens.mjs';

const CONTACT = 'c3000000-0000-4000-8000-000000000021';
const WEBSITES = {
  writers: 'a1000000-0000-4000-8000-000000000001',
  readers: 'a1000000-0000-4000-8000-000000000002',
};
const initial = oneContactState(CONTACT);
const publicOf = (pem) => createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'pem' });

async function workspace(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'implicit-grant-site-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [site, id] of Object.entries(WEBSITES)) {
    const folder = path.join(dir, site);
    await fs.mkdir(path.join(folder, 'web-pages'), { recursive: true });
    await fs.writeFile(path.join(folder, 'website.yml'), `adx_websiteid: ${id}\nadx_name: Invented ${site}`);
    await fs.writeFile(
      path.join(folder, 'web-pages', 'Home.webpage.yml'),
      `adx_webpageid: ${id.replace('a1', 'b1')}\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true`,
    );
  }
  const stateFile = path.join(dir, 'state', 'state.json');
  const keyFile = (site) => path.join(dir, 'state', 'implicit-grant', `${WEBSITES[site]}.pem`);
  const start = async (options = {}) => {
    const app = await createSimulator({
      sourceDir: path.join(dir, 'writers'),
      additionalPortals: [{ sourceDir: path.join(dir, 'readers'), port: 0 }],
      stateFile,
      initial: structuredClone(initial),
      watch: false,
      port: 0,
      ...options,
    });
    ownedFixture(t).add(() => app.close());
    return { app, writers: app, readers: app.additionalPortals?.[0] };
  };
  return { dir, stateFile, keyFile, start };
}
const publicKey = async (site) => {
  const response = await fetch(`${site.url}/_services/auth/publickey`);
  return { status: response.status, text: await response.text() };
};
const tokenOf = async (site, route = 'token') => {
  const headers = signInHeaders(site, CONTACT, { roles: ['Authenticated Users'] });
  const response = await fetch(`${site.url}/_services/auth/${route}`, { method: 'POST', headers });
  assert.equal(response.status, 200);
  return response.text();
};
const admin = async (site, route, method = 'GET') => {
  const response = await fetch(`${site.url}/_sim/api${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-sim-csrf': site.csrf },
    ...(method === 'POST' && { body: '{}' }),
  });
  assert.equal(response.ok, true, `${method} ${route}`);
  return response.text();
};

test('portals of a shared organization sign with their own keys, which outlive a restart and a reset', async (t) => {
  const { dir, stateFile, keyFile, start } = await workspace(t);
  const first = await start();
  const keys = { writers: (await publicKey(first.writers)).text, readers: (await publicKey(first.readers)).text };
  assert.notEqual(keys.writers, keys.readers);
  for (const route of ['token', 'portalusertoken']) {
    const writers = await tokenOf(first.writers, route);
    const readers = await tokenOf(first.readers, route);
    assert.deepEqual([verifies(writers, keys.writers), verifies(writers, keys.readers)], [true, false], route);
    assert.deepEqual([verifies(readers, keys.readers), verifies(readers, keys.writers)], [true, false], route);
  }

  const secrets = await Promise.all(['writers', 'readers'].map((site) => fs.readFile(keyFile(site), 'utf8')));
  assert.deepEqual(secrets.map(publicOf), [keys.writers, keys.readers]);
  if (process.platform !== 'win32') assert.equal((await fs.stat(keyFile('writers'))).mode & 0o777, 0o600);
  assert.deepEqual((await fs.readdir(path.dirname(keyFile('writers')))).sort(), [
    `${WEBSITES.writers}.pem`,
    `${WEBSITES.readers}.pem`,
  ]);

  await admin(first.writers, '/reset', 'POST');
  assert.equal((await publicKey(first.writers)).text, keys.writers);
  const seen = [JSON.stringify(first.app.state())];
  for (const site of [first.writers, first.readers])
    for (const route of ['/state/export', '/status', '/diagnostics', '/logs?limit=1000'])
      seen.push(await admin(site, route));
  for (const secret of secrets.map(pemBody))
    for (const text of seen)
      for (let at = 0; at + 40 <= secret.length; at += 40) assert.ok(!text.includes(secret.slice(at, at + 40)));
  await first.app.close();
  await copyState(stateFile, path.join(dir, 'copy', 'state.json'));
  await assert.rejects(fs.stat(path.join(dir, 'copy', 'implicit-grant')), { code: 'ENOENT' }, 'a copy has no key');

  const second = await start();
  assert.equal((await publicKey(second.readers)).text, keys.readers);
  assert.equal((await publicKey(second.writers)).text, keys.writers);
});

// @test-kind contract: the finding is Paqvilo's own; that scp holds the portal ID on a live site is recorded (portal-implicit-grant captures)
test('a token whose scp is the website ID has one finding that names observed.portalId', async (t) => {
  const { start } = await workspace(t);
  const portalId = 'd4000000-0000-4000-8000-000000000001';
  const { writers, readers } = await start({
    stateFile: undefined,
    additionalPortals: [
      { sourceDir: path.join(await fs.realpath((await workspace(t)).dir), 'readers'), observed: { portalId } },
    ],
  });
  const scopeOf = async (site) => JSON.parse(Buffer.from((await tokenOf(site)).split('.')[1], 'base64url')).scp;
  assert.deepEqual([await scopeOf(writers), await scopeOf(writers)], [WEBSITES.writers, WEBSITES.writers]);
  assert.equal(await scopeOf(readers), portalId);
  const findings = async (site) =>
    JSON.parse(await admin(site, '/diagnostics')).diagnostics.filter(
      ({ code }) => code === 'IMPLICIT_GRANT_SCOPE_WEBSITE_ID',
    );
  const [finding, ...others] = await findings(writers);
  assert.deepEqual([finding.severity, finding.count, others.length], ['info', 2, 0]);
  assert.match(finding.message, /observed\.portalId/);
  assert.deepEqual(await findings(readers), []);
});

test('without a state file every portal still has its own key', async (t) => {
  const { dir, start } = await workspace(t);
  const { writers, readers } = await start({ stateFile: undefined });
  const keys = [await publicKey(writers), await publicKey(readers)];
  assert.deepEqual(
    keys.map(({ status }) => status),
    [200, 200],
  );
  assert.notEqual(keys[0].text, keys[1].text);
  assert.equal((await publicKey(writers)).text, keys[0].text);
  await assert.rejects(fs.stat(path.join(dir, 'state')), { code: 'ENOENT' });
});

test('a damaged key file is reported by name, keeps its content private and is replaced once it is deleted', async (t) => {
  const { keyFile, start } = await workspace(t);
  const file = keyFile('writers');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const damaged = privateKey.export({ type: 'pkcs8', format: 'pem' }).slice(0, 600);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, damaged);
  const { writers, readers } = await start();
  const refused = await publicKey(writers);
  assert.equal(refused.status, 400);
  assert.equal(JSON.parse(refused.text).ErrorId, 'PortalSTS0018');
  assert.equal((await fetch(`${writers.url}/`)).status, 200, 'the site itself still answers');
  assert.equal((await publicKey(readers)).status, 200, 'the other site is not affected');
  const diagnostics = await admin(writers, '/diagnostics');
  const finding = JSON.parse(diagnostics).diagnostics.find(({ code }) => code === 'IMPLICIT_GRANT_SIGNING_KEY_INVALID');
  assert.equal(finding.file, file);
  assert.match(finding.message, /is not a PEM private key .*Delete the file/);
  for (const text of [refused.text, diagnostics]) assert.ok(!text.includes(pemBody(damaged).slice(0, 40)));
  assert.equal(await fs.readFile(file, 'utf8'), damaged, 'Mirage does not replace the file by itself');

  await fs.rm(file);
  const renewed = await publicKey(writers);
  assert.equal(renewed.status, 200);
  assert.equal(publicOf(await fs.readFile(file, 'utf8')), renewed.text);
});

test('processes that need the key at the same time end with one key', async (t) => {
  const { dir } = await workspace(t);
  const module = new URL('../lib/site-signing-key.mjs', import.meta.url).href;
  const script = `const { createSiteSigningKeys } = await import(process.argv[1]);
    const keyOf = createSiteSigningKeys(process.argv[2]);
    const [one, two] = await Promise.all([keyOf(process.argv[3]), keyOf(process.argv[3])]);
    console.log(JSON.stringify([one.publicKeyPem, two.publicKeyPem]));`;
  const run = promisify(execFile);
  const answers = await Promise.all(
    Array.from({ length: 3 }, () =>
      run(process.execPath, ['--input-type=module', '-e', script, module, dir, WEBSITES.writers], {
        cwd: fileURLToPath(new URL('.', import.meta.url)),
      }),
    ),
  );
  const found = new Set(answers.flatMap(({ stdout }) => JSON.parse(stdout)));
  assert.equal(found.size, 1);
  assert.deepEqual(await fs.readdir(path.join(dir, 'implicit-grant')), [`${WEBSITES.writers}.pem`]);
});

// @test-kind contract: implicitGrant of a catalogue site is Paqvilo's own setting, with the checks of the project setting.
test('each catalogue site of an organization configures its own signing key', async (t) => {
  const { dir, start } = await workspace(t);
  const pems = {};
  await fs.mkdir(path.join(dir, 'keys'));
  for (const site of Object.keys(WEBSITES)) {
    pems[site] = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    await fs.writeFile(path.join(dir, 'keys', `${site}.pem`), pems[site]);
  }
  const catalogue = (keyOf) => ({
    organizations: { workshop: { portals: ['writers', 'readers'] } },
    sites: Object.fromEntries(
      Object.keys(WEBSITES).map((site) => [
        site,
        {
          source: `./${site}`,
          mirage: { implicitGrant: { signingKeys: [{ privateKeyFile: keyOf(site) }] } },
          environments: { dev: `https://${site}.example.invalid` },
        },
      ]),
    ),
  });
  const config = path.join(dir, 'paqvilo.config.json');
  await fs.writeFile(config, JSON.stringify(catalogue((site) => `./keys/${site}.pem`)));
  const cfg = await loadConfig({ config, site: 'writers', portals: 'selected' }, {});
  const [readers] = await additionalPortalOptions(cfg, {}, dir);
  const own = runtimeOptions({ catalogue: cfg.mirageConfig });
  const { implicitGrant } = readers;
  const options = { implicitGrant: own.implicitGrant };
  const started = await start({
    ...options,
    additionalPortals: [{ sourceDir: path.join(dir, 'readers'), port: 0, implicitGrant }],
  });
  assert.equal((await publicKey(started.writers)).text, publicOf(pems.writers));
  assert.equal((await publicKey(started.readers)).text, publicOf(pems.readers));
  await assert.rejects(fs.stat(path.join(dir, 'state', 'implicit-grant')), { code: 'ENOENT' });
  await started.app.close();

  const inSource = path.join(dir, 'readers', 'signing.pem');
  await fs.writeFile(inSource, pems.readers);
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  for (const [file, reason] of [
    ['./readers/signing.pem', /inside a portal export or Solution folder/],
    ['./keys/absent.pem', /does not exist/],
  ]) {
    await fs.writeFile(config, JSON.stringify(catalogue((site) => (site === 'readers' ? file : './keys/writers.pem'))));
    const refused = await promisify(execFile)(
      process.execPath,
      [cli, 'serve', '--config', config, '--site', 'writers', '--port', '0', '--no-watch'],
      { cwd: dir },
    ).then(
      () => assert.fail('the start was not refused'),
      (error) => error,
    );
    assert.match(refused.stderr, /sites\.readers\.mirage\.implicitGrant\.signingKeys\[0\]\.privateKeyFile: /);
    assert.match(refused.stderr, reason);
    assert.ok(!refused.stderr.includes(pemBody(pems.readers).slice(0, 40)));
    await assert.rejects(createSimulator({ config, site: 'readers' }), { code: 'IMPLICIT_GRANT_SIGNING_KEY_INVALID' });
  }
});
