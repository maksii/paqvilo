// @test-kind contract: one command asks Git once per checkout where a ref and HEAD point, however many sites are folders of that checkout; it never keeps an answer about working files, and nothing is kept outside a command or after it
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { withCatalogueReads } from '../lense/config.mjs';
import { GitBaseline, gitDirectories, gitHead, readSourceGit, withRepositoryAnswers } from '../lense/git.mjs';
import { createFixture, tempDirSync } from './fixture.mjs';
import { execFileSync } from 'node:child_process';
import { boundedCommand } from './helpers/bounded-command.mjs';

const CLI = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const SITES = ['north', 'east', 'south', 'west'];
/** The commit HEAD of the repository at `cwd` names, read by the test's own Git command. */
const headCommit = (cwd) =>
  execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd,
    // A Git hook that runs the tests names its own repository in the environment.
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

/** What a Git command line asks for: the commit of a ref, HEAD, the changed files, the untracked files, or its name. */
function question(args) {
  if (args.includes('--verify')) return 'ref';
  if (args.includes('--abbrev-ref')) return 'head';
  if (args.includes('diff')) return 'diff';
  if (args.includes('ls-files')) return 'untracked';
  return args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '-c');
}
const tally = (questions) => {
  const counts = {};
  for (const name of questions) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
};

