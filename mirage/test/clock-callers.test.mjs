// @test-kind contract: a module reads the time of the server's clock, and each use of the computer's time says why
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'espree';

const root = fileURLToPath(new URL('../../', import.meta.url));
const REAL = /\bDate\.now\b|\bnew Date\(\)|\bsystemClock\b/;
const files = [...fs.globSync('mirage/lib/**/*.mjs', { cwd: root }), 'mirage/server.mjs'].map((file) =>
  file.split(path.sep).join('/'),
);
const childrenOf = (node) =>
  Object.values(node)
    .flat()
    .filter((child) => typeof child?.type === 'string');

/** The name a function is called by: its own, or the one of the variable, member or property that holds it. */
function nameOf(node, parent) {
  if (node.id) return node.id.name;
  if (parent?.type === 'VariableDeclarator') return parent.id.name ?? null;
  return parent?.type === 'Property' || parent?.type === 'MethodDefinition' ? (parent.key.name ?? null) : null;
}

/** Parameters whose default is the computer's time: `{ name, index, key }`; key is null for a plain parameter. */
function defaultsOf(node, parent, source) {
  const name = nameOf(node, parent),
    real = (value) => REAL.test(source.slice(...value.range));
  return node.params.flatMap((param, index) => {
    const pattern = param.type === 'AssignmentPattern' ? param.left : param;
    if (pattern.type === 'Identifier')
      return param !== pattern && real(param.right) ? [{ name, index, key: null }] : [];
    if (pattern.type !== 'ObjectPattern') return [];
    return pattern.properties
      .filter((property) => property.value?.type === 'AssignmentPattern' && real(property.value.right))
      .map((property) => ({ name, index, key: property.key.name }));
  });
}

function read(sources) {
  const defaults = [],
    calls = [];
  for (const [file, source] of sources) {
    const walk = (node, parent) => {
      if (/Function/.test(node.type))
        defaults.push(...defaultsOf(node, parent, source).map((entry) => ({ ...entry, file })));
      const called = node.type === 'CallExpression' ? (node.callee.name ?? node.callee.property?.name) : null;
      if (called) calls.push({ file, called, args: node.arguments });
      for (const child of childrenOf(node)) walk(child, node);
    };
    walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true }), null);
  }
  return { defaults, calls };
}

/** Whether a call gives the parameter. An options object that this reading cannot follow counts as "not seen". */
function gives({ args }, { index, key }) {
  if (args.slice(0, index + 1).some((arg) => arg.type === 'SpreadElement')) return false;
  const given = args[index];
  if (!given || !key) return Boolean(given);
  return given.type === 'ObjectExpression' && given.properties.some((property) => property.key?.name === key);
}

function silentCallers(sources) {
  const { defaults, calls } = read(sources);
  return new Set(
    defaults.flatMap((entry) =>
      calls
        .filter((call) => call.called === entry.name && !gives(call, entry))
        .map((call) => `${call.file} ${entry.name}`),
    ),
  );
}

