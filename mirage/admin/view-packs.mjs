// `#packs` view module: the registered data packs of this runtime from GET /__sim/api/packs, with matched
// status, exports, presets, persona catalogue counts, DATA ownership and PACK_EXPORT_* diagnostics, plus the data preset
// library with its Pack and Source columns, and the pack data of the kept state with its refresh. DOM-free at module
// scope; packs change in /_setup/.
import * as kit from './ui-kit.mjs';
import { HELP } from './help-content.mjs';
import { viewCommon } from './view-common.mjs';

const ID = 'packs';
const SETUP = '/_setup/#packs';
const { e, value, list, helpBlock, heading, panel, reveal, renderCurrent } = viewCommon({
  id: ID,
  label: 'Data packs',
  kit,
  help: HELP,
});
const count = (exports) => Object.values(exports ?? {}).reduce((total, item) => total + Number(item || 0), 0);
const matchedBadge = (pack) => {
  if (pack.matched === true) return kit.badge('matched', 'ok');
  if (pack.matched === false) return kit.badge('not matched', 'warn');
  return kit.badge('not evaluated', 'neutral');
};
const severityTone = (severity) => {
  if (severity === 'error') return 'bad';
  if (severity === 'warning') return 'warn';
  return 'info';
};

function detail(ctx, pack) {
  const catalog = pack.personaCatalog ?? {};
  const facts = kit.kv([
    ['Module', `<code>${e(pack.module ?? 'supplied object')}</code>`, { mono: true }],
    [
      'Registration',
      e(
        { project: 'Project configuration', explicit: 'Explicit configuration', api: 'Runtime API' }[
          pack.registration?.source
        ] ?? 'Unknown',
      ),
    ],
    ...(pack.description ? [['Description', e(pack.description)]] : []),
    ['Portal match', `${matchedBadge(pack)} ${e(pack.matchReason ?? '')}`],
    ['Personas', e(pack.personas ?? 0)],
    ['Configuration presets', e(pack.configurationPresets ?? 0)],
    [
      'Persona catalogue',
      e(
        `${catalog.groups ?? 0} groups · ${catalog.personas ?? 0} personas · ${catalog.contexts ?? 0} contexts · ${catalog.scenarios ?? 0} scenarios`,
      ),
    ],
  ]);
  const key = `packs-${pack.id}`;
  const exports = list(
    ctx,
    `${key}-exports`,
    Object.entries(pack.exports ?? {}).map(([name, total]) => ({ name, total })),
    [
      { label: 'Export', render: (item) => `<code>${e(item.name)}</code>` },
      { label: 'Count', render: (item) => e(item.total) },
    ],
    'The pack exports no recognized handler or provider.',
    `Exports of ${pack.id}`,
  );
  const presets = list(
    ctx,
    `${key}-presets`,
    pack.presets ?? [],
    [
      { label: 'Preset', render: (item) => `<code>${e(item.id)}</code>` },
      { label: 'Name', render: (item) => e(item.name ?? '') },
    ],
    'The pack contributes no data preset.',
    `Presets of ${pack.id}`,
  );
  const files = list(
    ctx,
    `${key}-data`,
    pack.dataFiles ?? [],
    [
      { label: 'DATA file', render: (item) => `<code>${e(item.file)}</code>` },
      { label: 'Tables', render: (item) => e((item.tables ?? []).join(', ') || '—') },
      {
        label: 'Write access',
        render: (item) => {
          if (!item.writable) return kit.badge('read-only', 'neutral');
          const tables = item.ownedTables?.length ? `<div class="ui-help">${e(item.ownedTables.join(', '))}</div>` : '';
          return kit.badge('writable', 'ok') + tables;
        },
      },
    ],
    'The pack owns no DATA file.',
    `DATA files of ${pack.id}`,
  );
  const diagnostics = list(
    ctx,
    `${key}-diagnostics`,
    pack.diagnostics ?? [],
    [
      { label: 'Code', render: (item) => `<code>${e(item.code ?? '')}</code>` },
      {
        label: 'Severity',
        render: (item) => kit.badge(item.severity ?? 'info', severityTone(item.severity)),
      },
      { label: 'Message', render: (item) => e(item.message ?? '') },
    ],
    'No export diagnostic.',
    `Diagnostics of ${pack.id}`,
  );
  return kit.section({
    key: `${ID}:detail:${pack.id}`,
    title: pack.name ?? pack.id,
    summary: pack.name && pack.name !== pack.id ? pack.id : '',
    open: true,
    help: helpBlock(ctx, `${ID}.diagnostics`),
    body:
      '<p><button type="button" class="ui-button ui-small" data-pack-details-close>Close details</button></p>' +
      `${facts}<h3>Exports</h3>${exports}<h3>Presets</h3>${presets}<h3>DATA ownership</h3>${files}<h3>Diagnostics</h3>${diagnostics}`,
  });
}

