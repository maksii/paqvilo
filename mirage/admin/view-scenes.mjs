// The pack owns the work. The browser sends only a scene ID and, to stop it, the run the user saw.
import * as kit from './ui-kit.mjs';
import { HELP } from './help-content.mjs';
import { viewCommon } from './view-common.mjs';

const ID = 'scenes';
const { e, heading, renderCurrent } = viewCommon({ id: ID, label: 'Scenes', kit, help: HELP });
const states = {
  running: ['Running', 'info'],
  stopping: ['Stopping', 'warn'],
  stopped: ['Stopped', 'neutral'],
  completed: ['Completed', 'ok'],
  failed: ['Failed', 'bad'],
};
const active = ({ run }) => run?.status === 'running' || run?.status === 'stopping';
const label = ({ run }) => {
  if (!run) return 'Start';
  if (run.status === 'stopping') return 'Stopping…';
  return run.status === 'running' ? 'Stop' : 'Restart';
};

function progress({ name, run }) {
  if (!run) return kit.badge('Ready');
  const [status, tone] = states[run.status];
  const time = run.finishedAt ?? run.startedAt;
  const count = run.total
    ? `<div class="scene-progress"><progress aria-label="Progress of ${e(name)}" value="${e(run.completed)}" max="${e(run.total)}"></progress>${e(run.completed)} of ${e(run.total)}</div>`
    : '';
  const message = run.message ? `<p>${e(run.message)}</p>` : '';
  return `<div class="scene-status">${kit.badge(status, tone)}<span class="muted">${run.finishedAt ? 'Finished' : 'Started'} <time datetime="${e(time)}">${e(new Date(time).toLocaleString())}</time></span></div>${count}${message}`;
}

function card(scene, unavailable) {
  const { id, name, packId, description } = scene;
  return `<article class="panel scene" aria-labelledby="scene-name-${e(id)}">
    <div><h2 id="scene-name-${e(id)}">${e(name)}</h2>
      <div class="muted">Pack <code>${e(packId)}</code> · Scene <code>${e(id)}</code></div>
      ${description ? `<p>${e(description)}</p>` : ''}</div>
    <div class="scene-run" id="scene-run-${e(id)}" role="status">${progress(scene)}</div>
    <button type="button" id="scene-action-${e(id)}" data-scene="${e(id)}" class="button ${active(scene) ? 'danger' : 'primary'}" aria-label="${label(scene)} ${e(name)}" aria-disabled="${unavailable || scene.run?.status === 'stopping'}">${label(scene)}</button>
  </article>`;
}

function sameChoice(a, b) {
  return (
    a.id === b.id &&
    a.packId === b.packId &&
    a.name === b.name &&
    a.description === b.description &&
    a.run?.runId === b.run?.runId &&
    label(a) === label(b)
  );
}

// Keep controls, focus and live regions mounted while the same runs report progress.
const progressFields = ['status', 'startedAt', 'finishedAt', 'completed', 'total', 'message'];
function updateProgress(before, after) {
  if (before.length !== after.length || after.some((scene, i) => !sameChoice(scene, before[i]))) return false;
  for (const [i, scene] of after.entries()) {
    if (!scene.run || progressFields.every((key) => scene.run[key] === before[i].run?.[key])) continue;
    const status = document.getElementById('scene-run-' + scene.id);
    if (!status) return false;
    status.innerHTML = progress(scene);
  }
  return true;
}

// Cancel the previous read before a write, full refresh or navigation. A late status must never replace a newer run.
function cancelRead(data) {
  clearTimeout(data.timer);
  data.read?.abort();
  data.read = null;
}

async function read(ctx, data, background) {
  cancelRead(data);
  const controller = new AbortController();
  data.read = controller;
  let changed;
  try {
    const { scenes } = await ctx.request('/scenes', { signal: controller.signal }, { background });
    controller.signal.throwIfAborted();
    if (!Array.isArray(scenes)) throw new Error('The runtime did not return a list of scenes.');
    changed = background && (data.error || !updateProgress(data.scenes, scenes));
    data.scenes = scenes;
    data.error = null;
  } catch (error) {
    if (controller.signal.aborted) {
      // Only a visibility change leaves us in charge. Keep manual Refresh pending until its new read settles.
      if (data.read === controller && (!background || !document.hidden)) return read(ctx, data, background);
      return;
    }
    changed = data.error !== error.message;
    data.error = error.message;
  } finally {
    if (data.read === controller) data.read = null;
  }
  if (background) {
    if (changed) data.redraw();
    else schedule(ctx, data);
  }
  return !data.error;
}

function schedule(ctx, data) {
  clearTimeout(data.timer);
  if (data.read || data.writing || document.hidden || !data.scenes.some(active)) return;
  // One read at a time, even when the runtime is busy.
  data.timer = setTimeout(() => read(ctx, data, true), data.error ? 5000 : 1500);
}

