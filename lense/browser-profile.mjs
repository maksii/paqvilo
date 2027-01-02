import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BROWSER_HANG_GUARD_MS } from '../mirage/lib/browser-launch.mjs';
import { bounded } from './browser-guard.mjs';

/** A launch port cannot identify a browser reached through an existing CDP endpoint. */
export function validateDebuggerMode(cdpUrl, debugPort) {
  if (cdpUrl && debugPort) {
    throw new Error(
      'browser.debugPort (--debug-port / PAQVILO_DEBUG_PORT) cannot be combined with browser.cdpUrl (--cdp-url / PAQVILO_CDP_URL). Clear browser.debugPort or use PAQVILO_DEBUG_PORT=0 (--debug-port 0 for dev), then attach your debugger to the existing CDP endpoint. A launch port cannot select an attached browser.',
    );
  }
}

/** Selection metadata only: never reads cookies, browser preferences or stored account details. */
export function browserProfileInfo(cfg, overrideDir) {
  const b = cfg.browser;
  if (overrideDir !== undefined)
    return {
      kind: 'temporary',
      name: null,
      channel: b.channel,
      userDataDir: path.resolve(overrideDir),
      profileDirectory: 'Default',
    };
  if (b.cdpUrl)
    return {
      kind: 'attached',
      name: b.profileDirectory ?? null,
      channel: null,
      userDataDir: null,
      profileDirectory: b.profileDirectory ?? null,
    };
  if (b.userDataDir)
    return {
      kind: 'external',
      name: b.profileDirectory ?? 'Default',
      channel: b.channel,
      userDataDir: path.resolve(cfg.configDir, b.userDataDir),
      profileDirectory: b.profileDirectory ?? 'Default',
    };
  const base = path.resolve(cfg.configDir, b.profileDir);
  if (b.profile) {
    const name = b.profile.toLowerCase();
    return {
      kind: 'toolkit',
      name,
      channel: b.channel,
      userDataDir: path.join(base, 'named', b.channel, name),
      profileDirectory: 'Default',
    };
  }
  // Several local Mirages (mirage dev with portals=all) keep their own browser profile,
  // so they can run beside a catalogue dev session.
  let name;
  if (cfg.portals === 'all') name = cfg.mirage ? 'mirage' : 'catalogue';
  else name = `${cfg.siteName}-${cfg.envName}`;
  // Keep migrated Edge identities at their historical paths. Other channels must never open
  // that same browser database: switching Edge/Chrome otherwise mutates a shared profile.
  const userDataDir =
    b.channel && b.channel !== 'msedge' ? path.join(base, 'default', b.channel, name) : path.join(base, name);
  return { kind: 'toolkit', name, channel: b.channel, userDataDir, profileDirectory: 'Default' };
}

/** The same user-data root is used by dev and verify --signed-in. */
export function browserProfileDir(cfg) {
  return browserProfileInfo(cfg).userDataDir;
}

const canonical = (dir) => {
  let value;
  try {
    value = fs.realpathSync.native(dir);
  } catch {
    value = path.resolve(dir);
  }
  return process.platform === 'win32' ? value.toLowerCase() : value;
};

/** Chrome 136+ refuses remote-debugging pipe/port on its standard user-data directory. */
function defaultChromeDataDirs({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    return ['Chrome', 'Chrome Beta', 'Chrome Dev', 'Chrome SxS']
      .map((edition) => path.join(local, 'Google', edition, 'User Data'))
      .concat(path.join(local, 'Chromium', 'User Data'));
  }
  if (platform === 'darwin')
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Dev', 'Google/Chrome Canary', 'Chromium'].map(
      (edition) => path.join(home, 'Library', 'Application Support', edition),
    );
  return ['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium'].map((edition) =>
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), edition),
  );
}

export function defaultEdgeDataDirs({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'win32')
    return ['Edge', 'Edge Beta', 'Edge Dev', 'Edge SxS'].map((edition) =>
      path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'Microsoft', edition, 'User Data'),
    );
  if (platform === 'darwin')
    return ['Microsoft Edge', 'Microsoft Edge Beta', 'Microsoft Edge Dev', 'Microsoft Edge Canary'].map((edition) =>
      path.join(home, 'Library', 'Application Support', edition),
    );
  return ['microsoft-edge', 'microsoft-edge-beta', 'microsoft-edge-dev'].map((edition) =>
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), edition),
  );
}

