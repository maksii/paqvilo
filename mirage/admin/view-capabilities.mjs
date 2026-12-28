// `#capabilities` view module: the capability report and Solution inventory from the `/state` payload, and a
// preflight runner over GET /__sim/api/preflight (`requires` repeatable, `strict`, `scenario`). DOM-free at module scope;
// requests go through ctx.request with API-relative paths. The report never includes configured values.
import * as kit from './ui-kit.mjs';
import { HELP } from './help-content.mjs';
import { viewCommon } from './view-common.mjs';

const ID = 'capabilities';
const { e, value, list, fieldHelp, heading, panel, pending, failure, failed, reveal, renderCurrent } = viewCommon({
  id: ID,
  label: 'Capabilities & preflight',
  kit,
  help: HELP,
});
const LEVELS = ['inventory', 'contract', 'behaviour', 'native-qualified'];
const LEVEL_TIP =
  'inventory: listed from source only. contract: answers with the right shape from a fixture or mock. behaviour: this runtime runs the real logic. native-qualified: behaviour also compared with a real environment.';
// Same order as PREFLIGHT_STATUSES in mirage/lib/capability-report.mjs.
const STATUSES = ['missing', 'unsupported', 'placeholder', 'disabled', 'secret', 'satisfied'];
const STATUS_TONE = {
  satisfied: 'ok',
  missing: 'bad',
  unsupported: 'warn',
  placeholder: 'warn',
  disabled: 'neutral',
  secret: 'info',
};

