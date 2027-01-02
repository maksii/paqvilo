// @test-kind contract: Owned offline source rules check supplied definitions, not native service behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDirSync } from './fixture.mjs';
import { analyzeFlows, flowRules } from '../lense/analysis/flow-rules.mjs';
import { analyzeProject } from '../lense/analysis/index.mjs';

const entry = (file, value) => ({ file, text: typeof value === 'string' ? value : JSON.stringify(value) });
const definition = (actions = {}) => ({ triggers: { manual: { type: 'Request', kind: 'Button' } }, actions });
const scope = (actions) => ({ type: 'Scope', actions, runAfter: {} });
const compose = (inputs, runAfter = {}) => ({ type: 'Compose', inputs, runAfter });
const connectorAction = (connectionName = 'invented') => ({
  type: 'OpenApiConnection',
  inputs: {
    host: {
      apiId: '/providers/Microsoft.PowerApps/apis/shared_invented',
      operationId: 'Get',
      connectionName,
    },
  },
  runAfter: {},
});
const swagger = (paths = {}) => ({ swagger: '2.0', info: { title: 'Invented', version: '1' }, paths });
function review(entries) {
  const findings = [];
  const coverage = analyzeFlows(entries, (id, source, field) => {
    const rule = flowRules.find((candidate) => candidate.id === id);
    assert.ok(rule, id);
    findings.push({ ruleId: id, file: source.file, field, message: rule.message, remediation: rule.remediation });
  });
  return { ids: findings.map((item) => item.ruleId), findings, coverage };
}

test('well-formed exported flow wrappers and non-flow data do not become findings', () => {
  const result = review([
    entry('Workflows/one.json', {
      properties: {
        definition: definition({
          First: compose('hello'),
          Next: compose("@outputs('First')", { First: ['Succeeded'] }),
        }),
      },
    }),
    entry('Workflows/two.json', { clientdata: JSON.stringify({ properties: { definition: definition() } }) }),
    entry('settings.json', { arbitrary: true }),
    entry('other-settings.json', { definition: { type: 'business' }, triggers: {} }),
  ]);
  assert.deepEqual(result.ids, []);
  assert.equal(result.coverage.flows, 2);
});

const logicApp = (workflow) => ({
  type: 'Microsoft.Logic/workflows',
  apiVersion: '2019-05-01',
  properties: { definition: workflow },
});

test('ARM arrays and symbolic resources inspect each Logic App at its original position with isolated action names', () => {
  const first = logicApp(definition({ First: compose('one') }));
  const second = logicApp(definition({ Second: compose("@outputs('First')") }));
  const unrelated = { type: 'Microsoft.Web/sites', properties: second.properties };
  for (const resources of [[first, unrelated, second], { first, unrelated, second }]) {
    const source = entry('deployment.json', JSON.stringify({ resources }, null, 2));
    const result = review([source]);
    assert.equal(result.coverage.flows, 2);
    assert.equal(result.coverage.files, 1);
    assert.equal(result.coverage.complete, true);
    assert.deepEqual(result.ids, ['FLOW-EXPR-002']);
    const line = source.text.split('\n').findLastIndex((row) => row.includes('@outputs')) + 1;
    assert.equal(located([source])[0].line, line);
  }
  assert.equal(review([entry('deployment.json', { resources: [unrelated] })]).coverage.files, 0);
});

test('unresolved template expressions leave inspection incomplete without masking a sibling workflow', () => {
  const external = logicApp("[parameters('externalDefinition')]");
  const partial = logicApp(definition("[variables('actions')]"));
  const known = logicApp(definition({ Broken: {} }));
  const source = entry('deployment.json', { resources: [external, partial, known] });
  const result = review([source]);
  assert.equal(result.coverage.flows, 1);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.ids, ['FLOW-SOURCE-002', 'FLOW-SOURCE-002', 'FLOW-DEF-002']);
  assert.equal(review([entry('resource.json', external)]).coverage.complete, false);
  assert.ok(!JSON.stringify(result).includes('externalDefinition'));
});

// @test-kind security: unavailable ARM collections cannot conceal the other collection's HTTP findings.
test('a deferred trigger or action collection leaves the other collection open for review', () => {
  const deferred = "[variables('spec')]";
  const call = { type: 'Http', inputs: { uri: 'http://example.invalid', headers: { 'x-functions-key': 'invented' } } };
  for (const workflow of [
    { triggers: deferred, actions: { Call: call } },
    { triggers: { Call: call }, actions: deferred },
  ]) {
    const result = review([entry('resource.json', logicApp(workflow))]);
    assert.equal(result.coverage.complete, false);
    assert.deepEqual(result.ids, ['FLOW-SOURCE-002', 'FLOW-SEC-002', 'FLOW-SEC-001', 'FLOW-PERF-002']);
  }
});

