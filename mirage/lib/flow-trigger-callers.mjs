// "Who can trigger the flow?" of "When an HTTP request is received" (https://learn.microsoft.com/power-automate/oauth-authentication).
// An exported trigger holds the choice in inputs.triggerAuthenticationType: All (anyone with the URL), Tenant (any user in the
// tenant) or User (specific users, inputs.triggerAllowedUsers: e-mail addresses or object ids). A flow that is not open to
// anyone takes a bearer token of the tenant for the flow service; without a list, User means the whole tenant.
import { DataError } from './data-error.mjs';

const refusal = (status, code, message) => new DataError(message, status, code);
const namesOf = (users) =>
  [users ?? []]
    .flat()
    .flatMap((entry) => String(entry).split(/[;,\s]+/))
    .filter(Boolean)
    .map((name) => name.toLowerCase());

/** Whether the URL of a trigger with these resolved inputs is all that its caller needs. */
export const openToAnyone = (inputs) => String(inputs?.triggerAuthenticationType ?? 'All').toLowerCase() === 'all';

const OAUTH_REQUIRED = 'DirectApiAuthorizationRequired';
// The URL of an open trigger: its signature is the only scheme that it takes.
function checkSharedAccess(signature, token) {
  if (signature !== 'none') {
    if (token)
      throw refusal(
        401,
        'DirectApiRequestHasMoreThanOneAuthorization',
        "The request has SAS authentication scheme, 'Bearer' authorization scheme or internal token scheme. Only one scheme should be used.",
      );
    if (signature !== 'valid')
      throw refusal(401, 'AuthorizationFailed', 'The authentication credentials are not valid.');
  } else if (token)
    throw refusal(
      401,
      'OAuthAccessPolicyNotFound',
      "'Authorization' header is not allowed, The OAuth authentication policy is not enabled for the workflow.",
    );
  else throw refusal(401, OAUTH_REQUIRED, 'The request must be authenticated only by Shared Access scheme.');
}
function checkNamedCaller(inputs, verdict) {
  if (verdict.reason === 'missing')
    throw refusal(
      401,
      OAUTH_REQUIRED,
      'The OAuth authorization scheme is required. Please add authentication scheme and try again.',
    );
  const users =
      String(inputs.triggerAuthenticationType).toLowerCase() === 'user' ? namesOf(inputs.triggerAllowedUsers) : [],
    { oid, upn } = verdict.claims ?? {};
  if (
    !verdict.ok ||
    (users.length && ![oid, upn, verdict.email].some((name) => name && users.includes(String(name).toLowerCase())))
  )
    throw refusal(
      403,
      'MisMatchingOAuthClaims',
      'One or more claims either missing or does not match with the open authentication access control policy.',
    );
}

/**
 * Checks the caller of an HTTP Request trigger. `inputs` are the trigger's resolved inputs; `caller(header)` reads the
 * Authorization header as { ok, reason, claims, email } or a promise of it (dataverse-auth.mjs verifyBearer), or is null in a runtime that issues no
 * tokens; `signature` is that of the URL: 'valid', 'invalid' or 'none'. Answers whether the caller was checked, and throws when
 * it may not trigger the flow. The refusals are recorded (hosted flows, 2026-12-23, two runs), except for a runtime without
 * tokens: it does not read the header, and a trigger for named callers needs the signature of its URL there.
 */
export async function checkTriggerCaller(inputs, caller, { authorization, signature }) {
  const open = openToAnyone(inputs);
  if (!caller && !open) {
    if (signature !== 'valid')
      throw refusal(
        401,
        'DirectApiInvalidAuthorizationSignature',
        'The callback URL signature is not valid for this flow trigger.',
      );
    return false;
  }
  const verdict = (/^Bearer\b/i.test(authorization ?? '') && (await caller?.(authorization))) || {
    ok: false,
    reason: 'missing',
  };
  // The service refuses a token that it cannot verify before it reads the trigger, with a text instead of JSON.
  if (!verdict.ok && !['missing', 'audience'].includes(verdict.reason))
    throw Object.assign(refusal(401, 'Unauthorized', 'MISE unauthorized.'), { plainText: true });
  if (open) checkSharedAccess(signature, verdict.reason !== 'missing');
  else checkNamedCaller(inputs, verdict);
  return true;
}
