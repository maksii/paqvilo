// What a hosted site answers when it does not run a server logic: no web role, a deactivated component, HEAD and OPTIONS,
// a syntax error and the delete operator. Every name here is invented.
// @test-kind observation: paqvilo-developer online-behaviour-parity list-zt-other section 1, two agreeing runs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { deleteOperatorLine } from '../lib/server-logic-source.mjs';
import { ownedFixture, ownedClose, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const SITE = '77777777-7777-4777-8777-777777777700';
const RUNNER = '77777777-7777-4777-8777-777777777701';
const OTHER = '77777777-7777-4777-8777-777777777702';
const logicId = (index) => `77777777-7777-4777-8777-7777777778${String(index).padStart(2, '0')}`;
const EXCEPTION = 'Exception occurred while processing this request';
const GET = "function get(){Server.Logger.Log('ran');return JSON.stringify({ran:'get'});}";
const POST = "function post(){Server.Logger.Log('ran');return JSON.stringify({ran:'post'});}";
const WORD = "function get(){\n  var bag={a:1};\n  delete bag.a;\n  return JSON.stringify({ran:'get'});\n}";

/** Server logics as { name, code, roles, inactive, solution }; `solution` adds an active copy in a Solution folder. */
async function site(t, logics, { serverLogicResponse = 'hosted', page = '' } = {}) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'server-logic-refusals-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'portal/website.yml': `adx_websiteid: ${SITE}\nadx_name: Invented`,
    'portal/Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: main',
    'portal/Main.pagetemplate.yml':
      'adx_pagetemplateid: main\nadx_name: Main\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: false',
    'portal/Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    'portal/Main.webtemplate.source.html': page,
    'portal/Runner.webrole.yml': `adx_webroleid: ${RUNNER}\nadx_name: Runner`,
    'portal/Other.webrole.yml': `adx_webroleid: ${OTHER}\nadx_name: Other`,
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0</Version></SolutionManifest></ImportExportXml>',
  };
  const operations = {};
  for (const [index, { name, code = GET, roles = [RUNNER], inactive = false, solution = false }] of logics.entries()) {
    const id = logicId(index);
    const lines = [`adx_serverlogicid: ${id}`, `adx_name: ${name}`, `statecode: ${inactive ? 1 : 0}`];
    if (roles.length) lines.push('adx_serverlogic_adx_webrole:', ...roles.map((role) => `- ${role}`));
    files[`portal/${name}.serverlogic.yml`] = lines.join('\n');
    files[`portal/${name}.js`] = code;
    operations[`server-logic:${id}`] = { mode: 'exported' };
    if (!solution) continue;
    const component = `solution/powerpagecomponents/${name}`;
    files[`${component}/powerpagecomponent.xml`] =
      `<powerpagecomponent powerpagecomponentid="${id}"><content>{"adx_serverlogic_adx_webrole":["${RUNNER}"]}</content><name>${name}</name><powerpagecomponenttype>35</powerpagecomponenttype><powerpagesiteid><powerpagesiteid>${SITE}</powerpagesiteid></powerpagesiteid><filecontent>logic.sl</filecontent><statecode>0</statecode></powerpagecomponent>`;
    files[`${component}/filecontent/logic.sl`] = code;
  }
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: path.join(dir, 'portal'),
      solutionRoots: [path.join(dir, 'solution')],
      port: 0,
      watch: false,
      observed: { serverLogicResponse, evidence: 'Invented loopback fixture (list-zt-other).' },
      initial: {
        version: 1,
        tables: {},
        mappings: {},
        permissions: [],
        settings: { permissionMode: 'enforce' },
        simulator: {
          mode: 'local',
          pageMode: 'local',
          endpoints: [],
          operations,
          identityScope: 'configured',
          identity: { id: 'person', roles: ['Runner'], roleSource: 'override' },
        },
      },
    }),
  );
  const call = async (method, name) => {
    const response = await fetch(`${app.url}/_api/serverlogics/${name}`, {
      method,
      headers: { 'x-requested-with': 'XMLHttpRequest', __RequestVerificationToken: app.csrf },
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
  };
  const findings = async (code) => {
    const { diagnostics } = await (await fetch(`${app.url}/__sim/api/diagnostics`)).json();
    return diagnostics.filter((entry) => entry.code === code);
  };
  return { app, dir, call, findings };
}

/** Asserts a recorded failure: the envelope without its request ID, and the headers of every envelope. */
function assertEnvelope(answer, method, status, serverLogicName, error) {
  const { requestId, ...body } = answer.body;
  assert.equal(answer.status, status);
  assert.deepEqual(body, { success: false, serverLogicName, error });
  assert.equal(answer.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(answer.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(answer.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(
    answer.headers.get('server-timing'),
    `response-code; desc=${status}` + (method === 'GET' ? `, correlationId; desc=${requestId}` : ''),
  );
}

test('a server logic without a web role, or with one the caller lacks, answers the recorded refusal and does not run', async (t) => {
  const code = `${GET}\n${POST}`;
  const { call, findings } = await site(t, [
    { name: 'x_none', code, roles: [] },
    { name: 'x_other', code, roles: [OTHER] },
    // The refusal comes before the code is looked at: a caller without the role does not learn what the file holds.
    { name: 'x_word', code: WORD, roles: [OTHER] },
  ]);
  for (const name of ['x_none', 'x_other', 'x_word'])
    for (const method of ['GET', 'POST'])
      assertEnvelope(
        await call(method, name),
        method,
        403,
        name,
        'User does not have permissions to invoke Server Logic',
      );
  assert.deepEqual(await findings('SERVER_LOGIC_LOG'), []);
  assert.deepEqual(await findings('SERVER_LOGIC_DELETE_REFUSED'), []);
});

test('a deactivated server logic answers as an unknown name, also with an active copy in a Solution', async (t) => {
  const { call, findings } = await site(t, [
    { name: 'x_off', inactive: true },
    { name: 'x_copied', inactive: true, solution: true },
  ]);
  for (const name of ['x_absent', 'x_off', 'x_copied'])
    assertEnvelope(await call('GET', name), 'GET', 404, name, 'Server Logic not found in Dataverse');
  assert.deepEqual(await findings('SERVER_LOGIC_LOG'), []);
});

test('HEAD and OPTIONS answer 406 with no body and no content type', async (t) => {
  for (const serverLogicResponse of ['hosted', 'local']) {
    const { call, findings } = await site(t, [{ name: 'x_logic' }], { serverLogicResponse });
    for (const method of ['HEAD', 'OPTIONS']) {
      const answer = await call(method, 'x_logic');
      assert.equal(answer.status, 406, `${method} ${serverLogicResponse}`);
      assert.equal(answer.text, '');
      assert.equal(answer.headers.get('content-type'), null);
    }
    assert.deepEqual(await findings('SERVER_LOGIC_LOG'), []);
  }
});

test('a file with a syntax error or the delete operator answers 400, and the same file without the operator runs', async (t) => {
  const { call, findings } = await site(t, [
    { name: 'x_syntax', code: "function get(){return JSON.stringify({ran:'get'};}" },
    { name: 'x_word', code: WORD },
    { name: 'x_wordless', code: WORD.replace('delete bag.a;', 'bag.a = 2;') },
  ]);
  for (const name of ['x_syntax', 'x_word']) assertEnvelope(await call('GET', name), 'GET', 400, name, EXCEPTION);
  const control = await call('GET', 'x_wordless');
  assert.equal(control.status, 200);
  assert.equal(control.body.data, '{"ran":"get"}');
  const [finding, ...rest] = await findings('SERVER_LOGIC_DELETE_REFUSED');
  assert.deepEqual(rest, []);
  assert.equal(finding.name, 'x_word');
  assert.equal(path.basename(finding.file), 'x_word.js');
  assert.equal(finding.line, 3);
  assert.match(finding.message, /x_word\.js, line 3/);
});

// @test-kind observation: paqvilo-developer online-behaviour-parity list-zt-other section 2, two agreeing runs
test('the serverlogic tag gives the recorded success and status code, and the page renders on', async (t) => {
  const calls = [
    ["name:'x_logic', operation:'get'", 'true|200|get|{"ran":"get"}'],
    ["name:'x_logic', operation:'post'", 'true|200|post|{"ran":"post"}'],
    ["name:'x_logic', operation:'fail'", 'false|500||'],
    ["name:'x_logic', operation:'nothing'", 'false|500||'],
    ["name:'x_logic'", 'false|400||'],
    ["name:'x_absent', operation:'get'", 'false|404||'],
    ["name:'x_none', operation:'get'", 'false|403||'],
    ["name:'x_other', operation:'get'", 'false|403||'],
    ["name:'x_off', operation:'get'", 'false|404||'],
    ["name:'x_syntax', operation:'get'", 'false|500||'],
    ["name:'x_word', operation:'get'", 'false|500||'],
  ];
  const page =
    calls
      .map(
        ([args]) =>
          `{% serverlogic ${args}, output: r %}{{ r.success }}|{{ r.status_code }}|{{ r.data.ran }}|{{ r.raw_result }}\n`,
      )
      .join('') + 'end';
  const logics = [
    { name: 'x_logic', code: `${GET}\nasync ${POST}\nfunction fail(){throw new Error('invented');}` },
    { name: 'x_none', roles: [] },
    { name: 'x_other', roles: [OTHER] },
    { name: 'x_off', inactive: true },
    { name: 'x_syntax', code: "function get(){return JSON.stringify({ran:'get'};}" },
    { name: 'x_word', code: WORD },
  ];
  for (const serverLogicResponse of ['hosted', 'local']) {
    const { app, findings } = await site(t, logics, { page, serverLogicResponse });
    const response = await fetch(app.url);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), [...calls.map(([, printed]) => printed), 'end'].join('\n'));
    // Only the two calls that succeed ran.
    assert.equal((await findings('SERVER_LOGIC_LOG')).length, 2);
  }
});

// @test-kind observation: paqvilo-developer online-behaviour-parity list-zt-other section 2, two agreeing runs
test('data of a serverlogic tag is an object: it prints nothing and a text filter names its type', async (t) => {
  const page =
    "{% serverlogic name:'x_logic', operation:'get', output: r %}[{{ r.data }}]\n[{{ r.data | escape }}]\n[{% if r.success == true %}true{% endif %}{% if r.status_code == 200 %}200{% endif %}]";
  const { app } = await site(t, [{ name: 'x_logic' }], { page });
  assert.equal(
    await (await fetch(app.url)).text(),
    "[]\n[Liquid error: Object of type 'Adxstudio.Xrm.Web.Mvc.Liquid.ServerLogicDataDrop' cannot be converted to type 'System.String'.]\n[true200]",
  );
});

// @test-kind contract: the local response mode keeps its own envelope and says why; who may call and what runs is the same
test('the local response mode refuses the same calls in its own envelope', async (t) => {
  const { call } = await site(
    t,
    [
      { name: 'x_none', roles: [] },
      { name: 'x_word', code: WORD },
    ],
    {
      serverLogicResponse: 'local',
    },
  );
  const denied = await call('GET', 'x_none');
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body.error, {
    code: 'Forbidden',
    message: 'User does not have permissions to invoke Server Logic',
  });
  const refused = await call('GET', 'x_word');
  assert.equal(refused.status, 500);
  assert.equal(refused.body.error.code, 'ServerLogicFailed');
  assert.match(refused.body.error.message, /delete operator \(x_word\.js, line 3\)/);
});

// @test-kind contract: only the operator counts, not a text, a comment or a name that spells the word
test('only the delete operator is found, with its line', () => {
  const operators = [
    ['var b={a:1};\ndelete b.a;', 2],
    ['/* delete\n b.a */ var q={};\r\nvoid delete q.a', 3],
    ['new Map().delete(1);\nx = `delete ${delete b.a}`', 2],
    ['const f=()=>delete(b)', 1],
    ['delete/**/b.a', 1],
  ];
  for (const [code, line] of operators) assert.equal(deleteOperatorLine(code), line, code);
  const others = [
    'x = "delete b.a";',
    '// delete b.a\nx=1',
    'x = `delete ${1} b.a`',
    '/delete b/.test(1)',
    'b.delete(1); b?.delete; b\n.delete',
    'x={delete:1,"delete":2}',
    'x={delete(){}}; x={get delete(){return 1}}',
    'class A{delete=1}',
    'class A{#delete=1; m(){return this.#delete}}',
    'class A{delete\nfoo(){}}',
    'var delete$=1, $delete=2, deleted, deleteé;\ndelete$;',
    'x=/(?<delete>a)/',
    // A file that does not parse has no operator: running it reports the syntax error.
    'function get(){ delete b.a ',
  ];
  for (const code of others) assert.equal(deleteOperatorLine(code), null, code);
});
