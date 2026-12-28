// Connections: runtimes found on this computer, the user's connections with an observed status and one action that
// fits it, and the add/edit flow (local Mirage, browser sign-in, connection string, app secret, device code).
import { h } from '../tools/dom.mjs';
import { ENVIRONMENTS, ENVIRONMENT_LABELS } from '../tools/connection-shape.mjs';
import { badge, button, envChip, fill, icon, menu, statusPill } from '../tools/components.mjs';
import { folderName, pageHeading, section } from './common.mjs';

const AUTH_LABELS = {
  'mirage-application': 'Signed in by Prism',
  'client-secret': 'App secret',
  browser: 'Browser sign-in',
  'device-code': 'Device code sign-in',
};
const SOURCES = [
  {
    id: 'mirage',
    icon: 'database',
    title: 'Local Mirage organization',
    text: 'A simulator running on this computer. Prism signs in for you.',
  },
  {
    id: 'browser',
    icon: 'globe',
    title: 'Dataverse with browser sign-in',
    text: 'Sign in with your work account in the system browser or an Edge or Chrome profile.',
    recommended: true,
  },
  {
    id: 'string',
    icon: 'file',
    title: 'Import a connection string',
    text: 'Paste an XrmToolBox or Dataverse SDK connection string.',
  },
  {
    id: 'secret',
    icon: 'key',
    title: 'App registration with a client secret',
    text: 'For automation. The secret stays in an environment variable.',
  },
  {
    id: 'device',
    icon: 'shield',
    title: 'Device code',
    text: 'Sign in on another device when no browser is available here.',
  },
];

const targetTitle = (target) =>
  target.site ??
  folderName(target.project ? target.project.replace(/[\\/][^\\/]+$/, '') : target.stateFile?.split('.paqvilo')[0]) ??
  'Mirage';

export async function connectionsView(ctx) {
  const [connections, found] = await Promise.all([
    ctx.loadConnections(),
    ctx.loadTargets().catch((error) => ({ targets: [], folders: [], error })),
  ]);
  const unconnected = found.targets.filter((target) => !target.connectionId);
  return h(
    'div',
    { class: 'prism-page' },
    pageHeading(
      'Connections',
      'Local Mirage organizations and online Dataverse environments. Secrets stay in your environment variables or in Prism’s memory, never on disk.',
      button('New connection', () => newConnection(ctx), { variant: 'primary', size: 'md', iconName: 'plus' }),
    ),
    discovered(ctx, unconnected, found),
    section(
      'Your connections',
      {
        text: connections.length
          ? 'Prism checks each connection when it starts and keeps local ones up to date.'
          : null,
      },
      connections.length
        ? h('ul', { class: 'prism-connection-list' }, ...connections.map((item) => connectionRow(ctx, item)))
        : emptyConnections(ctx, unconnected.filter((item) => item.dataverse).length),
    ),
  );
}

function emptyConnections(ctx, found) {
  return h(
    'div',
    { class: 'prism-empty' },
    icon('plug', { size: 32 }),
    h('h3', { text: 'No connections yet' }),
    h('p', {
      class: 'prism-muted',
      text: 'Connect a local Mirage organization or a Dataverse environment to open tools on it.',
    }),
    h(
      'div',
      { class: 'prism-empty-actions' },
      found
        ? button(`Connect local Mirage (${found} found)`, () => newConnection(ctx, 'mirage'), {
            variant: 'primary',
            size: 'md',
          })
        : null,
      button('Add a Dataverse environment', () => newConnection(ctx, 'browser'), {
        variant: found ? 'secondary' : 'primary',
        size: 'md',
      }),
    ),
  );
}

function discovered(ctx, targets, found) {
  const { folders, error } = found;
  const watch = button('Watch a folder…', () => watchFolder(ctx), { variant: 'quiet', iconName: 'folder' });
  const rescan = button('Rescan', async () => ctx.render(), { variant: 'quiet', iconName: 'refresh' });
  const folderCount = `${folders.length} watched folder${folders.length === 1 ? '' : 's'}`;
  return section(
    'Found on this computer',
    {
      text: error
        ? null
        : `Mirage runtimes started in ${folderCount}. Prism keeps connected ones in step when they restart.`,
      actions: [rescan, watch],
    },
    discoveryResults(ctx, targets, found),
  );
}

