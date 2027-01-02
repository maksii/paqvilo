// Optional enhancement. The GET search and every choice also work without JS.
const root = document.querySelector('[data-persona-chooser]');
if (root) {
  const form = root.querySelector('.chooser-search'),
    choice = root.querySelector('#idp-choose');
  const key = `paqvilo:idp-personas:${root.dataset.scope}`,
    read = () => {
      try {
        const value = JSON.parse(localStorage.getItem(key) ?? '{}');
        return {
          pin: Array.isArray(value.pin) ? value.pin.filter((v) => typeof v === 'string').slice(0, 100) : [],
          recent: Array.isArray(value.recent) ? value.recent.filter((v) => typeof v === 'string').slice(0, 5) : [],
        };
      } catch {
        return { pin: [], recent: [] };
      }
    };
  const save = (value) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false; // optional preference
    }
  };
  const preferences = read();
  let stored = true;
  // Another tab may have saved since this page read the lists: apply the one change to the stored lists. After a failed
  // write the lists live in this page only, so they are not read again.
  const change = (apply) => {
    if (stored) Object.assign(preferences, read());
    apply();
    stored = save(preferences);
  };
  let controller, timer;
  let dialog;
  const presentation = (modal) => {
    if (modal && !dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'chooser-dialog-shell';
      root.before(dialog);
      dialog.append(root);
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        presentation(false);
      });
      dialog.showModal();
    }
    if (!modal && dialog) {
      dialog.close();
      dialog.before(root);
      dialog.remove();
      dialog = null;
    }
    root.dataset.presentation = modal ? 'dialog' : 'page';
    root.setAttribute('role', modal ? 'dialog' : 'main');
    root.querySelector('[data-chooser-display]').textContent = modal ? 'Use full page' : 'Open as dialog';
  };
  const decorate = () => {
    for (const button of root.querySelectorAll('[data-chooser-pin]')) {
      button.hidden = false;
      const pinned = preferences.pin.includes(button.dataset.chooserPin);
      button.setAttribute('aria-pressed', String(pinned));
      button.textContent = pinned ? '★' : '☆';
    }
  };
  const pickerRequest = (address) => {
    const request = new URL(address);
    request.searchParams.set('view', 'picker');
    for (const name of ['pin', 'recent']) {
      request.searchParams.delete(name);
      for (const value of preferences[name]) request.searchParams.append(name, value);
    }
    return request;
  };
  const pickerResults = async (request, signal) => {
    const response = await fetch(request, { signal });
    if (!response.ok) throw new Error('The persona list could not be refreshed. Use Search to retry.');
    const parsed = new DOMParser().parseFromString(await response.text(), 'text/html'),
      results = parsed.querySelector('.chooser-results');
    if (!results) throw new Error('The sign-in request has changed. Reload this page to continue.');
    return results;
  };
  // Groups that need no request when they open: loaded ones, and ones the page opened itself with the rows it has.
  const settled = new WeakSet(),
    loading = new WeakMap();
  const restLink = (group) => group.querySelector('[data-chooser-group-link]');
  const loadGroup = async (group) => {
    const request = pickerRequest(location.href);
    request.searchParams.set('personaSection', group.dataset.chooserGroup);
    group.setAttribute('aria-busy', 'true');
    try {
      const results = await pickerResults(request);
      if (!group.isConnected) return;
      const next = results.querySelector('.chooser-group');
      if (!next) throw new Error('The persona list has changed. Use Search to refresh it.');
      const loaded = document.importNode(next, true),
        summary = group.querySelector('summary');
      // The summary stays in the page, so it keeps the keyboard focus.
      summary.replaceChildren(...loaded.querySelector('summary').childNodes);
      while (summary.nextSibling) summary.nextSibling.remove();
      loaded.querySelector('summary').remove();
      group.append(...loaded.childNodes);
      settled.add(group);
      group.dataset.chooserLoaded = '';
      decorate();
      root.querySelector('[data-chooser-error]').textContent = '';
    } catch (error) {
      if (group.isConnected) root.querySelector('[data-chooser-error]').textContent = error.message;
    } finally {
      group.removeAttribute('aria-busy');
    }
  };
  const showGroup = (group) => {
    if (!loading.has(group))
      loading.set(
        group,
        loadGroup(group).finally(() => loading.delete(group)),
      );
    return loading.get(group);
  };
  /** After the list was drawn: the groups open as the page sent them, or as `before` had them. */
  const settleGroups = (before) => {
    const loads = [];
    for (const group of root.querySelectorAll('.chooser-group')) {
      const previous = before?.get(group.dataset.chooserGroup);
      if (previous) group.open = previous.open;
      if (!group.open) continue;
      if (restLink(group) && (previous?.loaded || !group.querySelector('.chooser-card'))) loads.push(showGroup(group));
      else settled.add(group);
    }
    return Promise.all(loads);
  };
  const refresh = async (address, { keepGroups = false } = {}) => {
    const count = [...new FormData(form)].filter(
      ([name, value]) => ['role', 'tag', 'group', 'subgroup', 'account', 'hasRoles'].includes(name) && value,
    ).length;
    form.querySelector('.chooser-filter-disclosure>summary').textContent =
      'Filters' + (count ? ` · ${count} active` : '');
    controller?.abort();
    const active = (controller = new AbortController());
    const visible = new URL(address, location.href);
    for (const name of ['view', 'pin', 'recent']) visible.searchParams.delete(name);
    const request = pickerRequest(visible);
    root.setAttribute('aria-busy', 'true');
    try {
      const results = await pickerResults(request, active.signal);
      if (controller !== active) return;
      const before = keepGroups
        ? new Map(
            [...root.querySelectorAll('.chooser-group')].map((group) => [
              group.dataset.chooserGroup,
              { open: group.open, loaded: 'chooserLoaded' in group.dataset || loading.has(group) },
            ]),
          )
        : null;
      root.querySelector('.chooser-results').replaceWith(document.importNode(results, true));
      history.replaceState(null, '', visible);
      decorate();
      root.querySelector('[data-chooser-error]').textContent = '';
      await settleGroups(before);
    } catch (error) {
      if (error.name !== 'AbortError') root.querySelector('[data-chooser-error]').textContent = error.message;
    } finally {
      if (controller === active) root.removeAttribute('aria-busy');
    }
  };
  const search = () => {
    const address = new URL(form.action);
    address.search = new URLSearchParams(new FormData(form)).toString();
    void refresh(address);
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    clearTimeout(timer);
    search();
  });
  form.addEventListener('input', (event) => {
    if (event.target.name === 'q') {
      clearTimeout(timer);
      timer = setTimeout(search, 120);
    }
  });
  form.addEventListener('change', (event) => {
    if (event.target.name !== 'q') {
      clearTimeout(timer);
      search();
    }
  });
  root.addEventListener('click', (event) => {
    const pin = event.target.closest('[data-chooser-pin]');
    if (pin) {
      const value = pin.dataset.chooserPin;
      const pinned = preferences.pin.includes(value);
      change(() => {
        const others = preferences.pin.filter((v) => v !== value);
        preferences.pin = pinned ? others : [value, ...others].slice(0, 100);
      });
      void refresh(location.href, { keepGroups: true }).then(() => {
        // The list was drawn again: give the focus back to the same pin unless it has moved on.
        if (document.activeElement !== document.body) return;
        [...root.querySelectorAll('[data-chooser-pin]')]
          .find((button) => button.dataset.chooserPin === value && button.getClientRects().length)
          ?.focus();
      });
      return;
    }
    // A group that fits one request opens in place; a longer one follows the link to its own pages.
    const rest = event.target.closest('[data-chooser-group-link="inline"]');
    if (rest && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) {
      event.preventDefault();
      const group = rest.closest('.chooser-group');
      void showGroup(group).then(() => {
        if (document.activeElement === document.body) group.querySelector('summary').focus();
      });
      return;
    }
    const link = event.target.closest('[data-chooser-more],[data-chooser-clear]');
    if (link) {
      event.preventDefault();
      if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ link.hasAttribute('data-chooser-clear')) {
        form.reset();
        form.querySelector('[name=q]').value = '';
        for (const option of form.querySelectorAll('select option')) option.selected = false;
      }
      void refresh(link.href);
    }
    const display = event.target.closest('[data-chooser-display]');
    if (display) {
      presentation(root.dataset.presentation !== 'dialog');
      root.querySelector('input[type=search]').focus();
    }
  });
  // toggle does not bubble. The browser also sends it for a group that arrives open: settleGroups has seen those.
  root.addEventListener(
    'toggle',
    (event) => {
      const group = event.target;
      if (!group.matches('.chooser-group')) return;
      if (group.open && restLink(group) && !settled.has(group)) void showGroup(group);
      // Folded and opened again, a group the page sent open with part of its rows loads the rest.
      if (!group.open && !('chooserLoaded' in group.dataset)) settled.delete(group);
    },
    true,
  );
  choice.addEventListener('submit', (event) => {
    const card = event.submitter?.closest('[data-chooser-key]');
    if (card) {
      const value = card.dataset.chooserKey;
      change(() => {
        preferences.recent = [value, ...preferences.recent.filter((v) => v !== value)].slice(0, 5);
      });
    }
  });
  globalThis.addEventListener('popstate', () => location.reload());
  presentation(root.dataset.presentation === 'dialog');
  decorate();
  void settleGroups();
  if (preferences.pin.length || preferences.recent.length) void refresh(location.href, { keepGroups: true }); // NOSONAR: module-level promise chain must not block evaluation
}