// Calls without a time of the server's clock, by the reason. A new entry needs one of these reasons.
const REASONS = {
  'the computer: files, processes, certificates, browsers and other programs': [
    'mirage/lib/connector-runtime.mjs createScriptHost',
    'mirage/lib/custom-connector-script.mjs dotnetSdk',
    'mirage/lib/dataverse-customapi.mjs releaseClrRuntime',
    'mirage/lib/dataverse-tds.mjs createSelfSignedCertificate',
    'mirage/lib/dataverse-tls.mjs createSelfSignedCertificate',
    'mirage/lib/dotnet-sdk-readiness.mjs dotnetSdk',
    'mirage/lib/native-services.mjs requestTimeZone',
    'mirage/lib/opened-windows.mjs responsesRead',
    'mirage/lib/organization-backend.mjs releaseClrRuntime',
    'mirage/lib/organization-host.mjs releaseClrRuntime',
    'mirage/lib/organization-host.mjs sweepClrDirectories',
    'mirage/lib/page-observer.mjs cancelNavigationRequests',
    'mirage/lib/plugin-uploaded.mjs releaseClrRuntime',
    'mirage/lib/service-bus-endpoint.mjs verifySharedAccessSignature',
    'mirage/lib/solution-inventory.mjs dotnetSdk',
    'mirage/lib/standalone-runtime.mjs createRuntimeIdentity',
    'mirage/lib/sync-io-worker.mjs createAzuriteStorage',
    'mirage/lib/sync-io-worker.mjs createServiceBusEmulatorBus',
    'mirage/lib/time-control.mjs createServerClock',
    'mirage/server.mjs createRuntimeIdentity',
    'mirage/server.mjs sseClients',
  ],
  'the value holds its date, or only its type or name is used': [
    'mirage/lib/data.mjs compileFilter',
    'mirage/lib/dataverse-condition-checks.mjs readConditionDate',
    'mirage/lib/dataverse-hierarchy.mjs createMetadataService',
    'mirage/lib/dataverse-metadata-messages.mjs createMetadataService',
    'mirage/lib/dataverse-metadata-tables.mjs createMetadataService',
    'mirage/lib/dataverse-payload-reader.mjs convertScalar',
    'mirage/lib/dataverse-query-expression.mjs convertScalar',
    'mirage/lib/dataverse-records.mjs nativeFetchSchema',
    'mirage/lib/dataverse-soap-metadata.mjs createMetadataService',
    'mirage/lib/dataverse-solution-assets.mjs claimName', // another function of that name
    'mirage/lib/flow-dates.mjs parseNetDate',
    'mirage/lib/liquid-dotnet.mjs parseNetDate',
    'mirage/lib/liquid.mjs parseNetDate',
  ],
  'the server clock comes in an object that the caller hands on (organization, options)': [
    'mirage/lib/dataverse-api.mjs createRequestContext',
    'mirage/lib/flow-runs.mjs createFlowRunStore',
    'mirage/lib/form-service.mjs submitForm',
    'mirage/lib/liquid.mjs visitorAccess',
    'mirage/lib/organization-host.mjs startDataverseApi',
    'mirage/lib/organization-providers.mjs buildProviders',
    'mirage/lib/organization-providers.mjs createServiceBusEmulatorBus',
    'mirage/lib/page-access.mjs visitorAccess',
    'mirage/lib/preset-defaults.mjs seedRecordDefaults',
    'mirage/lib/runtime-clock.mjs tokenNow', // the clock's own method
    'mirage/lib/standalone-runtime.mjs createRequestContext',
    'mirage/server.mjs createRequestContext',
  ],
};

const contents = files.map((file) => [file, fs.readFileSync(path.join(root, file), 'utf8')]);

test('a caller that leaves out the clock of a function is known, with the reason', () => {
  const known = Object.values(REASONS).flat();
  const found = [...silentCallers(contents)];
  assert.deepEqual(
    found.filter((entry) => !known.includes(entry)),
    [],
    'Pass the clock of the store, or add the caller to the reason it has.',
  );
  assert.deepEqual(
    known.filter((entry) => !found.includes(entry)),
    [],
    'These callers pass a clock now, or are gone: remove them from the list.',
  );
});

test('the reading sees a caller that leaves out the clock', () => {
  const sources = [
    [
      'a.mjs',
      'export function issue({ user, clock = () => Date.now() }) {}\nexport const stamp = (row, now = Date.now()) => now;',
    ],
    ['b.mjs', 'issue({ user });\nstamp(row);\nissue(options);'],
    ['c.mjs', 'issue({ user, clock });\nstamp(row, 5);\nlib.issue({ clock: other });'],
  ];
  assert.deepEqual([...silentCallers(sources)], ['b.mjs issue', 'b.mjs stamp']);
});

