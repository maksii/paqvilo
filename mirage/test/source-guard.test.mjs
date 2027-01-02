// @test-kind contract: an expected console message or page error with a sourceGuard applies only while the portal sources hold its defect; invented sources.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { observeContext, runAcceptance } from '../acceptance-api.mjs';
import { applySourceGuards, validateSourceGuard } from '../lib/source-guard.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';

const WIDGET = 'web-files/widget.js';

async function sources(t, files) {
  const dir = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'source-guard-')));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const write = async (name, content) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  };
  for (const [name, content] of Object.entries(files)) await write(`portal/${name}`, content);
  return { dir, root: path.join(dir, 'portal'), write };
}

const entry = (sourceGuard, id) => ({
  message: 'Sample widget: no data',
  evidence: 'invented',
  sourceGuard,
  ...(id ? { id } : {}),
});
const reasons = async (root, ...guards) => {
  const { unneeded } = await applySourceGuards({ expectedConsole: guards.map((guard) => entry(guard)) }, [root]);
  return Object.fromEntries(unneeded.map(({ id, reason }) => [id, reason]));
};

test('a guard holds while the file has the defect, whatever its line ends', async (t) => {
  const { root } = await sources(t, { [WIDGET]: "const bar = find('footer');\r\nbar.show();\r\n" });
  const guards = [
    { file: WIDGET, contains: "find('footer');\nbar.show" },
    { file: WIDGET, contains: /find\('(?:footer|aside)'\)/g },
    { file: WIDGET, notContains: 'if (bar)' },
    { file: ['web-files/gone.js', WIDGET], contains: 'footer' },
    [
      { file: WIDGET, contains: 'footer' },
      { file: WIDGET, notContains: /if \(bar\)/ },
    ],
  ];
  assert.deepEqual(await reasons(root, ...guards), {});
});

test('a fixed or deleted source ends the entry with the reason', async (t) => {
  const { root } = await sources(t, { [WIDGET]: 'if (bar) bar.show();' });
  const guards = [
    { file: WIDGET, contains: 'footer' },
    { file: WIDGET, notContains: 'if (bar)' },
    { file: 'web-files/gone.js', notContains: 'if (bar)' },
    [
      { file: WIDGET, contains: 'bar' },
      { file: WIDGET, contains: /aside/i },
    ],
  ];
  assert.deepEqual(await reasons(root, ...guards), {
    'expected-console-1': 'web-files/widget.js no longer contains "footer"',
    'expected-console-2': 'web-files/widget.js now contains "if (bar)"',
    'expected-console-3': 'the sources have no file web-files/gone.js',
    'expected-console-4': 'web-files/widget.js no longer contains /aside/i',
  });
});

test('the entries that stay keep the id of their place in the list', async (t) => {
  const { root } = await sources(t, { [WIDGET]: 'footer' });
  const gone = entry({ file: WIDGET, contains: 'aside' });
  const { active, unneeded } = await applySourceGuards(
    { expectedConsole: [gone, entry({ file: WIDGET, contains: 'footer' })], expectedPageErrors: [] },
    [root],
  );
  assert.deepEqual(
    active.expectedConsole.map(({ id }) => id),
    ['expected-console-2'],
  );
  assert.equal(
    unneeded[0].message,
    'Allowance no longer needed: web-files/widget.js no longer contains "aside". Delete expected-console-1 from expectedConsole.',
  );
});

// @test-kind security: a guard reads files inside the named source folders only
test('a guard cannot leave the source folders, by its path or through a link', async (t) => {
  const { dir, root, write } = await sources(t, { [WIDGET]: 'footer' });
  for (const file of ['../secret.txt', 'a/../../secret.txt', '/etc/hosts', 'C:/secret.txt', 'a\\b.js', './a.js', ''])
    assert.throws(
      () => validateSourceGuard('expectedConsole[0].sourceGuard', { file, contains: 'x' }),
      /expectedConsole\[0\]\.sourceGuard\.file must be a path inside the source folders/,
      file,
    );
  await write('outside/secret.txt', 'footer');
  await fs.symlink(path.join(dir, 'outside'), path.join(root, 'linked'), 'junction');
  await assert.rejects(reasons(root, { file: 'linked/secret.txt', contains: 'footer' }), /leads out of its source/);
});

test('an unusable guard is refused before anything runs', async () => {
  const refused = (guard, problem) => assert.throws(() => validateSourceGuard('guard', guard), problem);
  refused(null, /guard takes an options object/);
  refused([], /must not be an empty list/);
  refused({ file: WIDGET }, /needs either contains or notContains/);
  refused({ file: WIDGET, contains: 'a', notContains: 'b' }, /needs either contains or notContains/);
  refused({ file: WIDGET, contains: '' }, /a text or a regular expression/);
  refused({ file: WIDGET, contain: 'a' }, /did you mean 'contains'/);
  const run = (options) =>
    runAcceptance({
      localUrl: 'http://127.0.0.1:9',
      outputDir: path.join(os.tmpdir(), 'never-written'),
      flows: [{ name: 'Home', steps: [{ action: 'navigate', path: '/' }] }],
      ...options,
    });
  const expectedConsole = [entry({ file: WIDGET, contains: 'footer' })];
  await assert.rejects(run({ expectedConsole }), /needs sourceRoots/);
  await assert.rejects(run({ expectedConsole, sourceRoots: 'portal' }), /sourceRoots must be a list/);
  await assert.rejects(
    run({ expectedConsole, sourceRoots: [path.join(os.tmpdir(), 'no-such-sources')] }),
    /cannot be read \(ENOENT\)/,
  );
  await assert.rejects(run({ expectedConsole: [entry({ file: '../x', contains: 'a' })] }), /inside the source folders/);
});

test('observeContext lists an entry that is no longer needed, and fails for it with strict only', async (t) => {
  const { root } = await sources(t, { [WIDGET]: 'if (bar) bar.show();' });
  const report = async (options) => {
    const context = Object.assign(new EventEmitter(), {
      pages: () => [],
      newCDPSession: async () => assert.fail('no page was opened'),
    });
    const observation = await observeContext(context, {
      origin: 'http://127.0.0.1:3000',
      expectedConsole: [entry({ file: WIDGET, contains: 'footer' }, 'widget-footer')],
      sourceRoots: [root],
      ...options,
    });
    await observation.close();
    return observation.result();
  };
  const lenient = await report();
  assert.deepEqual(lenient.failures, ['pages']);
  assert.deepEqual(
    lenient.allowancesNoLongerNeeded.map(({ id, list }) => [id, list]),
    [['widget-footer', 'expectedConsole']],
  );
  assert.deepEqual((await report({ strict: true })).failures, ['pages', 'allowancesNoLongerNeeded']);
  await assert.rejects(report({ strict: 1 }), /strict must be true or false/);
  await assert.rejects(report({ sourceRoots: undefined }), /needs sourceRoots/);
});
