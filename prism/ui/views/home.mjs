// Home: what the user can do now: the default connection and its status, runtimes waiting to be connected, the
// installed tools to open, and where to find more.
import { h } from '../tools/dom.mjs';
import { ENVIRONMENT_LABELS } from '../tools/connection-shape.mjs';
import { FEATURED_TOOLS, featuredTool, qualifiedTool } from '../tools/catalogue.mjs';
import { writeBadge, button, envChip, icon, statusPill } from '../tools/components.mjs';
import { folderName, pageHeading, section } from './common.mjs';
import { newConnection, primaryAction } from './connections.mjs';

export async function homeView(ctx) {
  const [connections, installed, found] = await Promise.all([
    ctx.loadConnections(),
    ctx.loadInstalled(),
    ctx.loadTargets().catch((error) => ({ targets: [], error })),
  ]);
  const active = ctx.activeConnection();
  const waiting = found.targets.filter((target) => target.dataverse && !target.connectionId);
  const attention = connections.filter((item) => ['error', 'signin', 'unreachable'].includes(item.health?.state));
  return h(
    'div',
    { class: 'prism-page' },
    pageHeading(
      installed.length ? 'Welcome back' : 'Get started',
      'Run original XrmToolBox tools against local Mirage organizations or online Dataverse environments.',
    ),
    h(
      'div',
      { class: 'prism-home-grid' },
      connectionCard(ctx, active, connections),
      setupCard(ctx, { connections, installed }),
    ),
    found.error
      ? h('p', { class: 'prism-callout', 'data-tone': 'bad', text: `Mirage discovery failed. ${found.error.message}` })
      : null,
    waiting.length
      ? h(
          'div',
          { class: 'prism-callout', 'data-tone': 'info' },
          icon('database'),
          h('span', {
            text: `${waiting.length} Mirage runtime${waiting.length === 1 ? ' is' : 's are'} running and not connected yet (${waiting.map((target) => target.site ?? folderName(target.stateFile?.split('.paqvilo')[0])).join(', ')}).`,
          }),
          h('a', { class: 'prism-link', href: '#connections', text: 'Connect' }),
        )
      : null,
    ...attention.map((item) =>
      h(
        'div',
        { class: 'prism-callout', 'data-tone': item.health?.state === 'signin' ? 'warn' : 'bad' },
        icon('alert'),
        h(
          'span',
          {},
          h('strong', { text: `${item.name}: ` }),
          item.health?.message ?? 'its last check did not succeed.',
        ),
        primaryAction(ctx, item, active?.id === item.id),
      ),
    ),
    installed.length
      ? section(
          'Your tools',
          {
            text: active ? `They open on ${active.name}.` : 'Prism asks which connection to use when you open one.',
            actions: [h('a', { class: 'prism-link', href: '#tools', text: 'Browse all tools' })],
          },
          h('div', { class: 'prism-tool-grid' }, ...installed.map((item) => installedCard(ctx, item))),
        )
      : section(
          'Start with a popular tool',
          { actions: [h('a', { class: 'prism-link', href: '#tools', text: 'Browse all tools' })] },
          h(
            'div',
            { class: 'prism-tool-grid prism-popular-grid' },
            ...FEATURED_TOOLS.slice(0, 4).map((tool) =>
              h(
                'a',
                { class: 'prism-tool-tile', href: `#tools/${tool.id}` },
                h('span', { class: 'prism-monogram', 'aria-hidden': 'true', text: monogram(tool.name) }),
                h(
                  'span',
                  {},
                  h('strong', { text: tool.name }),
                  h('span', { class: 'prism-muted', text: tool.summary }),
                ),
              ),
            ),
          ),
        ),
  );
}

