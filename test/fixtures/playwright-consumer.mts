// A strict TypeScript consumer that passes objects of its own Playwright. test/public-types.test.mjs compiles it with the
// pinned version and with an invented other one, whose classes are not assignable to those of the pinned version.
import { chromium, devices } from 'playwright-core';
import type { Browser, BrowserContext, BrowserContextOptions, Frame, LaunchOptions, Locator, Page } from 'playwright-core';
import type { PowerPagesSimulator } from 'paqvilo/mirage';
import {
  assertRichText,
  browserLaunchOptions,
  type BrowserLaunchOptions,
  captureLaunchOptions,
  editRichText,
  observeBrowserPolicyDiagnostics,
  observeContext,
  observeContextLifecycle,
  observePageLifecycle,
  resolveRichTextMode,
  richTextBody,
  runAcceptance,
  settleHostModal,
  windowsLaunchOptions,
} from 'paqvilo/mirage/acceptance';
import { connectRuntime, createPersonaBrowserContext, signInContext } from 'paqvilo/mirage/testing';

const origin = 'http://127.0.0.1:8787';
const acceptance = { localUrl: origin, outputDir: './evidence', flows: [] };

export async function pages(context: BrowserContext, page: Page, frame: Frame) {
  await observeContext(context, { origin });
  const sourceGuard = { file: 'web-files/widget.js', contains: /footer/ };
  const expectedConsole = [{ message: 'Sample', evidence: 'invented', sourceGuard }];
  await observeContext(context, { origin, expectedConsole, sourceRoots: ['portal'], strict: true });
  await observeContext(context, {
    origin,
    // @ts-expect-error a guard looks for something
    expectedConsole: [{ message: 'Sample', evidence: 'invented', sourceGuard: { file: 'web-files/widget.js' } }],
  });
  await observeContextLifecycle(context, { origin });
  await observePageLifecycle(page, { origin });
  await observeBrowserPolicyDiagnostics(page, { origin });
  await resolveRichTextMode(frame, 'x_note');
  await editRichText(page, 'x_note', 'text');
  await assertRichText(frame, 'x_note', 'text', { mode: await editRichText(frame, 'x_note', 'text') });
  await settleHostModal(frame);
  await settleHostModal(page);
  // The locator has the type of the page's own Playwright.
  const bodies: Locator[] = [richTextBody(page, 'x_note'), richTextBody(frame, 'x_note', { mode: 'native' })];
  // @ts-expect-error a page is not a context
  await observeContext(page, { origin });
  // @ts-expect-error a context is not a page
  await observePageLifecycle(context, { origin });
  return bodies;
}

export async function signIn(browser: Browser, context: BrowserContext, simulator: PowerPagesSimulator) {
  await signInContext(context, simulator, 'invented');
  const runtime = await connectRuntime({ origin });
  await runtime.signIn(context, { contactId: 'invented' });
  await runtime.signOut(context);
  const browserOptions: BrowserContextOptions = { locale: 'en-GB' };
  const opened = await createPersonaBrowserContext(browser, { personaKey: 'reader', browserOptions });
  // @ts-expect-error locale
  await createPersonaBrowserContext(browser, { personaKey: 'reader', browserOptions: { lcale: 'en-GB' } });
  const own: BrowserContext = opened.context;
  return own;
}

export async function launch(options: LaunchOptions, persistent: BrowserContextOptions) {
  await chromium.launch(browserLaunchOptions({ ...devices['Desktop Edge'], ...options }));
  await chromium.launch(windowsLaunchOptions(options));
  await chromium.launch(captureLaunchOptions('msedge', 9222));
  await chromium.launchPersistentContext('./profile', browserLaunchOptions({ ...persistent, viewport: null }));
  await runAcceptance({ ...acceptance, prepareContext: (context: BrowserContext) => context.tracing.start() });
  await runAcceptance({ ...acceptance, prepareContext: (context) => context.tracing.start() });
  // @ts-expect-error headless
  browserLaunchOptions({ hedless: true });
  const accepted: BrowserLaunchOptions = options;
  return accepted;
}

export async function filters() {
  const runtime = await connectRuntime({ origin });
  await runtime.trace.query({ entity: 'x_item', from: new Date(0), pageSize: 10 });
  await runtime.trace.query(new URLSearchParams('entity=x_item'));
  await runtime.audit({ traceId: ['invented'], page: 2 });
  await runtime.records('x_item', { $filter: 'x_name eq @name', '@name': "'Invented'" });
  // @ts-expect-error summary
  await runtime.state({ sumary: true });
  // @ts-expect-error limit
  await runtime.logs({ limt: 1 });
  // @ts-expect-error entity
  await runtime.trace.spans({ entty: 'x_item' });
  // @ts-expect-error uploadedAssemblies
  await runtime.setOperations({}, { uploadedAssemblys: 'clr' });
}
