/**
 * Runs several test files in one process, one after another (scripts/test-groups.mjs writes the entry file that calls
 * this). Each file is a node:test suite named after it: its tests, its hooks and a failed import stay its own, and a
 * failed `after` hook fails its suite. A file starts where its own process would: the environment, the working
 * directory, node:test's global mocks and the globals are put back after every file. Modules stay loaded, which is the
 * point; a file that needs a process of its own is listed in scripts/test-groups.json or matches a rule of
 * test-groups.mjs.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { mock, suite, test } from 'node:test';
import { pathToFileURL } from 'node:url';

// The real ones: a file may leave the globals replaced, which is what the check after each file finds.
const timers = { setInterval, clearInterval, setTimeout, clearTimeout };
const posix = (file) => file.replaceAll('\\', '/');
const them = (names) => (names.length > 1 ? 'them' : 'it');

function readGlobal(key) {
  try {
    return globalThis[key];
  } catch {
    return undefined;
  }
}

// An accessor with a setter may keep a replaced value behind an unchanged descriptor, as Node's `process` and
// `performance` do: only its value shows that.
const keepsValue = (descriptor) => Boolean(descriptor.get && descriptor.set);

// The value of such an accessor is read, but not that of `localStorage`: without a storage file Node answers its first
// read with a warning, in every process that reads it. What a file assigns to it is followed instead.
const storage = { followed: false, assigned: undefined };

/** Puts a setter before Node's own of `localStorage` that keeps what was assigned last; the getter stays Node's. */
function followLocalStorage() {
  const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, 'localStorage');
  if (storage.followed || !descriptor || !keepsValue(descriptor) || !descriptor.configurable) return;
  storage.followed = Reflect.defineProperty(globalThis, 'localStorage', {
    ...descriptor,
    set(value) {
      storage.assigned = value;
      Reflect.apply(descriptor.set, this, [value]);
    },
  });
}

/** The value a global holds: of a data property its value, of an accessor with a setter what it answers with. */
function heldValue(key, descriptor) {
  if (!keepsValue(descriptor)) return descriptor.value;
  if (key === 'localStorage') return storage.followed ? storage.assigned : undefined;
  return readGlobal(key);
}

/** Every own property of globalThis, names and symbols: its descriptor and the value it holds. */
function globalsNow() {
  // Node loads some globals when they are first looked at, and loading them adds others: look at all, then list.
  for (const key of Reflect.ownKeys(globalThis)) Reflect.getOwnPropertyDescriptor(globalThis, key);
  const state = new Map();
  for (const key of Reflect.ownKeys(globalThis)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, key);
    state.set(key, { descriptor, value: heldValue(key, descriptor) });
  }
  return state;
}

const sameGlobal = (a, b) =>
  Object.is(a.value, b.value) &&
  ['get', 'set', 'enumerable', 'configurable', 'writable'].every((part) => a.descriptor[part] === b.descriptor[part]);

/** Puts the global back as `was` has it; whether it is back. A file may leave a property that takes neither. */
function putBackGlobal(key, was) {
  // A property that cannot be defined again still takes its value, where it takes one; so does a value an accessor
  // keeps.
  const defined = Reflect.defineProperty(globalThis, key, was.descriptor);
  if (!defined || keepsValue(was.descriptor)) {
    try {
      Reflect.set(globalThis, key, was.value);
    } catch {
      // Its setter refuses: the file is named with what it left.
    }
  }
  const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, key);
  return descriptor !== undefined && sameGlobal(was, { descriptor, value: heldValue(key, descriptor) });
}

/** A name with `*` and `{a,b}` as in a glob, as the pattern that matches the whole of a global's name. */
function namePattern(glob) {
  const source = glob.replace(/[\\^$.+?()[\]|]/g, String.raw`\$&`).replace(/[*{},]/g, (sign) => GLOB_SIGNS[sign]);
  return new RegExp(`^${source}$`);
}
const GLOB_SIGNS = { '*': '.*', '{': '(?:', '}': ')', ',': '|' };

