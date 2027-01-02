// @test-kind contract: accepted findings (mirage/docs/accepted-findings.md): the file, and what analyze, doctor, inspect and preflight do with it
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { contosoCatalogue, smallPortal } from '../../test/helpers/small-portal.mjs';
import { acceptPreflight } from '../lib/accepted-report.mjs';
import { gitIn } from '../../test/helpers/source-worktree.mjs';
import { acceptedFindingsOf, readAcceptedFindings } from '../lib/accepted-findings.mjs';
import { judgeRequests, nearRequests } from '../../lense/analysis/accepted-requests.mjs';

const SETTING = '00000000-0000-4000-8000-000000000001';
const FIELD_LIST = {
  id: 'orders-field-list',
  code: 'PP-API-002',
  file: 'sitesetting.yml',
  resource: SETTING,
  reason: 'The table has no columns to hide.',
  defect: 'https://tracker.example.test/items/12',
};
const reported = ({ stdout }) => JSON.parse(stdout);

/** A portal whose only finding is the site setting for the table `x_order` without a field list. */
function orders(t, entries, mirage = {}) {
  const portal = smallPortal(t, {
    catalogue: contosoCatalogue({ port: 0, acceptedFindings: 'accepted-findings.yml', ...mirage }),
  });
  portal.write(
    'portal/sitesetting.yml',
    `- adx_name: Webapi/x_order/enabled\n  adx_sitesettingid: ${SETTING}\n  adx_value: 'true'\n`,
  );
  portal.write(
    'portal/web-templates/orders/Orders.webtemplate.yml',
    'adx_name: Orders\nadx_webtemplateid: 00000000-0000-4000-8000-000000000010\n',
  );
  portal.write(
    'portal/web-templates/orders/Orders.webtemplate.source.html',
    "<script>fetch('/_api/x_orders?$select=x_name');</script>\n",
  );
  gitIn(portal.file('portal'), 'init', '-q', '-b', 'main');
  gitIn(portal.file('portal'), 'add', '.');
  gitIn(portal.file('portal'), 'commit', '-qm', 'Initial');
  portal.accept = (list) => portal.write('accepted-findings.yml', { acceptedFindings: list });
  portal.accept(entries);
  return portal;
}

test('an accepted finding is reported with its entry and passes analyze and doctor --strict; without the entry both fail', async (t) => {
  const portal = orders(t, [FIELD_LIST]);
  const analyzed = await portal.hosted('analyze', '--fail-on', 'warning', '--json');
  assert.equal(analyzed.status, 0, analyzed.stdout + analyzed.stderr);
  const [site] = reported(analyzed).reports;
  const { id, reason, defect } = FIELD_LIST;
  const found = site.analysis.findings.find(({ ruleId }) => ruleId === 'PP-API-002');
  assert.deepEqual(found.accepted, { id, reason, defect });
  assert.deepEqual(
    site.acceptedFindings.map(({ id: entry, status, findings }) => ({ entry, status, findings })),
    [{ entry: id, status: 'accepted', findings: 1 }],
  );
  const shown = await portal.hosted('analyze', '--fail-on', 'warning');
  assert.match(shown.stdout, /accepted: orders-field-list: The table has no columns to hide\./);
  const strict = await portal.hosted('lense', 'doctor', '--strict', '--fail-on', 'warning');
  assert.equal(strict.status, 0, strict.stdout + strict.stderr);

  portal.accept([]);
  assert.equal((await portal.hosted('analyze', '--fail-on', 'warning')).status, 1);
  assert.equal((await portal.hosted('lense', 'doctor', '--strict', '--fail-on', 'warning')).status, 1);
});

for (const [status, change] of [
  ['stale', { message: 'a text that no finding has' }],
  ['expired', { expires: '2020-01-31' }],
])
  test(`an entry that is ${status} fails a gated run and only warns without a gate`, async (t) => {
    const portal = orders(t, [{ ...FIELD_LIST, ...change }]);
    const code = `ACCEPTED_FINDING_${status.toUpperCase()}`;
    const gated = await portal.hosted('analyze', '--json');
    assert.equal(gated.status, 1, gated.stdout);
    const [site] = reported(gated).reports;
    assert.ok(
      site.errors.some((error) => error.code === code),
      gated.stdout,
    );
    assert.equal(site.acceptedFindings[0].status, status);
    assert.equal((await portal.hosted('lense', 'doctor', '--strict')).status, 1);
    const open = await portal.hosted('analyze', '--fail-on', 'none', '--json');
    assert.equal(open.status, 0, open.stdout);
    assert.match(open.stdout, new RegExp(code));
  });

