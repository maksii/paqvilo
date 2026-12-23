import { bindSiteSettings, effectiveEnvironmentVariables } from './secret-resolver.mjs';
import { expectedKeys } from './close-matches.mjs';

const safeName = (name) =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.length <= 512 &&
  !['__proto__', 'prototype', 'constructor'].includes(name) &&
  // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
  !/[\u0000-\u001f\u007f]/.test(name);
const truth = (value) => value === true || value === 1 || (typeof value === 'string' && value.toLowerCase() === 'true');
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

/**
 * Site settings bound to environment variables (importer `settingEnvironmentVariables`) take the effective value of
 * `state`; a Secret binding resolves through `resolver` as `principalId` and stays unset otherwise. Returns the source
 * with those settings, so applyPortalOverrides still lets portalOverrides.settings win. The bound source feeds rendering
 * only: /_sim site-setting entries read the unbound source, and page inspection redacts every name in the explicit
 * `secretSettingNames` list (carried through applyPortalOverrides), so a resolved secret never reaches /_sim payloads.
 */
export async function bindPortalEnvironment(
  source,
  state,
  { resolver = null, principalId = null, diagnostic = () => {} } = {},
) {
  const bindings = source?.settingEnvironmentVariables;
  if (!bindings || !Object.keys(bindings).length) return source;
  const { settings, secretNames } = await bindSiteSettings(
    source.settings ?? {},
    bindings,
    effectiveEnvironmentVariables(state),
    { resolver, principalId, diagnostic },
  );
  return { ...source, settings, secretSettingNames: [...secretNames] };
}

// ---- names of site settings and content snippets
// The portal reads both without regard to case, so an override in another spelling means the exported value.

const fold = (name) => String(name).toLowerCase();
const sameName = (a, b) => a === b || fold(a) === fold(b);
const assign = (values, name, value) =>
  Object.defineProperty(values, name, { value, enumerable: true, writable: true, configurable: true });

/**
 * Finds the stored override of an exported name: the exact spelling first, else the last one that differs in case only.
 * It answers the stored name, or undefined.
 */
export function overrideLookup(entries = {}) {
  const folded = new Map(Object.keys(entries).map((name) => [fold(name), name]));
  return (name) => (Object.hasOwn(entries, name) ? name : folded.get(fold(name)));
}

/** The value of a listing (portalOverrideEntries) that `name` means: its exact ID first, else one in another case. */
export const findPortalValue = (items, name) =>
  items.find((item) => item.id === name) ??
  (typeof name === 'string' ? items.find((item) => sameName(item.id, name)) : undefined);

/** Removes the override of `name` in every spelling; false when there is none. */
export function removePortalValue(entries, name) {
  const stored = Object.keys(entries).filter((key) => sameName(key, name));
  for (const key of stored) delete entries[key];
  return stored.length > 0;
}

/** `entries` with those of `changes`, which replace an entry of the same name in any spelling. */
export function mergePortalValues(entries, changes) {
  const merged = { ...entries };
  for (const [name, value] of Object.entries(changes ?? {})) {
    removePortalValue(merged, name);
    assign(merged, name, value);
  }
  return merged;
}

/** The names of `section` that the export knows although they have no value there: settings bound to a variable. */
const boundNames = (source, section) =>
  section === 'settings' ? Object.keys(source.settingEnvironmentVariables ?? {}) : [];

/** The stored overrides that mean no name of `values`, as [the name they create, the stored name]. */
function addedNames(values, overrides, known) {
  const exported = new Set(Object.keys(values).map(fold));
  const spelled = new Map(known.map((name) => [fold(name), name]));
  const lookup = overrideLookup(overrides);
  return [...new Set(Object.keys(overrides).map(fold))]
    .filter((name) => !exported.has(name))
    .map((name) => [spelled.get(name) ?? lookup(name), lookup(name)]);
}

/** A copy of `values` with `overrides` applied under the exported spelling; `known` spells names without a value. */
function overlay(values, overrides = {}, known = []) {
  const result = { ...values };
  if (!Object.keys(overrides).length) return result;
  const lookup = overrideLookup(overrides);
  const applied = [...Object.keys(result).map((name) => [name, lookup(name)]), ...addedNames(result, overrides, known)];
  for (const [name, stored] of applied) {
    if (stored === undefined) continue;
    if (overrides[stored] === null) delete result[name];
    else assign(result, name, overrides[stored]);
  }
  return result;
}

function applyObjectOverrides(portal, source, overrides) {
  for (const section of ['settings', 'snippets'])
    portal[section] = overlay(source[section], overrides[section], boundNames(source, section));
}

function applySnippetTranslations(portal, source, overrides) {
  if (!source.snippetTranslations) return;
  const names = Object.keys(source.snippets ?? {});
  portal.snippetTranslations = Object.fromEntries(
    Object.entries(source.snippetTranslations).map(([language, values]) => [
      language,
      overlay(values, overrides.snippets, names),
    ]),
  );
}

function applyRecordOverrides(portal, overrides, section, kind, buildRecord) {
  for (const [id, value] of Object.entries(overrides[section] ?? {})) {
    const index = portal.records.findIndex((record) => record.kind === kind && record.id === id);
    if (value === null) {
      if (index >= 0) portal.records.splice(index, 1);
      continue;
    }
    const previous = index >= 0 ? portal.records[index] : {};
    const record = buildRecord(id, value, previous);
    if (index >= 0) portal.records[index] = record;
    else portal.records.push(record);
  }
}

