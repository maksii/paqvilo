// What an acceptance runner reads from a local runtime before and while it trusts it.
import { loopback } from './acceptance-evidence.mjs';
import { requiredArgument } from './required-argument.mjs';

const CALL = 'assertLocalRuntime(state, origin)';

/**
 * Throws unless `state` (the body of `GET /__sim/api/state`) describes a runtime that answers from local data only and
 * `origin` is a loopback address. A live data or page provider, or one live endpoint, is refused.
 */
export function assertLocalRuntime(
  state = requiredArgument(CALL, 'a runtime state'),
  origin = requiredArgument(CALL, 'the origin of the runtime'),
) {
  loopback(origin);
  const config = state?.config;
  if (
    config?.mode !== 'local' ||
    config.pageMode !== 'local' ||
    config.endpoints?.some((endpoint) => endpoint.mode === 'live')
  )
    throw new Error('Local acceptance requires local data/page providers and no live endpoint routing.');
}