function discoveryResults(ctx, targets, found) {
  if (found.error)
    return h('p', {
      class: 'prism-callout',
      'data-tone': 'bad',
      text: `Mirage discovery failed. ${found.error.message}`,
    });
  if (!targets.length)
    return h('p', {
      class: 'prism-muted prism-inline-empty',
      text: found.targets.length
        ? 'Every running Mirage organization in the watched folders is connected.'
        : 'No Mirage runtime is running in a watched folder.',
    });
  return h(
    'ul',
    { class: 'prism-target-list' },
    ...targets.map((target) =>
      h(
        'li',
        { class: 'prism-target' },
        icon('database', { size: 20 }),
        h(
          'div',
          { class: 'prism-target-text' },
          h('strong', { text: targetTitle(target) }),
          h('span', {
            class: 'prism-muted',
            text: target.dataverse
              ? `${target.dataverse.uniqueName ?? 'organization'} · ${target.dataverse.origin}`
              : 'The Dataverse API is off. Enable dataverse in its settings and restart it.',
          }),
        ),
        target.dataverse
          ? button('Connect', () => connectTarget(ctx, target), {
              variant: 'primary',
              onError: ctx.failed,
              'data-focus-key': JSON.stringify([target.stateFile, target.site, target.adminUrl]),
            })
          : badge('API off', 'warn'),
      ),
    ),
  );
}

async function connectTarget(ctx, target) {
  const selection = {
    adminUrl: target.adminUrl,
    site: target.site,
    stateFile: target.stateFile,
    pid: target.pid,
  };
  const { trustedAuthority, tenantId, origin } = target.dataverse;
  if (trustedAuthority) {
    if (!trustedAuthority.length)
      throw new Error(
        'This Mirage organization needs a sign-in authority on this computer. Configure a loopback issuer in Mirage.',
      );
    return connectionForm(ctx, {
      mode: 'secret',
      selection,
      notice:
        'This simulator signs in through another Mirage runtime. Check its address and use an app registered in both runtimes.',
      draft: {
        name: `Mirage · ${targetTitle(target)}`,
        kind: 'mirage',
        url: origin,
        auth: { tenantId, authority: `${trustedAuthority[0]}/${tenantId}` },
      },
    });
  }
  const connection = await ctx.api('POST', '/api/prism/mirage/connect', selection);
  ctx.defaultFirstConnection(connection.id);
  ctx.notify(
    connection.health.state === 'ready'
      ? {
          title: `Connected to ${connection.name}.`,
          body: 'Prism registered its own app in the simulator.',
          type: 'success',
        }
      : {
          title: `${connection.name} was saved but could not connect.`,
          body: connection.health.message,
          type: 'error',
        },
  );
  await ctx.render();
}

function watchFolder(ctx) {
  const input = h('input', {
    required: true,
    placeholder: 'Full path of the folder',
    'aria-describedby': 'watch-help',
  });
  const error = h('p', { class: 'prism-field-error', role: 'alert', hidden: true });
  const dialog = ctx.editor(
    'Watch a folder for Mirage runtimes',
    h(
      'form',
      {
        class: 'prism-form',
        onsubmit: async (event) => {
          event.preventDefault();
          try {
            await ctx.api('POST', '/api/prism/mirage/folders', { folder: input.value });
            dialog.close();
            await ctx.render();
          } catch (error_) {
            error.textContent = error_.message;
            error.hidden = false;
          }
        },
      },
      h('label', {}, h('span', { text: 'Project folder' }), input),
      h('p', {
        id: 'watch-help',
        class: 'prism-muted',
        text: 'The folder you start Mirage from (it holds .paqvilo). Prism looks there every few seconds.',
      }),
      error,
      formActions('Watch folder'),
    ),
  );
}

function primaryAction(ctx, connection, active) {
  const action = connectionAction(ctx, connection, active);
  if (action) action.dataset.focusKey = `${connection.id}:${action.textContent}`;
  return action;
}

function connectionAction(ctx, connection, active) {
  const state = connection.health?.state;
  if (state === 'signin')
    return connection.auth.type === 'device-code'
      ? button('Sign in with a code', () => deviceSignIn(ctx, connection), { variant: 'primary', onError: ctx.failed })
      : button('Sign in', () => browserSignIn(ctx, connection), {
          variant: 'primary',
          iconName: 'key',
          onError: ctx.failed,
        });
  if (['error', 'unchecked', 'unreachable'].includes(state))
    return button('Check now', () => check(ctx, connection), { iconName: 'refresh', onError: ctx.failed });
  if (state === 'ready' && !active)
    return button('Make default', () => makeDefault(ctx, connection), { iconName: 'star', onError: ctx.failed });
  return null;
}

async function makeDefault(ctx, connection) {
  if (connection.health?.state !== 'ready') {
    const accepted = await ctx.confirm({
      title: `${connection.name} is not connected`,
      body: `${connection.health?.message ?? 'Its last check did not succeed.'} Make it the default anyway?`,
      confirm: 'Make default',
    });
    if (!accepted) return;
  }
  ctx.setActive(connection.id);
  await ctx.render();
}