test('ARM-provided declarations and nested collections are unresolved while sibling actions remain inspectable', () => {
  const deferred = "[variables('external-actions')]";
  const workflow = definition({
    External: deferred,
    Group: scope(deferred),
    Conditional: { type: 'If', actions: { Broken: {} }, else: { actions: deferred } },
    Choice: { type: 'Switch', cases: { one: deferred, two: { actions: deferred } }, default: deferred },
    Other: { type: 'Switch', cases: deferred },
    Last: compose("@outputs('Missing')"),
  });
  workflow.triggers.external = deferred;
  const source = entry('deployment.json', { resources: [logicApp(workflow)] });
  const result = review([source]);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.ids.filter((id) => id === 'FLOW-SOURCE-002').length, 8);
  assert.equal(result.ids.filter((id) => id === 'FLOW-DEF-002').length, 1);
  assert.ok(result.ids.includes('FLOW-EXPR-002'));
  assert.ok(!JSON.stringify(result).includes('external-actions'));
  const escaped = review([entry('resource.json', logicApp(definition({ Literal: '[' + deferred })))]);
  assert.deepEqual(escaped.ids, ['FLOW-DEF-002']);
  const plain = review([entry('workflow.json', definition({ Literal: deferred }))]);
  assert.deepEqual(plain.ids, ['FLOW-DEF-002']);
});

test('Logic Apps in one template share the action budget', () => {
  const actions = Object.fromEntries(Array.from({ length: 5001 }, (_, i) => ['S' + i, compose(i)]));
  const workflow = logicApp(definition(actions));
  const result = review([entry('deployment.json', { resources: [workflow, workflow] })]);
  assert.ok(result.ids.includes('FLOW-SOURCE-003'));
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.limited[0].reason, 'flow-action-budget');
});

test('ARM workflows share the expression budget and stop before subsequent resources', () => {
  const large = logicApp(definition({ One: compose(Array.from({ length: 50000 }, () => 1)) }));
  const remaining = logicApp(definition({ Broken: {} }));
  const result = review([entry('deployment.json', { resources: [large, large, remaining] })]);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.flows, 2);
  assert.ok(result.coverage.limited.some((item) => item.reason === 'flow-expression-tree-budget'));
  assert.equal(result.ids.includes('FLOW-DEF-002'), false);
});

// @test-kind security: HTTP header findings omit exported Functions and API Management credentials and respect dynamic inputs.
test('Azure HTTP key headers are reviewed in flow exports and template resources', (t) => {
  const sample = 'invented-header-value';
  const request = (headers, secure = false) => ({
    type: 'Http',
    inputs: { headers, uri: 'https://example.invalid', retryPolicy: { type: 'none' } },
    ...(secure ? { runtimeConfiguration: { secureData: { properties: ['inputs'] } } } : {}),
  });
  const workflow = definition({
    One: request({ 'X-Functions-Key': sample, 'Ocp-Apim-Subscription-Key': sample }),
    Two: request({ 'x-functions-key': "@parameters('example')" }),
    Three: request({ 'OCP-APIM-SUBSCRIPTION-KEY': "@parameters('example')" }, true),
    Ignore: compose({ 'x-functions-key': 'unrelated body property' }),
  });
  for (const document of [workflow, { resources: [logicApp(workflow)] }]) {
    const result = review([entry('sample.json', document)]);
    assert.deepEqual(result.ids, ['FLOW-SEC-002', 'FLOW-SEC-002', 'FLOW-SEC-003']);
    assert.ok(!JSON.stringify(result).includes(sample));
  }
  const arm = logicApp(definition({ One: request({ 'X-Functions-Key': "[parameters('key')]" }) }));
  assert.deepEqual(review([entry('resource.json', arm)]).ids, ['FLOW-SEC-003']);
  const root = tempDirSync('paq-arm-flow-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'deployment.json'), JSON.stringify({ resources: [logicApp(workflow), arm] }));
  const report = analyzeProject(root, { failOn: 'warning' });
  assert.equal(report.complete, true);
  assert.equal(report.ready, false);
  assert.equal(report.findings.filter((item) => item.ruleId === 'FLOW-SEC-002').length, 2);
  assert.equal(JSON.stringify(report).includes(sample), false);
});

test('malformed recognized sources are errors while missing definition metadata is incomplete', () => {
  const result = review([
    entry('Workflows/broken.json', '{'),
    entry('modernflows/other/definition.yaml', 'definition: ['),
    entry('Workflows/partial.json', { name: 'not printed' }),
    entry('connectors/apiDefinition.json', '{'),
  ]);
  assert.equal(result.ids.filter((id) => id === 'FLOW-SOURCE-001').length, 2);
  assert.ok(result.ids.includes('CONN-SOURCE-001'));
  assert.ok(result.ids.includes('FLOW-SOURCE-002'));
  assert.deepEqual(result.coverage.limited, [
    { file: 'Workflows/broken.json', reason: 'source-syntax-invalid' },
    { file: 'modernflows/other/definition.yaml', reason: 'source-syntax-invalid' },
    { file: 'Workflows/partial.json', reason: 'flow-definition-unrecognized' },
    { file: 'connectors/apiDefinition.json', reason: 'source-syntax-invalid' },
  ]);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.domains.find((domain) => domain.domain === 'flows').complete, false);
});

