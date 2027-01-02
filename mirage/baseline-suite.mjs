import { printableText } from '../lense/printable.mjs';
import { reportResult, unknownNameError } from '../lense/cli-contract.mjs';
import { startedAsProgram } from './cli-output.mjs';
import {
  validateScenarioId,
  validateCaptureLabel,
  boundedScenarioDirectory,
  ensureCaptureDestination,
} from './baseline-paths.mjs';
import { assertToolOptions, mirageToolUsage, toolArguments } from './tool-registry.mjs';
import { nameChoices } from './lib/close-matches.mjs';
import { readJsonOption } from './lib/path-options.mjs';
/**
 * Baseline suite: capture every scenario of a matrix on one side into deterministic evidence
 * folders, then compare sides with the allowlist.
 *
 * Live side (the reference portal) runs through the user's own signed-in browser profile via a
 * browser bridge that exposes a Playwright page (for example `@playwright/mcp --extension`); the
 * bridge command comes from the matrix (`live.command`, `live.args`) so no profile name lives in
 * toolkit code. Live writes are refused unless `--allow-writes` names the run as authorised and
 * the request falls inside the matrix `writeScope`; every other non-GET is aborted and recorded. The live browser's
 * loopback debugging endpoint (`live.cdpUrl`, for a bridge started with `--cdp-endpoint`) lets the suite hold a
 * browser-session write net around every run.
 *
 * node mirage/baseline-suite.mjs capture --matrix FILE --out DIR --side live [--allow-writes] [--label live|live-2] [--ids FILE] (--only IDS|@FILE | --all-scenarios)
 * node mirage/baseline-suite.mjs capture --matrix FILE --out DIR --side mirage --config FILE --site ID [--source DIR] [--state FILE] [--label mirage] [--ids FILE] [--only IDS|@FILE] [--headed]
 * node mirage/baseline-suite.mjs compare --matrix FILE --out DIR [--live live] [--mirage mirage] [--second-live live-2] [--allowlist FILE] [--evidence-changes FILE] [--only IDS|@FILE]
 */
import fs from 'node:fs/promises';
import { loopbackFetch } from './lib/dataverse-webhooks.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { selectedPluginSettings } from './lib/source-state.mjs';
import http from './lib/node-builtins.mjs';
import { assertToolPaths, parseToolCommand, TOOL_ACTIONS } from './tool-options.mjs';
import { runMutatingHook, MUTATING_HOOK_FAILURE } from './baseline-hooks.mjs';
import { randomBytes } from 'node:crypto';
import {
  CAPTURE_FILES,
  captureNetDecision,
  captureScenario,
  pageRunnerSource,
  runnerOptions,
  siteOriginPlaceholder,
  writeCapture,
} from './baseline-capture.mjs';
import {
  compareScenario,
  loadAllowlist,
  loadEvidenceChanges,
  finalizeEvidenceChanges,
  summarize,
  summaryMarkdown,
} from './baseline-compare.mjs';
import { startMcpServer } from './mcp-stdio.mjs';
import { openBrowserWriteNet, connectCdpTransport } from './lib/browser-write-net.mjs';
import { assertKeepsInputs, assertKeepsSources } from './lib/report-output.mjs';
import { keepIdleConnections } from './lib/idle-connections.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// `--only a,b,c` or `--only @file` selects scenarios. A list file holds one scenario per line: the first
// whitespace-delimited token is the id, so "id<tab>reason" and "id  # reason" lines work; `#` comments and blank
// lines are skipped. A list that yields no id is an error (a silently empty selection captures or compares nothing).
function readOnlyListFile(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EISDIR') throw error;
    throw new Error(`--only @${file}: no scenario list file at ${path.resolve(file)}.`, { cause: error });
  }
}

