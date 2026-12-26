const failure = (code, message) => ({ kind: 'failure', code, message });
const protocolFailure = (message) => failure('LocalPluginProtocol', message);
/** A host that exits 74 could not bind the exact parent process incarnation that started it (plugin-clr-host.cs). */
export const hostExitFailure = (code, crash) =>
  code === 74
    ? failure('LocalPluginParentUnavailable', 'Owned CLR host cannot bind its parent process incarnation.')
    : { ...crash, hostExitCode: code };

/** A host that ends before it reports `ready` has run no plug-in: what it wrote to stderr says why it could not start. */
export function hostStartFailure(code, stderr) {
  const reason = stderr.trim();
  return hostExitFailure(
    code,
    failure(
      'LocalPluginHostUnavailable',
      `The CLR host ended (exit code ${code}) before it could run a plug-in${reason ? ': ' + reason : '.'}`,
    ),
  );
}
/** Reads a host's stderr to its end (plug-in console output never reaches it) and returns its first text. */
export function hostStderr(child) {
  let text = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    text = (text + chunk).slice(0, 2000);
  });
  return () => text;
}

/** Parse and validate a host line. Lines carry their invocation id; SDK callbacks from several plug-in threads queue. */
export function decodeClrMessage(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return { error: protocolFailure('CLR host returned an invalid protocol message.') };
  }
  if (!message || typeof message !== 'object' || Array.isArray(message))
    return { error: protocolFailure('CLR host returned an invalid protocol message.') };
  if (
    !['ready', 'rpc', 'result', 'failure', 'trace', 'telemetry', 'outbound-denied', 'debug-wait'].includes(message.kind)
  )
    return { error: protocolFailure('Unknown CLR host message.') };
  return { message };
}