test('modern flow YAML is inspected without alias expansion', () => {
  const valid = review([
    entry(
      'modernflows/invented/definition.yaml',
      'definition:\n  triggers:\n    manual:\n      type: Request\n      kind: Button\n  actions: {}\n',
    ),
  ]);
  assert.equal(valid.coverage.flows, 1);
  assert.deepEqual(valid.ids, []);
  const aliases = review([
    entry(
      'modernflows/invented/a.yaml',
      'base: &a { type: Compose }\ndefinition:\n  triggers: {}\n  actions: { copy: *a }',
    ),
  ]);
  assert.ok(aliases.ids.includes('FLOW-SOURCE-002'));
  assert.ok(!aliases.ids.includes('FLOW-SOURCE-001'));
  assert.equal(aliases.coverage.complete, false);
  const customTag = review([
    entry('modernflows/custom/definition.yaml', 'definition: !unresolved {triggers: {}, actions: {}}'),
  ]);
  assert.ok(customTag.ids.includes('FLOW-SOURCE-002'));
  assert.ok(!customTag.ids.includes('FLOW-SOURCE-001'));
});

test('runAfter is confined to each nested sibling scope and cycles are errors', () => {
  const result = review([
    entry(
      'Workflows/graph.json',
      definition({
        A: compose('a', { B: ['Succeeded'] }),
        B: compose('b', { A: ['Succeeded'] }),
        Missing: compose('x', { Elsewhere: ['Succeeded'] }),
        Bad: compose('x', { A: ['Whatever'] }),
        Nested: scope({ Child: compose('x', { A: ['Succeeded'] }) }),
      }),
    ),
  ]);
  assert.ok(result.ids.includes('FLOW-GRAPH-002'));
  assert.equal(result.ids.filter((id) => id === 'FLOW-GRAPH-001').length, 3);
});

// @test-kind observation: exported, activated (StateCode 1) cloud flows in deployed Solutions carry runAfter statuses in upper case ("SUCCEEDED", "FAILED", "SKIPPED", "TIMEDOUT") beside Pascal case; the WDL schema enum lists the Pascal-case names
test('runAfter statuses compare case-insensitively and unknown statuses still fail', () => {
  const result = review([
    entry(
      'Workflows/case.json',
      definition({
        A: compose('a'),
        Upper: compose('x', { A: ['SUCCEEDED', 'FAILED', 'SKIPPED', 'TIMEDOUT'] }),
        Title: compose('x', { A: ['Succeeded', 'TimedOut'] }),
        Mixed: compose('x', { A: ['succeeded', 'Timedout'] }),
      }),
    ),
  ]);
  assert.deepEqual(result.ids, []);
  const unknown = review([
    entry(
      'Workflows/case.json',
      definition({ A: compose('a'), B: compose('x', { A: ['Done'] }), C: compose('x', { A: [1] }) }),
    ),
  ]);
  assert.deepEqual(unknown.ids, ['FLOW-GRAPH-001', 'FLOW-GRAPH-001']);
});

test('runAfter traversal visits newly enqueued multi-hop and fan-in actions while detecting a downstream cycle', () => {
  const actions = {
    Start: compose('start'),
    Left: compose('left', { Start: ['Succeeded'] }),
    Right: compose('right', { Start: ['Succeeded'] }),
    Join: compose('joined', { Left: ['Succeeded'], Right: ['Succeeded'] }),
    Finish: compose('finished', { Join: ['Succeeded'] }),
  };
  const valid = review([entry('Workflows/graph.json', definition(actions))]);
  assert.deepEqual(valid.ids, []);
  assert.equal(valid.coverage.complete, true);
  actions.Join.runAfter.Finish = ['Succeeded'];
  const cycle = review([entry('Workflows/graph.json', definition(actions))]);
  assert.deepEqual(cycle.ids, ['FLOW-GRAPH-002']);
});

test('else, default and switch case action scopes are all traversed', () => {
  const bad = () => ({ Broken: { inputs: {} } });
  const result = review([
    entry(
      'Workflows/nested.json',
      definition({
        Condition: { type: 'If', actions: {}, else: { actions: bad() } },
        Choose: { type: 'Switch', cases: { one: { case: 1, actions: bad() } }, default: { actions: bad() } },
      }),
    ),
  ]);
  assert.equal(result.ids.filter((id) => id === 'FLOW-DEF-002').length, 3);
});

test('OpenApiConnection host declarations and supplied bindings are checked separately', () => {
  const result = review([
    entry('Workflows/connections.json', {
      properties: {
        definition: definition({
          Valid: connectorAction(),
          Unknown: connectorAction('absent'),
          Invalid: { type: 'OpenApiConnection', inputs: { host: {} } },
        }),
        connectionReferences: {
          invented: { id: '/providers/Microsoft.PowerApps/apis/shared_invented', source: 'Embedded' },
        },
      },
    }),
  ]);
  assert.equal(result.ids.filter((id) => id === 'FLOW-CONNECTION-001').length, 1);
  assert.equal(result.ids.filter((id) => id === 'FLOW-CONNECTION-002').length, 1);
  assert.ok(
    !review([entry('Workflows/partial.json', definition({ Call: connectorAction() }))]).ids.includes(
      'FLOW-CONNECTION-002',
    ),
  );
});

