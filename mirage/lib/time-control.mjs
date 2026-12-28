// The server's time as a person sets it, and the one step that changes it together with the dates of records
// (mirage/docs/time.md). The clock itself is server-clock.mjs; record-dates.mjs moves the records.
import { DataError } from './data-error.mjs';
import { createRecordDates, withPackSituations } from './record-dates.mjs';
import { fixedClock, onClockChange, realNow, releaseAllStamps } from './runtime-clock.mjs';
import { createServerClock, movedTimeFindings } from './server-clock.mjs';
import { checkMove, checkWhen, timeSettings } from './simulation-settings.mjs';
import { TIME_ACTIONS, timeRequests } from './time-methods.mjs';
import { addDuration, createTimeCalendar, FIRST_TIME, LAST_TIME, parseDuration, parseWhen } from './time-calendar.mjs';

const UNITS = [
  ['d', 86_400_000],
  ['h', 3_600_000],
  ['m', 60_000],
  ['s', 1000],
];
/** A distance as people write it: +365d, -1h 30m, 0s. */
function describeOffset(ms) {
  let rest = Math.round(Math.abs(ms) / 1000) * 1000;
  const parts = [];
  for (const [name, size] of UNITS) {
    const amount = Math.floor(rest / size);
    rest -= amount * size;
    if (amount) parts.push(amount + name);
  }
  if (!parts.length) return '0s';
  return (ms < 0 ? '-' : '+') + parts.join(' ');
}

const iso = (ms) => new Date(ms).toISOString();

const asked = (code, read) => {
  try {
    return read();
  } catch (error) {
    throw error instanceof DataError ? error : new DataError(error.message, 400, code);
  }
};

const inRange = (ms) => {
  if (!(ms >= FIRST_TIME && ms <= LAST_TIME))
    throw new DataError(
      'That time lies outside the dates the platform stores (1753-01-01 to 9999-12-31).',
      400,
      'InvalidTime',
    );
  return ms;
};

const MAX_RUNS = 10_000;
// One request plans its moves one after another while other requests wait, and a label is kept with the state.
const MAX_MOVES = 100;
const MAX_LABEL = 200;

/** The calendar of the setting's zone, else of the organization's fixed offset, read at each use. */
function liveCalendar(store, settings) {
  let made = null,
    from;
  const current = () => {
    const zone = settings?.zone ?? store.state?.settings?.timeZoneOffsetMinutes ?? null;
    if (!made || zone !== from) [made, from] = [createTimeCalendar({ zone }), zone];
    return made;
  };
  return Object.freeze({
    get zone() {
      return current().zone;
    },
    offsetAt: (ms) => current().offsetAt(ms),
    toWall: (ms) => current().toWall(ms),
    toUtc: (wall) => current().toUtc(wall),
    isBusinessDay: (wall) => current().isBusinessDay(wall),
  });
}

/**
 * `clock`: the store's clock. One that is not a server clock (server-clock.mjs) belongs to the caller of createSimulator: its
 * time cannot be changed here, the dates of records can. `records`: createRecordDates(...), `settings`: timeSettings(...).
 */
