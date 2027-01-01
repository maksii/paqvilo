import { expectedKeys } from './close-matches.mjs';

const safeName = (name) =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.length <= 512 &&
  !['__proto__', 'prototype', 'constructor'].includes(name) &&
  // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
  !/[\u0000-\u001f\u007f]/.test(name);
const invalid = (message) => Object.assign(new Error(message), { status: 400, code: 'InvalidPortalOverride' });

function validateAccessRule(content) {
  // Page access control rules: right 1 = grant change, 2 = restrict read; scope 1 = all content, 2 = exclude direct child web files.
  if (
    !content ||
    typeof content !== 'object' ||
    Array.isArray(content) ||
    Object.keys(content).some((key) => !['name', 'webPageId', 'right', 'scope', 'roleIds'].includes(key))
  )
    throw invalid('Page access rules support name, webPageId, right, scope and roleIds.');
  if (!safeName(content.name) || !safeName(content.webPageId))
    throw invalid('Page access rules require a name and webPageId.');
  if (![1, 2].includes(content.right) || ![1, 2].includes(content.scope ?? 1))
    throw invalid('Page access rule right and scope must be 1 or 2.');
  if (!Array.isArray(content.roleIds) || !content.roleIds.length || content.roleIds.some((roleId) => !safeName(roleId)))
    throw invalid('Page access rules require at least one web-role ID.');
}

function validateRole(content) {
  const fields = ['name', 'authenticatedUsersRole', 'anonymousUsersRole'];
  if (
    !content ||
    typeof content !== 'object' ||
    Array.isArray(content) ||
    !safeName(content.name) ||
    Object.keys(content).some((key) => !fields.includes(key))
  )
    throw invalid(`Web roles require a name and optional automatic-membership flags${expectedKeys(fields)}.`);
  for (const key of ['authenticatedUsersRole', 'anonymousUsersRole'])
    if (content[key] !== undefined && typeof content[key] !== 'boolean')
      throw invalid('Web role flags must be boolean.');
}

function validateOverrideEntry(section, name, content) {
  if (!safeName(name)) throw invalid('Portal values require a valid name.');
  if (section === 'accessRules' && content !== null) validateAccessRule(content);
  else if (section === 'roles' && content !== null) validateRole(content);
  else if (content !== null && typeof content !== 'string')
    throw invalid('Portal values require a string or null value.');
}

/** Persisted local experiments overlay the exported source without rewriting it. */
export function validatePortalOverrides(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Portal overrides must be an object.');
  for (const [section, entries] of Object.entries(value)) {
    if (
      !['settings', 'snippets', 'roles', 'accessRules'].includes(section) ||
      !entries ||
      typeof entries !== 'object' ||
      Array.isArray(entries)
    )
      throw invalid('Portal overrides support settings, snippets, roles and accessRules objects.');
    for (const [name, content] of Object.entries(entries)) validateOverrideEntry(section, name, content);
  }
  return value;
}
