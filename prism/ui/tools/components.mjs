// Small UI components shared by Prism's shell and its portable tool views: icons, buttons, badges, status pills,
// menus and popovers. DOM only, text always set as text; no Node APIs, so PPTB packages ship this file too.
import { h } from './dom.mjs';

const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  home: 'M3 10.5 12 3l9 7.5M5 9.5V21h5v-6h4v6h5V9.5',
  tools: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 16.5h7M16.5 13v7',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4',
  window: 'M3 5h18v14H3zM3 9h18M7 5v4',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  alert: 'M12 8v5M12 16.5h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  x: 'M6 6l12 12M18 6 6 18',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  key: 'M14.5 9.5a4.5 4.5 0 1 1-1.3-3.2M13.2 6.3 21 14v4h-3v-2h-2v-2h-2l-1.5-1.5',
  plus: 'M12 5v14M5 12h14',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3',
  info: 'M12 16v-5M12 7.5h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  folder:
    'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
  down: 'M6 9l6 6 6-6',
  dot: 'M12 12.01h.01',
  help: 'M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  shield: 'M12 3 4 6v6c0 5 3.4 8.3 8 9 4.6-.7 8-4 8-9V6z',
  database:
    'M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3zM4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  star: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  copy: 'M9 9h10v11H9zM5 15V4h10',
  globe:
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z',
};

/** An inline SVG icon drawn with the current text colour. */
export function icon(name, { size = 16, label } = {}) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', 'prism-icon');
  svg.dataset.icon = name;
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.dot);
  svg.append(path);
  return svg;
}

/** Replaces a node's children, skipping null, false and undefined (DOM `replaceChildren` would print them). */
export function fill(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child != null && child !== false));
  return node;
}

/**
 * A button that disables itself while its handler runs. `variant` is primary, secondary, quiet or danger; a handler
 * error goes to `onError` unless it is a user's own cancellation (`code: 'declined'`).
 */
export function button(label, handler, { variant = 'secondary', size = 'sm', iconName, title, onError, ...rest } = {}) {
  const node = h(
    'button',
    {
      type: 'button',
      class: `prism-button prism-button-${variant} prism-button-${size}${label ? '' : ' prism-button-icon'}`,
      title: title ?? (label ? null : rest['aria-label']),
      ...rest,
    },
    iconName ? icon(iconName) : null,
    label ? h('span', { text: label }) : null,
  );
  node.addEventListener('click', async (event) => {
    if (node.getAttribute('aria-busy') === 'true') return;
    node.setAttribute('aria-busy', 'true');
    node.disabled = true;
    try {
      await handler?.(event);
    } catch (error) {
      if (error?.code !== 'declined') onError?.(error);
    } finally {
      node.removeAttribute('aria-busy');
      if (node.isConnected) node.disabled = false;
    }
  });
  return node;
}

/** A small label; `tone` is neutral, ok, warn, bad or info. */
export function writeBadge(featured, qualified, iconName) {
  if (featured?.writes) return badge('Changes data', 'warn', iconName);
  return qualified ? null : badge('May change data', 'warn', iconName);
}

export const badge = (text, tone = 'neutral', iconName = null) =>
  h(
    'span',
    { class: `prism-badge prism-tone-${tone}` },
    iconName ? icon(iconName, { size: 12 }) : null,
    h('span', { text }),
  );

const STATUS = Object.freeze({
  ready: { label: 'Connected', tone: 'ok', icon: 'check' },
  checking: { label: 'Checking…', tone: 'info', icon: 'refresh' },
  signin: { label: 'Sign-in required', tone: 'warn', icon: 'key' },
  offline: { label: 'Not running', tone: 'bad', icon: 'x' },
  unreachable: { label: 'Not reachable', tone: 'bad', icon: 'x' },
  error: { label: 'Needs attention', tone: 'bad', icon: 'alert' },
  unchecked: { label: 'Not checked yet', tone: 'neutral', icon: 'dot' },
});

/** "just now", "5 min ago", "3 h ago" or a date: how old an observation is. */
function relativeTime(iso, now = Date.now()) {
  const at = Date.parse(iso ?? '');
  if (!Number.isFinite(at)) return '';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(at).toLocaleDateString();
}

/** A connection status as icon and words, never colour alone, with the age of the observation. */
export function statusPill(health = {}, { withTime = true } = {}) {
  const status = STATUS[health.state] ?? STATUS.unchecked;
  const age = withTime && health.checkedAt && health.state !== 'checking' ? relativeTime(health.checkedAt) : '';
  return h(
    'span',
    { class: `prism-status prism-tone-${status.tone}`, title: health.message ?? status.label },
    icon(status.icon, { size: 14 }),
    h('span', { text: status.label }),
    age ? h('time', { class: 'prism-status-age', datetime: health.checkedAt, text: `· checked ${age}` }) : null,
  );
}

