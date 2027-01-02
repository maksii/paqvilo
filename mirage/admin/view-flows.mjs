// `#flows` view module: cloud flow runs, waits and approvals, and the organization's background work. DOM-free at
// module scope; reads GET /__sim/api/flow-runs[/<id>], /flow-waits[?state=] and /dashboard (activity.jobs, asyncOperations,
// webhooks) through ctx.request (API-relative paths) and answers a wait with POST /__sim/api/flow-waits/<id>.
import { parseJson, stringifyJson } from './exact-json.mjs';
import * as kit from './ui-kit.mjs';
import { HELP } from './help-content.mjs';
import { viewCommon } from './view-common.mjs';

const ID = 'flows';
const { e, list, failure, failed, fieldHelp, heading, panel, pending, deepLink, reveal, renderCurrent } = viewCommon({
  id: ID,
  label: 'Flows & jobs',
  kit,
  help: HELP,
});
const STATUSES = ['Running', 'Waiting', 'Succeeded', 'Failed', 'Cancelled', 'TimedOut'];
const WAIT_FORM = 'flow-wait-form';
const normalizeProcessId = (id) =>
  String(id ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
/** The flow's name: the run's own, else the cloud flow of the same process in the operations, else its process id. */
function flowNameFor(ctx) {
  const operations = ctx.state?.()?.config?.operations;
  const names = new Map(
    (Array.isArray(operations) ? operations : [])
      .filter((item) => item.kind === 'cloud-flow')
      .map((item) => [normalizeProcessId(item.processId ?? item.id), item.name]),
  );
  return (run) => run.name ?? run.flowName ?? names.get(normalizeProcessId(run.processId)) ?? run.processId ?? 'Flow';
}
/** The run's flow-run step in Activity (#activity/<traceId>/<spanId>), or '' while the trace store has none. */
const activityHref = (run) =>
  run?.traceId ? `#activity/${[run.traceId, run.traceSpanId].filter(Boolean).map(encodeURIComponent).join('/')}` : '';
// In a table row the link names its run (aria-label); in the run details the heading already does.
const activityLink = (run, { row = false } = {}) => {
  if (!activityHref(run)) return '';
  const ariaLabel = row ? ` aria-label="Activity of run ${e(run.id)}"` : '';
  return `<a class="ui-button ui-small" href="${e(activityHref(run))}"${ariaLabel}>Activity →</a>`;
};
// The Monitor vocabulary: a run or action result is ok, error, running or cancelled, like an activity; the
// flow run status of the platform (Succeeded, TimedOut…) follows it in small text.
const RESULTS = {
  Succeeded: 'ok',
  Failed: 'error',
  TimedOut: 'error',
  Cancelled: 'cancelled',
  Running: 'running',
  Waiting: 'running',
  Skipped: 'cancelled',
};
const RESULT_TONES = { ok: 'ok', error: 'bad', running: 'info', cancelled: 'neutral' };
// The platform status follows the result only when it says more than the result does.
const DETAIL = { TimedOut: 'timed out', Waiting: 'waiting', Skipped: 'skipped' };
const result = (status) => {
  const value = RESULTS[status] ?? (status ? String(status).toLowerCase() : 'unknown');
  const detail = DETAIL[status] ? ` <span class="ui-help">${e(DETAIL[status])}</span>` : '';
  return `${kit.badge(value, RESULT_TONES[value] ?? 'neutral')}${detail}`;
};

// The action that failed a run: its path (with its turn inside a loop), and why.
const failedActionName = ({ action, iteration }) => `<code>${e(iteration ?? action)}</code>`;
function failedActionFacts(failed) {
  if (!failed) return [];
  const code = [failed.code, failed.statusCode].filter((value) => value != null).join(' · ');
  return [
    ['Failed action', `${failedActionName(failed)} ${result(failed.status)}`],
    ['Action error', [code ? `<code>${e(code)}</code>` : '', e(failed.message ?? '')].filter(Boolean).join(' ') || '—'],
  ];
}

const runFooter = '<p><button type="button" class="ui-button ui-small" data-flow-run-close>Close run</button></p>';
function runDetail(ctx, d, flowName) {
  if (!d.runId) return '';
  const run = d.run ?? {};
  if (!run.error && run.id !== d.runId) return `<p role="status" class="ui-help">Loading run ${e(d.runId)}…</p>`;
  if (run.error) {
    const notice = kit.notice(`Flow run could not be read: ${failed(run)}`, 'bad');
    return `<h3 id="flow-run-detail">Run ${e(d.runId)}</h3>${runFooter}${notice}`;
  }
  const journal = Object.entries(run.journal ?? {}).map(([action, entry]) => ({ action, ...entry }));
  const selected = journal.find((item) => item.action === d.action && !item.secure);
  const facts = kit.kv([
    ['Process', `<code>${e(run.processId ?? '—')}</code>`],
    ['Result', result(run.status)],
    ['Started', kit.time(run.starttime, { date: true })],
    ['Ended', kit.time(run.endtime, { date: true })],
    ['Trigger', e(run.triggertype ?? '—')],
    ['Correlation id', `<code>${e(run.correlationId ?? '—')}</code>`],
    ['Wait', e(run.wait ? `${run.wait.kind} ${run.wait.id}` : 'none')],
    ...(run.notResumable ? [['Cannot resume', e(run.notResumable)]] : []),
    ...(run.errorCode || run.errorMessage
      ? [
          ['Error code', `<code>${e(run.errorCode ?? '—')}</code>`],
          ['Error message', e(run.errorMessage ?? '—')],
        ]
      : []),
    ...failedActionFacts(run.failedAction),
  ]);
  const table = run.journalPruned
    ? kit.notice('The journal of this run was pruned: only the newest finished runs keep their journals.', 'info')
    : list(
        ctx,
        'flow-journal',
        journal,
        [
          { label: 'Action', render: (item) => `<code>${e(item.action)}</code>` },
          { label: 'Result', render: (item) => result(item.status) },
          { label: 'Attempts', render: (item) => e(item.attempts?.length ?? 1) },
          {
            label: 'Outputs',
            render: (item) => {
              if (item.secure) return kit.badge('Secure outputs hidden', 'neutral');
              if (item.outputs == null) return '—';
              return `<button type="button" class="ui-button ui-small" data-flow-action="${e(item.action)}" aria-label="Outputs of ${e(item.action)}">View outputs</button>`;
            },
          },
        ],
        'No action is journalled yet.',
        `Journal of run ${run.id}`,
      );
  const trace = run.traceId
    ? `<p>${activityLink(run)} <span class="ui-help">Every step of this run, with its log lines and findings.</span></p>`
    : '';
  return (
    `<h3 id="flow-run-detail">Run of ${e(flowName(run))} <code>${e(run.id ?? d.runId)}</code></h3>${runFooter}${facts}${trace}` +
    kit.section({
      key: `${ID}:journal`,
      title: 'Action journal',
      summary: `${journal.length} actions`,
      open: Boolean(ctx.open?.(`${ID}:journal`)),
      body: table,
    }) +
    (selected
      ? `<h4 id="flow-action-detail">Outputs of ${e(selected.action)}</h4><p><button type="button" class="ui-button ui-small" data-flow-action-close>Close outputs</button></p><pre class="ui-example" tabindex="0" aria-label="Action outputs">${e(JSON.stringify(selected.outputs, null, 2))}</pre>`
      : '')
  );
}

const DRAWER = 'flows-filters';
/** A result filter choice as the drawer and its chip name it: "ok · succeeded", "error · timed out". */
const resultLabel = (status) => `${RESULTS[status] ?? status} · ${DETAIL[status] ?? String(status).toLowerCase()}`;
const FILTER_LABELS = { processId: 'Process', status: 'Result' };
/** The runs filter form, shown in the Filters drawer. */
function runsFilters(ctx, d) {
  const filter = d.filter ?? {};
  const statusOptions = STATUSES.map(
    (status) =>
      `<option value="${status}"${filter.status === status ? ' selected' : ''}>${e(resultLabel(status))}</option>`,
  ).join('');
  return (
    `<form id="flow-runs-form" class="ui-form" data-flow-runs-form><div><label for="flow-process">Process id</label>` +
    `<input id="flow-process" name="processId" type="text" value="${e(filter.processId ?? '')}" aria-describedby="flow-process-help">${kit.fieldHelp('flow-process', 'The workflow id of the cloud flow; leave empty for every flow.')}</div>` +
    `<div><label for="flow-status">Result</label><select id="flow-status" name="status" aria-describedby="flow-status-help"><option value="">Any result</option>${statusOptions}</select>` +
    `${fieldHelp(ctx, 'flow-status', 'flows.runs', 'status')}</div>` +
    '<p><button type="submit" class="ui-button ui-primary ui-small">Apply filters</button></p></form>'
  );
}
/** The chrome of the page: run count, the Filters toggle with its count and the active filters as chips. */
function chrome(ctx, d) {
  const active = Object.entries(d.filter ?? {}).filter(([, value]) => value);
  return (
    heading(ctx, {
      // The runs table's search box sits in this toolbar row; Filters filter the runs on the runtime.
      actions: kit.tableSearch('flow-runs', ctx.pager('flow-runs').search),
      filters: { count: active.length, drawerId: DRAWER },
      chips: {
        items: active.map(([name, value]) => ({
          label: `${FILTER_LABELS[name] ?? name}: ${name === 'status' ? resultLabel(value) : value}`,
          attrs: { 'data-flow-unfilter': name },
        })),
        clear: { 'data-flow-unfilter': '*' },
      },
    }) + kit.filterDrawer({ id: DRAWER, title: 'Filter runs', body: runsFilters(ctx, d) })
  );
}
function runsPanel(ctx, d) {
  const flowName = flowNameFor(ctx);
  const detail = runDetail(ctx, d, flowName);
  if (!Array.isArray(d.runs))
    return (
      kit.notice(
        d.runs?.error ? `Flow runs could not be read: ${failed(d.runs)}` : 'This host did not report flow runs.',
        'warn',
      ) + detail
    );
  return (
    list(
      ctx,
      'flow-runs',
      d.runs,
      [
        {
          label: 'Flow',
          sortKey: 'flow',
          sortValue: flowName,
          render: (item) =>
            `<strong>${e(flowName(item))}</strong><div class="ui-help"><code>${e(item.id)}</code></div>`,
        },
        {
          label: 'Result',
          sortKey: 'status',
          render: (item) =>
            result(item.status) +
            (item.failedAction ? `<div class="ui-help">at ${failedActionName(item.failedAction)}</div>` : ''),
        },
        {
          label: 'Started',
          sortKey: 'starttime',
          info: kit.timeZoneNote(),
          render: (item) => kit.time(item.starttime, { date: true }),
        },
        { label: 'Ended', sortKey: 'endtime', render: (item) => kit.time(item.endtime, { date: true }) },
        { label: 'Trigger', render: (item) => e(item.triggertype ?? '—') },
        {
          label: 'Actions',
          className: 'ui-actions',
          render: (item) =>
            `<button type="button" class="ui-button ui-small" data-flow-run="${e(item.id)}" data-row-open aria-label="Details of run ${e(item.id)}">Details</button>${activityLink(item, { row: true })}`,
        },
      ],
      'No flow run matches. Runs appear when a cloud flow trigger fires.',
      'Flow runs',
      // The page's Filters drawer filters the runs (result, flow, time) and its toolbar row holds the search box.
      { filters: null, bar: false },
    ) + detail
  );
}

// The approval block of the wait (from GET /flow-waits); an approval without one answers as Approve or Reject.
const APPROVAL_DEFAULTS = { options: ['Approve', 'Reject'], awaiting: [], responses: [], requireAll: false };
const responseLine = (response) => {
  const comment = response.comments ? `, comment: ${e(response.comments)}` : '';
  return `<li>${e(response.responder ?? 'Unknown responder')} answers ${e(response.response)}${comment}.</li>`;
};
// Who has responded with what, and for a wait-for-all approval who is still awaited.
function responseSummary(approval) {
  const responded = approval.responses.length
    ? `<ul class="ui-help">${approval.responses.map(responseLine).join('')}</ul>`
    : '<p class="ui-help">Nobody has responded yet.</p>';
  const awaited =
    approval.requireAll && approval.awaiting.length
      ? `<p class="ui-help">Still awaited: ${e(approval.awaiting.join(', '))}.</p>`
      : '';
  return responded + awaited;
}
// The assignee select lists only the assignees still awaited; it is hidden when nobody is awaited.
function responderField(ctx, awaiting) {
  if (!awaiting.length) return '';
  const placeholder = awaiting.length > 1 ? '<option value="" selected>Choose who responds</option>' : '';
  const choices = awaiting
    .map((name) => `<option value="${e(name)}"${awaiting.length === 1 ? ' selected' : ''}>${e(name)}</option>`)
    .join('');
  return `<div><label for="flow-responder">Responder</label><select id="flow-responder" name="responder" required aria-describedby="flow-responder-help">${placeholder}${choices}</select>${fieldHelp(ctx, 'flow-responder', 'flows.waits', 'responder')}</div>`;
}
// One button per response option of the approval; the first option is the primary one.
const responseButtons = (options) =>
  options
    .map(
      (option, index) =>
        `<button type="submit" class="ui-button ${index === 0 ? 'ui-primary ' : ''}ui-small" name="outcome" value="${e(option)}">${e(option)}</button>`,
    )
    .join(' ');
const commentsField = (ctx) =>
  `<div><label for="flow-comments">Comments</label><textarea id="flow-comments" name="comments" rows="3" aria-describedby="flow-comments-help"></textarea>${fieldHelp(ctx, 'flow-comments', 'flows.waits', 'comments')}</div>`;
// A wait listed without its approval block answers as Approve or Reject, with the responder typed in.
const typedResponderBody = (ctx) =>
  `<div><label for="flow-responder">Responder</label><input id="flow-responder" name="responder" type="text" aria-describedby="flow-responder-help">${kit.fieldHelp('flow-responder', 'Who answers, for example reviewer@example.test.')}</div>` +
  commentsField(ctx) +
  `<p>${responseButtons(APPROVAL_DEFAULTS.options)}</p>`;
function approvalBody(ctx, wait) {
  if (!wait.approval) return typedResponderBody(ctx);
  const approval = { ...APPROVAL_DEFAULTS, ...wait.approval };
  return (
    responseSummary(approval) +
    responderField(ctx, approval.awaiting) +
    commentsField(ctx) +
    `<p>${responseButtons(approval.options)}</p>`
  );
}

function answerForm(ctx, d) {
  const wait = Array.isArray(d.waits) ? d.waits.find((item) => item.id === d.answer) : null;
  if (!wait) return '';
  const approval = wait.kind === 'approval';
  const title = wait.approval?.title || `Answer ${wait.kind}`;
  const body = approval
    ? approvalBody(ctx, wait)
    : '<div><label for="flow-outputs">Outputs (JSON)</label><textarea id="flow-outputs" name="outputs" rows="4" spellcheck="false" aria-describedby="flow-outputs-help">{}</textarea>' +
      '<p class="ui-help" id="flow-outputs-help">Enter a JSON object to return to the run. Use <code>{}</code> to resume without outputs.</p></div>' +
      '<p><button type="submit" class="ui-button ui-primary ui-small">Resume run</button></p>';
  return (
    `<form id="${WAIT_FORM}" class="ui-form" data-flow-wait-form="${e(wait.id)}"><h3 id="flow-wait-detail">${e(title)} <code>${e(wait.id)}</code></h3>` +
    `<p class="ui-help">${approval ? 'Respond as an assignee. The run resumes after the required response is recorded.' : 'Resume the run from this wait.'} Run: <a href="#flows?run=${encodeURIComponent(wait.runId)}">${e(wait.runId)}</a>.</p>${body}` +
    '<p><button type="button" class="ui-button ui-small" data-flow-answer-cancel>Cancel</button></p></form>'
  );
}

function waitsPanel(ctx, d) {
  const filter = `<p><label for="flow-wait-state">Show</label> <select id="flow-wait-state" data-flow-wait-state aria-describedby="flow-wait-state-help">${[
    ['', 'All waits'],
    ['pending', 'Pending'],
    ['overdue', 'Overdue'],
  ]
    .map(
      ([option, label]) =>
        `<option value="${option}"${(d.waitState ?? '') === option ? ' selected' : ''}>${label}</option>`,
    )
    .join('')}</select> ${fieldHelp(ctx, 'flow-wait-state', 'flows.waits', 'state')}</p>`;
  if (!Array.isArray(d.waits)) {
    const message = d.waits?.error
      ? `Flow waits could not be read: ${failed(d.waits)}`
      : 'This host did not report flow waits.';
    return `${filter}${kit.notice(message, 'warn')}`;
  }
  return (
    '<div id="flow-waits-tools" data-operation-scope="flow-waits-tools">' +
    filter +
    list(
      ctx,
      'flow-waits',
      d.waits,
      [
        { label: 'Wait', render: (item) => `<code>${e(item.id)}</code>` },
        { label: 'Kind', render: (item) => e(item.kind) },
        {
          label: 'Run',
          render: (item) => `<a href="#flows?run=${encodeURIComponent(item.runId)}"><code>${e(item.runId)}</code></a>`,
        },
        { label: 'Until / timeout', render: (item) => kit.time(item.until ?? item.timeoutAt, { date: true }) },
        {
          label: 'Assigned to',
          render: (item) => e(Array.isArray(item.assignedTo) ? item.assignedTo.join(', ') : (item.assignedTo ?? '—')),
        },
        {
          label: 'State',
          render: (item) => (item.overdue ? kit.badge('overdue', 'warn') : kit.badge('pending', 'info')),
        },
        {
          label: 'Answer',
          render: (item) =>
            `<button type="button" class="ui-button ui-small" data-flow-answer="${e(item.id)}" aria-label="Answer wait ${e(item.id)}">Answer</button>`,
        },
      ],
      d.waitState ? 'No waits match this filter.' : 'No run is waiting.',
      'Flow waits',
    ) +
    answerForm(ctx, d) +
    '</div>'
  );
}

function backgroundPanel(ctx, d) {
  const activity = d.dashboard?.activity ?? {},
    jobs = activity.jobs ?? {};
  const node = (d.dashboard?.nodes ?? []).find((item) => item.id === 'org:jobs');
  const scheduler = node?.detail?.scheduler;
  const tiles = kit.tiles([
    { label: 'Pending jobs', value: jobs.pending ?? 0 },
    { label: 'Scheduled', value: jobs.scheduled ?? 0 },
    { label: 'Running', value: jobs.running ?? 0 },
    { label: 'Job errors', value: jobs.failures ?? 0, tone: jobs.failures ? 'bad' : 'neutral' },
    { label: 'Poisoned async rows', value: jobs.poisoned ?? 0, tone: jobs.poisoned ? 'warn' : 'neutral' },
  ]);
  const schedulerFacts = scheduler
    ? kit.kv([
        ['Clock', e(scheduler.manual ? 'manual' : 'automatic')],
        ['Closed', e(scheduler.closed ? 'yes' : 'no')],
        ['Executed', e(scheduler.executed ?? 0)],
        ['Faults', e(scheduler.faults ?? 0)],
        ['Failures', e(scheduler.failures ?? 0)],
      ])
    : '<p class="ui-help">This runtime reports no scheduler status.</p>';
  const errors = list(
    ctx,
    'flow-job-errors',
    node?.detail?.recentErrors ?? [],
    [
      { label: 'Kind', render: (item) => e(item.kind ?? '') },
      { label: 'Code', render: (item) => `<code>${e(item.code ?? '')}</code>` },
    ],
    'No durable job error is recorded.',
    'Recent job errors',
  );
  const states = list(
    ctx,
    'flow-async',
    Object.entries(activity.asyncOperations?.byState ?? {}).map(([state, count]) => ({ state, count })),
    [
      { label: 'State', render: (item) => e(item.state) },
      { label: 'Async operations', render: (item) => e(item.count) },
    ],
    'No asyncoperation row exists.',
    'Async operations by state',
  );
  return `${tiles}<h3>Scheduler</h3>${schedulerFacts}<h3>Recent job errors</h3>${errors}<h3>Async operations</h3>${states}`;
}

function webhooksPanel(ctx, d) {
  const counters = d.dashboard?.activity?.webhooks ?? {};
  const endpoints = (d.dashboard?.nodes ?? []).find((item) => item.id === 'org:plugins')?.detail?.webhooks ?? [];
  return (
    kit.tiles([
      { label: 'Delivered', value: counters.delivered ?? 0, tone: 'ok' },
      { label: 'Failed', value: counters.failed ?? 0, tone: counters.failed ? 'bad' : 'neutral' },
      { label: 'Not contacted', value: counters.notContacted ?? 0, tone: counters.notContacted ? 'warn' : 'neutral' },
    ]) +
    kit.notice(
      'Only endpoints on this computer can receive webhook deliveries. Non-local endpoints are skipped. The totals show what happened when steps ran.',
      'info',
    ) +
    list(
      ctx,
      'flow-webhooks',
      endpoints,
      [
        { label: 'Endpoint', render: (item) => e(item.name ?? '—') },
        { label: 'Host', render: (item) => `<code>${e(item.host ?? '—')}</code>` },
        {
          label: 'Delivery policy',
          render: (item) =>
            item.loopback ? kit.badge('Local delivery allowed', 'ok') : kit.badge('Skipped: non-local', 'warn'),
        },
      ],
      'No webhook endpoints are registered.',
      'Webhook endpoints',
    )
  );
}

function flowWaitOutcome(result) {
  return result.outcome ? ` (${result.outcome})` : '';
}

function invalidWaitOutputs(ctx, form, message) {
  const outputs = form.elements?.namedItem('outputs');
  if (outputs) {
    outputs.setCustomValidity(message);
    outputs.reportValidity();
  } else ctx.notify(message, true);
  return true;
}

function submitFlowWait(ctx, event, d, form) {
  event.preventDefault();
  const id = form.dataset.flowWaitForm,
    wait = (Array.isArray(d.waits) ? d.waits : []).find((item) => item.id === id);
  const fields = new FormData(form),
    button = event.submitter ?? form.querySelector('[type=submit]');
  let body;
  if (wait?.kind === 'approval')
    body = {
      outcome: event.submitter?.value ?? 'Approve',
      responder: String(fields.get('responder') ?? '').trim() || undefined, // NOSONAR: stringification is intentional here
      comments: String(fields.get('comments') ?? '').trim() || undefined, // NOSONAR: stringification is intentional here
    };
  else {
    try {
      body = { outputs: parseJson(String(fields.get('outputs') || '{}')) }; // NOSONAR: stringification is intentional here
    } catch {
      return invalidWaitOutputs(ctx, form, 'Enter valid JSON, such as {}.');
    }
    if (!body.outputs || typeof body.outputs !== 'object' || Array.isArray(body.outputs))
      return invalidWaitOutputs(ctx, form, 'Enter a JSON object, such as {}.');
  }
  return pending(ctx, button, async () => {
    const result = await ctx.request(`/flow-waits/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: stringifyJson(body),
    });
    d.answer = null;
    ctx.forgetDraft?.(WAIT_FORM);
    reveal(ctx, '[data-ui-section="flows:waits"] > summary');
    if (result.scheduled === false) ctx.notify(`Run ${result.runId} keeps waiting: the approval is still pending.`);
    else ctx.notify(`Run ${result.runId} is scheduled to resume${flowWaitOutcome(result)}.`);
    await (ctx.reloadView ?? ctx.refresh)();
  });
}

function fetchRun(ctx, d, id) {
  return ctx
    .request(`/flow-runs/${encodeURIComponent(id)}`)
    .catch(failure)
    .then((run) => {
      if (d.runId === id) d.run = run;
    });
}

function selectWait(ctx, d, id) {
  if (d.answer !== id) ctx.forgetDraft?.(WAIT_FORM);
  d.answer = id;
}

function replaceRunAddress(d, document, id) {
  const window = document?.defaultView;
  if (!window) return;
  const url = new URL(window.location.href);
  const [view, search] = url.hash.slice(1).split('?');
  if (view !== ID) return;
  const params = new URLSearchParams(search);
  if (id) params.set('run', id);
  else params.delete('run');
  url.hash = params.size ? `${ID}?${params}` : ID;
  window.history.replaceState(window.history.state, '', url);
  d.linkedRun = id;
}

function handleFlowDetails(ctx, d, target) {
  const action = target('[data-flow-action]');
  if (action) {
    d.action = action.dataset.flowAction;
    reveal(ctx, '#flow-action-detail');
  } else if (target('[data-flow-action-close]')) {
    reveal(ctx, `[data-flow-action="${CSS.escape(d.action ?? '')}"]`);
    d.action = null;
  } else return false;
  renderCurrent(ctx);
  return true;
}

function handleFlowClick(ctx, d, target) {
  if (handleFlowDetails(ctx, d, target)) return true;
  const unfilter = target('[data-flow-unfilter]');
  if (unfilter) {
    const name = unfilter.dataset.flowUnfilter;
    d.filter = name === '*' ? {} : { ...d.filter, [name]: '' };
    ctx.forgetDraft?.('flow-runs-form');
    ctx.pager('flow-runs').page = 1;
    void ctx.reloadView();
    return true;
  }
  const run = target('[data-flow-run]'),
    answer = target('[data-flow-answer]');
  if (run) {
    const id = run.dataset.flowRun;
    d.action = null;
    d.runId = id;
    replaceRunAddress(d, run.ownerDocument, id);
    return pending(ctx, run, async () => {
      await fetchRun(ctx, d, id);
      if (d.runId === id) reveal(ctx, '#flow-run-detail');
      renderCurrent(ctx);
    });
  }
  const closeRun = target('[data-flow-run-close]');
  if (closeRun) {
    const button = `[data-flow-run="${CSS.escape(d.runId ?? '')}"]`;
    reveal(ctx, closeRun.ownerDocument.querySelector(button) ? button : '[data-ui-section="flows:runs"]');
    d.runId = null;
    d.run = null;
    d.action = null;
    replaceRunAddress(d, closeRun.ownerDocument, null);
    renderCurrent(ctx);
    return true;
  }
  if (answer) {
    selectWait(ctx, d, answer.dataset.flowAnswer);
    reveal(ctx, '#flow-wait-detail');
    renderCurrent(ctx);
    return true;
  }
  if (target('[data-flow-answer-cancel]')) {
    reveal(ctx, `[data-flow-answer="${CSS.escape(d.answer ?? '')}"]`);
    selectWait(ctx, d, null);
    renderCurrent(ctx);
    return true;
  }
  return false;
}

export const view = {
  id: ID,
  label: 'Flows & jobs',
  icon: '⟲',
  hosts: ['power-pages', 'standalone'],
  requires: ['/__sim/api/flow-runs'],

  async load(ctx) {
    const d = (ctx.data[ID] ??= {});
    const linked = deepLink('run');
    const linkedChanged = linked !== (d.linkedRun ?? null);
    if (linkedChanged) {
      d.linkedRun = d.runId = linked;
      d.run = d.action = null;
    }
    const runQuery = new URLSearchParams(Object.entries(d.filter ?? {}).filter(([, item]) => item));
    const runSuffix = runQuery.size ? `?${runQuery}` : '';
    const waitSuffix = d.waitState ? `?state=${encodeURIComponent(d.waitState)}` : '';
    const [runs, waits, dashboard] = await Promise.all([
      ctx.request(`/flow-runs${runSuffix}`).catch(failure),
      ctx.request(`/flow-waits${waitSuffix}`).catch(failure),
      ctx.request('/dashboard').catch(failure),
      d.runId ? fetchRun(ctx, d, d.runId) : null,
    ]);
    Object.assign(d, { runs, waits, dashboard });
    if (Array.isArray(waits) && d.answer && !waits.some((item) => item.id === d.answer)) {
      if (!ctx.view || ctx.view() === ID) ctx.forgetDraft?.(WAIT_FORM);
      d.answer = null;
    }
    if (linkedChanged && linked === d.runId && linked) reveal(ctx, '#flow-run-detail');
  },

  render(ctx) {
    const d = ctx.data[ID] ?? {};
    const dashboardNote = d.dashboard?.error
      ? kit.notice(`The dashboard feed could not be read: ${failed(d.dashboard)}`, 'warn')
      : '';
    const waiting = Array.isArray(d.waits) ? d.waits.length : 0;
    // The runs table starts right under the toolbar; the other parts of the page are cards below it.
    return (
      chrome(ctx, d) +
      dashboardNote +
      `<section class="ui-card" data-ui-section="flows:runs" aria-label="Flow runs">${runsPanel(ctx, d)}</section>` +
      panel(
        ctx,
        'waits',
        'Waits & approvals',
        Array.isArray(d.waits) ? `${waiting} waiting` : 'unavailable',
        waitsPanel(ctx, d),
        Boolean(d.answer),
      ) +
      panel(
        ctx,
        'background',
        'Background work',
        dashboardNote ? 'unavailable' : `${d.dashboard?.activity?.jobs?.pending ?? 0} pending jobs`,
        dashboardNote || backgroundPanel(ctx, d),
      ) +
      panel(
        ctx,
        'webhooks',
        'Webhooks',
        dashboardNote ? 'unavailable' : `${d.dashboard?.activity?.webhooks?.delivered ?? 0} delivered`,
        dashboardNote || webhooksPanel(ctx, d),
      )
    );
  },

  handle(ctx, event) {
    const d = (ctx.data[ID] ??= {});
    const target = (selector) => event.target?.closest?.(selector);
    if (event.type === 'input' && target('#flow-outputs')) event.target.setCustomValidity('');
    if (event.type === 'change' && target('[data-flow-wait-state]')) {
      d.waitState = target('[data-flow-wait-state]').value;
      selectWait(ctx, d, null);
      ctx.pager('flow-waits').page = 1;
      void ctx.reloadView();
      return true;
    }
    if (event.type === 'submit' && target('[data-flow-runs-form]')) {
      event.preventDefault();
      d.filter = Object.fromEntries(
        [...new FormData(target('[data-flow-runs-form]'))].map(([name, item]) => [name, String(item).trim()]), // NOSONAR: stringification is intentional here
      );
      ctx.pager('flow-runs').page = 1;
      void ctx.reloadView();
      return true;
    }
    const form = event.type === 'submit' ? target('[data-flow-wait-form]') : null;
    if (form) return submitFlowWait(ctx, event, d, form);
    if (event.type !== 'click') return false;
    return handleFlowClick(ctx, d, target);
  },
};
