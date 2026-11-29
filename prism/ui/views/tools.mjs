// Tools: installed tools first, the ten featured tools at the versions tested with Refract, then the catalogue.
import { h } from '../tools/dom.mjs';
import { ENVIRONMENT_LABELS } from '../tools/connection-shape.mjs';
import { FEATURED_TOOLS, featuredTool } from '../tools/catalogue.mjs';
import { badge, button, closePopover, envChip, fill, icon, menu, popover, statusPill } from '../tools/components.mjs';
import { pageHeading, section } from './common.mjs';

const monogram = (name) =>
  name
    .split(/[\s.]+/)
    .filter(Boolean)
    .map((word) => word[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

export async function toolsView(ctx) {
  const installed = await ctx.loadInstalled();
  return h(
    'div',
    { class: 'prism-page' },
    pageHeading(
      'Tools',
      'Original XrmToolBox tools, run unchanged by Refract. The ten most downloaded are pinned to versions tested here.',
    ),
    installed.length
      ? section(
          'Installed',
          { text: `${installed.length} tool${installed.length === 1 ? '' : 's'} on this computer.` },
          h('ul', { class: 'prism-installed-list' }, ...installed.map((item) => installedRow(ctx, item))),
        )
      : null,
    section(
      'Featured',
      { text: 'The ten most downloaded tools in the XrmToolBox catalogue.' },
      h('div', { class: 'prism-featured-grid' }, ...FEATURED_TOOLS.map((tool) => featuredCard(ctx, tool))),
    ),
    catalogue(ctx),
  );
}

/** "Open" plus a choice of connection: the default one, or any other ready connection. */
function openButton(ctx, packageId) {
  const open = button('Open', () => ctx.openTool(packageId), {
    variant: 'primary',
    iconName: 'window',
    onError: ctx.failed,
  });
  const other = h(
    'button',
    {
      type: 'button',
      class: 'prism-button prism-button-primary prism-button-sm prism-button-icon prism-split-end',
      'aria-label': 'Open on another connection',
      title: 'Open on another connection',
      'aria-haspopup': 'dialog',
    },
    icon('down', { size: 14 }),
  );
  other.addEventListener('click', () =>
    popover(
      other,
      h(
        'div',
        { class: 'prism-popover-body' },
        h('strong', { text: 'Open on' }),
        ctx.state.connections.length
          ? h(
              'ul',
              { class: 'prism-connection-menu-list' },
              ...ctx.state.connections.map((item) =>
                h(
                  'li',
                  {},
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'prism-connection-option',
                      onclick: () => {
                        closePopover();
                        void ctx.openTool(packageId, { connection: item }).catch(ctx.failed);
                      },
                    },
                    envChip(item.environment, ENVIRONMENT_LABELS[item.environment]),
                    h('span', { class: 'prism-connection-option-name', text: item.name }),
                    statusPill(item.health, { withTime: false }),
                  ),
                ),
              ),
            )
          : h('p', { class: 'prism-muted', text: 'Add a connection first.' }),
      ),
      { label: 'Open on a connection', align: 'end', className: 'prism-popover-wide' },
    ),
  );
  return h('span', { class: 'prism-split' }, open, other);
}

function testedNote(tool, outdated) {
  if (!tool) return '';
  return outdated ? ` · tested version ${tool.version}` : ' · tested version';
}

const installedBadge = (installed, tool) =>
  badge(installed.version === tool.version ? 'Installed' : `Installed v${installed.version}`, 'ok', 'check');

