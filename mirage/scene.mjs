import { startedAsProgram } from './cli-output.mjs';
import { runSceneCommand } from './scene-command.mjs';

if (startedAsProgram(import.meta.url)) process.exitCode = await runSceneCommand(process.argv.slice(2));
