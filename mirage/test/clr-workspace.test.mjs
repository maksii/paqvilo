// @test-kind tooling: the plug-in test support closes a pooled CLR host before the folder it runs from is removed, and the CLR fixture fails a test file that leaves a pooled host running
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';

const url = (relative) => JSON.stringify(new URL(relative, import.meta.url).href);
// A test file of its own: the check at the end of a file and the order of a test's cleanup are observed from outside.
// PAQ_PROBE_VARIANT chooses who owns the pooled runtime; the second test reports what the first one left. `inTest`: the
// first test imports the CLR fixture itself, as a test does that sets the environment the fixture reads when it loads;
// else the file imports it.
const probeSource = (inTest) => `
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
${inTest ? 'let clrSdk, compileClr;' : `import { clrSdk, compileClr } from ${url('./fixtures/clr-sdk.mjs')};`}
import { storeFixture, user } from ${url('./fixtures/plugin-widget-store.mjs')};
import { clrHostPoolStatus, closeClrHostPool, prepareClrRuntime } from ${url('../lib/plugin-clr.mjs')};
import { pluginCatalogue, runPluginPhase } from ${url('../lib/exported-plugins.mjs')};
import { clrWorkspace } from ${url('./support/clr-workspace.mjs')};
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from ${url('../testing/owned-fixture.mjs')};

const variant = process.env.PAQ_PROBE_VARIANT;
const SOURCE = 'using System;using Microsoft.Xrm.Sdk;namespace Invented {public sealed class Stamp:IPlugin {public void Execute(IServiceProvider services){var c=(IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));((Entity)c.InputParameters["Target"])["title"]="Stamped";}}}';
const step = {
  id: '30000000-0000-0000-0000-000000000001', enabled: true, entity: 'widget', message: 'Create', stage: 20, rank: 1,
  mode: 0, supportedDeployment: 0, filteringAttributes: [], images: [], typeName: 'Invented.Stamp',
  assemblyId: 'invented', assemblyName: 'Stamp',
};
function compiled(root) {
  const sdk = clrSdk(), source = path.join(root, 'Stamp.cs');
  fs.writeFileSync(source, SOURCE);
  compileClr(source, path.join(root, 'Stamp.dll'), { references: [sdk] });
  return {
    trust: 'execute-local-assembly', root, assembly: 'Stamp.dll', typeName: 'Invented.Stamp',
    sdkRoot: path.dirname(sdk), sdkAssembly: path.basename(sdk), cacheRoot: path.join(root, 'cache'),
    persistentHost: true,
    serviceProfile: { userId: user, evidence: 'Invented pooled probe', grants: [] },
    context: { initiatingUserId: user, organizationId: user, businessUnitId: user },
  };
}
async function stamped(runtime) {
  const store = storeFixture(), runtimes = new Map([[step.id, runtime]]);
  const items = pluginCatalogue({ plugins: { steps: [step] }, runtimes, overrides: { ['plugin-step:' + step.id]: { mode: 'clr' } } });
  store.setPluginPipeline((context) => runPluginPhase({ ...context, store, items, handlers: new Map(), runtimes, diagnostic: () => {} }));
  await store.create('widgets', { title: 'Authored' });
  return store.snapshot().tables.widget.at(-1).title;
}

let root;
test('a pooled runtime of the test runs a step', async (t) => {
  ${inTest ? `({ clrSdk, compileClr } = await import(${url('./fixtures/clr-sdk.mjs')}));` : ''}
  let runtime;
  if (variant === 'workspace') {
    const workspace = await clrWorkspace(t, 'paqvilo-clr-workspace-');
    root = workspace.root;
    runtime = await workspace.prepare(compiled(root));
  } else {
    root = await makeTemporaryDirectory(path.join(process.env.PAQ_PROBE_FOLDER, 'probe-'));
    // The order that never ended: the folder goes first, and the pool that runs from it closes later.
    if (variant === 'folder-first') ownedFixture(t).add(() => removeFixtureDirectory(root, { retries: 2, retryDelay: 10 }));
    // Nobody owns the runtime of this variant; what the test does own is released whatever the check at the end says.
    if (variant === 'leaked') ownedFixture(t).add(() => console.log('OWNED released'));
    runtime = await prepareClrRuntime(compiled(root));
    if (variant === 'folder-first') ownedFixture(t).add(() => closeClrHostPool({ runtime }));
  }
  assert.equal(await stamped(runtime), 'Stamped');
  assert.equal(clrHostPoolStatus().length, 1);
});
test('what the test before left', () => {
  console.log('PROBE ' + JSON.stringify({ hosts: clrHostPoolStatus().length, folder: fs.existsSync(root) }));
});
`;

