import { SERVICE_MARKERS } from './access-facts.mjs';
import { portalField as field } from './portal-field.mjs';
import { normalizePortalPath } from './portal-path.mjs';
import { localizedPortalPage } from './portal-languages.mjs';
import { storedInstant } from './liquid-dotnet.mjs';
import { portalPagesById, portalRecordsOfKind } from './portal-records.mjs';
const normalize = (value) =>
  String(typeof value === 'object' ? (value?.id ?? value?.adx_webroleid ?? value?.mspp_webroleid ?? '') : (value ?? ''))
    .replace(/[{}]/g, '')
    .toLowerCase();
const flag = (value) => value === true || value === 1 || (typeof value === 'string' && value.toLowerCase() === 'true');
const list = (value) => {
  if (Array.isArray(value)) return value;
  if (value == null) return [];
  return [value];
};

const active = (record) => Number(field(record, 'statecode', 0)) !== 1;

/** The active page access rules by the page they belong to, each with its place in the export. */
function pageRulesByRoot(portal) {
  const byRoot = new Map();
  for (const [order, record] of portalRecordsOfKind(portal, 'webpageaccesscontrolrule').entries()) {
    if (!active(record)) continue;
    const root = normalize(field(record, 'webpageid'));
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push({ record, root, order });
  }
  return byRoot;
}

/** A rule as this visitor meets it, and what it reports wherever it applies. */
function readPageRule({ record, root }, { roles, anonymousRoles, matchesRoles }) {
  const diagnostics = [];
  // Power Pages uses 1 for All content (the default) and 2 to exclude
  // directly related child web files from security validation.
  const scope = Number(field(record, 'scope', 1));
  const right = Number(field(record, 'right'));
  const associated = field(
    record,
    'webpageaccesscontrolrule_webrole',
    record.adx_webpageaccesscontrolrule_webrole ?? [],
  );
  const roleIds = list(associated).map(normalize).filter(Boolean);
  const knownRoleIds = roleIds.filter((id) => roles.has(id));
  const missingRoleIds = roleIds.filter((id) => !roles.has(id));
  const readable = [1, 2].includes(scope) && [1, 2].includes(right);
  const unresolved = !readable || !knownRoleIds.length;
  if (unresolved)
    diagnostics.push({
      code: 'PAGE_RULE_UNRESOLVED',
      ruleId: record.id,
      pageId: root,
      message: roleIds.length
        ? 'Rule scope, right or associated role is missing from the export'
        : 'The rule names no web role, so nobody has its right: a Restrict Read rule lets nobody in',
    });
  else if (missingRoleIds.length)
    diagnostics.push({
      code: 'PAGE_ROLE_ASSOCIATIONS_UNRESOLVED',
      ruleId: record.id,
      pageId: root,
      roleIds: missingRoleIds,
      message: 'Unresolved role associations grant no access; other resolved roles retain their exported grant.',
    });
  if (knownRoleIds.some((id) => anonymousRoles.has(id)))
    diagnostics.push({
      code: 'PAGE_RULE_ANONYMOUS_ROLE_IGNORED',
      ruleId: record.id,
      pageId: root,
      message: 'The Anonymous Users role respects only table permissions; it grants no page access.',
    });
  return {
    id: record.id,
    root,
    scope,
    right,
    readable,
    unresolved,
    publishingStates: list(field(record, 'accesscontrolrule_publishingstate', []))
      .map(normalize)
      .filter(Boolean),
    matches: matchesRoles(knownRoleIds),
    diagnostics,
  };
}

/** The rules that decide access to a page or web file, in export order; what they report goes to `diagnostics`. */
function collectPageRules(visitor, { asset, scopePages, ancestors, diagnostics }) {
  const rules = [];
  const candidates = ancestors.flatMap((pageId) => visitor.rulesByRoot.get(pageId) ?? []);
  for (const entry of candidates.sort((a, b) => a.order - b.order)) {
    entry.rule ??= readPageRule(entry, visitor);
    const { rule } = entry;
    if (!scopePages.includes(rule.root)) {
      if (asset && rule.right === 2)
        diagnostics.push({
          code: 'PAGE_FILE_ANCESTOR_RULE_IGNORED',
          ruleId: rule.id,
          pageId: rule.root,
          message:
            "Web files use only their direct parent page's rules; this ancestor restriction does not apply to the file.",
        });
      continue;
    }
    if (asset && rule.scope === 2) continue;
    diagnostics.push(...rule.diagnostics);
    rules.push(rule);
  }
  return rules;
}

