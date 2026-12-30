// Runs in Lense, never in the page. Do not pass the admin response or arbitrary preset bodies to the panel.
import { createHash } from 'node:crypto';
import { redactText } from './agent-server.mjs';

const validId = (id) =>
  typeof id === 'string' && /^[\w.-]+$/.test(id) && !['.', '..', '__proto__', 'constructor', 'prototype'].includes(id);

function persistence(status) {
  const level = status.simulation?.level;
  if (level === 'simulation' || level === 'deep')
    return `${level} · Changes can write project DATA files. Tables without a writable owner can block the apply.`;
  if (level === 'dry-run') return 'Dry run · Record changes stay in memory until restart.';
  if (status.hasStateFile || status.stateFile) return 'Local state · Changes are saved to the private state file.';
  if (status.hasStateFile === false || status.stateFile === null)
    return 'Local state · No state file. Changes stay in memory until restart.';
  return 'Persistence unknown. Check the simulation level in Mirage before applying.';
}

const publicId = (id, status) =>
  validId(id) && (!status.csrf || !id.includes(status.csrf)) && redactText(id, 2000) === id;

function descriptor(item, status, text) {
  const linked = publicId(item.configurationPreset, status) ? item.configurationPreset : undefined;
  const reason =
    text(item.unavailableReason) ||
    (item.unavailable || item.available === false ? 'Unavailable in this runtime.' : '');
  const configurationReason =
    status.linkedPresetConfiguration === false
      ? 'This runtime does not support linked settings.'
      : text(item.configurationUnavailableReason);
  return {
    id: item.id,
    name: text(item.name) || item.id,
    description: text(item.description),
    source: ['stored', 'builtin'].includes(item.source) ? item.source : 'local',
    pack: text(item.pack),
    ...(reason ? { unavailable: true, reason } : {}),
    ...(linked ? { configurationPreset: linked } : {}),
    ...(linked && configurationReason ? { configurationUnavailable: true, configurationReason } : {}),
  };
}

function choices(status, text, mismatch) {
  const result = new Map();
  for (const item of status.presets ?? []) {
    if (typeof item?.id !== 'string' || !item.id || text(item.id) !== item.id) continue;
    const choice = descriptor(item, status, text);
    let reason;
    if (!validId(item.id)) reason = 'This ID cannot be used in a preset URL.';
    if (result.has(item.id)) reason = 'Duplicate ID. Give each preset a unique ID and refresh.';
    if (status.manualPresetApplication === false) reason = 'This runtime supports startup presets only.';
    if (mismatch) reason = 'Another preview is using this address. Reopen Lense for the intended source profile.';
    result.set(item.id, reason ? { ...choice, unavailable: true, reason } : choice);
  }
  return [...result.values()];
}

export function startupReceipt(status) {
  const startup = status.startupPreset;
  if (startup === null || startup?.name === null) return null;
  if (
    !publicId(startup?.name, status) ||
    !['always', 'bootstrap'].includes(startup.mode) ||
    typeof startup.applied !== 'boolean'
  )
    return undefined;
  return { name: startup.name, mode: startup.mode, applied: startup.applied };
}

function lastReceipt(status) {
  const last = status.lastAppliedPreset;
  if (last === null) return null;
  if (!publicId(last?.id, status) || !['startup', 'manual', 'scenario', 'reset'].includes(last.via)) return undefined;
  return { id: last.id, via: last.via, applyConfiguration: publicId(last.configurationPreset, status) };
}

export function panelPresets(status, { origin, mirageSession, sourceSelection }) {
  const text = (value) => {
    if (typeof value !== 'string') return '';
    return redactText(status.csrf ? value.replaceAll(status.csrf, '[redacted]') : value, 2000);
  };
  const mismatch = mirageSession?.instanceId
    ? mirageSession.instanceId !== status.instance?.id
    : mirageSession?.pid && status.instance?.pid && mirageSession.pid !== status.instance.pid;
  const presets = choices(status, text, mismatch);
  const profile = text(sourceSelection?.name);
  const context = {
    target: [text(status.site), profile && 'Profile ' + profile, origin].filter(Boolean).join(' · '),
    persistence: persistence(status),
    startupPreset: startupReceipt(status),
    lastAppliedPreset: lastReceipt(status),
  };
  // A restart, an edit to a descriptor, a target change or a write invalidates the review.
  // Legacy runtimes lack an atomic revision check, so re-read the metadata before dispatch too.
  const version = createHash('sha256')
    .update(JSON.stringify([status.csrf, status.presetRevision, status.revision, presets, context]))
    .digest('hex');
  return { presets, presetContext: { ...context, version } };
}

