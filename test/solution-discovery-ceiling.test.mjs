// @test-kind compatibility: git(1) GIT_CEILING_DIRECTORIES ("Git will not chdir up into these directories while looking for a repository directory", never excluding the folder it starts in); the Solution discovery reads the neighbours of the checkout that Git finds for the portal under the same variable, and each case is held against the installed Git's own answer
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { discoverSolutionRoots } from '../mirage/lib/solution-roots.mjs';
import { repositoryFolder } from '../lense/git.mjs';
import { discoverExtracts } from '../lense/commands/list.mjs';
import { siteSolutionRoots } from '../lense/resolved-catalogue.mjs';
import { tempDirSync } from './fixture.mjs';

const SOLUTION =
  '<ImportExportXml><SolutionManifest><UniqueName>Outside</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed></SolutionManifest></ImportExportXml>';

// A portal two folders below the root of a repository, and an unpacked Solution beside that repository.
function fixture(t) {
  const work = tempDirSync('paqvilo-discovery-ceiling-');
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const outer = path.join(work, 'outer'),
    inner = path.join(outer, 'inner'),
    portal = path.join(inner, 'portal'),
    solution = path.join(work, 'zz-solution');
  fs.mkdirSync(portal, { recursive: true });
  fs.writeFileSync(path.join(portal, 'website.yml'), 'adx_websiteid: site\nadx_name: Site');
  fs.mkdirSync(path.join(solution, 'Other'), { recursive: true });
  fs.writeFileSync(path.join(solution, 'Other', 'Solution.xml'), SOLUTION);
  execFileSync('git', ['init', '--quiet', outer], { stdio: 'ignore' });
  return { work, outer, inner, portal, solution };
}

