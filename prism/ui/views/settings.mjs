// Settings: what runs, where Prism keeps its state, how it looks, where it looks for Mirage, and diagnostics to copy.
import { h } from '../tools/dom.mjs';
import { button, icon } from '../tools/components.mjs';
import { pageHeading, section } from './common.mjs';

const row = (term, value, { copy, mono = false, onError } = {}) =>
  h(
    'div',
    { class: 'prism-kv-row' },
    h('dt', { text: term }),
    h(
      'dd',
      { class: mono ? 'prism-mono' : null },
      h('span', { text: value }),
      copy
        ? button('', () => copy(value, term), {
            variant: 'quiet',
            iconName: 'copy',
            onError,
            'aria-label': `Copy ${term}`,
          })
        : null,
    ),
  );

export async function settingsView(ctx) {
  const status = ctx.state.status;
  const refract = status.refract;
  const runtime = refract.status ?? {};
  const host = runtime.originalHostAvailable
    ? (runtime.stagedHostAbi?.referenceRelease ?? 'staged')
    : 'Not staged: tools cannot open';
  const copy = async (value, label) => {
    await navigator.clipboard.writeText(value);
    ctx.notify({ title: `${label} copied.`, type: 'success' });
  };
  const found = await ctx.loadTargets().catch((error) => ({ folders: [], error }));
  const diagnostics = () =>
    [
      `Prism ${status.version}`,
      `Refract ${runtime.runtime ?? ''} ${runtime.platform ?? ''}`,
      `XrmToolBox host ${host} (ABI matched: ${runtime.stagedHostAbi?.legacyConcreteClientMatched ?? false})`,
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
        tabindex: theme === value ? 0 : -1,
        text: label,
      });
      option.addEventListener('click', () => {
        ctx.theme.set(value);
        for (const item of segmented.children) {
          item.setAttribute('aria-checked', String(item === option));
          item.tabIndex = item === option ? 0 : -1;
        }
      });
      option.addEventListener('keydown', (event) => {
        const next = ['ArrowRight', 'ArrowDown'].includes(event.key);
        if (!next && !['ArrowLeft', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        const target = next
          ? (option.nextElementSibling ?? segmented.firstElementChild)
          : (option.previousElementSibling ?? segmented.lastElementChild);
        target.focus();
        target.click();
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
          await ctx.loadInstalled();
          await copy(diagnostics(), 'Diagnostics');
        },
        { iconName: 'copy', onError: ctx.failed },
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
        row('XrmToolBox host', host),
        row('State folder', status.state, { copy, mono: true, onError: ctx.failed }),
      ),
    ),
    section('Appearance', {}, h('div', { class: 'prism-card prism-setting' }, h('span', { text: 'Theme' }), segmented)),
    section(
      'Mirage discovery',
      { text: 'Prism looks for running Mirage runtimes in these folders every few seconds.' },
      h(
        'div',
        { class: 'prism-card' },
        found.error
          ? h('p', {
              class: 'prism-callout',
              'data-tone': 'bad',
              text: `Mirage discovery failed. ${found.error.message}`,
            })
          : null,
        h(
          'ul',
          { class: 'prism-folder-list' },
          ...found.folders.map((item) =>
            h(
              'li',
              {},
              icon('folder'),
              h('span', { class: 'prism-mono', text: item }),
              found.fixedFolders?.includes(item)
                ? h('span', { class: 'prism-muted', text: 'Automatic' })
                : button(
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
          text: 'Prism automatically watches its starting folder, folders passed with --mirage-dir and the folders of connected runtimes.',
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
        row('Refract build', refract.root, { copy, mono: true, onError: ctx.failed }),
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
