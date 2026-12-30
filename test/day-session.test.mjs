// @test-kind contract: day sessions ignore scratch saves and rebuild the page index for new code and asset payloads.
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { OverlaySession } from '../lense/session.mjs';
import { PortalModel, isSourceFile } from '../lense/portal-model.mjs';
import { GitBaseline, gitHead, gitDirectories } from '../lense/git.mjs';
import { watchSources } from '../lense/dev-source-watch.mjs';
import { logHits } from '../lense/dev-reports.mjs';
import { createFixture, SITE, tempDirSync } from './fixture.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', timeout: CLI_HANG_GUARD_MS }).trim();
function fixture(t) {
  const fx = createFixture();
  ownedFixture(t).remove(() => fx.cleanup());
  return fx;
}
function session(fx) {
  return new OverlaySession({ sourceDir: fx.dir, site: structuredClone(SITE), origin: 'https://portal.example' });
}

test('scratch saves are ignored while new page code and missing asset payloads rebuild the index', async (t) => {
  const fx = fixture(t);
  fx.write('web-files/missing.webfile.yml', 'adx_name: missing\nadx_partialurl: missing.js\n');
  const s = session(fx);
  const load = t.mock.method(s.model, 'load');
  for (const rel of [
    'notes.txt',
    'notes.yml',
    'notes.xml',
    'notes.tmp',
    'web-pages/home/.#Home.webpage.custom_css.css',
    'web-files/day.js___jb_tmp___',
  ]) {
    fx.write(rel, 'scratch');
    assert.equal((await s.refreshAsync([fx.file(rel)])).ignored, true, rel);
  }
  assert.equal(load.mock.callCount(), 0);
  assert.equal(
    (await s.refreshAsync([fx.file('unwritten-note.txt')])).ignored,
    true,
    'a missing asset payload must not break classification of absent paths',
  );
  assert.equal(s.knownFiles.has(null), false);
  const rel = 'web-pages/home/content-pages/New.webpage.custom_javascript.js';
  fx.write(rel, 'window.newPageSource = true;');
  await s.refreshAsync([fx.file(rel)]);
  assert.equal(load.mock.callCount(), 1);
  assert.ok(s.rewriter.blocks.some((block) => block.file === fx.file(rel)));
});

// @test-kind security: a cached path cannot reach outside after an ancestor is replaced by a junction
test('path caching cannot retain a descendant after an ancestor is moved outside and replaced by a junction', (t) => {
  const fx = fixture(t);
  const outside = tempDirSync('pp-outside-ancestor-');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const file = fx.file('basic-forms/contact/Contact.basicform.custom_javascript.js');
  new PortalModel(fx.dir);
  assert.equal(isSourceFile(fx.dir, file), true);
  const parent = fx.file('basic-forms');
  const target = path.join(outside, 'moved');
  fs.renameSync(parent, target);
  fs.symlinkSync(target, parent, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(isSourceFile(fx.dir, file), false);
  assert.equal(
    new PortalModel(fx.dir).inlineSources.some((source) => source.file === file),
    false,
  );
});

test('inactive classic roots exclude their language sources without hiding unrelated unresolvable edits', (t) => {
  const fx = fixture(t);
  fx.write('web-pages/home/Home.webpage.yml', fx.read('web-pages/home/Home.webpage.yml') + 'statecode: 1\n');
  fx.commit();
  const model = new PortalModel(fx.dir);
  assert.equal(
    model.inlineSources.some((source) => source.rel.includes('Home.en-US')),
    false,
  );
  const s = session(fx);
  assert.deepEqual(s.rewriter.unsupported, [], 'untouched inactive sources are not deployment warnings');
  const css = fx.file('web-pages/home/content-pages/Home.en-US.webpage.custom_css.css');
  fx.write(s.rel(css), '.hero { color: blue; }');
  s.refresh([css]);
  assert.ok(
    s.rewriter.unsupported.some((entry) => entry.rel === s.rel(css) && /inactive/.test(entry.reason)),
    'an edited inactive page must not silently disappear',
  );
  const about = fx.file('web-pages/about/content-pages/About.en-US.webpage.custom_javascript.js');
  fx.write(s.rel(about), 'window.unresolvableLocalEdit = true;');
  s.refresh([about]);
  assert.ok(
    s.rewriter.unsupported.some((entry) => entry.rel === s.rel(about) && /cannot be resolved/.test(entry.reason)),
  );
});

test('Git awareness handles branches, detached HEAD and linked worktree directories', async (t) => {
  const fx = fixture(t);
  git(fx.dir, 'switch', '-c', 'day-session');
  const head = await gitHead(fx.dir);
  assert.equal(head.branch, 'day-session');
  assert.equal(head.detached, false);
  const dirs = await gitDirectories(fx.file('web-pages/home'));
  assert.equal(dirs.toplevel, fx.dir);
  assert.equal(dirs.gitDir, dirs.commonDir);
  const parent = tempDirSync('pp-linked-awareness-');
  const linked = path.join(parent, 'checkout');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  git(fx.dir, 'worktree', 'add', '--detach', linked, 'HEAD');
  const linkedDirs = await gitDirectories(linked);
  assert.notEqual(linkedDirs.gitDir, linkedDirs.commonDir);
  assert.equal(linkedDirs.commonDir, dirs.commonDir);
  assert.deepEqual(await gitHead(linked), { commit: head.commit, branch: null, detached: true });
  git(fx.dir, 'switch', '--detach');
  assert.equal((await gitHead(fx.dir)).detached, true);
});

test('Git awareness reads "no repository" from Git and rejects when Git gives no answer', async (t) => {
  const dir = tempDirSync('pp-no-repository-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // The ceiling stops Git at the folder itself, so whatever repository holds the temporary directory is not found.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync.native(path.dirname(dir));
  t.after(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  });
  assert.equal(await gitHead(dir), null);
  assert.equal(await gitDirectories(dir), null);
  // Killed at its hang guard, or not started: the reads reject instead of answering "no repository".
  let failure;
  const replaced = t.mock.method(childProcess, 'execFile', (_file, _args, _options, callback) => {
    queueMicrotask(() => callback(failure, '', ''));
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  for (failure of [
    Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null }),
    Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }),
  ]) {
    await assert.rejects(gitHead(dir), failure);
    await assert.rejects(gitDirectories(dir), failure);
  }
  failure = Object.assign(new Error('git exited 128'), { code: 128 });
  assert.equal(await gitHead(dir), null);
  assert.equal(await gitDirectories(dir), null);
});

