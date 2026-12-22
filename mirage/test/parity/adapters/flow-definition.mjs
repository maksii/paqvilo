// Adapter for the flow-definition surface: a recorded cloud flow definition (Button trigger) -> Mirage's flow runtime ->
// the status and outputs of every recorded action. Only `input.definition` drives the run; its actions are the ones the
// recording ran, and the outputs are read from the run's own action results. The recorded runs were started by hand from
// the maker portal, which waits for no Response: a background run here. A case with a lane was recorded through the callback
// URL of an HTTP request trigger (upstream-flow-replay.mjs).
import { executeFlowDefinition } from '../../../lib/flow-runtime.mjs';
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

/** One session for a case file: the simulator behind the HTTP request trigger opens when a case first needs it. */
export function open() {
  let http;
  return {
    run: async (input) => (input.lane ? (await (http ??= openUpstreamFlowReplay())).run(input) : run(input)),
    close: async () => (await http)?.close(),
  };
}