function createTimeControl({ store, clock, settings = null, calendar, records, scheduler = () => store.scheduler }) {
  const owned = typeof clock?.change === 'function';
  const situationOf = (name) => {
    const situations = settings?.situations ?? {};
    if (Object.hasOwn(situations, String(name))) return situations[name];
    const names = Object.keys(situations);
    throw new DataError(
      `There is no situation ${JSON.stringify(String(name))}. ${
        names.length ? `This runtime has: ${names.join(', ')}.` : 'Write situations under the setting time.situations.'
      }`,
      404,
      'SituationNotFound',
    );
  };
  // The situation a state starts with, by the settings or else by the startup preset. Its time replaces `server`.
  let chosenName, presetName, chosen, setServer, settingText;
  const choose = (preset) => {
    presetName = settings?.situation ? null : preset;
    chosenName = settings?.situation ?? presetName;
    chosen = chosenName ? situationOf(chosenName) : null;
    setServer = chosen?.server ?? settings?.server ?? null;
    // With the moves of the situation: one that says something else now starts again, as a changed time does.
    settingText =
      setServer || chosen
        ? JSON.stringify({
            server: setServer,
            situation: chosenName,
            ...(chosen?.records.length ? { records: chosen.records } : {}),
          })
        : null;
  };
  choose(null);
  const keptPreset = () => {
    const name = saved()?.preset;
    return name && Object.hasOwn(settings?.situations ?? {}, name) ? name : null;
  };
  let queue = Promise.resolve(),
    advances = 0, // asked for and not finished
    advancing = false,
    closing = false,
    behind = false, // an advance stopped before the time that the state keeps
    resetting = false,
    started = false,
    situation = null;
  if (owned) clock.setTokensReal(settings?.tokens === 'real');

  const now = () => Number(clock.now());
  const saved = () => store.state?.simulator?.time?.server ?? null;
  // A target is the time to have: `{ at }` frozen there, `{ offsetMs }` running at that distance from the real time. Both
  // sides of a distance come from one reading, so `now` is no millisecond off.
  const targetOf = (frozen, work) => {
    const real = clock.real(),
      at = inRange(work(real));
    return frozen ? { at, offsetMs: 0 } : { at: null, offsetMs: at - real };
  };
  const whenTarget = (text, frozen) =>
    targetOf(frozen, (real) => asked('InvalidTime', () => parseWhen(text, { now: real, calendar })));
  // From the server time as it stands.
  const fromNow = (frozen, work = (ms) => ms) =>
    targetOf(frozen, (real) => work(clock.frozen ? now() : real + clock.state().offsetMs));
  const settingTarget = () => (setServer ? whenTarget(setServer.at, setServer.frozen) : { at: null, offsetMs: 0 });
  const timeOf = (target) => target.at ?? clock.real() + target.offsetMs;
  const move = (target, reason) => {
    releaseAllStamps(); // before the listeners write anything: a small step back is meant too
    clock.change(target, reason);
  };
  // The kept form. A state whose time nobody moved and no setting gave keeps nothing. `setting` is what the state started
  // with, `preset` the situation of a startup preset in it, and `applied` when that was. `blocked`: the state could not take
  // back an earlier situation, so it still has that one, and the next start tries again.
  const keep = (target, source, situationName = null, applied = null) => {
    const { setting, preset, applied: earlier, blocked, situation: held } = saved() ?? {};
    const stuck = blocked && !applied;
    const plain = target.at === null && target.offsetMs === 0 && settingText === null && !stuck;
    const began = stuck
      ? { setting, preset, applied: earlier, blocked }
      : { setting: settingText, preset: presetName ?? undefined, applied: applied ?? earlier };
    let name = situationName;
    if (source === 'setting') name = stuck ? held : chosenName;
    putKept(
      plain
        ? null
        : {
            ...(target.at === null ? { offsetMs: target.offsetMs } : { frozenAt: target.at }),
            source,
            ...began,
            ...(name ? { situation: name } : {}),
          },
    );
  };
  const putKept = (server) => {
    if (!server && !saved()) return;
    const { time: { server: _server, ...time } = {}, ...next } = store.state.simulator ?? {}; // NOSONAR: the omitted member
    if (server) time.server = Object.fromEntries(Object.entries(server).filter(([, value]) => value !== undefined));
    if (Object.keys(time).length) next.time = time;
    store.state.simulator = next;
  };
  const targetIn = (kept) => {
    if (Number.isFinite(kept?.frozenAt)) return { at: kept.frozenAt, offsetMs: 0 };
    return Number.isFinite(kept?.offsetMs) ? { at: null, offsetMs: kept.offsetMs } : null;
  };
  /** Whether the state started with what the settings say now. */
  const isKnown = (kept) => Boolean(kept) && (kept.setting ?? null) === settingText;
  /** The time the state keeps, unless it started with something else; one that is stuck with that goes on with its time. */
  const keptTarget = () => {
    const kept = saved();
    return isKnown(kept) || (started && kept?.blocked) ? targetIn(kept) : null;
  };
  const startTarget = () => (isKnown(saved()) ? targetIn(saved()) : null) ?? settingTarget();
  const clockTarget = () => {
    const { frozen, at, offsetMs } = owned ? clock.state() : { frozen: false, offsetMs: 0 };
    return frozen ? { at, offsetMs: 0 } : { at: null, offsetMs };
  };

  const source = () => {
    if (!owned) return 'caller';
    const kept = saved();
    if (kept) return kept.source;
    return settingText ? 'setting' : 'default';
  };
  // A tenant copies this offset to the other organizations. Sampling real time again can lose a millisecond
  // between the two readings, or much more when a preview has to inspect records first.
  const describe = ({ at: server, frozen, offsetMs }, from, name) => {
    const real = owned ? server - offsetMs : realNow(clock);
    const moves = records.list();
    return {
      controlled: owned,
      moved: owned && (frozen || offsetMs !== 0),
      frozen,
      real: iso(real),
      server: iso(server),
      offsetMs,
      offset: describeOffset(offsetMs),
      source: from,
      zone: calendar.zone,
      tokens: settings?.tokens ?? 'server',
      pages: settings?.pages ?? 'real',
      situation: name,
      situations: Object.keys(settings?.situations ?? {}),
      asOf: settings?.asOf ?? null,
      asOfPacks: records.packDates(),
      records: { active: moves.length, moves },
    };
  };
  const status = () =>
    describe(
      owned ? clock.state() : { at: now(), frozen: false, offsetMs: 0 },
      source(),
      saved()?.situation ?? situation,
    );
  const previewStatus = (at, target, from, name) =>
    describe(
      { at, frozen: target.at !== null, offsetMs: target.at === null ? target.offsetMs : at - clock.real() },
      from,
      name,
    );

  const requireOwned = () => {
    if (!owned)
      throw new DataError(
        'The program that started this runtime gave it a clock of its own (the clock option), so only that program can change the server time. The dates of records can be moved.',
        409,
        'ClockOwnedByCaller',
      );
  };
  const refuseBehind = () => {
    if (behind)
      throw new DataError(
        'The runtime is closing, and an advance of the server time stopped on the way. Try again after the next start.',
        409,
        'RuntimeClosing',
      );
  };
  const refuseAdvancing = () =>
    Promise.reject(new DataError('The server time advances now. Try again when it is done.', 409, 'TimeAdvancing'));
  // One change after another. What an advance runs may not change the time under it: it would wait for itself.
  const inTurn = (work) => {
    if (advancing) return refuseAdvancing();
    const next = queue.then(() => {
      refuseBehind();
      return work();
    });
    queue = next.catch(() => {});
    return next;
  };
  // Its caller holds the change slot of the host. A job of an advance may need that slot, so it does not wait for one either.
  const replacing = (work) => (advances ? refuseAdvancing() : inTurn(work));

  const preview = (moves, undo, at) =>
    moves ? records.plan(moves, { now: at }) : undo && records.undo({ ...undo, dryRun: true });
  const inTransaction = (work) => store.transact(work, { nested: true, tracked: true, cloneResult: false });
  // What only the real steps can tell: they run, and nothing of them stays.
  const rolledBack = async (work) => {
    if (store.inTransaction())
      throw new DataError(
        'This dry run cannot run inside a transaction: it makes the changes and rolls them back. Run it before or after.',
        409,
        'TransactionOpen',
      );
    let result;
    const end = new Error('A dry run ends here.');
    await inTransaction(async () => {
      result = await work();
      throw end;
    }).catch((error) => {
      if (error !== end) throw error;
    });
    return result;
  };

  /**
   * One step: `plan()` gives `{ target, reason, moves, undo, … }` and touches nothing. The records and the kept time change in
   * one transaction; the clock follows once it committed, so a step that fails leaves both as they were.
   */
  const stepNow = async (action, plan, { dryRun = false, label = null } = {}) => {
    const { target = null, reason, moves = null, undo = null, again = null, name = null, from = 'state' } = plan();
    const before = now(),
      at = target ? timeOf(target) : before;
    const change = { action, dryRun, previous: iso(before), server: iso(at) };
    if (dryRun) {
      if (again) Object.assign(change, await rolledBack(() => again(at)));
      const effect = again ? null : await preview(moves, undo, at);
      if (effect) change.records = effect;
      return { status: target ? previewStatus(at, target, from, name) : status(), change };
    }
    const effect = await inTransaction(async () => {
      let result = null;
      if (again) Object.assign(change, await again(at));
      else if (moves)
        result = await records.apply(moves, {
          now: at,
          label: label ?? name,
          source: name ? 'situation' : 'request',
        });
      else if (undo) result = await records.undo(undo);
      if (target) keep(target, from, name);
      store.onCommit(() => {
        if (target) move(target, reason);
        if (name && !target) situation = name;
        if (target || ((undo || again) && !name)) situation = null;
      });
      return result;
    });
    if (effect) change.records = effect;
    return { status: status(), change };
  };
  const step = (...args) => inTurn(() => stepNow(...args));
  const applySituation = async (name, { dryRun } = {}, run = step) => {
    const found = situationOf(name);
    if (found.server) requireOwned();
    return run(
      'apply',
      () => ({
        target: found.server ? whenTarget(found.server.at, found.server.frozen) : null,
        reason: 'set',
        moves: found.records.length ? found.records : null,
        name,
      }),
      { dryRun },
    );
  };

  const timeAt = (target) => (owned && target ? timeOf(target) : now());
  /** Whether a startup preset was applied that names another situation than the one before (null: none). */
  const namesAnother = (preset) => preset !== undefined && !settings?.situation && preset !== presetName;

  /**
   * Takes back the earlier situation, or answers false for a state that has to keep it: rows that were stored anew then get
   * that one too.
   */
  const takeBack = async (kept, stored) => {
    const ids = records.sinceSituation(stored);
    if (!ids.length || (await records.orReport(() => records.undo({ ids })))) return true;
    // A setting that no settings write, when the state does not say what it started with.
    putKept({ offsetMs: 0, source: 'default', setting: '', ...kept, blocked: true });
    const { records: list, situation: label } = JSON.parse(kept?.setting || '{}');
    const at = Date.parse(kept?.applied) || now();
    if (list && stored) await records.orReport(() => records.applyAgain(list, { now: at, label, stored }));
    return false;
  };

  /**
   * Makes the state what the settings give it, inside a transaction: the time and the situation that a new state starts with,
   * once. A state that started with them keeps what it has, and only rows of it that were stored anew (`stored`) get the
   * moves. One that started with something else takes that back first; when it cannot, it keeps all of it. `preset`: the
   * situation of the startup preset, undefined when none was applied. `replaced`: the state is another one than the clock's.
   */
  const settle = async ({ preset, replaced = false, stored = null } = {}) => {
    const named = namesAnother(preset);
    if (named) {
      const last = presetName;
      store.onRollback(() => choose(last));
      choose(preset);
    }
    let target = named || replaced ? startTarget() : null;
    if (chosen?.server) requireOwned();
    const kept = saved(),
      known = isKnown(kept);
    if (known)
      putKept({ ...kept, blocked: undefined }); // the settings are again what the state started with
    else if (!(await takeBack(kept, stored))) target = targetIn(saved());
    else if (kept || settingText !== null) keep(target ?? clockTarget(), 'setting', null, iso(timeAt(target)));
    const at = timeAt(target);
    await records.start({ now: at });
    if (chosen?.records.length && isKnown(saved())) {
      if (!known) await records.apply(chosen.records, { now: at, label: chosenName, source: 'setting' });
      else if (stored)
        await records.applyAgain(chosen.records, { now: Date.parse(kept.applied) || at, label: chosenName, stored });
    }
    if (owned && target) store.onCommit(() => move(target, 'restore'));
  };

  const movesOf = (moves) =>
    asked('InvalidMove', () => {
      const list = Array.isArray(moves) ? moves : [moves];
      if (!list.length) throw new Error('moves must be a list of record moves.');
      if (list.length > MAX_MOVES)
        throw new Error(`One request takes at most ${MAX_MOVES} moves, and this one has ${list.length}.`);
      return list.map((item, index) => checkMove(item, `moves[${index}]`));
    });
  const flag = (value, name) => {
    if (value !== undefined && typeof value !== 'boolean')
      throw new DataError(`${name} must be true or false.`, 400, 'InvalidRequest');
    return value;
  };
  const labelText = (value) => {
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > MAX_LABEL))
      throw new DataError(`label must be a text of at most ${MAX_LABEL} characters.`, 400, 'InvalidRequest');
    return value;
  };
  const signedDuration = (by) =>
    asked('InvalidTime', () => {
      const duration = parseDuration(by);
      if (!duration.signed) throw new Error(`Give a direction: +${by} or -${by}`);
      return duration;
    });
  /**
   * What a reset takes back: every move that the settings did not make, the move of the situation when one of those lies
   * under it, and all of them in a state that is blocked. The situation is then applied again to the records it had.
   */
  const resetMoves = () => {
    const list = records.list(),
      blocked = saved()?.blocked === true;
    const ids = list.filter((item) => blocked || item.source !== 'setting').map((item) => item.id);
    const under = list.filter((item) => ids.includes(item.id)).flatMap((item) => item.overlappedBy);
    const again = blocked || under.some((id) => !ids.includes(id));
    return { ids: [...new Set([...ids, ...under])], again, blocked };
  };
  const resetRecords = async ({ ids, blocked }, at) => {
    const own = records.list().filter((item) => item.source === 'setting' && ids.includes(item.id));
    const within = blocked ? null : records.rowsOf(own.map((item) => item.id));
    const { applied } = saved() ?? {};
    const undone = ids.length ? await records.undo({ ids }) : null;
    if (blocked) keep(clockTarget(), 'setting', null, iso(at));
    const moved = chosen?.records.length
      ? await records.apply(chosen.records, {
          now: blocked || !applied ? at : Date.parse(applied),
          label: chosenName,
          source: 'setting',
          within,
        })
      : null;
    return { ...(undone ? { records: undone } : {}), ...(moved ? { again: moved } : {}) };
  };

  const control = {
    status,
    calendar,
    settings,
    /** The declared situation, or a refusal that names the known ones. */
    situation: situationOf,
    /** Whether the time of this runtime can be changed. */
    controlled: owned,
    /** `offsetMs` instead of `at`: exactly this distance from the real time, as another runtime has it (mirage/time-tenant.mjs). */
    async set(at, { frozen, offsetMs, dryRun } = {}) {
      requireOwned();
      flag(frozen, 'frozen');
      if (offsetMs !== undefined) {
        if (at !== undefined || !Number.isSafeInteger(offsetMs))
          throw new DataError('offsetMs is a whole number of milliseconds, without at.', 400, 'InvalidRequest');
        return step('set', () => ({ target: targetOf(frozen, (real) => real + offsetMs), reason: 'set' }), { dryRun });
      }
      asked('InvalidTime', () => checkWhen(at, 'at'));
      return step('set', () => ({ target: whenTarget(at, frozen), reason: 'set' }), { dryRun });
    },
    async shift(by, { dryRun } = {}) {
      requireOwned();
      const duration = signedDuration(by);
      return step(
        'shift',
        () => ({ target: fromNow(clock.frozen, (ms) => addDuration(ms, duration, calendar)), reason: 'shift' }),
        { dryRun },
      );
    },
    async freeze({ dryRun } = {}) {
      requireOwned();
      return step('freeze', () => ({ target: fromNow(true), reason: 'freeze' }), { dryRun });
    },
    async resume({ dryRun } = {}) {
      requireOwned();
      return step('resume', () => ({ target: fromNow(false), reason: 'resume' }), { dryRun });
    },
    /** Lets the time pass at once: due work runs in due order at its own time (runtime-clock.mjs advanceTo). */
    async advance(by, { maxRuns = 100, dryRun } = {}) {
      requireOwned();
      const duration = asked('InvalidTime', () => {
        const parsed = parseDuration(by);
        if (parsed.sign < 0) throw new Error('advance goes forward only. Use shift or set to go back.');
        return parsed;
      });
      if (!Number.isInteger(maxRuns) || maxRuns < 0 || maxRuns > MAX_RUNS)
        throw new DataError(`maxRuns must be a whole number from 0 to ${MAX_RUNS}.`, 400, 'InvalidRequest');
      const pass = async () => {
        const before = now(),
          frozen = clock.frozen,
          target = fromNow(frozen, (ms) => addDuration(ms, duration, calendar)),
          at = timeOf(target);
        const change = { action: 'advance', dryRun: dryRun === true, previous: iso(before), server: iso(at) };
        if (dryRun) {
          // A recurrence plans its following occurrence when it has run, so only the next one is known here.
          change.due = (scheduler()?.dueUntil(at) ?? []).map(({ name, due }) => ({ name, at: iso(due) }));
          return { status: previewStatus(at, target, 'state', null), change };
        }
        // Kept first: a process that ends on the way starts again at the target, where the rest is due.
        await store.transact(() => keep(target, 'state'), { nested: true, tracked: true, cloneResult: false });
        situation = null;
        advancing = true;
        const tasks = scheduler();
        const stepTo = (ms) =>
          move(
            targetOf(frozen, () => ms),
            'advance',
          );
        try {
          if (tasks && !tasks.manual && !tasks.status().closed)
            Object.assign(change, await tasks.advanceTo(at, { move: stepTo, maxRuns, stopped: () => closing }));
          if (closing) change.stopped = true;
        } finally {
          advancing = false;
          behind = closing;
          // A closing runtime stays where it is: at the target everything left would start now.
          if (!closing) move(target, 'advance');
        }
        return { status: status(), change };
      };
      if (dryRun) return inTurn(pass);
      advances += 1;
      return inTurn(pass).finally(() => (advances -= 1));
    },
    async records(moves, { label, dryRun } = {}) {
      const list = movesOf(moves);
      labelText(label);
      return step('records', () => ({ moves: list }), { dryRun, label });
    },
    async undo({ id, all, dryRun } = {}) {
      flag(all, 'all');
      if (all && id !== undefined)
        throw new DataError('undo takes the id of one move, or all, not both.', 400, 'InvalidRequest');
      return step('undo', () => ({ undo: { id, all } }), { dryRun });
    },
    apply: (name, options) => applySituation(name, options),
    /** Back to the settings: their time, and the records without the moves a person made since. */
    async reset({ server = true, records: dates = true, dryRun } = {}) {
      flag(server, 'server');
      flag(dates, 'records');
      if (server && !owned && !dates) requireOwned();
      return step(
        'reset',
        () => {
          const back = dates ? resetMoves() : { ids: [], again: false };
          return {
            target: server && owned ? settingTarget() : null,
            reason: 'reset',
            from: settingText ? 'setting' : 'default',
            undo: back.ids.length && !back.again ? { ids: back.ids } : null,
            again: back.again ? (at) => resetRecords(back, at) : null,
          };
        },
        { dryRun },
      );
    },
    /** The request of the route and the command: `{ action, … }`. */
    async request({ action, dryRun, ...rest } = {}) {
      if (!Object.hasOwn(TIME_ACTIONS, String(action)))
        throw new DataError(`action must be one of ${Object.keys(TIME_ACTIONS).join(', ')}.`, 400, 'InvalidRequest');
      const allowed = TIME_ACTIONS[action],
        unknown = Object.keys(rest).find((name) => !allowed.includes(name));
      if (unknown !== undefined)
        throw new DataError(
          `${action} does not take ${JSON.stringify(unknown)}. It takes ${[...allowed, 'dryRun'].join(', ')}.`,
          400,
          'InvalidRequest',
        );
      flag(dryRun, 'dryRun');
      if (action === 'set') return control.set(rest.at, { ...rest, dryRun });
      if (action === 'shift' || action === 'advance')
        return control[action](rest.by, { maxRuns: rest.maxRuns, dryRun });
      if (action === 'records') return control.records(rest.moves, { label: rest.label, dryRun });
      if (action === 'apply') return control.apply(rest.situation, { dryRun });
      return control[action]({ ...rest, dryRun });
    },
    onChange: (listener) => onClockChange(clock, listener),
    /** Before a new state is built: the setting's time holds for what the build stamps. */
    prepare() {
      if (owned) move(settingTarget(), 'restore');
    },
    /** After the state is loaded: its kept time, unless the setting changed since; then the setting's. */
    restore(reason = 'restore') {
      if (!started) {
        choose(keptPreset());
        records.remember();
      }
      if (owned) move(keptTarget() ?? settingTarget(), reason);
    },
    /** Of each site of a runtime, before its first request and after its preset and datasets are stored (settle). */
    async start() {
      const preset = store.presetSituation,
        stored = records.storedAnew(),
        kept = saved();
      // For another site of the organization, what the first one could not take back stays for the next start.
      const stays = started && kept?.blocked;
      store.presetSituation = undefined;
      started = true;
      const same = isKnown(kept)
        ? !kept.blocked && !(stored && chosen?.records.length)
        : !kept && settingText === null && !records.sinceSituation(stored).length;
      const work =
        stays || (same && !namesAnother(preset))
          ? () => records.start({ now: now() })
          : () => inTransaction(() => settle({ preset, stored }));
      await (store.storageAdapter ? store.storageAdapter.starting(work) : work());
      return status();
    },
    /**
     * Runs `work({ apply, settle })`, which replaces the state or a part of it (an import, a preset, a dataset), between two
     * changes of the time. Refused while an advance runs or waits. Inside the transaction that replaces the state,
     * `apply(name)` applies a situation, and `settle()` does for an imported state what its next start would do.
     */
    replacing: (work) =>
      replacing(() =>
        work({
          apply: (name) => applySituation(name, {}, stepNow),
          settle: () => settle({ preset: keptPreset(), replaced: true }),
        }),
      ),
    /** Before the runtime closes: an advance under way starts no further work, and what is left is due at the next start. */
    async close() {
      closing = true;
      await queue;
    },
    /**
     * Runs `work(settle)`, a state reset: the new state is built at the setting's time, and `settle({ preset })` completes it in
     * its transaction. A reset that fails leaves the time as it was.
     */
    duringReset: (work) => replacing(() => resetWith(work)),
  };
  async function resetWith(work) {
    const before = clockTarget();
    resetting = true;
    try {
      if (owned) move(settingTarget(), 'reset');
      const result = await work(settle);
      situation = null;
      return result;
    } catch (error) {
      if (owned) move(before, 'restore');
      throw error;
    } finally {
      resetting = false;
    }
  }
  // A state that replaces this one (an import) has a time of its own or none; a preset keeps the time of the state it changes.
  if (owned)
    store.onReplaced?.(() => {
      if (!started || resetting || advancing) return;
      const kept = keptTarget();
      if (!kept && settingText === null && !clock.moved) return;
      control.restore();
      // Not after an import, which settled that.
      if (!kept && settingText !== null)
        inTurn(() => inTransaction(() => keep(clockTarget(), 'setting'))).catch(() => {});
    });
  return Object.freeze(control);
}