for (const [named, place] of [
  ['its name', { file: 'qa.json' }],
  ['its folder and name', { file: 'deployment-profiles/qa.json' }],
  ['its path with backslashes', { file: String.raw`.\deployment-profiles\qa.json` }],
  ['the text of the finding', { message: 'Invalid deployment profile syntax' }],
])
  test(`doctor --strict judges an entry for a profile given by ${named} the same with and without --lint-profiles`, async (t) => {
    const portal = orders(t, []);
    const profile = (text) => portal.write('portal/deployment-profiles/qa.json', text);
    const entry = { id: 'qa', code: 'JSON_SYNTAX_ERROR', commands: ['doctor'], reason: 'Invented.', ...place };
    portal.accept([entry]);
    const strict = async (...args) => {
      const result = await portal.hosted('lense', 'doctor', '--strict', '--json', ...args);
      return [result.status, reported(result).reports[0].acceptedFindings[0].status];
    };
    profile('{ "x": [ }');
    assert.deepEqual(await strict('--lint-profiles'), [0, 'accepted']);
    assert.deepEqual(await strict(), [0, 'not-checked']);
    profile('{}');
    assert.deepEqual(await strict('--lint-profiles'), [1, 'stale']);
    assert.deepEqual(await strict(), [1, 'stale']);
  });

test('inspect, preflight and doctor accept the checkout that a branch expectation reports, until it is gone', async (t) => {
  const portal = orders(t, []);
  const environment = { url: 'http://127.0.0.1:8787', expectedBranch: 'release/*' };
  const mirage = { port: 0, acceptedFindings: 'accepted-findings.yml' };
  portal.write('paqvilo.config.yml', contosoCatalogue(mirage, { local: environment }));
  const inspect = () => portal.hosted('mirage', 'inspect', '--fail-on', 'warning');
  const preflight = () =>
    portal.hosted(
      ...['mirage', 'preflight', '--config', 'paqvilo.config.yml', '--site', 'contoso'],
      ...['--strict', '--fail-on', 'warning', '--json'],
    );
  const statuses = async () => {
    const reports = [await inspect(), await preflight()];
    return reports.map(({ status, stdout }) => [status, JSON.parse(stdout)]);
  };
  assert.deepEqual(
    (await statuses()).map(([status]) => status),
    [1, 1],
  );
  const reason = 'This branch prepares the next release.';
  portal.accept([
    {
      id: 'feature-checkout',
      code: 'SOURCE_BRANCH_MISMATCH',
      commands: ['inspect', 'preflight'],
      resource: 'portal',
      reason,
    },
  ]);
  for (const [status, report] of await statuses()) {
    assert.equal(status, 0, JSON.stringify(report));
    const findings = [report.diagnostics, ...(report.portals ?? []).map((item) => item.diagnostics)].flat();
    assert.deepEqual(findings.find(({ code }) => code === 'SOURCE_BRANCH_MISMATCH').accepted, {
      id: 'feature-checkout',
      reason,
    });
    assert.equal(report.acceptedFindings[0].status, 'accepted');
  }
  gitIn(portal.file('portal'), 'switch', '-qc', 'release/2030.1');
  for (const [status, report] of await statuses()) {
    assert.equal(status, 1);
    assert.equal(report.acceptedFindings[0].status, 'stale');
  }
});