export const list = (value) => {
  if (!value) return null;
  const ids = String(value).startsWith('@')
    ? readOnlyListFile(String(value).slice(1))
        .split(/\r?\n/)
        .map((line) => line.replace(/#.*/, '').trim().split(/\s+/)[0])
        .filter(Boolean)
    : String(value)
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
  if (!ids.length) throw new Error(`--only ${value} selects no scenario ids`);
  return ids;
};

function validateScenarioDefinition(scenario, personas, ids) {
  validateScenarioId(scenario.id);
  if (ids.has(scenario.id)) throw new Error(`Duplicate scenario id: ${scenario.id}`);
  ids.add(scenario.id);
  if (!Array.isArray(scenario.steps) || !scenario.steps.length) throw new Error(`Scenario ${scenario.id} needs steps.`);
  if (scenario.persona && !personas?.[scenario.persona])
    throw new Error(
      `Scenario ${scenario.id} uses unknown persona ${scenario.persona}. ${nameChoices(scenario.persona, Object.keys(personas ?? {}), 'personas')}`,
    );
  if (scenario.compareScreenshot !== undefined && typeof scenario.compareScreenshot !== 'boolean')
    throw new Error(`Scenario ${scenario.id} compareScreenshot must be a Boolean.`);
}

export function validateMatrix(matrix) {
  if (matrix?.version !== 1 || !Array.isArray(matrix.scenarios) || !matrix.scenarios.length)
    throw new Error('A version 1 matrix with scenarios is required.');
  const ids = new Set();
  for (const scenario of matrix.scenarios) validateScenarioDefinition(scenario, matrix.personas, ids);
  for (const pattern of matrix.writeScope?.paths ?? []) new RegExp(pattern); // NOSONAR: constructor validates the pattern or has side effects
  if (matrix.origin && !/^https:\/\/[^/?#]+$/.test(matrix.origin))
    throw new Error('matrix.origin must be a bare HTTPS origin.');
  // connectCdpTransport judges the endpoint's host: only a loopback URL opens a debugging socket.
  if (matrix.live?.cdpUrl !== undefined && typeof matrix.live.cdpUrl !== 'string')
    throw new Error('matrix.live.cdpUrl must be a string.');
  return matrix;
}

/**
 * Every record alias the selected scenarios, their personas' probes and the live set-up steps use must have a value
 * before any hook, runtime or browser work: an unknown alias otherwise fails only after the mutating hooks ran.
 */
function assertRecordAliases(matrix, only, ids, idsOption) {
  for (const [alias, value] of Object.entries(ids))
    if (!['string', 'number'].includes(typeof value))
      throw new Error(`--ids ${idsOption}: record alias ${alias} must be a string or number.`);
  const missing = new Map();
  const visit = (value, owner) => {
    if (typeof value === 'string') {
      for (const [, alias] of value.matchAll(/\{id:([\w.-]+)\}/g))
        if (!Object.hasOwn(ids, alias)) missing.set(alias, missing.get(alias) ?? owner);
    } else if (value && typeof value === 'object') for (const item of Object.values(value)) visit(item, owner);
  };
  const scenarios = matrix.scenarios.filter((scenario) => !only || only.includes(scenario.id));
  for (const scenario of scenarios) visit(scenario, `scenario ${scenario.id}`);
  for (const name of new Set(scenarios.map((scenario) => scenario.persona ?? 'anonymous')))
    visit(matrix.personas?.[name], `persona ${name}`);
  visit(matrix.live, 'matrix.live');
  if (!missing.size) return;
  const [[alias, owner]] = missing;
  const others = missing.size > 1 ? ` (and ${missing.size - 1} more)` : '';
  throw new Error(
    `The ${owner} uses record alias {id:${alias}}${others}, which ` +
      (idsOption ? `--ids ${idsOption} does not define.` : 'needs --ids FILE with the fixture record ids.'),
  );
}

/** Folder of one scenario on one side: <out>/<scenario id segments>/<label>. */
export const scenarioDir = boundedScenarioDirectory;

/** Loopback receiver for raw evidence posted by the runner inside the bridge process. Each run has its own nonce:
 * a bridge call that timed out keeps running in the bridge, and its late post must not resolve the next run's wait.
 * Late posts answer 409 and are recorded in `late`. */
export async function startSaver() {
  const token = randomBytes(16).toString('hex');
  let waiting = null,
    closePromise,
    closed = false;
  const late = [];
  const refuseLate = (run, response) => {
    late.push({ run: run ?? null, at: new Date().toISOString() });
    process.stderr.write(
      `baseline-suite: refused a late evidence post of an abandoned bridge run (${run ?? 'no run id'})\n`,
    );
    response.writeHead(409).end();
  };
  const server = http.createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/capture' || request.headers['x-baseline-token'] !== token) {
      request.resume();
      response.writeHead(403).end();
      return;
    }
    const run = request.headers['x-baseline-run'];
    const target = waiting;
    if (!target || run !== target.run) {
      request.resume();
      refuseLate(run, response);
      return;
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('aborted', () => {
      if (waiting === target) waiting = null;
      target.reject(new Error('Evidence post ended before its body completed.'));
    });
    request.on('error', (error) => {
      if (waiting === target) waiting = null;
      target.reject(error);
    });
    request.on('end', () => {
      // Admission at headers is insufficient: another run can be armed while this body streams.
      if (closed || waiting !== target || run !== waiting.run) {
        refuseLate(run, response);
        return;
      }
      waiting = null;
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        target.resolve(result);
        response.writeHead(204).end();
      } catch (error) {
        target.reject(error);
        response.writeHead(400).end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    keepIdleConnections(server).listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/capture`;
  return {
    url,
    token,
    late,
    expect() {
      if (closed) throw new Error('Evidence receiver is closed.');
      waiting?.reject(new Error('Evidence wait was superseded by another run.'));
      const run = randomBytes(8).toString('hex');
      const received = new Promise((resolve, reject) => {
        waiting = { run, resolve, reject };
      });
      // The bridge can fail before runInBridge reaches this promise; keep it handled meanwhile.
      void received.catch(() => {});
      return { run, received };
    },
    close() {
      if (!closePromise) {
        closed = true;
        waiting?.reject(new Error('Evidence receiver closed before a post completed.'));
        waiting = null;
        closePromise = new Promise((resolve) => server.close(resolve));
        // Only this owned loopback receiver's connections are closed, including incomplete posts.
        server.closeAllConnections?.();
      }
      return closePromise;
    },
  };
}

/** The refresh and clear-cache steps write to the live portal: a run without --allow-writes refuses them before any bridge starts. */
function refuseWriteStepsWithoutPermission(bridge, allowWrites) {
  const step = ['refresh', 'clearCache'].find((name) => bridge[name] && !allowWrites);
  if (step) throw new Error(`matrix.live.${step} writes to the live portal; rerun with --allow-writes.`);
}

const NO_CDP_NET_DIAGNOSTIC = 'live.cdpUrl is not set: writes are guarded per page by the capture runner only';

// The browser-level net adopts the capture page only when that page opened in the browser of live.cdpUrl.
function requireAdoptedPage(net) {
  if (net?.adopted() === 0)
    throw new Error(
      'live.cdpUrl is not the bridge browser: the capture page did not open there, so the browser-level write net did not cover it.',
    );
}

// Pages created during the capture without an opener (the runner's own page) and their popups are owned; a tab the user
// opens during a capture is owned too.
async function openCaptureWriteNet(cdpUrl, options, { connect = connectCdpTransport } = {}) {
  const blocked = [];
  let adopted = 0;
  const transport = await connect(cdpUrl);
  try {
    const net = await openBrowserWriteNet({
      transport,
      decide: captureNetDecision(options),
      adoptNewPages: true,
      onAdopted: () => {
        adopted += 1;
      },
      onDecided: ({ request }) =>
        blocked.push({ method: request.method.toUpperCase(), path: new URL(request.url).pathname }),
    });
    return {
      blocked,
      adopted: () => adopted,
      close: async () => {
        try {
          await net.close();
        } finally {
          await transport.close();
        }
      },
    };
  } catch (error) {
    await transport.close();
    throw error;
  }
}

async function liveSide({
  matrix,
  allowWrites,
  cwd,
  outputRoot,
  signInOut = null,
  startBridge = startMcpServer,
  startEvidenceSaver = startSaver,
  openWriteNet = openCaptureWriteNet,
}) {
  const bridge = matrix.live;
  if (!bridge?.command)
    throw new Error(
      'matrix.live.command is required for the live side (a browser bridge that exposes a Playwright page, such as @playwright/mcp --extension).',
    );
  refuseWriteStepsWithoutPermission(bridge, allowWrites);
  const source = pageRunnerSource();
  const runTool = bridge.tool ?? 'browser_run_code_unsafe';
  const stderr = [];
  const client = startBridge({
    command: bridge.command === 'node' ? process.execPath : bridge.command,
    args: bridge.args ?? [],
    cwd: bridge.cwd ? path.resolve(cwd, bridge.cwd) : cwd,
    onStderr(text) {
      stderr.push(text.slice(0, 300));
      if (stderr.length > 20) stderr.shift();
    },
  });
  let saver;
  const runInBridge = async (scenario, { ids = {}, allowWrites: writes = allowWrites } = {}) => {
    const options = runnerOptions({ scenario, origin: matrix.origin, ids, matrix, allowWrites: writes });
    // A scenario expecting the sign-in page (`expect.signIn`, anonymous access to a restrict-read page) checks its markers itself.
    if (scenario.expect?.signIn) options.signInMarkers = [];
    // The browser-session net is in force from before the bridge call until the evidence is received.
    const net = bridge.cdpUrl ? await openWriteNet(bridge.cdpUrl, options) : null;
    let timer;
    let result;
    try {
      const { run, received } = saver.expect();
      const code = `async (page) => {\n  const run = ${source};\n  const result = await run(page, ${JSON.stringify(options)});\n  const posted = await fetch(${JSON.stringify(saver.url)}, { method: "POST", headers: { "content-type": "application/json", "x-baseline-token": ${JSON.stringify(saver.token)}, "x-baseline-run": ${JSON.stringify(run)} }, body: JSON.stringify(result) });\n  return JSON.stringify({ ...result.summary, posted: posted.status });\n}`;
      const text = await client.callTool(runTool, { code }, (scenario.timeout ?? 240) * 1000 + 60000);
      result = await Promise.race([
        received,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Bridge returned without posting evidence: ${text.slice(0, 300)}`)),
            30000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      await net?.close();
    }
    requireAdoptedPage(net);
    if (net) result.raw.blockedWrites.push(...net.blocked);
    return result;
  };
  // Optional scripted portal sign-in through the profile's identity provider. No credentials are
  // involved: the profile's SSO either completes or the run stops and names the human step.
  // A failed sign-in or persona check saves its page and throws; the bridge stays open for the next persona group.
  const fail = async (message, result, folder) => {
    if (signInOut && result)
      await writeCapture(result, {
        outDir: path.join(signInOut, folder),
        outputRoot,
        origin: matrix.origin,
        side: folder,
        meta: { runtime: 'reference' },
      }).catch(() => {});
    throw new Error(message);
  };
  const ensureSignedIn = async () => {
    if (!bridge.signIn) return;
    const expect = {
      absent: ["form[action*='/Account/Login/ExternalLogin']", ...(bridge.signIn.expectAbsent ?? [])],
      present: bridge.signIn.expectPresent ?? [],
    };
    // Already signed in: the first navigation alone shows the signed-in markers, so the provider click is skipped.
    const first = bridge.signIn.steps.find((step) => step.goto);
    let result = first
      ? await runInBridge({ id: 'sign-in', steps: [first, { wait: 1500 }], expect }, { allowWrites: false })
      : { summary: { status: 'skipped' } };
    if (result.summary.status !== 'captured')
      result = await runInBridge({ id: 'sign-in', steps: bridge.signIn.steps, expect }, { allowWrites: false });
    if (result.summary.status !== 'captured')
      await fail(
        `Portal sign-in did not complete through the browser profile (${result.summary.problems.join('; ')}). Sign in once in that profile (credential or MFA prompt), then rerun.`,
        result,
        'sign-in',
      );
  };
  const signOut = async () => {
    if (!bridge.signOut)
      throw new Error(
        'matrix.live.signOut is required for anonymous scenarios on the live side (steps that sign the portal session out).',
      );
    const expect = { absent: bridge.signIn?.expectPresent ?? [], ...bridge.signOut.expect };
    const result = await runInBridge({ id: 'sign-out', steps: bridge.signOut.steps, expect }, { allowWrites: false });
    if (result.summary.status !== 'captured')
      await fail(`Portal sign-out did not complete (${result.summary.problems.join('; ')}).`, result, 'sign-out');
  };
  // Role changes reach the portal through its cache: a persona is in effect only once its verification probe passes.
  // `verify` is one probe ({ steps, expect }) or several ({ probes: [...] }); every probe must pass within one attempt,
  // because the portal's permission cache refreshes per page and the previous persona can linger on some of them.
  // `settleMs` is waited after the attempt that passes.
  const verifyPersona = async (name, verify, ids) => {
    const attempts = verify.attempts ?? 12;
    const probes = verify.probes ?? [{ steps: verify.steps, expect: verify.expect }];
    let result;
    let failedProbe = 0;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let passed = true;
      for (const [index, probe] of probes.entries()) {
        result = await runInBridge(
          { id: `persona-${name}-${index + 1}`, steps: probe.steps, expect: probe.expect ?? {} },
          { ids, allowWrites: false },
        );
        if (result.summary.status !== 'captured') {
          passed = false;
          failedProbe = index + 1;
          break;
        }
      }
      if (passed) {
        if (verify.settleMs) await sleep(verify.settleMs);
        return attempt;
      }
      await sleep(verify.delay ?? 15000);
    }
    await fail(
      `Persona ${name} did not take effect on the portal after ${attempts} attempts (probe ${failedProbe}: ${result.summary.problems.join('; ')}).`,
      result,
      `persona-${name}`,
    );
  };
  // Optional cache refresh after a persona switch (`matrix.live.refresh`: steps the signed-in session runs, such as
  // the portal's own clear-cache control), so role changes reach the pages at once instead of after the cache lag.
  const refresh = async () => {
    if (!bridge.refresh) return;
    const result = await runInBridge(
      { id: 'refresh', steps: bridge.refresh.steps, expect: bridge.refresh.expect ?? {} },
      { allowWrites },
    );
    if (result.summary.status !== 'captured')
      await fail(`Portal cache refresh did not complete (${result.summary.problems.join('; ')}).`, result, 'refresh');
  };
  // One cache-clear cycle for a persona whose probes failed (`hooks.liveAdminAdd`/`liveAdminRemove` + `live.clearCache`):
  // the portal offers its Clear cache control only to an admin role the personas do not hold, and role changes behind table
  // permissions can lag for many minutes without a clear. The add hook grants the role, the clear steps are retried until
  // the control appears (attempts × delay), the remove hook takes the role away again.
  const adminCycle = async () => {
    const options = { cwd: matrix.hooks?.cwd ? path.resolve(cwd, matrix.hooks.cwd) : cwd };
    const clear = bridge.clearCache;
    // Failed add hooks must reconcile their own partial effects; generic code cannot infer original membership.
    await runMutatingHook('liveAdminAdd', matrix.hooks.liveAdminAdd, options);
    let failure;
    try {
      let result;
      for (let attempt = 1; attempt <= (clear.attempts ?? 12); attempt++) {
        result = await runInBridge(
          { id: 'clear-cache', steps: clear.steps, expect: clear.expect ?? {} },
          { allowWrites },
        );
        if (result.summary.status === 'captured') break;
        await sleep(clear.delay ?? 10000);
      }
      if (result?.summary.status !== 'captured') {
        await fail(
          `Portal cache clear did not complete (${result?.summary.problems.join('; ') ?? 'no attempt completed'}).`,
          result,
          'clear-cache',
        );
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await runMutatingHook('liveAdminRemove', matrix.hooks.liveAdminRemove, options);
      } catch (cleanupError) {
        if (failure) {
          // eslint-disable-next-line no-unsafe-finally -- Cleanup failure is deliberately reported while preserving the primary failure.
          throw new AggregateError(
            [failure, cleanupError],
            `Portal cache clear failed (${failure.message}); admin role cleanup also failed (${cleanupError.message}).`,
            { cause: cleanupError },
          );
        }
        // eslint-disable-next-line no-unsafe-finally -- Cleanup failure is deliberately reported while preserving the primary failure.
        throw cleanupError;
      }
    }
  };

  try {
    await client.initialize();
    const tools = await client.listTools();
    if (!Array.isArray(tools) || !tools.some((tool) => tool?.name === runTool))
      throw new Error(`The browser bridge offers no ${runTool} tool.`);
    saver = await startEvidenceSaver();
    await ensureSignedIn();
  } catch (error) {
    await Promise.allSettled([saver?.close(), client.close()]);
    throw error;
  }
  return {
    name: 'live',
    async persona(name, { ids = {} } = {}) {
      const persona = matrix.personas?.[name] ?? {};
      await runMutatingHook('livePersona', matrix.hooks?.livePersona, {
        persona: name,
        cwd: matrix.hooks?.cwd ? path.resolve(cwd, matrix.hooks.cwd) : cwd,
      });
      await ensureSignedIn();
      await refresh();
      if (persona.anonymous) await signOut();
      if (!persona.verify) return;
      try {
        await verifyPersona(name, persona.verify, ids);
      } catch (error) {
        if (!(matrix.hooks?.liveAdminAdd && matrix.hooks?.liveAdminRemove && bridge.clearCache)) throw error;
        await adminCycle();
        await verifyPersona(name, persona.verify, ids);
      }
    },
    async reset() {
      const options = { cwd: matrix.hooks?.cwd ? path.resolve(cwd, matrix.hooks.cwd) : cwd };
      // Project hooks may retry their own known-safe operations; a generic retry could duplicate a partial write.
      await runMutatingHook('liveReset', matrix.hooks?.liveReset, options);
    },
    async capture(scenario, { outDir, outputRoot, ids, meta }) {
      const result = await runInBridge(scenario, { ids });
      return writeCapture(result, {
        outDir,
        outputRoot,
        origin: matrix.origin,
        side: 'live',
        scenarioId: scenario.id,
        meta: {
          ...meta,
          origin: new URL(matrix.origin).hostname.replace(/^[^.]+/, '{site}'),
          runtime: 'reference',
          bridge: bridge.name ?? 'browser-bridge',
        },
      });
    },
    diagnostics: () => [
      ...(bridge.cdpUrl ? [] : [NO_CDP_NET_DIAGNOSTIC]),
      ...stderr,
      ...saver.late.map((post) => `late evidence post of an abandoned run ${post.run} at ${post.at} refused`),
    ],
    async close() {
      try {
        await saver.close();
      } finally {
        await client.close();
      }
    },
  };
}

/**
 * Opens the capture browser of an isolated Mirage and reads its state summary. Nothing else owns that Mirage yet, so a
 * failure here closes the browser, stops the Mirage and removes its workspace before the failure is reported.
 */
async function openSideBrowser(owned, launch) {
  let browser = null;
  try {
    browser = await launch();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const status = await (
      await loopbackFetch(owned.url + '/__sim/api/state?summary=1', { administration: true })
    ).json();
    return { browser, context, status };
  } catch (error) {
    await browser?.close().catch(() => {});
    await owned.app.close().catch(() => {});
    if (owned.workspace) await fs.rm(owned.workspace, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function mirageSide({ matrix, config, site, env, source, state, headed, workDir }) {
  const { startIsolatedMirage, createIdentityController } = await import('./parity-suite.mjs');
  const { chromium } = await import('playwright-core');
  const { BROWSER_HANG_GUARD_MS, browserLaunchOptions } = await import('./lib/browser-launch.mjs');
  let catalogue = null;
  if (site) {
    const { loadConfig } = await import('../lense/config.mjs');
    catalogue = await loadConfig({ site, env, config, source });
  }
  const sourceDir = path.resolve(source ?? catalogue?.sourceDir);
  const siteMirage = catalogue?.mirageConfig ?? null;
  let roots = null;
  if (siteMirage) {
    const { resolveSolutionRoots } = await import('./lib/solution-roots.mjs');
    roots = await resolveSolutionRoots({
      sourceDir,
      catalogue: siteMirage,
      cacheFile: path.join(workDir, 'cache', 'solution-sources.json'),
    });
  }
  const preset = matrix.mirage?.preset ?? siteMirage?.preset ?? null;
  const { observedWithoutProfiles } = await import('./lib/project-settings.mjs');
  const owned = await startIsolatedMirage({
    sourceDir,
    dataPacks: siteMirage?.dataPacks ?? [],
    baselineState: state ? path.resolve(state) : undefined,
    ...(roots ? { solutionRoots: roots.roots, solutionOrder: roots.order } : {}),
    ...selectedPluginSettings(siteMirage),
    observed: observedWithoutProfiles(siteMirage?.observed),
    preset,
    origin: matrix.origin ?? 'https://baseline.invalid',
    workDir,
  });
  const identity = createIdentityController(owned.url, {
    mirrorHint: "set the persona's mirageContact or matrix.mirage.identity.contactId in the matrix",
    signInHint: "set the persona's mirageContact in the matrix",
  });
  // Headless Chromium hides scrollbars (width 0) while the live capture's headed Edge has a 15 px one, which shows as
  // body padding-right when a dialog opens: keep the scrollbar so both sides measure the same.
  const { browser, context, status } = await openSideBrowser(owned, () =>
    chromium.launch(
      browserLaunchOptions({
        headless: !headed,
        timeout: BROWSER_HANG_GUARD_MS,
        ignoreDefaultArgs: ['--hide-scrollbars'],
      }),
    ),
  );
  const csrf = () => owned.app.csrf;
  // The live portal shows the signed-in tester's own name, parent account and base roles; the project declares those
  // observed values (`matrix.mirage.identity.contact`) and they are written onto the mirrored contact after every reset.
  // With `liveContactId` (the live tester's contact id) the preset contact is rekeyed to it across the exported state (row
  // ids and every lookup), so lookups and the signed-in identity carry the same id and name as on live.
  const presetContact = matrix.mirage?.identity?.contactId ?? status.config?.identity?.contactId;
  const liveContact = matrix.mirage?.identity?.liveContactId;
  const contactOf = (id) =>
    liveContact && id && presetContact && id.toLowerCase() === presetContact.toLowerCase() ? liveContact : id;
  let mirrored = false;
  let currentPersona = null;
  const mirrorIdentityFields = async () => {
    mirrored = true;
    // Fields a live persona switch changes on the tester (persona.mirageContactFields) apply on top of the identity fields.
    const personaFields = matrix.personas?.[currentPersona]?.mirageContactFields;
    const fields = personaFields
      ? { ...matrix.mirage?.identity?.contact, ...personaFields }
      : matrix.mirage?.identity?.contact;
    const rekey = Boolean(liveContact && presetContact && liveContact.toLowerCase() !== presetContact.toLowerCase());
    if (!fields && !rekey) return;
    const exported = await (
      await loopbackFetch(owned.url + '/__sim/api/state/export', { administration: true })
    ).json();
    const state = rekey ? JSON.parse(JSON.stringify(exported).replaceAll(presetContact, liveContact)) : exported;
    const contactId = contactOf(presetContact);
    const row = (state.tables?.contact ?? []).find((record) => record.contactid === contactId);
    if (!row)
      throw new Error(
        `Mirage identity contact ${contactId} is not in the preset data; cannot mirror the live tester's fields.`,
      );
    mirrorContactFields(row, fields);
    // Lookups to the mirrored contact show its (mirrored) name.
    const name = row.fullname ?? [row.firstname, row.lastname].filter(Boolean).join(' ');
    if (name) mirrorContactLookups(state.tables ?? {}, contactId, name);
    // Fixture fields go only to the disposable runtime started above, never matrix.origin.
    const response = await loopbackFetch(owned.url + '/__sim/api/state/import', {
      administration: true,
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf() },
      body: JSON.stringify(state),
    });
    if (!response.ok) throw new Error(`Mirage identity mirror failed (${response.status})`);
  };
  return {
    name: 'mirage',
    url: owned.url,
    async persona(name) {
      const persona = matrix.personas?.[name];
      if (!persona)
        throw new Error(
          `Unknown persona ${name}. ${nameChoices(name, Object.keys(matrix.personas ?? {}), 'personas')}`,
        );
      if (persona.anonymous) {
        await identity.restore();
        return;
      }
      // The first persona signs in before the first reset: the rekeyed contact must exist already.
      const switched = currentPersona !== name;
      currentPersona = name;
      if (!mirrored || switched) await mirrorIdentityFields();
      if (persona.roles)
        await identity.mirror({
          contactId: contactOf(persona.mirageContact ?? status.config?.identity?.contactId),
          roles: persona.roles,
        });
      else await identity.signInAs(contactOf(persona.mirageContact));
      await identity.use('signed-in');
    },
    async reset() {
      const response = await loopbackFetch(owned.url + '/__sim/api/reset', {
        administration: true,
        method: 'POST',
        headers: { 'x-sim-csrf': csrf() },
      });
      if (!response.ok) throw new Error(`Mirage reset failed (${response.status})`);
      if (preset) await owned.app.applyPreset(preset);
      await mirrorIdentityFields();
      const config = await loopbackFetch(owned.url + '/__sim/api/config', {
        administration: true,
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-sim-csrf': csrf() },
        body: JSON.stringify({ mode: 'local', pageMode: 'local', live: { allowWrites: false } }),
      });
      if (!config.ok) throw new Error(`Mirage configuration failed (${config.status})`);
    },
    async capture(scenario, { outDir, outputRoot, ids, meta }) {
      await context.clearCookies();
      const cookie = identity.cookie();
      if (cookie) await context.addCookies([{ name: cookie.name, value: cookie.value, url: owned.url }]);
      const page = await context.newPage();
      // The live capture runs with the browser cache disabled, so every resource (frames included) is requested again;
      // the Mirage page does the same so both sides record the same request sequence.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      try {
        return await captureScenario(page, scenario, {
          origin: owned.url,
          outDir,
          outputRoot,
          ids,
          side: 'mirage',
          matrix,
          allowWrites: true,
          meta: {
            ...meta,
            origin: '{mirage}',
            runtime: 'mirage',
            preset,
            solutionRoots: owned.solutionRoots.map((root) => path.basename(root)),
            sourceFingerprint: status.status?.sourceFingerprint ?? null,
            implementationFingerprint: status.status?.implementationFingerprint ?? null,
          },
        });
      } finally {
        await page.close().catch(() => {});
      }
    },
    diagnostics: () => [],
    async close() {
      await identity.restore().catch(() => {});
      await browser.close().catch(() => {});
      await owned.app.close().catch(() => {});
      if (owned.workspace) await fs.rm(owned.workspace, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function mirrorContactFields(row, fields) {
  for (const [field, value] of Object.entries(fields ?? {}))
    row[field] =
      value && typeof value === 'object' && row[field] && typeof row[field] === 'object'
        ? { ...row[field], ...value }
        : value;
}

function mirrorContactLookups(tables, contactId, name) {
  for (const rows of Object.values(tables))
    for (const record of Array.isArray(rows) ? rows : []) updateContactLookupNames(record, contactId, name);
}

function updateContactLookupNames(record, contactId, name) {
  for (const value of Object.values(record))
    if (value && typeof value === 'object' && value.logical_name === 'contact' && value.id === contactId)
      value.name = name;
}

/** Preserve uncertain hook markers through aggregate cleanup errors. */
function uncertainMutatingHook(error) {
  const pending = [error],
    seen = new Set();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (value.code === MUTATING_HOOK_FAILURE && typeof value.hook === 'string') return value.hook;
    if (Array.isArray(value.errors)) pending.push(...value.errors);
    if (value.cause) pending.push(value.cause);
  }
  return null;
}

/* NOSONAR: preserve observable side hook await ordering */ export async function captureMatrix({
  matrix,
  side,
  outDir,
  label,
  ids = {},
  only = null,
}) {
  validateMatrix(matrix);
  validateCaptureLabel(label);
  const results = [];
  let currentPersona = Symbol('none');
  const failedPersonas = new Map();
  let blockedBy = null;
  // Persona switches are the expensive step on a live portal (its permission cache lags role changes by
  // minutes), so scenarios run grouped by persona in first-appearance order; the order within a persona is kept.
  const personaOrder = [];
  for (const scenario of matrix.scenarios)
    if (!personaOrder.includes(scenario.persona ?? null)) personaOrder.push(scenario.persona ?? null);
  const selected = matrix.scenarios
    .filter((scenario) => !only || only.includes(scenario.id))
    .map((scenario, index) => ({ scenario, index }))
    .sort(
      (a, b) =>
        personaOrder.indexOf(a.scenario.persona ?? null) - personaOrder.indexOf(b.scenario.persona ?? null) ||
        a.index - b.index,
    )
    .map(({ scenario }) => scenario);
  for (const scenario of selected)
    await ensureCaptureDestination(scenarioDir(outDir, scenario, label), outDir, { create: false });
  for (const scenario of selected) {
    const folder = scenarioDir(outDir, scenario, label);
    const personaName = scenario.persona ?? null;
    const summary = { id: scenario.id, folder: path.relative(outDir, folder), ms: {} };
    let phase = null;
    const timed = async (name, work) => {
      phase = name;
      const started = Date.now();
      try {
        return await work();
      } finally {
        summary.ms[name] = Date.now() - started;
      }
    };
    try {
      if (blockedBy) {
        summary.notAttempted = true;
        summary.blockedBy = { ...blockedBy };
        throw new Error(
          `Not attempted: uncertain mutating hook ${blockedBy.hook} in ${blockedBy.scenario} requires project reconciliation.`,
        );
      }
      // A persona that did not take effect fails every scenario of its group at once instead of re-probing per scenario.
      if (failedPersonas.has(personaName)) throw new Error(failedPersonas.get(personaName));
      if (personaName !== currentPersona) {
        try {
          await timed('persona', () => side.persona(personaName ?? 'anonymous', { ids }));
        } catch (error) {
          failedPersonas.set(personaName, String(error.message));
          throw error;
        }
        currentPersona = personaName;
      }
      if (scenario.reset !== false) await timed('reset', () => side.reset());
      const capture = await timed('capture', () =>
        side.capture(scenario, {
          outDir: folder,
          outputRoot: outDir,
          ids,
          label,
          // meta.json keeps `side` as live|mirage; the folder label (--label) is its own field.
          meta: {
            label,
            persona: personaName,
            component: scenario.component ?? null,
            variation: scenario.variation ?? null,
            state: scenario.state ?? null,
          },
        }),
      );
      Object.assign(summary, {
        status: capture.status,
        problems: capture.problems,
        requests: capture.requests,
        elements: capture.elements,
        blockedWrites: capture.blockedWrites?.length ?? 0,
      });
    } catch (error) {
      const hook = uncertainMutatingHook(error);
      if (hook) {
        blockedBy = { scenario: scenario.id, phase, hook, code: MUTATING_HOOK_FAILURE };
        summary.uncertainHook = { hook, code: MUTATING_HOOK_FAILURE, reconciliationRequired: true };
      }
      Object.assign(summary, {
        status: 'error',
        problems: [String(error.message).slice(0, 500), ...(summary.notAttempted ? [] : side.diagnostics().slice(-3))],
      });
    }
    results.push(summary);
    console.log(
      JSON.stringify({
        scenario: scenario.id,
        side: label,
        status: summary.status,
        problems: summary.problems ?? [],
        ms: summary.ms,
        ...(summary.notAttempted ? { notAttempted: true, blockedBy: summary.blockedBy } : {}),
        ...(summary.uncertainHook ? { uncertainHook: summary.uncertainHook } : {}),
      }),
    );
    if (!summary.notAttempted) await sleep(matrix.delayMs ?? 250);
  }
  return results;
}

/** A capture names its side. The live side also names its scenarios: an explicit --only selection or --all-scenarios. */
function assertCaptureSelection(values) {
  if (!['live', 'mirage'].includes(values.side))
    throw new Error(`--side must be live or mirage.\n${mirageToolUsage('baseline-suite')}`);
  if (values.side === 'live' && !values.only && !values['all-scenarios'])
    throw new Error(
      'A live capture needs --only IDS|@FILE to name its scenarios, or --all-scenarios to capture every scenario of the matrix.',
    );
}

/** A selection that names an unknown scenario is refused before anything is written. */
function assertKnownScenarioIds(matrix, only) {
  const known = new Set(matrix.scenarios.map((scenario) => scenario.id));
  const unknown = (only ?? []).filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`Unknown scenario ids: ${unknown.join(', ')}`);
}

async function main() {
  const { values, positionals } = parseToolCommand('baseline-suite', toolArguments('baseline-suite'), {
    allowPositionals: true,
  });
  const action = positionals[0];
  if (action !== undefined && !TOOL_ACTIONS['baseline-suite'].includes(action))
    throw unknownNameError(`Unknown baseline-suite action "${action}"; use capture or compare.`, {
      kind: 'action',
      name: action,
      names: TOOL_ACTIONS['baseline-suite'],
      next: ' Run paqvilo mirage baseline-suite --help for options.',
    });
  if (positionals.length !== 1) throw new Error(mirageToolUsage('baseline-suite'));
  assertToolOptions('baseline-suite', values, [], { paths: false });
  if (action === 'capture') assertCaptureSelection(values);
  assertToolPaths('baseline-suite', values);
  const matrixFile = path.resolve(values.matrix);
  const matrix = validateMatrix(await readJsonOption('matrix', matrixFile));
  const outDir = path.resolve(values.out);
  const only = list(values.only);
  assertKnownScenarioIds(matrix, only);
  if (action === 'capture') return runCaptureAction({ action, values, matrix, matrixFile, outDir, only });
  return runCompareAction({ action, values, matrix, outDir, only });
}

const selectedScenarios = (matrix, only) => matrix.scenarios.filter((item) => !only || only.includes(item.id));

/** Refuses a run that would write one of `outputs` over a file that its options name, or over one of `captures`. */
async function assertSuiteOutputs(values, outputs, captures = []) {
  const { matrix, ids, config, state, allowlist, only } = values;
  const inputs = [matrix, ids, config, state, allowlist, values['evidence-changes'], ...captures];
  if (only?.startsWith('@')) inputs.push(only.slice(1));
  await assertKeepsInputs(outputs, inputs);
}

/** Refuses a capture of Mirage that would write over a file that the catalogue site names, or into the sources. */
async function assertSiteOutputs({ config, site, env, source }, outputs) {
  const [{ resolveSolutionRoots }, { siteInputFiles }] = await Promise.all([
    import('./lib/solution-roots.mjs'),
    import('./lib/site-input-files.mjs'),
  ]);
  const cfg = site ? await (await import('../lense/config.mjs')).loadConfig({ site, env, config, source }) : null;
  const sourceDir = path.resolve(source ?? cfg.sourceDir);
  const { roots } = await resolveSolutionRoots({ sourceDir, catalogue: cfg?.mirageConfig });
  await assertKeepsInputs(outputs, await siteInputFiles({ configFile: cfg?.configFile }, cfg?.mirageConfig));
  await assertKeepsSources(outputs, [sourceDir, ...roots]);
}

const captureOutputs = (outDir, scenarios, label) =>
  scenarios.flatMap((item) => CAPTURE_FILES.map((name) => path.join(scenarioDir(outDir, item, label), name)));

/** The side that `--side` names, ready to capture. */
async function captureSide({ values, matrix, matrixFile, outDir }) {
  if (values.side === 'live') {
    if (!matrix.origin) throw new Error('matrix.origin (HTTPS reference origin) is required for the live side.');
    return liveSide({
      matrix,
      allowWrites: Boolean(values['allow-writes']),
      cwd: path.dirname(matrixFile),
      outputRoot: outDir,
      signInOut: path.join(outDir, '_sign-in'),
    });
  }
  if (values.side === 'mirage') {
    return mirageSide({
      matrix,
      config: values.config,
      site: values.site,
      env: values.env,
      source: values.source,
      state: values.state,
      headed: Boolean(values.headed),
      workDir: path.resolve(values['work-dir'] ?? path.join(outDir, '.runtime')),
    });
  }
  throw new Error('--side must be live or mirage.');
}

async function runCaptureAction({ action, values, matrix, matrixFile, outDir, only }) {
  // `run` is a short token scenarios embed in values that must be unique per run yet equal on both sides.
  const ids = {
    run: matrix.runToken ?? 'r1',
    ...(values.ids ? await readJsonOption('ids', values.ids) : {}),
  };
  assertRecordAliases(matrix, only, ids, values.ids);
  const label = validateCaptureLabel(values.label ?? values.side);
  const selected = selectedScenarios(matrix, only);
  const outputs = [path.join(outDir, `run-${label}.json`), ...captureOutputs(outDir, selected, label)];
  await assertSuiteOutputs(values, outputs);
  // The output-boundary (linked folder) preflight is a safety check and runs first; the source requirement follows,
  // still before any runtime or browser work.
  for (const scenario of selected)
    await ensureCaptureDestination(scenarioDir(outDir, scenario, label), outDir, { create: false });
  await ensureCaptureDestination(path.join(outDir, '_sign-in'), outDir, { create: false });
  if (values.side === 'mirage' && !values['work-dir'])
    await ensureCaptureDestination(path.join(outDir, '.runtime'), outDir, { create: false });
  const startedAt = new Date().toISOString();
  await ensureCaptureDestination(outDir, outDir, {
    create: false,
    files: [`run-${label}.json`, `run-${label}-${startedAt.replaceAll(':', '')}.json`],
  });
  if (values.side === 'mirage' && !values.source && !values.site)
    throw new Error(
      `A mirage capture needs the portal source: --source DIR or --config FILE --site ID.\n${mirageToolUsage('baseline-suite')}`,
    );
  if (values.side === 'mirage') await assertSiteOutputs(values, outputs);
  const side = await captureSide({ values, matrix, matrixFile, outDir });

  let results;
  try {
    results = await captureMatrix({ matrix, side, outDir, label, ids, only });
  } finally {
    await side.close();
  }
  const run = {
    version: 1,
    action,
    side: values.side,
    label,
    startedAt,
    finishedAt: new Date().toISOString(),
    allowWrites: Boolean(values['allow-writes']),
    allScenarios: Boolean(values['all-scenarios']),
    scenarios: results,
    totals: {
      captured: results.filter((r) => r.status === 'captured').length,
      failed: results.filter((r) => r.status === 'failed').length,
      error: results.filter((r) => r.status === 'error').length,
      blockedWrites: results.reduce((sum, r) => sum + (r.blockedWrites ?? 0), 0),
      notAttempted: results.filter((r) => r.notAttempted).length,
    },
  };
  await ensureCaptureDestination(outDir, outDir, {
    files: [`run-${label}.json`, `run-${label}-${startedAt.replaceAll(':', '')}.json`],
  });
  await fs.writeFile(path.join(outDir, `run-${label}.json`), JSON.stringify(run, null, 2));
  // Keep every run: run-<label>.json is the latest, run-<label>-<startedAt>.json (colon-free) the history.
  await fs.writeFile(
    path.join(outDir, `run-${label}-${startedAt.replaceAll(':', '')}.json`),
    JSON.stringify(run, null, 2),
  );
  if (run.totals.error) process.exitCode = 2;
  else process.exitCode = run.totals.failed || run.totals.blockedWrites ? 1 : 0;
  console.log(
    JSON.stringify(
      reportResult({ run: path.join(outDir, `run-${label}.json`), totals: run.totals }, process.exitCode === 0),
    ),
  );
}

async function runCompareAction({ action, values, matrix, outDir, only }) {
  const selected = selectedScenarios(matrix, only);
  const labels = [values.live ?? 'live', values.mirage ?? 'mirage', values['second-live']].filter(Boolean);
  await assertSuiteOutputs(
    values,
    [
      path.join(outDir, 'report.json'),
      path.join(outDir, 'summary.md'),
      ...selected.map(({ id }) => path.join(outDir, ...id.split('/'), 'diff.json')),
    ],
    labels.flatMap((label) => captureOutputs(outDir, selected, label)),
  );
  const allowlist = values.allowlist ? await loadAllowlist(values.allowlist) : { entries: [] };
  const changes = values['evidence-changes'] ? (await loadEvidenceChanges(values['evidence-changes'])).changes : [];
  const report = {
    version: 1,
    action,
    generatedAt: new Date().toISOString(),
    live: values.live ?? 'live',
    mirage: values.mirage ?? 'mirage',
    allowlist: values.allowlist ? path.resolve(values.allowlist) : null,
    evidenceChangesFile: values['evidence-changes'] ? path.resolve(values['evidence-changes']) : null,
    scenarios: [],
  };
  const results = [];
  for (const scenario of selected) {
    const liveDir = scenarioDir(outDir, scenario, report.live);
    const mirageDir = scenarioDir(outDir, scenario, report.mirage);
    const secondDir = values['second-live'] ? scenarioDir(outDir, scenario, values['second-live']) : null;
    for (const source of [liveDir, mirageDir, secondDir].filter(Boolean))
      await ensureCaptureDestination(source, outDir, { create: false });
    results.push(
      await compareScenario({
        scenario,
        liveDir,
        mirageDir,
        secondDir,
        allowlist,
        changes,
        origins: [matrix.origin, siteOriginPlaceholder(matrix.origin)].filter(Boolean),
      }),
    );
  }
  // Evidence age is decided once every scenario is compared: the proof scenarios of each change are checked here.
  if (changes.length) report.evidenceChanges = finalizeEvidenceChanges(results, changes);
  for (const result of results) {
    await ensureCaptureDestination(path.join(outDir, ...result.id.split('/')), outDir, { files: ['diff.json'] });
    await fs.writeFile(path.join(outDir, ...result.id.split('/'), 'diff.json'), JSON.stringify(result, null, 2));
    report.scenarios.push({
      id: result.id,
      verdict: result.verdict,
      counts: result.counts,
      signatures: result.signatures,
      ...(result.screenshot ? { screenshot: result.screenshot } : {}),
      reason: result.reason,
    });
    console.log(
      JSON.stringify({ scenario: result.id, verdict: result.verdict, counts: result.counts, reason: result.reason }),
    );
  }
  Object.assign(report, summarize(report));
  await ensureCaptureDestination(outDir, outDir, { files: ['report.json', 'summary.md'] });
  await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  await fs.writeFile(path.join(outDir, 'summary.md'), summaryMarkdown(report));
  process.exitCode = report.totals.fail || report.totals.error ? 1 : 0;
  const written = {
    report: path.join(outDir, 'report.json'),
    totals: report.totals,
    topSignatures: report.bySignature.slice(0, 10),
  };
  console.log(JSON.stringify(reportResult(written, process.exitCode === 0)));
}

if (startedAsProgram(import.meta.url)) {
  /* NOSONAR: module-level promise chain must not block evaluation */ main().catch((error) => {
    console.error(printableText(error.message));
    process.exitCode = 1;
  });
}

// Test seam: the live side with its injected bridge, evidence receiver and browser-session write net, and the Mirage side.
export const __testing = { liveSide, openCaptureWriteNet, mirageSide, openSideBrowser };
