import { randomUUID } from 'node:crypto';

// Runs in the page: gives its document a random identity and reports it through both bindings.
const identifyDocument = ({ browserBinding, frameBinding, reportBinding }) => {
  const token = [...crypto.getRandomValues(new Uint32Array(4))].map((value) => value.toString(16)).join('-');
  const report = () => {
    if (typeof window[browserBinding] === 'function') window[browserBinding](token);
    // The binding is gone once the observation has been stopped.
    void window[frameBinding]?.(token).catch(() => {});
  };
  Object.defineProperty(globalThis, reportBinding, { value: report });
  report();
};

/** Observe committed Chromium documents without treating hash/history changes as replacement.
 * `document` labels early requests; `commit(frame, token, startedTicks, protocol)` ends the document that a new one replaced, where
 * `startedTicks` is the runner's receipt of the start of that navigation (undefined in a browser that does not report it).
 * `protocol` is the new document's scheme when recognised, from the commit itself.
 * Optional `commitUnidentified(frame, startedTicks, protocol)`: the same for a main document whose identity was not complete.
 * Optional `ready` also requires the CDP identity and loader baseline.
 * `current` also labels the documents the page has now, for a page that was opened before its observation.
 * The returned function stops the observation; the promise it returns resolves once its page script is removed. */