// `runner`: as the test lanes run a file (node --test, a process of its own per file); else the file is run directly.
async function probe(t, variant, { runner = false, inTest = false } = {}) {
  const folder = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-clr-probe-'));
  // A host the probe left ends with the probe; its folder goes once Windows lets go of it.
  ownedFixture(t).remove(() => removeFixtureDirectory(folder));
  const file = path.join(folder, 'probe.test.mjs');
  await fs.writeFile(file, probeSource(inTest));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'));
  const child = spawn(process.execPath, [...(runner ? ['--test'] : []), '--test-reporter=spec', file], {
    env: { ...env, PAQ_PROBE_VARIANT: variant, PAQ_PROBE_FOLDER: folder },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    signal: t.signal,
  });
  let output = '';
  // Each stream decodes its own bytes: a character that arrives in two chunks is put together before it is added.
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  const [code] = await once(child, 'close');
  const left = /^PROBE (.+)$/m.exec(output);
  return { code, output, left: left && JSON.parse(left[1]) };
}

test(
  'a workspace closes its pooled host and then removes its folder when the test ends',
  { skip: CLR_SKIP },
  async (t) => {
    const { code, output, left } = await probe(t, 'workspace');
    assert.equal(code, 0, output);
    assert.deepEqual(left, { hosts: 0, folder: false }, output);
  },
);

// node:test reports a failed `after` hook of the file itself but lets a file that is run directly end with 0; under
// `node --test` the runner fails the file for the reported hook. The check fails the file in both forms.
for (const runner of [true, false])
  test(
    `a test file that leaves a pooled host of its own running fails at its end: ${runner ? 'node --test' : 'run directly'}`,
    { skip: CLR_SKIP },
    async (t) => {
      const { code, output, left } = await probe(t, 'leaked', { runner });
      assert.deepEqual(left, { hosts: 1, folder: true }, output);
      assert.equal(code, 1, output);
      assert.match(output, /A pooled CLR host still runs at the end of this test file/);
      assert.match(output, /✔ a pooled runtime of the test runs a step/, 'the tests themselves pass');
    },
  );

// node:test gives a hook that a module registers while a test runs to that test, and runs it before the hooks the test
// registers later: the check of a fixture that a test imports comes before the cleanup of that test's owner.
test(
  'a fixture that a test imports checks after the owned resources of that test are released',
  { skip: CLR_SKIP },
  async (t) => {
    const { code, output, left } = await probe(t, 'workspace', { inTest: true });
    assert.equal(code, 0, output);
    assert.deepEqual(left, { hosts: 0, folder: false }, output);
  },
);

test(
  'a fixture that a test imports fails for a pooled host the test leaves, and what the test owns is released',
  { skip: CLR_SKIP },
  async (t) => {
    const { code, output, left } = await probe(t, 'leaked', { inTest: true });
    assert.equal(code, 1, output);
    assert.match(output, /A pooled CLR host still runs at the end of this test file/);
    assert.match(output, /OWNED released/);
    assert.deepEqual(left, { hosts: 1, folder: true }, output);
  },
);

test(
  'a folder removed before the pool that runs from it fails at once and names the held file',
  { skip: CLR_SKIP || (process.platform !== 'win32' && 'only Windows refuses to remove a program that runs') },
  async (t) => {
    const { code, output, left } = await probe(t, 'folder-first');
    assert.equal(code, 1, output);
    assert.match(output, /was not removed in 3 attempts: .+[\\/]cache[\\/]clr-pool-[^\\/]+[\\/].+ is still in use/);
    // The later closer still ran: no host outlives the test, and the folder that could not be removed is kept.
    assert.deepEqual(left, { hosts: 0, folder: true }, output);
  },
);
