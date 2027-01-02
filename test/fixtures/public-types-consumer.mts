// A strict TypeScript consumer of the public entry points: no cast, no annotation that the declarations should supply.
import { chromium, devices } from 'playwright-core';
import {
  createMirageContext,
  createSimulator,
  DataError,
  importSolutionData,
  loadCompanionServices,
  loadProjectConfig,
  preflight,
} from 'paqvilo/mirage';
import { browserLaunchOptions, observePageLifecycle, runAcceptance } from 'paqvilo/mirage/acceptance';
import { createPortalRenderer, generateDataset, importPortal, mergeDataset } from 'paqvilo/mirage/fixtures';
import { discoverPacks } from 'paqvilo/mirage/packs';
import {
  connectRuntime,
  createFixtureRecipes,
  createPortalSession,
  fixedClock,
  runSessionMatrix,
  signInContext,
} from 'paqvilo/mirage/testing';
import { DataverseClient } from 'paqvilo/dataverse';
import { analyzeProject, loadConfig } from 'paqvilo/lense';

const signal = AbortSignal.timeout(60_000);
const simulator = await createSimulator({ config: './paqvilo.config.yml', site: 'contoso', port: 0, signal });
const { cookieHeader } = simulator.signIn('invented', { roles: ['Reader'] });
const home: Response = await fetch(simulator.url, { headers: { cookie: cookieHeader } });
await simulator.live.connect('http://127.0.0.1:9222');
const listening: boolean = simulator.server.listening;
const requests: number | undefined = simulator.dataverse?.requests().length;
await simulator.store.update('x_item', 'invented', { x_name: 'Changed' }, { admin: true });
await simulator.applyPreset('review');
await simulator.settle();
const quiet: string[] = (await simulator.settle({ companions: true, timeoutMs: 5000 })).notDrainable;
const drained: string[] = (await simulator.settle({ companions: { timeoutMs: 5000 } })).drained;
const reportIfRequested = await simulator.settle({ companions: listening });
const services: string[] | undefined = reportIfRequested?.drained;
// @ts-expect-error a boolean flag can be false, in which case there is no report
reportIfRequested.drained;
const companionOverrides = { worker: { env: { MODE: 'local', TOKEN: null }, args: ['--port', '0'] } };
const [service] = await loadCompanionServices({ config: './paqvilo.config.yml', site: 'contoso', companionOverrides });
const command: string[] = service.command;
const blocking: number = (await simulator.preflight({ strict: true })).summary.blocking;
const browser = await chromium.launch(browserLaunchOptions({ ...devices['Desktop Edge'], headless: true }));
const browserContext = await browser.newContext();
await signInContext(browserContext, simulator, 'invented');
const page = await browserContext.newPage();
const lifecycle = await observePageLifecycle(page, { origin: simulator.url });
const passed: boolean = (await lifecycle.settle({ quietMs: 100 })).passed;

const api = await createSimulator({ runtime: { kind: 'dataverse-api' }, solutionRoots: ['./solution'] });
const port: number = api.port;
// @ts-expect-error a runtime without a portal signs no contact in
api.signIn('invented');

const context = await createMirageContext({ projectFile: new URL('file:///invented/mirage.project.yml') });
const bound = await context.createSimulator({ initial: context.initialState(), watch: false });
const visitor = await createPortalSession({ origin: bound.url, contactId: 'invented' });
const matrix = await runSessionMatrix({
  sessions: [visitor],
  cases: [{ id: 'home', run: async (session, cell) => (await session.request('/', { signal: cell.signal })).status }],
  onResult: ({ state }) => state,
});
const status: number | undefined = matrix.results[0]?.value;
const runtime = await connectRuntime({ origin: simulator.url });
const stop = runtime.trace.subscribe((event) => event.kind);
stop();
await stop.closed;

const recipe = createFixtureRecipes({ baseline: { state: { rows: 1 } } }).create('baseline');
const time: number = recipe.clock.advance(1000);
const project = await loadProjectConfig('./mirage.project.yml', { checkSources: false });
const metadata = await importSolutionData(project.solutionRoots, { signal });
await importSolutionData(metadata.roots);
const references: string[] = [];
for (const reference of project.references) references.push(reference.id);
const portal = await importPortal('./portal');
const text: string = await createPortalRenderer(portal, { clock: fixedClock() }).renderString('{{ now }}');
await discoverPacks({ portal, explicit: ['./pack.mjs'] });
mergeDataset({}, generateDataset({ schema: metadata.schema, counts: { x_item: 2 } }));
await preflight({ solutionRoots: ['./solution'], scenario: { requires: ['table:x_item'] }, env: { NAME: 'value' } });
const report = await runAcceptance({
  localUrl: simulator.url,
  outputDir: './evidence',
  flows: [{ name: 'home' }],
  prepareContext: (local) => local.newPage(),
});
const folder: string = report.evidenceDirectory;
const client = new DataverseClient({ environmentUrl: 'https://contoso.example', token: () => 'invented' });
const rows = await client.list('x_items');
const config = await loadConfig({ site: 'contoso', 'solution-root': ['./solution'] }, {}, { checkSource: false });
const complete: boolean = analyzeProject(config.sourceDir, { failOn: 'warning' }).complete;
const failure: string = new DataError('Invented', 404).code;

// A misspelt or unknown name is an error in the editor before it is one at run time.
// @ts-expect-error port
await createSimulator({ sourceDir: './portal', prot: 0 });
// @ts-expect-error an entry takes no startup profile by its ID
await createSimulator({ sourceDir: './portal', additionalPortals: [{ sourceDir: './second', profile: 'review' }] });
// @ts-expect-error config
await createMirageContext({ cofig: './paqvilo.config.yml' });
// @ts-expect-error contactId
await createPortalSession({ origin: simulator.url, contact: 'invented' });
// @ts-expect-error a session needs an origin
await createPortalSession({ contactId: 'invented' });

for (const runtimeHandle of [bound, api, simulator]) await runtimeHandle.close();
void [home, listening, requests, blocking, passed, port, status, time, folder, rows, complete, failure, references, text];