test('connector operation parameter shape advice is conditional and does not reject all nested objects', () => {
  const call = connectorAction();
  call.inputs.parameters = { body: { value: true } };
  assert.ok(review([entry('Workflows/body.json', definition({ Call: call }))]).ids.includes('FLOW-CONNECTION-004'));
  call.inputs.parameters = { 'body/value': true };
  assert.ok(!review([entry('Workflows/body.json', definition({ Call: call }))]).ids.includes('FLOW-CONNECTION-004'));
});

test('HTTP transport, retry defaults and invoker posture remain review findings', () => {
  const result = review([
    entry('Workflows/http.json', {
      properties: {
        definition: {
          triggers: { request: { type: 'Request', kind: 'Http' } },
          actions: {
            Call: {
              type: 'Http',
              inputs: { uri: 'http://invented.invalid/private?token=never-output', method: 'GET' },
            },
            Local: { type: 'Http', inputs: { uri: 'http://127.0.0.1:8080/check', retryPolicy: { type: 'none' } } },
            Dynamic: { type: 'Http', inputs: { uri: "@parameters('endpoint')", retryPolicy: { type: 'none' } } },
          },
        },
        connectionReferences: { invented: { source: 'Invoker' } },
      },
    }),
  ]);
  for (const id of ['FLOW-SEC-001', 'FLOW-PERF-002', 'FLOW-SEC-004', 'FLOW-CONNECTION-003'])
    assert.ok(result.ids.includes(id), id);
  assert.equal(result.ids.filter((id) => id === 'FLOW-SEC-001').length, 1);
  assert.ok(!JSON.stringify(result.findings).includes('never-output'));
});

test('expression delimiters and literal action identities work with inline interpolation and escaped quotes', () => {
  const result = review([
    entry(
      'Workflows/expressions.json',
      definition({
        First: compose('okay'),
        LiteralInsideExpression: compose("@concat('@{', 'literal')"),
        Valid: compose("prefix @{concat('it''s', body('First'))}"),
        Missing: compose("@outputs('absent')"),
        Broken: compose("@concat('unterminated)"),
        BusinessDescription: compose({ description: "@concat('unterminated)" }),
        Literal: compose("@@{not_an_expression('}"),
        Description: { ...compose('fine'), description: "@'not expression" },
      }),
    ),
  ]);
  assert.equal(result.ids.filter((id) => id === 'FLOW-EXPR-001').length, 2);
  assert.equal(result.ids.filter((id) => id === 'FLOW-EXPR-002').length, 1);
});

// @test-kind observation: recorded 2026-12-31 on hosted flows, two runs (mirage/test/parity/cases/flow-definition/name-letter-case.json): outputs(), body(), actions() and a runAfter key name their action in any letter case
test('an action named in another letter case is no unresolved reference', () => {
  const after = (name, action) => ({ ...action, runAfter: { [name]: ['Succeeded'] } });
  const flow = (actions) => review([entry('Workflows/names.json', definition(actions))]).ids;
  assert.deepEqual(
    flow({
      Get_row: compose('row'),
      Outputs: after('get_row', compose("@outputs('get_row')")),
      Body: after('GET_ROW', compose("@body('GET_ROW')")),
      Status: after('Get_row', compose("@actions('Get_Row')?['status']")),
    }),
    [],
  );
  assert.deepEqual(flow({ Get_row: compose('row'), Other: after('get_other', compose("@outputs('get_other')")) }), [
    'FLOW-GRAPH-001',
    'FLOW-EXPR-002',
  ]);
  // A cycle through keys in another letter case is one.
  assert.ok(flow({ One: after('two', compose(1)), Two: after('one', compose(2)) }).includes('FLOW-GRAPH-002'));
});

// @test-kind unproven: items() with another letter case is not recorded, so its name stays exact
test('the loop that items() names keeps its letter case', () => {
  const each = (name) => ({
    Each: {
      type: 'Foreach',
      foreach: [1],
      runtimeConfiguration: { concurrency: { repetitions: 1 } },
      actions: { In: compose(`@items('${name}')`) },
    },
  });
  assert.deepEqual(review([entry('Workflows/loop.json', definition(each('Each')))]).ids, []);
  assert.deepEqual(review([entry('Workflows/loop.json', definition(each('each')))]).ids, ['FLOW-EXPR-002']);
});

test('heuristic action complexity and implicit loop concurrency are hints, not platform caps', () => {
  const actions = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`Action${index}`, compose(index)]));
  actions.Each = { type: 'Foreach', foreach: "@triggerBody()?['values']", actions: {} };
  const result = review([entry('Workflows/complex.json', definition(actions))]);
  assert.ok(result.ids.includes('FLOW-PERF-001'));
  assert.ok(result.ids.includes('FLOW-PERF-003'));
  assert.equal(flowRules.find((rule) => rule.id === 'FLOW-PERF-001').severity, 'hint');
});