/** Records what every Git process the product starts asks for, synchronous or not. */
function gitQuestions(t) {
  const asked = [];
  const mocks = ['execFile', 'execFileSync'].map((name) => {
    const original = childProcess[name];
    return t.mock.method(childProcess, name, function (file, args, ...rest) {
      if (file === 'git') asked.push(question(args));
      return original.call(this, file, args, ...rest);
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  });
  return async (work) => {
    const from = asked.length;
    const result = await work();
    return { result, asked: tally(asked.slice(from)) };
  };
}

/** A repository whose sites are four folders of it, committed. */
function repositoryOfSites(t) {
  const fx = createFixture();
  ownedFixture(t).remove(() => fx.cleanup());
  for (const site of SITES) fx.write(`sites/${site}/website.yml`, `adx_name: ${site}\n`);
  fx.commit();
  return { fx, folders: SITES.map((site) => fx.file(`sites/${site}`)) };
}

/** What a report reads for one site: the baseline commit, the changed files against it, and HEAD. */
async function readSite(folder) {
  const baseline = await GitBaseline.create(folder, 'HEAD');
  const changed = await baseline.changedFilesAsync();
  const head = await gitHead(folder);
  return { commit: baseline.commit, available: baseline.available, changed: [...changed], head };
}
const readSites = async (folders) => {
  const sites = [];
  for (const folder of folders) sites.push(await readSite(folder));
  return sites;
};

test('the sites of one repository start one Git process for the baseline commit and one for HEAD in a command', async (t) => {
  const { fx, folders } = repositoryOfSites(t);
  fx.write('sites/east/added.txt', 'not committed\n');
  const during = gitQuestions(t);
  const commit = headCommit(fx.dir);

  const alone = await during(() => readSites(folders));
  // Outside a command every site asks: for the commit when the baseline is made and again before its change scan.
  assert.deepEqual(alone.asked, { ref: 8, head: 4, diff: 4, untracked: 4 });

  const command = await during(() => withRepositoryAnswers(() => readSites(folders)));
  // The working files are read for every site; where the ref and HEAD point is asked once.
  assert.deepEqual(command.asked, { ref: 1, head: 1, diff: 4, untracked: 4 });
  assert.deepEqual(command.result, alone.result);
  assert.deepEqual(
    command.result.map((site) => [site.commit, site.available, site.head.commit]),
    SITES.map(() => [commit, true, commit]),
  );
  assert.deepEqual(
    command.result.map((site) => site.changed.map((file) => path.basename(file))),
    [[], ['added.txt'], [], []],
  );

  // Sites read at the same time wait on one question.
  const together = await during(() =>
    withRepositoryAnswers(() => Promise.all(folders.map((folder) => gitHead(folder)))),
  );
  assert.deepEqual(together.asked, { head: 1 });
  assert.deepEqual(
    together.result.map((head) => head.commit),
    SITES.map(() => commit),
  );

  // The synchronous reads of a baseline share the answer as well.
  const synchronous = await during(() =>
    withRepositoryAnswers(() => folders.map((folder) => new GitBaseline(folder, 'HEAD').commit)),
  );
  assert.deepEqual(synchronous.asked, { ref: 1 });
  assert.deepEqual(
    synchronous.result,
    SITES.map(() => commit),
  );

  // A command that reads its catalogue once (a Mirage command) still asks Git every time.
  const catalogueOnly = await during(() =>
    withCatalogueReads(() => Promise.all(folders.map((folder) => gitHead(folder)))),
  );
  assert.deepEqual(catalogueOnly.asked, { head: 4 });
  // A command inside another shares the answers of the outer one.
  const nested = await during(() =>
    withRepositoryAnswers(async () => [
      await gitHead(folders[0]),
      await withRepositoryAnswers(() => gitHead(folders[1])),
    ]),
  );
  assert.deepEqual(nested.asked, { head: 1 });
});

test('a moved HEAD is seen by the next command, by a process outside a command and by work that outlives its command', async (t) => {
  const { fx, folders } = repositoryOfSites(t);
  const [north, east] = folders;
  const first = headCommit(fx.dir);
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  let afterItsCommand;
  const inCommand = await withRepositoryAnswers(async () => {
    const before = await gitHead(north);
    // What a command starts and leaves running (a watcher, a server) reads after the command has ended.
    afterItsCommand = released.then(() => gitHead(north));
    fx.write('sites/north/more.yml', 'adx_name: more\n');
    fx.commit();
    // One command reports one state of the repository: the answer of its first read.
    return { before, again: await gitHead(east) };
  });
  const second = headCommit(fx.dir);
  assert.notEqual(second, first);
  assert.equal(inCommand.before.commit, first);
  assert.equal(inCommand.again.commit, first);

  assert.equal((await gitHead(north)).commit, second, 'outside a command Git is asked');
  assert.equal((await withRepositoryAnswers(() => gitHead(east))).commit, second, 'the next command asks anew');
  release();
  assert.equal((await afterItsCommand).commit, second, 'work that outlives its command asks anew');
});

test('a linked worktree of the repository has its own HEAD in the same command, and a failed question is asked again', async (t) => {
  const { fx, folders } = repositoryOfSites(t);
  const linked = path.join(path.dirname(fx.dir), 'linked');
  fx.git('worktree', 'add', '-q', '-b', 'other', linked);
  const during = gitQuestions(t);
  const heads = await during(() =>
    withRepositoryAnswers(async () => {
      const answers = [];
      for (const folder of [
        folders[0],
        path.join(linked, 'sites', 'north'),
        folders[1],
        path.join(linked, 'sites', 'east'),
      ])
        answers.push((await gitHead(folder)).branch);
      return answers;
    }),
  );
  assert.deepEqual(heads.asked, { head: 2 });
  assert.equal(heads.result[1], 'other');
  assert.equal(heads.result[3], 'other');
  assert.notEqual(heads.result[0], 'other');
  assert.equal(heads.result[2], heads.result[0]);

  // A ref that names nothing is no answer to keep: every baseline asks, and reports it as without a command.
  const missing = () => folders.map((folder) => new GitBaseline(folder, 'no-such-ref').error);
  const alone = await during(async () => missing());
  const command = await during(() => withRepositoryAnswers(missing));
  assert.equal(command.asked.ref, 4);
  assert.deepEqual(command.asked, alone.asked);
  assert.deepEqual(command.result, alone.result);
  assert.match(command.result[0], /^Cannot read baseline no-such-ref/);
});

test('paqvilo lense doctor --all asks Git once for the baseline commit and once for HEAD of a four-site repository', async (t) => {
  const site = { source: 'portal', defaultEnv: 'local', environments: { local: 'http://127.0.0.1:8787' }, mirage: {} };
  // The repository has a parent folder of its own (createFixture): Solution roots are looked for beside a repository.
  const fx = createFixture();
  ownedFixture(t).remove(() => fx.cleanup());
  fx.write('portal/website.yml', 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n');
  fx.write(
    'portal/web-pages/home/Home.webpage.yml',
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
  );
  fx.write('paqvilo.config.yml', JSON.stringify({ sites: Object.fromEntries(SITES.map((name) => [name, site])) }));
  fx.commit();
  const asked = fx.file('asked.txt');
  // Every Git process of the command appends its arguments: named and synchronous starts alike.
  fx.write(
    'record-git.mjs',
    `import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
  const original = childProcess[name];
  childProcess[name] = function (file, args, ...rest) {
    if (file === 'git') fs.appendFileSync(process.env.GIT_ANSWERS_TEST_ASKED, JSON.stringify(args) + '\\n');
    return original.call(this, file, args, ...rest);
  };
}
syncBuiltinESMExports();
`,
  );
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/i.test(key)));
  const result = await boundedCommand(t, process.execPath, [CLI, 'lense', 'doctor', '--all', '--json'], {
    cwd: fx.dir,
    env: {
      ...env,
      NODE_OPTIONS: `--import ${pathToFileURL(fx.file('record-git.mjs')).href}`,
      GIT_ANSWERS_TEST_ASKED: asked,
    },
    maxBuffer: 64 * 1024 * 1024,
  });
  const report = JSON.parse(result.stdout);
  assert.equal(report.reports.length, 4, result.stderr);
  const counts = tally(
    fs
      .readFileSync(asked, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => question(JSON.parse(line))),
  );
  assert.equal(counts.ref, 1);
  assert.equal(counts.head, 1);
  // Every site reads its own working files, when its session is made and once it is complete.
  assert.equal(counts.diff, 8);
  assert.equal(counts.untracked, 8);
});

/** Makes `link` lead to the folder `target`: a junction on Windows, which needs no privilege, a symbolic link elsewhere. */
function linkFolder(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') return false;
    throw error;
  }
}

