// Whether a preStart command with `inputs` and `outputs` has to run. As for plug-in builds, the content of its inputs
// decides, not timestamps, which a checkout or a branch change rewrites.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RECORD_VERSION = 1;
const MAX_INPUTS = 100_000;
// Never part of a folder input. A path that names one of them is read.
const LEFT_OUT = new Set(['.git', '.paqvilo', 'node_modules']);

export const preStartLabel = ({ command }) => command.join(' ');

// The same order on every machine, whatever its language.
const byCodeUnit = (a, b) => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};
const slashes = (text) => text.replaceAll('\\', '/');
const absolute = ({ cwd }, names) => names.map((name) => path.resolve(cwd, name));

/** The record of the last run. It belongs to the outputs, so two commands that write the same ones replace each other. */
export function stepRecordFile(step) {
  const id = createHash('sha256')
    .update(JSON.stringify(absolute(step, step.outputs).sort(byCodeUnit)))
    .digest('hex');
  return path.join(step.cwd, '.paqvilo', 'pre-start', `${id.slice(0, 16)}.json`);
}

async function hashOf(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** The entries of a folder as `{ file, folder }`, links followed, without what is neither a file nor a folder to read. */
async function entriesOf(directory) {
  const entries = [];
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    const kind = entry.isSymbolicLink() ? fs.statSync(file, { throwIfNoEntry: false }) : entry;
    const folder = kind?.isDirectory() === true;
    if (folder ? !LEFT_OUT.has(entry.name) : kind?.isFile()) entries.push({ file, folder });
  }
  return entries;
}

/** Every file below `start` that `wanted` takes. A linked folder is read once. `confine` refuses a path that leads out. */
async function filesBelow(start, { excluded, wanted, found, confine }) {
  const pending = [start],
    seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    const real = await fs.promises.realpath(current);
    if (seen.has(real)) continue;
    seen.add(real);
    await confine?.(current);
    for (const { file, folder } of await entriesOf(current)) {
      if (excluded(file)) continue;
      if (folder) pending.push(file);
      else if (wanted(file)) {
        await confine?.(file);
        found.add(file);
      }
    }
    if (found.size > MAX_INPUTS)
      throw new Error(`The inputs of a preStart command have more than ${MAX_INPUTS} files.`);
  }
}

const shown = (item) => (typeof item === 'string' ? item : `{ sourceRoot: ${item.sourceRoot} }`);

/** An input as `{ name, base, excludes }`: a string starts at the folder of its file, `{ sourceRoot }` at the checkout. */
function inputOf(step, item) {
  const checkout = typeof item !== 'string';
  if (checkout && !step.sourceRoot)
    throw new Error(
      `The inputs of the mirage.preStart command "${preStartLabel(step)}" name ${shown(item)}, but no source root is selected.`,
    );
  const text = checkout ? item.sourceRoot : item;
  const excludes = text.startsWith('!');
  return { item, name: excludes ? text.slice(1) : text, base: checkout ? step.sourceRoot : step.cwd, excludes };
}

/** For a `{ sourceRoot }` input: a link below the folder it names must not lead to files outside that folder. */
async function confinement(step, { item }, start) {
  if (typeof item === 'string') return null;
  const { inside } = await import('../mirage/lib/plugin-project-items.mjs');
  const root = await fs.promises.realpath(start);
  return async (file) => {
    if (!inside(root, await fs.promises.realpath(file)))
      throw new Error(
        `The inputs of the mirage.preStart command "${preStartLabel(step)}" name ${shown(item)}, but ${file} is a link that leads outside it.`,
      );
  };
}