// Replaces the synchronous Git runner: `answer(args)` returns an error to throw, or nothing to run the real Git.
function syncGit(t, answer) {
  const original = childProcess.execFileSync;
  const replaced = t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    const failure = answer(args, options);
    if (failure) throw failure;
    return original(file, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
}
const noAnswer = () =>
  Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM' });

test('a baseline read Git does not answer makes the baseline unavailable instead of the file new', async (t) => {
  const fx = fixture(t);
  const file = fx.file('web-files/app.js');
  const original = fx.read('web-files/app.js');
  let silent = (args) => args.includes('show') || args.includes('cat-file');
  syncGit(t, (args) => silent(args) && noAnswer());
  const shown = new GitBaseline(fx.dir, 'HEAD');
  assert.equal(shown.show(file), null);
  assert.equal(shown.available, false, 'no answer is not "absent at the baseline"');
  assert.match(shown.error, /Cannot read baseline HEAD: spawnSync git ETIMEDOUT/);
  const preloaded = new GitBaseline(fx.dir, 'HEAD');
  preloaded.preload([file]);
  assert.equal(preloaded.available, false);
  // Once Git answers, a ref check makes the baseline available and the file reads from it.
  silent = () => false;
  assert.equal(await shown.checkForUpdate(), true);
  assert.equal(shown.show(file), original);
  // An answered "not there" stays a new file and keeps the baseline available.
  assert.equal(shown.show(fx.file('web-files/never-committed.js')), null);
  assert.equal(shown.available, true);
});

test('a baseline read that Git cannot write makes the baseline unavailable instead of the file new', (t) => {
  const fx = fixture(t);
  const file = fx.file('web-files/app.js');
  let failing = 'show',
    message = '';
  // As with a full temporary folder: Git fails with a status, and its message can be lost as well.
  syncGit(t, (args, { stdio }) => {
    if (!args.includes(failing)) return;
    fs.writeSync(stdio[2], message);
    return Object.assign(new Error('Command failed: git show'), { status: 128 });
  });
  const silent = new GitBaseline(fx.dir, 'HEAD');
  assert.equal(silent.show(file), null);
  assert.equal(silent.available, false);
  assert.match(silent.error, /temporary folder can be full/);
  message = 'fatal: unable to stream the file to stdout\n';
  const told = new GitBaseline(fx.dir, 'HEAD');
  assert.equal(told.show(fx.file('web-files/never-committed.js')), null);
  assert.equal(told.available, true, 'the commit has no such file');
  assert.equal(told.show(file), null);
  assert.equal(told.available, false, 'it has this one');
  // The start says no more than it knows either.
  failing = 'rev-parse';
  message = '';
  const started = new GitBaseline(fx.dir, 'HEAD');
  assert.equal(started.available, false);
  assert.ok(!started.outsideRepository, 'Git did not say so');
});

test('the source watcher keeps polling HEAD while Git gives no answer and warns once per outage', async (t) => {
  const dir = tempDirSync('pp-silent-git-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // Git does not answer where the repository lives, so the watcher cannot watch it and polls instead.
  const replaced = t.mock.method(childProcess, 'execFile', (_file, _args, _options, callback) => {
    queueMicrotask(() => callback(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null })));
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  t.after(() => {
    replaced.mock.restore();
    syncBuiltinESMExports();
  });
  // HEAD checks: no answer twice, an answer, then no answer again; the sixth check ends the scenario.
  const outcomes = ['silent', 'silent', 'answer', 'silent', 'silent'];
  let checks = 0,
    finish;
  const finished = new Promise((resolve) => {
    finish = resolve;
  });
  const head = { commit: 'a'.repeat(40), branch: 'main', detached: false };
  const s = Object.assign(new EventEmitter(), {
    cfg: { sourceDir: dir, origin: 'https://portal.example', site: {} },
    refreshHead: async () => {
      const outcome = outcomes[checks++];
      if (outcome === undefined) finish();
      if (outcome === 'answer' || outcome === undefined) return head;
      throw new Error('spawn git ETIMEDOUT');
    },
  });
  const logs = [];
  const watcher = watchSources(s, { pages: () => [] }, { baselinePollMs: 10, log: (line) => logs.push(line) });
  ownedFixture(t).add(() => watcher.close());
  await finished;
  await watcher.close();
  const warnings = logs.filter((line) => /WARN {3}Git did not answer/.test(line));
  // One warning for the unanswered repository lookup and the first two HEAD checks, one after the answer.
  assert.equal(warnings.length, 2, logs.join('\n'));
  assert.ok(checks > outcomes.length, 'HEAD is still asked after Git gave no answer');
  assert.equal(
    logs.some((line) => /ERROR/.test(line)),
    false,
    logs.join('\n'),
  );
});

test('a repository probe Git does not answer reports the missing answer instead of a broken ref', (t) => {
  const fx = fixture(t);
  const refused = Object.assign(new Error('git exited 128'), { status: 128, signal: null });
  syncGit(t, (args) => (args.includes('--verify') ? refused : args.includes('--is-inside-work-tree') && noAnswer()));
  const baseline = new GitBaseline(fx.dir, 'HEAD');
  assert.equal(baseline.available, false);
  assert.equal(baseline.unborn, false);
  assert.match(baseline.error, /spawnSync git ETIMEDOUT/);
});

test('repository watching notices a commit with a pinned baseline and polling still works when disabled', async (t) => {
  const fx = fixture(t);
  const s = session(fx);
  const initial = await s.refreshHead();
  s.baseline = new GitBaseline(fx.dir, initial.commit);
  const watcher = watchSources(s, { pages: () => [] }, { baselinePollMs: 60_000, log: () => {} });
  ownedFixture(t).add(() => watcher.close());
  await watcher.ready;
  const updated = once(s, 'head');
  fx.write('web-files/app.js', 'window.committed = true;');
  fx.commit();
  const [head] = await updated;
  assert.notEqual(head.commit, initial.commit);
  assert.equal(s.baseline.commit, initial.commit, 'commit does not erase pinned patches');
  await watcher.close();
  const poll = watchSources(s, { pages: () => [] }, { gitWatch: false, baselinePollMs: 30, log: () => {} });
  ownedFixture(t).add(() => poll.close());
  const renamed = once(s, 'head');
  git(fx.dir, 'switch', '-c', 'polling-still-aware');
  assert.equal((await renamed)[0].branch, 'polling-still-aware');
});

test('Pin HEAD waits for an in-flight save, retains source pauses, and preserves explicit refs', async (t) => {
  const fx = fixture(t);
  const s = session(fx);
  const initial = await s.refreshHead();
  s.cfg.site.markup = { ...s.cfg.site.markup, baseline: initial.commit, requestedBaseline: 'HEAD' };
  s.baseline = new GitBaseline(fx.dir, initial.commit);
  s.rewriter.baseline = s.baseline;
  s.disabled.add('web-files/app.js');
  const original = s.baseline.changedFilesAsync.bind(s.baseline);
  let release;
  let reached;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    reached = resolve;
  });
  t.mock.method(s.baseline, 'changedFilesAsync', async (...args) => {
    const result = await original(...args);
    reached();
    await gate;
    return result;
  });
  const about = 'web-pages/about/content-pages/About.en-US.webpage.custom_javascript.js';
  fx.write(about, 'window.newCommit = true;');
  const saved = s.refreshAsync([fx.file(about)]);
  await started;
  fx.commit();
  const repinned = s.repinBaseline();
  release();
  await saved;
  const head = await repinned;
  assert.equal(s.baseline.commit, head.commit);
  assert.equal(s.changedFiles.size, 0);
  assert.ok(s.disabled.has('web-files/app.js'));
  assert.ok(s.rewriter.blocks.some((block) => block.text === 'window.newCommit = true;'));
  s.cfg.site.markup = { ...s.cfg.site.markup, requestedBaseline: 'origin/deployed' };
  await assert.rejects(s.repinBaseline(), /explicit baseline refs/);
  assert.equal(s.baseline.commit, head.commit);
});

