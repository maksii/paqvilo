import { cloneJson, parseJson, stringifyJson } from './exact-json.mjs';
import { personaHtml as h, renderPersonaPicker } from './persona-picker-view.mjs';
import { mountPersonaPicker, rememberPersona, setPersonaFilterParams } from './persona-picker.mjs';
import {
  foldPersonaText,
  personaFilters,
  personaRowKey,
  setAllPersonaGroups,
  showsAllPersonaGroups,
} from './persona-search.mjs';

const hashParams = () => new URLSearchParams(location.hash.split('?')[1] ?? '');
function updatePickerRoute(update) {
  const path = location.hash.split('?')[0];
  const params = hashParams();
  update(params);
  history.replaceState(history.state, '', path + (params.size ? '?' + params : ''));
}

/**
 * The persona report of the current route. A link to a persona that the startup profile hides loads all groups, so the
 * linked persona can be selected.
 */
export async function loadPersonaReport(request) {
  const params = hashParams();
  const all = () => request('/personas?' + setAllPersonaGroups(new URLSearchParams(), true));
  if (showsAllPersonaGroups(params)) return all();
  const report = await request('/personas');
  const linked = params.get('persona');
  const listed = () => [...report.personas, ...report.other].some((persona) => personaRowKey(persona) === linked);
  return linked && report.groupFilter && !listed() ? all() : report;
}

// Turning the switch over drops the linked persona, which would otherwise load all groups again.
function groupSwitchRoute(report) {
  const params = setAllPersonaGroups(hashParams(), !report.groupFilter?.showingAll);
  params.delete('persona');
  return location.hash.split('?')[0] + '?' + params;
}

const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};

export function personaSessionPanel(report, session, selectedKey) {
  const params = hashParams();
  const legacyKey = params.get('contact');
  const linkedKey = params.get('persona') ?? (report.personas.some((p) => p.key === legacyKey) ? legacyKey : null);
  const entries = [...report.personas, ...report.other];
  const selected =
    linkedKey === null
      ? (entries.find((p) => personaRowKey(p) === selectedKey) ??
        entries.find((p) => p.contactId === session?.contactId) ??
        entries.find((p) => p.default) ??
        entries[0])
      : entries.find((p) => personaRowKey(p) === linkedKey);
  const key = selected ? personaRowKey(selected) : '';
  const signedIn = session?.signedIn ? 'Signed in as ' + h(session.name ?? session.contactId) : 'Signed out';
  return `<section id="persona-session-panel" class="panel"><h2>This browser’s portal session</h2><p>${signedIn} · ${h((session?.roles ?? []).join(', ') || 'No web roles')}</p><p class="muted">Choose a persona to sign in as its contact. A persona with a context opens in a separate local runtime with its own data and session.</p>${linkedKey && !selected ? '<p class="notice">The linked persona is unavailable. Choose a persona below.</p>' : ''}<div class="toolbar persona-launchbar"><span data-persona-launch-summary>Selected: ${h(selected?.label ?? selected?.name ?? 'None')}</span><button id="persona-launch" type="button" class="button primary" data-persona-launch="${h(key)}"${selected ? '' : ' disabled'}>${h(launchLabel(report, selected))}</button>${session?.signedIn ? '<button class="button" data-action="session-sign-out">Sign out</button>' : ''}</div>${renderPersonaPicker(report, { id: 'browser-persona-picker', enhanced: true, collapsed: true, selectedKey: key, groupSwitchUrl: groupSwitchRoute(report) })}</section>`;
}

function launchLabel(report, persona) {
  if (persona?.context)
    return 'Open ' + (report.contexts.find((c) => c.id === persona.context)?.label ?? persona.context);
  return 'Sign in as ' + (persona?.label ?? persona?.name ?? 'persona');
}