test('local and recursive OpenAPI references are resolved without expansion; external references are explicit', () => {
  const doc = {
    ...swagger({
      '/invented': { get: { operationId: 'Read', responses: { 200: { schema: { $ref: '#/definitions/Item' } } } } },
    }),
    definitions: {
      Item: { type: 'object', properties: { next: { $ref: '#/definitions/Item' } } },
      External: { $ref: 'https://invented.invalid/schema.json' },
      Missing: { $ref: '#/definitions/NoSuch' },
      Escaped: { $ref: '#/definitions/a~1b' },
      'a/b': { type: 'string' },
      BadEscape: { $ref: '#/definitions/a~2b' },
    },
  };
  const result = review([entry('connectors/apiDefinition.swagger.json', doc)]);
  assert.equal(result.coverage.connectors, 1);
  assert.equal(result.ids.filter((id) => id === 'CONN-REF-001').length, 2);
  assert.equal(result.ids.filter((id) => id === 'CONN-REF-002').length, 1);
});

test('connector operations, security schemes and required path parameters get distinct source diagnostics', () => {
  const doc = swagger({
    '/one': { get: { operationId: 'Same', responses: {}, security: [{ missing: [] }] } },
    '/two': {
      post: {
        operationId: 'Same',
        responses: {},
        security: [],
        parameters: [{ in: 'path', name: 'id', required: false }],
      },
    },
  });
  doc.schemes = ['http'];
  const result = review([entry('customconnectors/test.json', doc)]);
  for (const id of ['CONN-OP-001', 'CONN-SEC-001', 'CONN-SEC-002', 'CONN-PARAM-001', 'CONN-SEC-003'])
    assert.ok(result.ids.includes(id), id);
});

test('OpenAPI examples containing business $ref data are not interpreted as schema references', () => {
  const doc = swagger({
    '/one': { get: { operationId: 'One', responses: { 200: { examples: { json: { $ref: 'business-data' } } } } } },
  });
  assert.deepEqual(review([entry('api.swagger.json', doc)]).ids, []);
});

// OAS 3.1.1/3.2.0 Operation Objects make responses optional; Swagger 2.0/OAS 3.0.4 require it.
// https://spec.openapis.org/oas/v3.1.1.html#operation-object
// https://spec.openapis.org/oas/v3.2.0.html#operation-object
test('connector operation response requiredness follows the declared OpenAPI feature version', () => {
  const paths = { '/invented': { get: { operationId: 'ReadInvented' } } };
  for (const version of ['3.1.0', '3.1.1', '3.1.12']) {
    const result = review([entry('openapi.json', { openapi: version, paths })]);
    assert.deepEqual(result.ids, []);
    assert.equal(result.coverage.complete, true);
  }
  for (const document of [swagger(paths), { openapi: '3.0.4', paths }])
    assert.ok(review([entry('openapi.json', document)]).ids.includes('CONN-SOURCE-001'));
  for (const responses of [null, [], 'PRIVATE-RESPONSE-SHAPE']) {
    const result = review([
      entry('openapi.json', {
        openapi: '3.1.1',
        paths: { '/invented': { get: { operationId: 'ReadInvented', responses } } },
      }),
    ]);
    assert.ok(result.ids.includes('CONN-SOURCE-001'));
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-RESPONSE-SHAPE/);
  }
});

// https://spec.openapis.org/oas/v3.1.1.html#openapi-object permits components/webhooks without paths.
test('valid non-path OpenAPI forms retain explicit partial coverage instead of false syntax errors', () => {
  for (const extra of [
    { components: { schemas: { Invented: { type: 'string' } } } },
    { webhooks: { Invented: { post: { operationId: 'ReceiveInvented' } } } },
    { paths: {}, webhooks: {} },
  ]) {
    const result = review([entry('openapi.json', { openapi: '3.1.1', ...extra })]);
    assert.ok(!result.ids.includes('CONN-SOURCE-001'));
    assert.ok(result.ids.includes('CONN-SOURCE-002'));
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.domains.find((domain) => domain.domain === 'connectors').complete, false);
  }
  for (const document of [swagger(), { openapi: '3.0.4' }]) {
    delete document.paths;
    assert.ok(review([entry('openapi.json', document)]).ids.includes('CONN-SOURCE-001'));
  }
  for (const extra of [{ paths: null }, { paths: [] }, { components: [] }, { webhooks: null }, {}])
    assert.ok(review([entry('openapi.json', { openapi: '3.1.1', ...extra })]).ids.includes('CONN-SOURCE-001'));
});

test('unknown or partially supported OpenAPI feature versions cannot certify complete source inspection', () => {
  for (const openapi of ['3.2.0', '3.2.1', '3.3.0', '4.0.0', 'PRIVATE-UNKNOWN-VERSION']) {
    const result = review([
      entry('openapi.json', { openapi, paths: { '/invented': { get: { operationId: 'ReadInvented' } } } }),
    ]);
    assert.ok(!result.ids.includes('CONN-SOURCE-001'));
    assert.ok(result.ids.includes('CONN-SOURCE-002'));
    assert.equal(result.coverage.complete, false);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-UNKNOWN-VERSION/);
  }
});

