// Settings: what runs, where Prism keeps its state, how it looks, where it looks for Mirage, and diagnostics to copy.
import { h } from '../tools/dom.mjs';
import { button, icon } from '../tools/components.mjs';
import { pageHeading, section } from './common.mjs';

const row = (term, value, { copy = false, mono = false } = {}) =>
  h(
    'div',
    { class: 'prism-kv-row' },
    h('dt', { text: term }),
    h(
      'dd',
      { class: mono ? 'prism-mono' : null },
      h('span', { text: value }),
      copy
        ? button('', () => navigator.clipboard.writeText(value), {
            variant: 'quiet',
            iconName: 'file',
            'aria-label': `Copy ${term}`,
          })
        : null,
    ),
  );

export async function settingsView(ctx) {
  const status = ctx.state.status;
  const refract = status.refract;
  const runtime = refract.status ?? {};
  const found = await ctx.loadTargets().catch(() => ({ folders: [] }));
  const diagnostics = [
    `Prism ${status.version}`,
    `Refract ${runtime.runtime ?? ''} ${runtime.platform ?? ''}`,
    `XrmToolBox host ${runtime.stagedHostAbi?.referenceRelease ?? 'not staged'} (ABI matched: ${runtime.stagedHostAbi?.legacyConcreteClientMatched ?? false})`,
    `Refract build ${refract.root}`,
    `State ${status.state}`,
    `Connections ${ctx.state.connections.length}, tools installed ${ctx.state.installed.length}, open ${ctx.state.tabs.length}`,
  ].join('\n');
  const theme = ctx.theme.get();
  const segmented = h(
    'div',
    { class: 'prism-segmented', role: 'radiogroup', 'aria-label': 'Theme' },
    ...[
      ['auto', 'Match the system'],
      ['light', 'Light'],
      ['dark', 'Dark'],
    ].map(([value, label]) => {
      const option = h('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': String(theme === value),
        text: label,
      });
      option.addEventListener('click', () => {
        ctx.theme.set(value);
        for (const item of segmented.children) item.setAttribute('aria-checked', String(item === option));
      });
      return option;
    }),
  );
  const folder = h('input', { id: 'watch-folder', placeholder: 'Full path of a project folder' });
  return h(
    'div',
    { class: 'prism-page prism-page-narrow' },
    pageHeading(
      'Settings',
      'How Prism runs on this computer.',
      button(
        'Copy diagnostics',
        async () => {
          await navigator.clipboard.writeText(diagnostics);
          ctx.notify({ title: 'Diagnostics copied.', type: 'success' });
        },
        { iconName: 'file', onError: ctx.failed },
      ),
    ),
    section(
      'About',
      {},
      h(
        'dl',
        { class: 'prism-kv prism-card' },
        row('Prism', status.version),
        row('Refract', `${runtime.runtime ?? 'unknown'} on ${runtime.platform ?? 'unknown'}`),
        row(
          'XrmToolBox host',
          runtime.originalHostAvailable
            ? `${runtime.stagedHostAbi?.referenceRelease ?? 'staged'}`
            : 'Not staged: tools cannot open',
        ),
        row('State folder', status.state, { copy: true, mono: true }),
      ),
    ),
    section('Appearance', {}, h('div', { class: 'prism-card prism-setting' }, h('span', { text: 'Theme' }), segmented)),
    section(
      'Mirage discovery',
      { text: 'Prism looks for running Mirage runtimes in these folders every few seconds.' },
      h(
        'div',
        { class: 'prism-card' },
        h(
          'ul',
          { class: 'prism-folder-list' },
          ...found.folders.map((item) =>
            h(
              'li',
              {},
              icon('folder'),
              h('span', { class: 'prism-mono', text: item }),
              button(
                '',
                async () => {
                  await ctx.api('POST', '/api/prism/mirage/folders', { folder: item, remove: true });
                  return ctx.render();
                },
                {
                  variant: 'quiet',
                  iconName: 'x',
                  'aria-label': `Stop watching ${item}`,
                  onError: ctx.failed,
                },
              ),
            ),
          ),
        ),
        h(
          'form',
          {
            class: 'prism-inline-form',
            onsubmit: async (event) => {
              event.preventDefault();
              try {
                await ctx.api('POST', '/api/prism/mirage/folders', { folder: folder.value });
                await ctx.render();
              } catch (error) {
                ctx.failed(error);
              }
            },
          },
          h('label', { for: 'watch-folder', class: 'prism-sr-only', text: 'Folder to watch' }),
          folder,
          h('button', {
            type: 'submit',
            class: 'prism-button prism-button-secondary prism-button-sm',
            text: 'Watch folder',
          }),
        ),
        h('p', {
          class: 'prism-muted',
          text: 'Also watched: the folder Prism started in, folders passed with --mirage-dir and the folders of runtimes you connected.',
        }),
      ),
    ),
    h(
      'details',
      { class: 'prism-advanced prism-card' },
      h('summary', { text: 'Advanced' }),
      h(
        'dl',
        { class: 'prism-kv' },
        row('Refract build', refract.root, { copy: true, mono: true }),
        row('Renderer', refract.kit ? 'Served from the Refract build' : 'Missing: publish Refract with its wwwroot'),
        row('Host libraries match', runtime.stagedHostAbi?.legacyConcreteClientMatched ? 'Yes' : 'No'),
        row(
          'All tools fully verified',
          runtime.capabilities?.fullParityQualified ? 'Yes' : 'No: see each tool’s test report',
        ),
      ),
    ),
  );
}
