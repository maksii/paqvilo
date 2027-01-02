import { committedJobs, liveJob, stageCommittedJobs } from './committed-work.mjs';
import { clockFunction, stampMs, systemClock, systemIds } from './runtime-clock.mjs';
import { compileFilter } from './data.mjs';
import { PLUGIN_MAX_DEPTH } from './plugin-clr.mjs';
import { ruleApplies } from './rule-switches.mjs';
import { cloneStateData } from './state-clone.mjs';
import { untrackedMember } from './state-tracking.mjs';

// The job kind of a declarative rule's delayed outcome (a `plugins` rule with `after: { delayMs }`).
const RULE_FOLLOW_UP_KIND = 'rule-after';
const TRACKED = { tracked: true };
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

// The id of the row a committed create or update wrote, or null for any other event or an unmapped table.
function committedRowId(store, event) {
  if (event.messageEvent || !['create', 'update'].includes(event.operation)) return null;
  let idColumn;
  try {
    idColumn = store.resolveMapping(event.entity)?.idColumn;
  } catch {
    return null;
  }
  return (idColumn ? event.row?.[idColumn] : null) || null;
}

function ruleSelects(rule, event, now) {
  if (!(rule.entity === event.entity || rule.entity === '*')) return false;
  if (!(rule.operations ?? ['create', 'update']).includes(event.operation)) return false;
  return !(rule.when && !compileFilter(rule.when, now)(event.row));
}

// The system columns of the job's own update: those of a direct update by the user of the triggering write, except what the
// rule writes itself. A trigger that named no user leaves the modifier; an owner that the rule names still brings its columns.
function updateColumns(store, values, effectColumns) {
  return (mapping, row) => {
    const columns = effectColumns
      ? effectColumns(mapping, values, row)
      : Object.hasOwn(values, 'ownerid') && store.recordPipeline?.owningColumns?.(mapping, values.ownerid, row);
    return Object.fromEntries(Object.entries(columns || {}).filter(([name]) => !Object.hasOwn(values, name)));
  };
}

function followUpEntry(store, { rule, event, rowId, chain, now }) {
  return {
    id: (store.ids ?? systemIds).uuid(),
    kind: RULE_FOLLOW_UP_KIND,
    columns: {
      name: `Delayed rule ${rule.id}`,
      regardingobjectid: { id: rowId, logical_name: event.entity },
      regardingobjecttypecode: event.entity,
      primaryentitytype: null,
      // A postponement, not a start latency (committed-work.mjs): settle and close do not wait for it, so a
      // pending job stays for the next start instead of running during shutdown.
      ...(rule.after.delayMs > 0 ? { postponeuntil: new Date(now + rule.after.delayMs).toISOString() } : {}),
    },
    ruleId: String(rule.id),
    entity: event.entity,
    rowId,
    chain,
    event: { entity: event.entity, operation: event.operation, rowId },
    // The user of the triggering write, whom the job's update and the rows of the rule's secondary actions name.
    ...(event.row.modifiedby ? { actor: event.row.modifiedby, onBehalfOf: event.row.modifiedonbehalfby } : {}),
  };
}

/**
 * Delayed declarative rules: a `plugins` rule with `after: { delayMs }` does not apply inside the triggering write
 * (data.mjs applyPlugins skips it). Once that write commits, each matching rule (table, operation, `when` on the
 * committed row, `pluginSteps` stand-aside) stages one durable Ready job (asyncoperation, System Event, the internal
 * start time `delayMs` later on the store clock). Whether the rule applies is decided there, as for an inline rule: a
 * switch, a flag or a step mode that changes later does not change a pending job. Only a deleted rule or row skips
 * it. The job applies the rule's `defaults` and `set` to the row as it stands then, as one Update through the record
 * pipeline (rules, plug-in steps, flows, later delayed rules) that stamps the user of the triggering write, then its
 * `secondary` actions, in its own transaction. A local model of work an external service finishes after the write (a
 * flow's HTTP call whose function writes the outcome later); no native System Job corresponds, so the row is removed
 * when the job ends and the outcome is reported by diagnostics (RULE_FOLLOW_UP_COMPLETED, _SKIPPED, _FAILED). A
 * failing job rolls back only its own writes. Pending jobs survive a restart.
 */