function connectionRow(ctx, connection) {
  const active = ctx.activeConnection()?.id === connection.id;
  const details = [
    connection.url,
    AUTH_LABELS[connection.auth.type] +
      (connection.auth.secretEnvironmentVariable ? ` from ${connection.auth.secretEnvironmentVariable}` : ''),
    connection.kind === 'mirage' && connection.mirage?.uniqueName
      ? `organization ${connection.mirage.uniqueName}`
      : null,
  ].filter(Boolean);
  return h(
    'li',
    { class: 'prism-connection-row', 'data-environment': connection.environment },
    h(
      'div',
      { class: 'prism-connection-main' },
      h(
        'div',
        { class: 'prism-connection-title' },
        h('strong', { text: connection.name || '(no name)' }),
        envChip(connection.environment, ENVIRONMENT_LABELS[connection.environment]),
        active ? badge('Default', 'info', 'star') : null,
        connection.kind === 'mirage' && connection.mirage?.stateFile
          ? h('span', {
              class: 'prism-muted',
              title: 'Prism follows this simulator when it restarts on new ports.',
              text: 'Follows its simulator',
            })
          : null,
      ),
      h('div', { class: 'prism-muted prism-connection-details', text: details.join(' · ') }),
      connection.health?.message && connection.health.state !== 'ready'
        ? h('div', {
            class: `prism-connection-message prism-tone-${connection.health.state === 'signin' ? 'warn' : 'bad'}`,
            text: connection.health.message,
          })
        : null,
    ),
    h('div', { class: 'prism-connection-status' }, statusPill(connection.health)),
    h(
      'div',
      { class: 'prism-connection-actions' },
      primaryAction(ctx, connection, active),
      menu(connectionMenu(ctx, connection, active), {
        label: `Actions for ${connection.name}`,
        onError: ctx.failed,
      }),
    ),
  );
}

/** The row's ⋯ menu: what can be done with this connection now. */
function connectionMenu(ctx, connection, active) {
  return [
    { label: 'Check now', iconName: 'refresh', run: () => check(ctx, connection) },
    active ? null : { label: 'Make default', iconName: 'star', run: () => makeDefault(ctx, connection) },
    connection.interactive && connection.auth.type === 'browser'
      ? { label: 'Sign in again', iconName: 'key', run: () => browserSignIn(ctx, connection) }
      : null,
    connection.auth.type === 'device-code'
      ? { label: 'Sign in with a code', iconName: 'key', run: () => deviceSignIn(ctx, connection) }
      : null,
    connection.kind === 'dataverse' && connection.health?.state === 'ready'
      ? { label: 'Other environments…', iconName: 'globe', run: () => environments(ctx, connection) }
      : null,
    { label: 'Edit', iconName: 'pencil', run: () => editConnection(ctx, connection) },
    {
      label: 'Copy address',
      iconName: 'copy',
      run: async () => {
        await navigator.clipboard.writeText(connection.url);
        ctx.notify({ title: 'Address copied.', type: 'success' });
      },
    },
    'separator',
    { label: 'Remove', iconName: 'x', danger: true, run: () => removeConnection(ctx, connection) },
  ];
}

async function check(ctx, connection) {
  const checked = await ctx.api('POST', `/api/prism/connections/${connection.id}/check`, {});
  if (checked.health.state === 'ready') ctx.notify({ title: `${checked.name} is connected.`, type: 'success' });
  else
    ctx.notify({ title: `${checked.name}: ${checked.health.message ?? 'the check did not succeed.'}`, type: 'error' });
  await ctx.render();
}

async function browserSignIn(ctx, connection) {
  const accepted = await ctx.confirm({
    title: `Sign in to ${connection.name}`,
    body: 'Your browser opens Microsoft sign-in. Finish there; Prism checks the connection when you are done. The sign-in lasts until Prism stops.',
    confirm: 'Open sign-in',
  });
  if (!accepted) return;
  ctx.notify({ title: 'Waiting for sign-in in your browser…' });
  const signed = await ctx.api('POST', `/api/prism/connections/${connection.id}/sign-in`, {});
  ctx.notify(
    signed.health.state === 'ready'
      ? { title: `Signed in to ${signed.name}.`, type: 'success' }
      : { title: `${signed.name}: ${signed.health.message}`, type: 'error' },
  );
  await ctx.render();
}