test('an accepted requirement of preflight stays in the report and does not block; a state that cannot be used does', () => {
  const missing = { id: 'cloud-flow:x_approve', kind: 'cloud-flow', status: 'missing', blocking: true, reason: 'none' };
  const invalid = { code: 'invalid-state', severity: 'error', message: 'unreadable', id: 'state' };
  const entry = (id, code, resource) => ({
    ...{ id, code, resource, commands: ['preflight'], count: 1, reason: 'r', source: 'f.yml' },
  });
  const scope = { command: 'preflight', site: 'contoso', environment: 'dev', profile: null };
  const own = acceptedFindingsOf(
    [entry('later', 'cloud-flow-missing', 'cloud-flow:x_approve'), entry('state', 'invalid-state', 'state')],
    scope,
  );
  const acceptance = {
    accept: (_index, findings) => {
      const entries = own.accept(findings);
      return (finding) => (entries.has(finding) ? { ...finding, accepted: entries.get(finding) } : finding);
    },
    result: () => own.result(),
  };
  const report = { requirements: [missing], diagnostics: [invalid], summary: { blocking: 1 } };
  assert.equal(acceptPreflight(report, acceptance, { gated: true }), true);
  assert.deepEqual(report.summary, { blocking: 0, accepted: 1 });
  assert.deepEqual(report.requirements[0], { ...missing, blocking: false, accepted: { id: 'later', reason: 'r' } });
  assert.deepEqual(
    report.acceptedFindings.map(({ status }) => status),
    ['accepted', 'refused'],
  );
  assert.deepEqual(
    report.diagnostics.map(({ code, severity }) => [code, severity]),
    [
      ['invalid-state', 'error'],
      ['ACCEPTED_FINDING_REFUSED', 'error'],
    ],
  );
});

test('a finding that says that the check could not be done is never accepted', () => {
  const run = { command: 'analyze', site: 'contoso', environment: 'local', profile: null };
  const entry = {
    id: 'a',
    code: 'file-limit',
    commands: ['analyze'],
    file: 'a.yml',
    count: 1,
    reason: 'r',
    source: 'f',
  };
  const accepted = acceptedFindingsOf([entry], run);
  assert.equal(accepted.accept([{ code: 'file-limit', file: 'x/a.yml', cannotAccept: true }]).size, 0);
  const { entries, problems } = accepted.result();
  assert.equal(entries[0].status, 'refused');
  assert.equal(problems[0].code, 'ACCEPTED_FINDING_REFUSED');
});

test('an entry accepts as many findings as its count, only in its scope, up to and including its last day', () => {
  const entry = {
    id: 'a',
    code: 'X-1',
    commands: ['analyze'],
    file: 'b/a.yml',
    count: 1,
    reason: 'r',
    source: 'f.yml',
  };
  const run = { command: 'analyze', site: 'contoso', environment: 'dev', profile: null, today: '2030-01-31' };
  const one = { ruleId: 'X-1', file: 'portal/b/a.yml', line: 1 };
  const status = (change, findings, scope = {}) => {
    const accepted = acceptedFindingsOf([{ ...entry, ...change }], { ...run, ...scope });
    const { size } = accepted.accept(findings);
    return [accepted.result().entries[0]?.status, size];
  };
  assert.deepEqual(status({}, [one]), ['accepted', 1]);
  assert.deepEqual(status({}, [one, { ...one }]), ['accepted', 2], 'a repeated finding counts once');
  assert.deepEqual(status({}, [one, { ...one, line: 2 }]), ['exceeded', 0]);
  assert.deepEqual(status({ count: 2 }, [one, { ...one, line: 2 }]), ['accepted', 2]);
  // Findings of one file with the same text, each about another thing.
  for (const key of [
    'resource',
    'id',
    'recordId',
    'field',
    'operationKey',
    'module',
    'portal',
    'profile',
    'key',
    'flow',
  ])
    assert.deepEqual(
      status({}, [
        { ...one, [key]: 'x_a' },
        { ...one, [key]: 'x_b' },
      ]),
      ['exceeded', 0],
      key,
    );
  assert.deepEqual(status({ file: 'a.yml' }, [{ ...one, file: 'portal/ba.yml' }]), ['stale', 0]);
  assert.deepEqual(status({ expires: '2030-01-31' }, [one]), ['accepted', 1]);
  assert.deepEqual(status({ expires: '2030-01-30' }, [one]), ['expired', 0]);
  assert.deepEqual(status({ sites: ['other'] }, [one]), [undefined, 0]);
  assert.deepEqual(status({ environments: ['test'] }, [one]), [undefined, 0]);
  assert.deepEqual(status({}, [one], { command: 'doctor' }), [undefined, 0]);
});