// Enhanced data model (recorded 2027-01-01 and 02 on a hosted site, two runs, a visitor who is not an administrator): a
// Restrict Read rule without roles lets nobody in and changes nothing that another rule of the page decides. With the
// standard data model only an administrator was recorded, so there such a rule still closes the page to everyone else.
const closesBesideOthers = (rule, enhanced) => rule.right !== 1 && (enhanced ? !rule.readable : rule.unresolved);

function pageRuleDecision(rules, { scopePages, stateId, diagnostics, enhanced }) {
  const grants = rules.filter((r) => r.right === 1 && !r.unresolved);
  const stateGrants = stateId ? grants.filter((r) => r.publishingStates.includes(stateId)) : [];
  if ((stateGrants.length ? stateGrants : grants.filter((r) => !r.publishingStates.length)).some((r) => r.matches))
    return { allowed: true, status: 200, reason: 'grant-change', diagnostics };
  for (const root of scopePages) {
    const restrictions = rules.filter((r) => r.root === root && r.right === 2);
    if (restrictions.length && !restrictions.some((r) => !r.unresolved && r.matches))
      return {
        allowed: false,
        status: 403,
        code: restrictions.some((r) => r.unresolved) ? 'PAGE_RULE_UNRESOLVED' : 'PAGE_ACCESS_DENIED',
        ruleIds: restrictions.map((r) => r.id),
        diagnostics,
      };
  }
  if (rules.some((r) => closesBesideOthers(r, enhanced)))
    return {
      allowed: false,
      status: 403,
      code: 'PAGE_RULE_UNRESOLVED',
      diagnostics,
    };
  return null;
}

function resolvePageTarget(portal, target, pages) {
  const page =
    typeof target === 'string'
      ? portal.pages.find((item) => item.id === target || normalizePortalPath(item.url) === normalizePortalPath(target))
      : target;
  // A blob-backed web file may have only metadata. It still inherits the direct parent's rules and release window.
  const asset = target?.file || target?.metadata?.kind === 'webfile' ? target : null;
  const pageId = asset ? normalize(field(asset.metadata, 'parentpageid')) : page?.id;
  if (!pageId && !asset)
    return {
      page,
      asset,
      pageId,
      ancestors: [],
      denial: {
        allowed: false,
        status: 403,
        code: 'PAGE_IDENTITY_UNRESOLVED',
        diagnostics: [{ code: 'PAGE_IDENTITY_UNRESOLVED', message: 'A page or web file parent is required' }],
      },
    };
  const ancestors = [];
  let current = pageId ? pages.get(pageId) : null;
  const seen = new Set();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    ancestors.push(current.id);
    current = pages.get(current.parentId);
  }
  const denial =
    pageId && (current || !ancestors.length)
      ? {
          allowed: false,
          status: 403,
          code: 'PAGE_HIERARCHY_UNRESOLVED',
          diagnostics: [{ code: 'PAGE_HIERARCHY_UNRESOLVED', message: 'Cannot evaluate page inheritance' }],
        }
      : null;
  return { page, asset, pageId, ancestors, denial };
}

function pageRoleContext(portal, identity) {
  const roleRecords = portalRecordsOfKind(portal, 'webrole').filter(active);
  const roles = new Map(roleRecords.map((r) => [normalize(r.id), r.name]));
  const authenticated = Boolean(identity?.id ?? identity?.contactId ?? identity?.authenticated);
  const memberships = identity.roleSource === 'memberships';
  const provided = new Set();
  addProvidedRoles(identity, roleRecords, authenticated, memberships, provided);
  const membershipIds = new Set((identity.roleIds ?? []).map(normalize));
  const hasRole = (roleId) =>
    authenticated &&
    (memberships ? membershipIds.has(roleId) : provided.has(roleId) || provided.has(roles.get(roleId)));
  const anonymousRoles = new Set(
    roleRecords.filter((r) => flag(field(r, 'anonymoususersrole', false))).map((r) => normalize(r.id)),
  );
  return { roles, hasRole, anonymousRoles };
}

// A rule matches when one of its resolved role ids is held by the persona. The enforced decision and the page
// inspector (pageRuleMatcher) both use this function, so they cannot disagree.
const roleMatcher =
  ({ roles, hasRole }) =>
  (roleIds) =>
    roleIds.some((roleId) => roles.has(roleId) && hasRole(roleId));

/** Role match for page access rules, for a persona (identity), as pageAccess evaluates it. */
export function pageRuleMatcher(portal, identity = {}) {
  return roleMatcher(pageRoleContext(portal, identity ?? {}));
}

