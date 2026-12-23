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

/**
 * Checks the caller of an HTTP Request trigger. `inputs` are the trigger's resolved inputs; `caller(header)` reads the
 * Authorization header as { ok, reason, claims, email } (dataverse-auth.mjs verifyBearer), or is null in a runtime that issues no
 * tokens. Answers whether the caller was checked, and throws when it may not trigger the flow. The status and code of a
 * refusal are not recorded.
 */
export function checkTriggerCaller(inputs, caller, authorization) {
  if (openToAnyone(inputs)) return true;
  if (!caller) return false;
  const verdict = caller(authorization);
  if (!verdict.ok && verdict.reason !== 'audience')
    throw refusal(
      401,
      'DirectApiAuthorizationRequired',
      'This flow needs an access token of its tenant for https://service.flow.microsoft.com/.',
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
  return true;
}
