// @test-kind security: overlapping imports of one export never lose an access rule or publish another profile's sources
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { importPortal } from '../lib/importer.mjs';
import { PortalSourceCache } from '../lib/portal-source-cache.mjs';
import { ID, SITE, editAndSettle, writeSite } from './support/content-reload-site.mjs';
import { settleFileTimes } from './support/file-times.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guarded = { timeout: SCENARIO_HANG_GUARD_MS };
const MEMBERS = 'eeee0008-1111-4111-8111-111111111111';
const GREETING = '66660001-1111-4111-8111-111111111111';
const RULE = 'portal/webpagerule.yml';
const profile = (value) =>
  JSON.stringify({ adx_contentsnippet: [{ adx_contentsnippetid: GREETING, adx_value: value }] });
const FILES = {
  'portal/webrole.yml': `${SITE['portal/webrole.yml']}- adx_name: Members\n  adx_webroleid: ${MEMBERS}\n`,
  [RULE]: `- adx_name: Members only\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageaccesscontrolrule_webrole:\n  - ${MEMBERS}\n  adx_webpageaccesscontrolruleid: eeee0007-1111-4111-8111-111111111111\n  adx_webpageid: ${ID.about}\n`,
  'local/first.json': profile('First profile'),
  'local/second.json': profile('Second profile'),
};

/** Holds the `nth` identity check of `file` from now on until `release()`. */
function holdStat(t, file, nth = 1) {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const stat = fs.stat;
  let calls = 0;
  t.mock.method(fs, 'stat', async (name, options) => {
    if (String(name) === file && options?.bigint && ++calls === nth) {
      entered.resolve();
      await release.promise;
    }
    return stat.call(fs, name, options);
  });
  return { entered: entered.promise, release: release.resolve };
}

const recordIds = (portal) => portal.records.map((record) => `${record.kind} ${record.id}`);

test('two overlapping imports of one export both give the whole portal', guarded, async (t) => {
  const { dir } = await writeSite(t, FILES);
  settleFileTimes(t);
  const source = path.join(dir, 'portal');
  const sources = new PortalSourceCache();
  const complete = recordIds(await importPortal(source, { sources }));
  // The first import still checks one file when the second starts, and the second still checks the rule when the first answers.
  const first = holdStat(t, path.join(source, 'sitemarker.yml'));
  const second = holdStat(t, path.join(dir, RULE), 2);
  const imports = [importPortal(source, { sources })];
  await first.entered;
  imports.push(importPortal(source, { sources }));
  await second.entered;
  first.release();
  const early = await imports[0];
  second.release();
  assert.deepEqual(recordIds(early), complete);
  assert.deepEqual(recordIds(await imports[1]), complete);
  await importPortal(source, { sources });
  assert.equal(sources.stats.read, 0, 'the overlapping imports leave a complete cache');
});

async function profiledSite(t, { files = {}, ...options } = {}) {
  const site = await writeSite(t, { ...FILES, ...files });
  settleFileTimes(t);
  const at = (name) => path.join(site.dir, name);
  const app = await site.start('state', {
    ...options,
    deploymentProfiles: {
      default: 'first',
      profiles: { first: { pages: at('local/first.json') }, second: { pages: at('local/second.json') } },
    },
  });
  const select = async (id) => {
    const response = await fetch(`${app.adminOrigin}/_sim/api/environment/profiles`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ profile: id }),
    });
    return [response.status, await response.text()];
  };
  const restricted = async () => {
    const response = await fetch(app.url + '/about', { redirect: 'manual' });
    const text = await response.text();
    return [response.status, text.includes('About copy')];
  };
  const greeting = async () => /<i>(.*?)<\/i>/.exec(await (await fetch(app.url + '/')).text())?.[1];
  assert.deepEqual(await restricted(), [302, false]);
  assert.equal(await greeting(), 'First profile');
  return { ...site, at, app, select, restricted, greeting };
}

