import { startedAsProgram } from './cli-output.mjs';
import { runPluginsCommand } from './plugins-command.mjs';

if (startedAsProgram(import.meta.url)) process.exitCode = await runPluginsCommand(process.argv.slice(2));
