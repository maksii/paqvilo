// The `browser` settings contract of the catalogue and of a Mirage project file: validation only, no browser. It imports
// only the merge rules, so that the settings table (mirage/lib/config-keys.mjs) can use it.
import path from 'node:path';
import { deepMerge } from '../mirage/lib/merge-settings.mjs';
import { expectedKeys } from '../mirage/lib/close-matches.mjs';

/** Every browser setting with its default; the keys are the accepted keys. */
export const BROWSER_DEFAULTS = Object.freeze({
  channel: 'msedge',
  headless: false,
  profileDir: '.paqvilo/profiles',
  profile: null,
  userDataDir: null,
  profileDirectory: null,
  cdpUrl: null,
  debugPort: null,
  bypassCSP: false,
});
export const BROWSER_CHANNELS = Object.freeze(['msedge', 'chrome', 'chromium']);

export function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be a mapping`);
}

export function keys(value, allowed, name) {
  object(value, name);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new Error(`Unknown setting ${name}.${key}${expectedKeys(allowed)}`);
}

export function string(value, name) {
  // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value))
    throw new Error(`${name} must be a non-empty string without control characters`);
}

export function boolean(value, name) {
  if (typeof value !== 'boolean') throw new Error(`${name} must be true or false`);
}

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function browserProfile(value, name = 'browser.profile') {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value) || WINDOWS_DEVICE.test(value)) {
    throw new Error(
      `${name} must contain 1 to 64 letters, numbers, underscores or hyphens and cannot be a Windows device name`,
    );
  }
}

export function browserProfileDirectory(value, name = 'browser.profileDirectory') {
  string(value, name);
  if (
    value.length > 255 ||
    /[\\/<>:"|?*]/.test(value) ||
    /[. ]$/.test(value) ||
    value === '.' ||
    value === '..' ||
    WINDOWS_DEVICE.test(value)
  ) {
    throw new Error(
      `${name} must be one safe directory name, such as Default or Profile 1, without paths or Windows device names`,
    );
  }
}

export function browserUserDataDir(value, name = 'browser.userDataDir') {
  string(value, name);
}

export function httpUrl(value, name, protocols = ['http:', 'https:']) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (!protocols.includes(url.protocol) || !url.hostname || url.username || url.password || /[\s\\]/.test(value)) {
    throw new Error(`${name} must be an ${protocols.join('/')} URL without credentials or whitespace`);
  }
  return url;
}

export function debugPort(value) {
  if (value === null || value === 0) return null;
  if (!Number.isInteger(value) || value < 1 || value > 65535)
    throw new Error('browser.debugPort must be an integer from 0 to 65535 (0 or null = off)');
  return value;
}

/**
 * A running everyday browser can be named instead of its endpoint: the browser writes the endpoint of its remote
 * debugging switch (edge://inspect or chrome://inspect, "Allow remote debugging for this browser instance") to the
 * DevToolsActivePort file of its normal user-data directory, and the attachment reads it from there.
 */
export const ATTACH_CHANNELS = [
  'msedge',
  'msedge-beta',
  'msedge-dev',
  'msedge-canary',
  'chrome',
  'chrome-beta',
  'chrome-dev',
  'chrome-canary',
];

// Each of these names the browser profile to use, so only one of them can apply.
const PROFILE_SELECTORS = ['profile', 'userDataDir', 'cdpUrl'];
export const selectsBrowserProfile = (browser) => PROFILE_SELECTORS.some((key) => browser?.[key]);

/** The browser settings `lower` without the profile selection that a layer over them (`over`) replaces with another. */
export function withoutReplacedBrowser(lower, over) {
  if (!selectsBrowserProfile(over)) return lower;
  const replaced = PROFILE_SELECTORS.filter((key) => lower?.[key] && !over[key]);
  if (!replaced.length) return lower;
  // profileDirectory names a profile inside the replaced selection.
  return { ...lower, ...Object.fromEntries([...replaced, 'profileDirectory'].map((key) => [key, null])) };
}

/** browser.cdpUrl is a debugging endpoint URL or the channel name of a running everyday browser. */
export function validateCdpUrl(value, name = 'browser.cdpUrl') {
  if (!ATTACH_CHANNELS.includes(value)) httpUrl(value, name, ['http:', 'https:', 'ws:', 'wss:']);
}

/** Validates the complete browser settings: the defaults with a file's values over them. */
export function validateBrowser(browser) {
  keys(browser, Object.keys(BROWSER_DEFAULTS), 'browser');
  string(browser.channel, 'browser.channel');
  boolean(browser.headless, 'browser.headless');
  boolean(browser.bypassCSP, 'browser.bypassCSP');
  string(browser.profileDir, 'browser.profileDir');
  if (browser.profile !== null) browserProfile(browser.profile);
  if (browser.userDataDir !== null) browserUserDataDir(browser.userDataDir);
  if (browser.profileDirectory !== null) browserProfileDirectory(browser.profileDirectory);
  debugPort(browser.debugPort);
  if (browser.cdpUrl !== null) validateCdpUrl(browser.cdpUrl);
}

/**
 * The `browser` mapping of a project file: any of the settings, checked as the catalogue checks its own. The result
 * keeps only the settings the file gives, for the layers over and under it; folders become absolute with `base`.
 */
export function projectBrowserSettings(value, label = 'browser', base = undefined) {
  if (value == null) return null;
  object(value, label);
  validateBrowser(deepMerge(BROWSER_DEFAULTS, value));
  if (value.channel !== undefined && !BROWSER_CHANNELS.includes(value.channel))
    throw new Error(`${label}.channel must be ${BROWSER_CHANNELS.join(', ')}`);
  const settings = { ...value };
  if (base)
    for (const key of ['profileDir', 'userDataDir'])
      if (settings[key] != null) settings[key] = path.resolve(base, settings[key]);
  return settings;
}
