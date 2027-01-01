// @test-kind contract: Paqvilo's own shared host composition, close order and retry behaviour for the organization runtime.
// Shared host composition (lib/organization-host.mjs): both hosts compose through it. A runtime switch of a plug-in step to
// clr in the standalone host prepares the CLR runtime before the choice is stored, close runs in one order and
// the operation catalogue is memoised while the store revision and the sources are unchanged.
import test from 'node:test';
import { clrToolchain } from '../lib/clr-toolchain.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { loadOrganizationSources } from '../lib/solution-runtime-source.mjs';
import { composeOrganizationHost } from '../lib/organization-host.mjs';
import { tracedFetch } from '../lib/trace-hosts.mjs';
import { assemblyXml, stepXml, pluginId } from './plugin-fixture.mjs';
import { fixedClock, sequentialIds } from '../testing.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { statusResponseChunks } from '../lib/status-response.mjs';

const GUID = (n) => `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`;

test('a standalone runtime switch to clr prepares the CLR runtime and stores nothing when preparation fails', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'organization-host-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedPlugins</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/fx_widget/Entity.xml':
      '<Entity><Name>fx_widget</Name><EntityInfo><entity Name="fx_widget"><EntitySetName>fx_widgets</EntitySetName><PrimaryIdAttribute>fx_widgetid</PrimaryIdAttribute><PrimaryNameAttribute>fx_title</PrimaryNameAttribute><attributes><attribute PhysicalName="fx_widgetid"><Name>fx_widgetid</Name><Type>primarykey</Type></attribute><attribute PhysicalName="fx_title"><Name>fx_title</Name><Type>nvarchar</Type></attribute></attributes></entity></EntityInfo></Entity>',
    'solution/PluginAssemblies/Invented.WidgetRules/Invented.WidgetRules.xml': assemblyXml,
    [`solution/SdkMessageProcessingSteps/${pluginId(3)}.xml`]: stepXml(3),
  };
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), body);
  }
  // A trusted descriptor for the exact step and type whose assembly does not exist: preparing it must fail.
  const descriptor = {
    trust: 'execute-local-assembly',
    root,
    assembly: 'Invented.Missing.dll',
    typeName: 'Invented.WidgetRules.Validate',
    sdkRoot: root,
    sdkAssembly: 'Invented.Sdk.dll',
    cacheRoot: path.join(root, 'cache'),
    timeoutMs: 1000,
    context: { initiatingUserId: GUID(1), organizationId: GUID(2), businessUnitId: GUID(3) },
    serviceProfile: { userId: GUID(1), evidence: 'invented test profile', grants: [] },
  };
  const pack = {
    id: 'invented-clr',
    name: 'Invented CLR',
    description: 'Invented',
    matches: () => true,
    presets: () => ({}),
    pluginRuntimes: { [pluginId(3)]: descriptor },
  };
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    watch: false,
    packs: [pack],
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  const key = `plugin-step:${pluginId(3)}`;
  const items = await (await fetch(`${sim.url}/_sim/api/operations`)).json();
  assert.equal(items.items.find((item) => item.key === key)?.clrAvailable, true, 'the step has its trusted descriptor');
  const response = await fetch(`${sim.url}/_sim/api/config`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf },
    body: JSON.stringify({ operations: { [key]: { mode: 'clr' } } }),
  });
  const answer = await response.text();
  // With a CLR toolchain (.NET Framework on Windows, a .NET 10+ SDK elsewhere) the missing assembly is read; without
  // one the built-in CLR host is refused before reading it.
  assert.ok(response.status >= 400, answer);
  if (clrToolchain()) assert.match(JSON.parse(answer).error.message, /Invented\.Missing\.dll/);
  else assert.equal(JSON.parse(answer).error.code, 'LocalPluginClrUnavailable', answer);
  assert.equal(sim.store.state.simulator.operations?.[key], undefined, 'nothing is stored when preparation fails');
});

async function composed(t, extra = {}) {
  const store = await new DataStore({ state: emptyState() }).init();
  const sources = await loadOrganizationSources({ solutionRoots: [] });
  const notes = [];
  const host = await composeOrganizationHost({
    store,
    sources: { plugins: () => sources.metadata.plugins, workflows: () => sources.workflows, layers: () => [] },
    sourcesKey: () => sources,
    overrides: () => store.state.simulator?.operations ?? null,
    diagnostic: (entry) => notes.push(entry),
    ...extra,
  });
  ownedFixture(t).add(() => host.close());
  return { store, host, notes };
}

