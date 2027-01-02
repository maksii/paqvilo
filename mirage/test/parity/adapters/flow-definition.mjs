// Adapter for the flow-definition surface: a recorded cloud flow definition (Button trigger) -> Mirage's flow runtime ->
// the status and outputs of every recorded action. Only `input.definition` drives the run; its actions are the ones the
// recording ran, and the outputs are read from the run's own action results. The recorded runs were started by hand from
// the maker portal, which waits for no Response: a background run here. A case with a lane was recorded through the callback
// URL of an HTTP request trigger (upstream-flow-replay.mjs), except these two:
//   { lane: 'rows', ... }               the rows of the Dataverse connector and of a row trigger (flow-rows-replay.mjs)
//   { lane: 'terminate', definition }   whether the flow can be turned on, and the message its Terminate action ends with
import { executeFlowDefinition } from '../../../lib/flow-runtime.mjs';
import { openFlowRowsReplay } from '../flow-rows-replay.mjs';
import { openUpstreamFlowReplay } from '../upstream-flow-replay.mjs';

/**
 * Runs one recorded definition.
 * @param {{ definition: object }} input the recorded definition
 * @returns {Promise<Record<string, { status: string, outputs: unknown }>>} each action's status and outputs
 */
async function run({ definition }) {
  const answer = await executeFlowDefinition({
    definition: structuredClone(definition),
    input: {},
    context: { background: true },
  });
  return Object.fromEntries(
    Object.keys(definition.actions).map((name) => {
      const { status, outputs } = answer.actions[name];
      return [name, { status, outputs }];
    }),
  );
}

/** A flow that cannot be turned on answers why. Mirage refuses it when it would start, with the same text. */
async function terminated({ definition }) {
  try {
    await executeFlowDefinition({ definition: structuredClone(definition), input: {}, context: { background: true } });
  } catch (error) {
    if (error.code === 'LocalFlowUnsupported') return { turnedOn: false, refusal: error.message, run: null };
    if (error.code !== 'LocalFlowTerminated') throw error;
    return { turnedOn: true, refusal: null, run: { status: error.failedAction.status, message: error.message } };
  }
  throw new Error('The flow ended without its Terminate action.');
}

/** One session for a case file: the host a lane needs opens when a case first needs it. */
export function open() {
  const hosts = new Map();
  const host = (name, start) => {
    if (!hosts.has(name)) hosts.set(name, start());
    return hosts.get(name);
  };
  return {
    run: async (input) => {
      if (!input.lane) return run(input);
      if (input.lane === 'terminate') return terminated(input);
      const replay = input.lane === 'rows' ? host('rows', openFlowRowsReplay) : host('http', openUpstreamFlowReplay);
      return (await replay).run(input);
    },
    close: async () => {
      for (const opened of hosts.values()) await (await opened).close();
    },
  };
}
