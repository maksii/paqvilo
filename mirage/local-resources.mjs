import { startedAsProgram } from './cli-output.mjs';
import { runLocalResourcesCommand } from './local-resources-command.mjs';

if (startedAsProgram(import.meta.url)) process.exitCode = await runLocalResourcesCommand(process.argv.slice(2));
