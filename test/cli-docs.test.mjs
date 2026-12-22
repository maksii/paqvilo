// @test-kind contract: documented shell commands must match the toolkit's CLI options without invoking a command.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';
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
  const docs = fs.globSync(markdown, { cwd: root, exclude: ['**/node_modules/**', '**/obj/**', '**/bin/**'] });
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
        /`(?:paqvilo )?(lense|mirage|(?<=paqvilo )dataverse) ([a-z][a-z-]*)(?=[ `])/g,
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