function installedRow(ctx, item) {
  const tool = featuredTool(item.packageId);
  const outdated = tool && tool.version !== item.version;
  return h(
    'li',
    { class: 'prism-installed-row' },
    h('span', { class: 'prism-monogram', 'aria-hidden': 'true', text: monogram(tool?.name ?? item.packageId) }),
    h(
      'div',
      { class: 'prism-installed-text' },
      h('strong', { text: tool?.name ?? item.packageId }),
      h(
        'span',
        { class: 'prism-muted' },
        `v${item.version}`,
        testedNote(tool, outdated),
        item.approved ? ' · approved to run' : ' · asks for approval when opened',
      ),
    ),
    h(
      'div',
      { class: 'prism-row-actions' },
      tool?.writes ? badge('Changes data', 'warn') : null,
      openButton(ctx, item.packageId),
      menu(
        [
          outdated
            ? {
                label: `Switch to tested version ${tool.version}`,
                iconName: 'refresh',
                run: () => install(ctx, tool, { update: true }),
              }
            : null,
          tool
            ? {
                label: 'Test report',
                iconName: 'external',
                run: () => window.open(tool.evidenceUrl, '_blank', 'noopener,noreferrer'),
              }
            : null,
          {
            label: 'Show package digest',
            iconName: 'shield',
            run: () =>
              ctx.confirm({
                title: `${tool?.name ?? item.packageId} ${item.version}`,
                body: 'The SHA-256 of the package Refract downloaded and verified.',
                details: [
                  ['Package', item.packageId],
                  ['SHA-256', item.sha256],
                ],
                confirm: 'Close',
              }),
          },
          item.approved
            ? {
                label: 'Revoke approval',
                iconName: 'x',
                danger: true,
                run: async () => {
                  const accepted = await ctx.confirm({
                    title: `Revoke approval for ${tool?.name ?? item.packageId}?`,
                    body: 'Its open tabs close, and it asks for approval again the next time it opens.',
                    confirm: 'Revoke approval',
                    danger: true,
                  });
                  if (!accepted) return;
                  await ctx.rpc('refract/plugins/revoke', {
                    packageId: item.packageId,
                    version: item.version,
                    sha256: item.sha256,
                  });
                  ctx.closeTabsOf(item.packageId);
                  await ctx.render();
                },
              }
            : null,
        ],
        { label: `More for ${tool?.name ?? item.packageId}`, onError: ctx.failed },
      ),
    ),
  );
}

function featuredCard(ctx, tool) {
  const installed = ctx.installedPackage(tool.packageId);
  return h(
    'article',
    { class: 'prism-featured' },
    h(
      'header',
      { class: 'prism-featured-head' },
      h('span', { class: 'prism-monogram', 'aria-hidden': 'true', text: monogram(tool.name) }),
      h(
        'div',
        {},
        h('h3', { text: tool.name }),
        h('span', { class: 'prism-muted', text: `#${tool.rank} by downloads · v${tool.version} tested` }),
      ),
    ),
    h('p', { class: 'prism-featured-summary', title: tool.summary, text: tool.summary }),
    h(
      'div',
      { class: 'prism-featured-tags' },
      tool.writes ? badge('Changes data', 'warn') : badge('Read-only', 'ok'),
      tool.requiresLicense ? badge('Licence required', 'neutral', 'file') : null,
    ),
    h(
      'p',
      { class: 'prism-featured-note' },
      icon('info', { size: 14 }),
      h('span', {
        text: `Known gaps: ${tool.openCoverage.replace(/\.$/, '')}.`,
      }),
    ),
    h(
      'footer',
      { class: 'prism-featured-foot' },
      installed
        ? installedBadge(installed, tool)
        : button('Install', () => install(ctx, tool), { variant: 'secondary', iconName: 'plus', onError: ctx.failed }),
      h(
        'a',
        { class: 'prism-link', href: tool.evidenceUrl, target: '_blank', rel: 'noopener noreferrer' },
        'Test report ',
        icon('external', { size: 12 }),
      ),
    ),
  );
}

