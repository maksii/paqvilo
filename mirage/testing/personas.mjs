import { assertKnownOptions } from '../lib/known-options.mjs';
import { connectRuntime } from './runtime.mjs';
import { createPortalSession } from './sessions.mjs';
import { requiredArgument } from '../lib/required-argument.mjs';

/** What a launch says about the persona itself. */
export const LAUNCH_NAMES = Object.freeze(['personaKey', 'scenario', 'instanceKey', 'returnUrl']);
const LAUNCH_OPTIONS = ['origin', 'config', 'site', ...LAUNCH_NAMES, 'fetchImpl', 'timeoutMs'];

async function launch(options, call) {
  const { origin, config, site, fetchImpl, personaKey, scenario, instanceKey, returnUrl } = options;
  if (!personaKey && !scenario) requiredArgument(call, 'personaKey or scenario');
  if (personaKey && scenario) throw new Error(`${call} requires either personaKey or scenario, not both.`);
  const parent = await connectRuntime({
    origin,
    config,
    site,
    fetchImpl,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const report = await parent.personas({ allGroups: true });
  const definition = report.personas.find(
    (p) => p.key === (scenario ? report.scenarios.find((s) => s.id === scenario)?.persona : personaKey),
  );
  const opened = await parent.launchPersona({ personaKey, scenario, instanceKey, returnUrl });
  const { cookieHeader, ...description } = opened;
  return { parent, opened, description: { ...description, extensions: definition?.extensions ?? {} } };
}

/** A cookie-isolated HTTP visitor selected by catalogue key or scenario. The
 * returned client uses the actual context origin, never a hard-coded port.
 * close() ends only this visitor; context disposal is an explicit parent API. */
export async function createPersonaSession(options = {}) {
  const call = 'createPersonaSession(options)';
  assertKnownOptions(call, options, [...LAUNCH_OPTIONS, 'roles', 'id', 'signal']);
  const { opened, description } = await launch(options, call);
  const { roles, id, signal, fetchImpl, timeoutMs } = options;
  const { origin, contactId } = opened;
  const client = await createPortalSession({ origin, contactId, roles, id, signal, fetchImpl, timeoutMs });
  return Object.freeze({ ...client, persona: description });
}

/** Creates a fresh Playwright BrowserContext with declared locale, time zone,
 * viewport and colour scheme, then installs the local identity cookie. Caller
 * owns context.close(); shared runtimes live until explicitly stopped. */
export async function createPersonaBrowserContext(
  browser = requiredArgument('createPersonaBrowserContext(browser, options)', 'a Playwright browser'),
  options = {},
) {
  const call = 'createPersonaBrowserContext(browser, options)';
  assertKnownOptions(call, options, [...LAUNCH_OPTIONS, 'browserOptions']);
  const { opened, description } = await launch(options, call);
  const context = await browser.newContext({ ...opened.browser, ...options.browserOptions });
  try {
    // A long session cookie arrives as its chunks (name=chunks:<n>; nameC1=…), each its own cookie.
    await context.addCookies(
      opened.cookieHeader.split('; ').map((pair) => {
        const separator = pair.indexOf('=');
        return {
          name: pair.slice(0, separator),
          value: pair.slice(separator + 1),
          url: opened.origin,
          httpOnly: true,
          sameSite: 'Lax',
        };
      }),
    );
    return { context, origin: opened.origin, startPath: opened.path, url: opened.url, persona: description };
  } catch (cause) {
    await context.close();
    throw cause;
  }
}