async function deviceSignIn(ctx, connection) {
  const status = h('p', { role: 'status', class: 'prism-muted', text: 'Waiting for you to sign in…' });
  const body = h('div', { class: 'prism-form' }, h('p', { role: 'status', text: 'Requesting a sign-in code…' }));
  const dialog = ctx.editor(`Sign in to ${connection.name}`, body);
  let attempt;
  try {
    attempt = await ctx.api('POST', `/api/prism/connections/${connection.id}/device`, {});
  } catch (error) {
    fill(body, h('p', { class: 'prism-field-error', role: 'alert', text: error.message }));
    return;
  }
  if (!dialog.active) return;
  fill(
    body,
    h(
      'p',
      {},
      'Open ',
      h('a', {
        href: attempt.verificationUri,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: attempt.verificationUri,
      }),
      ' on any device and enter:',
    ),
    h('p', { class: 'prism-device-code' }, h('strong', { text: attempt.userCode })),
    button(
      'Copy code',
      async () => {
        await navigator.clipboard.writeText(attempt.userCode);
        status.textContent = 'Code copied. Waiting for you to sign in…';
      },
      {
        iconName: 'copy',
        onError: () => {
          status.textContent = 'Could not copy. Enter the code shown above.';
        },
      },
    ),
    status,
  );
  let wait = (attempt.pollAfterSeconds ?? 5) * 1000;
  while (dialog.active) {
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (!dialog.active) return;
    const result = await ctx
      .api('POST', `/api/prism/connections/${connection.id}/device/${attempt.attemptId}`, {})
      .catch((error) => ({ status: 'failed', error }));
    if (!dialog.active) return;
    if (result.status === 'pending' || result.status === 'slow_down') {
      wait = (result.pollAfterSeconds ?? 5) * 1000;
      continue;
    }
    if (result.status === 'authorized' && result.connection?.health?.state === 'ready') {
      dialog.close();
      ctx.notify({ title: `Signed in to ${connection.name}.`, type: 'success' });
      return ctx.render();
    }
    status.textContent =
      result.status === 'authorized'
        ? (result.connection?.health?.message ?? 'The code was accepted but the connection check failed.')
        : (result.error?.message ?? `Sign-in ${result.status}.`);
    return;
  }
}

async function environments(ctx, connection) {
  const body = h(
    'div',
    { class: 'prism-form' },
    h('p', { class: 'prism-muted', text: 'Looking for the environments this account can open…' }),
  );
  ctx.editor(`Environments for ${connection.name}`, body, { wide: true });
  try {
    const list = await ctx.api('GET', `/api/prism/connections/${connection.id}/environments`);
    const known = new Set(ctx.state.connections.map((item) => item.url));
    fill(
      body,
      list.length
        ? h(
            'ul',
            { class: 'prism-target-list' },
            ...list.map((item) =>
              h(
                'li',
                { class: 'prism-target' },
                icon('globe', { size: 20 }),
                h(
                  'div',
                  { class: 'prism-target-text' },
                  h('strong', { text: item.friendlyName ?? item.uniqueName }),
                  h('span', { class: 'prism-muted', text: item.organizationUrl }),
                ),
                known.has(new URL(item.organizationUrl).origin)
                  ? badge('Added', 'ok', 'check')
                  : button(
                      'Add',
                      // The form asks for the environment type, which decides whether tools ask before they write.
                      () =>
                        connectionForm(ctx, {
                          mode: modeOf(connection),
                          draft: {
                            name: item.friendlyName ?? item.uniqueName,
                            url: item.organizationUrl,
                            auth: connection.auth,
                          },
                        }),
                      { onError: ctx.failed },
                    ),
              ),
            ),
          )
        : h('p', { class: 'prism-muted', text: 'No other environments were found for this account.' }),
    );
  } catch (error) {
    fill(
      body,
      h('div', { class: 'prism-callout', 'data-tone': 'bad' }, icon('alert'), h('span', { text: error.message })),
    );
  }
}

async function removeConnection(ctx, connection) {
  const accepted = await ctx.confirm({
    title: `Remove ${connection.name}?`,
    body: 'Prism forgets this connection and its sign-in. Close any tools that use it first.',
    confirm: 'Remove connection',
    danger: true,
  });
  if (!accepted) return;
  await ctx.api('DELETE', `/api/prism/connections/${connection.id}`);
  if (ctx.activeConnection()?.id === connection.id) ctx.setActive(null);
  await ctx.render();
}

// ---------------------------------------------------------------- add and edit
function newConnection(ctx, source = null) {
  if (source) return showSource(ctx, source);
  const dialog = ctx.editor(
    'New connection',
    h(
      'div',
      { class: 'prism-source-list' },
      ...SOURCES.map((item) =>
        h(
          'button',
          { type: 'button', class: 'prism-source', onclick: () => showSource(ctx, item.id) },
          icon(item.icon, { size: 22 }),
          h(
            'span',
            { class: 'prism-source-text' },
            h('strong', {}, item.title, item.recommended ? badge('Recommended', 'info') : null),
            h('span', { class: 'prism-muted', text: item.text }),
          ),
          icon('down', { size: 16 }),
        ),
      ),
    ),
    { wide: true },
  );
  return dialog;
}

async function showSource(ctx, source, draft = {}) {
  if (source === 'mirage') return mirageSource(ctx);
  if (source === 'string') return stringSource(ctx);
  return connectionForm(ctx, { mode: source, draft });
}

