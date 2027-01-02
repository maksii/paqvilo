// simulator.settle(): waits until the runtime is quiet and, on request, the Functions hosts among its companion services
// with it. Work crosses between them (plug-in, queue, function, Dataverse write, plug-in), so one look at each is no proof.
import { assertKnownOptions } from './known-options.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 3_600_000;
// fetch gives up on an answer after five minutes, so a longer wait asks again.
const LONGEST_DRAIN_MS = 60_000;
// What is kept of the remaining time for the answer, so that a host can still name what is busy before the time runs out.
const ANSWER_MS = 1000;

/** `side` names whose work was waited for when the time ran out: 'runtime' or 'companions'. */
const timedOut = (side, busy, timeoutMs) =>
  Object.assign(new Error(`The runtime is not quiet after ${timeoutMs} ms. Still busy: ${busy.join('; ')}.`), {
    code: 'SettleTimeout',
    side,
    busy,
  });

/** Throws an error with an earlier one as its cause, unless it has a cause of its own. */
const withCause = (earlier) => (error) => {
  if (Object.isExtensible(error) && error.cause === undefined) error.cause = earlier;
  throw error;
};

const counted = (counts) =>
  Object.entries(counts)
    .filter(([, count]) => count)
    .map(([name, count]) => `${count} ${name}`)
    .join(', ');

/** Calls `expire` once when `left()` reports no time any more; the function that it returns cancels that. */
function atDeadline(left, expire) {
  let timer;
  const check = () => {
    const ms = left();
    if (ms <= 0) expire();
    else timer = setTimeout(check, Math.ceil(ms));
  };
  timer = setTimeout(check, Math.max(0, Math.ceil(left())));
  return () => clearTimeout(timer);
}

/**
 * Resolves when `work` does, or rejects with `late()` when no time is `left()`; `late(true)` when the work ended only then,
 * as work that holds the thread does. Other work goes on.
 */
async function within(work, left, late) {
  let cancel;
  try {
    const result = await Promise.race([
      work,
      new Promise((_resolve, reject) => {
        cancel = atDeadline(left, () => reject(late(false)));
      }),
    ]);
    if (left() <= 0) throw late(true);
    return result;
  } finally {
    cancel();
  }
}

/** In place of an answer that the time ran out for. */
const EXPIRED = Symbol('expired');

/** Service names, with the site where two portals of an organization use the same one. */
function labelled(services) {
  const repeated = (name) => services.filter((service) => service.name === name).length > 1;
  return services.map(({ name, origin, site }) => ({
    origin,
    name: site && repeated(name) ? `${site}/${name}` : name,
  }));
}

/** Nothing is known about the work of a service whose probe failed, so it must not pass as quiet. */
const unknown = (name, what, cause) =>
  Object.assign(
    new Error(`Companion service ${name} ${what}, so whether it is quiet is unknown.`, cause && { cause }),
    { code: 'SettleUnknown' },
  );

/**
 * The status and the JSON of a service's answer to /admin/drain; the JSON is null when it sends something else. No request
 * starts once the time has run out, and one that is open then is cancelled: `EXPIRED`. `signal` cancels it when another
 * service fails.
 */
async function request({ name, origin }, method, query, { left, signal }) {
  if (left() <= 0) return EXPIRED;
  const deadline = new AbortController();
  const cancel = atDeadline(left, () => deadline.abort());
  try {
    const response = await fetch(`${origin}/admin/drain${query}`, {
      method,
      redirect: 'manual',
      signal: AbortSignal.any([deadline.signal, signal]),
    });
    const { status } = response;
    // Another program may answer this address with a page, or with a stream that never ends.
    if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      return { status, body: null };
    }
    const text = await response.text();
    try {
      return { status, body: JSON.parse(text) };
    } catch {
      return { status, body: null };
    }
  } catch (error) {
    if (deadline.signal.aborted) return EXPIRED;
    throw unknown(name, 'did not answer /admin/drain', error);
  } finally {
    cancel();
  }
}

