// paqvilo mirage time: shows and changes the server time of a running local runtime and moves the dates of its records
// (mirage/docs/time.md). The runtime is --origin (loopback only), the one discovered for --project FILE, or the one of the
// catalogue site. Changes go through POST /_sim/api/time and last as long as the runtime's state.
import { startedAsProgram } from './cli-output.mjs';
import { runTimeCommand } from './time-command.mjs';

if (startedAsProgram(import.meta.url)) process.exitCode = await runTimeCommand(process.argv.slice(2));