/** The portal above whose page code asks for the columns in `scripts` (file: columns of each request) that the list lacks. */
function requesting(t) {
  const portal = orders(t, []);
  const row = (name, id, value) =>
    `- adx_name: Webapi/x_order/${name}\n  adx_sitesettingid: ${id}\n  adx_value: ${value}\n`;
  portal.write(
    'portal/sitesetting.yml',
    row('enabled', '00000000-0000-4000-8000-000000000002', "'true'") + row('fields', SETTING, 'x_orderid,x_name'),
  );
  const read = (columns) => `fetch('/_api/x_orders?$select=${columns}');`;
  const code = (file, ...lines) => portal.write(`portal/web-files/${file}`, `${lines.join('\n')}\n`);
  const judge = async (entry, ...options) => {
    portal.accept([{ id: 'known', code: 'PP-API-006', reason: 'The owner adds it.', ...entry }]);
    const result = await portal.hosted('analyze', '--json', ...options);
    const [site] = reported(result).reports;
    return {
      exit: result.status,
      status: site.acceptedFindings[0].status,
      open: site.analysis.findings.filter(({ ruleId, accepted }) => ruleId === 'PP-API-006' && !accepted).length,
      text: [...(site.errors ?? []), ...(site.findings ?? [])].map(({ message }) => message).join('\n'),
      requests: site.analysis.findings.find(({ ruleId }) => ruleId === 'PP-API-006')?.requests,
    };
  };
  return { ...portal, read, code, judge };
}
const TOTAL = { file: 'web-files/orders.js', methods: ['GET'], columns: ['x_total'] };
const LISTED = { resource: 'Webapi/x_order/fields', requests: [TOTAL] };
const verdict = ({ exit, status, open }) => ({ exit, status, open });

test('an accepted Web API finding covers the requests that its entry lists, and a new one opens it again', async (t) => {
  const { read, code, judge } = requesting(t);
  const warning = ['--fail-on', 'warning'];
  const pass = { exit: 0, status: 'accepted', open: 0 };
  code('orders.js', read('x_total'));
  const known = await judge(LISTED, ...warning);
  assert.deepEqual(verdict(known), pass);
  const [{ file, methods, columns }] = known.requests;
  assert.deepEqual(verdict(await judge({ ...LISTED, requests: [{ file, methods, columns }] }, ...warning)), pass);
  code('orders.js', '// moved down', read('x_name,x_total'));
  assert.deepEqual(verdict(await judge(LISTED, ...warning)), pass, 'an unchanged request in another line');

  const changed = { exit: 1, status: 'changed', open: 1 };
  const added = [
    ['another column in a new request', [read('x_total'), read('x_price')], /columns: \[x_price\]/],
    ['another column in the same request', [read('x_total'), read('x_total,x_price')], /x_total, x_price/],
    ['the same column in a new request', [read('x_total'), read('x_total')], /columns: \[x_total\]/],
    [
      'a write of the same column',
      [read('x_total'), "fetch('/_api/x_orders(1)', { method: 'PATCH', body: JSON.stringify({ x_total: 1 }) });"],
      /methods: \[PATCH\], columns: \[x_total\]/,
    ],
  ];
  for (const [label, lines, text] of added) {
    code('orders.js', ...lines);
    const result = await judge(LISTED);
    assert.deepEqual(verdict(result), changed, label);
    assert.match(result.text, text, label);
  }
  const open = await judge(LISTED, '--fail-on', 'none');
  assert.deepEqual(verdict(open), { ...changed, exit: 0 }, 'it only warns without a gate');
  assert.match(open.text, /The finding is open again/);
  code('orders.js', read('x_total'), read('x_total'));
  assert.deepEqual(verdict(await judge({ ...LISTED, requests: [{ ...TOTAL, count: 2 }] }, ...warning)), pass);
  code('orders.js', read('x_total'));
  const second = { ...TOTAL, columns: ['x_price'] };
  const repaired = await judge({ ...LISTED, requests: [TOTAL, second] });
  assert.deepEqual(verdict(repaired), { exit: 1, status: 'repaired', open: 0 });
  assert.match(repaired.text, /does not have any more: .*x_price/);
});

test('an entry for a whole table accepts nothing and says what to write, also when its message names the whole finding', async (t) => {
  const { read, code, judge } = requesting(t);
  code('orders.js', read('x_total'));
  const names = 'Table: x_order; column: x_total ($select); setting: Webapi/x_order/fields';
  for (const entry of [{ file: 'orders.js' }, { message: 'x_total' }, { file: 'orders.js', message: names }]) {
    const broad = await judge(entry);
    assert.deepEqual(verdict(broad), { exit: 1, status: 'broad', open: 1 }, JSON.stringify(entry));
    assert.match(
      broad.text,
      /resource: Webapi\/x_order\/fields, requests: \[\{ file: \S+orders\.js, methods: \[GET\], columns: \[x_total\] \}\]/,
    );
    assert.equal((await judge(entry, '--fail-on', 'none')).exit, 0);
  }
});

