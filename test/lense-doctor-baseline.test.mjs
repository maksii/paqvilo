// @test-kind contract: doctor's baseline readiness follows docs/project-scaffold.md: a project before its first commit is ready with a note, while a missing baseline blocks markup patches
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createFixture, SITE, tempDirSync } from './fixture.mjs';
import { inspectCheckout } from '../lense/commands/doctor.mjs';
import { smallPortal } from './helpers/small-portal.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

// Git variables from a hook would point these commands at this worktree's repository instead of the temporary export.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'core.longpaths=true', ...args], {
    cwd,
    env,
    stdio: 'ignore',
    windowsHide: true,
    timeout: CLI_HANG_GUARD_MS,
  });

test('doctor baseline readiness: a non-repository is blocked, an unborn repository is a note unless changed scope needs a baseline, a commit is ready', (t) => {
  const fx = createFixture();
  t.after(fx.cleanup);
  const dir = tempDirSync('paqvilo-baseline-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  fs.cpSync(fx.dir, dir, { recursive: true, filter: (source) => path.basename(source) !== '.git' });
  const site = (overrides = {}) => ({ ...structuredClone(SITE), ...overrides });
  const check = (siteOverrides) =>
    inspectCheckout({
      siteName: 'test',
      envName: 'dev',
      origin: 'https://portal.example',
      sourceDir: dir,
      site: site(siteOverrides),
    });
  const baselineNote = (report) => report.warnings.filter((warning) => /Baseline "HEAD"/.test(warning));

  // (a) not a Git repository, markup enabled: the baseline is unavailable and blocks readiness. The ceiling stops
  // Git at the folder itself, so a repository that holds the temporary directory is not found instead.
  assert.equal(SITE.markup.enabled, true);
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync.native(path.dirname(dir));
  let outsideGit;
  try {
    outsideGit = check();
  } finally {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  }
  assert.equal(outsideGit.ready, false);
  assert.ok(
    outsideGit.errors.some((error) => /Baseline "HEAD" is unavailable/.test(error)),
    JSON.stringify(outsideGit.errors),
  );

  // (b) git init only, markup enabled, default scope: ready, with the no-commits note.
  git(dir, 'init', '-q');
  const unborn = check();
  assert.equal(unborn.ready, true, JSON.stringify(unborn.errors));
  assert.ok(
    unborn.warnings.some((warning) => /has no commits yet/.test(warning)),
    JSON.stringify(unborn.warnings),
  );

  // (c) git init only with changed scope: the baseline is required, so not ready.
  const changed = check({ scope: 'changed' });
  assert.equal(changed.ready, false);
  assert.ok(
    changed.errors.some((error) => /Baseline "HEAD" is unavailable/.test(error)),
    JSON.stringify(changed.errors),
  );

  // (d) one commit: ready, and no baseline note.
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'baseline');
  const committed = check();
  assert.equal(committed.ready, true, JSON.stringify(committed.errors));
  assert.deepEqual(committed.errors, []);
  assert.deepEqual(baselineNote(committed), []);
});

test('an unavailable baseline names its own cause: no repository, no commits, no Git, an unknown ref', (t) => {
  const fx = createFixture();
  t.after(fx.cleanup);
  const dir = tempDirSync('paqvilo-baseline-cause-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  fs.cpSync(fx.dir, dir, { recursive: true, filter: (source) => path.basename(source) !== '.git' });
  const check = (overrides = {}) =>
    inspectCheckout({
      siteName: 'test',
      envName: 'dev',
      origin: 'https://portal.example',
      sourceDir: dir,
      site: { ...structuredClone(SITE), ...overrides },
    });
  const withEnvironment = (name, value, action) => {
    const before = process.env[name];
    process.env[name] = value;
    try {
      return action();
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  };
  const markup = structuredClone(SITE.markup);
  const outside = (overrides) =>
    withEnvironment('GIT_CEILING_DIRECTORIES', fs.realpathSync.native(path.dirname(dir)), () => check(overrides));
  const expected = (report, reason, message) => {
    assert.equal(report.baseline.unavailable, reason);
    assert.equal(report.baseline.commit, null);
    assert.match([...report.errors, ...report.warnings].join('\n'), message);
  };
  expected(outside(), 'no-repository', /not in a Git repository\. Run git init/);
  // Without markup patches the baseline is only a warning.
  assert.deepEqual(outside({ markup: { ...markup, enabled: false } }).errors, []);
  expected(
    withEnvironment('PATH', path.join(dir, 'absent'), () => check()),
    'git-missing',
    /Git was not found/,
  );
  // Git also denies a repository that it cannot read, where git init is no remedy.
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: absent\n');
  expected(check(), 'repository-unreadable', /Git cannot read the repository .* Run git status/);
  fs.rmSync(path.join(dir, '.git'));
  git(dir, 'init', '-q');
  expected(check({ scope: 'changed' }), 'no-commits', /no commits yet\. Commit the sources/);
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'baseline');
  expected(
    check({ markup: { ...markup, baseline: 'no-such-ref' } }),
    'unknown-ref',
    /Use an existing local commit\/ref/,
  );
  assert.equal(Object.hasOwn(check().baseline, 'unavailable'), false);
});

// @test-kind contract: init --ready names the failed check of each site by code with fixed advice, never with the text of a doctor error (docs/project-scaffold.md)
test('init --ready says that a project outside Git needs git init', async (t) => {
  const contoso = { source: 'portal', environments: { local: 'http://127.0.0.1:8787' }, mirage: { port: 0 } };
  const { directory, run } = smallPortal(t, {
    catalogue: { sites: { contoso, partner: { ...contoso, markup: { enabled: false } } } },
  });
  const report = async () => JSON.parse((await run('init', '--ready', '--json')).stdout).doctor;
  const text = await run('init', '--ready');
  assert.equal(text.status, 1);
  assert.match(
    text.stdout,
    /^ERROR contoso: .*\n {2}\[BASELINE_UNAVAILABLE\] The sources are not in a Git repository\. Run git init/m,
  );
  const [first, second] = (await report()).sites;
  assert.deepEqual(
    first.diagnostics.map(({ code, reason }) => [code, reason]),
    [['BASELINE_UNAVAILABLE', 'no-repository']],
  );
  assert.deepEqual([second.site, second.ready, second.diagnostics], ['partner', true, []]);
  // Solution discovery looks beside the repository: keep that inside the fixture.
  git(path.join(directory, 'portal'), 'init', '-q');
  const doctor = await report();
  assert.equal(doctor.ok, true, JSON.stringify(doctor));
});
