// A navigation to the current fragment URL can stay in the same document. Force a fresh GET
// only in that case, preserving the route, other query parameters and fragment position.
let revision = 0;
export function refreshUrl(address) {
  const url = new URL(address);
  if (url.href.includes('#')) url.searchParams.set('paqvilo', `${Date.now().toString(36)}-${++revision}`);
  return url.href;
}

/**
 * How the navigations of one tab end, read from the tab's own DevTools session. A navigation is named by the network
 * id of its document request, which redirects keep and which becomes the loader id of the document it opens. A
 * download, a 204 answer, a stopped or a superseded navigation ends as `cancelled`: the tab keeps its document. Any
 * other one ends as `committed`, a failed one included, because the browser then shows its error page.
 */
export function trackNavigations(cdp) {
  const open = new Map();
  const end = (id, state) => {
    const navigation = open.get(id);
    if (!navigation) return;
    open.delete(id);
    navigation.state = state;
    for (const listener of navigation.listeners.splice(0)) listener(state);
  };
  const failed = ({ requestId, errorText }) => {
    if (errorText === 'net::ERR_ABORTED') end(requestId, 'cancelled');
  };
  const committed = ({ frame }) => {
    if (!frame?.parentId) end(frame?.loaderId, 'committed');
  };
  cdp.on('Network.loadingFailed', failed);
  cdp.on('Page.frameNavigated', committed);
  return {
    /** The navigation a document request belongs to: `{ state, onEnd(listener) }`; undefined without a network id. */
    of(id) {
      if (!id) return undefined;
      if (!open.has(id)) {
        const navigation = {
          state: 'pending',
          listeners: [],
          onEnd: (listener) => navigation.listeners.push(listener),
        };
        open.set(id, navigation);
      }
      return open.get(id);
    },
    dispose() {
      cdp.off('Network.loadingFailed', failed);
      cdp.off('Page.frameNavigated', committed);
      open.clear();
    },
  };
}