async function inputFiles(step) {
  const { fixedPart, glob, inside } = await import('../mirage/lib/plugin-project-items.mjs');
  const matcher = ({ base, name }) => glob(slashes(path.resolve(base, name)));
  const outputs = absolute(step, step.outputs);
  const inputs = step.inputs.map((item) => inputOf(step, item));
  const exclusions = inputs.filter((input) => input.excludes).map(matcher);
  const excluded = (file) =>
    outputs.some((output) => inside(output, file)) || exclusions.some((matches) => matches(file));
  const found = new Set();
  for (const input of inputs.filter(({ excludes }) => !excludes)) {
    const pattern = /[*?]/.test(input.name);
    const start = path.resolve(input.base, pattern ? fixedPart(slashes(input.name)) : input.name);
    const before = found.size;
    const stat = fs.statSync(start, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      const wanted = pattern ? matcher(input) : () => true;
      await filesBelow(start, { excluded, found, wanted, confine: await confinement(step, input, start) });
    } else if (stat?.isFile() && !pattern) found.add(start);
    // Without this, a misspelt path would hide every later change.
    if (!stat || (pattern && found.size === before && ![...found].some(matcher(input))))
      throw new Error(
        `The inputs of the mirage.preStart command "${preStartLabel(step)}" name ${shown(input.item)}, but no file is there.`,
      );
  }
  return [...found].sort(byCodeUnit);
}

async function contentKey(step) {
  const { forwardedValues } = await import('../mirage/lib/companion-environment.mjs');
  const { command, cwd, inputs, outputs, passEnv = [] } = step;
  const hash = createHash('sha256');
  hash.update(JSON.stringify([command, inputs, outputs, Object.entries(forwardedValues(passEnv, cwd))]));
  for (const file of await inputFiles(step))
    hash.update(`\n${slashes(path.relative(cwd, file))}\0${await hashOf(file)}`);
  return hash.digest('hex');
}

function recordedKey(step) {
  try {
    const { version, key } = JSON.parse(fs.readFileSync(stepRecordFile(step), 'utf8'));
    return version === RECORD_VERSION ? key : null;
  } catch {
    return null; // No record, or a damaged one: the command has not run.
  }
}

/** The first output that is not there; a folder without entries counts as missing. */
function missingOutput(step) {
  return step.outputs.find((name) => {
    const output = path.resolve(step.cwd, name);
    const stat = fs.statSync(output, { throwIfNoEntry: false });
    return !stat || (stat.isDirectory() && !fs.readdirSync(output).length);
  });
}

/** `{ key, reason }`: the key of the inputs as they are now, and why the command has to run, or null when it has not. */
export async function stepState(step) {
  const key = await contentKey(step);
  const recorded = recordedKey(step),
    missing = missingOutput(step);
  if (missing) return { key, reason: `its output ${missing} is missing` };
  if (!recorded) return { key, reason: 'no finished run is recorded' };
  return { key, reason: recorded === key ? null : 'its inputs changed' };
}

/** Records a finished run with the inputs from before it. Returns an error when the command left an output out. */
export function recordStep(step, key) {
  const missing = missingOutput(step);
  if (missing)
    return new Error(
      `The mirage.preStart command "${preStartLabel(step)}" ended without its output ${missing}. Correct the outputs of the command. Mirage was not started.`,
    );
  const file = stepRecordFile(step),
    staged = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(
    staged,
    JSON.stringify({ version: RECORD_VERSION, key, finishedAt: new Date().toISOString() }) + '\n',
  );
  fs.renameSync(staged, file);
  return null;
}

/** What a start would do with the step of a declared .NET build. */
async function buildReport(build) {
  const { buildState } = await import('../mirage/lib/dotnet-project-build.mjs');
  const { status, reason, output } = buildState(build, { building: true });
  if (status === 'failed') return { status: 'unknown', reason: output };
  return status === 'stale' ? { status: 'needed', reason } : { status, reason: 'its build is up to date' };
}

/**
 * What a start would do with each step, without running any: `{ command, status, reason }` with status `always`, `current`,
 * `needed` or `unknown` (an input is missing, which an earlier command may create).
 */
export async function preStartReport(steps) {
  const report = [];
  for (const step of steps) {
    const { command } = step;
    if (step.build) report.push({ command, ...(await buildReport(step.build)) });
    else if (!step.inputs) report.push({ command, status: 'always', reason: 'it declares no inputs and outputs' });
    else
      try {
        const { reason } = await stepState(step);
        report.push({
          command,
          status: reason ? 'needed' : 'current',
          reason: reason ?? 'its inputs are unchanged and its outputs exist',
        });
      } catch (error) {
        report.push({ command, status: 'unknown', reason: error.message });
      }
  }
  return report;
}