/** Whether `kept`, the patterns of scripts/test-groups.json, lists the key: a name, or `Symbol.for(<key>)`. */
function listed(key, kept) {
  if (typeof key !== 'symbol') return kept.some((pattern) => pattern.test(key));
  const registered = Symbol.keyFor(key);
  return registered !== undefined && kept.some((pattern) => pattern.test(`Symbol.for(${registered})`));
}

/**
 * What a module may have registered for its process since `before`: the globals new since then under a registered
 * symbol (Symbol.for), where a module keeps what every copy of it in the process shares, or under a listed name.
 */
function registeredSince(before, kept) {
  const state = new Map();
  for (const key of Reflect.ownKeys(globalThis)) {
    if (before.has(key)) continue;
    if (typeof key === 'symbol' ? Symbol.keyFor(key) === undefined : !listed(key, kept)) continue;
    const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, key);
    state.set(key, { descriptor, value: heldValue(key, descriptor) });
  }
  return state;
}

/** Puts back what the file removed or replaced of the globals it started with (`before`); `left` takes the names. */
function putBackChanged(before, now, left) {
  for (const [key, was] of before) {
    const is = now.get(key);
    if (is && sameGlobal(was, is)) continue;
    (is ? left.replaced : left.removed).push(String(key));
    if (!putBackGlobal(key, was)) left.stays.push(String(key));
  }
}

/**
 * Removes the globals the file added. A global that a module registered stays, as the module does: one of
 * `registered`, which were there when the file had loaded, as it was then, and one that `kept` lists, whenever it came.
 * The tests of a file leave no other, registered symbol or not.
 */
function removeAdded(before, now, registered, kept, left) {
  for (const [key, is] of now) {
    if (before.has(key)) continue;
    const was = registered.get(key);
    if (was ? sameGlobal(was, is) : listed(key, kept)) continue;
    (was ? left.replaced : left.added).push(String(key));
    const back = was ? putBackGlobal(key, was) : Reflect.deleteProperty(globalThis, key);
    if (!back) left.stays.push(String(key));
  }
}

/**
 * Puts the globals back as `before` has them; what differed, by kind, as the names to report. `stays` are the globals
 * that took neither: a property that is not configurable is not removed or defined again.
 */
function restoreGlobals(before, registered, kept) {
  const now = globalsNow();
  const left = { removed: [], replaced: [], added: [], stays: [] };
  putBackChanged(before, now, left);
  removeAdded(before, now, registered, kept, left);
  return left;
}

function processState() {
  return { env: { ...process.env }, cwd: process.cwd(), globals: globalsNow(), now: Date.now };
}

/**
 * Puts back what a process of its own would start with: silently the environment, the working directory and
 * node:test's mocks, which a file may leave as they are when its process ends with it. A global the file removed,
 * replaced or added is put back too, whatever its name, but answered with a failure that says what the file left: code
 * that kept a replaced function still has it, and a file that changes a global without restoring it is wrong in a
 * process of its own as well. So the file fails under its name instead of the files after it failing under theirs.
 * Returns what the file left, as the parts of a sentence, and whether a global it added is among them.
 */
function settle(before, registered, kept) {
  const left = [];
  mock.reset();
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(before.env, name)) delete process.env[name];
  for (const [name, value] of Object.entries(before.env)) if (process.env[name] !== value) process.env[name] = value;
  if (process.cwd() !== before.cwd) process.chdir(before.cwd);
  const { removed, replaced, added, stays } = restoreGlobals(before.globals, registered, kept);
  if (Date.now !== before.now) {
    replaced.push('Date.now');
    Date.now = before.now;
  }
  if (removed.length) left.push(`removed ${removed.join(', ')} and did not put ${them(removed)} back`);
  if (replaced.length) left.push(`replaced ${replaced.join(', ')} and did not put ${them(replaced)} back`);
  if (added.length) left.push(`added ${added.join(', ')} to the globals and did not remove ${them(added)}`);
  // The files after it start with these: nothing the runner does changes a property that is not configurable.
  if (stays.length)
    left.push(
      `left ${stays.join(', ')} so that the runner cannot take ${them(stays)} back either (not configurable): the ` +
        `files after it in the group start with ${them(stays)}`,
    );
  // In a process of its own this fails the file although every test passed.
  if (process.exitCode !== undefined && process.exitCode !== 0) {
    left.push(`set process.exitCode to ${process.exitCode}`);
    process.exitCode = undefined;
  }
  return { left, added: added.length > 0 };
}