/** Another repository of sites, on a branch of its own and one commit further. */
function otherRepository(t, branch) {
  const other = repositoryOfSites(t);
  other.fx.git('checkout', '-q', '-b', branch);
  other.fx.write('sites/north/more.yml', `adx_name: ${branch}\n`);
  other.fx.commit();
  return other;
}

/** What Git says of a folder, as a value: every read the sites of a command share, and how each one fails. */
async function answersOf(folder, profiled = false) {
  const settled = async (read) => {
    try {
      return await read();
    } catch (error) {
      return { failed: String(error.code ?? error.message) };
    }
  };
  const baseline = await GitBaseline.create(folder, 'HEAD', profiled);
  const firstLine = (text) => path.resolve(text.split(/\r?\n/)[0]);
  return {
    head: await settled(() => gitHead(folder, profiled)),
    baseline: baseline.commit,
    error: baseline.error,
    synchronous: new GitBaseline(folder, 'HEAD', undefined, profiled).commit,
    changed: [...(await baseline.changedFilesAsync())].map((file) => path.basename(file)),
    roots: await settled(async () => firstLine(readSourceGit(folder, 'site', 'roots'))),
    worktrees: await settled(async () =>
      readSourceGit(folder, 'site', 'worktrees')
        .split('\0')
        .filter((line) => line.startsWith('worktree '))
        .map((line) => path.resolve(line.slice('worktree '.length))),
    ),
  };
}
const answersOfAll = async (folders, profiled) => {
  const answers = [];
  for (const folder of folders) answers.push(await answersOf(folder, profiled));
  return answers;
};

test('a site folder reached through a link answers with the repository the link leads to', async (t) => {
  const home = repositoryOfSites(t);
  const other = otherRepository(t, 'elsewhere');
  other.fx.write('sites/north/added.txt', 'not committed\n');
  const link = home.fx.file('sites/linked');
  if (!linkFolder(other.fx.file('sites/north'), link)) return t.skip('this account cannot create a folder link');
  ownedFixture(t).remove(() => fs.rmSync(link, { force: true }));
  const [homeCommit, otherCommit] = [headCommit(home.fx.dir), headCommit(other.fx.dir)];
  assert.notEqual(otherCommit, homeCommit);
  const folders = [home.folders[0], link, home.folders[1]];

  for (const profiled of [false, true]) {
    const alone = await answersOfAll(folders, profiled);
    assert.deepEqual(
      alone.map((site) => [site.head.commit, site.head.branch === 'elsewhere', site.baseline, site.synchronous]),
      [
        [homeCommit, false, homeCommit, homeCommit],
        [otherCommit, true, otherCommit, otherCommit],
        [homeCommit, false, homeCommit, homeCommit],
      ],
    );
    assert.deepEqual(
      alone.map((site) => [site.changed, site.roots, site.worktrees]),
      [
        [[], home.fx.dir, [home.fx.dir]],
        [['added.txt'], other.fx.dir, [other.fx.dir]],
        [[], home.fx.dir, [home.fx.dir]],
      ],
    );
    // In a command each repository answers for its own folders, whichever of them is read first.
    assert.deepEqual(await withRepositoryAnswers(() => answersOfAll(folders, profiled)), alone);
    const linkedFirst = [link, ...home.folders.slice(0, 2)];
    assert.deepEqual(await withRepositoryAnswers(() => answersOfAll(linkedFirst, profiled)), [
      alone[1],
      alone[0],
      alone[2],
    ]);
  }

  // The folder a link leads to and the link share one answer: Git is asked once for each of the two repositories.
  const during = gitQuestions(t);
  const heads = await during(() =>
    withRepositoryAnswers(async () => {
      const commits = [];
      for (const folder of [link, home.folders[0], other.folders[0], home.folders[1], other.folders[1]])
        commits.push((await gitHead(folder)).commit);
      return commits;
    }),
  );
  assert.deepEqual(heads.result, [otherCommit, homeCommit, otherCommit, homeCommit, otherCommit]);
  assert.deepEqual(heads.asked, { head: 2 });
});