export function createRuleFollowUpRunner({ store, diagnostic = () => {}, acceptedChains = new Set() }) {
  const own = new Set(),
    runs = new Map(),
    jobs = committedJobs(store);
  let closed = false;
  const rulesOf = () => untrackedMember(store.state, 'plugins') ?? [];
  const ruleOf = (id) => rulesOf().find((rule) => rule.after && String(rule.id ?? '') === id) ?? null;
  const rowOf = (entity, id) => {
    const mapping = store.resolveMapping(entity);
    return store.tableRows(mapping.logicalName).find((row) => same(row[mapping.idColumn], id)) ?? null;
  };
  // `stepCases`: the modes that steps with cases chose in the triggering write.
  const standsAside = (rule, { entity, row, target, stepCases }) => {
    const subject = { entity, record: row, target, choices: { ...stepCases } };
    return rule.pluginSteps?.length && rule.pluginSteps.every((id) => store.pluginStepExecutes?.(id, subject) === true);
  };

  const run = async ({ id, payload: { ruleId, entity, rowId, chain, actor, onBehalfOf } }) => {
    const consume = () => {
      const { rows, index } = liveJob(store, id);
      if (index < 0 || rows[index].statecode !== 0) return false;
      store.removeRow('asyncoperation', rows, index);
      return true;
    };
    const facts = { rule: ruleId, entity, rowId, chainId: chain.id };
    try {
      let outcome = null;
      await store.transact(async () => {
        if (!consume()) return;
        const rule = ruleOf(ruleId),
          row = rowOf(entity, rowId);
        if (!rule || !row) {
          outcome = { code: 'RULE_FOLLOW_UP_SKIPPED', reason: rule ? 'row' : 'rule' };
          return;
        }
        const previousChain = store.flowChain;
        store.flowChain = { id: chain.id, depth: chain.depth + 1 };
        try {
          const context = store.ruleContext(rule, {
            entity,
            record: cloneStateData(row),
            previous: cloneStateData(row),
            identity: { admin: true },
            now: new Date(stampMs(store, store.clock ?? systemClock)).toISOString(),
          });
          const values = {};
          for (const [key, expr] of Object.entries(rule.defaults ?? {}))
            if (row[key] == null) values[key] = store.evaluate(expr, context);
          for (const [key, expr] of Object.entries(rule.set ?? {})) values[key] = store.evaluate(expr, context);
          const effectColumns = store.recordPipeline?.effectColumnsAs?.(actor, onBehalfOf);
          if (Object.keys(values).length)
            await store.updateRecordAsync(
              entity,
              rowId,
              values,
              { admin: true },
              { systemColumns: updateColumns(store, values, effectColumns), effectColumns },
            );
          store.applySecondary(
            (rule.secondary ?? []).map((action) => ({ action, context })),
            effectColumns,
          );
        } finally {
          store.flowChain = previousChain;
        }
        outcome = { code: 'RULE_FOLLOW_UP_COMPLETED' };
      }, TRACKED);
      if (outcome) diagnostic({ ...outcome, ...facts });
    } catch (error) {
      // The failed job's writes rolled back with its transaction; the job itself is consumed.
      await store.transact(() => {
        consume();
      }, TRACKED);
      diagnostic({
        code: 'RULE_FOLLOW_UP_FAILED',
        ...facts,
        error: { code: error.code ?? 'RuleFollowUpFailed', message: error.message },
      });
    } finally {
      own.delete(id);
    }
  };
  const unregister = jobs.register(RULE_FOLLOW_UP_KIND, run, { diagnostic });

  // Selection runs inside the committing transaction (a data.mjs commit stager): the Ready rows commit or roll back with
  // the triggering write.
  const stage = (events) => {
    if (closed) return null;
    const delayed = rulesOf().filter((rule) => rule.after && ruleApplies(store, rule));
    if (!delayed.length) return null;
    const entries = [],
      notes = [],
      now = clockFunction(store.clock ?? systemClock)();
    for (const event of events) {
      const rowId = committedRowId(store, event);
      if (!rowId) continue;
      const chain = event.chain ?? { id: (store.ids ?? systemIds).uuid(), depth: 0 };
      for (const rule of delayed) {
        if (!ruleSelects(rule, event, now) || standsAside(rule, event)) continue;
        if (chain.depth >= PLUGIN_MAX_DEPTH) {
          notes.push({ code: 'RULE_FOLLOW_UP_LIMIT', rule: rule.id, entity: event.entity, rowId, chainId: chain.id });
          continue;
        }
        entries.push(followUpEntry(store, { rule, event, rowId, chain, now }));
      }
    }
    return stageCommittedJobs(store, {
      entries,
      diagnostics: notes,
      report: diagnostic,
      ledger: { runs, accepted: acceptedChains, own },
      counts: new Map(),
    });
  };
  const unsubscribe = store.addCommitStager(stage);
  const drain = () => jobs.drain();
  return {
    drain,
    beginClose() {},
    async close() {
      await drain();
      closed = true;
      unsubscribe();
      unregister();
    },
    status: () => ({ pending: jobs.pending(), closed }),
  };
}