/** The clock of a host: the caller's own (an object, a function, or the time it stands at), else one a person can move. */
export function hostClockOf(clock) {
  if (clock === undefined || clock === null) return createServerClock();
  if (typeof clock === 'number') return fixedClock(clock);
  return typeof clock === 'function' ? { now: clock } : clock;
}

/**
 * The time control of a host's store, whose clock is hostClockOf(). `value`: the setting `mirage.time`; `situation`: the one a
 * startup profile chooses instead of `time.situation`; `packs`: the loaded packs, which may declare `time` too.
 */
export function createServerTime({ store, value, situation, packs = [], metadataFields, diagnostic }) {
  const settings = withPackSituations(timeSettings(situation ? { ...value, situation } : value), packs),
    calendar = liveCalendar(store, settings);
  // Said once, not at each step of an advance, and again after a return to the real time.
  let told = false;
  onClockChange(store.clock, () => {
    const findings = movedTimeFindings(store.clock);
    if (!told) findings.forEach((entry) => diagnostic?.(entry));
    told = findings.length > 0;
  });
  return createTimeControl({
    store,
    clock: store.clock,
    settings,
    calendar,
    records: createRecordDates({ store, settings, calendar, metadataFields, diagnostic, packs }),
  });
}

/** The `time` of a simulator handle: the methods a program uses. */
export const timeMethods = (control) =>
  Object.freeze({
    status: control.status,
    ...timeRequests(control.request, 'simulator.time'),
    onChange: control.onChange,
  });
