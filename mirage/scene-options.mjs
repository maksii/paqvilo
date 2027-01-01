import { unknownNameError } from '../lense/cli-contract.mjs';
import { checkedSceneId } from './lib/scene-id.mjs';
import { checkRuntimeSelection, TOOL_ACTIONS } from './tool-options.mjs';
import { mirageToolUsage } from './tool-registry.mjs';

/** Check syntax before resolving a project, looking up a site or reaching a runtime. */
export function checkSceneSyntax([action, id, ...extra], values) {
  if (!action) throw new Error(mirageToolUsage('scene'));
  if (!TOOL_ACTIONS.scene.includes(action))
    throw unknownNameError(`Unknown scene action "${action}". Choose list, start, status or stop.`, {
      kind: 'action',
      name: action,
      names: TOOL_ACTIONS.scene,
    });
  if (action === 'list' && id !== undefined) throw new Error('scene list takes options only.');
  if (extra.length) throw new Error(`scene ${action} takes only one scene ID.`);
  if (['start', 'stop'].includes(action) && !id) throw new Error(`scene ${action} requires a scene ID.`);
  if (id !== undefined) checkedSceneId(id);
  if (values['run-id'] !== undefined && action !== 'stop') throw new Error('--run-id is only supported by scene stop.');
  checkRuntimeSelection(values);
}
