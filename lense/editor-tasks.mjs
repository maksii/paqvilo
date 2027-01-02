// `init --check` for .vscode/tasks.json: a background task that starts a development command becomes ready only when its
// problem matcher matches what that command prints. The patterns are tried on the lines the commands themselves build.
import path from 'node:path';
import { browserLine } from './browser-profile.mjs';
import {
  DEV_BACKGROUND,
  DEV_READY,
  MODEL_DRIVEN_READY,
  openingAppLine,
  openingLine,
  openingRuntimeLine,
  readyLine,
} from './dev-messages.mjs';
import { parseJsonc } from './jsonc.mjs';
import { readLocalFileSync, readPackageManifest, stripByteOrderMark } from './local-file.mjs';
import { STARTUP_LINE } from './startup-progress.mjs';

const TASKS = '.vscode/tasks.json';
const LOCAL = 'http://127.0.0.1:8787';

const words = (command) =>
  (command.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((word) => word.replace(/^["']|["']$/g, ''));
const baseName = (word) => word.replaceAll('\\', '/').split('/').at(-1);

/** The arguments after `paqvilo`, or null when the words start something else. */
function toolkitArguments([first = '', ...rest]) {
  const program = baseName(first).replace(/\.(?:cmd|exe)$/, '');
  if (program === 'paqvilo') return rest;
  if (program === 'node' && baseName(rest[0] ?? '') === 'paqvilo.mjs') return rest.slice(1);
  if (program !== 'npx') return null;
  const start = rest.findIndex((word) => !word.startsWith('-'));
  return rest[start] === 'paqvilo' ? rest.slice(start + 1) : null;
}

/** The toolkit arguments an argv runs, following `npm run` into the project's package scripts. */
function resolveArguments(argv, scripts, seen = new Set()) {
  if (baseName(argv[0] ?? '').replace(/\.cmd$/, '') !== 'npm' || argv[1] !== 'run') return toolkitArguments(argv);
  const [, , name, ...extra] = argv;
  const script = scripts[name];
  // A chain or a pipe is the project's own script: what it prints is not known.
  if (typeof script !== 'string' || /[;&|<>]/.test(script) || seen.has(name)) return null;
  const resolved = resolveArguments(words(script), scripts, seen.add(name));
  return resolved && [...resolved, ...extra.filter((word) => word !== '--')];
}

function taskArguments(task, scripts) {
  const args = (task.args ?? []).map((arg) => String(arg?.value ?? arg));
  if (task.type === 'npm') return resolveArguments(['npm', 'run', task.script, ...args], scripts);
  if (typeof task.command !== 'string') return null;
  // A shell task may hold the whole command line in `command`.
  const command = task.type === 'shell' ? words(task.command) : [task.command];
  return resolveArguments([...command, ...args], scripts);
}

/** The tool of the ready line an invocation prints (docs/cli.md, "The ready line"), or null when it prints none. */
function readyCommand(args) {
  const [product, command, action] = args;
  if (args.includes('--help') || args.includes('-h')) return null;
  if (product === 'mirage' && command === 'dev') return { tool: 'mirage', name: 'mirage dev' };
  if (product !== 'lense') return null;
  if (command === 'dev') return { tool: 'lense', name: 'lense dev' };
  if (command !== 'model-driven' || action !== 'dev') return null;
  return { tool: args.includes('--local-simulation') ? 'mirage' : 'lense', name: 'lense model-driven dev' };
}

/** Origins to try: the catalogue's, the local defaults and those the pattern itself spells out. */
function sampleOrigins(tool, pattern, args, origins) {
  const spelled = pattern.replaceAll('\\', '').match(/https?:\/\/[\w.-]+(?::\d+)?/g) ?? [];
  if (tool === 'lense') return [...origins.lense, ...spelled, 'https://sample.example.com'];
  const ports = [
    8787,
    ...origins.mirage,
    ...(pattern.match(/\d{4,5}/g) ?? []),
    ...args.filter((_, index) => args[index - 1] === '--port'),
  ].filter((port) => Number(port) > 0 && Number(port) < 65536);
  return [...spelled, ...ports.flatMap((port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`])];
}

const linesBeforeReady = (origin) => [
  browserLine('msedge; toolkit profile'),
  `${STARTUP_LINE}configuration (0.0s total; 0.0s phase)`,
  openingLine(origin + '/'),
  openingRuntimeLine(origin + '/_sim/'),
  openingAppLine(origin),
];

/** A pattern of a problem matcher, which VS Code takes as text or as `{ regexp }`; null when neither or invalid. */
function compiled(value) {
  const source = typeof value === 'string' ? value : value?.regexp;
  if (typeof source !== 'string') return null;
  try {
    return { source, expression: new RegExp(source) };
  } catch {
    return null;
  }
}

const quoted = (value) => (value === undefined ? '(missing)' : JSON.stringify(value?.regexp ?? value));

function judgeEnds(background, { tool, name }, args, origins) {
  const ends = compiled(background.endsPattern);
  const samples = ends ? sampleOrigins(tool, ends.source, args, origins) : [];
  if (samples.some((origin) => ends.expression.test(readyLine(tool, origin)))) return null;
  const prose = [DEV_READY, MODEL_DRIVEN_READY, ...linesBeforeReady(LOCAL)];
  const onlyProse = Boolean(ends) && prose.some((line) => ends.expression.test(line));
  const why = onlyProse
    ? `matches only wording that "${name}" does not promise to keep`
    : `matches no ready line of "${name}"`;
  return {
    kind: 'editor-ready-pattern',
    severity: onlyProse ? 'warning' : 'error',
    text: `endsPattern ${quoted(background.endsPattern)} ${why}; wait for the line "PAQVILO READY ${tool} <origin>" with ${JSON.stringify(DEV_BACKGROUND.endsPattern)}`,
  };
}

function judgeBegins(background, { name }, args, origins) {
  const begins = compiled(background.beginsPattern);
  const lines = [...origins.lense, LOCAL].flatMap(linesBeforeReady);
  if (begins && lines.some((line) => begins.expression.test(line))) return null;
  return {
    kind: 'editor-begin-pattern',
    // With activeOnStart the first run is watched without it; VS Code still ignores a matcher with only one pattern.
    severity: begins && background.activeOnStart === true ? 'warning' : 'error',
    text: `beginsPattern ${quoted(background.beginsPattern)} matches nothing "${name}" prints before it is ready; use ${JSON.stringify(DEV_BACKGROUND.beginsPattern)}`,
  };
}

function judgeTask(task, scripts, origins) {
  const backgrounds = [task.problemMatcher]
    .flat()
    .map((matcher) => matcher?.background)
    .filter(Boolean);
  const args = backgrounds.length ? taskArguments(task, scripts) : null;
  const command = args && readyCommand(args);
  if (!command) return [];
  // One matcher that works is enough for the task to become ready.
  const [first, ...others] = backgrounds.map((background) =>
    [judgeEnds, judgeBegins].map((judge) => judge(background, command, args, origins)).filter(Boolean),
  );
  return others.reduce((best, found) => (found.length < best.length ? found : best), first);
}

function readTasks(directory) {
  try {
    const text = stripByteOrderMark(
      readLocalFileSync(path.join(directory, TASKS), { root: directory, maxBytes: 1024 * 1024, encoding: 'utf8' }),
    );
    const { tasks } = parseJsonc(text);
    return { text, tasks: Array.isArray(tasks) ? tasks : [] };
  } catch {
    return { text: '', tasks: [] }; // No task file, or one that the editor reports itself.
  }
}

function packageScripts(directory) {
  try {
    return readPackageManifest(directory).scripts ?? {};
  } catch {
    return {};
  }
}

const NO_ORIGINS = Object.freeze({ lense: [], mirage: [] });

/**
 * Findings for the editor tasks of the project in `directory`, in the form of `init --check`. `origins` holds the
 * catalogue's environment origins (`lense`) and local ports (`mirage`).
 */
export function editorTaskFindings(directory, origins = NO_ORIGINS) {
  const { text, tasks } = readTasks(directory);
  if (!tasks.length) return [];
  const scripts = packageScripts(directory);
  const lines = text.split(/\r?\n/);
  return tasks.flatMap((task, index) => {
    if (!task || typeof task !== 'object') return [];
    const label = task.label ?? task.script ?? `tasks[${index}]`;
    const line = lines.findIndex((item) => item.includes('"label"') && item.includes(JSON.stringify(label))) + 1;
    return judgeTask(task, scripts, origins).map((finding) => ({
      file: TASKS,
      ...(line ? { line } : {}),
      ...finding,
      text: `task ${JSON.stringify(label)}: ${finding.text}`,
    }));
  });
}
