// @test-kind contract: documented shell commands must match the toolkit's CLI options without invoking a command.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parse } from 'parse5';
import { tempDirSync } from './fixture.mjs';
import { parseInvocation } from './helpers/cli-inventory.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const markdown = [
  '*.md',
  'docs/**/*.md',
  'mirage/README.md',
  'mirage/docs/**/*.md',
  'examples/**/*.md',
  'templates/**/*.md',
];
const pages = ['site/guide.html', 'site/index.html'];
const documents = () => fs.globSync(markdown, { cwd: root, exclude: ['**/node_modules/**', '**/obj/**', '**/bin/**'] });

// Only recognize the launchers used in the guides. Leave variables and placeholders literal.
const launcher =
  /^(?:MSYS_NO_PATHCONV=1\s+)?(?:(?:npx\s+(?:--no-install\s+)?)?paqvilo(?:@\S+)?|node\s+(?:\.\/)?bin\/paqvilo\.mjs)(?:\s+|$)/;

function argumentsOf(line) {
  const command = launcher.exec(line.trim());
  if (!command) return null;
  const args = [];
  const redirects = new Set();
  let end = -1;
  for (const match of line
    .trim()
    .slice(command[0].length)
    .matchAll(/'[^']*'|"[^"]*"|[^\s'"]+|['"]/g)) {
    const token = match[0];
    if (token.startsWith('#') && match.index !== end) break;
    if (match.index !== end && /^\d?>>?$/.test(token)) redirects.add(args.length);
    const quoted = token.startsWith("'") || token.startsWith('"');
    if (quoted && token.length === 1) throw new Error('Unclosed quote in command');
    const value = quoted ? token.slice(1, -1) : token;
    if (match.index === end) args[args.length - 1] += value;
    else args.push(value);
    end = match.index + token.length;
  }
  // Redirection belongs to the shell. Preserve any options following the output file.
  return args.filter((_, i) => !redirects.has(i) && !redirects.has(i - 1));
}

function* shellLines(source) {
  const lines = source.split(/\r?\n/);
  let shell = false;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    if (text.startsWith('```')) shell = /^```(?:sh|bash|powershell|pwsh)$/.test(text);
    else if (shell) {
      const start = i + 1;
      let line = text;
      while (line.endsWith('\\') && i + 1 < lines.length) line = line.slice(0, -1) + lines[++i].trimStart();
      yield [start, line];
    }
  }
}

function textContent(node) {
  return node.value ?? (node.childNodes ?? []).map(textContent).join('');
}

function* siteLines(node) {
  if (node.tagName === 'code') {
    const lines = textContent(node).split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      if (node.parentNode.tagName === 'pre' || line.trimStart().startsWith('npx ')) {
        yield [node.sourceCodeLocation.startLine + i, line];
      }
    }
  }
  for (const child of node.childNodes ?? []) yield* siteLines(child);
}

test('shell examples retain quoted values, redirects, comments and wrapped flags without running a shell', () => {
  const source = [
    '```sh',
    "MSYS_NO_PATHCONV=1 npx --no-install paqvilo lense resources --config 'My Portal/Проєкт.yml' \\",
    '  --search="Header & Footer" > out.json 2> err.log --json # show results',
    '```',
    '```text',
    'paqvilo not-a-command',
    '```',
  ].join('\n');
  const commands = [...shellLines(source)].map(([line, text]) => [line, argumentsOf(text)]);
  assert.deepEqual(commands, [
    [2, ['lense', 'resources', '--config', 'My Portal/Проєкт.yml', '--search=Header & Footer', '--json']],
  ]);
  assert.deepEqual(argumentsOf('npx paqvilo@^1.0.0 init "C:\\My Project"'), ['init', 'C:\\My Project']);
  assert.deepEqual(argumentsOf('paqvilo lense resources --search ">" --json'), [
    'lense',
    'resources',
    '--search',
    '>',
    '--json',
  ]);
  assert.deepEqual(argumentsOf('node bin/paqvilo.mjs dataverse keys --connection $CONN'), [
    'dataverse',
    'keys',
    '--connection',
    '$CONN',
  ]);
  assert.throws(() => argumentsOf("paqvilo init 'missing"), /Unclosed quote/);
  assert.throws(() => parseInvocation(argumentsOf('paqvilo lense list --not-an-option')), /--not-an-option/);
});

test('syntax checks respect default actions, position-independent flags and conflicting selectors', () => {
  for (const example of [
    'mirage help',
    'mirage data --help',
    'mirage trace --help',
    'mirage baseline-suite --help',
    'lense --json --help',
    'lense agent --json status --help',
    'mirage trace --json show --help',
  ])
    assert.doesNotThrow(() => parseInvocation(example.split(' ')), example);
  for (const example of [
    'lense mirage --port 8000 --help',
    'lense agent --session X --help',
    'lense use A --site B',
    'dataverse plan --out file.json',
    'mirage --rows 3',
    'mirage trace list --latest',
    'mirage trace spans --format json',
    'mirage trace show 8a9b0c1d --latest',
  ])
    assert.throws(() => parseInvocation(example.split(' ')), example);
});

