// The clock of a runtime whose caller gave none: the time of the computer until a person moves it (time-control.mjs).
// Nothing else changes it, and it tells its listeners once about each change (runtime-clock.mjs onClockChange).

/** `real`: the time of the computer in epoch milliseconds; tests pass their own. */
export function createServerClock({ real = () => Date.now() } = {}) {
  const listeners = new Set();
  let offset = 0,
    frozenAt = null,
    version = 0,
    tokensReal = false;
  const now = () => frozenAt ?? real() + offset;
  const clock = {
    now,
    real,
    get version() {
      return version;
    },
    get moved() {
      return frozenAt !== null || offset !== 0;
    },
    get frozen() {
      return frozenAt !== null;
    },
    /** The time that tokens are dated and checked with (`time.tokens`). */
    tokenNow: () => (tokensReal ? real() : now()),
    setTokensReal(value) {
      tokensReal = value === true;
    },
    state: () => ({
      moved: clock.moved,
      frozen: frozenAt !== null,
      offsetMs: frozenAt === null ? offset : frozenAt - real(),
      at: now(),
    }),
    /**
     * Moves the time: `at` stops it there, `offsetMs` lets it run at that distance from the real time. Returns the event.
     * A change that changes nothing raises none.
     */
    change({ at = null, offsetMs = 0 }, reason) {
      const previous = now();
      if (at === frozenAt && (at !== null || offsetMs === offset)) return null;
      frozenAt = at;
      offset = at === null ? offsetMs : 0;
      version += 1;
      const event = Object.freeze({
        previous,
        current: now(),
        frozen: clock.frozen,
        moved: clock.moved,
        reason,
        version,
      });
      const told = [...listeners]; // a listener may stop listening
      told.forEach((listener) => listener(event));
      return event;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return Object.freeze(clock);
}

/**
 * The Date header of a listener's answers follows a moved clock. A browser reads the Expires of a cookie and of a cached file
 * against the Date of the same answer, so both stay in the time of the server.
 */
export function dateResponses(server, clock) {
  server.prependListener('request', (req, res) => {
    if (clock?.moved) res.setHeader('date', new Date(clock.now()).toUTCString());
  });
  return server;
}

/** What a person should know while the time is moved, for the diagnostics and the preflight; empty for the computer's time. */
export const movedTimeFindings = (clock) =>
  clock?.moved
    ? [
        {
          code: 'SERVER_TIME_MOVED',
          severity: 'info',
          message:
            "The server time is moved. C# plug-ins, C# code of custom connectors and Azure Functions still read the computer's time in DateTime.Now and DateTime.UtcNow; a plug-in finds the server time in OperationCreatedOn of its context. Return to the setting with: paqvilo mirage time reset",
        },
      ]
    : [];