export function personaManagementPanel(report) {
  const owner = report.contextRuntime
    ? `<section class="panel section-gap"><h2>Isolated setup: ${h(report.contextRuntime.label)}</h2><p>Changes here belong to this copy. <a href="${h(report.contextRuntime.ownerOrigin)}/_sim/#identity">Return to the parent runtime to launch another setup or stop this copy.</a></p></section>`
    : '';
  return `${owner}<details id="persona-management-panel" class="panel section-gap" data-persona-management data-ui-section="persona-management-panel"><summary>Persona catalogue &amp; local runtimes</summary><div data-persona-management-body></div></details><section id="persona-scenarios-panel" class="panel section-gap"><h2>Catalogue scenarios</h2><p class="note">Launch to sign in as the scenario’s persona and open its start page. Scenarios with a data preset or context run in a separate local runtime.</p>${chooseLazily(
    () => report.scenarios.length,
    () =>
      report.groups
        .map((group) => {
          const items = report.scenarios.filter((s) => s.group === group.id);
          return chooseLazily(
            () => items.length,
            () =>
              `<details><summary>${h(group.label)} (${items.length})</summary><ul class="persona-list">${items.map((s) => '<li class="persona-card"><div><strong>' + h(s.label) + '</strong><p>' + h(s.description ?? '') + '</p><small>' + h(s.persona) + ' · ' + h(s.context ?? 'Default setup') + ' · ' + h(s.startPath ?? '/') + '</small></div><button class="button" data-persona-scenario="' + h(s.id) + '">Launch scenario</button></li>').join('')}</ul></details>`,
            () => '',
          );
        })
        .join(''),
    () => '<p class="ui-empty">No catalogue scenarios. Add one in catalogue management or a data pack.</p>',
  )}</section>${report.diagnostics.length ? '<section class="panel section-gap"><h2>Catalogue diagnostics</h2><ul>' + report.diagnostics.map((d) => '<li><code>' + h(d.code) + '</code> ' + h(d.key) + ' (' + h(d.source) + ')</li>').join('') + '</ul></section>' : ''}`;
}

function chooser(report, selectedContactId, choose) {
  const dialog = document.createElement('dialog');
  dialog.className = 'persona-dialog persona-picker-dialog';
  dialog.setAttribute('aria-labelledby', 'contact-persona-title');
  dialog.innerHTML = `<div class="persona-dialog-heading"><h2 id="contact-persona-title">Choose a contact persona</h2><button type="button" class="button" data-close>Close</button></div>${renderPersonaPicker(report, { id: 'contact-persona-picker', enhanced: true, collapsed: true, selectedContactId, autofocus: true })}`;
  document.body.append(dialog);
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  mountPersonaPicker(dialog.querySelector('[data-persona-picker]'), report, {
    onSelect: (persona) => {
      dialog.close();
      choose(persona);
      document.querySelector('[data-persona-contact-chooser]')?.focus({ preventScroll: true });
    },
  });
  dialog.showModal();
}

const emptyCatalog = () => ({ version: 1, groups: [], personas: [] });
const administrations = new WeakMap();
const managementViews = new Map();
const kindLabels = { personas: 'persona', groups: 'group', contexts: 'context', scenarios: 'scenario' };
const fields = {
  personas: [
    ['key', 'Key', 'text', true],
    ['contactId', 'Contact ID', 'contact', true],
    ['label', 'Label'],
    ['group', 'Group', 'group', true],
    ['subgroup', 'Subgroup', 'subgroup'],
    ['tags', 'Tags (space separated)'],
    ['description', 'Description', 'textarea'],
    ['order', 'Order', 'number'],
    ['startPath', 'Start page'],
    ['context', 'Context', 'context'],
    ['extensions', 'Namespaced extensions (JSON)', 'json'],
  ],
  groups: [
    ['id', 'ID', 'text', true],
    ['label', 'Label', 'text', true],
    ['hint', 'Hint'],
    ['order', 'Order', 'number'],
    ['subgroups', 'Subgroups', 'subgroups'],
  ],
  contexts: [
    ['id', 'ID', 'text', true],
    ['label', 'Label', 'text', true],
    ['description', 'Description', 'textarea'],
    ['order', 'Order', 'number'],
    ['profile', 'Deployment profile', 'profile'],
    ['profilePages', 'Pages enabled', 'boolean'],
    ['profileEnvironment', 'Environment variables enabled', 'boolean'],
    ['profileConnections', 'Connection references enabled', 'boolean'],
    ['environmentVariables', 'Environment variables', 'map'],
    ['snippetOverrides', 'Content snippet overrides', 'map'],
    ['settingOverrides', 'Site setting overrides', 'map'],
    ['preset', 'Preset', 'preset'],
    ['startPath', 'Start page'],
    ['locale', 'Browser locale'],
    ['timezoneId', 'Browser time zone'],
    ['width', 'Viewport width', 'number'],
    ['height', 'Viewport height', 'number'],
    ['colorScheme', 'Color scheme', 'colorScheme'],
    ['extensions', 'Namespaced extensions (JSON)', 'json'],
  ],
  scenarios: [
    ['id', 'ID', 'text', true],
    ['label', 'Label', 'text', true],
    ['description', 'Description', 'textarea'],
    ['order', 'Order', 'number'],
    ['group', 'Group', 'group', true],
    ['subgroup', 'Subgroup', 'subgroup'],
    ['persona', 'Persona', 'persona', true],
    ['context', 'Context', 'context'],
    ['preset', 'Preset', 'preset'],
    ['startPath', 'Start page'],
  ],
};
const rowId = (type, row) => row[type === 'personas' ? 'key' : 'id'];
const CHOICE_FIELDS = new Set([
  'group',
  'subgroup',
  'context',
  'persona',
  'profile',
  'colorScheme',
  'boolean',
  'preset',
]);
function maps(value = {}) {
  return Object.entries(value)
    .map(
      ([name, value]) =>
        `<div class="persona-map-row"><label>Name<input data-map-name value="${h(name)}" required></label><label>JSON value<textarea data-map-value rows="2" spellcheck="false" required>${h(stringifyJson(value))}</textarea></label><button type="button" class="button" data-remove-row aria-label="Remove value">Remove</button></div>`,
    )
    .join('');
}