async function mirageSource(ctx) {
  const body = h(
    'div',
    { class: 'prism-form' },
    h('p', { class: 'prism-muted', text: 'Looking for running Mirage runtimes…' }),
  );
  const dialog = ctx.editor('Connect a local Mirage organization', body, { wide: true });
  const back = button('← Back', () => newConnection(ctx), { variant: 'quiet', size: 'md' });
  back.classList.add('prism-back');
  let found;
  try {
    found = await ctx.loadTargets();
  } catch (error) {
    return fill(
      body,
      h(
        'div',
        { class: 'prism-callout', 'data-tone': 'bad', role: 'alert' },
        icon('alert'),
        h('span', { text: error.message }),
      ),
      h(
        'div',
        { class: 'prism-form-actions' },
        back,
        button('Retry', () => mirageSource(ctx), { variant: 'primary' }),
      ),
    );
  }
  const allConnected = found.targets.length > 0 && found.targets.every((target) => target.connectionId);
  fill(
    body,
    allConnected
      ? h(
          'div',
          { class: 'prism-callout', 'data-tone': 'ok' },
          icon('check'),
          h('span', {
            text: 'Every running Mirage organization is already connected. Start another runtime, watch another folder or enter an address.',
          }),
        )
      : null,
    found.targets.length
      ? h(
          'ul',
          { class: 'prism-target-list' },
          ...found.targets.map((target) =>
            h(
              'li',
              { class: 'prism-target' },
              icon('database', { size: 20 }),
              h(
                'div',
                { class: 'prism-target-text' },
                h('strong', { text: targetTitle(target) }),
                h('span', {
                  class: 'prism-muted',
                  text: target.dataverse
                    ? `${target.dataverse.uniqueName ?? ''} · ${target.dataverse.origin}`
                    : 'Dataverse API is off',
                }),
              ),
              targetAction(ctx, target, dialog),
            ),
          ),
        )
      : h(
          'div',
          { class: 'prism-empty prism-empty-compact' },
          h('strong', { text: 'No Mirage runtime is running in a watched folder.' }),
          h('p', {
            class: 'prism-muted',
            text: 'Start one with paqvilo mirage dev or mirage start, or watch the folder you start it from.',
          }),
        ),
    h(
      'p',
      { class: 'prism-muted' },
      'Prism registers an app in standalone simulators and keeps its secret in memory. Linked simulators need an app registered in both runtimes.',
    ),
    h(
      'div',
      { class: 'prism-form-actions' },
      back,
      button('Watch a folder…', () => watchFolder(ctx), { variant: 'secondary', size: 'md', iconName: 'folder' }),
      button(
        'Enter an address',
        () => connectionForm(ctx, { mode: 'secret', draft: { kind: 'mirage', environment: 'local' } }),
        { variant: allConnected || !found.targets.length ? 'primary' : 'secondary', size: 'md' },
      ),
    ),
  );
}

/** What a found runtime offers: the connection it already has, Connect, or why it cannot connect. */
function targetAction(ctx, target, dialog) {
  if (target.connectionId)
    return h(
      'span',
      { class: 'prism-muted' },
      'Added as ',
      h('strong', {
        text: ctx.state.connections.find((item) => item.id === target.connectionId)?.name ?? 'a connection',
      }),
    );
  if (!target.dataverse) return badge('API off', 'warn');
  return button(
    'Connect',
    () => {
      dialog.close();
      return connectTarget(ctx, target);
    },
    { variant: 'primary', onError: ctx.failed },
  );
}

function stringSource(ctx) {
  const text = h('textarea', {
    rows: 4,
    required: true,
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-describedby': 'string-help',
    placeholder: 'AuthType=OAuth;Url=https://yourorg.crm.dynamics.com;ClientId=…',
  });
  const error = h('p', { class: 'prism-field-error', role: 'alert', hidden: true });
  const dialog = ctx.editor(
    'Import a connection string',
    h(
      'form',
      {
        class: 'prism-form',
        onsubmit: async (event) => {
          event.preventDefault();
          const submit = event.target.querySelector('button[type=submit]');
          if (submit.disabled) return;
          submit.disabled = true;
          try {
            const draft = await ctx.api('POST', '/api/prism/connections/parse', { connectionString: text.value });
            text.value = '';
            if (!dialog.active) return;
            const mode = draft.authenticationType === 'clientSecret' ? 'secret' : 'browser';
            await connectionForm(ctx, {
              mode,
              draft: {
                url: draft.organizationUrl,
                auth: { tenantId: draft.tenantId, clientId: draft.clientId, loginHint: draft.loginHint },
              },
              notice: draft.hasEmbeddedSecret
                ? 'The string contained a secret. Prism did not keep it: put it in an environment variable and enter that variable’s name below.'
                : null,
            });
          } catch (error_) {
            error.textContent = error_.message;
            error.hidden = false;
          } finally {
            submit.disabled = false;
          }
        },
      },
      h('label', {}, h('span', { text: 'Connection string' }), text),
      h('p', {
        id: 'string-help',
        class: 'prism-muted',
        text: 'Include the organization URL and application (client) ID. Client secret sign-in also needs a tenant ID. Prism never stores a password or secret from the string.',
      }),
      error,
      formActions('Read connection string', { back: () => newConnection(ctx) }),
    ),
    {
      onClose() {
        text.value = '';
      },
    },
  );
}

