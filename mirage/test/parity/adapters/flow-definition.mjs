// Adapter for the flow-definition surface: a recorded cloud flow definition (Button trigger) -> Mirage's flow runtime ->
// the status and outputs of every recorded action. Only `input.definition` drives the run; its actions are the ones the
// recording ran, and the outputs are read from the run's own action results. The recorded runs were started by hand from
// the maker portal, which waits for no Response: a background run here.
import { executeFlowDefinition } from '../../../lib/flow-runtime.mjs';

/**
 * Runs one recorded definition.
 * @param {{ definition: object }} input the recorded definition
 * @returns {Promise<Record<string, { status: string, outputs: unknown }>>} each action's status and outputs
 */
export default async function run({ definition }) {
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