test('schema properties and default responses named like data keywords still receive reference checks', () => {
  const doc = swagger({
    '/one': {
      get: {
        operationId: 'One',
        responses: {
          default: { schema: { $ref: '#/definitions/MissingResponse' } },
        },
      },
    },
  });
  doc.definitions = {
    Item: { properties: { default: { $ref: '#/definitions/MissingField' }, $ref: { type: 'string' } } },
  };
  const result = review([entry('api.swagger.json', doc)]);
  assert.equal(result.ids.filter((id) => id === 'CONN-REF-001').length, 2);
  doc.host = 'localhost:8080';
  doc.schemes = ['http'];
  assert.ok(!review([entry('api.swagger.json', doc)]).ids.includes('CONN-SEC-003'));
});

test('OpenAPI YAML and invalid nested control collections receive source-specific coverage', () => {
  const result = review([
    entry(
      'connectors/openapi.yaml',
      'openapi: 3.0.3\ninfo: {title: Invented, version: one}\npaths:\n  /one:\n    get:\n      operationId: One\n      responses: {}\n',
    ),
    entry(
      'Workflows/invalid-controls.json',
      definition({ Missing: { type: 'Scope' }, Wrong: { type: 'Switch', cases: [] } }),
    ),
  ]);
  assert.equal(result.coverage.connectors, 1);
  assert.equal(result.ids.filter((id) => id === 'FLOW-DEF-002').length, 2);
  assert.equal(result.coverage.domains.find((domain) => domain.domain === 'connectors').recognized, 1);
});

test('named and dynamic JSON Schema anchors remain unresolved instead of malformed pointer errors', () => {
  const doc = {
    openapi: '3.1.0',
    paths: {},
    components: {
      schemas: {
        Item: { $anchor: 'item', properties: { next: { $ref: '#item' }, dynamic: { $dynamicRef: '#item' } } },
        Resource: {
          $id: 'urn:invented',
          properties: { name: { type: 'string' }, self: { $ref: '#/properties/name' } },
        },
      },
    },
  };
  const result = review([entry('openapi.json', doc)]);
  assert.ok(!result.ids.includes('CONN-REF-001'));
  assert.ok(result.ids.includes('CONN-REF-002'));
  assert.equal(result.coverage.complete, false);
});

const tool = () => ({
  name: 'invented',
  description: 'Invented tool',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: {} },
});

test('MCP registration checks pair supplied source without importing it', () => {
  const result = review([
    entry('tools/invented.tool.json', tool()),
    entry('tools/invented.tool.js', 'throw new Error("Never execute this");'),
  ]);
  assert.deepEqual(result.ids, []);
  assert.equal(result.coverage.mcpTools.tools, 1);
  const absent = review([entry('tools/invented.tool.json', tool())]);
  assert.ok(absent.ids.includes('MCP-PAIR-001'));
  assert.equal(absent.coverage.limited[0].reason, 'mcp-implementation-not-supplied');
});

test('MCP annotation and closed-schema contradictions are separate from private-channel advice', () => {
  const doc = tool();
  doc.annotations.destructiveHint = true;
  doc.annotations.openWorldHint = true;
  doc.inputSchema.required = ['notDeclared'];
  doc.outputSchema.properties._meta = { type: 'object' };
  const result = review([entry('tools/invented.tool.json', doc)]);
  for (const id of ['MCP-META-002', 'MCP-META-003', 'MCP-SCHEMA-001', 'MCP-SCHEMA-002'])
    assert.ok(result.ids.includes(id), id);
  assert.ok(review([entry('tools/bad.tool.json', { ...tool(), annotations: 'invalid' })]).ids.includes('MCP-META-001'));
  assert.ok(review([entry('tools/other.tool.json', { command: 'other-host' })]).ids.includes('MCP-SOURCE-002'));
  assert.ok(review([entry('tools/bad.tool.json', '{')]).ids.includes('MCP-SOURCE-001'));
});

// @test-kind security: Credential values and executable paired modules never enter findings or execution.
test('credential-bearing inputs are redacted and malformed secure logging metadata does not throw', () => {
  const actions = {
    Literal: {
      type: 'Http',
      inputs: { uri: 'https://invented.invalid', headers: { Authorization: 'Bearer synthetic-secret-value' } },
    },
    Dynamic: {
      type: 'Http',
      inputs: { headers: { Authorization: "@parameters('secret')" } },
      runtimeConfiguration: { secureData: { properties: {} } },
    },
    Secured: {
      type: 'Http',
      inputs: { headers: { Authorization: "@parameters('secret')" } },
      runtimeConfiguration: { secureData: { properties: ['inputs', 'outputs'] } },
    },
  };
  const result = review([entry('Workflows/secret.json', definition(actions))]);
  assert.ok(result.ids.includes('FLOW-SEC-002'));
  assert.equal(result.ids.filter((id) => id === 'FLOW-SEC-003').length, 1);
  assert.ok(!JSON.stringify(result.findings).includes('synthetic-secret-value'));
});

