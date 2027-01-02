// Every page of a browser context, now open or opened later, gets its own page observer. observeContext watches the
// pages of a project's context with it, runAcceptance the windows a local flow opens.
import { safeUrl } from './acceptance-evidence.mjs';

// The context reports the requests of a new window before it reports the window's page.
const MAX_EARLY_EVENTS = 1000;
const LOST_EVENTS = 'Requests of a new window were not observed: it sent too many before it was reported.';
const unreported = (count) =>
  `Requests of a new window were not observed: ${count} request${count === 1 ? ' belongs' : 's belong'} to a window ` +
  'that was not reported as a page.';
const NO_CONTENT = new Set([204, 205]);
const ABORTED = 'net::ERR_ABORTED';
const REQUEST_EVENTS = ['request', 'response', 'requestfinished', 'requestfailed'];

/** The error of a page whose attachment has not ended in time. */
export const UNANSWERED = 'A page could not be observed: the browser did not answer.';
// A page whose script never ends answers nothing, so what needs its answer at the end of an observation is bounded.
const DETACH_MS = 3000;
/** The most that stop() needs of a shared limit: one round for all pages, one for those that attached meanwhile. */
export const CLEANUP_MS = 2 * DETACH_MS;

const pageOf = (request) => {
  try {
    return request.frame().page();
  } catch {
    return null;
  }
};

const withoutFragment = (url) => url.split('#', 1)[0];

/**
 * Finds the request of each file the browser saves. `observe(event, value)` takes the request events of a context. The
 * browser answers the request of such a document, aborts it and then reports the download, on the page of the request or,
 * while a new window is not reported yet, on the page that opened it. An abandoned request has no answer. So a download
 * belongs to the last such request of its address and page, and to no other.
 */
function savedDocuments() {
  const answered = new Set();
  const aborted = (request) => request.failure()?.errorText === ABORTED;
  return {
    observe(event, value) {
      if (event === 'response') {
        const request = value.request();
        if (request.isNavigationRequest() && !NO_CONTENT.has(value.status())) answered.add(request);
      } else if (event === 'requestfinished' || (event === 'requestfailed' && answered.has(value) && !aborted(value)))
        answered.delete(value);
    },
    /** The request that `download` saved, once; undefined for a file that a page saved without a document request. */
    take(download) {
      const url = withoutFragment(download.url());
      const page = download.page();
      const requests = [...answered].filter(
        (request) => withoutFragment(request.url()) === url && [page, null].includes(pageOf(request)),
      );
      const saved = requests.findLast(aborted) ?? requests.at(-1);
      answered.delete(saved);
      return saved;
    },
  };
}

