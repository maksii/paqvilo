// Page access as the rules read, one record at a time and nothing kept between two answers: what the indexed
// implementation (lib/page-access.mjs) must agree with.
const valueOf = (record, name, fallback = null) =>
  record[`adx_${name}`] ?? record[`mspp_${name}`] ?? record[name] ?? fallback;
const plainId = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const denied = (code) => ({ allowed: false, code });
const isActive = (record) => Number(valueOf(record, 'statecode', 0)) !== 1;

function heldRoles(portal, identity) {
  const signedIn = Boolean(identity?.id ?? identity?.contactId ?? identity?.authenticated);
  if (!signedIn) return [];
  const roles = portal.records.filter((record) => record.kind === 'webrole' && isActive(record));
  const ids = (identity.roleIds ?? []).map(plainId);
  if (identity.roleSource === 'memberships') return roles.filter((role) => ids.includes(role.id)).map(({ id }) => id);
  const named = (identity.roles ?? []).map((role) => (typeof role === 'object' ? (role.name ?? role.id) : role));
  return roles
    .filter(
      (role) =>
        // roleIds of a persona count as they are written; only memberships are normalised.
        [...named, ...(identity.roleIds ?? [])].some((held) => held === role.id || held === role.name) ||
        role.adx_authenticatedusersrole === true,
    )
    .map(({ id }) => id);
}

function ancestorsOf(portal, pageId) {
  const path = [];
  let page = portal.pages.find((item) => item.id === pageId);
  while (page) {
    if (path.includes(page.id)) return null;
    path.push(page.id);
    page = portal.pages.find((item) => item.id === page.parentId);
  }
  return path.length ? path : null;
}

function rulesOn(portal, roots, file) {
  const known = portal.records.filter((record) => record.kind === 'webrole' && isActive(record)).map(({ id }) => id);
  return portal.records
    .filter((record) => record.kind === 'webpageaccesscontrolrule' && isActive(record))
    .map((record) => {
      const scope = Number(valueOf(record, 'scope', 1));
      const right = Number(valueOf(record, 'right'));
      const roles = record.adx_webpageaccesscontrolrule_webrole.filter((id) => known.includes(id));
      const states = valueOf(record, 'accesscontrolrule_publishingstate', []);
      const broken = ![1, 2].includes(scope) || ![1, 2].includes(right) || !roles.length;
      return { id: record.id, root: valueOf(record, 'webpageid'), scope, right, roles, states, broken };
    })
    .filter((rule) => roots.includes(rule.root) && !(file && rule.scope === 2));
}

function ruleDecision(rules, roots, state, held) {
  const matches = (rule) => !rule.broken && rule.roles.some((id) => held.includes(id));
  const grants = rules.filter((rule) => rule.right === 1 && !rule.broken);
  const forState = grants.filter((rule) => state && rule.states.includes(state));
  if ((forState.length ? forState : grants.filter((rule) => !rule.states.length)).some(matches))
    return { allowed: true, reason: 'grant-change' };
  for (const root of roots) {
    const restrictions = rules.filter((rule) => rule.root === root && rule.right === 2);
    if (restrictions.length && !restrictions.some(matches))
      return {
        ...denied(restrictions.some((rule) => rule.broken) ? 'PAGE_RULE_UNRESOLVED' : 'PAGE_ACCESS_DENIED'),
        ruleIds: restrictions.map((rule) => rule.id),
      };
  }
  if (rules.some((rule) => rule.broken && rule.right !== 1)) return denied('PAGE_RULE_UNRESOLVED');
  return { allowed: true, reason: 'public-or-role' };
}

export function referenceAccess(portal, target, identity, { now, languageId, previewCookie }) {
  const file = target.metadata.kind === 'webfile';
  const pageId = file ? valueOf(target.metadata, 'parentpageid') : target.id;
  const path = pageId ? ancestorsOf(portal, pageId) : [];
  if (!path) return denied('PAGE_HIERARCHY_UNRESOLVED');
  if (!file && portal.siteMarkers.some((marker) => marker.pageId === target.id))
    return { allowed: true, reason: 'service-page' };
  const held = heldRoles(portal, identity);
  const preview =
    previewCookie !== false && portal.websiteAccess.some((right) => right.roleIds.some((id) => held.includes(id)));
  const language = portal.websiteLanguages.find((item) => item.id === languageId) ?? portal.language;
  if (!language.published && !preview) return denied('LANGUAGE_UNPUBLISHED');
  const metadata = file ? target.metadata : (target.translations?.[languageId]?.metadata ?? target.metadata);
  const state = valueOf(metadata, 'publishingstateid');
  const hidden = portal.publishingStates.some((item) => item.id === state && !item.isVisible);
  if (hidden && !preview) return denied('PAGE_UNPUBLISHED');
  const early = file && now < Date.parse(valueOf(metadata, 'releasedate') ?? '');
  const late = file && now > Date.parse(valueOf(metadata, 'expirationdate') ?? '');
  if ((early || late) && !preview) return denied('WEB_FILE_NOT_RELEASED');
  let roots = path;
  if (file) roots = pageId ? [pageId] : [];
  const decision = ruleDecision(rulesOn(portal, roots, file), roots, state, held);
  const previewOnly = decision.allowed && (hidden || early || late || !language.published);
  return previewOnly ? { ...decision, previewOnly: true } : decision;
}

export function referenceShortcut(portal, shortcut, identity, options) {
  const page = (id) => portal.pages.find((item) => item.id === id);
  if (shortcut.disableTargetValidation)
    return page(shortcut.parentId)
      ? referenceAccess(portal, page(shortcut.parentId), identity, options)
      : denied('SHORTCUT_PARENT_UNRESOLVED');
  const target = page(shortcut.targetPageId) ?? portal.webFiles.find((item) => item.id === shortcut.targetFileId);
  if (target) return referenceAccess(portal, target, identity, options);
  if (shortcut.url && !shortcut.targetPageId && !shortcut.targetFileId)
    return { allowed: true, reason: 'external-url' };
  return denied('SHORTCUT_TARGET_UNRESOLVED');
}