test('site examples decode HTML entities and distinguish commands from inline names', () => {
  const html = [
    '<code>paqvilo dataverse</code>',
    '<pre><code>paqvilo lense agent status --session "&lt;discovery file&gt;"',
    'paqvilo lense list --json</code></pre>',
    '<code>npx --no-install paqvilo setup</code>',
  ].join('\n');
  const lines = siteLines(parse(html, { sourceCodeLocationInfo: true }));
  assert.deepEqual(
    [...lines].map(([line, text]) => [line, argumentsOf(text)]),
    [
      [2, ['lense', 'agent', 'status', '--session', '<discovery file>']],
      [3, ['lense', 'list', '--json']],
      [4, ['setup']],
    ],
  );
});

test('the CLI accepts the syntax of documented Paqvilo commands in Markdown and on the site', (t) => {
  const docs = documents();
  const checked = new Set();
  const errors = [];
  let count = 0;
  for (const file of [...docs, ...pages]) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const lines = file.endsWith('.md')
      ? shellLines(source)
      : siteLines(parse(source, { sourceCodeLocationInfo: true }));
    for (const [number, line] of lines) {
      try {
        const argv = argumentsOf(line);
        if (!argv) continue;
        parseInvocation(argv);
        checked.add(file.replaceAll('\\', '/'));
        count++;
      } catch (error) {
        errors.push(`${file}:${number} ${error.message}`);
      }
    }
  }
  assert.deepEqual(errors, []);
  for (const file of ['docs/cli.md', 'mirage/docs/tracing.md', ...pages])
    assert.ok(checked.has(file), `No commands in ${file}`);
  t.diagnostic(`Checked ${count} CLI examples in ${checked.size} documents.`);
});

test('a command that the text of a guide names exists', () => {
  const docs = fs.globSync(markdown, { cwd: root, exclude: ['**/node_modules/**', '**/obj/**', '**/bin/**'] });
  const errors = [];
  let count = 0;
  for (const file of docs)
    for (const [index, line] of fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/).entries())
      for (const [, group, command] of line.matchAll(
        /`(?:paqvilo )?(lense|mirage|(?<=paqvilo )(?:dataverse|prism)) ([a-z][a-z-]*)(?=[ `])/g,
      )) {
        count++;
        try {
          parseInvocation([group, command, '--help']);
        } catch (error) {
          errors.push(`${file}:${index + 1} ${group} ${command}: ${error.message}`);
        }
      }
  assert.deepEqual(errors, []);
  assert.ok(count > 100, `Only ${count} commands were found in the guides`);
});

// @test-kind contract: a first-use command can be pasted into PowerShell, Command Prompt and a POSIX shell alike
test('documented install, setup and Docker commands contain nothing one of the shells reads differently', () => {
  const errors = [];
  for (const file of [...documents(), ...pages]) {
    const source = fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
    // Command Prompt, which also runs npm.cmd and npx.cmd for PowerShell, removes `^`. The release notes are not a guide.
    if (!/[\\/]release-notes\.md$/.test(file) && source.includes('paqvilo@^')) errors.push(`${file}: paqvilo@^`);
    if (!file.endsWith('.md')) continue;
    for (const [, block] of source.matchAll(/^```sh\n(.*?)^```/gms)) {
      const command = block.trimEnd();
      // Command Prompt passes a comment on as arguments; a block of several lines is read line by line.
      if (/^(?:npm|npx) [^\n]* #[^\n]*$/.test(command)) errors.push(`${file}: ${command}`);
      // Only a POSIX shell continues a line at `\`, and PowerShell reads the colon of `$PWD:` as part of the name.
      if (/^docker run /.test(command) && /\\\n|\$PWD:/.test(command)) errors.push(`${file}: ${command}`);
    }
  }
  assert.deepEqual(errors, []);
});

// @test-kind contract: the documented way to save a JSON report from PowerShell gives a file that JSON readers accept
test(
  'the documented PowerShell capture saves a report as UTF-8 with its non-ASCII paths',
  {
    skip: process.platform !== 'win32' && 'Windows PowerShell 5.1 decodes and redirects program output in its own way',
  },
  (t) => {
    const directory = tempDirSync('paqvilo-powershell-');
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const document = fs.readFileSync(path.join(root, 'docs/cli.md'), 'utf8').replaceAll('\r\n', '\n');
    const [, block] = /^```powershell\n([^`]*?WriteAllLines[^`]*)^```/m.exec(document);
    const report = { ok: true, sourceRoot: 'D:\\Exports\\Портал' };
    fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(
      path.join(directory, 'npx.cjs'),
      "process.stdout.write(require('node:fs').readFileSync(__dirname + '/report.json'));",
    );
    // A console starts with the code page of the system; npx is replaced, so nothing but its output is needed. In a
    // folder of a PowerShell drive, as on a network share, $PWD alone is no path that .NET knows.
    const drive = 'New-PSDrive ctso FileSystem $PSScriptRoot | Out-Null\r\nSet-Location ctso:\\saved\r\n';
    fs.mkdirSync(path.join(directory, 'saved'));
    fs.writeFileSync(
      path.join(directory, 'capture.ps1'),
      `$ErrorActionPreference = 'Stop'\r\n[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(437)\r\nfunction npx { node "$PSScriptRoot/npx.cjs" }\r\n${block.replaceAll('\n', '\r\n')}${drive}${block.replaceAll('\n', '\r\n')}`,
    );
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'capture.ps1'];
    const result = spawnSync('powershell.exe', args, { cwd: directory, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    for (const file of ['sites.json', 'saved/sites.json'])
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8')), report, file);
  },
);