function readMapField(form, name, row) {
  const map = {};
  for (const node of form.querySelector(`[data-map="${name}"]`).querySelectorAll('.persona-map-row')) {
    const key = node.querySelector('[data-map-name]').value.trim();
    if (!key) throw new Error('Override names cannot be empty.');
    if (Object.hasOwn(map, key)) throw new Error('Duplicate override: ' + key);
    let value;
    try {
      value = parseJson(node.querySelector('[data-map-value]').value);
    } catch {
      throw new Error(`Enter valid JSON for the override “${key}”.`);
    }
    Object.defineProperty(map, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (Object.keys(map).length) row[name] = map;
}

function readSubgroups(form, row) {
  row.subgroups = [...form.querySelectorAll('[data-subgroups] .persona-map-row')].map((node) => ({
    id: node.querySelector('[data-subgroup-id]').value,
    label: node.querySelector('[data-subgroup-label]').value,
    ...(node.querySelector('[data-subgroup-hint]').value.trim()
      ? { hint: node.querySelector('[data-subgroup-hint]').value.trim() }
      : {}),
    ...(node.querySelector('[data-subgroup-order]').value
      ? { order: Number(node.querySelector('[data-subgroup-order]').value) }
      : {}),
  }));
}

function readEditorField(form, data, row, name, kind) {
  const entered = String(data.get(name) ?? '');
  const value = kind === 'textarea' ? entered : entered.trim();
  if (kind === 'map') readMapField(form, name, row);
  else if (kind === 'subgroups') readSubgroups(form, row);
  else if (value)
    row[name] = chooseLazily(
      () => kind === 'number',
      () => Number(value),
      () =>
        chooseLazily(
          () => kind === 'json',
          () => {
            try {
              return parseJson(value);
            } catch {
              throw new Error('Enter valid JSON for namespaced extensions.');
            }
          },
          () => (name === 'tags' ? value.split(/\s+/) : value),
        ),
    );
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function finalizeContextRow(row) {
  if (row.profile) row.deploymentProfile = { profile: row.profile === '__none' ? null : row.profile };
  const enabled = {};
  for (const [field, key] of [
    ['profilePages', 'pages'],
    ['profileEnvironment', 'environmentVariables'],
    ['profileConnections', 'connectionReferences'],
  ]) {
    if (row[field]) enabled[key] = row[field] === 'true';
    delete row[field];
  }
  if (Object.keys(enabled).length) {
    if (!row.deploymentProfile) throw new Error('Choose a deployment profile before overriding its section switches.');
    row.deploymentProfile.enabled = enabled;
  }
  delete row.profile;
  if (row.snippetOverrides || row.settingOverrides)
    row.portalOverrides = {
      ...(row.snippetOverrides ? { snippets: row.snippetOverrides } : {}),
      ...(row.settingOverrides ? { settings: row.settingOverrides } : {}),
    };
  delete row.snippetOverrides;
  delete row.settingOverrides;
  const browser = {};
  for (const name of ['locale', 'timezoneId', 'colorScheme']) {
    if (row[name]) browser[name] = row[name];
    delete row[name];
  }
  if (row.width !== undefined || row.height !== undefined) {
    if (row.width === undefined || row.height === undefined) throw new Error('Enter both viewport width and height.');
    browser.viewport = { width: row.width, height: row.height };
  }
  delete row.width;
  delete row.height;
  if (Object.keys(browser).length) row.browser = browser;
}

function choiceControlMarkup(name, label, required, value, options) {
  return `<label>${h(label)}${required ? ' (required)' : ''}<select name="${name}"${required ? ' required' : ''}>${[
    ...options,
    ...(value !== undefined && value !== '' && !options.some(([id]) => id === String(value))
      ? [[String(value), 'Unavailable: ' + value]]
      : []),
  ]
    .map(
      ([id, label]) =>
        '<option value="' +
        h(id) +
        '"' +
        (String(value ?? '') === id ? ' selected' : '') +
        '>' +
        h(!id && required ? `Select a ${name}` : label) +
        '</option>',
    )
    .join('')}</select></label>`;
}

function textControlMarkup(name, label, kind, value) {
  return `<label>${h(label)}<textarea name="${name}" rows="${kind === 'json' ? 3 : 4}">${h(
    chooseLazily(
      () => kind === 'json',
      () => (value ? stringifyJson(value, 2) : ''),
      () => value ?? '',
    ),
  )}</textarea></label>`;
}

const fieldHints = {
  key: 'Use lowercase letters, numbers, dots, underscores or hyphens. Start with a letter or number.',
  id: 'Use lowercase letters, numbers, dots, underscores or hyphens. Start with a letter or number.',
  contactId: 'Find a contact by name or enter the contact’s GUID.',
  startPath: 'Enter a local path beginning with /, such as /account.',
  locale: 'Use a language tag such as en-GB.',
  timezoneId: 'Use an IANA time zone such as Europe/London.',
  order: 'Lower numbers appear first. The default is 1000.',
  hint: 'Use up to 160 characters to describe this group in the picker.',
  width: 'Enter width and height in pixels (1–16384 each).',
};
const identifierPattern = String.raw` pattern="[a-z0-9][a-z0-9._\-]*"`;
function inputControlMarkup(name, label, kind, required, value, original) {
  const identity = ['key', 'id'].includes(name);
  const range = ['width', 'height'].includes(name) ? ' min="1" max="16384"' : '';
  const hint = identity && original[name] ? 'This identifier cannot be changed.' : fieldHints[name];
  const description = hint ? ` aria-describedby="persona-field-${name}"` : '';
  const hintMarkup = hint ? `<small id="persona-field-${name}">${h(hint)}</small>` : '';
  return `<div class="persona-editor-field"><label for="persona-edit-${name}">${h(label)}${required ? ' (required)' : ''}</label><input id="persona-edit-${name}" name="${name}" type="${kind === 'number' ? 'number' : 'text'}"${kind === 'contact' ? ' list="persona-contact-options"' : ''}${range}${identity ? identifierPattern : ''} value="${h(Array.isArray(value) ? value.join(' ') : (value ?? ''))}"${description}${required ? ' required' : ''}${original[name] && identity ? ' readonly' : ''}>${hintMarkup}</div>`;
}

export function mountPersonaAdministration(
  root,
  report,
  {
    request,
    refresh,
    notify,
    askConfirmation,
    setButtonPending,
    session: _session,
    selectedKey: _selectedKey,
    onSelected,
    onContact,
  },
) {
  administrations.get(root)?.abort();
  const controller = new AbortController();
  administrations.set(root, controller);
  const picker = root.querySelector('#browser-persona-picker');
  if (picker)
    mountPersonaPicker(picker, report, {
      filters: personaFilters(hashParams()),
      onSelect: (persona, key) => {
        onSelected?.(key);
        updatePickerRoute((params) => params.set('persona', key));
        root.querySelector('[data-persona-launch-summary]').textContent =
          'Selected: ' + (persona.label ?? persona.name);
        const button = root.querySelector('[data-persona-launch]');
        button.dataset.personaLaunch = key;
        button.textContent = launchLabel(report, persona);
        button.disabled = false;
        button.focus();
      },
      onFilterChange: (filters) => updatePickerRoute((params) => setPersonaFilterParams(params, filters)),
    });
  const launch = async (body) => {
    const result = await request('/personas/launch', { method: 'POST', body: JSON.stringify(body) });
    rememberPersona(report, result.personaKey);
    // The server sets the selected runtime's cookie. Explicit navigation works
    // with popup blocking and keeps the administration tab available via Back.
    location.assign(result.url);
  };
  root.addEventListener(
    'click',
    async (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      if (
        !button.dataset.personaLaunch &&
        !button.dataset.personaScenario &&
        !(
          /* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute(
            'data-persona-contact-chooser',
          )
        )
      )
        return;
      if (setButtonPending(button, true) === false) return;
      try {
        if (button.dataset.personaLaunch) {
          const key = button.dataset.personaLaunch;
          if (key.startsWith('@contact:')) {
            await request('/session/sign-in', { method: 'POST', body: JSON.stringify({ contactId: key.slice(9) }) });
            rememberPersona(report, key);
            location.assign('/');
          } else {
            const returnUrl = hashParams().get('returnUrl');
            await launch({ personaKey: key, ...(returnUrl ? { returnUrl } : {}) });
          }
        }
        if (button.dataset.personaScenario) await launch({ scenario: button.dataset.personaScenario });
        if (
          /* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute(
            'data-persona-contact-chooser',
          )
        )
          chooser(report, button.dataset.contactId, onContact);
      } catch (error) {
        setButtonPending(button, false, true);
        notify(error.message, true);
      } finally {
        setButtonPending(button, false);
      }
    },
    { signal: controller.signal },
  );
  const panel = root.querySelector('[data-persona-management]');
  if (!panel) return;
  const loadManagement = () => {
    if (panel.open && !panel.dataset.loaded) {
      panel.dataset.loaded = 'true';
      management(panel.querySelector('[data-persona-management-body]'));
    }
  };
  panel.addEventListener('toggle', loadManagement, { signal: controller.signal });
  loadManagement();

  function management(container) {
    const view = location.hash.split(/[/?]/, 1)[0];
    const selection = managementViews.get(view) ?? { type: 'personas', page: 0, search: '', importDraft: '' };
    managementViews.set(view, selection);
    container.innerHTML = `<p>Organize personas, their groups, contexts and scenarios here. Customize a data pack entry to save a local override. Manage web roles in Contact web-role memberships.</p><div class="toolbar"><label for="persona-catalogue-section">Catalogue section</label><select id="persona-catalogue-section" data-kind>${Object.keys(
      fields,
    )
      .map(
        (type) =>
          `<option value="${type}"${type === selection.type ? ' selected' : ''}>${h(type[0].toUpperCase() + type.slice(1))}</option>`,
      )
      .join(
        '',
      )}</select><input type="search" id="persona-management-search" data-management-search aria-label="Find catalogue entry" placeholder="Find a catalogue entry" value="${h(selection.search)}"><button class="button" data-add-entry></button><button class="button" data-export>Export catalogue</button></div><p role="status" data-management-count></p><div data-management-list></div><details data-ui-section="persona-catalogue-import"><summary>Replace local catalogue</summary><p>Paste a version 1 catalogue. Replacing it removes local entries absent from the import.</p><label for="persona-catalogue-json">Catalogue JSON</label><textarea id="persona-catalogue-json" data-import rows="8" spellcheck="false">${h(selection.importDraft)}</textarea><p class="form-error" role="alert" data-import-error></p><button class="button" data-import-save>Validate and replace</button></details><details data-ui-section="persona-catalogue-reset"><summary>Reset local catalogue</summary><p>Remove the local overrides and return to the catalogue from your data packs.</p><button class="button danger" data-reset-catalog>Reset local catalogue</button></details><h3>Isolated local runtimes (${report.runtimes.items.length}/${report.runtimes.maxInstances})</h3><p>Each runtime keeps its edits until discarded or until this runtime stops.</p><ul class="persona-management-list">${report.runtimes.items.map((item) => '<li><span>' + (item.status === 'stopping' ? h(item.label) : '<a href="' + h(item.origin) + '" target="_blank" rel="noopener">' + h(item.label) + '</a>') + ' · ' + h(item.instanceKey) + ' · ' + (item.status === 'stopping' ? 'Cleanup incomplete' : 'Running') + '</span><button class="button" data-stop-runtime="' + h(item.id) + '">' + (item.status === 'stopping' ? 'Retry stop and discard' : 'Stop and discard') + '</button></li>').join('') || '<li>No isolated runtimes running.</li>'}</ul>`;
    const updateAfterWrite = async (message) => {
      const current = await refresh();
      notify(current === false ? message + ' Select Refresh to reload the catalogue.' : message, current === false);
    };
    const save = async (catalog, onSaved) => {
      await request('/persona-catalog', {
        method: 'PUT',
        body: stringifyJson({ catalog, expectedDigest: report.catalogDigest }),
      });
      onSaved?.();
      await updateAfterWrite('Local catalogue saved.');
    };
    const searchable = Object.fromEntries(
      Object.keys(fields).map((type) => [
        type,
        (report.catalog[type] ?? []).map((row) => ({ row, text: foldPersonaText(JSON.stringify(row)) })),
      ]),
    );
    const renderList = () => {
      const { type, search } = selection;
      const query = foldPersonaText(search.trim());
      const rows = searchable[type].filter(({ text }) => text.includes(query));
      const pages = Math.max(1, Math.ceil(rows.length / 25));
      const page = (selection.page = Math.max(0, Math.min(selection.page, pages - 1)));
      const kind = kindLabels[type];
      container.querySelector('[data-add-entry]').textContent = `Add ${kind}`;
      const unit = rows.length === 1 ? 'entry' : 'entries';
      container.querySelector('[data-management-count]').textContent = rows.length
        ? `${rows.length} ${unit} · Page ${page + 1} of ${pages}`
        : '';
      const list = container.querySelector('[data-management-list]');
      if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'ui-empty';
        empty.textContent = query
          ? 'No entries match your search.'
          : `No ${type} in the catalogue. Use Add ${kind} to create one.`;
        list.replaceChildren(empty);
        return;
      }
      const localIds = new Set((report.stateCatalog?.[type] ?? []).map((row) => rowId(type, row)));
      const previousDisabled = page ? '' : ' disabled';
      const nextDisabled = page + 1 < pages ? '' : ' disabled';
      const pagination =
        pages > 1
          ? `<div class="toolbar"><button class="button" data-prev${previousDisabled}>Previous</button><button class="button" data-next${nextDisabled}>Next</button></div>`
          : '';
      list.innerHTML = `<ul class="persona-management-list">${rows
        .slice(page * 25, page * 25 + 25)
        .map(({ row }) => {
          const id = rowId(type, row),
            local = localIds.has(id);
          const title = h(row.label ?? id);
          const action = local ? 'Edit' : 'Customize';
          const key = row.label && row.label !== id ? ` <code>${h(id)}</code>` : '';
          const remove = local
            ? `<button class="button" data-delete-entry="${h(id)}" aria-label="Remove override for ${title}">Remove override</button>`
            : '';
          return `<li><span><strong>${title}</strong>${key}<small>${local ? 'Local override' : 'Data pack'}</small></span><button class="button" data-edit-entry="${h(id)}" aria-label="${action} ${title}">${action}</button>${remove}</li>`;
        })
        .join('')}</ul>${pagination}`;
    };
    const withDependencies = (base, type, row) => {
      const put = (kind, item) => {
        base[kind] ??= [];
        const id = rowId(kind, item),
          at = base[kind].findIndex((value) => rowId(kind, value) === id);
        if (at < 0) base[kind].push(cloneJson(item));
        else base[kind][at] = cloneJson(item);
      };
      const ensure = (kind, id) => {
        if (!id || (base[kind] ?? []).some((item) => rowId(kind, item) === id)) return;
        const item = (report.catalog[kind] ?? []).find((item) => rowId(kind, item) === id);
        if (!item) return;
        put(kind, item);
        if (kind === 'personas') {
          ensure('groups', item.group);
          ensure('contexts', item.context);
        }
      };
      put(type, row);
      if (type === 'personas' || type === 'scenarios') {
        ensure('groups', row.group);
        ensure('contexts', row.context);
      }
      if (type === 'scenarios') ensure('personas', row.persona);
      return base;
    };
    container.addEventListener('change', (event) => {
      if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ event.target.hasAttribute('data-kind')) {
        selection.type = event.target.value;
        selection.page = 0;
        renderList();
      }
    });
    container.querySelector('[data-management-search]').oninput = (event) => {
      selection.search = event.target.value;
      selection.page = 0;
      renderList();
    };
    container.querySelector('[data-import]').oninput = (event) => {
      selection.importDraft = event.target.value;
      container.querySelector('[data-import-error]').textContent = '';
    };
    container.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      const { type } = selection;
      const editorSave = (row) => save(withDependencies(cloneJson(report.stateCatalog ?? emptyCatalog()), type, row));
      try {
        if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-prev')) {
          selection.page--;
          renderList();
          (container.querySelector('[data-prev]:enabled') ?? container.querySelector('[data-next]'))?.focus();
        }
        if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-next')) {
          selection.page++;
          renderList();
          (container.querySelector('[data-next]:enabled') ?? container.querySelector('[data-prev]'))?.focus();
        }
        if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-add-entry'))
          edit(type, {}, editorSave, button);
        if (button.dataset.editEntry) {
          const row = report.catalog[type].find((row) => rowId(type, row) === button.dataset.editEntry);
          edit(type, row, editorSave, button);
        }
        if (button.dataset.deleteEntry) {
          const id = button.dataset.deleteEntry;
          askConfirmation(
            `Remove the override for ${id}?`,
            'The data pack version will be used if there is one. Otherwise, this entry will be removed.',
            async () => {
              const base = cloneJson(report.stateCatalog);
              base[type] = base[type].filter((row) => rowId(type, row) !== id);
              await save(base);
            },
            'Remove override',
          );
        }
        if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-export')) {
          const blob = new Blob([stringifyJson(report.catalog, 2) + '\n'], { type: 'application/json' }),
            url = URL.createObjectURL(blob),
            a = document.createElement('a');
          a.href = url;
          a.download = 'persona-catalog.json';
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-import-save')) {
          const input = container.querySelector('[data-import]');
          let catalog;
          try {
            catalog = parseJson(input.value);
          } catch {
            container.querySelector('[data-import-error]').textContent =
              'Enter a valid JSON catalogue before replacing it.';
            input.focus();
            return;
          }
          askConfirmation(
            'Replace the local catalogue?',
            'Local entries absent from the import will be removed. Data pack entries and contacts are kept.',
            () =>
              save(catalog, () => {
                selection.importDraft = '';
              }),
            'Replace catalogue',
          );
        }
        if (
          /* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-reset-catalog')
        ) {
          askConfirmation(
            'Reset the local catalogue?',
            'This removes every local metadata override.',
            async () => {
              await request('/persona-catalog', {
                method: 'DELETE',
                body: JSON.stringify({ expectedDigest: report.catalogDigest }),
              });
              await updateAfterWrite('Local catalogue reset.');
            },
            'Reset catalogue',
          );
        }
        if (button.dataset.stopRuntime) {
          const runtime = report.runtimes.items.find((item) => item.id === button.dataset.stopRuntime);
          askConfirmation(
            `Discard ${runtime.label}?`,
            'This stops the isolated runtime and deletes its local edits.',
            async () => {
              try {
                await request('/persona-runtimes/' + encodeURIComponent(runtime.id), { method: 'DELETE' });
              } catch (error) {
                await refresh();
                throw error;
              }
              await updateAfterWrite('Isolated runtime stopped and discarded.');
            },
            'Stop and discard',
          );
        }
      } catch (error) {
        notify(error.message, true);
      }
    });
    renderList();
  }

  function edit(type, original, save, trigger) {
    const dialog = document.createElement('dialog');
    dialog.className = 'persona-dialog';
    dialog.setAttribute('aria-labelledby', 'persona-editor-title');
    const existing = rowId(type, original);
    const values = {
      ...original,
      profile: original.deploymentProfile?.profile ?? (original.deploymentProfile ? '__none' : ''),
      profilePages: original.deploymentProfile?.enabled?.pages,
      profileEnvironment: original.deploymentProfile?.enabled?.environmentVariables,
      profileConnections: original.deploymentProfile?.enabled?.connectionReferences,
      snippetOverrides: original.portalOverrides?.snippets,
      settingOverrides: original.portalOverrides?.settings,
      ...original.browser,
      ...original.browser?.viewport,
    };
    const options = (kind) => {
      if (kind === 'preset')
        return [
          ['', 'Keep current data'],
          ...(report.presets ?? []).filter((p) => !p.unavailable).map((p) => [p.id, p.name ?? p.id]),
        ];
      if (kind === 'profile')
        return [['', 'Runtime default'], ['__none', 'No profile'], ...report.deploymentProfiles.map((id) => [id, id])];
      if (kind === 'boolean')
        return [
          ['', 'Runtime default'],
          ['true', 'Enabled'],
          ['false', 'Disabled'],
        ];
      if (kind === 'colorScheme')
        return [['', 'Browser default'], ...['light', 'dark', 'no-preference'].map((value) => [value, value])];
      if (kind === 'persona') return [['', 'None'], ...report.catalog.personas.map((p) => [p.key, p.label ?? p.key])];
      if (kind === 'subgroup')
        return [
          ['', 'None'],
          ...(report.catalog.groups.find((g) => g.id === values.group)?.subgroups ?? []).map((s) => [s.id, s.label]),
        ];
      return [
        ['', 'None'],
        ...(report.catalog[kind === 'group' ? 'groups' : 'contexts'] ?? []).map((row) => [row.id, row.label]),
      ];
    };
    const control = (name, label, kind = 'text', required = false) => {
      const value = values[name];
      if (kind === 'map')
        return `<fieldset data-map="${name}"><legend>${h(label)}</legend><p class="field-help">Enter JSON values. Put text in double quotes. Use null to remove a value in the isolated runtime.</p><div data-map-rows>${maps(value)}</div><button class="button" type="button" data-add-map>Add value</button></fieldset>`;
      if (kind === 'subgroups')
        return `<fieldset><legend>Subgroups</legend><div data-subgroups>${(value ?? []).map((s) => subgroup(s)).join('')}</div><button class="button" type="button" data-add-subgroup>Add subgroup</button></fieldset>`;
      if (CHOICE_FIELDS.has(kind)) return choiceControlMarkup(name, label, required, value, options(kind));
      if (kind === 'textarea' || kind === 'json') return textControlMarkup(name, label, kind, value);
      return inputControlMarkup(name, label, kind, required, value, original);
    };
    const subgroup = (s) =>
      `<div class="persona-map-row"><label>Subgroup ID<input data-subgroup-id value="${h(s.id ?? '')}"${identifierPattern} required></label><label>Subgroup label<input data-subgroup-label value="${h(s.label ?? '')}" maxlength="60" required></label><label>Order<input type="number" data-subgroup-order value="${h(s.order ?? '')}"></label><label class="persona-subgroup-hint">Subgroup hint<input data-subgroup-hint value="${h(s.hint ?? '')}" maxlength="160"></label><button type="button" class="button" data-remove-row aria-label="Remove subgroup">Remove</button></div>`;
    const contactOptions =
      type === 'personas'
        ? `<datalist id="persona-contact-options">${report.contacts.map((c) => '<option value="' + h(c.contactId) + '">' + h(c.name) + '</option>').join('')}</datalist>`
        : '';
    const title = `${existing ? 'Edit' : 'Add'} ${kindLabels[type]}`;
    dialog.innerHTML = `<form id="persona-metadata-editor"><div class="persona-dialog-heading"><h2 id="persona-editor-title">${h(title)}</h2><button type="button" class="button" data-close>Cancel</button></div><p>${type === 'contexts' ? 'These settings apply when Mirage launches an isolated runtime for this context.' : 'Changes are saved to the local catalogue.'}</p><div class="persona-editor-fields">${fields[type].map((field) => control(...field)).join('')}</div>${contactOptions}<p class="form-error" role="alert" tabindex="-1" data-editor-error></p><div class="dialog-actions"><button type="submit" class="button primary">Save local metadata</button></div></form>`;
    document.body.append(dialog);
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    dialog.addEventListener(
      'close',
      () => {
        dialog.remove();
        if (trigger.isConnected) trigger.focus();
        else {
          const action = existing ? `[data-edit-entry="${CSS.escape(existing)}"]` : '[data-add-entry]';
          (root.querySelector(action) ?? root.querySelector('[data-persona-management] > summary'))?.focus();
        }
      },
      { once: true },
    );
    dialog.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      if (/* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-remove-row')) {
        const row = button.parentElement;
        const sibling = row.nextElementSibling ?? row.previousElementSibling;
        (sibling?.querySelector('[data-remove-row]') ?? row.parentElement.nextElementSibling)?.focus();
        row.remove();
      }
      const rowMarkup = /* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute(
        'data-add-map',
      )
        ? maps({ '': '' })
        : /* NOSONAR: hasAttribute ignores inherited dataset properties */ button.hasAttribute('data-add-subgroup')
          ? subgroup({})
          : '';
      if (rowMarkup) {
        button.previousElementSibling.insertAdjacentHTML('beforeend', rowMarkup);
        button.previousElementSibling.lastElementChild.querySelector('input')?.focus();
      }
    });
    dialog.querySelector('form').addEventListener('change', (event) => {
      if (event.target.name !== 'group') return;
      const select = dialog.querySelector('[name="subgroup"]');
      if (!select) return;
      const previous = select.value,
        group = report.catalog.groups.find((g) => g.id === event.target.value);
      select.innerHTML =
        '<option value="">None</option>' +
        (group?.subgroups ?? [])
          .map((s) => `<option value="${h(s.id)}"${s.id === previous ? ' selected' : ''}>${h(s.label)}</option>`)
          .join('');
    });
    dialog.querySelector('form').onsubmit = async (event) => {
      event.preventDefault();
      const form = event.target,
        data = new FormData(form),
        row = {};
      const button = event.submitter ?? form.querySelector('button[type=submit]');
      if (setButtonPending(button, true) === false) return;
      const errorMessage = form.querySelector('[data-editor-error]');
      errorMessage.textContent = '';
      try {
        for (const [name, , kind] of fields[type]) readEditorField(form, data, row, name, kind);
        if (type === 'contexts') finalizeContextRow(row);
        if (!existing && (report.catalog[type] ?? []).some((item) => rowId(type, item) === rowId(type, row))) {
          throw new Error(
            `The ${kindLabels[type]} identifier “${rowId(type, row)}” is already in use. Choose a new identifier or edit the existing entry.`,
          );
        }
        await save(row);
        dialog.close();
      } catch (error) {
        setButtonPending(button, false, true);
        errorMessage.textContent = error.message;
        errorMessage.focus();
      } finally {
        setButtonPending(button, false);
      }
    };
    dialog.showModal();
    dialog.querySelector('.persona-editor-fields :is(input:not([readonly]), textarea, select)')?.focus();
  }
}