/** Fail before creating or opening anything when a requested existing profile cannot be used. */
export function validateBrowserProfile(profile) {
  if (profile.kind !== 'external') return;
  const root = profile.userDataDir;
  if (profile.channel === 'msedge' && defaultEdgeDataDirs().some((dir) => canonical(dir) === canonical(root))) {
    throw new Error(
      `Edge cannot be automated through launch flags in its normal user-data directory. Use --profile work for a dedicated persistent profile, or attach to the running Edge: tick "Allow remote debugging for this browser instance" at edge://inspect/#remote-debugging, then use --cdp-url msedge --profile-directory "${profile.profileDirectory}" and allow the connection in Edge. No profile data has been copied.`,
    );
  }
  if (
    ['chrome', 'chromium'].includes(profile.channel) &&
    defaultChromeDataDirs().some((dir) => canonical(dir) === canonical(root))
  ) {
    throw new Error(
      'Chrome does not support automation of its normal user-data directory. Use --profile work for a separate persistent profile, an existing profile in a non-standard --user-data-dir, or --cdp-url for a browser that already exposes a debugging endpoint. No profile data has been copied.',
    );
  }
  const folder = path.join(root, profile.profileDirectory);
  for (const [dir, label] of [
    [root, 'user-data directory'],
    [folder, 'profile directory'],
  ]) {
    let exists = false;
    try {
      exists = fs.statSync(dir).isDirectory();
    } catch {
      /* report the selected directory */
    }
    if (!exists)
      throw new Error(
        `Existing browser ${label} not found: ${dir}. --user-data-dir must be the parent of the Profile Path shown in edge://version or chrome://version; --profile-directory selects its child (for example "Profile 1"). Use --profile work to create a new toolkit profile.`,
      );
  }
  const relative = path.relative(canonical(root), canonical(folder));
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative))
    throw new Error('The selected browser profile must be a child directory inside its user-data root');
}

const profileDirectoryOf = (profilePath) => profilePath.trim().split(/[\\/]/).findLast(Boolean) ?? '';
const sameProfileDirectory = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

// A new tab of an attached browser opens in the profile whose window was active last. Its profile is read from the
// browser's own version page, in a tab opened for the session.
async function openProfileProbe(context, guardMs) {
  const page = await bounded(context.newPage(), guardMs);
  try {
    const cdp = await bounded(context.newCDPSession(page), guardMs);
    const { targetInfo } = await bounded(cdp.send('Target.getTargetInfo'), guardMs);
    await bounded(cdp.detach(), guardMs);
    await page.goto('chrome://version', { timeout: guardMs });
    const profilePath = await page.locator('#profile_path').innerText({ timeout: guardMs });
    return { page, browserContextId: targetInfo.browserContextId, directory: profileDirectoryOf(profilePath) };
  } catch (error) {
    await bounded(page.close(), guardMs).catch(() => {});
    throw new Error(
      `Cannot read which profile the attached browser opens tabs in (${String(error?.message ?? error).split('\n')[0]}). --profile-directory needs a Chromium-based browser that serves chrome://version.`,
      { cause: error },
    );
  }
}

/**
 * The tab of an attached session in the profile directory the selection names. When a new tab opens in another
 * profile, a tab of each other open profile is activated in turn, which makes that profile the one new tabs open in.
 * Nothing is launched and no profile data is read: a profile without an open window cannot be selected.
 */
export async function openAttachedProfilePage(browser, context, wanted, guardMs = BROWSER_HANG_GUARD_MS) {
  const session = await bounded(browser.newBrowserCDPSession(), guardMs);
  try {
    const tried = new Set();
    const open = new Set();
    const settle = async (probe) => {
      if (sameProfileDirectory(probe.directory, wanted)) return probe.page;
      tried.add(probe.browserContextId);
      open.add(probe.directory);
      await bounded(probe.page.close(), guardMs);
      return null;
    };
    let page = await settle(await openProfileProbe(context, guardMs));
    if (page) return page;
    const { targetInfos } = await bounded(session.send('Target.getTargets'), guardMs);
    for (const target of targetInfos) {
      if (target.type !== 'page' || tried.has(target.browserContextId)) continue;
      tried.add(target.browserContextId);
      await bounded(session.send('Target.activateTarget', { targetId: target.targetId }), guardMs);
      page = await settle(await openProfileProbe(context, guardMs));
      if (page) return page;
    }
    throw new Error(
      `The attached browser has no open window of the profile directory "${wanted}" (open: ${[...open].join(', ')}). Open a window of that profile in the attached browser and start again. edge://version or chrome://version shows the directory as the last part of Profile path.`,
    );
  } finally {
    await bounded(session.detach(), guardMs).catch(() => {});
  }
}

/** The line a development command prints about its browser, before the ready line; `init --check` knows it. */
export const browserLine = (text) => `browser     ${text}`;

export function logBrowserProfile(attached, cfg, profile) {
  const profileName = profile.name ? ` profile ${profile.name}` : '';
  const profileDirectory =
    profile.profileDirectory && profile.kind === 'external' ? ` (${profile.profileDirectory})` : '';
  // Without a selected profile directory an attached browser opens the tab in the profile whose window was active last.
  const unselected = attached && !profile.profileDirectory ? ' (last active profile)' : '';
  const browser = attached ? 'attached browser' : cfg.browser.channel;
  console.log(browserLine(`${browser}; ${profile.kind}${profileName}${profileDirectory}${unselected}`));
}