test('an entry that is close to its finding is not called stale: the report says what differs', async (t) => {
  const { read, code, judge } = requesting(t);
  const changed = { exit: 1, status: 'changed', open: 1 };
  code('orders.js', read('x_total'));
  for (const request of [
    { ...TOTAL, methods: ['PATCH'] },
    { ...TOTAL, columns: ['x_tota'] },
    { ...TOTAL, file: 'web-files/order.js' },
  ]) {
    const near = await judge({ ...LISTED, requests: [request] });
    assert.deepEqual(verdict(near), changed, JSON.stringify(request));
    assert.match(near.text, /has now: \{ file: \S+orders\.js, methods: \[GET\], columns: \[x_total\] \}/);
    assert.ok(near.text.includes(`It lists { file: ${request.file}, methods: [${request.methods}]`), near.text);
    assert.doesNotMatch(near.text, /Remove it/);
  }
  const elsewhere = await judge({ ...LISTED, file: 'other.js' });
  assert.deepEqual(verdict(elsewhere), changed);
  const message = 'Table: x_order; column: x_old ($select); setting: Webapi/x_order/fields';
  const renamed = await judge({ resource: LISTED.resource, file: 'orders.js', message });
  assert.deepEqual(verdict(renamed), { ...changed, status: 'broad' });

  code('orders.js', read('x_total'), read('x_price'));
  for (const entry of [{ resource: LISTED.resource }, { resource: LISTED.resource, file: 'web-files/orders.js' }]) {
    const broad = await judge(entry);
    assert.deepEqual(verdict(broad), { exit: 1, status: 'broad', open: 1 });
    assert.match(
      broad.text,
      /accepts nothing until it names them: .*columns: \[x_total\] \}, .*columns: \[x_price\] \}/,
    );
  }
  code('orders.js', read('x_total'), read('x_total'));
  const twice = await judge({ resource: LISTED.resource });
  assert.match(
    twice.text,
    /requests: \[\{ [^{}]*columns: \[x_total\], count: 2 \}\]/,
    'the lines can be used as they are',
  );
  code('orders.js', read('x_name'));
  const gone = await judge(LISTED);
  assert.deepEqual(verdict(gone), { exit: 1, status: 'stale', open: 0 });
  assert.match(gone.text, /matches no finding any more\. Remove it\./);
});

test('the example of the guide accepts a call that names no method, as such a call reads', async (t) => {
  const { code, judge } = requesting(t);
  code('orders.js', `$.ajax({ url: "/_api/x_orders?$select=x_orderid,x_total" });`);
  assert.deepEqual(verdict(await judge(LISTED, '--fail-on', 'warning')), { exit: 0, status: 'accepted', open: 0 });
});

test('the count of a Web API entry is the number of findings with these requests', () => {
  const finding = (root) => ({
    ruleId: 'PP-API-006',
    id: root,
    file: `${root}/orders.js`,
    message: 'Invented.',
    table: 'x_order',
    setting: LISTED.resource,
    requests: [{ ...TOTAL, file: `${root}/web-files/orders.js`, relationships: [] }],
  });
  const both = [finding('first'), finding('second')];
  const entry = { id: 'a', code: 'PP-API-006', commands: ['analyze'], reason: 'r', source: 'f.yml', ...LISTED };
  const judged = (change, findings) => {
    const accepted = acceptedFindingsOf([{ ...entry, count: 1, ...change }], {
      command: 'analyze',
      judge: judgeRequests,
      nearMiss: nearRequests,
    });
    const { size } = accepted.accept(findings);
    return [accepted.result().entries[0].status, size];
  };
  assert.deepEqual(judged({}, both), ['exceeded', 0]);
  assert.deepEqual(judged({ count: 2 }, both), ['accepted', 2]);
  assert.deepEqual(judged({ expires: '2020-01-31' }, both), ['expired', 0]);
  // Code that nothing uses has a finding of its own; when it comes into use, that is another request.
  const unused = { ...TOTAL, columns: ['x_old'], reachable: false };
  const old = (request) => ({ ...finding('first'), id: 'old', requests: [{ ...request, relationships: [] }] });
  const requests = [TOTAL, unused];
  assert.deepEqual(judged({ requests }, [both[0], old(unused)]), ['accepted', 2]);
  // The same request in used and in unused code, whichever the entry lists first.
  const twin = { ...TOTAL, reachable: false };
  const twins = [old({ ...twin, file: 'first/web-files/orders.js' }), both[0]];
  for (const order of [
    [TOTAL, twin],
    [twin, TOTAL],
  ]) {
    assert.deepEqual(judged({ requests: order }, twins), ['accepted', 2]);
    const inOne = { ...both[0], requests: twins.flatMap((one) => one.requests) };
    assert.deepEqual(judged({ requests: order }, [inOne]), ['accepted', 1]);
  }
  const { reachable: _reachable, ...used } = unused;
  // What another entry accepts is no near miss of an entry whose own finding is gone.
  const other = { ...entry, count: 1, id: 'b', requests: [{ ...TOTAL, columns: ['x_gone'] }] };
  const two = acceptedFindingsOf([other, { ...entry, count: 1 }], {
    command: 'analyze',
    judge: judgeRequests,
    nearMiss: nearRequests,
  });
  two.accept([both[0]]);
  assert.deepEqual(
    two.result().entries.map(({ status }) => status),
    ['stale', 'accepted'],
  );
  const inUse = { ...both[0], requests: [...both[0].requests, { ...used, relationships: [] }] };
  assert.deepEqual(judged({ requests }, [inUse]), ['changed', 0]);
});