// The report of `paqvilo mirage functions-host` (functions-host.mjs), which has the status 504 when its own limit ran out.
const isReport = ({ status, body }) =>
  [200, 504].includes(status) &&
  typeof body?.idle === 'boolean' &&
  Number.isInteger(body.invocations) &&
  typeof body.functions === 'object';
// A server that failed (501: it does not know the method), a host that refused this caller, or one that is too busy. Any
// other answer comes from a program without this endpoint.
const failed = (status) => (status >= 500 ? status !== 501 : [403, 408, 429].includes(status));

/** The report of a Functions host, null for a service that has no /admin/drain, or `EXPIRED`. */
async function ask(service, method, query, call) {
  const answer = await request(service, method, query, call);
  if (answer === EXPIRED) return EXPIRED;
  if (isReport(answer)) return answer.body;
  if (!failed(answer.status)) return null;
  if (call.left() <= 0) return EXPIRED;
  throw unknown(service.name, `answered /admin/drain with the status ${answer.status}`);
}

const LATE = 'answered after the limit';
const SILENT = 'gave no answer before the limit';

function busyParts({ functions, entities = [] }) {
  const running = counted(functions);
  const queues = entities
    .filter((entity) => entity.running || (entity.trigger && entity.waiting))
    .map(({ name, waiting, running: locked }) => `${name} (${counted({ waiting, 'in work': locked })})`);
  return [running && `functions ${running}`, queues.length && `messages in ${queues.join(', ')}`].filter(Boolean);
}
function busyHost({ name, report, silent }) {
  if (report.idle) return `${name}: ${silent ? SILENT : LATE}`;
  // A host whose limit ran out before it could read its messages sends none.
  const unnamed = report.entities ? 'work that just started' : 'its messages were not read before the limit';
  return `${name}: ${busyParts(report).join('; ') || unnamed}`;
}

/**
 * Waits until a host is idle. `late`: the time had run out, so an idle host proves nothing any more. Without an answer
 * (`silent`) the report is the last one, at first `known`.
 */
async function drain(host, known, call) {
  const { left } = call;
  let last = known;
  for (;;) {
    const time = Math.max(0, left());
    const wait = Math.floor(Math.min(LONGEST_DRAIN_MS, time - Math.min(ANSWER_MS, time / 2)));
    const report = await ask(host, 'POST', `?timeoutSeconds=${wait / 1000}`, call);
    if (report === EXPIRED) return { name: host.name, report: last, late: true, silent: true };
    if (!report) throw unknown(host.name, 'no longer answers /admin/drain as a Functions host');
    const late = left() <= 0;
    if (report.idle || late) return { name: host.name, report, late };
    last = report;
  }
}