// @test-kind security: dev console output must not reveal query values or fragments when a request fails.
test('dev output preserves request paths while removing private URL values from verbose hits and failures', (t) => {
  const session = Object.assign(new EventEmitter(), { cfg: { siteName: 'test', envName: 'loopback' } });
  const lines = [];
  const stop = logHits(session, (line) => lines.push(line), { verbose: true });
  t.after(stop);
  const path = '/events.js?sample=invented-query#invented-fragment';
  const url = 'http://127.0.0.1:8888' + path;
  const hit = { url: path, type: 'file', sources: [{ rel: 'web-files/events.js' }] };
  session.emit('hit', hit);
  session.emit('fault', new Error('Read failed at ' + url), url);
  assert.equal(hit.url, path);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /events\.js.*web-files\/events\.js/);
  assert.match(lines[1], /ERROR.*events\.js.*Read failed/);
  assert.doesNotMatch(lines.join('\n'), /invented-query|invented-fragment/);
});

test('navigation logging groups resources and shutdown releases timers and listeners', (t) => {
  // The summary is printed once hits settle: advance the settle timer instead of sleeping past it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settleMs = 5;
  const s = Object.assign(new EventEmitter(), { cfg: { siteName: 'test', envName: 'loopback' } });
  const logs = [];
  const stop = logHits(s, (line) => logs.push(line), { verbose: false, settleMs });
  const page = {};
  s.emit('hit', { page, navigation: true, url: '/', sources: [], type: 'html' });
  for (let i = 0; i < 50; i++) {
    s.emit('hit', { page, url: `/asset-${i}.js`, type: 'file', sources: [{ rel: `web-files/asset-${i}.js` }] });
    t.mock.timers.tick(settleMs - 1);
  }
  assert.deepEqual(logs, [], 'each hit restarts the settle period');
  t.mock.timers.tick(1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /test@loopback.*50 local files/);
  s.emit('hit', { page, type: 'file', url: '/late.js', sources: [{ rel: 'web-files/late.js' }] });
  stop();
  t.mock.timers.tick(settleMs);
  assert.equal(logs.length, 1, 'a pending late summary is discarded at shutdown');
  assert.equal(s.listenerCount('hit') + s.listenerCount('fault'), 0);
});