/** The portal above with a field list that lacks a column, a Solution with two findings, and a project that extends the site. */
function inheriting(t) {
  const version = {
    id: 'one-part-version',
    code: 'DV-SOLUTION-001',
    file: 'solution/Other/Solution.xml',
    sites: ['contoso'],
    environments: ['local'],
    reason: 'The owner keeps one part.',
  };
  const unset = { id: 'no-url', code: 'ENVIRONMENT_VARIABLE_UNDEFINED', resource: 'x_Url', reason: 'Invented.' };
  const portal = orders(t, [version, { ...unset, commands: ['inspect'], sites: ['contoso'] }], {
    solutionRoots: ['solution'],
    corrections: 'corrections.yml',
    deploymentProfiles: { default: 'a', profiles: { a: { environmentVariables: 'a.json' } } },
  });
  portal.write(
    'portal/sitesetting.yml',
    [
      ['enabled', '00000000-0000-4000-8000-000000000002', "'true'"],
      ['fields', SETTING, 'x_orderid'],
    ]
      .map(
        ([name, id, value]) =>
          `- adx_name: Webapi/x_order/${name}\n  adx_sitesettingid: ${id}\n  adx_value: ${value}\n`,
      )
      .join(''),
  );
  portal.write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1</Version></SolutionManifest></ImportExportXml>',
  );
  portal.write(
    'solution/environmentvariabledefinitions/x_Url/environmentvariabledefinition.xml',
    '<environmentvariabledefinition schemaname="x_Url"><displayname default="x_Url"/><type>100000000</type></environmentvariabledefinition>',
  );
  portal.write('a.json', { EnvironmentVariables: [], ConnectionReferences: [] });
  const correction = { id: 'name-listed', purpose: 'fixes-defect', reason: 'The list lacks it.', defect: 'EX-1' };
  const target = { sitesetting: 'Webapi/x_order/fields' };
  portal.write('corrections.yml', {
    corrections: [{ ...correction, changesAccess: true, target, include: ['x_name'] }],
  });
  const project = (own) =>
    portal.write('api.project.yml', {
      version: 2,
      extends: './paqvilo.config.yml',
      site: 'contoso',
      runtime: { kind: 'dataverse-api' },
      ...own,
    });
  project({});
  return { ...portal, project };
}