test('HTTP capability status reuses private snapshots and bytes, with fresh public and exposed registry reads', async (t) => {
  const { host, store } = await composed(t);
  const first = host.capabilityStatus({ reuse: true });
  assert.equal(host.capabilityStatus({ reuse: true }), first);
  assert.ok(Object.isFrozen(first.capabilityReport.modules[0].operations));
  const bytes = (value) => statusResponseChunks(value, { encoded: () => undefined }).filter(Buffer.isBuffer);
  const initialBytes = bytes(first);
  assert.equal(initialBytes.length, 2);
  assert.deepEqual(bytes(host.capabilityStatus({ reuse: true })), initialBytes);
  assert.equal(bytes(first)[1], initialBytes[1], 'The large report buffer is reused.');
  const publicValue = host.capabilityStatus();
  const capabilityName = Object.keys(first.capabilities)[0];
  publicValue.capabilities[capabilityName] = 'edited';
  publicValue.capabilityReport.modules.length = 0;
  assert.equal(host.capabilityStatus().capabilities[capabilityName], first.capabilities[capabilityName]);
  assert.ok(host.capabilityStatus().capabilityReport.modules.length);
  store.revision++;
  const revised = host.capabilityStatus({ reuse: true });
  assert.notEqual(revised, first);
  assert.deepEqual(revised, first);
  const registry = host.capabilities();
  const added = registry.add({ name: 'invented-late', kind: 'provider', level: 'contract' });
  assert.ok(host.capabilityStatus({ reuse: true }).capabilityReport.modules.some((row) => row.name === added.name));
  added.reason = 'Edited without a store revision';
  assert.equal(
    host.capabilityStatus({ reuse: true }).capabilityReport.modules.find((row) => row.name === added.name).reason,
    added.reason,
  );
  assert.equal(
    first.capabilityReport.modules.some((row) => row.name === added.name),
    false,
  );
});

test('close lets an accepted transaction publish its audit before detaching the organization', async (t) => {
  const { host, store } = await composed(t);
  await host.createBackend();
  await host.createOrganization({ settings: dataverseSettings({ enabled: true, tds: { enabled: false } }) });
  store.state.tables.organization[0].isauditenabled = true;
  store.state.mappings.account.dataverseMetadata = { IsAuditEnabled: true };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const write = store.transactLater(
    async () => {
      await store.create('account', { name: 'pending' }, { admin: true });
      entered.resolve();
      await release.promise;
    },
    { isolated: true },
  );
  await Promise.race([entered.promise, write]);
  const finishWrites = store.finishWrites.bind(store);
  t.mock.method(store, 'finishWrites', () => {
    release.resolve();
    return finishWrites();
  });
  try {
    await host.close();
  } finally {
    release.resolve();
  }
  await write;
  assert.equal(store.state.tables.account.length, 1);
  assert.deepEqual(
    store.state.tables.audit.map((row) => row.objectid.id),
    [store.state.tables.account[0].accountid],
  );
});

test('a stalled transaction uses one idle wait and reports one unfinished write during close', async (t) => {
  const { host, store, notes } = await composed(t);
  const release = Promise.withResolvers();
  const write = store.transactLater(() => release.promise);
  const finishWrites = store.finishWrites.bind(store);
  const drain = t.mock.method(store, 'finishWrites', () => finishWrites({ idleMs: 0 }));
  try {
    await host.close();
  } finally {
    release.resolve();
  }
  await assert.rejects(write, { code: 'HostEnded' });
  assert.equal(drain.mock.callCount(), 1);
  assert.equal(notes.filter(({ code }) => code === 'STATE_WRITES_UNFINISHED').length, 1);
});

test('close runs backend, organization, Dataverse API and managed identity in that order', async (t) => {
  const { host } = await composed(t);
  await host.createBackend();
  const organization = await host.createOrganization({
    settings: dataverseSettings({ enabled: true, tds: { enabled: false } }),
    change: (fn) => fn(),
  });
  await host.startApi({ host: '127.0.0.1' });
  assert.equal(
    organization.api.providers.connectors,
    host.connectors,
    'the organization api carries the host providers',
  );
  assert.equal(organization.api.secrets, null);
  assert.equal(typeof organization.api.packExport, 'function');
  const order = [];
  const spy = (name, target) => {
    const close = target.close;
    target.close = (...args) => {
      order.push(name);
      return close.apply(target, args);
    };
  };
  spy('backend', host.backend);
  spy('organization', organization);
  spy('api', host.dataverse);
  spy('managed-identity', host.managedIdentity);
  // The connector runtime is the host's providers.connectors: closeProviders closes it as the last step.
  spy('providers', host.connectors);
  // The trace store is frozen, so its close is recorded through the cancel of the capture it closes.
  await openNeverEndingCapture(host.traces, () => order.push('traces'));
  await host.close();
  assert.deepEqual(order, ['backend', 'organization', 'api', 'managed-identity', 'traces', 'providers']);
});

// A fake answer whose clone is the stream the capture reads; the caller never reads the answer itself.
function openBodyAnswer(clone) {
  return {
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': 'text/plain' }),
    body: new ReadableStream(),
    clone: () => ({ body: clone }),
  };
}

test('closing the host cancels an open capture of a body that never ends', async (t) => {
  const { host } = await composed(t);
  const cancelled = await openNeverEndingCapture(host.traces);
  await host.close();
  assert.equal(cancelled(), true, 'the host close cancels the body its capture reads');
});

