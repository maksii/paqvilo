import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { adminAssetFile } from '../../mirage/lib/runtime-admin.mjs';

const setupModules = new Set(['app.mjs', 'quick.mjs']);
const uiModulePath = /^\/(?<surface>_setup|__?sim)\/(?<name>[a-z0-9-]+\.mjs)$/u;

async function localScript(script, origin) {
  const url = URL.parse(script.url);
  if (url?.origin !== origin || script.source === undefined) return null;
  const route = uiModulePath.exec(url.pathname)?.groups;
  if (!route) return null;
  const file =
    route.surface === '_setup' && setupModules.has(route.name)
      ? new URL(`../../lense/setup/${route.name}`, import.meta.url)
      : await adminAssetFile(route.name);
  // Coverage offsets describe the served source. Count only scripts identical to their checkout files.
  if (!file || (await fs.readFile(file, 'utf8')) !== script.source) return null;
  return { url: file.href, scriptId: script.scriptId, functions: script.functions };
}

/** Starts real browser coverage before navigation. Stop it before closing the page. */
export async function captureBrowserUiCoverage(page, origin) {
  const directory = process.env.NODE_V8_COVERAGE;
  if (!directory) return async () => {};
  const expectedOrigin = new URL(origin).origin;
  await page.coverage.startJSCoverage({ resetOnNavigation: false });
  return async () => {
    const reports = await page.coverage.stopJSCoverage();
    const result = (await Promise.all(reports.map((script) => localScript(script, expectedOrigin)))).filter(Boolean);
    if (result.length === 0) return;
    await fs.mkdir(directory, { recursive: true });
    const report = path.join(directory, `coverage-${process.pid}-${randomUUID()}.json`);
    await fs.writeFile(report, JSON.stringify({ result }), { flag: 'wx' });
  };
}