function checkedLimit(timeoutMs, name) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    throw new TypeError(`simulator.settle(options): ${name} must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  return timeoutMs;
}

function timeLimit(timeoutMs, companions, own = 0) {
  if (timeoutMs === undefined) return companions ? Math.max(DEFAULT_TIMEOUT_MS, own) : null;
  return checkedLimit(timeoutMs, 'timeoutMs');
}

/** `companions` of settle(): whether to wait for them, and the limit of their own when there is one. */
function companionWait(companions) {
  if (typeof companions === 'boolean') return { wait: companions };
  if (!companions || typeof companions !== 'object' || Array.isArray(companions))
    throw new TypeError('simulator.settle(options): companions must be boolean or { timeoutMs }.');
  assertKnownOptions('simulator.settle(options.companions)', companions, ['timeoutMs']);
  const { timeoutMs } = companions;
  return { wait: true, own: timeoutMs === undefined ? undefined : checkedLimit(timeoutMs, 'companions.timeoutMs') };
}

/** The time of the companions: their own limit counts only the waits for them, within what `left()` of the call allows. */
function companionClock(own, limit, left, now) {
  let spent = 0;
  let since = null;
  const ownLeft = () => own - spent - (since === null ? 0 : now() - since);
  return {
    left: () => (own === undefined ? left() : Math.min(left(), ownLeft())),
    limit: () => (own !== undefined && ownLeft() < left() ? own : limit),
    async during(work) {
      since = now();
      try {
        return await work();
      } finally {
        spent += now() - since;
        since = null;
      }
    },
  };
}

/**
 * `runtime` has `settle()` and `pending()` of the organization, the started `companions`, if any, and `now()`, the
 * milliseconds that the limits are counted in, when it is not the time of this process. With `companions`
 * it resolves to the names of the services that were `drained` and of those that are `notDrainable`. `timeoutMs` limits
 * the whole call; `companions.timeoutMs` limits the waits for the services, after which the runtime is still waited for.
 * When the runtime then fails or runs out of time too, its error has the one of the services as `cause`.
 */
export async function settleRuntime({ companions = false, timeoutMs } = {}, runtime) {
  const { wait, own } = companionWait(companions);
  const limit = timeLimit(timeoutMs, wait, own);
  if (limit === null) return runtime.settle();
  const now = runtime.now ?? (() => performance.now());
  const started = now();
  const left = () => limit - (now() - started);
  const settleOwn = () =>
    within(runtime.settle(), left, (ended) => {
      const { jobs, saves } = runtime.pending();
      const busy =
        counted({ jobs, saves }) || (ended ? 'quiet only after the limit' : 'its providers or the last check');
      return timedOut('runtime', [`the runtime (${busy})`], limit);
    });
  if (!wait) return settleOwn();
  const services = labelled(runtime.companions?.services() ?? []);
  if (services.length && !runtime.companions.running())
    throw new Error('The companion services have stopped, so their work cannot finish.');
  const clock = companionClock(own, limit, left, now);
  // An error of one service ends the requests to the others.
  const ended = new AbortController();
  const call = { left: clock.left, signal: ended.signal };
  const together = (work) =>
    clock
      .during(() => Promise.all(work()))
      .catch((error) => {
        ended.abort();
        throw error;
      });
  const found = await together(() =>
    services.map(async (service) => {
      const report = await ask(service, 'GET', '', call);
      const silent = report === EXPIRED;
      const host = silent ? null : report;
      const late = clock.left() <= 0 && busyHost({ name: service.name, report: host ?? { idle: true }, silent });
      return { service, report: host, late };
    }),
  );
  const hosts = found.filter(({ report }) => report).map(({ service }) => service);
  const late = found.flatMap((answer) => answer.late || []);
  const result = {
    drained: hosts.map(({ name }) => name),
    notDrainable: services.filter((service) => !hosts.includes(service)).map(({ name }) => name),
  };
  const known = new Map(found.map(({ service, report }) => [service, report]));
  const drainAll = async () => {
    const answers = await together(() => hosts.map((host) => drain(host, known.get(host), call)));
    const busy = answers.filter((answer) => answer.late || !answer.report.idle);
    if (busy.length) throw timedOut('companions', busy.map(busyHost), clock.limit());
    for (const [index, { report }] of answers.entries()) known.set(hosts[index], report);
    return answers.map(({ report }) => report.invocations);
  };
  // Quiet is proved when no host ran anything between two idle readings and the runtime settled between them: nothing was
  // left that could start work on either side.
  const quietTogether = async () => {
    if (late.length) throw timedOut('companions', late, clock.limit());
    let before = null;
    for (;;) {
      await settleOwn();
      if (!hosts.length) return result;
      const counts = await drainAll();
      if (before && counts.every((count, index) => count === before[index])) return result;
      if (before && clock.left() <= 0) {
        const active = hosts.filter((_host, index) => counts[index] !== before[index]);
        throw timedOut(
          'companions',
          active.map(({ name }) => `${name}: functions keep starting`),
          clock.limit(),
        );
      }
      before = counts;
    }
  };
  try {
    return await quietTogether();
  } catch (error) {
    // The services' own limit ran out: the runtime's work is still waited for, within the limit of the call.
    if (own !== undefined && error.side === 'companions' && left() > 0) await settleOwn().catch(withCause(error));
    throw error;
  }
}
