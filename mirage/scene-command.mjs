import { reportResult, unknownNameError } from '../lense/cli-contract.mjs';
import { printable } from '../lense/printable.mjs';
import { connect, runtimeCommand } from './runtime-command.mjs';
import { checkSceneSyntax } from './scene-options.mjs';
import { assertToolPaths } from './tool-options.mjs';

async function namedScene(scenes, id) {
  const listed = await scenes.list();
  const scene = listed.scenes.find((entry) => entry.id === id);
  if (scene) return scene;
  throw unknownNameError(`Unknown scene ${JSON.stringify(id)}. Run paqvilo mirage scene list for the IDs.`, {
    kind: 'scene',
    name: id,
    names: listed.scenes.map((entry) => entry.id),
  });
}

async function execute(scenes, action, id, runId) {
  if (id === undefined) return scenes.list();
  if (action === 'start') return scenes.start(id);
  if (action === 'stop' && runId !== undefined) return scenes.stop(id, runId);
  const scene = await namedScene(scenes, id);
  if (action === 'status') return { scene };
  // Pass the observed ID even when the user omitted it. A later run must survive a delayed stop.
  if (!scene.run) throw new Error(`Scene ${id} has no active run.`);
  if (scene.run.finishedAt) throw new Error('This scene run is no longer active.');
  return scenes.stop(id, scene.run.runId);
}

function sceneLine({ id, name, run }) {
  const title = `${id}  ${name}`;
  if (!run) return `${title}  idle`;
  const progress = run.total ? ` ${run.completed}/${run.total}` : '';
  return `${title}  ${run.status}${progress}  ${run.runId}  ${run.message}`.trimEnd();
}

async function run({ values, positionals }, print) {
  checkSceneSyntax(positionals, values);
  assertToolPaths('scene', values);
  const [action, id] = positionals;
  const client = await connect(values);
  const result = await execute(client.scenes, action, id, values['run-id']);
  if (values.json) return print(JSON.stringify(reportResult({ command: action, origin: client.origin, ...result })));
  const scenes = result.scenes ?? [result.scene];
  if (!scenes.length) return print('No scenes.');
  for (const scene of scenes) print(printable(sceneLine(scene)));
}

export const runSceneCommand = (args, streams) => runtimeCommand('scene', run, args, { ...streams, ownCode: true });
