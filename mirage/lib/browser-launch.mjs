import { assertKnownOptions } from './known-options.mjs';
/**
 * Resolve the browser channel used by owned Mirage browser runs.
 * `chromium` uses Playwright's installed browser; Windows defaults to Edge.
 */
export function browserChannel({ platform = process.platform, env = process.env, ...unknown } = {}) {
  assertKnownOptions('browserChannel(options)', unknown, ['platform', 'env']);
  return env.PAQVILO_BROWSER || (platform === 'win32' ? 'msedge' : 'chromium');
}

// Hang guard for a browser launch or CDP attach: stops only a start that never answers.
export const BROWSER_HANG_GUARD_MS = 120_000;

// Reviewed Playwright 1.66.1 defaults. Anonymous capture extends this one switch;
// the pinned-default regression compares the complete list with Playwright itself.
export const CHROMIUM_DISABLED_FEATURES = Object.freeze([
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'HttpsUpgrades',
  'HttpsFirstBalancedModeAutoEnable',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'SuppressFullscreenFromUnfocusedView',
  'ThirdPartyStoragePartitioning',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'TcpPortRandomizationWin',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'PreconnectToSearch',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
]);
export const CHROMIUM_DEFAULT_DISABLED_FEATURES = '--disable-features=' + CHROMIUM_DISABLED_FEATURES.join(',');

/** An anonymous capture extends the upstream feature switch without changing its numeric CDP port. */
export function captureLaunchOptions(channel, port, platform = process.platform) {
  const options = {
    headless: true,
    timeout: BROWSER_HANG_GUARD_MS,
    ...(channel !== 'chromium' ? { channel } : {}),
    args: [`--remote-debugging-port=${port}`],
  };
  // Edge otherwise signs a fresh Windows profile into the host account and adds
  // its Microsoft cookies. Replace exactly the upstream switch, retaining every
  // reviewed mitigation, and add only the anonymous-capture feature.
  if (platform === 'win32') {
    options.ignoreDefaultArgs = [CHROMIUM_DEFAULT_DISABLED_FEATURES];
    options.args.unshift(CHROMIUM_DEFAULT_DISABLED_FEATURES + ',msImplicitSignin');
  }
  return options;
}

// Everything chromium.launch() and chromium.launchPersistentContext() of the pinned Playwright accept, and the fields of
// its device descriptors, which callers spread into both (test/public-options.test.mjs compares the names with its types).
const PLAYWRIGHT_LAUNCH_OPTIONS = Object.freeze([
  'acceptDownloads',
  'args',
  'artifactsDir',
  'baseURL',
  'bypassCSP',
  'channel',
  'chromiumSandbox',
  'clientCertificates',
  'colorScheme',
  'contrast',
  'defaultBrowserType',
  'deviceScaleFactor',
  'downloadsPath',
  'env',
  'executablePath',
  'extraHTTPHeaders',
  'firefoxUserPrefs',
  'forcedColors',
  'geolocation',
  'handleSIGHUP',
  'handleSIGINT',
  'handleSIGTERM',
  'hasTouch',
  'headless',
  'httpCredentials',
  'ignoreDefaultArgs',
  'ignoreHTTPSErrors',
  'isMobile',
  'javaScriptEnabled',
  'locale',
  'locateOnlyVisible',
  'logger',
  'offline',
  'permissions',
  'proxy',
  'recordHar',
  'recordVideo',
  'reducedMotion',
  'screen',
  'serviceWorkers',
  'slowMo',
  'strictSelectors',
  'timeout',
  'timezoneId',
  'tracesDir',
  'userAgent',
  'viewport',
]);

// Playwright 1.66.1 includes the Windows TCP port randomization fix upstream.
// Forward caller options unchanged; overriding its entire default feature list would
// discard new upstream defaults on future supported releases.
export function windowsLaunchOptions(options = {}) {
  // Playwright refuses a value that is not an object itself; it ignores a misspelt name.
  if (options && typeof options === 'object' && !Array.isArray(options))
    assertKnownOptions('windowsLaunchOptions(options)', options, PLAYWRIGHT_LAUNCH_OPTIONS);
  return options;
}

/** Build Playwright launch options with the shared channel selection. */
export function browserLaunchOptions(options = {}, config = {}) {
  assertKnownOptions('browserLaunchOptions(options, config)', options, PLAYWRIGHT_LAUNCH_OPTIONS);
  const channel = options.channel ?? browserChannel(config);
  return windowsLaunchOptions({ ...options, channel: channel === 'chromium' ? undefined : channel });
}
