// paqvilo mirage operations: lists the backend operations of a running local runtime with their effective mode and what
// chose it, and changes modes (mirage/docs/operations.md). The runtime is --origin (loopback only), the one discovered for
// --project FILE, or the one of the catalogue site. Changes go through PATCH /_sim/api/operations and last as long as the
// runtime's state; sources and live environments are never written.
import { startedAsProgram } from './cli-output.mjs';
import { runOperationsCommand } from './operations-command.mjs';

if (startedAsProgram(import.meta.url)) process.exitCode = await runOperationsCommand(process.argv.slice(2));
