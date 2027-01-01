import { assertKnownOptions } from '../lib/known-options.mjs';
import { requiredArgument } from '../lib/required-argument.mjs';
import { runtimeFailure } from './transport-failure.mjs';
// Shared sign-in helpers for tests and tools that request portal routes as a persona.
// Portal routes take their identity from the paqvilo-mirage-auth session cookie only (anonymous
// without it); see mirage/docs/sim-administration.md, "Sign-in and sessions".

/**
 * Request headers for fetch() calls signed in as a contact (an active local contact),
 * or with `{ roles }` as a manual role override: `{ cookie: "paqvilo-mirage-auth=…" }`.
 */
export function signInHeaders(
  simulator = requiredArgument('signInHeaders(simulator, contactId)', 'a simulator handle'),
  contactId,
  options = {},
) {
  assertKnownOptions('signInHeaders(simulator, contactId, options)', options, ['roles', 'browserSession']);
  return { cookie: simulator.signIn(contactId, options).cookieHeader };
}

/**
 * Sign a Playwright browser context in through the session API. The context's request
 * client shares its cookies, so every page of the context is signed in afterwards.
 * Returns the session description (`{ signedIn, contactId, name, roles, … }`).
 */
export async function signInContext(
  context = requiredArgument('signInContext(context, simulator, contactId)', 'a Playwright browser context'),
  simulator = requiredArgument('signInContext(context, simulator, contactId)', 'a simulator handle'),
  contactId,
  options = {},
) {
  assertKnownOptions('signInContext(context, simulator, contactId, options)', options, ['roles']);
  // The administration token of the handle. A state report names the same one, and is a copy of the whole state: it is
  // asked only of a handle that names no token of its own.
  const csrf = simulator.csrf ?? simulator.state().csrf;
  let response;
  try {
    response = await context.request.post(`${simulator.url}/_sim/api/session/sign-in`, {
      headers: { 'x-sim-csrf': csrf },
      data: { contactId, ...(options.roles ? { roles: options.roles } : {}) },
    });
  } catch (error) {
    throw runtimeFailure(error, { origin: simulator.url });
  }
  if (!response.ok())
    throw new Error(`Sign-in as ${contactId} failed with HTTP ${response.status()}: ${await response.text()}`);
  return response.json();
}
