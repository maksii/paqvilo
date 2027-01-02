// Tokens of the authority in another runtime (dataverse.trustedAuthority) are checked with this runtime's clock. When the
// two clocks stand more than the usual tolerance apart, no such token can be valid here, and this says so.
import { onClockChange, realNow, tokenNow } from './runtime-clock.mjs';

/** The answer with the public keys carries the time that tokens get, when it is not the time of the computer. */
export const TOKEN_TIME_HEADER = 'x-mirage-token-time';
/** How far the clocks of a token's issuer and reader may stand apart. */
export const TOKEN_SKEW_MS = 300_000;
const SETTLE_MS = 200;

/** The headers of the key answer; none while tokens have the time of the computer. */
export function tokenTimeHeaders(clock) {
  const time = tokenNow(clock);
  return Math.abs(time - realNow(clock)) < 1000 ? {} : { [TOKEN_TIME_HEADER]: new Date(time).toISOString() };
}

/**
 * `clock`: the store's clock; `read()`: the authority's token time as `{ time }` (null: the time of the computer), rejects
 * while it does not answer; `report(finding)`: called once for each difference.
 */
export function watchAuthorityTime({ clock, authority, read, report }) {
  let timer = null,
    last = 0,
    closed = false;
  const compare = (time) => {
    const own = tokenNow(clock),
      apart = Math.round((own - (time ?? realNow(clock))) / 1000);
    const differs = Math.abs(apart) * 1000 > TOKEN_SKEW_MS,
      minutes = differs ? Math.round(apart / 60) : 0,
      told = last === minutes;
    last = minutes;
    if (!differs || told) return null;
    const finding = {
      code: 'AUTHORITY_TIME_DIFFERS',
      severity: 'warning',
      message:
        `The server time of this organization is ${Math.abs(minutes)} minutes ${minutes < 0 ? 'behind' : 'ahead of'} the authority ${authority} of its tenant, so it refuses the authority's tokens as expired or not yet valid. ` +
        'Move all organizations of the tenant together: paqvilo mirage time set WHEN with --config FILE and without --site. ' +
        'With time.tokens: real in every organization, tokens keep the time of the computer.',
    };
    report(finding);
    return finding;
  };
  const check = async () => {
    try {
      const { time } = await read();
      if (!closed) compare(time);
    } catch {
      // The authority does not answer now; the first token that needs its keys says so.
    }
  };
  // An advance makes many changes: one look after the last.
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(check, SETTLE_MS);
    timer.unref?.();
  };
  const stop = onClockChange(clock, later);
  return {
    check,
    later,
    compare,
    close() {
      closed = true;
      clearTimeout(timer);
      stop();
    },
  };
}