function currentChoice(data, scene) {
  const latest = data.scenes.find((item) => item.id === scene.id);
  return !data.error && latest && sameChoice(latest, scene);
}

async function change(ctx, data, scene) {
  const stop = active(scene);
  const action = stop ? 'stop' : 'start';
  data.writing = true;
  try {
    // Refresh the registration before Start. The runtime checks the run ID again when reserving it.
    if (stop) cancelRead(data);
    const verified = stop || (await read(ctx, data, false));
    if (!verified || ctx.view() !== ID || !currentChoice(data, scene)) {
      ctx.notify('The scene changed or its status is unavailable. Review the latest status before trying again.', true);
      return;
    }
    const result = await ctx.request(`/scenes/${encodeURIComponent(scene.id)}/${action}`, {
      method: 'POST',
      body: JSON.stringify(stop ? { runId: scene.run.runId } : { expectedRunId: scene.run?.runId ?? null }),
    });
    if (
      result?.scene?.id !== scene.id ||
      !result.scene.run?.runId ||
      (stop && result.scene.run.runId !== scene.run.runId)
    )
      throw new Error('The runtime did not confirm the scene run.');
    data.scenes = data.scenes.map((item) => (item.id === scene.id ? result.scene : item));
    data.error = null;
  } catch (error) {
    // Another tab may have started or stopped this scene. Re-read before offering the next action.
    if (ctx.view() === ID) await read(ctx, data, false);
    if (stop)
      throw new Error(`${error.message} Close this dialog and review the latest scene status.`, { cause: error });
    // Start may already have committed and finished. Close this confirmation instead of offering to repeat it.
    ctx.notify(`${error.message} Review the latest scene status before starting again.`, true);
  } finally {
    data.writing = false;
    data.redraw();
  }
}

export const view = {
  id: ID,
  label: 'Scenes',
  icon: '▷',
  hosts: ['power-pages', 'standalone'],
  requires: ['/_sim/api/scenes'],

  async load(ctx) {
    const data = (ctx.data[ID] ??= { scenes: [] });
    if (!data.writing) await read(ctx, data, false);
  },

  render(ctx) {
    const { scenes, error } = ctx.data[ID];
    const failure = error ? kit.notice(`Scene status unavailable. ${error} Use Refresh to try again.`, 'bad') : '';
    const count = scenes.filter(active).length;
    const head = heading(ctx, {
      summary: `${scenes.length} ${scenes.length === 1 ? 'scene' : 'scenes'} · ${count} active`,
    });
    if (!scenes.length)
      return (
        head +
        (failure ||
          '<section class="panel"><h2>No scenes available</h2><p>Register a data pack that supplies scenes, then restart this runtime.</p><a class="button" href="/_setup/#packs">Open data pack settings</a></section>')
      );
    return (
      head +
      failure +
      kit.notice(
        'Scenes run actions from your data packs in this local workspace. Stopping a run keeps changes already made.',
      ) +
      `<div class="scene-list">${scenes.map((scene) => card(scene, Boolean(error))).join('')}</div>`
    );
  },

  mounted(ctx) {
    const data = ctx.data[ID];
    if (!data) return;
    // Keep the dialog's original button in the document until the browser has returned focus to it.
    data.redraw ??= () => {
      const dialog = document.querySelector('#confirm[open]');
      if (dialog) dialog.addEventListener('close', data.redraw, { once: true });
      else renderCurrent(ctx);
    };
    // Another client can start a scene while this tab is hidden, even if the last list was idle.
    data.visible ??= () => {
      if (document.hidden) clearTimeout(data.timer);
      else if (!data.writing) {
        if (data.read) data.read.abort();
        else void read(ctx, data, true);
      }
    };
    document.addEventListener('visibilitychange', data.visible);
    schedule(ctx, data);
  },

  leave(ctx) {
    const data = ctx.data[ID];
    if (!data) return;
    document.removeEventListener('visibilitychange', data.visible);
    cancelRead(data);
  },

  handle(ctx, event) {
    const button = event.type === 'click' && event.target.closest('[data-scene]');
    if (!button) return false;
    const data = ctx.data[ID];
    const scene = data.scenes.find((item) => item.id === button.dataset.scene);
    if (!scene || scene.run?.status === 'stopping' || data.writing || data.error) return true;
    const action = label(scene);
    const text = active(scene)
      ? 'The scene will stop when it finishes its current work. Changes already made will remain in this workspace.'
      : 'This scene runs from the beginning and can change local data. Stopping it will keep any changes already made.';
    let submitted = false;
    const confirm = () => {
      if (submitted) return ctx.notify('Review the latest scene status and choose an action again.', true);
      submitted = true;
      return change(ctx, data, scene);
    };
    ctx.askConfirmation(`${action} “${scene.name}”?`, text, confirm, `${action} scene`);
    return true;
  },
};