const tokens = (text) =>
  String(text ?? '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

function runPreflight(ctx, button, { requires = [], strict = false, scenario = null }) {
  const d = (ctx.data[ID] ??= {});
  return pending(ctx, button, async () => {
    const query = new URLSearchParams();
    for (const item of requires) query.append('requires', item);
    if (strict) query.set('strict', 'true');
    if (scenario) query.set('scenario', scenario);
    const search = query.size ? `?${query}` : '';
    try {
      d.result = await ctx.request(`/preflight${search}`);
      d.ran = { requires, strict, scenario };
      d.preflightError = null;
      d.showOutside = false;
      for (const status of STATUSES)
        Object.assign(ctx.pager(`cap-result-${status}`), { page: 1, search: '', filters: {} });
    } catch (error) {
      d.preflightError = failure(error);
    }
    reveal(ctx, '#cap-preflight-result');
    renderCurrent(ctx);
  });
}

function requirementGroups(ctx, rows) {
  const byStatus = Map.groupBy(rows, (row) => row.status);
  return STATUSES.map((status) => {
    const items = byStatus.get(status) ?? [];
    if (!items.length) return '';
    const blocking = items.filter((row) => row.blocking).length;
    return kit.section({
      key: `${ID}:result:${status}`,
      title: `${status} (${items.length})`,
      summary: blocking ? `${blocking} blocking` : '',
      open: blocking > 0 || Boolean(ctx.open?.(`${ID}:result:${status}`)),
      body: list(
        ctx,
        `cap-result-${status}`,
        items,
        [
          { label: 'Requirement', render: (item) => `<code>${e(item.id)}</code>` },
          { label: 'Kind', render: (item) => e(item.kind ?? '') },
          { label: 'In scope', render: (item) => e(item.inScope ? 'yes' : 'no') },
          {
            label: 'Blocking',
            render: (item) => (item.blocking ? kit.badge('blocking', 'bad') : kit.badge('not blocking', 'neutral')),
          },
          { label: 'Message', render: (item) => e(item.message ?? item.reason ?? '') },
        ],
        'Nothing in this group.',
        `Preflight requirements: ${status}`,
      ),
    });
  }).join('');
}

function preflightErrorNotice(d) {
  if (!d.preflightError) return '';
  const previous = d.result ? ' The previous result is shown below.' : '';
  const notice = kit.notice(`Preflight could not run. ${failed(d.preflightError)}${previous}`, 'bad');
  return `<div role="alert">${notice}</div>`;
}

function preflightScope(ran) {
  const names = ran?.requires?.join(', ') || 'all requirements';
  if (ran?.scenario) return kit.notice(`Scenario ${ran.scenario} · strict check of ${names}.`, 'info');
  const label = ran?.strict ? 'Strict check' : 'Check';
  return kit.notice(`${label} of ${names}.`, 'info');
}

function results(ctx, d) {
  const error = preflightErrorNotice(d);
  if (!d.result)
    return error
      ? `<div id="cap-preflight-result">${error}</div>`
      : '<p class="ui-help">Run preflight to see which requirements are met and what blocks them.</p>';
  const summary = d.result.summary ?? {},
    rows = d.result.requirements ?? [];
  const relevant = rows.filter((row) => row.inScope !== false || row.blocking);
  const outside = rows.length - relevant.length;
  const tiles = kit.tiles([
    { label: 'Reported requirements', value: summary.total ?? rows.length },
    { label: 'Blocking', value: summary.blocking ?? 0, tone: summary.blocking ? 'bad' : 'ok' },
    ...STATUSES.filter((status) => summary[status]).map((status) => ({
      label: status,
      value: summary[status],
      tone: STATUS_TONE[status],
    })),
  ]);
  const noun = outside === 1 ? 'requirement' : 'requirements';
  const coverage = outside
    ? `<p><button type="button" class="ui-button ui-small" id="cap-preflight-outside" data-cap-outside aria-pressed="${Boolean(d.showOutside)}">Show ${outside} additional ${noun}</button></p>`
    : '';
  const empty = rows.length ? 'No requirement matched the requested scope.' : 'No requirements were reported.';
  const groups = requirementGroups(ctx, d.showOutside ? rows : relevant) || `<p class="ui-help">${empty}</p>`;
  return `<h3 id="cap-preflight-result">Preflight result</h3>${error}${preflightScope(d.ran)}${tiles}${coverage}${groups}`;
}

function preflightPanel(ctx, d, state) {
  const options = d.options ?? {};
  const form =
    `<form id="cap-preflight-form" class="ui-form" data-cap-preflight-form><div><label for="cap-requires">Requirements</label>` +
    `<input id="cap-requires" name="requires" type="text" value="${e(options.requires ?? '')}" spellcheck="false" aria-describedby="cap-requires-help">` +
    '<p class="ui-help" id="cap-requires-help">Enter IDs or patterns separated by commas or spaces, such as <code>cloud-flow:*</code>. Leave blank to check all requirements.</p></div>' +
    `<div><div class="ui-check"><input id="cap-strict" name="strict" type="checkbox"${options.strict ? ' checked' : ''} aria-describedby="cap-strict-help"><label for="cap-strict">Strict</label></div>` +
    '<p class="ui-help" id="cap-strict-help">Treat all unmet requirements as blocking when the list above is blank. Required services and unmet matches already block.</p></div>' +
    '<p><button type="submit" class="ui-button ui-primary ui-small">Run preflight</button></p></form>';
  const powerPages = value(ctx.capabilities)?.powerPages !== false;
  const scenarios = powerPages ? (state?.status?.scenarios ?? state?.scenarios ?? []) : [];
  const buttons = scenarios.length
    ? `<h3>Saved scenarios</h3><p class="ui-help">Scenarios have no separate requirement list. These actions run a strict check using the requirements above and label the result with the selected scenario.</p>${list(
        ctx,
        'cap-scenarios',
        scenarios,
        [
          { label: 'Scenario', render: (item) => `<code>${e(item.id)}</code>` },
          { label: 'Name', render: (item) => e(item.name ?? item.id) },
          {
            label: 'Preflight',
            render: (item) =>
              `<button type="button" class="ui-button ui-small" data-cap-scenario="${e(item.id)}" aria-label="Preflight this scenario: ${e(item.name ?? item.id)}">Preflight this scenario</button>`,
          },
        ],
        'No saved scenario.',
        'Saved scenarios',
      )}`
    : '';
  return `<div id="cap-preflight-controls" data-operation-scope="cap-preflight-controls">${form}${buttons}</div>${results(ctx, d)}`;
}

// Mobile offline session counts load only on demand.
function offlinePanel(ctx, offline) {
  if (value(ctx.capabilities)?.modelDriven === false) return '';
  const offlineButton = `<p><button type="button" class="ui-button ui-small" data-cap-offline>${offline ? 'Reload sessions' : 'Show sessions'}</button></p>`;
  let offlineContent;
  if (!offline) offlineContent = '<p class="ui-help">Sessions load on request.</p>';
  else if (!Array.isArray(offline)) offlineContent = kit.notice(failed(offline), 'warn');
  else
    offlineContent = list(
      ctx,
      'cap-offline',
      offline,
      [
        {
          label: 'Staff user',
          render: (item) => `<code>${e(item.kind === 'local-admin' ? 'local administrator' : item.principalId)}</code>`,
        },
        { label: 'App', render: (item) => `<code>${e(item.app)}</code>` },
        { label: 'Profile', render: (item) => e(item.profile ?? '—') },
        { label: 'Mode', render: (item) => kit.badge(item.mode, item.mode === 'offline' ? 'warn' : 'ok') },
        { label: 'Last sync', render: (item) => e(item.lastSync ?? 'never') },
        { label: 'Tables', render: (item) => e(item.tables) },
        { label: 'Pending', render: (item) => e(item.queue) },
        {
          label: 'Conflicts',
          render: (item) => (item.conflicts ? kit.badge(String(item.conflicts), 'bad') : '0'),
        },
        { label: 'Errors', render: (item) => (item.errors ? kit.badge(String(item.errors), 'bad') : '0') },
      ],
      'No staff session has used mobile offline.',
      'Mobile offline sessions',
    );
  let status = 'not loaded';
  if (Array.isArray(offline)) status = `${offline.filter((item) => item.mode === 'offline').length} offline`;
  else if (offline) status = 'unavailable';
  return panel(ctx, 'offline', 'Mobile offline sessions', status, offlineButton + offlineContent, Boolean(offline));
}

function preflightStatus(d) {
  if (d.preflightError) return 'check failed';
  return d.result ? `${d.result.summary?.blocking ?? 0} blocking` : 'not run';
}

export const view = {
  id: ID,
  label: 'Capabilities & preflight',
  icon: '✓',
  hosts: ['power-pages', 'standalone'],
  requires: ['/__sim/api/dashboard'], // cheap probe; preflight itself runs only on demand

  // The report and inventory come from ctx.state(); preflight runs only on request.
  async load(ctx) {
    ctx.data[ID] ??= {};
  },

  render(ctx) {
    const d = ctx.data[ID] ?? {},
      state = value(ctx.state) ?? {};
    const report = state.capabilityReport ?? state.status?.capabilityReport;
    const inventory = state.inventory ?? state.status?.inventory;
    const modules = (report?.modules ?? []).filter((item) => !d.level || item.level === d.level);
    const levelOptions = LEVELS.map(
      (level) => `<option value="${level}"${d.level === level ? ' selected' : ''}>${level}</option>`,
    ).join('');
    const levelFilter = `<p><label for="cap-level">Level</label> <select id="cap-level" data-cap-level aria-describedby="cap-level-help"><option value="">Every level</option>${levelOptions}</select> ${fieldHelp(ctx, 'cap-level', 'capabilities.report', 'level')}</p>`;
    const reportBody = report
      ? levelFilter +
        list(
          ctx,
          'cap-modules',
          modules,
          [
            { label: 'Capability', render: (item) => `<code>${e(item.name)}</code>` },
            { label: 'Kind', render: (item) => e(item.kind ?? '') },
            { label: 'Level', info: LEVEL_TIP, render: (item) => kit.levelBadge(item.level) },
            {
              label: 'Source',
              info: 'Where the record keeps its state or comes from, when it reports one (for example memory, a pack or a provider).',
              render: (item) => e(item.source ?? item.stateOwner ?? item.lifecycle ?? '—'),
            },
            {
              label: 'Operations',
              info: 'How many individual operations the record lists, each with its own level.',
              render: (item) => e(item.operations?.length ?? 0),
            },
          ],
          'No capability record matches.',
          'Capability records',
        )
      : kit.notice('This host sent no capability report in its state.', 'warn');
    const missing = report
      ? list(
          ctx,
          'cap-missing',
          report?.missing ?? [],
          [
            { label: 'Capability', render: (item) => `<code>${e(item.module)}</code>` },
            {
              label: 'Requires',
              info: 'The prerequisite no registered record provides, so this capability cannot reach behaviour level.',
              render: (item) => `<code>${e(item.requires)}</code>`,
            },
          ],
          'Every plain prerequisite is provided by a registered record.',
          'Missing prerequisites',
        )
      : kit.notice('This runtime did not report prerequisites.', 'warn');
    const unsupported = report
      ? list(
          ctx,
          'cap-unsupported',
          report?.unsupported ?? [],
          [
            { label: 'Capability', render: (item) => `<code>${e(item.id)}</code>` },
            { label: 'Level', info: LEVEL_TIP, render: (item) => kit.levelBadge(item.level) },
            { label: 'Reason', render: (item) => e(item.reason || 'No reason recorded') },
          ],
          'No capability is below behaviour.',
          'Unsupported capabilities',
        )
      : kit.notice('This runtime did not report capability levels.', 'warn');
    const components = Object.entries(inventory?.components ?? {}).map(([component, entry]) => ({
      component,
      ...entry,
    }));
    const inventoryBody = inventory
      ? `<p class="ui-help">${e(inventory.total ?? 0)} Solution components in the source inventory.</p>` +
        list(
          ctx,
          'cap-inventory',
          components,
          [
            { label: 'Component', render: (item) => `<code>${e(item.component)}</code>` },
            { label: 'Count', render: (item) => e(item.count ?? 0) },
            {
              label: 'Levels',
              render: (item) =>
                e(
                  Object.entries(item.levels ?? {})
                    .map(([level, count]) => `${level}: ${count}`)
                    .join(', '),
                ),
            },
          ],
          'The Solution sources contribute no component.',
          'Source inventory',
        )
      : kit.notice('This host sent no source inventory in its state.', 'info');
    return (
      heading(ctx) +
      panel(
        ctx,
        'report',
        'Capability report',
        report ? `${report.modules?.length ?? 0} records` : 'unavailable',
        reportBody,
        true,
      ) +
      panel(
        ctx,
        'missing',
        'Missing prerequisites',
        report ? `${report.missing?.length ?? 0}` : 'unavailable',
        missing,
      ) +
      panel(
        ctx,
        'unsupported',
        'Below behaviour level',
        report ? `${report.unsupported?.length ?? 0}` : 'unavailable',
        unsupported,
      ) +
      offlinePanel(ctx, d.offline) +
      panel(
        ctx,
        'inventory',
        'Source inventory',
        inventory ? `${inventory.total ?? 0} components` : 'unavailable',
        inventoryBody,
      ) +
      panel(
        ctx,
        'preflight',
        'Preflight',
        preflightStatus(d),
        preflightPanel(ctx, d, state),
        Boolean(d.result || d.preflightError),
      )
    );
  },

  handle(ctx, event) {
    const d = (ctx.data[ID] ??= {});
    const target = (selector) => event.target?.closest?.(selector);
    if (event.type === 'click' && target('[data-cap-outside]')) {
      d.showOutside = !d.showOutside;
      renderCurrent(ctx);
      return true;
    }
    if (event.type === 'change' && target('[data-cap-level]')) {
      d.level = target('[data-cap-level]').value;
      renderCurrent(ctx);
      return true;
    }
    const form = event.type === 'submit' ? target('[data-cap-preflight-form]') : null;
    if (form) {
      event.preventDefault();
      const fields = new FormData(form);
      const requires = fields.get('requires');
      d.options = { requires: typeof requires === 'string' ? requires : '', strict: fields.get('strict') === 'on' };
      return runPreflight(ctx, event.submitter ?? form.querySelector('[type=submit]'), {
        requires: tokens(d.options.requires),
        strict: d.options.strict,
      });
    }
    const sessions = event.type === 'click' ? target('[data-cap-offline]') : null;
    if (sessions)
      return pending(ctx, sessions, async () => {
        try {
          d.offline = (await ctx.request('/model-driven/offline')).items ?? [];
        } catch (error) {
          d.offline = failure(error);
        }
        renderCurrent(ctx);
      });
    const scenario = event.type === 'click' ? target('[data-cap-scenario]') : null;
    if (scenario) {
      const document = event.target.ownerDocument;
      d.options = {
        requires: document?.getElementById('cap-requires')?.value ?? d.options?.requires ?? '',
        strict: document?.getElementById('cap-strict')?.checked ?? d.options?.strict ?? false,
      };
      return runPreflight(ctx, scenario, {
        requires: tokens(d.options.requires),
        strict: true,
        scenario: scenario.dataset.capScenario,
      });
    }
    return false;
  },
};