// Modules that read the computer's time themselves (a default and the fallback of a clock do not count), by the reason.
const DIRECT = {
  'durations, limits and pauses of this process': [
    'mirage/lib/connector-runtime.mjs',
    'mirage/lib/liquid-engine.mjs',
    'mirage/lib/message-bus.mjs',
    'mirage/lib/outbox.mjs',
    'mirage/lib/plugin-clr.mjs',
    'mirage/lib/project-code-watch-worker.mjs',
    'mirage/lib/project-code-watch.mjs',
    'mirage/lib/runtime-clock.mjs',
    'mirage/lib/service-bus-broker.mjs',
    'mirage/lib/state-copy.mjs',
    'mirage/lib/state-file-claim.mjs',
    'mirage/lib/sync-io-bridge.mjs',
    'mirage/lib/trace-hosts.mjs',
  ],
  'files, source reads and the evidence of this program (logs, exports, captures)': [
    'mirage/lib/abandoned-snapshot.mjs',
    'mirage/lib/asset-cache.mjs',
    'mirage/lib/audit-log.mjs',
    'mirage/lib/evidence.mjs',
    'mirage/lib/fingerprint-store.mjs', // the age of stored digests and of what interrupted writes left
    'mirage/lib/footer-capture.mjs',
    'mirage/lib/header-notification-capture.mjs',
    'mirage/lib/observed-pagecopy-layout.mjs',
    'mirage/lib/observed-snippet-composition.mjs',
    'mirage/lib/observed-stylesheets.mjs',
    'mirage/lib/persona-contexts.mjs',
    'mirage/lib/response-headers.mjs', // the start of the process, for Last-Modified
    'mirage/lib/shell-capture.mjs',
    'mirage/lib/sim-activity.mjs',
    'mirage/lib/sim-trace-routes.mjs',
    'mirage/lib/source-report.mjs',
    'mirage/lib/standalone-runtime.mjs',
    'mirage/lib/transactional-files.mjs',
    'mirage/lib/verification-witness.mjs',
    'mirage/server.mjs',
  ],
  'a program with the time of the computer: a browser, a device, Azurite, an Azure client, the Functions host': [
    'mirage/lib/browser-policy-diagnostics.mjs',
    'mirage/lib/context-observer.mjs',
    'mirage/lib/functions-dispatcher.mjs',
    'mirage/lib/functions-host.mjs',
    'mirage/lib/functions-service-bus.mjs',
    'mirage/lib/intentional-abort.mjs',
    'mirage/lib/model-driven/app.mjs',
    'mirage/lib/model-driven/date-control.mjs',
    'mirage/lib/model-driven/offline.mjs',
    'mirage/lib/model-driven/pcf-runtime.mjs',
    'mirage/lib/navigation-holds.mjs',
    'mirage/lib/navigation-settle.mjs',
    'mirage/lib/opened-windows.mjs',
    'mirage/lib/page-lifecycle.mjs',
    'mirage/lib/page-observer.mjs',
    'mirage/lib/page-watch.mjs',
    'mirage/lib/quick-view-replacements.mjs',
    'mirage/lib/richtext-actions.mjs',
    'mirage/lib/service-bus-endpoint.mjs',
    'mirage/lib/storage-azurite.mjs',
  ],
  'only a value that differs, or the kind of a value': [
    'mirage/lib/dataverse-soap.mjs', // a clock that answers no date
    'mirage/lib/platform.mjs', // the id of a list on a page
  ],
};
// server.mjs answers portal requests: each of its reads is counted, so a new one is looked at.
const SERVER_READS = 16;

function directReads(source) {
  let count = 0;
  const walk = (node) => {
    if (node.type === 'AssignmentPattern') return walk(node.left);
    if (node.type === 'LogicalExpression' && node.operator !== '&&') return walk(node.left);
    const now = node.type === 'MemberExpression' && node.object.name === 'Date' && node.property.name === 'now';
    if (now || (node.type === 'NewExpression' && node.callee.name === 'Date' && !node.arguments.length)) count += 1;
    // `clock ? clock() : Date.now()` is a fallback too.
    const parts = node.type === 'ConditionalExpression' ? [node.test, node.consequent] : childrenOf(node);
    parts.forEach(walk);
  };
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true }));
  return count;
}

const readsReal = (node) =>
  (node?.type === 'CallExpression' && node.callee.object?.name === 'Date' && node.callee.property?.name === 'now') ||
  (node?.type === 'NewExpression' && node.callee.name === 'Date' && !node.arguments.length);

