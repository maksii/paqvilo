// Only Lense talks to the Mirage administration API. The page gets the registered choices, never the scripts or CSRF token.
import { createHash } from 'node:crypto';
import { redactText } from './agent-server.mjs';

const unavailable = 'Could not read scenes. Check the local Mirage runtime and refresh.';
const stale = 'The scene or its run changed. Refresh scenes and try again.';
const unknown = 'Could not confirm the result. Refresh scenes before trying again.';
const validId = (id) => typeof id === 'string' && /^[a-z\d][a-z\d._-]{0,79}$/i.test(id);
const progress = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
const active = (run) => run?.status === 'running' || run?.status === 'stopping';

function publicScene(scene, csrf) {
  const text = (value) => (typeof value === 'string' ? redactText(value.replaceAll(csrf, '[redacted]'), 2000) : '');
  if (!validId(scene?.id) || text(scene.id) !== scene.id) return null;
  const { id, run } = scene;
  const choice = { id, name: text(scene.name) || id, description: text(scene.description), packId: text(scene.packId) };
  if (
    run != null &&
    (!validId(run.runId) ||
      text(run.runId) !== run.runId ||
      !['running', 'stopping', 'completed', 'stopped', 'failed'].includes(run.status))
  )
    return null;
  // Bind the start button to this local runtime and registration, without invalidating it for unrelated data writes.
  const version = createHash('sha256')
    .update(JSON.stringify([csrf, choice, run?.runId]))
    .digest('hex');
  return {
    ...choice,
    version,
    run:
      run == null
        ? null
        : {
            runId: run.runId,
            status: run.status,
            completed: progress(run.completed),
            total: progress(run.total),
            message: text(run.message),
          },
  };
}

async function readChoices(status, cfg, request) {
  const { mirageSession: attached } = cfg;
  const mismatch = attached?.instanceId
    ? attached.instanceId !== status?.instance?.id
    : attached?.pid && status?.instance?.pid && attached.pid !== status.instance.pid;
  if (mismatch)
    return { ok: false, error: 'Another preview is using this address. Reopen Lense for the intended runtime.' };
  if (typeof status?.csrf !== 'string' || !status.csrf) return { ok: false, error: unavailable };
  if (!status.sceneCount) return { ok: true, scenes: [] };
  const response = await request.get(new URL('/_sim/api/scenes', cfg.origin).href, {
    failOnStatusCode: false,
    maxRedirects: 0,
    timeout: 10000,
  });
  try {
    const data = response.ok() && (await response.json());
    if (!Array.isArray(data?.scenes)) return { ok: false, error: unavailable };
    const scenes = data.scenes.map((item) => publicScene(item, status.csrf));
    if (scenes.includes(null) || new Set(scenes.map((item) => item.id)).size !== scenes.length)
      return { ok: false, error: 'Invalid or duplicate scenes. Check the local packs and refresh.' };
    return { ok: true, scenes };
  } finally {
    await response.dispose?.();
  }
}

function canChange({ action, runId, version }, item) {
  if (!item || version !== item.version) return false;
  if (action === 'start') return !active(item.run);
  return action === 'stop' && item.run?.status === 'running' && item.run.runId === runId;
}

// A stop belongs to one run only. Never replay a write on a different runtime after a restart.
export async function panelScenes(cfg, request, readStatus, command, stopped) {
  let writing = false;
  try {
    const status = await readStatus();
    const list = await readChoices(status, cfg, request);
    if (!command || !list.ok) return list;
    const { action, id, runId } = command;
    const allowed = action === 'start' ? ['action', 'id', 'version'] : ['action', 'id', 'version', 'runId'];
    if (Object.keys(command).some((key) => !allowed.includes(key)))
      return { ok: false, error: 'Choose a registered scene.' };
    const item = list.scenes.find((scene) => scene.id === id);
    if (!canChange(command, item) || stopped()) return { ok: false, error: stale };
    const start = action === 'start';
    const route = '/_sim/api/scenes/' + encodeURIComponent(item.id) + (start ? '/start' : '/stop');
    writing = true;
    const response = await request.fetch(new URL(route, cfg.origin).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': status.csrf },
      data: JSON.stringify(start ? { expectedRunId: item.run?.runId ?? null } : { runId: item.run.runId }),
      failOnStatusCode: false,
      maxRedirects: 0,
      timeout: 30000,
    });
    try {
      if (!response.ok()) return { ok: false, error: [403, 404, 409].includes(response.status()) ? stale : unknown };
      const result = publicScene((await response.json())?.scene, status.csrf);
      if (result?.id !== id || !result.run || (!start && result.run.runId !== runId))
        return { ok: false, error: unknown };
      return { ok: true, scene: result };
    } finally {
      await response.dispose?.();
    }
  } catch {
    return { ok: false, error: writing ? unknown : unavailable };
  }
}