// @test-kind security: Deep and wide attacker-controlled definitions stop at explicit local analysis budgets.
test('wide and deeply nested action trees retain incomplete coverage instead of recursion failure', () => {
  const wide = Object.fromEntries(Array.from({ length: 10001 }, (_, index) => [`A${index}`, compose(index)]));
  const result = review([entry('Workflows/wide.json', definition(wide))]);
  assert.ok(result.ids.includes('FLOW-SOURCE-003'));
  assert.ok(result.coverage.limited.length > 0);
  let nested = {};
  for (let index = 0; index < 80; index++) nested = { Child: scope(nested) };
  assert.ok(review([entry('Workflows/deep.json', definition(nested))]).ids.includes('FLOW-SOURCE-003'));
});

test('run-only user connections exported with runtimeSource invoker are invoker connections, embedded ones are not', () => {
  // Microsoft Learn ("Share a cloud flow", FAQ): exported run-only-user connections have a RuntimeSource value of invoker.
  const flow = (reference) =>
    entry('Workflows/invoker.json', {
      properties: {
        definition: { triggers: { request: { type: 'Request', kind: 'Http' } }, actions: {} },
        connectionReferences: { invented: reference },
      },
    });
  assert.ok(review([flow({ runtimeSource: 'invoker' })]).ids.includes('FLOW-CONNECTION-003'));
  assert.ok(review([flow({ runtimeSource: 'Invoker' })]).ids.includes('FLOW-CONNECTION-003'));
  assert.ok(review([flow({ source: 'Invoker' })]).ids.includes('FLOW-CONNECTION-003'));
  assert.equal(review([flow({ runtimeSource: 'embedded' })]).ids.includes('FLOW-CONNECTION-003'), false);
});

// @test-kind security: An interpolated credential is dynamic; only a literal credential is reported as a literal secret.
test('credential values with interpolated expressions are dynamic and literal credentials stay reported', () => {
  const credential = (value, secureData) => ({
    type: 'Http',
    inputs: { uri: 'https://invented.invalid', headers: { Authorization: value } },
    ...(secureData ? { runtimeConfiguration: { secureData: { properties: secureData } } } : {}),
  });
  const secured = review([
    entry('Workflows/interpolated.json', definition({ Call: credential("Bearer @{outputs('Token')}", ['inputs']) })),
  ]);
  assert.equal(secured.ids.includes('FLOW-SEC-002'), false);
  assert.equal(secured.ids.includes('FLOW-SEC-003'), false);
  const unsecured = review([
    entry('Workflows/interpolated.json', definition({ Call: credential("Bearer @{outputs('Token')}") })),
  ]);
  assert.equal(unsecured.ids.includes('FLOW-SEC-002'), false);
  assert.equal(unsecured.ids.filter((id) => id === 'FLOW-SEC-003').length, 1);
  const literal = review([entry('Workflows/literal.json', definition({ Call: credential('Bearer abc') }))]);
  assert.equal(literal.ids.includes('FLOW-SEC-002'), true);
  assert.ok(!JSON.stringify(literal.findings).includes('Bearer abc'));
});

// Line and column (1-based) of a character offset in `text`.
function positionAt(text, offset) {
  const before = text.slice(0, offset).split('\n');
  return { line: before.length, column: before.at(-1).length + 1 };
}
// Line and column of the first `needle` in `text`, moved forward by `delta` characters.
function positionOf(text, needle, delta = 0) {
  const offset = text.indexOf(needle);
  assert.ok(offset >= 0, needle);
  return positionAt(text, offset + delta);
}
// Every finding of one pass over the entries, with the position its source reports.
function located(entries) {
  const found = [];
  analyzeFlows(entries, (ruleId, source) =>
    found.push({ ruleId, line: source.line, column: source.column, exact: source.exactLocation }),
  );
  return found;
}
const httpAction = (uri) => ({ type: 'Http', inputs: { method: 'GET', uri }, runAfter: {} });

// @test-kind contract: findings over parsed JSON and YAML point at the value their field names.
test('JSON flow and connector findings point at the value they name', () => {
  const flow = { properties: { definition: definition({ Call: httpAction('http://invented.example.test/') }) } };
  const flowText = JSON.stringify(flow, null, 2);
  const flowFindings = located([{ file: 'Workflows/http.json', text: flowText }]);
  const uri = flowFindings.find((item) => item.ruleId === 'FLOW-SEC-001');
  assert.deepEqual(uri, { ruleId: 'FLOW-SEC-001', ...positionOf(flowText, '"http://invented'), exact: true });
  const inputs = flowFindings.find((item) => item.ruleId === 'FLOW-PERF-002');
  assert.deepEqual(inputs, {
    ruleId: 'FLOW-PERF-002',
    ...positionOf(flowText, '"inputs": ', '"inputs": '.length),
    exact: true,
  });

  const connector = {
    swagger: '2.0',
    info: { title: 'Invented', version: '1' },
    host: 'invented.example.test',
    schemes: ['http'],
    paths: {},
  };
  const connectorText = JSON.stringify(connector, null, 2);
  const schemes = located([{ file: 'connectors/apiDefinition.json', text: connectorText }]).find(
    (item) => item.ruleId === 'CONN-SEC-003',
  );
  assert.deepEqual(schemes, {
    ruleId: 'CONN-SEC-003',
    ...positionOf(connectorText, '"schemes": ', '"schemes": '.length),
    exact: true,
  });

  const yamlText =
    'swagger: "2.0"\ninfo:\n  title: Invented\n  version: "1"\nhost: invented.example.test\nschemes:\n  - http\npaths: {}\n';
  const yamlSchemes = located([{ file: 'connectors/apiDefinition.yaml', text: yamlText }]).find(
    (item) => item.ruleId === 'CONN-SEC-003',
  );
  assert.deepEqual(yamlSchemes, { ruleId: 'CONN-SEC-003', ...positionOf(yamlText, '- http'), exact: true });
});