/**
 * Names that hold a reading of the computer's time and are used for more than a comparison or a distance: `name > use`, where the
 * use is the member or the call that takes it. One reading may serve a time-out and, further down, a date that is stored.
 */
function passedOn(source) {
  const found = new Set();
  // A block that declares the name again means another value.
  const hides = (node, own) =>
    node.type === 'BlockStatement' &&
    node.body.some((item) => item.declarations?.some((entry) => entry !== own && entry.id.name === own.id.name));
  const uses = (node, parent, own, holder) => {
    const { name } = own.id;
    if (hides(node, own)) return;
    if (node.type === 'Identifier' && node.name === name) {
      const member = parent.type === 'MemberExpression' && parent.property === node && !parent.computed;
      const label = parent.type === 'Property' && parent.key === node && parent.value !== node;
      const declared = parent.type === 'VariableDeclarator' && parent.id === node;
      if (!member && !label && !declared && parent.type !== 'BinaryExpression') found.add(`${name} > ${holder}`);
      return;
    }
    let next = holder;
    if (node.type === 'Property') next = node.key.name ?? holder;
    else if (node.type === 'CallExpression') next = node.callee.name ?? node.callee.property?.name ?? holder;
    else if (node.type === 'AssignmentExpression') next = node.left.property?.name ?? node.left.name ?? holder;
    for (const child of childrenOf(node)) uses(child, node, own, next);
  };
  const walk = (node, scope) => {
    const inner = /Function|^Program$/.test(node.type) ? node : scope;
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && readsReal(node.init))
      uses(inner, inner, node, 'value');
    for (const child of childrenOf(node)) walk(child, inner);
  };
  const program = parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true });
  walk(program, program);
  return [...found];
}

// The only readings that mirage/server.mjs passes on; nothing that a portal answers or stores.
const SERVER_PASSED_ON = [
  'sourcesReadAt > since', // the watcher compares it with the times of files
  'sourcesReadAt > sourcesReadAt', // read again after a reload
  'now > created', // the hour that a staged upload may wait
  'started > at', // the request log
];

test("a reading of the computer's time that the portal host passes on is known", () => {
  const [, source] = contents.find(([file]) => file === 'mirage/server.mjs');
  assert.deepEqual(passedOn(source), SERVER_PASSED_ON);
});

test('the reading sees a date that leaves together with a time-out', () => {
  const source = `function upload(entries) {
    const now = Date.now();
    for (const entry of entries) if (now - entry.created > 5) drop(entry);
    note({ row, now: new Date(now) });
    entries.push({ created: now });
  }`;
  assert.deepEqual(passedOn(source), ['now > now', 'now > created']);
});

test("a module that reads the computer's time itself is known, with the reason", () => {
  const known = Object.values(DIRECT).flat();
  const found = contents.filter(([, source]) => directReads(source)).map(([file]) => file);
  assert.deepEqual(
    found.filter((file) => !known.includes(file)),
    [],
    "Read the store's clock (runtime-clock.mjs), or add the module to the reason it has.",
  );
  assert.deepEqual(
    known.filter((file) => !found.includes(file)),
    [],
    'These modules read no real time now: remove them from the list.',
  );
  assert.equal(
    directReads(contents.find(([file]) => file === 'mirage/server.mjs')[1]),
    SERVER_READS,
    'A read in mirage/server.mjs came or went: use store.clock for what a portal answers or stores.',
  );
});

test('every task that waits on the server time says what a person calls it', () => {
  const unnamed = read(contents).calls.filter(({ file, called, args }) => {
    if (called !== 'schedule' || file.endsWith('runtime-clock.mjs')) return false;
    const options = args[2];
    if (options?.type !== 'ObjectExpression') return false;
    const has = (name) => options.properties.some((property) => property.key?.name === name);
    return has('name') && !has('label') && !has('real');
  });
  assert.deepEqual(
    unnamed.map(({ file }) => file),
    [],
    'Give the task a label (runtime-clock.mjs): an advance shows it.',
  );
});