async function install(ctx, tool, { update = false } = {}) {
  let acceptLicense = false;
  if (tool.requiresLicense) {
    acceptLicense = await ctx.confirm({
      title: `${tool.name} has its own licence`,
      body: 'Installing it accepts the publisher’s licence for this package. Read it on the package page first.',
      details: [
        ['Package', `${tool.packageId} ${tool.version}`],
        ['Licence', `https://www.nuget.org/packages/${tool.packageId}/${tool.version}/License`],
      ],
      confirm: 'Accept and install',
    });
    if (!acceptLicense) return;
  }
  ctx.notify({
    title: `Installing ${tool.name} ${tool.version}…`,
    body: 'Refract downloads the published package and checks its digest.',
  });
  await ctx.rpc(update ? 'refract/plugins/update' : 'refract/plugins/install', {
    packageId: tool.packageId,
    version: tool.version,
    acceptLicense,
  });
  ctx.notify({ title: `${tool.name} ${tool.version} is installed.`, type: 'success' });
  await ctx.render();
}

function catalogue(ctx) {
  const results = h('ul', { class: 'prism-catalogue-list', 'aria-live': 'polite' });
  const query = h('input', {
    type: 'search',
    id: 'catalogue-query',
    placeholder: 'Name, author or purpose',
    autocomplete: 'off',
  });
  let request = 0;
  const search = async () => {
    const sequence = ++request;
    fill(results, h('li', { class: 'prism-muted', text: 'Searching the XrmToolBox catalogue…' }));
    try {
      const tools = await ctx.rpc('refract/store/list', { query: query.value.trim() || undefined });
      if (sequence !== request) return;
      fill(
        results,
        tools.length
          ? tools.slice(0, 50).map((tool) => catalogueRow(ctx, tool))
          : h('li', { class: 'prism-muted', text: 'No tool matches. Try a shorter word.' }),
        tools.length > 50
          ? h('li', { class: 'prism-muted', text: `Showing 50 of ${tools.length}. Narrow the search to see more.` })
          : null,
      );
    } catch (error) {
      if (sequence === request)
        fill(
          results,
          h(
            'li',
            { class: 'prism-callout', 'data-tone': 'bad' },
            icon('alert'),
            h('span', { text: `The catalogue did not answer: ${error.message}` }),
          ),
        );
    }
  };
  return section(
    'Catalogue',
    { text: 'Every tool published for XrmToolBox. Tools outside the featured ten have not been tested with Refract.' },
    h(
      'form',
      {
        class: 'prism-search',
        role: 'search',
        onsubmit: (event) => {
          event.preventDefault();
          void search();
        },
      },
      h('label', { for: 'catalogue-query', class: 'prism-sr-only', text: 'Search the catalogue' }),
      icon('search'),
      query,
      h('button', { class: 'prism-button prism-button-primary prism-button-md', type: 'submit', text: 'Search' }),
    ),
    results,
  );
}

function catalogueRow(ctx, tool) {
  const installed = ctx.installedPackage(tool.packageId);
  const featured = featuredTool(tool.packageId);
  return h(
    'li',
    { class: 'prism-installed-row' },
    h('span', { class: 'prism-monogram', 'aria-hidden': 'true', text: monogram(tool.name ?? tool.packageId) }),
    h(
      'div',
      { class: 'prism-installed-text' },
      h('strong', {}, tool.name, featured ? ' ' : null, featured ? badge('Featured', 'info') : null),
      h('span', { class: 'prism-muted', text: [`v${tool.version}`, tool.authors].filter(Boolean).join(' · ') }),
      tool.description ? h('span', { class: 'prism-catalogue-description', text: tool.description }) : null,
    ),
    h(
      'div',
      { class: 'prism-row-actions' },
      installed ? openButton(ctx, tool.packageId) : null,
      installButton(ctx, tool),
    ),
  );
}

/** Install or update, as Refract's catalogue says this tool allows; nothing when it is current. */
function installButton(ctx, tool) {
  if (!['install', 'update'].includes(tool.installAction)) return null;
  const update = tool.installAction === 'update';
  return button(
    update ? `Update to v${tool.version}` : 'Install',
    () => install(ctx, { ...tool, requiresLicense: tool.requiresLicenseAcceptance }, { update }),
    { onError: ctx.failed },
  );
}
