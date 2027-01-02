// A definition can be malformed in a way that no check foresees, and judging it then throws. Such a fault belongs to that one
// flow: its report says so, naming the flow and the action, and every other flow is still judged.

/** Runs `judge` on the action `key`. What it throws keeps the key of the innermost action it was thrown for. */
export function judgedAction(key, judge) {
  try {
    return judge();
  } catch (error) {
    error.flowAction ??= key;
    throw error;
  }
}

/** What the report of the flow `name` says about a fault that judging it threw. */
export function unjudged(name, error) {
  const at = error.flowAction ? ` at action ${error.flowAction}` : '';
  return `Flow ${name} cannot be judged${at}: ${error.message}`;
}