test('a restricted page stays restricted when a profile switch overlaps a reload', guarded, async (t) => {
  const { at, app, select, restricted, greeting } = await profiledSite(t);
  const switching = holdStat(t, at('portal/sitemarker.yml'));
  const reloading = holdStat(t, at(RULE), 2);
  const selected = select('second');
  await switching.entered;
  const reload = app.reload();
  await reloading.entered;
  switching.release();
  try {
    const [status, body] = await selected;
    assert.equal(status, 200, body);
    assert.deepEqual(await restricted(), [302, false], 'after the switch');
    assert.equal(await greeting(), 'Second profile');
  } finally {
    // The runtime closes only once the reload has ended.
    reloading.release();
    await reload;
  }
  assert.deepEqual(await restricted(), [302, false], 'after the reload');
  assert.equal(await greeting(), 'Second profile');
});

test('a reload that starts during a profile switch publishes the selected profile', guarded, async (t) => {
  const { at, app, select, greeting } = await profiledSite(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  // The switch has read its sources and is about to commit its state.
  const transact = app.store.transact.bind(app.store);
  const held = t.mock.method(app.store, 'transact', async (work, options) => {
    if (options?.cloneResult === false && options.lazyReadSnapshot) {
      entered.resolve();
      await release.promise;
    }
    return transact(work, options);
  });
  const selected = select('second');
  await entered.promise;
  // The scripts are the last files the reload reads before it queues behind the switch.
  const scripts = holdStat(t, at('portal/web-files/app.js'));
  const reload = app.reload();
  await scripts.entered;
  scripts.release();
  release.resolve();
  const [status, body] = await selected;
  assert.equal(status, 200, body);
  held.mock.restore();
  await reload;
  assert.equal(await greeting(), 'Second profile');
  assert.equal(app.state().status.profileSelection.profile, 'second');
});

test('a control reload that overlaps a profile switch keeps the selected profile', guarded, async (t) => {
  const bundle = 'solution/Controls/x_Contoso.Box/bundle.js';
  const { dir, write, app, select, greeting } = await profiledSite(t, {
    watch: true,
    files: {
      'solution/Controls/x_Contoso.Box/ControlManifest.xml':
        '<manifest><control namespace="Contoso" constructor="Box" version="1.0.0" control-type="standard"><property name="value" of-type="SingleLine.Text" usage="bound"/><resources><code path="bundle.js" order="1"/></resources></control></manifest>',
      [bundle]: '/* first */',
    },
  });
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.signal.addEventListener('abort', release.resolve, { once: true });
  const readdir = fs.readdir;
  let held = false;
  t.mock.method(fs, 'readdir', async (folder, ...rest) => {
    if (
      !held &&
      String(folder) === path.join(dir, 'solution') &&
      /code-components\.mjs/.test(new Error('caller').stack)
    ) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return readdir.call(fs, folder, ...rest);
  });
  const settled = editAndSettle(app, async () => {
    await write(bundle, '/* second */');
    await entered.promise;
    const [status, body] = await select('second');
    release.resolve();
    assert.equal(status, 200, body);
  });
  await settled;
  assert.equal(await greeting(), 'Second profile');
});

for (const [name, answer] of [
  ['cannot be read', () => Promise.reject(Object.assign(new Error('input/output error'), { code: 'EIO' }))],
  ['comes back empty', () => Promise.resolve('')],
])
  test(`a reload is refused and the page stays restricted when its rule file ${name}`, guarded, async (t) => {
    const { at, read, write, app, select, restricted, greeting } = await profiledSite(t);
    await write(RULE, `${await read(RULE)}# edited\n`);
    const readFile = fs.readFile;
    const failing = t.mock.method(fs, 'readFile', (file, ...rest) =>
      String(file) === at(RULE) && rest[0] === 'utf8' ? answer() : readFile.call(fs, file, ...rest),
    );
    await assert.rejects(app.reload(), (error) => {
      assert.equal(error.code, 'PORTAL_SOURCE_READ_FAILED');
      assert.ok(error.message.includes(at(RULE)));
      return true;
    });
    assert.deepEqual(await restricted(), [302, false]);
    const [status, body] = await select('second');
    assert.equal(status, 409, body);
    assert.deepEqual(await restricted(), [302, false]);
    assert.equal(await greeting(), 'First profile');
    failing.mock.restore();
    await app.reload();
    assert.deepEqual(await restricted(), [302, false]);
  });