function addProvidedRoles(identity, roleRecords, authenticated, memberships, provided) {
  if (!authenticated) return;
  for (const role of [...(identity?.roles ?? []), ...(identity?.roleIds ?? [])])
    provided.add(typeof role === 'object' ? (role.name ?? normalize(role)) : String(role));
  if (!memberships)
    for (const role of roleRecords)
      if (flag(field(role, 'authenticatedusersrole', false))) {
        provided.add(role.name);
        provided.add(normalize(role.id));
      }
}

function canPreviewContent(portal, previewCookie, matchesRoles) {
  return (
    previewCookie !== false &&
    (portal.websiteAccess ?? []).some((access) => access.previewUnpublishedEntities && matchesRoles(access.roleIds))
  );
}

/** Publishing preview for Liquid records outside page/asset access, using the same website right. */
export function canPreviewUnpublished(portal, identity, previewCookie) {
  return canPreviewContent(portal, previewCookie, pageRuleMatcher(portal, identity));
}

function outsideWebFileWindow(asset, now) {
  if (!asset) return false;
  const release = storedInstant(field(asset.metadata, 'releasedate'));
  const expiration = storedInstant(field(asset.metadata, 'expirationdate'));
  return now < release || now > expiration;
}

/** The publishing state of a page or web file; a state that is not exported counts as visible. */
function publishingStateOf(portal, subject) {
  const stateId = normalize(field(subject.metadata ?? subject, 'publishingstateid'));
  const state = stateId ? (portal.publishingStates ?? []).find((item) => item.id === stateId) : null;
  return { stateId, state, unpublished: Boolean(state && !state.isVisible) };
}

/** The Access Denied and Page Not Found pages, which every visitor reads whatever their state. */
const servicePageIdsOf = (portal) =>
  new Set(
    (portal.siteMarkers ?? []).filter((marker) => SERVICE_MARKERS.has(marker.name)).map((marker) => marker.pageId),
  );

/**
 * Whether a page is published for visitors without the preview right, in the default website language: the rule
 * behind pageAccess's LANGUAGE_UNPUBLISHED and PAGE_UNPUBLISHED answers.
 */
export function isPublishedPage(portal, page) {
  if (servicePageIdsOf(portal).has(page.id)) return true;
  if (portal.language?.published === false) return false;
  return !publishingStateOf(portal, localizedPortalPage(page, portal.language?.id)).unpublished;
}

function contentAvailability(portal, asset, page, canPreview, now, diagnostics) {
  const { stateId, state, unpublished } = publishingStateOf(portal, asset ?? page);
  if (stateId && !state && portal.publishingStates)
    diagnostics.push({
      code: 'PUBLISHING_STATE_UNRESOLVED',
      publishingStateId: stateId,
      message: 'The referenced publishing state is not exported; the content is treated as visible.',
    });
  if (unpublished && !canPreview)
    return {
      stateId,
      denial: {
        allowed: false,
        status: 403,
        code: 'PAGE_UNPUBLISHED',
        diagnostics: [
          ...diagnostics,
          {
            code: 'PAGE_UNPUBLISHED',
            publishingStateId: stateId,
            message: `The ${asset ? 'web file' : 'page'} is in the non-visible publishing state '${state.name}'.`,
          },
        ],
      },
    };
  const outsideWindow = outsideWebFileWindow(asset, now);
  if (outsideWindow && !canPreview)
    return {
      stateId,
      denial: {
        allowed: false,
        status: 403,
        code: 'WEB_FILE_NOT_RELEASED',
        diagnostics: [
          ...diagnostics,
          { code: 'WEB_FILE_NOT_RELEASED', message: 'The web file is outside its release/expiration dates.' },
        ],
      },
    };
  return { stateId, denial: null, previewOnly: unpublished || outsideWindow };
}

/**
 * Read access to an exported page or web file for a persona:
 * - Service pages (Access Denied / Page Not Found site markers) are always readable.
 * - Content in a non-visible publishing state (or an unpublished website language)
 *   is readable only with Preview Unpublished Entities website access.
 * - Web files outside their release/expiration window are not readable.
 * - Rules of the page and all ancestors apply; a web file uses only its direct parent
 *   page's rules and ignores rules with scope 2 (exclude direct child web files).
 * - A role on a Grant Change rule grants full access; every Restrict Read page needs
 *   one of its roles. Anonymous visitors have no page roles (the Anonymous Users role
 *   "respects only table permissions"); signed-in visitors get Authenticated Users roles.
 * `options.previewCookie === false` disables preview for a permitted persona.
 * The classic portal defaults to preview when the cookie is absent and the visitor holds the website right.
 */
export function pageAccess(portal, target, identity = {}, options = {}) {
  return visitorAccess(portal, identity, options).target(target);
}