/** The `--test-timeout` of this process in milliseconds, or null. */
export function testTimeout() {
  const flag = process.execArgv.find((argument) => argument.startsWith('--test-timeout='));
  const value = Number(flag?.split('=')[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * A handle a file left open keeps a process alive for ever, and nothing says which process. `wait` milliseconds after
 * `when`, say so and end. The timer itself does not keep the process alive.
 */
export function endWhenLeftOpen(wait, when, blame) {
  timers
    .setTimeout(() => {
      const active = process.getActiveResourcesInfo().join(', ') || 'nothing listed';
      process.stderr.write(`\n[test-groups] This process still runs ${wait} ms after ${when} (${active}). ${blame}\n`);
      process.exit(1);
    }, wait)
    .unref();
}

// The other remedy for an added global: the file may only have been the first to use the module that keeps it.
const MODULE_GLOBAL =
  ' A global that a module of the package registers for its process, when it loads or when it is first used, is not ' +
  'the file\'s to remove: list its name under "moduleGlobals" in scripts/test-groups.json with the module, a ' +
  'registered symbol as Symbol.for(<key>).';

// The file whose import or tests started the code that runs: asynchronous work keeps it after the file ended.
const started = new AsyncLocalStorage();

const errorText = (error) => String(error?.stack ?? error);

/** The file of `files` (paths from `cwd`) that the stack of `error` names first, or undefined. */
function fileInStack(error, files, cwd) {
  const stack = posix(errorText(error));
  let first;
  let place = Infinity;
  for (const file of files) {
    const absolute = path.resolve(cwd, file);
    for (const name of [posix(absolute), pathToFileURL(absolute).href]) {
      const at = stack.indexOf(name);
      if (at >= 0 && at < place) [first, place] = [file, at];
    }
  }
  return first;
}

/**
 * What an error outside the running tests is reported as: the `name` of the test that fails for it and its `message`.
 * The error arrived while `during` ran; `from` is the file that started the code it arrived in, when that is known.
 * A test file that the stack names threw it; else it belongs to `from`; else to `during` or a file before it.
 */
export function lateErrorReport({ error, from, during, files, cwd = process.cwd() }) {
  const text = errorText(error);
  const named = fileInStack(error, files, cwd);
  if (named)
    return {
      name: `${named} failed outside its tests`,
      message: `An error arrived while ${during} ran, outside the tests that ran then, and its stack names ${named}: ${text}`,
    };
  if (from)
    return {
      name: `${from} failed outside its tests`,
      message: `An error arrived while ${during} ran, from code that ${from} started and left running: ${text}`,
    };
  const before = files.slice(0, files.indexOf(during) + 1);
  return {
    name: `${during} or a file before it failed outside its tests`,
    message:
      `An error arrived while ${during} ran, outside its tests. Neither its stack nor the code it arrived in names a ` +
      `test file: it comes from one of ${before.join(', ')}: ${text}`,
  };
}

/**
 * An error outside every running test (a rejection nobody handled, a throw in a callback) is answered by node:test with
 * exit code 1 and a note, whatever file runs by then. One that arrives in code the running file started is that file's:
 * node:test fails its test, or the file with the exit code. Any other is taken from the file that runs and kept in
 * `late` for runGroup to report under the name of the file it belongs to (lateErrorReport).
 */
function watchLateErrors(state) {
  for (const event of ['uncaughtException', 'unhandledRejection'])
    process.prependListener(event, (error) => {
      const from = started.getStore();
      if (from !== undefined && from === state.current) return;
      const code = process.exitCode;
      // After node:test's own listener, which sets the exit code unless it failed a running test with the error.
      process.nextTick(() => {
        if (process.exitCode === code) return;
        if (state.current !== undefined) {
          process.exitCode = code;
          state.late.push({ error, from, during: state.current });
          return;
        }
        // No test can fail any more: the exit code stays, and the files run again in processes of their own.
        const whose = fileInStack(error, state.files, state.cwd) ?? from ?? `one of ${state.files.join(', ')}`;
        process.stderr.write(
          `\n[test-groups] An error arrived after the last test file of this process ended, from ${whose}: ` +
            `${errorText(error)}\n`,
        );
      });
    });
}

/** Fails a test for each late error, named after the file it belongs to or the files it can belong to. */
async function reportLateErrors(state) {
  for (const late of state.late.splice(0)) {
    const { name, message } = lateErrorReport({ ...late, files: state.files, cwd: state.cwd });
    await test(name, () => {
      throw new Error(message);
    });
  }
}

/** Imports the file. With a limit, rejects when the import has not settled by then, after `onStuck()`. */
async function load(file, limit, onStuck) {
  const loading = import(pathToFileURL(path.resolve(file)).href);
  if (limit === null) return loading;
  let timer;
  const stuck = new Promise((_, reject) => {
    timer = timers.setTimeout(() => {
      onStuck();
      reject(
        new Error(
          `${file} is still loading after ${limit} ms (--test-timeout): a top-level await of it, or of a module it ` +
            'imports, has not settled, and the tests after that await are not registered. In a process of its own ' +
            'Node names the await. The group ends here; the files after it run in processes of their own.',
        ),
      );
    }, limit);
  });
  // Its own end no longer matters once the file was given up.
  loading.catch(() => {});
  try {
    return await Promise.race([loading, stuck]);
  } finally {
    timers.clearTimeout(timer);
  }
}

/**
 * `files` are paths from the working directory; `moduleGlobals` names (as globs) the globals that modules register for
 * their process (scripts/test-groups.json), a registered symbol as `Symbol.for(<key>)`. Resolves when the last file has
 * ended; the process then ends as a test file's process does, when nothing keeps it alive.
 */
export async function runGroup(files, { moduleGlobals = [] } = {}) {
  const kept = moduleGlobals.map(namePattern);
  followLocalStorage();
  // node:test ends a run when the event loop empties. A file may wait on handles that do not keep the process alive,
  // and the files after it would never start.
  const keepAlive = timers.setInterval(() => {}, 2 ** 30);
  const limit = testTimeout();
  const state = { files, cwd: process.cwd(), current: undefined, late: [] };
  watchLateErrors(state);
  let stuck = null;
  try {
    for (const file of files) {
      const before = processState();
      let loaded = false;
      let registered = new Map();
      state.current = file;
      // No timeout of its own (Infinity keeps the root's, none): a file's process has none either, and its tests keep
      // --test-timeout each. Only the import has that time: nothing else ends a top-level await that never settles,
      // which ends a process of its own at once.
      await started.run(file, () =>
        suite(file, { timeout: Infinity }, async () => {
          try {
            await load(file, limit, () => {
              stuck = file;
            });
          } finally {
            loaded = true;
            // Its modules have run, its tests not yet.
            registered = registeredSince(before.globals, kept);
          }
        }),
      );
      if (!loaded) throw new Error(`node:test went on before ${file} was loaded: its files would run together.`);
      const { left, added } = settle(before, registered, kept);
      if (left.length)
        await test(`${file} changed its process`, () => {
          throw new Error(
            `${file} ${left.join(', ')}. The files after it in the group share that process: restore it in the ` +
              'file, or give the file a process of its own in scripts/test-groups.json.' +
              (added ? MODULE_GLOBAL : ''),
          );
        });
      await reportLateErrors(state);
      if (stuck) break;
    }
  } finally {
    state.current = undefined;
    timers.clearInterval(keepAlive);
  }
  if (limit === null) return;
  // A file that was given up while loading may have left anything open: its group has failed, and ends.
  if (stuck) endWhenLeftOpen(Math.min(limit, 1000), `${stuck} was given up as still loading`, 'It ends here.');
  else endWhenLeftOpen(limit, 'its last test file ended', `One of its files left something open: ${files.join(', ')}.`);
}
