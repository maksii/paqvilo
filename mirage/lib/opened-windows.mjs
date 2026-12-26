// The windows a local acceptance flow opens. They are observed under the pass rules of the flow, reported apart from
// its own page, and closed with the flow, so none of them runs on into the next one.
import { LOOPBACK_HOSTS, safeUrl } from './acceptance-evidence.mjs';
import { createPageObserver, observedLists } from './page-observer.mjs';
import { answerBy, pageAddress, UNANSWERED, watchPages } from './page-watch.mjs';

const POLL_MS = 50;
// The least time the browser gets to answer for a window that opened at the very end of the flow.
const ATTACH_MS = 5000;
const REFUSED_DOCUMENT = 'chrome-error:';
const isLoopback = (url) => URL.canParse(url) && LOOPBACK_HOSTS.includes(new URL(url).hostname);

/**
 * The documents of other hosts a window was sent to. The runner itself refuses them, so a window that shows nothing
 * but that refusal is not a fault of the page that opened it.
 */
function refusedDocuments(page, { failedRequests, resources }) {
  if (!page.url().startsWith(REFUSED_DOCUMENT)) return [];
  return failedRequests.filter(
    ({ requestKey, url }) => resources[Number(requestKey) - 1]?.type === 'document' && !isLoopback(url),
  );
}

/** Watches the windows that open in `context` from now on. `observerOptions` are those of the flow's page observer. */
export function watchOpenedWindows(context, observerOptions) {
  const present = new Set(context.pages());
  const watched = watchPages(context, {
    text: observerOptions.text,
    downloads: observerOptions.downloads,
    ignored: present,
    observe: (page) =>
      createPageObserver(page, {
        ...observerOptions,
        observation: { ...observedLists(), resources: [] },
        opened: true,
      }),
  });
  const active = () => watched.all().flatMap(({ observer }) => observer.active());

  async function classified({ page, observer }, rules) {
    const { observation } = observer;
    await observer.responsesRead();
    const refused = refusedDocuments(page, observation);
    const documents = new Set(refused.map(({ url }) => safeUrl(url)));
    const target = {
      ...observation,
      failedRequests: observation.failedRequests.filter((failure) => !refused.includes(failure)),
      blockedRequests: observation.blockedRequests.filter(({ url }) => !documents.has(url)),
    };
    const { failures, requests, responses } = await observer.classify(target, rules);
    return {
      ...target,
      failures,
      unexpectedRequests: requests,
      unexpectedResponses: responses,
      ...(refused.length ? { refusedDocuments: refused } : {}),
    };
  }
  const report = ({ page, observer }, lists) => ({
    url: pageAddress(page, observer.observation),
    closed: page.isClosed(),
    crashed: observer.crashed(),
    ...lists,
  });

  return {
    active,
    /** Grows with every window and every request of one. */
    activity: watched.activity,
    any: () => watched.all().length > 0 || watched.arriving(),
    /** Waits until every window is observed and its requests have ended, or until `deadline`. */
    async quiet(deadline) {
      for (;;) {
        const known = watched.all().length;
        await answerBy(watched.attached(), deadline);
        await Promise.all(watched.open().map(({ observer }) => observer.quiet(deadline)));
        if ((watched.all().length === known && !watched.arriving()) || Date.now() >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    },
    /** Applies the pass rules of the flow. Matched expectations count in the entries of `rules`. */
    async classify(rules) {
      const { late } = await answerBy(watched.attached(), Date.now() + ATTACH_MS);
      const pages = [];
      // One window after the other: the expected entries count their matches across the windows.
      for (const entry of watched.all()) pages.push(report(entry, await classified(entry, rules)));
      return { pages, errors: [...watched.errors(), ...watched.unreported(), ...(late ? [UNANSWERED] : [])] };
    },
    /** What the windows did, without a verdict: the evidence of a flow that failed before it was judged. */
    observed: () => watched.all().map((entry) => report(entry, entry.observer.observation)),
    networkEvidence: () =>
      watched
        .all()
        .map(({ page, observer }) => ({ url: pageAddress(page, observer.observation), ...observer.networkEvidence() })),
    /** Closes the windows, those they open meanwhile included, and ends the observation. */
    async close() {
      const closed = new Set(present);
      for (;;) {
        const open = context.pages().filter((page) => !closed.has(page) && !watched.ofBrowser(page));
        if (!open.length) break;
        await Promise.all(open.map((page) => page.close().catch(() => {})));
        for (const page of open) closed.add(page);
      }
      await watched.stop();
    },
  };
}