/** Resolves with { value } of `promise`, or with { late: true } when `deadline` comes first. */
export async function answerBy(promise, deadline) {
  let timer;
  try {
    return await Promise.race([
      promise.then((value) => ({ value })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ late: true }), Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The address of a page. One that never showed a document (a download, a refused host) is named by what it asked for. */
export function pageAddress(page, { resources }) {
  const url = page.url();
  if (/^(?:about|blob):/.test(url)) return url;
  const asked = url && !url.startsWith('chrome-error:') ? null : resources.find(({ type }) => type === 'document')?.url;
  return asked ?? safeUrl(url);
}

/**
 * Whether the browser opened the page for itself, as Microsoft Edge does with its list of downloads when a file is saved.
 * Such a page asks for no document of a host. It has no address at first.
 */
const isBrowserPage = ({ page, observer }) =>
  /^(?:(?:chrome|edge):\/\/.*)?$/.test(page.url()) &&
  !observer.observation.resources.some(({ type }) => type === 'document');

/**
 * Watches `context` until stop(). `observe(page)` creates the page observer (page-observer.mjs) of a page; the pages in
 * `ignored` get none, and none opens while `admits()` is false. `text` redacts the message of a page that could not be
 * observed. The request of every document that the browser saved as a file is added to `downloads`.
 */
export function watchPages(context, { observe, text, ignored = [], admits = () => true, downloads = new Set() }) {
  const entries = new Map();
  const attaching = new Set();
  const errors = [];
  const listeners = [];
  const skipped = new Set(ignored);
  // The requests for a new window that were answered without a document: the browser never reports such a window.
  const empty = new WeakSet();
  const saved = savedDocuments();
  let early = [];
  let stopped = false;
  const expected = () => early.filter(({ request }) => !empty.has(request));

  const ofBrowser = (page) => entries.has(page) && isBrowserPage(entries.get(page));
  const attach = (page) => {
    if (stopped || !admits() || skipped.has(page) || entries.has(page)) return;
    const observer = observe(page);
    entries.set(page, { page, observer });
    const mine = early.filter(({ request }) => pageOf(request) === page);
    early = early.filter((event) => !mine.includes(event));
    for (const { event, value } of mine) observer.replay(event, value);
    const attached = observer
      .attach()
      // A window that closed at once is still judged by the events it sent; without its browser evidence nothing is excused.
      .catch((error) => {
        if (!page.isClosed() && !ofBrowser(page)) errors.push(text(error.message));
      })
      .finally(() => attaching.delete(attached));
    attaching.add(attached);
  };
  const on = (event, handler) => {
    context.on(event, handler);
    listeners.push([event, handler]);
  };
  for (const event of REQUEST_EVENTS)
    on(event, (value) => {
      const request = event === 'response' ? value.request() : value;
      if (request.serviceWorker?.()) return;
      saved.observe(event, value);
      const page = pageOf(request);
      if (skipped.has(page) || entries.has(page)) return;
      if (event === 'response' && request.isNavigationRequest() && NO_CONTENT.has(value.status())) empty.add(request);
      if (early.length < MAX_EARLY_EVENTS) early.push({ event, value, request });
      else if (!errors.includes(LOST_EVENTS)) errors.push(LOST_EVENTS);
    });
  on('download', (download) => {
    const request = saved.take(download);
    if (request) downloads.add(request);
  });
  on('page', attach);
  for (const page of context.pages()) attach(page);

  const all = () => [...entries.values()].filter((entry) => !isBrowserPage(entry));
  const attached = async () => {
    while (attaching.size) await Promise.all(attaching);
  };
  const report = (list, error) => {
    if (!list.includes(error)) list.push(error);
  };
  /** Removes what the observers added to their pages, and names in `left` the pages that may have kept some of it. */
  const detachAll = (left, deadline) =>
    Promise.all(
      [...entries.values()].map(async ({ page, observer }) => {
        const kept = await observer.detach(Math.min(DETACH_MS, deadline - Date.now())).then(
          (answered) => answered === false && 'did not answer when its observation ended.',
          (error) => `could not be released when its observation ended: ${text(error.message)}`,
        );
        // A page that is gone keeps nothing.
        if (kept && !page.isClosed() && !ofBrowser(page))
          report(left, `The page ${pageAddress(page, observer.observation)} ${kept}`);
      }),
    );
  return {
    /** The observed pages without those of the browser itself. */
    all,
    /** Whether `page` belongs to the browser itself. Closing one that is still loading may never end. */
    ofBrowser,
    /** The pages that can still answer: neither closed nor crashed. */
    open: () => all().filter(({ page, observer }) => !page.isClosed() && !observer.crashed()),
    /** Resolves once every page reported so far is fully observed. */
    attached,
    /** Whether a window or a page is still on its way to its observer. */
    arriving: () => expected().length > 0 || attaching.size > 0,
    /** Grows with every page and every request, so two equal readings enclose no such event. */
    activity: () => entries.size + early.length + all().reduce((sum, { observer }) => sum + observer.activity(), 0),
    /** Why a page is not or not fully observed. */
    errors: () => [...errors],
    /** The same for a window that has sent requests and was not reported as a page. */
    unreported() {
      const requests = new Set(expected().map(({ request }) => request));
      return requests.size ? [unreported(requests.size)] : [];
    },
    /**
     * Removes the listeners and everything the observers added to their pages. It ends also when a page answers nothing:
     * it resolves with an error for each page that may have kept what was added to it. Nothing is awaited after `limit`.
     */
    async stop(limit = Infinity) {
      stopped = true;
      for (const [event, handler] of listeners.splice(0)) context.off(event, handler);
      early = [];
      const left = [];
      const running = attaching.size > 0;
      await detachAll(left, limit);
      if (!running) return left;
      // An attachment that was still running has added its own listeners and session meanwhile.
      const deadline = Math.min(Date.now() + CLEANUP_MS, limit);
      const late = attached().then(() => detachAll(left, deadline));
      if ((await answerBy(late, deadline)).late) report(left, UNANSWERED);
      return [...left];
    },
  };
}