/**
 * The access of one visitor to many pages: { target(page), shortcut(shortcut) } answer what pageAccess and shortcutAccess
 * answer, reading the visitor's roles and the site's rules once and deciding each target once. It holds for one render or
 * one answer: a visitor whose roles change, or a reloaded portal, needs a new one.
 */
export function visitorAccess(portal, identity = {}, { previewCookie, languageId, now = Date.now() } = {}) {
  const roleContext = pageRoleContext(portal, identity ?? {});
  const matchesRoles = roleMatcher(roleContext);
  const visitor = {
    ...roleContext,
    matchesRoles,
    pages: portalPagesById(portal),
    rulesByRoot: pageRulesByRoot(portal),
    servicePageIds: servicePageIdsOf(portal),
    // Preview Unpublished Entities website access (role-based; anonymous has no roles).
    canPreview: canPreviewContent(portal, previewCookie, matchesRoles),
    language: portal.websiteLanguages?.find((item) => item.id === languageId) ?? portal.language,
    languageId,
    now,
  };
  const decisions = new Map();
  const access = (target) => {
    if (!decisions.has(target)) decisions.set(target, decideAccess(portal, target, visitor));
    return decisions.get(target);
  };
  return { target: access, shortcut: (shortcut) => decideShortcut(portal, shortcut, visitor.pages, access) };
}

function decideAccess(portal, target, visitor) {
  const { page, asset, pageId, ancestors, denial: identityDenial } = resolvePageTarget(portal, target, visitor.pages);
  // A web file without a parent page is served at its own partial URL and has no page
  // rules; its own publishing state and release dates still apply.
  if (identityDenial) return identityDenial;
  const { canPreview, language } = visitor;
  const diagnostics = [];
  if (!asset && visitor.servicePageIds.has(page.id))
    return { allowed: true, status: 200, reason: 'service-page', diagnostics };
  if (language?.published === false && !canPreview)
    return {
      allowed: false,
      status: 404,
      code: 'LANGUAGE_UNPUBLISHED',
      diagnostics: [
        ...diagnostics,
        {
          code: 'LANGUAGE_UNPUBLISHED',
          message: `The ${language.name ?? 'selected'} website language is not in a visible publishing state.`,
        },
      ],
    };
  const localized = localizedPortalPage(page, visitor.languageId);
  const {
    stateId,
    denial: contentDenial,
    previewOnly,
  } = contentAvailability(portal, asset, localized, canPreview, visitor.now, diagnostics);
  if (contentDenial) return contentDenial;
  // Release/expiration dates apply to web files only.
  let scopePages;
  if (asset) {
    if (pageId) scopePages = [pageId];
    else scopePages = [];
  } else scopePages = ancestors;
  if (asset && !pageId)
    diagnostics.push({
      code: 'PAGE_FILE_WITHOUT_PARENT',
      message: 'The web file has no parent page; no page access rules apply to it.',
    });
  const rules = collectPageRules(visitor, { asset, scopePages, ancestors, diagnostics });
  // Grant Change rules tied to the content's publishing state take precedence.
  const enhanced = portal.format === 'enhanced';
  const decision = pageRuleDecision(rules, { scopePages, stateId, diagnostics, enhanced }) ?? {
    allowed: true,
    status: 200,
    reason: 'public-or-role',
    diagnostics,
  };
  if (decision.allowed && (previewOnly || language?.published === false)) return { ...decision, previewOnly: true };
  return decision;
}

/**
 * Read access to a shortcut (navigation only; shortcuts have no URL of their own):
 * with "Disable Target Validation" the parent page decides, otherwise the target page
 * or web file; an external URL target is readable when target validation applies.
 */
export function shortcutAccess(portal, shortcut, identity = {}, options = {}) {
  return visitorAccess(portal, identity, options).shortcut(shortcut);
}

function decideShortcut(portal, shortcut, pages, access) {
  const parent = pages.get(shortcut.parentId);
  if (flag(shortcut.disableTargetValidation))
    return parent
      ? access(parent)
      : { allowed: false, status: 403, code: 'SHORTCUT_PARENT_UNRESOLVED', diagnostics: [] };
  const page = shortcut.targetPageId && pages.get(shortcut.targetPageId);
  if (page) return access(page);
  const file = shortcut.targetFileId && (portal.webFiles ?? []).find((item) => item.id === shortcut.targetFileId);
  if (file) return access(file);
  if (shortcut.url && !shortcut.targetPageId && !shortcut.targetFileId)
    return { allowed: true, status: 200, reason: 'external-url', diagnostics: [] };
  return { allowed: false, status: 403, code: 'SHORTCUT_TARGET_UNRESOLVED', diagnostics: [] };
}