// Cancel closes whichever dialog the form is in, so a form can be built before its dialog exists.
function formActions(label, { back } = {}) {
  return h(
    'div',
    { class: 'prism-form-actions' },
    back
      ? h('button', {
          type: 'button',
          class: 'prism-button prism-button-quiet prism-button-md prism-back',
          onclick: back,
          text: '← Back',
        })
      : null,
    h('button', {
      type: 'button',
      class: 'prism-button prism-button-secondary prism-button-md',
      onclick: (event) => event.currentTarget.closest('dialog')?.close(),
      text: 'Cancel',
    }),
    h('button', { type: 'submit', class: 'prism-button prism-button-primary prism-button-md', text: label }),
  );
}

function field(label, control, { help, required = false } = {}) {
  const id = `field-${crypto.randomUUID()}`;
  control.id = id;
  if (help) control.setAttribute('aria-describedby', `${id}-help`);
  if (required) control.required = true;
  return h(
    'div',
    { class: 'prism-field' },
    h(
      'label',
      { for: id },
      label,
      required ? h('span', { class: 'prism-required', 'aria-hidden': 'true', text: ' *' }) : null,
    ),
    control,
    help ? h('p', { id: `${id}-help`, class: 'prism-field-help', text: help }) : null,
  );
}

function environmentPicker(selected, { local = true } = {}) {
  const group = h('div', { class: 'prism-environments', role: 'radiogroup', 'aria-label': 'Environment type' });
  for (const value of ENVIRONMENTS.filter((item) => local || item !== 'local')) {
    const input = h('input', {
      type: 'radio',
      name: 'environment',
      value,
      required: true,
      checked: value === selected,
    });
    group.append(
      h(
        'label',
        { class: `prism-environment-option prism-env-${value}` },
        input,
        h('span', { class: 'prism-env-dot', 'aria-hidden': 'true' }),
        h('span', { text: ENVIRONMENT_LABELS[value] }),
      ),
    );
  }
  return group;
}

const nameFromUrl = (value) => {
  try {
    const label = new URL(value).hostname.split('.')[0];
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : '';
  } catch {
    return '';
  }
};

