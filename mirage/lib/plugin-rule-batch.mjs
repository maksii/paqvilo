// Administration and temporary companion rule flags share the same validation and inverse.
import { randomUUID } from 'node:crypto';
import { sameToken } from './admin-origin.mjs';
import { stateDigest } from './state-stream.mjs';
import { chooseRules, ruleChosen } from './rule-switches.mjs';

export function assertConfigurationIdentifier(key, error) {
  if (typeof key !== 'string' || !key.trim() || ['__proto__', 'prototype', 'constructor'].includes(key))
    throw error('Invalid configuration identifier.');
}
function ruleBatchTargets(state, rules, undo, error) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules) || !Object.keys(rules).length)
    throw error('Expected a nonempty rules object.');
  const byId = new Map(state.plugins.map((rule) => [rule.id, rule]));
  return Object.entries(rules).map(([id, value]) => {
    assertConfigurationIdentifier(id, error);
    if (!undo && typeof value !== 'boolean') throw error('Rule flags must be boolean.');
    if (undo && (!value || typeof value !== 'object' || Array.isArray(value))) throw error('Invalid undo record.', 409);
    if (!byId.has(id)) throw error('Configuration item not found.', undo ? 409 : 404);
    return byId.get(id);
  });
}
function restoreRuleFlags(targets, originals) {
  for (const rule of targets) {
    const original = originals[rule.id];
    if (Object.hasOwn(original, 'enabled')) rule.enabled = original.enabled;
    else delete rule.enabled;
  }
}
// Keep one inverse in the same transaction so a restart can restore omitted flags too.
// A later edit of a targeted rule invalidates that inverse.
// `choose`: the flags are the administrator's choice, which wins over the switches of a startup profile.
export function editRuleBatch(state, patch, error, { choose = false } = {}) {
  if (Object.keys(patch).length !== 1) throw error('Send only rules or a batch ID to undo.');
  const undo = Object.hasOwn(patch, 'undo');
  if (undo && (typeof patch.undo !== 'string' || !patch.undo.trim())) throw error('Expected a batch ID to undo.');
  if (undo && patch.undo !== state.pluginBatchUndo?.id) throw error('Rule batch is no longer available.', 409);
  const rules = undo ? state.pluginBatchUndo.rules : patch.rules;
  const targets = ruleBatchTargets(state, rules, undo, error);
  const digest = () => stateDigest(targets, { sortKeys: true });
  if (undo) {
    if (digest() !== state.pluginBatchUndo.digest) throw error('A rule in this batch has changed.', 409);
    restoreRuleFlags(targets, rules);
    chooseRules(state, state.pluginBatchUndo.chosen ?? [], false);
    delete state.pluginBatchUndo;
    return { undone: patch.undo };
  }
  const previous = Object.fromEntries(
    targets.map((rule) => [rule.id, Object.hasOwn(rule, 'enabled') ? { enabled: rule.enabled } : {}]),
  );
  for (const rule of targets) rule.enabled = rules[rule.id];
  const batchId = randomUUID();
  const chosen = choose ? targets.map((rule) => rule.id).filter((id) => !ruleChosen(state, id)) : [];
  if (chosen.length) chooseRules(state, chosen);
  state.pluginBatchUndo = { id: batchId, rules: previous, digest: digest(), ...(chosen.length && { chosen }) };
  return { batchId };
}
/** Applies one batch (`{ rules }` or `{ undo }`) as the administrator's choice; rules a companion service controls are refused. */
export function applyRuleBatch(store, patch, error) {
  const targets = Object.hasOwn(patch, 'undo') ? store.state.pluginBatchUndo?.rules : patch.rules;
  store.companionScope?.assertWritable('plugins', Object.keys(targets ?? {}));
  return store.transact(() => editRuleBatch(store.state, patch, error, { choose: true }), {
    incremental: true,
    isolated: true,
  });
}

export const routes = Object.freeze(['/plugins']);
const ROUTE = /^\/(?:_sim|__sim)\/api\/plugins(?:\/([^/]+))?$/;
const refusal = (message, status = 400, code = 'INVALID_REQUEST') =>
  Object.assign(new Error(message), { status, code });
const ruleId = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw refusal('Administration identifier has invalid URL encoding.');
  }
};

/** The rule routes of a runtime without a portal: list the rules, and switch several or undo that. */
export function createPluginRuleRoutes({ store, csrf, json, jsonObjectBody, change }) {
  const read = (id) => {
    const rules = structuredClone(store.state.plugins ?? []);
    if (id === undefined) return rules;
    const rule = rules.find((item) => item.id === ruleId(id));
    if (!rule) throw refusal('Configuration item not found.', 404);
    return rule;
  };
  return async (req, res, url) => {
    const route = ROUTE.exec(url.pathname);
    if (!route) return false;
    if (req.method === 'GET') {
      json(res, 200, read(route[1]));
      return true;
    }
    if (req.method !== 'PATCH' || route[1] !== undefined) return false;
    if (!sameToken(req.headers['x-sim-csrf'], csrf())) throw refusal('Missing simulator CSRF token.', 403);
    const patch = await jsonObjectBody(req);
    json(res, 200, await change(() => applyRuleBatch(store, patch, refusal)));
    return true;
  };
}