const monogram = (name) =>
  name
    .split(/\s+/)
    .map((word) => word[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

function connectionCard(ctx, active, connections) {
  if (!connections.length)
    return h(
      'article',
      { class: 'prism-card prism-card-accent' },
      h('span', { class: 'prism-eyebrow', text: 'Step 1' }),
      h('h2', { text: 'Connect an organization' }),
      h('p', {
        class: 'prism-muted',
        text: 'Choose a local Mirage simulator or sign in to an online Dataverse environment.',
      }),
      h(
        'div',
        { class: 'prism-card-actions' },
        button('Connect local Mirage', () => newConnection(ctx, 'mirage'), { variant: 'primary' }),
        button('Add a Dataverse environment', () => newConnection(ctx, 'browser'), {}),
      ),
    );
  if (!active)
    return h(
      'article',
      { class: 'prism-card prism-card-accent' },
      h('span', { class: 'prism-eyebrow', text: 'Default connection' }),
      h('h2', { text: 'Choose where tools open' }),
      h('p', { class: 'prism-muted', text: 'Pick a default connection from the top bar or on the Connections page.' }),
      h(
        'div',
        { class: 'prism-card-actions' },
        h('a', {
          class: 'prism-button prism-button-primary prism-button-sm',
          href: '#connections',
          text: 'Open Connections',
        }),
      ),
    );
  return h(
    'article',
    { class: 'prism-card', 'data-environment': active.environment },
    h('span', { class: 'prism-eyebrow', text: 'Default connection' }),
    h('h2', {}, active.name, ' ', envChip(active.environment, ENVIRONMENT_LABELS[active.environment])),
    h('p', { class: 'prism-muted prism-mono', text: active.url }),
    h('div', {}, statusPill(active.health)),
    active.health?.message && active.health.state !== 'ready'
      ? h('p', { class: 'prism-muted', text: active.health.message })
      : null,
    h(
      'div',
      { class: 'prism-card-actions' },
      h('a', { class: 'prism-link', href: '#connections', text: 'Manage connections' }),
    ),
  );
}

function setupCard(ctx, { connections, installed }) {
  const steps = [
    {
      done: connections.some((item) => item.health?.state === 'ready'),
      text: 'Connect an organization',
      href: '#connections',
    },
    { done: installed.length > 0, text: 'Install a tool', href: '#tools' },
    {
      done: ctx.state.tabs.some((tab) => tab.controller?.ready),
      text: 'Open it in the workbench',
      href: '#workbench',
    },
  ];
  if (steps.every((item) => item.done))
    return h(
      'article',
      { class: 'prism-card' },
      h('span', { class: 'prism-eyebrow', text: 'Workbench' }),
      h('h2', { text: openTabsHeading(ctx.state.tabs.length) }),
      h('p', { class: 'prism-muted', text: 'Open tools keep running while you move around Prism.' }),
      h(
        'div',
        { class: 'prism-card-actions' },
        h('a', {
          class: 'prism-button prism-button-secondary prism-button-sm',
          href: '#workbench',
          text: 'Go to the workbench',
        }),
      ),
    );
  return h(
    'article',
    { class: 'prism-card' },
    h('span', { class: 'prism-eyebrow', text: 'Setup progress' }),
    h(
      'ol',
      { class: 'prism-steps' },
      ...steps.map((item, index) =>
        h(
          'li',
          { 'data-done': String(item.done) },
          h(
            'span',
            { class: 'prism-step-index', 'aria-hidden': 'true' },
            item.done ? icon('check', { size: 14 }) : String(index + 1),
          ),
          item.done ? h('span', { class: 'prism-sr-only', text: 'Complete' }) : null,
          h('a', { href: item.href, text: item.text }),
        ),
      ),
    ),
  );
}

function openTabsHeading(count) {
  if (!count) return 'Nothing open right now';
  return count === 1 ? '1 tool open' : `${count} tools open`;
}

function installedCard(ctx, item) {
  const tool = featuredTool(item.packageId);
  return h(
    'article',
    { class: 'prism-tool-tile' },
    h('span', { class: 'prism-monogram', 'aria-hidden': 'true', text: monogram(tool?.name ?? item.packageId) }),
    h(
      'span',
      { class: 'prism-tool-tile-text' },
      h('strong', { text: tool?.name ?? item.packageId }),
      h('span', { class: 'prism-muted', text: `v${item.version}` }),
      writeBadge(tool, qualifiedTool(item)),
    ),
    button('Open', () => ctx.openTool(item.packageId), {
      variant: 'primary',
      'aria-label': `Open ${tool?.name ?? item.packageId}`,
      onError: ctx.failed,
    }),
  );
}