test('a project file that extends a catalogue site is judged with the accepted findings, corrections and profiles of that site', async (t) => {
  const { hosted, project } = inheriting(t);
  const site = ['--site', 'contoso'];
  const extending = ['--project', 'api.project.yml'];
  const analyse = async (selected) => {
    const result = await hosted('analyze', ...selected, '--json');
    const [report] = reported(result).reports;
    const judged = report.analysis.findings
      .filter(({ accepted, correctedBy }) => accepted || correctedBy)
      .map(({ ruleId, accepted, correctedBy }) => [ruleId, accepted?.id ?? null, Boolean(correctedBy)]);
    return { status: result.status, judged: judged.toSorted() };
  };
  const own = await analyse(site);
  assert.deepEqual(own, {
    status: 0,
    judged: [
      ['DV-SOLUTION-001', 'one-part-version', false],
      ['PP-API-006', null, true],
    ],
  });
  assert.deepEqual(await analyse(extending), own);
  assert.equal((await hosted('analyze', ...extending, '--deployment-profile', 'a')).status, 0);

  const inspected = reported(await hosted('mirage', 'inspect', ...extending));
  assert.equal(inspected.acceptedFindings.find(({ id }) => id === 'no-url')?.status, 'accepted');
  const entries = async () =>
    reported(await hosted('mirage', 'corrections', '--check', ...extending, '--json')).entries ?? [];
  assert.deepEqual(
    (await entries()).map(({ id }) => id),
    ['name-listed'],
  );

  // A key of the project replaces the whole inherited one; null and an empty mapping leave it out.
  project({ acceptedFindings: null, corrections: null, deploymentProfiles: {} });
  assert.deepEqual(await analyse(extending), { status: 1, judged: [] });
  assert.match(
    (await hosted('analyze', ...extending, '--deployment-profile', 'a')).stderr,
    /Unknown deployment profile "a"/,
  );
  assert.deepEqual(await entries(), []);
});

test('the file is refused with the entry and the reason', async (t) => {
  const portal = orders(t, []);
  const read = () => readAcceptedFindings({ files: [portal.file('accepted-findings.yml')], root: portal.directory });
  const { reason: _reason, ...withoutReason } = FIELD_LIST;
  const { file: _file, resource: _resource, ...withoutPlace } = FIELD_LIST;
  for (const [entries, message] of [
    [[withoutReason], /'orders-field-list'.*needs a reason/],
    [[withoutPlace], /needs one of file, resource, message/],
    [[{ ...FIELD_LIST, code: 'NOT_A_RULE' }], /needs commands/],
    [[{ ...FIELD_LIST, commands: ['analyse'] }], /commands names 'analyse'/],
    [[{ ...FIELD_LIST, expires: '2030-02-31' }], /expires must be a date/],
    [[{ ...FIELD_LIST, file: '*.yml' }], /wildcard/],
    [[{ ...FIELD_LIST, resaon: 'x' }], /resaon/],
    [[FIELD_LIST, FIELD_LIST], /the id is used twice/],
    [[{ ...FIELD_LIST, requests: [TOTAL] }], /requests belongs to PP-API-006 only/],
    ...[
      [{ requests: [TOTAL] }, /needs resource: the site setting/],
      [{ ...LISTED, requests: [] }, /must be a list of requests/],
      [{ ...LISTED, requests: [{ ...TOTAL, columns: [] }] }, /request 1 needs columns or relationships/],
      [
        { ...LISTED, requests: [{ ...TOTAL, methods: ['get'] }] },
        /request 1 needs methods as a list of distinct names out of GET/,
      ],
      [{ ...LISTED, requests: [{ ...TOTAL, columns: ['x_total', 'x_total'] }] }, /request 1 .* list of distinct names/],
      [
        { ...LISTED, requests: [TOTAL, TOTAL] },
        /request 2 names the same things as request 1 and is listed twice; use count/,
      ],
      [
        { ...LISTED, requests: [{ ...TOTAL, file: 'orders.js' }, TOTAL] },
        /request 2 names the same things as request 1 and can be in the same file; write longer paths/,
      ],
      [{ ...LISTED, requests: [{ ...TOTAL, column: 'x' }] }, /request 1 has the unknown key 'column'/],
    ].map(([place, message]) => [
      [{ id: 'a', code: 'PP-API-006', reason: 'r', file: place.resource ? undefined : 'a.js', ...place }],
      message,
    ]),
  ]) {
    portal.accept(entries);
    await assert.rejects(read(), { code: 'InvalidAcceptedFindings', message });
  }
});

test('the example of the documentation is a valid file', async (t) => {
  const page = await readFile(new URL('../docs/accepted-findings.md', import.meta.url), 'utf8');
  const [, example] = page.split('# accepted-findings.yml\n');
  const portal = orders(t, []);
  portal.write('accepted-findings.yml', example.split('```')[0]);
  const entries = await readAcceptedFindings({
    files: [path.join(portal.directory, 'accepted-findings.yml')],
    root: portal.directory,
  });
  assert.deepEqual(
    entries.map(({ id, commands }) => [id, commands]),
    [
      ['orders-field-list', ['analyze', 'doctor']],
      ['feature-checkout', ['doctor', 'inspect', 'preflight']],
    ],
  );
});