// Runs `work` with GIT_CEILING_DIRECTORIES set to `ceilings` (unset for null), and puts back what it was.
async function withCeilings(ceilings, work) {
  const before = process.env.GIT_CEILING_DIRECTORIES;
  if (ceilings === null) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = ceilings.join(path.delimiter);
  try {
    return await work();
  } finally {
    if (before === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = before;
  }
}

// Where the installed Git finds the working tree of `folder` under the variables of this process, or null.
function gitToplevel(folder) {
  try {
    const answer = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: folder,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return fs.realpathSync.native(answer.trim());
  } catch (error) {
    assert.equal(error.status, 128, `Git answers that ${folder} is in no repository`);
    return null;
  }
}

test('Solution discovery reads the neighbours of the checkout that Git finds under GIT_CEILING_DIRECTORIES', async (t) => {
  const fx = fixture(t);
  // [ceilings, whether the outer repository is the portal's checkout]
  const cases = [
    // Without a ceiling, and with one that is not a parent of the portal, the repository above is the checkout.
    [null, true],
    [[fx.work], true],
    [[fx.solution], true],
    // The folder Git starts in is never excluded, and it holds no repository: the search goes on above it.
    [[fx.portal], true],
    // A ceiling between the portal and the repository, and the repository's own folder as the ceiling, end the search.
    [[fx.inner], false],
    [[fx.outer], false],
    [[fx.work, fx.inner], false],
    // A ceiling that is not an absolute path is left out.
    [['inner'], true],
  ];
  for (const [ceilings, found] of cases) {
    const label = `ceilings ${ceilings === null ? 'unset' : ceilings.map((dir) => path.relative(fx.work, dir) || '.').join(', ')}`;
    await withCeilings(ceilings, async () => {
      const checkout = found ? fx.outer : null;
      assert.equal(gitToplevel(fx.portal), checkout, `${label}: Git's answer`);
      assert.equal(repositoryFolder(fx.portal), checkout, `${label}: the checkout the discovery reads beside`);
      const expected = found ? [fx.solution] : [];
      assert.deepEqual(await discoverSolutionRoots(fx.portal), expected, `${label}: discovered roots`);
      // The catalogue report and the list command ask through this.
      assert.deepEqual(
        await siteSolutionRoots({ sourceDir: fx.portal, mirageConfig: {} }),
        { roots: expected, source: 'discovered' },
        label,
      );
    });
  }
});

test('a portal that is a checkout of its own keeps its neighbours whatever lies above, with and without a ceiling', async (t) => {
  const fx = fixture(t);
  // The portal's folder becomes a repository inside the outer one; a Solution lies beside it.
  execFileSync('git', ['init', '--quiet', fx.portal], { stdio: 'ignore' });
  const beside = path.join(fx.inner, 'aa-solution');
  fs.mkdirSync(path.join(beside, 'Other'), { recursive: true });
  fs.writeFileSync(path.join(beside, 'Other', 'Solution.xml'), SOLUTION.replace('Outside', 'Beside'));
  for (const ceilings of [null, [fx.inner], [fx.outer]])
    await withCeilings(ceilings, async () => {
      assert.equal(gitToplevel(fx.portal), fx.portal);
      assert.equal(repositoryFolder(fx.portal), fx.portal);
      assert.deepEqual(await discoverSolutionRoots(fx.portal), [beside]);
    });
});

test('a .git entry that is no repository is not the checkout: the discovery looks where Git looks', async (t) => {
  const fx = fixture(t);
  const marker = path.join(fx.inner, '.git');
  const besideInner = path.join(fx.outer, 'aa-solution');
  fs.mkdirSync(path.join(besideInner, 'Other'), { recursive: true });
  fs.writeFileSync(path.join(besideInner, 'Other', 'Solution.xml'), SOLUTION.replace('Outside', 'Beside'));
  const folder = (...names) => {
    fs.mkdirSync(marker);
    for (const name of names) {
      if (name.endsWith('/')) fs.mkdirSync(path.join(marker, name));
      else fs.writeFileSync(path.join(marker, name), 'ref: refs/heads/main\n');
    }
  };
  // [what the .git entry of the folder between the portal and the repository is, ceilings, the checkout Git finds]
  const cases = [
    // A folder that is no repository: Git goes on above it, to the repository or to the ceiling.
    ['an empty folder', () => folder(), null, fx.outer],
    ['a folder with a HEAD alone', () => folder('HEAD'), null, fx.outer],
    ['a folder with objects and refs but no HEAD', () => folder('objects/', 'refs/'), null, fx.outer],
    ['an empty folder below a ceiling', () => folder(), [fx.outer], null],
    // A repository of its own, as a folder and as a file that names one.
    ['a repository', () => execFileSync('git', ['init', '--quiet', fx.inner], { stdio: 'ignore' }), null, fx.inner],
    [
      'a file that names the Git folder of the repository above',
      () => fs.writeFileSync(marker, `gitdir: ${path.join(fx.outer, '.git')}\n`),
      null,
      fx.inner,
    ],
    // A file that names no repository: Git ends there with an error, and looks no further.
    ['a file that is no gitfile', () => fs.writeFileSync(marker, 'not a gitfile\n'), null, null],
    [
      'a file that names a folder that is no repository',
      () => fs.writeFileSync(marker, `gitdir: ${fx.solution}\n`),
      null,
      null,
    ],
  ];
  for (const [label, make, ceilings, checkout] of cases) {
    fs.rmSync(marker, { recursive: true, force: true });
    make();
    await withCeilings(ceilings, async () => {
      assert.equal(gitToplevel(fx.portal), checkout, `${label}: Git's answer`);
      assert.equal(repositoryFolder(fx.portal), checkout, `${label}: the checkout the discovery reads beside`);
      let expected = [];
      if (checkout === fx.outer) expected = [fx.solution];
      else if (checkout === fx.inner) expected = [besideInner];
      assert.deepEqual(await discoverSolutionRoots(fx.portal), expected, `${label}: discovered roots`);
      assert.deepEqual(
        await siteSolutionRoots({ sourceDir: fx.portal, mirageConfig: {} }),
        { roots: expected, source: 'discovered' },
        label,
      );
    });
  }
});

test('a HEAD entry above the portal separates the search only where Git takes its folder for a repository', async (t) => {
  const fx = fixture(t);
  const entry = (name) => path.join(fx.inner, name);
  // [what the folder between the portal and the repository holds, the checkout Git finds]
  const cases = [
    // A HEAD entry alone makes no repository of its folder: Git goes on above it.
    ['a HEAD file', () => fs.writeFileSync(entry('HEAD'), 'ref: refs/heads/main\n'), fx.outer],
    ['a HEAD folder', () => fs.mkdirSync(entry('HEAD')), fx.outer],
    [
      'a HEAD file with objects alone',
      () => {
        fs.writeFileSync(entry('HEAD'), 'ref: refs/heads/main\n');
        fs.mkdirSync(entry('objects'));
      },
      fx.outer,
    ],
    // With objects and refs the folder is a repository without a working tree: Git ends there, and finds no checkout.
    [
      'a HEAD file with objects and refs',
      () => {
        fs.writeFileSync(entry('HEAD'), 'ref: refs/heads/main\n');
        for (const name of ['objects', 'refs']) fs.mkdirSync(entry(name));
      },
      null,
    ],
  ];
  for (const [label, make, checkout] of cases) {
    for (const name of ['HEAD', 'objects', 'refs']) fs.rmSync(entry(name), { recursive: true, force: true });
    make();
    await withCeilings(null, async () => {
      assert.equal(gitToplevel(fx.portal), checkout, `${label}: Git's answer`);
      assert.equal(repositoryFolder(fx.portal), checkout, `${label}: the checkout the discovery reads beside`);
      const expected = checkout ? [fx.solution] : [];
      assert.deepEqual(await discoverSolutionRoots(fx.portal), expected, `${label}: discovered roots`);
    });
  }
});

test('a folder above the portal is a repository to the search exactly where it is one to Git', async (t) => {
  const fx = fixture(t);
  const common = path.join(fx.work, 'common');
  const REF = 'ref: refs/heads/main\n';
  const posix = process.platform !== 'win32';
  // What a layout puts into the folder `at`: a HEAD, then objects and refs unless it says otherwise.
  const withHead = (text) => (at) => {
    fs.writeFileSync(path.join(at, 'HEAD'), text);
    for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(at, name));
  };
  const withEntries = (entries) => (at) => {
    fs.writeFileSync(path.join(at, 'HEAD'), REF);
    for (const [name, make] of Object.entries(entries)) make(path.join(at, name));
  };
  const folder = (entry) => fs.mkdirSync(entry);
  const file = (mode) => (entry) => fs.writeFileSync(entry, '', { mode });
  const shared = (names) => () => {
    for (const name of names) fs.mkdirSync(path.join(common, name), { recursive: true });
  };
  const names = (text) => (at) => (entry) => fs.writeFileSync(entry, text(at));
  const worktree =
    (text, make = shared(['objects', 'refs'])) =>
    (at) => {
      make();
      fs.writeFileSync(path.join(at, 'HEAD'), REF);
      names(text)(at)(path.join(at, 'commondir'));
    };
  // [the layout, how it is made in a folder, what Git makes of that folder]: 'repository', 'nothing' (Git goes on
  // above it) or 'error' (Git ends without an answer).
  const layouts = [
    ['a HEAD that names a ref', withHead(REF), 'repository'],
    ['a HEAD that names a ref without a space', withHead('ref:refs/heads/main'), 'repository'],
    ['a HEAD that names a ref after tabs', withHead('ref:\t \trefs/heads/main\n'), 'repository'],
    ['a HEAD of a commit', withHead(`${'a'.repeat(40)}\n`), 'repository'],
    [
      'a HEAD of a commit in capitals, without a line end',
      withHead('0123456789ABCDEF0123456789ABCDEF01234567'),
      'repository',
    ],
    ['a HEAD of a commit with text after it', withHead(`${'a'.repeat(40)} trailing\n`), 'repository'],
    ['a HEAD of a longer commit name', withHead(`${'a'.repeat(64)}\n`), 'repository'],
    ['a HEAD of other text', withHead('garbage\n'), 'nothing'],
    ['an empty HEAD', withHead(''), 'nothing'],
    ['a HEAD that names a ref outside refs', withHead('ref: heads/main\n'), 'nothing'],
    ['a HEAD that begins with a space', withHead(` ${REF}`), 'nothing'],
    ['a HEAD of 39 digits', withHead(`${'a'.repeat(39)}\n`), 'nothing'],
    [
      'a HEAD that names its ref after more than Git reads',
      withHead(`ref:${' '.repeat(300)}refs/heads/main\n`),
      'nothing',
    ],
    [
      'a HEAD folder',
      (at) => ['HEAD', 'objects', 'refs'].forEach((name) => fs.mkdirSync(path.join(at, name))),
      'nothing',
    ],
    ['no objects', withEntries({ refs: folder }), 'nothing'],
    ['no refs', withEntries({ objects: folder }), 'nothing'],
    [
      'no refs in the folder a worktree shares',
      worktree((at) => `${path.relative(at, common)}\n`, shared(['objects'])),
      'nothing',
    ],
    [
      'a worktree that shares a folder which is not there',
      worktree(
        () => '../nowhere\n',
        () => {},
      ),
      'nothing',
    ],
    [
      'a worktree that shares a folder, named from its own',
      worktree((at) => `${path.relative(at, common)}\r\n`),
      'repository',
    ],
    ['a worktree that shares a folder, named in full', worktree(() => common), 'repository'],
    ['a worktree whose commondir file is empty', worktree(() => ''), 'error'],
    [
      'a commondir folder',
      (at) =>
        ['objects', 'refs', 'commondir'].forEach((name) => fs.mkdirSync(path.join(at, name))) ?? withEntries({})(at),
      'error',
    ],
    // What a file system without links and modes cannot hold.
    ...(posix
      ? [
          [
            'a HEAD link into refs',
            withEntries({ HEAD: (entry) => relink(entry, 'refs/heads/main'), objects: folder, refs: folder }),
            'repository',
          ],
          [
            'a HEAD link to another file that names a ref',
            withEntries({
              real: (entry) => fs.writeFileSync(entry, REF),
              HEAD: (entry) => relink(entry, 'real'),
              objects: folder,
              refs: folder,
            }),
            'nothing',
          ],
          [
            'a commondir link to nothing',
            withEntries({ objects: folder, refs: folder, commondir: (entry) => fs.symlinkSync('nowhere', entry) }),
            'error',
          ],
          ['objects that is a file', withEntries({ objects: file(0o644), refs: folder }), 'nothing'],
          ['objects that is a file one may run', withEntries({ objects: file(0o755), refs: folder }), 'repository'],
          ['refs that is a file one may run', withEntries({ objects: folder, refs: file(0o755) }), 'repository'],
        ]
      : []),
    // The administrator may enter any folder.
    ...(posix && process.getuid() !== 0
      ? [
          [
            'objects that nobody may enter',
            withEntries({ objects: (entry) => fs.mkdirSync(entry, { mode: 0o600 }), refs: folder }),
            'nothing',
          ],
        ]
      : []),
  ];
  // A link replaces the HEAD file that every layout begins with.
  function relink(entry, target) {
    fs.rmSync(entry, { force: true });
    fs.symlinkSync(target, entry);
  }
  // Where the layout stands: in the folder between the portal and the repository, or in its `.git` folder.
  const places = {
    'the folder itself': { at: fx.inner, found: { repository: null, nothing: fx.outer, error: null } },
    'its .git folder': {
      at: path.join(fx.inner, '.git'),
      found: { repository: fx.inner, nothing: fx.outer, error: null },
    },
  };
  const clear = (entry) => {
    if (fs.lstatSync(entry, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(entry, 0o755);
    fs.rmSync(entry, { recursive: true, force: true });
  };
  for (const [place, { at, found }] of Object.entries(places))
    for (const [layout, make, kind] of layouts) {
      const label = `${layout}, in ${place}`;
      for (const name of ['HEAD', 'objects', 'refs', 'commondir', 'real', '.git']) clear(path.join(fx.inner, name));
      clear(common);
      fs.mkdirSync(at, { recursive: true });
      make(at);
      await withCeilings(null, async () => {
        assert.equal(gitToplevel(fx.portal), found[kind], `${label}: Git's answer`);
        assert.equal(repositoryFolder(fx.portal), found[kind], `${label}: the checkout the discovery reads beside`);
      });
    }
});

test('the extract listing starts at the checkout that Git finds under GIT_CEILING_DIRECTORIES', async (t) => {
  const fx = fixture(t);
  // Two extracts in the repository: the portal's own folder and one beside the folder that holds it.
  const second = path.join(fx.outer, 'second');
  for (const extract of [fx.portal, second]) fs.mkdirSync(path.join(extract, 'web-pages'), { recursive: true });
  const cases = [
    [null, [fx.portal, second]],
    [[fx.work], [fx.portal, second]],
    // A ceiling between the start folder and the repository: no checkout, so the start folder alone is listed.
    [[fx.outer], [fx.portal]],
    [[fx.work, fx.outer], [fx.portal]],
  ];
  for (const [ceilings, expected] of cases)
    await withCeilings(ceilings, async () => {
      const label = `ceilings ${ceilings === null ? 'unset' : ceilings.map((dir) => path.relative(fx.work, dir) || '.').join(', ')}`;
      const root = gitToplevel(fx.inner) ?? fx.inner;
      assert.equal(root, expected.length === 2 ? fx.outer : fx.inner, `${label}: Git's answer`);
      assert.equal(repositoryFolder(fx.inner) ?? fx.inner, root, `${label}: the checkout of the discovery`);
      const listed = discoverExtracts(fx.inner).map((extract) => fs.realpathSync.native(extract));
      assert.deepEqual(listed.sort(), [...expected].sort(), `${label}: listed extracts`);
    });
});

test('a .git file longer than Git reads names no repository, whatever its text names', async (t) => {
  const fx = fixture(t);
  // A gitfile that names the Git folder of the repository above, as the case that is the checkout does; the line ends
  // after the name make it one byte longer than Git reads (setup.c read_gitfile_gently, 1 MiB).
  const text = `gitdir: ${path.join(fx.outer, '.git')}\n`;
  fs.writeFileSync(path.join(fx.inner, '.git'), text.padEnd((1 << 20) + 1, '\n'));
  await withCeilings(null, async () => {
    assert.equal(gitToplevel(fx.portal), null, "Git's answer");
    assert.equal(repositoryFolder(fx.portal), null, 'the checkout the discovery reads beside');
    assert.deepEqual(await discoverSolutionRoots(fx.portal), []);
  });
  // With one byte less it is the file Git reads, and the folder that holds it is the checkout.
  fs.writeFileSync(path.join(fx.inner, '.git'), text.padEnd(1 << 20, '\n'));
  await withCeilings(null, async () => {
    assert.equal(gitToplevel(fx.portal), fx.inner, "Git's answer at the limit");
    assert.equal(repositoryFolder(fx.portal), fx.inner, 'the checkout at the limit');
  });
});
