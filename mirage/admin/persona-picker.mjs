import {
  indexPersonaCatalog,
  filterPersonaIndex,
  personaFilters,
  foldPersonaText,
  personaGroupSwitchUrl,
  setAllPersonaGroups,
  showsAllPersonaGroups,
} from './persona-search.mjs';
import { personaCard, personaDetailsView, personaHtml } from './persona-picker-view.mjs';

const mounted = new WeakMap();
const reportIndexes = new WeakMap();
function pickerIndex(report) {
  let cached = reportIndexes.get(report);
  if (!cached) {
    const index = indexPersonaCatalog(report);
    cached = {
      index,
      byKey: new Map(index.map((entry) => [entry.key, entry.persona])),
      contexts: new Map((report.contexts ?? []).map((context) => [context.id, context])),
    };
    reportIndexes.set(report, cached);
  }
  return cached;
}
const read = (key) => {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '{}');
    const list = (name, limit) =>
      Array.isArray(value?.[name])
        ? [...new Set(value[name].filter((item) => typeof item === 'string'))].slice(0, limit)
        : [];
    return { pinned: list('pinned', 1000), recent: list('recent', 5) };
  } catch {
    return { pinned: [], recent: [] };
  }
};
const write = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false; // optional browser preference
  }
};
const storageKey = (report) => `paqvilo:persona-picker:${report.scope ?? 'local'}`;

export function setPersonaFilterParams(params, state) {
  for (const name of ['q', 'role', 'account', 'group', 'subgroup', 'tag', 'rolesOnly', 'hasRoles']) params.delete(name);
  if (state.q) params.set('q', state.q);
  for (const [field, name] of [
    ['roles', 'role'],
    ['accounts', 'account'],
    ['groups', 'group'],
    ['subgroups', 'subgroup'],
    ['tags', 'tag'],
  ])
    for (const value of state[field] ?? []) params.append(name, value);
  if (state.hideNoRoles) params.set('rolesOnly', '1');
  if (state.withoutRoles) params.set('hasRoles', 'false');
}

export function rememberPersona(report, key) {
  const value = read(storageKey(report));
  value.recent = [key, ...(value.recent ?? []).filter((entry) => entry !== key)].slice(0, 5);
  write(storageKey(report), value);
}

/** Mount on a stable picker node. Typing only updates row visibility/counts;
 * it never redraws the search input or the surrounding administration view. */