// @test-kind contract: findings over parsed JSON and YAML point at the value their field names.
test('a flow wrapped in clientdata keeps the approximate anchor', () => {
  const flow = { properties: { definition: definition({ Call: httpAction('http://invented.example.test/') }) } };
  const wrapped = JSON.stringify({ clientdata: JSON.stringify(flow) }, null, 2);
  const found = located([{ file: 'Workflows/wrapped.json', text: wrapped }]).find(
    (item) => item.ruleId === 'FLOW-SEC-001',
  );
  assert.equal(found.exact, false);
});

// @test-kind contract: each located value is its own finding.
test('two insecure HTTP actions are two findings at their own lines', (t) => {
  const root = tempDirSync('paq-flow-located-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Workflows'));
  const body = {
    properties: {
      definition: definition({
        First: httpAction('http://invented.example.test/first'),
        Second: httpAction('http://invented.example.test/second'),
      }),
    },
  };
  fs.writeFileSync(path.join(root, 'Workflows', 'two.json'), JSON.stringify(body, null, 2));
  const findings = analyzeProject(root, { failOn: 'none' }).findings.filter((item) => item.ruleId === 'FLOW-SEC-001');
  assert.equal(findings.length, 2);
  assert.notEqual(findings[0].line, findings[1].line);
  assert.notEqual(findings[0].id, findings[1].id);
  assert.ok(findings.every((item) => item.exactLocation === true));
});

// @test-kind contract: the escaped-expression hint is a Paqvilo review rule that names the flow, the action and the input path.
test('an input that starts with an escaped item, body or outputs call is hinted with its flow, action and path', (t) => {
  const root = tempDirSync('paq-flow-escaped-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Workflows'));
  const select = (value) => ({ type: 'Select', inputs: { from: "@outputs('Rows')", select: value }, runAfter: {} });
  const body = {
    properties: {
      definition: definition({
        Rows: compose([{ new_code: 'A' }]),
        One: select("@item()?['new_code']"),
        Two: select("@@item()?['new_code']"),
        One_map: select({ code: "@item()?['new_code']" }),
        Group: scope({
          Two_map: select({ code: "@@Body('Rows')" }),
          Two_list: compose({ list: ['kept', "@@outputs ('Rows')"] }),
        }),
        // Ordinary text: an address, @@ away from the start, another function, and an escaped literal @@item.
        Text: compose(['someone@example.invalid', "code @@item()?['new_code']", 'a @@ b', '@@triggerBody()']),
        Longer: compose(['@@@item()', '@@items', "@{item()?['new_code']}", '@@{item()}']),
      }),
    },
  };
  const source = JSON.stringify(body, null, 2);
  fs.writeFileSync(path.join(root, 'Workflows', 'CopyRows-11111111-1111-4111-8111-111111111111.json'), source);
  // A flow exported inside clientdata has one approximate location; each input is still its own finding.
  const wrapped = { name: 'Embedded rows', clientdata: JSON.stringify(body) };
  fs.writeFileSync(path.join(root, 'Workflows', 'wrapped.json'), JSON.stringify(wrapped));
  const report = analyzeProject(root, { failOn: 'hint' });
  const findings = report.findings.filter((item) => item.ruleId === 'FLOW-EXPR-003');
  const inputs = [
    ['Two', 'inputs.select'],
    ['Two_map', 'inputs.select.code'],
    ['Two_list', 'inputs.list[1]'],
  ];
  for (const [file, flow] of [
    ['Workflows/CopyRows-11111111-1111-4111-8111-111111111111.json', 'CopyRows'],
    ['Workflows/wrapped.json', 'Embedded rows'],
  ]) {
    const own = findings.filter((item) => item.file === file);
    assert.deepEqual(own.map((item) => item.field).sort(), inputs.map(([a, i]) => `actions.${a}.${i}`).sort());
    for (const [action, input] of inputs) {
      const found = own.find((item) => item.field === `actions.${action}.${input}`);
      assert.equal(found.severity, 'hint');
      assert.match(found.message, /writes this text literally, with one @ removed, and does not evaluate it\./);
      assert.ok(found.message.endsWith(` Flow '${flow}', action '${action}', input ${input}.`), found.message);
      assert.match(found.remediation, /single @/);
    }
  }
  assert.equal(findings.length, 6);
  const two = findings.find((item) => item.exactLocation && item.field === 'actions.Two.inputs.select');
  assert.match(source.split('\n')[two.line - 1], /"select": "@@item\(\)/);
  assert.equal(report.verdict, 'error', 'a hint fails --fail-on hint like any other');
});