test('with a ceiling on the search for a repository every folder answers for itself, a linked one as its target', async (t) => {
  const home = repositoryOfSites(t);
  const other = otherRepository(t, 'elsewhere');
  const link = home.fx.file('sites/linked');
  if (!linkFolder(other.fx.file('sites/north'), link)) return t.skip('this account cannot create a folder link');
  ownedFixture(t).remove(() => fs.rmSync(link, { force: true }));
  // Git looks for a repository in the folder it starts in, and above it only below the ceiling: the folders of `home`
  // are in no repository then, its root is, and the link leads below another ceiling-free repository.
  t.after(() => delete process.env.GIT_CEILING_DIRECTORIES);
  process.env.GIT_CEILING_DIRECTORIES = home.fx.dir;
  const folders = [home.fx.dir, home.folders[0], link, other.folders[0], home.folders[1]];
  const read = async () => {
    const heads = [];
    for (const folder of folders) heads.push((await gitHead(folder))?.commit ?? null);
    return heads;
  };
  const alone = await read();
  assert.deepEqual(alone, [headCommit(home.fx.dir), null, headCommit(other.fx.dir), headCommit(other.fx.dir), null]);
  assert.deepEqual(await withRepositoryAnswers(read), alone);
  folders.reverse();
  assert.deepEqual(await withRepositoryAnswers(read), alone.toReversed());
  // The linked folder and its target are one folder to Git: one question.
  const during = gitQuestions(t);
  const linked = await during(() =>
    withRepositoryAnswers(async () => [await gitHead(link), await gitHead(other.folders[0])]),
  );
  assert.deepEqual(linked.asked, { head: 1 });
  assert.equal(linked.result[0].commit, linked.result[1].commit);
});

test('a folder Git answers differently for is asked, whatever the checkout around it answered in the command', async (t) => {
  const home = repositoryOfSites(t);
  const other = otherRepository(t, 'elsewhere');
  const [north, east, south] = home.folders;
  // A bare repository inside the checkout, the checkout's own Git folder, a file and a removed folder: above each of
  // them the nearest `.git` entry is the one of `home`, and Git answers none of them as it answers a folder of `home`.
  const bare = home.fx.file('vendor/store.git');
  execFileSync('git', ['clone', '-q', '--bare', other.fx.dir, bare], { stdio: 'ignore', windowsHide: true });
  const inside = [path.join(bare, 'refs'), bare, home.fx.file('.git'), path.join(north, 'website.yml'), south];
  // A folder longer than Windows starts a program in fails before Git is asked. The length of its path decides
  // that here (assertProcessFolder), not an attempt to start a program: the answer is the same on a volume whose
  // short names would let Windows start one there.
  if (process.platform === 'win32') {
    const long = path.join(east, ...Array.from({ length: 6 }, () => 'a'.repeat(40)));
    fs.mkdirSync(long, { recursive: true });
    inside.push(long);
  }
  const outcome = async (folder) => {
    const settled = async (read) => {
      try {
        return await read();
      } catch (error) {
        return { failed: String(error.code ?? error.message) };
      }
    };
    return {
      head: await settled(async () => (await gitHead(folder))?.commit ?? null),
      profiled: await settled(async () => (await gitHead(folder, true))?.commit ?? null),
      roots: await settled(async () => path.resolve(readSourceGit(folder, 'site', 'roots').split(/\r?\n/)[0])),
    };
  };
  const read = async () => {
    const answers = [await outcome(north)];
    for (const folder of inside) answers.push(await outcome(folder));
    return answers;
  };
  fs.rmSync(south, { recursive: true });
  const alone = await read();
  const [homeCommit, otherCommit] = [headCommit(home.fx.dir), headCommit(other.fx.dir)];
  assert.deepEqual(alone[0], { head: homeCommit, profiled: homeCommit, roots: home.fx.dir });
  // The bare repository answers with its own HEAD and has no working tree.
  assert.equal(alone[1].head, otherCommit);
  assert.equal(alone[2].head, otherCommit);
  assert.equal(typeof alone[1].roots.failed, 'string');
  assert.equal(typeof alone[3].roots.failed, 'string', 'the Git folder of a checkout is no working tree');
  assert.notEqual(alone[4].head, homeCommit, 'a file is no folder to ask Git in');
  assert.notEqual(alone[5].head, homeCommit, 'a removed folder is in no repository');
  if (process.platform === 'win32') assert.deepEqual(alone[6].head, { failed: 'ENAMETOOLONG' });
  assert.deepEqual(await withRepositoryAnswers(read), alone);
});

