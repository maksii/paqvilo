import { personaRowKey } from './persona-search.mjs';

export const personaHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  );
const html = personaHtml;
const groupHint = (group) => (group.hint ? `<small class="persona-group-hint">${html(group.hint)}</small>` : '');

// A persona whose launch needs a context opens in the administration, so the sign-in page links there instead of submitting.
function personaActionHtml(persona, { mode, selected, key, adminUrl, returnUrl }) {
  const label = persona.label ?? persona.name ?? persona.contactId;
  if (mode === 'signin' && persona.needsAdministration) {
    const target = new URLSearchParams({ panel: 'session', persona: persona.key });
    if (returnUrl) target.set('returnUrl', returnUrl);
    return `<a class="persona-button persona-primary" href="${html(adminUrl)}?${html(target)}" data-persona-administration="${html(persona.key)}" aria-label="Choose in Mirage: ${html(label)}">Choose in Mirage</a>`;
  }
  if (mode === 'signin') {
    const action = persona.context ? 'Open context' : 'Sign in';
    return `<button type="submit" class="persona-button persona-primary" aria-label="${action} as ${html(label)}" name="${persona.key ? 'personaKey' : 'contactId'}" value="${html(persona.key ?? persona.contactId)}">${action}</button>`;
  }
  return `<button type="button" class="persona-button${selected ? ' persona-primary' : ''}" data-persona-choose="${html(key)}" aria-label="Choose ${html(label)}" aria-pressed="${selected}">Choose</button>`;
}

function personaTagsHtml(persona) {
  const tagItems = (persona.tags ?? []).length ? persona.tags.map((tag) => `<li>${html(tag)}</li>`).join('') : '';
  return (persona.tags ?? []).length ? `<ul class="persona-tags" aria-label="Tags">${tagItems}</ul>` : '';
}

export function personaCard(
  persona,
  { mode = 'select', selectedKey, selectedContactId, contexts = new Map(), shortcut = false, adminUrl, returnUrl } = {},
) {
  const key = personaRowKey(persona),
    selected = selectedKey ? selectedKey === key : selectedContactId === persona.contactId;
  const context = contexts.get(persona.context);
  const action = personaActionHtml(persona, { mode, selected, key, adminUrl, returnUrl });
  const keyCode = persona.key ? `<code>${html(persona.key)}</code>` : '';
  const summary =
    !shortcut && persona.summary
      ? `<p class="persona-summary" title="${html(persona.description)}">${html(persona.summary)}</p>`
      : '';
  const tags = shortcut ? '' : personaTagsHtml(persona);
  const contextLabel = persona.context
    ? `<p class="persona-context-label">Context: ${html(context?.label ?? persona.context)}</p>`
    : '';
  const label = html(persona.label ?? persona.name ?? persona.contactId);
  return `<li class="persona-card${shortcut ? ' persona-shortcut' : ''} paqvilo-mirage-persona" data-persona-row="${html(key)}" data-contact-id="${html(persona.contactId)}" data-selected="${selected}"><div class="persona-card-main"><div class="persona-title"><strong>${label}</strong>${persona.default ? '<span class="persona-badge">Default</span>' : ''}${keyCode}</div><p class="persona-account">${html(persona.account?.name || persona.account?.id || 'No account')}<span aria-hidden="true"> · </span>${html((persona.roles ?? []).join(', ') || 'No web roles')}</p>${summary}${tags}${contextLabel}</div><div class="persona-card-actions">${action}<button type="button" class="persona-button persona-pin" data-persona-pin="${html(key)}" aria-pressed="false" aria-label="Pin ${label}" hidden>☆</button><button type="button" class="persona-button persona-details" data-persona-details="${html(key)}" aria-label="Details for ${label}" hidden>Details</button></div></li>`;
}

/** The link that shows the groups a startup profile hides, or hides them again; nothing without such a profile. */
export function personaGroupSwitch({ groupFilter }, href, className = 'persona-button') {
  if (!groupFilter?.hidden || !href) return '';
  const label = groupFilter.showingAll
    ? 'Show only the profile’s groups'
    : `Show all groups (${groupFilter.hidden} more)`;
  return `<a class="${className}" href="${html(href)}" data-persona-groups-switch>${label}</a>`;
}

/** Pure, escaped HTML shared by native sign-in and the admin picker. Search is
 * optional enhancement; the complete grouped sign-in list is usable without JS. */