async function connectionForm(ctx, { mode, draft = {}, existing = null, notice = null, selection = null }) {
  const auth = { ...existing?.auth, ...draft.auth };
  const kind = existing?.kind ?? draft.kind ?? 'dataverse';
  const managed = existing?.auth.type === 'mirage-application';
  const followsRuntime = Boolean(managed || selection || existing?.mirage?.adminUrl);
  const url = h('input', {
    type: 'url',
    readonly: followsRuntime,
    value: existing?.url ?? draft.url ?? '',
    placeholder: kind === 'mirage' ? 'http://127.0.0.1:5000' : 'https://yourorg.crm4.dynamics.com',
    autocomplete: 'off',
  });
  const name = h('input', { value: existing?.name ?? draft.name ?? '', maxlength: 80, autocomplete: 'off' });
  let nameTouched = Boolean(existing?.name ?? draft.name);
  name.addEventListener('input', () => (nameTouched = true));
  url.addEventListener('input', () => !nameTouched && (name.value = nameFromUrl(url.value)));
  if (!nameTouched && url.value) name.value = nameFromUrl(url.value);
  const environment = environmentPicker(
    existing?.environment ?? draft.environment ?? (kind === 'mirage' ? 'local' : null),
    { local: kind === 'mirage' },
  );
  const inputs = {
    ...authInputs(kind, mode, auth),
    browserSelect: mode === 'browser' ? browserChoices(ctx, auth.browser) : h('select', {}),
  };
  const progress = h('ol', { class: 'prism-progress', hidden: true, tabindex: -1, 'aria-live': 'polite' });
  const step = (text, tone = 'info') =>
    progress.append(
      h('li', { 'data-tone': tone }, icon(STEP_ICONS[tone] ?? 'refresh', { size: 14 }), h('span', { text })),
    );
  // Saves, then signs in when the connection needs it; every step shows in the progress list. A second attempt after a
  // failed sign-in changes the connection the first one saved.
  let savedId = existing?.id;
  const fixLater = h(
    'div',
    { class: 'prism-form-actions' },
    button('Close and fix later', () => dialog.close()),
  );
  async function save(type, body) {
    step(savedId ? 'Saving changes…' : 'Saving the connection…');
    let saved;
    if (savedId) saved = await ctx.api('PATCH', `/api/prism/connections/${savedId}`, body);
    else if (selection) saved = await ctx.api('POST', '/api/prism/mirage/connect', { ...selection, ...body });
    else saved = await ctx.api('POST', '/api/prism/connections', body);
    savedId = saved.id;
    if (!dialog.active) return ctx.render();
    ctx.defaultFirstConnection(saved.id);
    if (saved.health.state === 'ready') return finish(saved);
    if (type === 'browser') {
      step('Waiting for you to sign in in your browser…');
      return finish(await ctx.api('POST', `/api/prism/connections/${saved.id}/sign-in`, {}));
    }
    if (type === 'device-code') {
      void ctx.render();
      return deviceSignIn(ctx, saved);
    }
    return finish(saved);
  }
  const dialog = ctx.editor(
    formTitle(mode, kind, existing),
    h(
      'form',
      {
        class: 'prism-form',
        novalidate: true,
        onsubmit: async (event) => {
          event.preventDefault();
          const submit = event.target.querySelector('button[type=submit]');
          if (submit.disabled || !event.target.reportValidity()) return;
          const type = authTypeFor(mode, existing);
          const body = {
            name: name.value.trim(),
            url: url.value.trim(),
            environment: environment.querySelector('input:checked')?.value,
            kind,
            ...(type === 'mirage-application' ? {} : { auth: authBody(type, inputs, auth.authority) }),
          };
          if (followsRuntime) delete body.url;
          fill(progress);
          fixLater.remove();
          progress.hidden = false;
          submit.disabled = true;
          try {
            await save(type, body);
          } catch (error_) {
            step(error_.message, 'bad');
            if (dialog.active) progress.focus();
            if (savedId && !existing) await ctx.render();
          } finally {
            submit.disabled = false;
          }
        },
      },
      notice
        ? h('div', { class: 'prism-callout', 'data-tone': 'warn' }, icon('alert'), h('span', { text: notice }))
        : null,
      field(kind === 'mirage' ? 'Organization address' : 'Environment URL', url, {
        required: true,
        help: urlHelp(followsRuntime, kind),
      }),
      field('Name', name, { required: true, help: 'How the connection appears in Prism.' }),
      h(
        'fieldset',
        { class: 'prism-field' },
        h('legend', {}, 'Environment type', h('span', { class: 'prism-required', 'aria-hidden': 'true', text: ' *' })),
        environment,
        h('p', {
          class: 'prism-field-help',
          text: 'Production is marked red, and tools that change data ask before they open on it.',
        }),
      ),
      mode === 'secret' && !managed
        ? field('Secret environment variable', inputs.variable, {
            required: true,
            help: 'The name of a variable set in the shell that runs Prism. Prism never stores the secret.',
          })
        : null,
      managed ? null : advancedSettings(mode, inputs),
      progress,
      formActions(submitLabelFor(mode, existing), { back: existing ? null : () => newConnection(ctx) }),
    ),
    { wide: true },
  );
  async function finish(connection) {
    const ok = connection.health.state === 'ready';
    step(
      ok
        ? `Connected: WhoAmI answered for ${connection.name}.`
        : (connection.health.message ?? 'The connection was saved but did not connect yet.'),
      ok ? 'ok' : 'bad',
    );
    if (ok) {
      ctx.notify({ title: `${connection.name} is ready.`, type: 'success' });
      dialog.close();
    } else {
      progress.after(fixLater);
      if (dialog.active) progress.focus();
    }
    await ctx.render();
  }
  return dialog;
}

const FORM_TITLES = { browser: 'Dataverse with browser sign-in', device: 'Dataverse with a device code' };
const SUBMIT_LABELS = { browser: 'Save and sign in', device: 'Save and get a code', secret: 'Save and connect' };
const AUTH_FOR_MODE = { browser: 'browser', device: 'device-code', secret: 'client-secret' };

function formTitle(mode, kind, existing) {
  if (existing) return `Edit ${existing.name}`;
  if (mode !== 'secret') return FORM_TITLES[mode];
  return kind === 'mirage' ? 'Mirage by address' : 'App registration with a client secret';
}

const submitLabelFor = (mode, existing) => (existing ? 'Save changes' : SUBMIT_LABELS[mode]);

/** A connection Prism registered in Mirage keeps that sign-in when it is edited by address. */
const authTypeFor = (mode, existing) =>
  mode === 'secret' && existing?.auth.type === 'mirage-application' ? 'mirage-application' : AUTH_FOR_MODE[mode];

function urlHelp(managed, kind) {
  if (managed) return 'Prism follows this simulator when it restarts, so the address is kept up to date for you.';
  if (kind === 'mirage') return 'The Dataverse API address the simulator prints.';
  return 'The address you open the environment at in a browser, or copy it from the Power Platform admin center.';
}

