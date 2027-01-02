import { startedAsProgram } from './cli-output.mjs';
import { runDotnetBuildsCommand } from './dotnet-builds-command.mjs';

if (startedAsProgram(import.meta.url)) process.exitCode = await runDotnetBuildsCommand(process.argv.slice(2));