/** Keep elapsed times current even when the status and the last check have not changed. */
export function refreshStatusAges() {
  for (const node of document.querySelectorAll('time.prism-status-age')) {
    const text = `· checked ${relativeTime(node.dateTime)}`;
    if (node.textContent !== text) node.textContent = text;
  }
}

let openPopover = null;
/** Closes the open popover or menu, if any. */
export function closePopover() {
  openPopover?.close();
}

/**
 * Shows `content` in a popover anchored under `anchor`. Escape, an outside click or `close()` dismisses it and returns
 * focus to the anchor. Only one popover is open at a time.
 */
export function popover(anchor, content, { label = 'Details', align = 'start', className = '', onClose } = {}) {
  closePopover();
  const panel = h('div', { class: `prism-popover ${className}`, role: 'dialog', 'aria-label': label }, content);
  document.body.append(panel);
  const rect = anchor.getBoundingClientRect();
  const width = panel.offsetWidth;
  const left = align === 'end' ? rect.right - width : rect.left;
  panel.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
  const below = rect.bottom + 6;
  panel.style.top = `${below + panel.offsetHeight > window.innerHeight - 8 ? Math.max(8, rect.top - panel.offsetHeight - 6) : below}px`;
  anchor.setAttribute('aria-expanded', 'true');
  const onPointer = (event) => {
    if (!panel.contains(event.target) && !anchor.contains(event.target)) close(false);
  };
  const onKey = (event) => {
    if (event.key === 'Tab') {
      // The final Tab can move to browser chrome and leave relatedTarget null.
      setTimeout(() => {
        if (!panel.contains(document.activeElement)) close(false);
      });
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    }
  };
  function close(focus = panel.contains(document.activeElement)) {
    if (openPopover !== handle) return;
    openPopover = null;
    panel.remove();
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    if (focus) anchor.focus();
    onClose?.();
  }
  const onResize = () => close();
  const handle = { close, panel };
  openPopover = handle;
  panel.addEventListener('focusout', (event) => {
    if (event.relatedTarget && !panel.contains(event.relatedTarget) && !anchor.contains(event.relatedTarget))
      close(false);
  });
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  panel.querySelector('button:enabled, a, input:enabled, select:enabled, textarea:enabled, [tabindex]')?.focus();
  return handle;
}

/**
 * An overflow menu button ("⋯" by default). `items` are `{ label, run, danger, iconName, disabled }` or null
 * (skipped). Arrow keys move between items.
 */
export function menu(
  items,
  { label = 'More actions', text = null, iconName = 'more', variant = 'quiet', onError } = {},
) {
  const trigger = h(
    'button',
    {
      type: 'button',
      class: `prism-button prism-button-${variant} prism-button-sm${text ? '' : ' prism-button-icon'}`,
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'aria-label': label,
      title: label,
    },
    icon(iconName),
    text ? h('span', { text }) : null,
  );
  trigger.addEventListener('click', () => {
    if (trigger.getAttribute('aria-expanded') === 'true') return closePopover();
    const list = h('div', { class: 'prism-menu', role: 'menu', 'aria-label': label });
    for (const item of items.filter(Boolean)) {
      if (item === 'separator') {
        list.append(h('div', { class: 'prism-menu-separator', role: 'separator' }));
        continue;
      }
      const entry = h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          class: `prism-menu-item${item.danger ? ' prism-menu-danger' : ''}`,
          disabled: item.disabled,
        },
        item.iconName ? icon(item.iconName) : h('span', { class: 'prism-icon-space' }),
        h('span', { text: item.label }),
      );
      entry.addEventListener('click', async () => {
        closePopover();
        try {
          await item.run();
        } catch (error) {
          if (error?.code !== 'declined') onError?.(error);
        }
      });
      list.append(entry);
    }
    list.addEventListener('keydown', (event) => {
      const entries = [...list.querySelectorAll('[role=menuitem]:not([disabled])')];
      if (!entries.length) return;
      const index = entries.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') entries[(index + 1) % entries.length]?.focus();
      else if (event.key === 'ArrowUp') entries[(index - 1 + entries.length) % entries.length]?.focus();
      else return;
      event.preventDefault();
    });
    popover(trigger, list, { label, align: 'end', className: 'prism-popover-menu' });
  });
  return trigger;
}

/** An environment label with its colour: Local, Development, Test, UAT or Production. */
export const envChip = (environment, label) =>
  h(
    'span',
    { class: `prism-env prism-env-${environment}` },
    h('span', { class: 'prism-env-dot', 'aria-hidden': 'true' }),
    h('span', { text: label }),
  );
