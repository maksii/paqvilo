// A file that another program has open: Windows refuses to replace it, or to open it for writing, until it is closed.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import timers from 'node:timers/promises';

/** Test options of a wait for such a program: the folders of these tests are the system's own, and only Windows refuses there. */
export const HOLDS_ON_WINDOWS = {
  skip: process.platform === 'win32' ? false : 'only Windows refuses to replace a file that a program has open',
};

/** Replaces `object[name]` for one test, also where the product imports it by name. */
function replaced(t, object, name, implementation) {
  const mocked = t.mock.method(object, name, implementation);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
}

/**
 * The first `times` attempts to replace `file` (with `operation` 'open': to open it for writing) are refused with `code`.
 * `onRefusal` runs before each refusal. The returned hold counts them in `refusals`.
 */
export function holdFile(t, file, { operation = 'rename', times = 2, code = 'EPERM', onRefusal } = {}) {
  const original = fs[operation],
    hold = { refusals: 0 };
  const named = (args) => (operation === 'rename' ? args[1] : args[1] === 'r+' && args[0]);
  replaced(t, fs, operation, async (...args) => {
    const target = named(args);
    if (!target || path.resolve(target) !== path.resolve(file) || hold.refusals >= times) return original(...args);
    hold.refusals += 1;
    await onRefusal?.();
    throw Object.assign(new Error(`${code}: operation not permitted, ${operation} '${target}'`), { code });
  });
  return hold;
}

/** Product waits between attempts end at once, for a hold that never ends. */
export const withoutWaits = (t) => replaced(t, timers, 'setTimeout', async (_milliseconds, value) => value);