export function mountPersonaPicker(root, report, { filters = {}, onSelect, onFilterChange } = {}) {
  if (mounted.has(root)) return mounted.get(root);
  const { index, byKey, contexts } = pickerIndex(report);
  const mode = root.dataset.personaMode;
  const preferences = read(storageKey(report));
  let pinsStored = true;
  let selected = root.querySelector('[data-selected="true"]')?.dataset.personaRow ?? null;
  let state = { q: '', roles: [], accounts: [], groups: [], tags: [], hideNoRoles: false, ...filters };
  let rows = [],
    frame;
  const groupNodes = [...root.querySelectorAll('[data-persona-group], [data-persona-subgroup]')];
  const groupSet = new Set(groupNodes);
  const openGroups = new Map(groupNodes.map((node) => [node, node.open]));
  // Whether the last update opened the groups for a filter rather than as the user left them.
  let filteredShown = false;
  const query = root.querySelector('[data-persona-query]');
  const defaultSection = root.querySelector('[data-persona-default]');
  const defaultKey = defaultSection?.querySelector('[data-persona-row]').dataset.personaRow;
  if (defaultSection) root.insertBefore(defaultSection, root.querySelector('[data-persona-shortcuts="pinned"]'));
  root.querySelector('[data-persona-tools]').hidden = false;
  const active = () =>
    Boolean(
      state.q ||
      state.hideNoRoles ||
      state.withoutRoles ||
      ['roles', 'accounts', 'groups', 'subgroups', 'tags'].some((name) => state[name]?.length),
    );
  const collectRows = () => {
    rows = [...root.querySelectorAll('[data-persona-row]')];
    for (const button of root.querySelectorAll('[data-persona-pin], [data-persona-details]')) button.hidden = false;
    const pinnedKeys = new Set(preferences.pinned);
    for (const button of root.querySelectorAll('[data-persona-pin]')) {
      const pinned = pinnedKeys.has(button.dataset.personaPin);
      if (button.getAttribute('aria-pressed') === String(pinned)) continue;
      button.setAttribute('aria-pressed', String(pinned));
      button.textContent = pinned ? '★' : '☆';
    }
  };
  const shortcuts = () => {
    for (const type of ['pinned', 'recent']) {
      const section = root.querySelector(`[data-persona-shortcuts="${type}"]`);
      const entries = (preferences[type] ?? [])
        .filter((key) => byKey.has(key) && (type !== 'recent' || !(preferences.pinned ?? []).includes(key)))
        .map((key) => byKey.get(key));
      section.querySelector('[data-persona-shortcut-list]').innerHTML =
        `<ul class="persona-list">${entries.map((persona) => personaCard(persona, { mode, selectedKey: selected, contexts, shortcut: true, adminUrl: root.dataset.personaAdminUrl, returnUrl: root.dataset.personaReturnUrl })).join('')}</ul>`;
      section.hidden = !entries.length;
    }
    collectRows();
  };
  // The browser queues a group's toggle event, so a group the user folded or opened since an unfiltered update is
  // read from the group itself before the next update sets it again.
  const rememberGroups = () => {
    if (!filteredShown) for (const node of groupNodes) openGroups.set(node, node.open);
    filteredShown = active();
  };
  const showGroups = (matches) => {
    const counts = new Map(),
      subcounts = new Map();
    for (const entry of matches) {
      counts.set(entry.persona.group, (counts.get(entry.persona.group) ?? 0) + 1);
      if (entry.persona.subgroup) {
        const key = `${entry.persona.group}:${entry.persona.subgroup}`;
        subcounts.set(key, (subcounts.get(key) ?? 0) + 1);
      }
    }
    for (const node of groupNodes) {
      const group = node.dataset.personaGroup,
        subgroup = node.dataset.personaSubgroup;
      const count = subgroup ? (subcounts.get(subgroup) ?? 0) : (counts.get(group) ?? 0);
      node.hidden = !count;
      node.querySelector(':scope > summary .persona-group-count').textContent = String(count);
      node.open = filteredShown ? count > 0 : (openGroups.get(node) ?? false);
    }
  };
  const update = (started = performance.now()) => {
    rememberGroups();
    const matches = filterPersonaIndex(index, state),
      keys = new Set(matches.map((entry) => entry.key));
    for (const node of rows) {
      const hidden = !keys.has(node.dataset.personaRow);
      if (node.hidden !== hidden) node.hidden = hidden;
    }
    showGroups(matches);
    if (defaultSection)
      defaultSection.hidden =
        !keys.has(defaultKey) || preferences.pinned.includes(defaultKey) || preferences.recent.includes(defaultKey);
    for (const section of root.querySelectorAll('[data-persona-shortcuts]'))
      section.hidden = !section.querySelector('[data-persona-row]:not([hidden])');
    const result = root.querySelector('[data-persona-result-count]');
    const count = `${matches.length} of ${report.total} personas`;
    if (result.textContent !== count) result.textContent = count;
    const linkFilters = [
      state.withoutRoles ? 'No web roles' : '',
      ...(state.subgroups ?? []).map((id) => `Subgroup: ${id}`),
    ].filter(Boolean);
    root.querySelector('[data-persona-selection]').textContent = linkFilters.join(' · ');
    root.querySelector('[data-persona-empty]').hidden = matches.length > 0;
    root.dataset.personaMatchedCount = String(matches.length);
    root.dataset.personaFilterMs = String(Math.round((performance.now() - started) * 100) / 100);
    for (const name of ['roles', 'accounts', 'groups', 'tags'])
      root.querySelector(`[data-persona-facet-count="${name}"]`).textContent = state[name]?.length
        ? ` (${state[name].length})`
        : '';
    root.dispatchEvent(
      new CustomEvent('persona-filtered', {
        bubbles: true,
        detail: { count: matches.length, total: report.total, durationMs: Number(root.dataset.personaFilterMs) },
      }),
    );
  };
  const schedule = () => {
    const started = performance.now();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!root.isConnected) return;
      update(started);
      onFilterChange?.(state);
    });
  };
  const syncControls = () => {
    query.value = state.q ?? '';
    root.querySelector('[data-persona-roles-only]').checked = Boolean(state.hideNoRoles);
    for (const checkbox of root.querySelectorAll('[data-persona-filter]'))
      checkbox.checked = (state[checkbox.dataset.personaFilter] ?? []).includes(checkbox.value);
  };
  const facet = (name) => {
    const options = new Map(),
      groupLabels = new Map((report.groups ?? []).map((group) => [group.id, group.label]));
    const add = (value, label) => {
      const previous = options.get(value);
      options.set(value, { value, label, count: (previous?.count ?? 0) + 1 });
    };
    for (const { persona } of index) {
      if (name === 'roles') for (const value of persona.roles ?? []) add(value, value);
      else if (name === 'tags') for (const value of persona.tags ?? []) add(value, value);
      else if (name === 'groups') add(persona.group, groupLabels.get(persona.group) ?? 'Other contacts');
      else
        add(
          persona.account?.id || persona.account?.name || '__none',
          persona.account?.name || persona.account?.id || 'No account',
        );
    }
    return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
  };
  root.addEventListener(
    'toggle',
    (event) => {
      const target = event.target;
      if (target.dataset.personaFacet && target.open && !target.dataset.personaLoaded) {
        const name = target.dataset.personaFacet,
          options = facet(name);
        const searchInput =
          options.length > 10
            ? `<input type="search" data-persona-facet-search="${name}" aria-label="Find ${name}" placeholder="Find ${name}">`
            : '';
        const optionItems =
          options
            .map(
              (option) =>
                `<label><input type="checkbox" data-persona-filter="${name}" value="${personaHtml(option.value)}"${(state[name] ?? []).includes(option.value) ? ' checked' : ''}><span>${personaHtml(option.label)} <small>(${option.count})</small></span></label>`,
            )
            .join('') || '<p>No values available.</p>';
        target.querySelector('[data-persona-options]').innerHTML = `${searchInput}${optionItems}`;
        target.dataset.personaLoaded = 'true';
      } else if (groupSet.has(target) && !active()) openGroups.set(target, target.open);
    },
    true,
  );
  root.addEventListener('input', (event) => {
    if (event.target.matches('[data-persona-query]')) {
      state.q = event.target.value;
      schedule();
    }
    if (event.target.dataset.personaFacetSearch) {
      const wanted = foldPersonaText(event.target.value);
      for (const label of event.target.parentElement.querySelectorAll('label'))
        label.hidden = !foldPersonaText(label.textContent).includes(wanted);
    }
  });
  query.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  root.addEventListener('change', (event) => {
    const name = event.target.dataset.personaFilter;
    if (name)
      state[name] = [...root.querySelectorAll(`[data-persona-filter="${name}"]:checked`)].map((input) => input.value);
    else if (event.target.matches('[data-persona-roles-only]')) {
      state.hideNoRoles = event.target.checked;
      if (state.hideNoRoles) state.withoutRoles = false;
    } else return;
    schedule();
  });
  const clearSelection = () => {
    state = { q: '', roles: [], accounts: [], groups: [], tags: [], hideNoRoles: false };
    syncControls();
    for (const input of root.querySelectorAll('[data-persona-facet-search]')) {
      input.value = '';
      for (const label of input.parentElement.querySelectorAll('label')) label.hidden = false;
    }
    schedule();
  };
  const togglePin = (button) => {
    const key = button.dataset.personaPin;
    const hadFocus = document.activeElement === button;
    const unpin = preferences.pinned.includes(key);
    // Another tab or picker may have saved since this one read the lists: apply the one change to the stored lists.
    // After a failed write the pins live in this picker only, so they are not read again.
    if (pinsStored) Object.assign(preferences, read(storageKey(report)));
    const pinned = new Set(preferences.pinned);
    if (unpin) pinned.delete(key);
    else pinned.add(key);
    preferences.pinned = [...pinned];
    pinsStored = write(storageKey(report), preferences);
    shortcuts();
    update();
    if (hadFocus && !button.isConnected) {
      const selector = `[data-persona-pin="${CSS.escape(key)}"]`;
      const visible = (candidate) =>
        candidate && !candidate.closest('details:not([open]), [hidden]') && candidate.getClientRects().length > 0;
      const groupPin = root.querySelector(`.persona-groups ${selector}`);
      const replacement = visible(groupPin) ? groupPin : [...root.querySelectorAll(selector)].find(visible);
      (replacement ?? query).focus();
    }
  };
  const showDetails = (key) => {
    const persona = byKey.get(key),
      dialog = document.createElement('dialog');
    dialog.className = 'persona-dialog';
    dialog.setAttribute('aria-labelledby', 'persona-detail-title');
    dialog.innerHTML = personaDetailsView(persona, contexts.get(persona.context));
    dialog.querySelector('button').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
  };
  const choosePersona = (key) => {
    selected = key;
    for (const node of rows) {
      const chosen = node.dataset.personaRow === selected;
      node.dataset.selected = String(chosen);
      const action = node.querySelector('[data-persona-choose]');
      if (action) {
        action.setAttribute('aria-pressed', String(chosen));
        action.classList.toggle('persona-primary', chosen);
      }
    }
    onSelect?.(byKey.get(selected), selected);
    root.dispatchEvent(
      new CustomEvent('persona-selected', { bubbles: true, detail: { persona: byKey.get(selected), key: selected } }),
    );
  };
  root.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || !root.contains(button)) return;
    if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-persona-clear'))
      return clearSelection();
    if (button.dataset.personaPin) return togglePin(button);
    if (button.dataset.personaDetails) return showDetails(button.dataset.personaDetails);
    if (button.dataset.personaChoose) choosePersona(button.dataset.personaChoose);
  });
  const form = root.closest('form');
  // The choice is remembered as the form is sent: the page that answers the sign-in is not the sign-in page.
  form?.addEventListener('submit', (event) => {
    if (mode !== 'signin') return;
    if (event.submitter?.name === 'personaKey') rememberPersona(report, event.submitter.value);
    else if (event.submitter?.name === 'contactId') rememberPersona(report, '@contact:' + event.submitter.value);
  });
  shortcuts();
  syncControls();
  update();
  const controller = {
    setFilters(next) {
      state = { ...state, ...next };
      syncControls();
      update();
    },
    remember(key) {
      rememberPersona(report, key);
      preferences.recent = read(storageKey(report)).recent;
      shortcuts();
      update();
    },
    getFilters: () => ({ ...state }),
    report,
  };
  mounted.set(root, controller);
  return controller;
}

async function enhanceSignIn() {
  const roots = [...document.querySelectorAll('[data-persona-picker][data-persona-mode="signin"]')];
  if (!roots.length) return;
  try {
    const query = setAllPersonaGroups(
      new URLSearchParams(),
      showsAllPersonaGroups(new URLSearchParams(location.search)),
    ).toString();
    const response = await fetch('/__sim/api/personas' + (query && '?' + query));
    if (!response.ok) return;
    const report = await response.json();
    if (!report.enabled) return;
    for (const root of roots)
      mountPersonaPicker(root, report, {
        filters: personaFilters(location.search),
        onFilterChange: (state) => {
          const url = new URL(location.href);
          setPersonaFilterParams(url.searchParams, state);
          history.replaceState(history.state, '', url);
          // The switch keeps the filters chosen since the page was rendered.
          const groupSwitch = root.querySelector('[data-persona-groups-switch]');
          if (groupSwitch) groupSwitch.setAttribute('href', personaGroupSwitchUrl(url));
        },
      });
  } catch {
    /* Server-rendered groups remain usable without enhancement. */
  }
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enhanceSignIn, { once: true });
  else void enhanceSignIn(); // NOSONAR: module-level promise chain must not block evaluation
}
