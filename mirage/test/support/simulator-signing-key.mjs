import { TOKEN_SIGNING_KEY } from '../../lib/organization-host.mjs';
import { testSigningKey } from './signed-in-dataverse.mjs';

/**
 * The options of a simulator whose Dataverse listener signs with the one pair of this process (testSigningKey) instead
 * of a pair it generates on its first token: the private option TOKEN_SIGNING_KEY of createSimulator. Options that turn
 * no listener on are returned as they are, so a file that never signs generates no pair. A test of the pair a listener
 * generates for itself starts its simulator without this.
 */
export const withTestSigningKey = (options) =>
  options.dataverse?.enabled ? { ...options, [TOKEN_SIGNING_KEY]: testSigningKey() } : options;
