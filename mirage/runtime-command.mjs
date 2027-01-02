// Common entry points for commands operating on an existing Mirage runtime.
import { helpText } from '../lense/cli-contract.mjs';
import { reportCliError } from './cli-output.mjs';
import { parseToolCommand } from './tool-options.mjs';
import { mirageToolHelp } from './tool-registry.mjs';

/** The running runtime that --origin, --project or the options of a catalogue site select. */
export async function connect({ origin, project, ...selection }) {
  const { connectRuntime } = await import('./testing/runtime.mjs');
  if (origin || project) return connectRuntime({ origin, project });
  const { standaloneSiteOrigin } = await import('./lib/site-runtime.mjs');
  const { config, site, env, repo, 'source-profile': sourceProfile } = selection;
  return connectRuntime({ origin: await standaloneSiteOrigin(selection), config, site, env, repo, sourceProfile });
}

/**
 * The exit code of a command: what `run` resolves to when that is a number, else 0; 1 for a failure, which is reported,
 * with `ownCode` under the error's own code.
 */
export async function runtimeCommand(
  name,
  run,
  args,
  { stdout = process.stdout, stderr = process.stderr, allowPositionals = true, ownCode = false } = {},
) {
  try {
    const parsed = parseToolCommand(name, args, { allowPositionals });
    // Returns nothing, so that `return print(…)` in a command is no exit code.
    const print = (line) => {
      stdout.write(`${line}\n`);
    };
    if (parsed.values.help) print(helpText(mirageToolHelp(name), parsed.values.json).trimEnd());
    else {
      const code = await run(parsed, print);
      if (Number.isInteger(code)) return code;
    }
    return 0;
  } catch (error) {
    // The runtime words its own refusals; the client's text only adds the HTTP status to them.
    const refusal = error.response?.error?.message;
    const failure = refusal ? Object.assign(new Error(refusal), { code: error.code }) : error;
    reportCliError(failure, { args, stdout, stderr, ownCode });
    return 1;
  }
}
