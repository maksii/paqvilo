import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readAdminAsset } from '../../mirage/lib/runtime-admin.mjs';
import { ownedFixture } from '../../mirage/testing/owned-fixture.mjs';

const setupModules = new Set(['app.mjs', 'quick.mjs']);
const uiModulePath = /^\/(?<surface>_setup|__?sim)\/(?<name>[a-z0-9-]+\.mjs)$/u;

async function localScript(script, origin) {
  const url = URL.parse(script.url);
  if (url?.origin !== origin || script.source === undefined) return null;
  const route = uiModulePath.exec(url.pathname)?.groups;
  if (!route) return null;
  const asset = await scriptAsset(route);
  // Coverage offsets describe the served source. Count only scripts identical to their checkout files.
  if (!asset || asset.bytes.toString('utf8') !== script.source) return null;
  return { url: asset.file.href, scriptId: script.scriptId, functions: script.functions };
}

async function scriptAsset({ surface, name }) {
  if (surface !== '_setup' || !setupModules.has(name)) return readAdminAsset(name);
  const file = new URL(`../../lense/setup/${name}`, import.meta.url);
  return { file, bytes: await fs.readFile(file) };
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
    await writeCoverage(directory, result);
  };
}

async function writeCoverage(directory, result) {
  if (result.length === 0) return;
  await fs.mkdir(directory, { recursive: true });
  const report = path.join(directory, `coverage-${process.pid}-${randomUUID()}.json`);
  await fs.writeFile(report, JSON.stringify({ result }), { flag: 'wx' });
}

// page.evaluate serializes these functions, sometimes inside a generated wrapper. The wrapper and host page
// do not belong to the source file. Only translate V8 ranges inside a complete, byte-identical function.
const injected = new Map([
  ['panelBrowserImpl', 'panel-ui'],
  ['xrayBrowserImpl', 'xray-ui'],
  ['renderInspectionEvidenceImpl', 'inspection-evidence-ui'],
  ['modelDrivenActionsUi', 'model-driven-actions-ui'],
  ['modelDrivenActionAvailability', 'model-driven-action-runner'],
  ['runModelDrivenAction', 'model-driven-action-runner'],
]);
const sources = new Map();
async function declaration(name, moduleName) {
  const url = new URL(`../../lense/${moduleName}.mjs`, import.meta.url);
  const [source, { default: ts }] = await Promise.all([fs.readFile(url, 'utf8'), import('typescript')]);
  const file = ts.createSourceFile(url.pathname, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const node = file.statements.find((item) => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node?.body) throw new Error(`Missing Lense function ${name}`);
  // Serialized functions include async, but not export or the surrounding module.
  const first =
    node.modifiers?.find((item) => item.kind === ts.SyntaxKind.AsyncKeyword) ??
    node.getChildren(file).find((item) => item.kind === ts.SyntaxKind.FunctionKeyword);
  const at = first.getStart(file);
  return { url: url.href, at, body: source.slice(at, node.end), length: source.length };
}

function inside(range, start, end) {
  return (
    Number.isInteger(range?.startOffset) &&
    Number.isInteger(range.endOffset) &&
    range.startOffset >= start &&
    range.startOffset < range.endOffset &&
    range.endOffset <= end
  );
}

function functionRanges(script, fn, target) {
  const root = fn.ranges[0];
  if (!inside(root, 0, script.source.length)) return null;
  const { startOffset, endOffset } = root;
  if (script.source.slice(startOffset, endOffset) !== target.body) return null;
  if (!fn.ranges.every((range) => inside(range, startOffset, endOffset))) return null;
  const shift = target.at - startOffset;
  // An anonymous wrapper can span exactly the same characters. Its invocation count is not a call to fn.
  const children = script.functions.filter(
    (item) =>
      inside(item.ranges[0], startOffset + 1, endOffset - 1) &&
      item.ranges.every((range) => inside(range, item.ranges[0].startOffset, item.ranges[0].endOffset)),
  );
  return [fn, ...children].map((item) => ({
    ...item,
    ranges: item.ranges.map((range) => ({
      ...range,
      startOffset: range.startOffset + shift,
      endOffset: range.endOffset + shift,
    })),
  }));
}

export async function injectedCoverage(script) {
  const result = [];
  if (script.url || !script.source) return result;
  for (const fn of script.functions) {
    const name = injected.get(fn.functionName);
    if (!name) continue;
    if (!sources.has(fn.functionName)) sources.set(fn.functionName, declaration(fn.functionName, name));
    const source = await sources.get(fn.functionName);
    const functions = functionRanges(script, fn, source);
    if (!functions) continue;
    // c8 assumes uncovered-by-range lines ran once. A partial browser script has no module execution.
    // Start the file at zero without adding a branch. Node's real module coverage merges independently.
    functions.unshift({
      functionName: '',
      isBlockCoverage: false,
      ranges: [{ startOffset: 0, endOffset: source.length, count: 0 }],
    });
    result.push({ url: source.url, scriptId: script.scriptId, functions });
  }
  return result;
}

/** Own the fixture's page and context and collect coverage before either closes. */
export async function lensePage(t, context) {
  let stop;
  ownedFixture(t).add(() => stop?.());
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  const directory = process.env.NODE_V8_COVERAGE;
  if (directory && context.browser()?.browserType().name() === 'chromium') {
    await page.coverage.startJSCoverage({ resetOnNavigation: false, reportAnonymousScripts: true });
    stop = async () => {
      const reports = await page.coverage.stopJSCoverage();
      const entries = await Promise.all(reports.map(injectedCoverage));
      await writeCoverage(directory, entries.flat());
    };
  }
  return page;
}
