// The opt-in `time.pages: server`: the pages that Mirage serves read the server's time in Date.now() and new Date(). Timers and
// performance.now() stay the browser's.
import { createHash } from 'node:crypto';
import { onClockChange } from './runtime-clock.mjs';

/* c8 ignore start -- runs in the page */
function installPageClock(time) {
  const simulation = (globalThis.__portalSimulation ||= {});
  const framed = globalThis.parent !== globalThis.self;
  let outer = null;
  try {
    if (framed) outer = globalThis.parent.__portalSimulation?.time;
  } catch {
    // A frame of another origin has a time of its own.
  }
  // One object for a page and its frames, so one message moves them all.
  const shared = Object.assign(outer || simulation.time || {}, time);
  simulation.time = shared;
  if (simulation.pageClock) return;
  simulation.pageClock = true;
  const Real = globalThis.Date,
    browserNow = Real.now.bind(Real),
    now = () => shared.frozenAt ?? browserNow() + shared.offsetMs;
  const PageDate = new Proxy(Real, {
    apply: () => new Real(now()).toString(),
    construct: (target, args, called) =>
      Reflect.construct(target, args.length ? args : [now()], called === PageDate ? target : called),
  });
  Real.now = now;
  Real.prototype.constructor = PageDate;
  globalThis.Date = PageDate;
  if (framed) return;
  let heard = null;
  const listen = () => {
    const stream = simulation.reloadStream;
    if (!stream || stream === heard) return;
    heard = stream;
    stream.addEventListener('time', (event) => Object.assign(shared, JSON.parse(event.data)));
  };
  // The page runtime opens its stream later in this script, and again when the browser shows a kept page.
  queueMicrotask(listen);
  globalThis.addEventListener('pageshow', () => setTimeout(listen));
}
/* c8 ignore stop */

/** What a page needs to know of the server's time. */
function pageTime(clock) {
  const { frozen = false, at, offsetMs = 0 } = clock?.state?.() ?? {};
  return { frozenAt: frozen ? at : null, offsetMs: frozen ? 0 : offsetMs };
}

/**
 * `{ script(), hash(script), message(), onChange(listener) }` for a host whose time control has `time.pages: server`, else null:
 * nothing is added to a page then.
 */
export function createPageClock({ settings }, clock) {
  if (settings?.pages !== 'server') return null;
  return Object.freeze({
    script: () => `(${installPageClock.toString()})(${JSON.stringify(pageTime(clock))});`,
    hash: (script) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`,
    /** The event that moves the open pages (/__sim/events). */
    message: () => `event: time\ndata: ${JSON.stringify(pageTime(clock))}\n\n`,
    onChange: (listener) => onClockChange(clock, listener),
  });
}