const RULES = 'rules';
const refreshButton = (target, label) =>
  `<button type="button" class="ui-button ui-small" data-pack-refresh="${e(target)}">${e(label)}</button>`;

function ruleSource(rules) {
  if (!rules) return '';
  const from = rules.pack ? ` of <code>${e(rules.pack)}</code>` : '';
  return `${e(rules.count)} rules of preset <code>${e(rules.preset)}</code>${from}. `;
}

// Startup datasets and preset rules in the state, and where the loaded packs differ from them (GET /datasets).
function keptState(ctx, kept) {
  if (!kept) return '';
  const { datasets = [], rules = null, drift = [] } = kept;
  const notices = drift.map((item) => `<div class="notice warning" role="status">${e(item.message)}</div>`).join('');
  const table = list(
    ctx,
    'packs-datasets',
    datasets,
    [
      { label: 'Dataset', render: (item) => `<code>${e(item.id)}</code>` },
      { label: 'Pack', render: (item) => (item.pack ? `<code>${e(item.pack)}</code>` : '—') },
      { label: 'Version', render: (item) => e(item.version ?? '—') },
      {
        label: 'State',
        info: 'changed: the loaded pack or the startup profile now defines this dataset differently.',
        render: (item) => (item.drift ? kit.badge('changed', 'warn') : kit.badge('current', 'ok')),
      },
      { label: 'Refresh', render: (item) => refreshButton('dataset:' + item.id, `Refresh ${item.id}`) },
    ],
    'No startup dataset is applied to this state.',
    'Applied datasets',
  );
  // A state of an earlier toolkit has no receipt; its open difference still offers the refresh.
  const differing = drift.some((item) => item.code === 'PACK_RULES_DRIFT');
  const ruleLine =
    rules || differing ? `<p>${ruleSource(rules)}${refreshButton(RULES, 'Refresh preset rules')}</p>` : '';
  const changed = drift.length ? ` · ${drift.length} to review` : '';
  return panel(
    ctx,
    'state',
    'Pack data in this state',
    `${datasets.length} datasets${changed}`,
    notices + table + ruleLine,
    drift.length > 0,
  );
}

function confirmRefresh(ctx, target) {
  const dataset = target === RULES ? null : target.slice('dataset:'.length);
  const name = dataset === null ? 'the preset rules' : `dataset ${dataset}`;
  ctx.askConfirmation(
    `Refresh ${name}?`,
    dataset === null
      ? 'The rules of the applied preset are replaced by those of the loaded pack. Your edits of these rules are lost; rules you added stay.'
      : 'The rows, rules, permissions and personas of this dataset are replaced by what the loaded pack provides. Your edits of them are lost; other data stays.',
    async () => {
      const path = dataset === null ? '/pack-rules/refresh' : `/datasets/${encodeURIComponent(dataset)}/refresh`;
      const { refreshed } = await ctx.request(path, { method: 'POST', body: '{}' });
      const kept = refreshed.keptRows?.length ?? 0;
      await ctx.reloadView();
      ctx.notify(
        `Refreshed ${name}.` + (kept ? ` ${kept} earlier row(s) stay because other data refers to them.` : ''),
      );
    },
    'Refresh',
  );
}