function applyRoleOverrides(portal, overrides) {
  applyRecordOverrides(portal, overrides, 'roles', 'webrole', (roleId, value, previous) => ({
    ...previous,
    kind: 'webrole',
    id: roleId,
    name: value.name,
    adx_webroleid: roleId,
    adx_name: value.name,
    adx_authenticatedusersrole: value.authenticatedUsersRole ?? false,
    adx_anonymoususersrole: value.anonymousUsersRole ?? false,
  }));
}

function applyAccessRuleOverrides(portal, overrides) {
  applyRecordOverrides(portal, overrides, 'accessRules', 'webpageaccesscontrolrule', (ruleId, value, previous) => ({
    _file: previous._file,
    kind: 'webpageaccesscontrolrule',
    id: ruleId,
    name: value.name,
    adx_webpageaccesscontrolruleid: ruleId,
    adx_name: value.name,
    adx_webpageid: value.webPageId,
    adx_right: value.right,
    adx_scope: value.scope ?? 1,
    adx_webpageaccesscontrolrule_webrole: [...value.roleIds],
    _localOverride: true,
  }));
}

export function applyPortalOverrides(source, overrides = {}) {
  validatePortalOverrides(overrides);
  const portal = { ...source, secretSettingNames: [...(source.secretSettingNames ?? [])] };
  applyObjectOverrides(portal, source, overrides);
  // A name-level override intentionally applies to every request language in
  // this instance. Otherwise a localized value would silently win over it.
  applySnippetTranslations(portal, source, overrides);
  portal.records = [...(source.records ?? [])];
  applyRoleOverrides(portal, overrides);
  applyAccessRuleOverrides(portal, overrides);
  return portal;
}

export function portalOverrideEntries(source, overrides = {}, section) {
  const effective = applyPortalOverrides(source, overrides);
  if (section === 'accessRules') {
    const idOf = (value) =>
      String(
        typeof value === 'object' && value
          ? (value.id ?? value.adx_webroleid ?? value.mspp_webroleid ?? '')
          : (value ?? ''),
      )
        .replace(/[{}]/g, '')
        .toLowerCase();
    const ruleValue = (record) => {
      if (!record) return null;
      const roles =
        record.adx_webpageaccesscontrolrule_webrole ??
        record.mspp_webpageaccesscontrolrule_webrole ??
        record.webpageaccesscontrolrule_webrole ??
        [];
      return {
        name: record.name,
        webPageId: idOf(record.adx_webpageid ?? record.mspp_webpageid ?? record.webpageid),
        right: Number(record.adx_right ?? record.mspp_right ?? record.right),
        scope: Number(record.adx_scope ?? record.mspp_scope ?? record.scope ?? 1),
        roleIds: (Array.isArray(roles) ? roles : [roles]).map(idOf).filter(Boolean),
      };
    };
    const records = (source.records ?? []).filter((record) => record.kind === 'webpageaccesscontrolrule');
    const find = (rows, id) => rows.find((record) => record.kind === 'webpageaccesscontrolrule' && record.id === id);
    return [...new Set([...records.map((record) => record.id), ...Object.keys(overrides.accessRules ?? {})])]
      .sort(/* NOSONAR: preserve default string coercion */)
      .map((id) => ({
        id,
        name: find(effective.records, id)?.name ?? find(records, id)?.name ?? id,
        value: ruleValue(find(effective.records, id)),
        sourceValue: ruleValue(find(records, id)),
        sourceFile: find(records, id)?._file ?? null,
        overridden: Object.hasOwn(overrides.accessRules ?? {}, id),
        deleted: !find(effective.records, id),
      }));
  }
  if (section === 'roles') {
    const roleValue = (record) =>
      record && {
        name: record.name,
        authenticatedUsersRole: truth(
          record.adx_authenticatedusersrole ?? record.mspp_authenticatedusersrole ?? record.authenticatedusersrole,
        ),
        anonymousUsersRole: truth(
          record.adx_anonymoususersrole ?? record.mspp_anonymoususersrole ?? record.anonymoususersrole,
        ),
      };
    const records = (source.records ?? []).filter((record) => record.kind === 'webrole');
    return [...new Set([...records.map((record) => record.id), ...Object.keys(overrides.roles ?? {})])]
      .sort(/* NOSONAR: preserve default string coercion */)
      .map((id) => ({
        id,
        name:
          effective.records.find((record) => record.kind === 'webrole' && record.id === id)?.name ??
          records.find((record) => record.id === id)?.name ??
          id,
        value: roleValue(effective.records.find((record) => record.kind === 'webrole' && record.id === id)) ?? null,
        sourceValue: roleValue(records.find((record) => record.id === id)) ?? null,
        overridden: Object.hasOwn(overrides.roles ?? {}, id),
        deleted: !effective.records.some((record) => record.kind === 'webrole' && record.id === id),
      }));
  }
  const stored = overrides[section] ?? {};
  const values = source[section] ?? {};
  const lookup = overrideLookup(stored);
  const added = addedNames(values, stored, boundNames(source, section)).map(([name]) => name);
  return [...Object.keys(values), ...added].sort(/* NOSONAR: preserve default string coercion */).map((name) => ({
    id: name,
    name,
    value: effective[section][name] ?? null,
    sourceValue: values[name] ?? null,
    overridden: lookup(name) !== undefined,
    deleted: !Object.hasOwn(effective[section], name),
  }));
}