export async function observeDocumentCommits(
  page,
  cdp,
  { document, commit, commitUnidentified, ready, current = false },
) {
  const suffix = randomUUID().replaceAll('-', '');
  const browserBinding = '__paqviloDocumentCdp' + suffix;
  const frameBinding = '__paqviloDocumentFrame' + suffix;
  const reportBinding = '__paqviloDocumentReport' + suffix;
  const pairs = new Map(),
    documents = new Map(),
    loaders = new Map(),
    starts = new Map(),
    sessions = new Map(),
    attaching = new Set(),
    retrying = new Set();
  let disposed = false;
  const validToken = (token) => typeof token === 'string' && /^[0-9a-f]{1,8}(?:-[0-9a-f]{1,8}){3}$/.test(token);
  const pairFor = (token) => {
    if (!validToken(token)) return null;
    if (!pairs.has(token) && pairs.size >= 2048) pairs.delete(pairs.keys().next().value);
    return pairs.get(token) ?? {};
  };
  const currentContext = (pair) =>
    pair.context && sessions.get(pair.session)?.contexts.get(pair.executionContextId) === pair.context;
  const join = (token) => {
    const pair = pairs.get(token),
      record = sessions.get(pair?.session);
    if (
      !pair?.frame ||
      !pair.frameId ||
      !record?.initialized ||
      !record.loaders.get(pair.frameId) ||
      !currentContext(pair)
    )
      return;
    const previous = documents.get(pair.frameId);
    if (previous?.token !== token) documents.set(pair.frameId, { frame: pair.frame, token });
    pairs.delete(token);
    if (previous?.token !== token) ready?.(pair.frame, token, pair.frameId);
  };
  const joinSession = (session, frameId) => {
    for (const [token, pair] of pairs)
      if (pair.session === session && (!frameId || pair.frameId === frameId)) join(token);
  };
  // The runner's receipt of the start of the navigation that this commit ends.
  const takeStart = ({ id, loaderId }) => {
    const start = starts.get(id);
    starts.delete(id);
    return start?.loaderId === loaderId ? start.ticks : undefined;
  };
  const navigated = (frame, session, restored = false) => {
    if (disposed) return;
    const record = sessions.get(session),
      ownedLoader = record?.loaders.get(frame.id);
    // A commit can precede context destruction. Retire those contexts immediately, but
    // do not invalidate an OOPIF's initial snapshot or BFCache contexts announced before restore.
    if (!restored && record?.initialized && ownedLoader && ownedLoader !== frame.loaderId)
      for (const [id, context] of record.contexts) if (context.frameId === frame.id) record.contexts.delete(id);
    record?.loaders.set(frame.id, frame.loaderId);
    const previous = loaders.get(frame.id);
    loaders.set(frame.id, frame.loaderId);
    if (previous && previous !== frame.loaderId) {
      const replaced = documents.get(frame.id);
      const startedTicks = takeStart(frame);
      // Playwright's frame can still point to the old document. Pass only the scheme, never the address or inline data.
      const protocol = /^(?:https?|about|blob|data):/.exec(frame.url)?.[0];
      if (replaced) {
        documents.delete(frame.id);
        commit(replaced.frame, replaced.token, startedTicks, protocol);
      } else if (session === cdp && !frame.parentId) commitUnidentified?.(page.mainFrame(), startedTicks, protocol);
    }
    joinSession(session, frame.id);
  };
  const forgetFrame = (frameId, frame) => {
    documents.delete(frameId);
    loaders.delete(frameId);
    starts.delete(frameId);
    for (const record of sessions.values()) record.loaders.delete(frameId);
    for (const [token, pair] of pairs)
      if (pair.frameId === frameId || (frame && pair.frame === frame)) pairs.delete(token);
  };
  const exposed = await page.exposeBinding(frameBinding, ({ frame }, token) => {
    if (disposed) return;
    const pair = pairFor(token);
    if (!pair) return;
    if (pair.session && !currentContext(pair)) {
      pairs.delete(token);
      return;
    }
    // Label early requests even while the independent CDP target is still attaching.
    document(frame, token);
    pairs.set(token, { ...pair, frame });
    join(token);
  });
  const connect = async (session, owner = null) => {
    const contexts = new Map(),
      listeners = [];
    const on = (name, handler) => {
      session.on(name, handler);
      listeners.push([name, handler]);
    };
    const record = {
      session,
      owner,
      frameId: null,
      initialized: false,
      contexts,
      loaders: new Map(),
      cleanup: () => {
        for (const [name, handler] of listeners) session.off(name, handler);
        contexts.clear();
        record.loaders.clear();
        for (const [token, pair] of pairs) if (pair.session === session) pairs.delete(token);
        void session.send('Runtime.removeBinding', { name: browserBinding }).catch(() => {});
      },
    };
    sessions.set(session, record);
    on('Runtime.executionContextCreated', ({ context }) => {
      if (context.auxData?.isDefault) {
        // Keep the context object too: a new document may reuse the numeric context id.
        contexts.set(context.id, { frameId: context.auxData.frameId });
        // Restored BFCache documents retain their token, but their contexts are announced again.
        // Invoke through CDP: a pageshow listener in the main world is blocked by script-disabled
        // sandboxes even when it was installed by an init script, producing a spurious page error.
        void session
          .send('Runtime.evaluate', {
            expression: `globalThis[${JSON.stringify(reportBinding)}]?.()`,
            contextId: context.id,
          })
          .catch(() => {});
      }
    });
    on('Runtime.executionContextDestroyed', ({ executionContextId }) => contexts.delete(executionContextId));
    on('Runtime.executionContextsCleared', () => contexts.clear());
    on('Runtime.bindingCalled', ({ name, payload, executionContextId }) => {
      if (name !== browserBinding || disposed) return;
      const context = contexts.get(executionContextId),
        frameId = context?.frameId,
        pair = pairFor(payload);
      if (!frameId || !pair) return;
      pairs.set(payload, { ...pair, frameId, session, context, executionContextId });
      join(payload);
    });
    on('Page.frameStartedNavigating', ({ frameId, loaderId }) =>
      starts.set(frameId, { loaderId, ticks: performance.now() }),
    );
    on('Page.frameNavigated', ({ frame, type }) => navigated(frame, session, type === 'BackForwardCacheRestore'));
    on('Page.frameDetached', ({ frameId, reason }) => {
      if (reason !== 'swap') forgetFrame(frameId);
    });
    on('close', () => {
      record.cleanup();
      sessions.delete(session);
      if (owner && !disposed && !owner.isDetached()) {
        if (attaching.has(owner)) retrying.add(owner);
        else void attach(owner);
      }
    });
    try {
      await session.send('Page.enable');
      await session.send('Runtime.enable');
      await session.send('Runtime.addBinding', { name: browserBinding });
      const { frameTree } = await session.send('Page.getFrameTree');
      record.frameId = frameTree.frame.id;
      const remember = (node) => {
        navigated(node.frame, session);
        for (const child of node.childFrames ?? []) remember(child);
      };
      remember(frameTree);
      // Keep current tokens pending until this target's own snapshot has seeded its loader.
      // A historical child entry in the parent target cannot establish OOPIF readiness.
      record.initialized = true;
      joinSession(session);
      // OOPIF attachment can follow its initialization script; repeat the identity handshake.
      if (owner) await owner.evaluate((name) => window[name]?.(), reportBinding).catch(() => {});
    } catch (cause) {
      record.cleanup();
      sessions.delete(session);
      if (owner) await session.detach().catch(() => {});
      else throw cause;
    }
  };
  const attach = async (frame) => {
    if (
      disposed ||
      frame === page.mainFrame() ||
      attaching.has(frame) ||
      [...sessions.values()].some((entry) => entry.owner === frame)
    )
      return;
    attaching.add(frame);
    try {
      const session = await page.context().newCDPSession(frame);
      if (disposed || frame.isDetached()) await session.detach().catch(() => {});
      else await connect(session, frame);
    } catch {
      /* In-process children are already observed by their parent CDP target. */
    } finally {
      attaching.delete(frame);
      if (retrying.delete(frame) && !disposed && !frame.isDetached()) void attach(frame);
    }
  };
  const detached = (frame) => {
    for (const record of sessions.values())
      if (record.owner === frame) {
        forgetFrame(record.frameId, frame);
        record.cleanup();
        sessions.delete(record.session);
        void record.session.detach().catch(() => {});
      }
    for (const [frameId, value] of documents) if (value.frame === frame) forgetFrame(frameId, frame);
    for (const [token, pair] of pairs) if (pair.frame === frame) pairs.delete(token);
  };
  let script, removed;
  // Playwright versions without disposable bindings return nothing to remove: the script then finds no listener.
  // Resolves with the errors of what could not be removed: most callers end with their page and do not need them.
  const removeScript = async () => {
    const errors = [];
    for (const added of [script, exposed]) await added?.dispose?.().catch((error) => errors.push(error));
    return errors;
  };
  const dispose = () => {
    if (disposed) return removed;
    disposed = true;
    page.off('frameattached', attach);
    page.off('framenavigated', attach);
    page.off('framedetached', detached);
    page.off('close', dispose);
    for (const record of sessions.values()) {
      record.cleanup();
      if (record.owner) void record.session.detach().catch(() => {});
    }
    sessions.clear();
    attaching.clear();
    retrying.clear();
    pairs.clear();
    documents.clear();
    loaders.clear();
    starts.clear();
    removed = removeScript();
    return removed;
  };
  page.on('frameattached', attach);
  page.on('framenavigated', attach);
  page.on('framedetached', detached);
  page.on('close', dispose);
  try {
    await connect(cdp);
    const bindings = { browserBinding, frameBinding, reportBinding };
    script = await page.addInitScript(identifyDocument, bindings);
    // A document that committed after the script was added has an identity already: defining it again is refused.
    if (current) for (const frame of page.frames()) void frame.evaluate(identifyDocument, bindings).catch(() => {});
    for (const frame of page.frames()) void attach(frame);
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