export const view = {
  id: ID,
  label: 'Data packs',
  icon: '▣',
  hosts: ['power-pages', 'standalone'],
  requires: ['/__sim/api/packs'],

  async load(ctx) {
    const d = (ctx.data[ID] ??= {});
    // The kept state is extra information: the packs still show when it cannot be read.
    [d.payload, d.kept] = await Promise.all([ctx.request('/packs'), ctx.request('/datasets').catch(() => null)]);
  },

  render(ctx) {
    const d = ctx.data[ID] ?? {},
      payload = d.payload ?? {},
      packs = payload.packs ?? [];
    const matchedCount = packs.some((item) => typeof item.matched === 'boolean')
      ? ` · ${packs.filter((item) => item.matched === true).length} matched`
      : '';
    const head = heading(ctx);
    const registered = list(
      ctx,
      'packs-registered',
      packs,
      [
        { label: 'Pack', render: (item) => `<code>${e(item.id)}</code>` },
        { label: 'Name', render: (item) => e(item.name === item.id ? '—' : (item.name ?? '—')) },
        {
          label: 'Matched',
          info: "matched: the pack's matches() said it applies to this portal, so it is in use. not matched: it is registered but contributes nothing here.",
          render: matchedBadge,
        },
        {
          label: 'Exports',
          info: 'How many handlers and providers the pack supplies (server logic, flows, plug-in models, storage and others). Details lists them.',
          render: (item) => e(count(item.exports)),
        },
        {
          label: 'Presets',
          info: 'Data presets the pack adds; apply them under Plugins & presets.',
          render: (item) => e(item.presets?.length ?? 0),
        },
        {
          label: 'DATA files',
          info: 'JSON files of business records the pack owns; record changes go to them when the simulation level writes DATA files.',
          render: (item) => e(item.dataFiles?.length ?? 0),
        },
        {
          label: 'Diagnostics',
          info: "Problems found in the pack's exports, such as an unknown export name.",
          render: (item) => e(item.diagnostics?.length ?? 0),
        },
        {
          label: 'Details',
          render: (item) =>
            `<button type="button" class="ui-button ui-small" data-pack-details="${e(item.id)}" aria-label="Details of pack ${e(item.id)}">Details</button>`,
        },
      ],
      `No data pack is registered. Write pack/<id>.mjs, register it under dataPacks in ${SETUP}, then restart.`,
      'Registered packs',
    );
    const failed = (payload.failed ?? []).length
      ? `<h3>Modules that failed to load</h3>${list(
          ctx,
          'packs-failed',
          payload.failed,
          [
            { label: 'Module', render: (item) => `<code>${e(item.module ?? '')}</code>` },
            { label: 'Error', render: (item) => e(item.error ?? '') },
          ],
          'Every registered module loaded.',
          'Pack modules that failed to load',
        )}`
      : '';
    const selected = packs.find((item) => item.id === d.selected);
    const canApply = value(ctx.capabilities)?.powerPages !== false;
    const library = list(
      ctx,
      'packs-library',
      payload.library ?? [],
      [
        { label: 'Preset', render: (item) => `<code>${e(item.id)}</code>` },
        { label: 'Name', render: (item) => e(item.name ?? '') },
        { label: 'Pack', render: (item) => (item.pack ? `<code>${e(item.pack)}</code>` : '—') },
        {
          label: 'Source',
          info: 'builtin: shipped with Paqvilo or a pack. stored: saved in this runtime.',
          render: (item) => kit.badge(item.source ?? 'unknown', item.source === 'stored' ? 'info' : 'neutral'),
        },
      ],
      'No data preset is available.',
      'Data presets',
    );
    return (
      head +
      panel(
        ctx,
        'registered',
        'Registered packs',
        `${packs.length} registered${matchedCount}`,
        registered + failed + (selected ? detail(ctx, selected) : ''),
        true,
      ) +
      keptState(ctx, d.kept) +
      panel(
        ctx,
        'presets',
        'Data presets',
        `${payload.library?.length ?? 0} presets`,
        (canApply && payload.library?.length
          ? '<p><a class="ui-button ui-small" href="#plugins?panel=preset-picker">Open preset picker</a></p>'
          : '') + library,
      ) +
      panel(
        ctx,
        'lifecycle',
        'Add or change a pack',
        '',
        `<p><a class="ui-button ui-small" href="${e(SETUP)}">Project setup: Data packs →</a></p>`,
      )
    );
  },

  handle(ctx, event) {
    if (event.type !== 'click') return false;
    const d = (ctx.data[ID] ??= {});
    const details = event.target?.closest?.('[data-pack-details]');
    if (details) {
      d.selected = details.dataset.packDetails;
      reveal(ctx, `[data-ui-section="${ID}:detail:${d.selected.replace(/["\\]/g, (match) => '\\' + match)}"]`);
      renderCurrent(ctx);
      return true;
    }
    const refresh = event.target?.closest?.('[data-pack-refresh]');
    if (refresh) {
      confirmRefresh(ctx, refresh.dataset.packRefresh);
      return true;
    }
    if (event.target?.closest?.('[data-pack-details-close]')) {
      reveal(ctx, `[data-pack-details="${CSS.escape(d.selected ?? '')}"]`);
      d.selected = null;
      renderCurrent(ctx);
      return true;
    }
    return false;
  },
};