/** The HEAD commit the product reads in each folder, one after the other: null where Git answers that it reads none. */
async function headsOf(folders) {
  const commits = [];
  for (const folder of folders) commits.push((await gitHead(folder))?.commit ?? null);
  return commits;
}

/**
 * Leaves the Git configuration of the user out of every Git process started until the test ends: Git reads it from
 * HOME and XDG_CONFIG_HOME (git-config, FILES), which the product passes on. The product removes GIT_CONFIG_GLOBAL
 * and GIT_CONFIG_NOSYSTEM from Git's environment, so they would reach only the test's own Git. The configuration
 * of the system stays: no variable that the product passes on leaves it out.
 */
function withoutUserGitConfiguration(t) {
  const home = tempDirSync('paqvilo-git-home-');
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => {
    for (const [name, value] of Object.entries(before))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
}

/**
 * Whether Git reads the repository at `cwd` for a user who does not own it, asked by the test's own Git command in
 * the environment of this process: only where a configuration that is still read names the folder in safe.directory.
 */
function readForAnotherOwner(cwd) {
  try {
    execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
      },
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch (error) {
    assert.equal(error.status, 128, error.message);
    assert.match(error.stderr, /safe\.directory/);
    return false;
  }
}

test('a repository Git refuses to read is asked again in the same command', async (t) => {
  const { fx, folders } = repositoryOfSites(t);
  const commit = headCommit(fx.dir);
  const heads = () => headsOf(folders);
  // Git treats the repository as another user's, which safe.directory decides (git-config): a refusal where no
  // configuration of this host allows every folder. The user's configuration is left out; the system's can allow
  // it still, as the images of the hosted runners do.
  withoutUserGitConfiguration(t);
  const allowed = readForAnotherOwner(fx.dir);
  t.after(() => delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER);
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
  const refused = await heads();
  if (allowed) {
    t.diagnostic(
      'the system configuration of Git allows a repository of any owner: Git refused nothing here, and the next test has a refusal that no configuration lifts',
    );
    assert.deepEqual(
      refused,
      SITES.map(() => commit),
    );
  } else {
    assert.deepEqual(
      refused,
      SITES.map(() => null),
    );
  }
  const command = await withRepositoryAnswers(async () => {
    const during = await heads();
    delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    return { during, after: await heads() };
  });
  assert.deepEqual(command.during, refused);
  assert.deepEqual(
    command.after,
    SITES.map(() => commit),
  );
});

test('a repository in a format Git does not read is asked again in the same command', async (t) => {
  const { fx, folders } = repositoryOfSites(t);
  const commit = headCommit(fx.dir);
  const heads = () => headsOf(folders);
  // Git reads no repository whose format version it does not know (gitrepository-layout, config): it ends with an
  // error in every folder of the checkout, whatever the configuration of the host says.
  const config = fx.file('.git/config');
  const readable = fs.readFileSync(config, 'utf8');
  const unreadable = readable.replace(/^(\s*repositoryformatversion\s*=\s*)\d+/m, (line, key) => `${key}99`);
  assert.notEqual(unreadable, readable);
  fs.writeFileSync(config, unreadable);
  assert.throws(() => headCommit(fx.dir), { status: 128 });
  const refused = await heads();
  assert.deepEqual(
    refused,
    SITES.map(() => null),
  );
  const during = gitQuestions(t);
  const command = await during(() =>
    withRepositoryAnswers(async () => {
      const unread = await heads();
      fs.writeFileSync(config, readable);
      return { during: unread, after: await heads() };
    }),
  );
  assert.deepEqual(command.result.during, refused);
  assert.deepEqual(
    command.result.after,
    SITES.map(() => commit),
  );
  // Every refusal was Git's own, and the first answer after them is kept for the other sites.
  assert.deepEqual(command.asked, { head: SITES.length + 1 });
});

test('paqvilo lense doctor --all reports each site on the repository its source folder is in, through a link too', async (t) => {
  const site = (source) => ({ source, defaultEnv: 'local', environments: { local: 'http://127.0.0.1:8787' } });
  const portal = (fx, name) => {
    fx.write('portal/website.yml', `adx_name: ${name}\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n`);
    fx.write(
      'portal/web-pages/home/Home.webpage.yml',
      'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
    );
  };
  const [home, first, second] = [createFixture(), createFixture(), createFixture()];
  for (const fx of [home, first, second]) ownedFixture(t).remove(() => fx.cleanup());
  portal(home, 'Home');
  home.write('.gitignore', 'first\nsecond\n');
  home.write('three.yml', JSON.stringify({ sites: { own: site('portal'), a: site('first'), c: site('second') } }));
  home.commit();
  for (const [fx, name] of [
    [first, 'first'],
    [second, 'second'],
  ]) {
    fx.git('checkout', '-q', '-b', name);
    portal(fx, name);
    fx.commit();
    if (!linkFolder(fx.file('portal'), home.file(name))) return t.skip('this account cannot create a folder link');
    ownedFixture(t).remove(() => fs.rmSync(home.file(name), { force: true }));
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/i.test(key)));
  const result = await boundedCommand(
    t,
    process.execPath,
    [CLI, 'lense', 'doctor', '--all', '--config', 'three.yml', '--json'],
    { cwd: home.dir, env, maxBuffer: 64 * 1024 * 1024 },
  );
  const report = JSON.parse(String(result.stdout));
  assert.deepEqual(
    report.reports.map((entry) => [entry.site, entry.lenseReady, entry.baseline.commit, entry.errors]),
    [
      ['own', true, headCommit(home.dir), []],
      ['a', true, headCommit(first.dir), []],
      ['c', true, headCommit(second.dir), []],
    ],
    result.stderr,
  );
  assert.equal(report.ready, true);
  assert.equal(result.status, 0);
});

