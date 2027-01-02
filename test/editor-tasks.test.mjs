// @test-kind contract: `init --check` judges the patterns of editor tasks that wait for a development command
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_BACKGROUND, DEV_PROBLEM_MATCHER, DEV_READY } from '../lense/dev-messages.mjs';
import { editorTaskFindings } from '../lense/editor-tasks.mjs';
import { checkProject } from '../lense/project-check.mjs';
import { prepareProject } from '../lense/project-scaffold.mjs';
import { tempDir } from './fixture.mjs';

async function folder(t, tasks, scripts) {
  const directory = await tempDir('paqvilo-tasks-');
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.mkdir(path.join(directory, '.vscode'));
  // An editor file may hold comments and trailing commas.
  const body = `// tasks\n${JSON.stringify({ version: '2.0.0', tasks }, null, 2).replace(/\n]\s*}$/, ',\n],\n}')}`;
  await fs.writeFile(path.join(directory, '.vscode', 'tasks.json'), body);
  if (scripts) await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts }));
  return directory;
}

const waits = (patterns) => ({ ...DEV_PROBLEM_MATCHER, background: { ...DEV_BACKGROUND, ...patterns } });
const cli = (label, args, patterns = {}) => ({
  label,
  type: 'process',
  command: 'node',
  args: ['${workspaceFolder}/node_modules/paqvilo/bin/paqvilo.mjs', ...args],
  isBackground: true,
  problemMatcher: waits(patterns),
});
const judged = async (t, tasks, scripts) =>
  editorTaskFindings(await folder(t, tasks, scripts)).map(({ kind, severity, text }) => [
    /^task "([^"]*)"/.exec(text)[1],
    kind,
    severity,
  ]);

test('a ready pattern that cannot match the ready line of the started tool is a finding', async (t) => {
  const directory = await folder(t, [cli('never', ['mirage', 'dev'], { endsPattern: '^this line never appears$' })]);
  const [finding, ...rest] = editorTaskFindings(directory);
  assert.deepEqual(rest, []);
  assert.equal(finding.file, '.vscode/tasks.json');
  assert.equal(finding.severity, 'error');
  assert.ok(finding.line > 1);
  for (const part of ['"never"', '^this line never appears$', 'PAQVILO READY mirage <origin>'])
    assert.ok(finding.text.includes(part), part);
  assert.ok(finding.text.includes(JSON.stringify(DEV_BACKGROUND.endsPattern)));
  const report = checkProject(directory, { processEnv: {} });
  assert.equal(report.ok, false);
  assert.equal(report.todo.filter((item) => item.kind === 'editor-ready-pattern').length, 1);
});

test('wording that is not promised, the other tool and unreadable patterns are findings', async (t) => {
  const prose = DEV_READY.replaceAll('.', '\\.');
  assert.deepEqual(
    await judged(t, [
      cli('prose', ['lense', 'dev'], { endsPattern: prose }),
      cli('other tool', ['mirage', 'dev'], { endsPattern: '^PAQVILO READY lense ' }),
      cli('invalid', ['lense', 'dev'], { endsPattern: '(' }),
      cli('only one pattern', ['lense', 'dev'], { beginsPattern: undefined }),
      cli('begins late', ['lense', 'dev'], { beginsPattern: '^never$' }),
      { ...cli('object form', ['mirage', 'dev']), problemMatcher: [waits({ endsPattern: { regexp: '^x$' } })] },
    ]),
    [
      ['prose', 'editor-ready-pattern', 'warning'],
      ['other tool', 'editor-ready-pattern', 'error'],
      ['invalid', 'editor-ready-pattern', 'error'],
      ['only one pattern', 'editor-begin-pattern', 'error'],
      ['begins late', 'editor-begin-pattern', 'warning'],
      ['object form', 'editor-ready-pattern', 'error'],
    ],
  );
});

test('patterns of a project that match the line pass, whatever origin or port they spell out', async (t) => {
  assert.deepEqual(
    await judged(t, [
      cli('own port', ['mirage', 'dev', '--port', '9911'], {
        endsPattern: '^PAQVILO READY mirage http://127\\.0\\.0\\.1:9911$',
      }),
      cli('own origin', ['lense', 'dev'], { endsPattern: 'READY lense https://contoso\\.example\\.invalid$' }),
      cli('simulated app', ['lense', 'model-driven', 'dev', '--local-simulation'], { endsPattern: 'READY mirage' }),
    ]),
    [],
  );
});

test('package scripts are followed, and other commands and the project’s own scripts are not judged', async (t) => {
  const never = waits({ endsPattern: '^never$' });
  const npm = (label, args) => ({ label, type: 'process', command: 'npm', args, problemMatcher: never });
  assert.deepEqual(
    await judged(
      t,
      [
        npm('script', ['run', 'mirage:dev']),
        npm('debug', ['run', 'mirage:dev:debug']),
        { label: 'npm type', type: 'npm', script: 'mirage:dev', problemMatcher: never },
        { label: 'shell', type: 'shell', command: 'npx --no-install paqvilo lense dev', problemMatcher: never },
        npm('own', ['run', 'own']),
        npm('chain', ['run', 'chain']),
        npm('install', ['install']),
        cli('start', ['mirage', 'start'], { endsPattern: '^never$' }),
        { label: 'other', type: 'process', command: 'node', args: ['server.mjs'], problemMatcher: never },
        { ...cli('foreground', ['mirage', 'dev']), isBackground: false, problemMatcher: [] },
      ],
      {
        'mirage:dev': 'paqvilo mirage dev --config ./paqvilo.config.yml',
        'mirage:dev:debug': 'npm run mirage:dev -- --debug-port 9223',
        own: 'node support/server.mjs',
        chain: 'node build.mjs && paqvilo mirage dev',
      },
    ),
    ['script', 'debug', 'npm type', 'shell'].map((label) => [label, 'editor-ready-pattern', 'error']),
  );
});

test('the tracked task files and the ones init writes pass', async (t) => {
  for (const directory of ['../', '../examples/project/'])
    assert.deepEqual(editorTaskFindings(fileURLToPath(new URL(directory, import.meta.url))), [], directory);
  const directory = await tempDir('paqvilo-tasks-init-');
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await prepareProject(directory, { name: 'sample', sites: ['one', 'two'] });
  assert.deepEqual(editorTaskFindings(directory), []);
});