test("Pin HEAD waits for the watcher's browser refresh before publishing its new baseline", async (t) => {
  const fx = fixture(t);
  const s = session(fx);
  let release;
  s.watchedRefresh = new Promise((resolve) => {
    release = resolve;
  });
  const previous = s.baseline;
  await s.refreshQueue;
  // The pin's work starts by reading HEAD; without the refresh gate it would start within this turn of the loop.
  const headReads = t.mock.method(s, 'refreshHead');
  const pin = s.repinBaseline();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(headReads.mock.callCount(), 0, 'the pin waits for the browser refresh before reading HEAD');
  assert.equal(s.baseline, previous);
  release();
  await pin;
  assert.equal(headReads.mock.callCount(), 1);
  assert.notEqual(s.baseline, previous);
});

// @test-kind contract: the terminal names the page that is open, not an address that opened none
test('local files after a download are reported for the page that is still open', () => {
  const session = Object.assign(new EventEmitter(), { cfg: { siteName: 'contoso', envName: 'dev' } });
  const lines = [];
  const stop = logHits(session, (line) => lines.push(line), { verbose: false, settleMs: 60_000 });
  const page = {};
  const file = () => session.emit('hit', { type: 'file', page, url: '/app.js', sources: [{ rel: 'app.js' }] });
  const open = (url) => session.emit('hit', { type: 'html', page, url, navigation: true, uncommitted: true });
  open('/start');
  session.emit('navigation-committed', { page });
  open('/file');
  // Asked for by the open page while the portal still answers the download.
  file();
  session.emit('navigation-cancelled', { page });
  open('/next');
  session.emit('navigation-committed', { page });
  open('/nothing');
  session.emit('navigation-cancelled', { page });
  file();
  open('/last');
  stop();
  assert.deepEqual(
    lines.map((line) => / page {3}(\S+)/.exec(line)[1]),
    ['/start', '/start', '/next', '/next'],
  );
  assert.ok(lines[1].endsWith('later: 1 local file'), lines[1]);
  assert.equal(session.eventNames().length, 0);
});