test('a command asks Git once about folders in no repository, and nothing answers for a Git that gives no answer', async (t) => {
  const folder = (name) => {
    const made = tempDirSync(`paqvilo-no-repository-${name}-`);
    ownedFixture(t).remove(() => fs.rmSync(made, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    return made;
  };
  const [first, second, third] = [folder('a'), folder('b'), folder('c')];
  // Git finds no repository from here either, but the files do not show it: an empty `.git` folder is no repository,
  // so Git looks further up, and every command for this folder is a Git process. It gives the answers to compare with.
  const asked = folder('asked');
  fs.mkdirSync(path.join(asked, '.git'));
  const total = (questions) => Object.values(questions).reduce((sum, count) => sum + count, 0);
  const named = (text, at) => (typeof text === 'string' ? text.replaceAll(at, '<folder>') : text);
  /** Everything a session reads of Git for its source folder. */
  const read = async (at) => {
    const state = (baseline) => ({
      available: baseline.available,
      commit: baseline.commit,
      error: named(baseline.error, at),
      unborn: baseline.unborn,
      outsideRepository: baseline.outsideRepository,
    });
    const created = await GitBaseline.create(at, 'HEAD');
    const fork = await GitBaseline.create(at, 'merge-base:main', true);
    let roots;
    try {
      roots = readSourceGit(at, 'site', 'roots');
    } catch (error) {
      roots = named(error.message, at);
    }
    return {
      created: state(created),
      constructed: state(new GitBaseline(at, 'HEAD')),
      fork: state(fork),
      invalid: state(new GitBaseline(at, '-not-a-ref')),
      head: await gitHead(at),
      profiledHead: await gitHead(at, true),
      directories: await gitDirectories(at),
      changed: [...(await created.changedFilesAsync())],
      updated: await created.checkForUpdate(),
      roots,
    };
  };
  const during = gitQuestions(t);
  // Git's search ends at the folder of the temporary folders, whatever this machine has above it.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  t.after(() => {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  });
  process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync.native(path.dirname(first));

  const reference = await during(() => read(asked));
  assert.equal(
    reference.result.created.error,
    'Cannot read baseline HEAD: not a Git repository; baseline comparison skipped',
  );
  assert.equal(reference.result.created.outsideRepository, true);
  assert.equal(reference.result.head, null);
  assert.equal(reference.result.directories, null);
  assert.ok(total(reference.asked) >= 10, JSON.stringify(reference.asked));

  // Outside a command Git is asked every time, as for a repository: a session that runs on is never told "no
  // repository" for a Git that has stopped answering.
  const one = await during(() => read(first));
  assert.deepEqual(one.result, reference.result);
  assert.ok(total(one.asked) > 1, JSON.stringify(one.asked));
  const two = await during(() => read(second));
  assert.deepEqual(two.result, reference.result);
  assert.equal(total(two.asked), total(one.asked));

  // Above the temporary folder this machine may have a repository (a home folder under Git) or another file system
  // (a temporary folder in memory). Only Git knows where its search ends then, and a command asks it every time too.
  const shown = (() => {
    const start = fs.realpathSync.native(first);
    for (let dir = start; ; dir = path.dirname(dir)) {
      if (fs.statSync(dir).dev !== fs.statSync(start).dev) return false;
      if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'HEAD'))) return false;
      if (path.dirname(dir) === dir) return true;
    }
  })();
  // A command asks Git once: it answers that the folder is in no repository, and the command's other questions about
  // folders the files show to be in none get that answer. The next command asks again.
  for (const folders of [[third], [first, third]]) {
    const inCommand = await during(() =>
      withRepositoryAnswers(async () => {
        const results = [];
        for (const folder of folders) results.push(await read(folder));
        return results;
      }),
    );
    assert.deepEqual(
      inCommand.result,
      folders.map(() => reference.result),
    );
    if (shown) assert.equal(total(inCommand.asked), 1, JSON.stringify(inCommand.asked));
    else assert.equal(total(inCommand.asked), folders.length * total(one.asked));
  }

  // A Git that gives no answer is asked again by every question of a command, and never answered for.
  const searched = process.env.PATH;
  t.after(() => {
    process.env.PATH = searched;
  });
  const missing = await during(() =>
    withRepositoryAnswers(async () => {
      // Git answered this command once.
      const answered = new GitBaseline(first, 'HEAD').error;
      process.env.PATH = first;
      try {
        return [answered, new GitBaseline(first, 'HEAD').error, new GitBaseline(third, 'HEAD').error];
      } finally {
        process.env.PATH = searched;
      }
    }),
  );
  assert.equal(missing.result[0], reference.result.constructed.error);
  for (const error of missing.result.slice(1)) assert.match(error, /^Cannot read baseline HEAD: Git was not found\./);
  const unanswered = { killed: true, signal: 'SIGTERM', code: null };
  const silent = t.mock.method(childProcess, 'execFile', (_file, _args, _options, callback) => {
    queueMicrotask(() => callback(Object.assign(new Error('killed'), unanswered), '', ''));
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  try {
    await withRepositoryAnswers(async () => {
      for (const folder of [first, third, first]) await assert.rejects(gitHead(folder), unanswered);
    });
  } finally {
    silent.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await withRepositoryAnswers(() => gitHead(first)), null);

  // A folder that became a repository is one from the next read on.
  execFileSync('git', ['init', '-q', second], { stdio: 'ignore', windowsHide: true });
  const initialised = await during(async () => new GitBaseline(second, 'HEAD'));
  assert.equal(initialised.result.error, 'Cannot read baseline HEAD: the repository has no commits yet');
  assert.ok(total(initialised.asked) >= 2);
  // A folder inside it, and one a link leads to, are answered by the repository as well.
  fs.mkdirSync(path.join(second, 'inner'));
  assert.equal(
    new GitBaseline(path.join(second, 'inner'), 'HEAD').error,
    'Cannot read baseline HEAD: the repository has no commits yet',
  );
  const link = path.join(third, 'linked');
  if (linkFolder(path.join(second, 'inner'), link)) {
    ownedFixture(t).remove(() => fs.rmSync(link, { force: true }));
    assert.equal(new GitBaseline(link, 'HEAD').error, 'Cannot read baseline HEAD: the repository has no commits yet');
  }
});
