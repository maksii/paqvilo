import { LAUNCH_OPTIONS, launchPersonaSession } from './runtime.mjs';
import { assertKnownOptions } from '../lib/known-options.mjs';
import { requiredArgument } from '../lib/required-argument.mjs';

export { createPersonaSession } from './runtime.mjs';

/** Creates a fresh Playwright BrowserContext with declared locale, time zone,
 * viewport and colour scheme, then installs the local identity cookie. Caller
 * owns context.close(); shared runtimes live until explicitly stopped. */
export async function createPersonaBrowserContext(
  browser = requiredArgument('createPersonaBrowserContext(browser, options)', 'a Playwright browser'),
  options = {},
) {
  const call = 'createPersonaBrowserContext(browser, options)';
  assertKnownOptions(call, options, [...LAUNCH_OPTIONS, 'browserOptions']);
  const { opened, description } = await launchPersonaSession(options, call);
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