/** The auth section sent to Prism; blank optional fields are left out. */
function authBody(type, { tenant, clientId, loginHint, browserSelect, variable, localAuthority }, authority) {
  const body = { type, tenantId: tenant.value.trim() || undefined, clientId: clientId.value.trim() || undefined };
  if (type === 'browser')
    Object.assign(body, {
      loginHint: loginHint.value.trim() || undefined,
      browser: JSON.parse(browserSelect.value || '{"browser":"default"}'),
    });
  if (type === 'client-secret') {
    body.secretEnvironmentVariable = variable.value.trim();
    const chosen = localAuthority ? localAuthority.value.trim() : authority;
    if (chosen) body.authority = chosen;
  }
  return body;
}

/** The browsers and profiles Refract can sign in with, the current choice selected. */
function browserChoices(ctx, current) {
  const select = h('select', {});
  // Keep the saved choice even while discovery runs, or when that profile is unavailable.
  const selected = current ?? { browser: 'default' };
  const saved = h('option', {
    value: JSON.stringify(selected),
    text:
      selected.browser === 'default'
        ? 'System browser'
        : [selected.browser, selected.profile].filter(Boolean).join(' · '),
  });
  select.append(saved);
  select.disabled = true;
  void ctx
    .api('GET', '/api/prism/browsers')
    .catch(() => [{ id: 'default', name: 'System browser', profiles: [] }])
    .then((browsers) => {
      const options = [];
      for (const item of browsers) {
        options.push(
          h('option', {
            value: JSON.stringify({ browser: item.id }),
            selected: selected.browser === item.id && !selected.profile,
            text: item.name,
          }),
        );
        for (const profile of item.profiles ?? [])
          options.push(
            h('option', {
              value: JSON.stringify({ browser: item.id, profile: profile.id }),
              selected: selected.browser === item.id && selected.profile === profile.id,
              text: `${item.name} · ${profile.name}`,
            }),
          );
      }
      if (!options.some((item) => item.selected)) {
        saved.textContent += ' (unavailable)';
        options.unshift(saved);
      }
      fill(select, options);
      select.disabled = false;
    });
  return select;
}

const STEP_ICONS = { ok: 'check', bad: 'x' };
const MODE_FOR_AUTH = { browser: 'browser', 'device-code': 'device' };

/** The sign-in fields, filled from the connection being edited or imported. */
function authInputs(kind, mode, auth) {
  return {
    localAuthority:
      kind === 'mirage' ? h('input', { type: 'url', value: auth.authority ?? '', autocomplete: 'off' }) : null,
    tenant: h('input', {
      value: auth.tenantId ?? '',
      placeholder: kind === 'mirage' ? '' : 'organizations',
      autocomplete: 'off',
    }),
    clientId: h('input', {
      value: auth.clientId ?? '',
      placeholder: mode === 'secret' ? '00000000-0000-0000-0000-000000000000' : 'XrmToolBox public client (default)',
      autocomplete: 'off',
    }),
    loginHint: h('input', {
      type: 'email',
      value: auth.loginHint ?? '',
      placeholder: 'you@contoso.com',
      autocomplete: 'off',
    }),
    variable: h('input', {
      value: auth.secretEnvironmentVariable ?? '',
      placeholder: 'DATAVERSE_CLIENT_SECRET',
      pattern: '[A-Za-z_][A-Za-z0-9_]*',
      autocomplete: 'off',
      spellcheck: 'false',
    }),
  };
}

/** The app registration (open for a client secret) or the optional sign-in settings (closed). */
function advancedSettings(mode, { tenant, clientId, loginHint, browserSelect, localAuthority }) {
  const secret = mode === 'secret';
  const browser = mode === 'browser';
  return h(
    'details',
    { class: 'prism-advanced', open: secret },
    h('summary', { text: secret ? 'App registration' : 'Advanced sign-in settings' }),
    h(
      'div',
      { class: 'prism-advanced-body' },
      field('Tenant', tenant, {
        help: secret ? 'Directory (tenant) id or domain.' : 'Leave empty for any work account (organizations).',
        required: secret,
      }),
      field('Application (client) id', clientId, { required: secret }),
      localAuthority
        ? field('Sign-in authority', localAuthority, {
            help: 'For linked runtimes, enter the sign-in server URL including the tenant ID. Otherwise leave it blank.',
          })
        : null,
      browser ? field('Account', loginHint, { help: 'Pre-fills the sign-in page.' }) : null,
      browser
        ? field('Browser', browserSelect, { help: 'The system browser, or a specific Edge or Chrome profile.' })
        : null,
    ),
  );
}

const modeOf = (connection) => MODE_FOR_AUTH[connection.auth.type] ?? 'secret';

function editConnection(ctx, connection) {
  return connectionForm(ctx, { mode: modeOf(connection), existing: connection });
}

// The Home page offers the same entry points.
export { newConnection, primaryAction };