const stale = 'The local preview or its presets changed. Refresh and review your choice again.';
const unknown = 'Could not confirm the result. Refresh and check the local records before trying again.';
const rejected = {
  SimulationDataTargetRequired:
    'A changed table has no writable project DATA file. Check the table owners in Mirage or use a dry run.',
  PackDataConflict: 'Project DATA changed outside this preview. Restart with the updated data and review again.',
  SimulationSchemaDisabled: 'The current simulation level does not allow these schema changes.',
  PresetChanged: stale,
};

function matchesReceipt(data, id, linked) {
  const saved = data.lastAppliedPreset;
  return (
    typeof data.presetRevision === 'string' &&
    data.presetRevision.length > 0 &&
    saved?.id === id &&
    saved.via === 'manual' &&
    (saved.configurationPreset ?? null) === linked
  );
}

async function applyResult(response, id, linked, modern) {
  const data = await response.json();
  if (!response.ok()) {
    const code = data?.error?.code;
    if (Object.hasOwn(rejected, code)) return { ok: false, error: rejected[code] };
    if ([403, 404, 409].includes(response.status())) return { ok: false, error: stale };
    return { ok: false, error: unknown };
  }
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    data.error ||
    data.ok === false ||
    (modern && !matchesReceipt(data, id, linked))
  )
    return { ok: false, error: unknown };
  return { ok: true };
}

function reviewedChoice(body, cfg, status) {
  const { presets, presetContext } = panelPresets(status, cfg);
  const modern = Boolean(status.presetRevision);
  if ((modern || body.version !== undefined) && body.version !== presetContext.version)
    return { ok: false, error: stale };
  const item = presets.find((entry) => entry.id === body.id);
  if (!item) return { ok: false, error: 'Preset not found.' };
  if (item.unavailable) return { ok: false, error: item.reason };
  if (body.applyConfiguration !== undefined && typeof body.applyConfiguration !== 'boolean')
    return { ok: false, error: 'Invalid linked settings choice.' };
  const linked = body.applyConfiguration === true;
  if (linked && (!item.configurationPreset || item.configurationUnavailable)) return { ok: false, error: stale };
  return { ok: true, linked, item, modern };
}

// A preset replaces data. Do not retry with a new runtime's CSRF token, or follow a redirect.
export async function applyPanelPreset(body, cfg, readStatus, request) {
  if (!validId(body.id)) return { ok: false, error: 'Choose a valid preset.' };
  const status = await readStatus().catch(() => null);
  if (typeof status?.csrf !== 'string' || !status.csrf || !Array.isArray(status.presets))
    return { ok: false, error: 'Cannot verify presets. Refresh the local preview and try again.' };
  const reviewed = reviewedChoice(body, cfg, status);
  if (!reviewed.ok) return reviewed;
  const { linked, item, modern } = reviewed;
  const options = modern ? { presetRevision: status.presetRevision, applyConfiguration: linked } : {};
  if (linked) options.applyConfiguration = true;
  const url = new URL('/_sim/api/presets/' + encodeURIComponent(body.id) + '/apply?summary=1', cfg.origin);
  if (modern) url.searchParams.set('receipt', '1');
  let response;
  try {
    response = await request.fetch(url.href, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': status.csrf },
      data: JSON.stringify(options),
      failOnStatusCode: false,
      maxRedirects: 0,
      timeout: 120_000,
    });
    return await applyResult(response, body.id, linked ? item.configurationPreset : null, modern);
  } catch {
    return { ok: false, error: unknown };
  } finally {
    await response?.dispose?.().catch(() => {});
  }
}