// Opens a capture of a body that never ends in `traces` and resolves once the capture reads it; the returned function
// reports whether that body has been cancelled, and onCancel runs when it is.
async function openNeverEndingCapture(traces, onCancel = () => {}) {
  traces.configure({ level: 'full' });
  let readStarted;
  const started = new Promise((resolve) => {
    readStarted = resolve;
  });
  let cancelled = false;
  const clone = new ReadableStream(
    {
      pull() {
        readStarted();
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
        onCancel();
      },
    },
    { highWaterMark: 0 },
  );
  await tracedFetch(traces, { url: 'http://127.0.0.1/never-ends', fetch: async () => openBodyAnswer(clone) });
  await started;
  return () => cancelled;
}

test('closing a host that was given its trace store leaves the open captures of the store owner running', async (t) => {
  const parent = await composed(t);
  const persona = await composed(t, { traces: parent.host.traces });
  const cancelled = await openNeverEndingCapture(parent.host.traces);
  await persona.host.close();
  assert.equal(cancelled(), false, 'closing a host that does not own the store leaves the owner capture running');
  await parent.host.close();
  assert.equal(cancelled(), true, 'closing the owning host cancels the capture it opened');
});

test('a host close whose backend close rejects is retried by the next close, and a fulfilled close is not repeated', async (t) => {
  const { host } = await composed(t);
  await host.createBackend();
  const realClose = host.backend.close.bind(host.backend);
  let backendCloses = 0;
  host.backend.close = async () => {
    backendCloses += 1;
    if (backendCloses === 1) throw new Error('Invented backend close failure');
    return realClose();
  };
  await assert.rejects(host.close(), AggregateError);
  await host.close();
  await host.close();
  assert.equal(backendCloses, 2, 'the rejected close is retried once, and the fulfilled one is not run again');
});

test('concurrent host closes share one backend close', async (t) => {
  const { host } = await composed(t);
  await host.createBackend();
  const realClose = host.backend.close.bind(host.backend);
  let backendCloses = 0;
  host.backend.close = async () => {
    backendCloses += 1;
    return realClose();
  };
  await Promise.all([host.close(), host.close()]);
  assert.equal(backendCloses, 1);
});

test('the operation catalogue is memoised on an unchanged store revision and rebuilt after a commit', async (t) => {
  const { store, host } = await composed(t);
  const first = host.operations();
  assert.equal(host.operations(), first, 'an unchanged revision returns the same catalogue');
  assert.equal(host.pluginSteps(), host.pluginSteps());
  await store.transact(() => {
    (store.state.simulator ??= {}).operations = {};
  });
  assert.notEqual(host.operations(), first, 'a commit rebuilds the catalogue');
});

test('dashboard counts follow isolated writes without publishing them to the committed cache', async (t) => {
  const store = await new DataStore({ state: emptyState(), clock: fixedClock(0) }).init();
  const { host } = await composed(t, { store });
  const running = () => host.topology().activity.flows.running;
  assert.equal(running(), 0);
  await assert.rejects(
    store.transact(
      () => {
        store.state.tables.flowrun = [{ status: 'Running' }];
        assert.equal(running(), 1, 'the transaction sees its own changes despite the cached dashboard');
        throw new Error('roll back the flow');
      },
      { isolated: true },
    ),
    /roll back the flow/,
  );
  assert.equal(running(), 0, 'the rolled back flow never enters the shared dashboard');
  await store.transact(() => {
    store.state.tables.flowrun = [{ status: 'Running' }];
  });
  assert.equal(running(), 1, 'committing the flow invalidates the shared dashboard');
});

test('host clock and ids reach the store and the organization in the standalone host', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'organization-host-clock-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'solution', 'Other'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'solution', 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>InventedClock</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  const start = Date.parse('2026-03-01T00:00:00.000Z');
  const clock = fixedClock(start),
    ids = sequentialIds();
  const sim = await createSimulator({
    runtime: { kind: 'dataverse-api' },
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    port: 0,
    watch: false,
    clock,
    ids,
    simulation: { level: 'dry-run' },
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
  });
  ownedFixture(t).add(() => sim.close());
  assert.equal(sim.store.clock, clock);
  assert.equal(sim.store.ids, ids);
  assert.equal(sim.organization.clock(), start);
  clock.advance(1000);
  assert.equal(sim.organization.clock(), start + 1000);
});

test("the host's trace store dates spans by the runtime's clock and times them by its own", async (t) => {
  const start = Date.parse('2026-03-01T00:00:00.000Z');
  const clock = fixedClock(start);
  const store = await new DataStore({ state: emptyState(), clock }).init();
  const { host } = await composed(t, { store });
  host.traces.configure({ level: 'summary' });
  const span = host.traces.start({ kind: 'http', name: 'GET /', module: 'portal', operation: 'get' });
  clock.advance(86_400_000);
  span.end();
  // The Health timeline compares span dates with runtime.startedAt, so both come from the runtime's clock.
  assert.equal(host.traces.span(span.spanId).startedAt, new Date(start).toISOString());
  assert.equal(host.startedAt, start);
  // A day on the runtime's clock passed while the span ran for an instant: its duration is the real one.
  const { durationMs } = host.traces.span(span.spanId);
  assert.ok(durationMs >= 0 && durationMs < 86_400_000, String(durationMs));
});