export function renderPersonaPicker(
  report,
  {
    id = 'persona-picker',
    mode = 'select',
    selectedKey,
    selectedContactId,
    enhanced = false,
    collapsed = false,
    q = '',
    adminUrl,
    returnUrl,
    groupSwitchUrl,
    autofocus = false,
  } = {},
) {
  const contexts = new Map((report.contexts ?? []).map((context) => [context.id, context]));
  const options = { mode, selectedKey, selectedContactId, contexts, adminUrl, returnUrl };
  const cards = (entries) =>
    `<ul class="persona-list">${entries.map((persona) => personaCard(persona, options)).join('')}</ul>`;
  const buckets = new Map();
  for (const persona of report.personas ?? []) {
    const key = `${persona.group}\0${persona.subgroup ?? ''}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(persona);
  }
  const defaultPersona = [...(report.personas ?? []), ...(report.other ?? [])].find((persona) => persona.default);
  const bucketKey = (group, subgroup) => `${group}\0${subgroup}`;
  const groups = (report.groups ?? [])
    .map((group) => {
      const subgroups = (group.subgroups ?? [])
        .map(
          (subgroup) =>
            `<details class="persona-subgroup" data-persona-subgroup="${html(group.id)}:${html(subgroup.id)}"${collapsed ? '' : ' open'}${subgroup.count ? '' : ' hidden'}><summary><span>${html(subgroup.label)}</span><span class="persona-group-count" data-persona-subgroup-count="${html(group.id)}:${html(subgroup.id)}">${subgroup.count}</span>${groupHint(subgroup)}</summary>${cards(buckets.get(bucketKey(group.id, subgroup.id)) ?? [])}</details>`,
        )
        .join('');
      return `<details class="persona-group" data-persona-group="${html(group.id)}"${collapsed ? '' : ' open'}${group.count ? '' : ' hidden'}><summary><span>${html(group.label)}</span><span class="persona-group-count" data-persona-group-count="${html(group.id)}">${group.count}</span>${groupHint(group)}</summary><div class="persona-group-body">${cards(buckets.get(bucketKey(group.id, '')) ?? [])}${subgroups}</div></details>`;
    })
    .join('');
  const facets = [
    ['roles', 'Web role'],
    ['accounts', 'Account'],
    ['groups', 'Group'],
    ['tags', 'Tag'],
  ]
    .map(
      ([name, label]) =>
        `<details class="persona-facet" data-persona-facet="${name}"><summary>${label}<span data-persona-facet-count="${name}"></span></summary><div class="persona-facet-options" data-persona-options="${name}"></div></details>`,
    )
    .join('');
  const defaultSection = defaultPersona
    ? `<section class="persona-spotlight" data-persona-default><h3>Default</h3>${cards([defaultPersona])}</section>`
    : '';
  const openAttribute = collapsed ? '' : ' open';
  const otherSection = (report.other ?? []).length
    ? `<details class="persona-group persona-other" data-persona-group="__other"${openAttribute}><summary><span>Other contacts</span><span class="persona-group-count" data-persona-group-count="__other">${report.other.length}</span></summary><div class="persona-group-body">${cards(report.other)}</div></details>`
    : '';
  const adminAttribute = adminUrl ? ` data-persona-admin-url="${html(adminUrl)}"` : '';
  const returnAttribute = returnUrl ? ` data-persona-return-url="${html(returnUrl)}"` : '';
  return `<div class="persona-picker" id="${html(id)}" data-persona-picker data-persona-mode="${html(mode)}"${adminAttribute}${returnAttribute}><div class="persona-tools" data-persona-tools${enhanced ? '' : ' hidden'}><label class="persona-search-label" for="${html(id)}-search">Find a persona</label><div class="persona-search-row"><input type="search" id="${html(id)}-search" data-persona-query value="${html(q)}" placeholder="Name, role, account, tag or description" autocomplete="off"${autofocus ? ' autofocus' : ''}><button type="button" class="persona-button" data-persona-clear>Clear filters</button></div><div class="persona-filters">${facets}<label class="persona-role-toggle"><input type="checkbox" data-persona-roles-only> Has web roles</label></div></div><div class="persona-results-bar"><p role="status" data-persona-result-count>${report.total} of ${report.total} personas</p><span data-persona-selection></span>${personaGroupSwitch(report, groupSwitchUrl)}</div><section class="persona-spotlight" data-persona-shortcuts="pinned" hidden><h3>Pinned</h3><div data-persona-shortcut-list></div></section><section class="persona-spotlight" data-persona-shortcuts="recent" hidden><h3>Recent</h3><div data-persona-shortcut-list></div></section>${defaultSection}<div class="persona-groups">${groups}${otherSection}</div><p class="persona-empty" data-persona-empty${report.total ? ' hidden' : ''}>${report.total ? 'No personas match these filters. Clear a filter or try fewer search terms.' : 'No active contacts are available for this catalogue. Review the dataset or manage the catalogue.'}</p></div>`;
}

function personaContextDetailsHtml(context) {
  if (!context) return '';
  return `<section class="persona-context-detail"><h3>${html(context.label)}</h3><p>${html(context.description ?? '')}</p><p>This setup opens in an isolated local runtime. Other visitors keep their current setup.</p><dl class="persona-detail-list"><dt>Deployment profile</dt><dd>${html(context.deploymentProfile === undefined ? 'Runtime default' : (context.deploymentProfile.profile ?? 'No profile'))}</dd><dt>Environment variables</dt><dd>${html(Object.keys(context.environmentVariables ?? {}).join(', ') || 'No overrides')}</dd><dt>Content snippets</dt><dd>${html(Object.keys(context.portalOverrides?.snippets ?? {}).join(', ') || 'No overrides')}</dd><dt>Site settings</dt><dd>${html(Object.keys(context.portalOverrides?.settings ?? {}).join(', ') || 'No overrides')}</dd></dl></section>`;
}

export function personaDetailsView(persona, context) {
  const rows = [
    ['Key', persona.key ?? 'Other contact'],
    ['Contact', persona.name ?? persona.label],
    ['Contact ID', persona.contactId],
    ['Email', persona.email || 'Not provided'],
    ['Account', persona.account?.name || persona.account?.id || 'None'],
    ['Web roles', (persona.roles ?? []).join(', ') || 'None'],
    ['Tags', (persona.tags ?? []).join(', ') || 'None'],
    ['Source', persona.source ?? 'contact'],
    ['Start page', persona.startPath ?? context?.startPath ?? '/'],
  ];
  const rowsHtml = rows.map(([label, value]) => `<dt>${html(label)}</dt><dd>${html(value)}</dd>`).join('');
  const description = persona.description ? `<p class="persona-full-description">${html(persona.description)}</p>` : '';
  return `<div class="persona-dialog-heading"><h2 id="persona-detail-title">${html(persona.label ?? persona.name)}</h2><button type="button" class="persona-button" autofocus>Close</button></div>${description}<dl class="persona-detail-list">${rowsHtml}</dl>${personaContextDetailsHtml(context)}`;
}
