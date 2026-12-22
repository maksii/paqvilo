import { reportResult } from '../lense/cli-contract.mjs';
import { reportCliError, startedAsProgram } from './cli-output.mjs';
import { parseToolArgs } from './tool-options.mjs';
import { mirageToolHelp } from './tool-registry.mjs';
import { verifyStateStorage } from './lib/state-storage-check.mjs';

startedAsProgram(import.meta.url);
try {
  const values = parseToolArgs('verify-storage', process.argv.slice(2));
  if (values.help) console.log(mirageToolHelp('verify-storage').trimEnd());
  else console.log(JSON.stringify(reportResult(await verifyStateStorage())));
} catch (error) {
  reportCliError(error);
  process.exitCode = 1;
}
