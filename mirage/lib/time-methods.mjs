import { requiredArgument } from './required-argument.mjs';

/** What each action takes besides `action` and `dryRun`. */
export const TIME_ACTIONS = Object.freeze({
  set: ['at', 'offsetMs', 'frozen'],
  shift: ['by'],
  freeze: [],
  resume: [],
  advance: ['by', 'maxRuns'],
  records: ['moves', 'label'],
  undo: ['id', 'all'],
  apply: ['situation'],
  reset: ['server', 'records'],
});
/** The first argument of a method; the other members of its action go into the options. */
const ARGUMENTS = { set: 'at', shift: 'by', advance: 'by', records: 'moves', apply: 'situation' };

// The methods that change the server time and the dates of records, on top of one request `{ action, … }`: simulator.time
// sends it to the time control (time-control.mjs), the testing client to POST /_sim/api/time. Each refuses an unknown member, and names itself when
// its argument is missing. `owner` is the name a program calls it by.
export function timeRequests(send, owner) {
  const request = ({ action, options, ...given }) => {
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      const members = [...TIME_ACTIONS[action].filter((name) => name !== ARGUMENTS[action]), 'dryRun'],
        call = [ARGUMENTS[action], `{ ${members.join(', ')} }`].filter(Boolean).join(', ');
      throw new TypeError(
        `${owner}.${action} takes its options as an object, ${owner}.${action}(${call}); got ${JSON.stringify(options)}.`,
      );
    }
    return send({ ...options, action, ...given });
  };
  const required = (call, what) => requiredArgument(`${owner}.${call}`, what);
  return {
    // `offsetMs` says the time as a distance instead.
    set(at, options) {
      if (at === undefined && options?.offsetMs === undefined) required('set(at)', 'a time');
      return request({ action: 'set', options, at });
    },
    shift: (by = required('shift(by)', 'a duration'), options) => request({ action: 'shift', options, by }),
    freeze: (options) => request({ action: 'freeze', options }),
    resume: (options) => request({ action: 'resume', options }),
    advance: (by = required('advance(by)', 'a duration'), options) => request({ action: 'advance', options, by }),
    records: (moves = required('records(moves)', 'a move'), options) =>
      request({ action: 'records', options, moves: [moves].flat() }),
    undo: (options) => request({ action: 'undo', options }),
    apply: (situation = required('apply(situation)', 'the name of a situation'), options) =>
      request({ action: 'apply', options, situation }),
    reset: (options) => request({ action: 'reset', options }),
  };
}
