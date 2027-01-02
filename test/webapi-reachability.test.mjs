// @test-kind contract: a PP-API-006 finding in code that nothing uses is marked and left out of --fail-on (docs/static-analysis.md, "Code that nothing uses"); the site is invented
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyzeProject } from '../lense/analysis/index.mjs';

const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const CLI = path.join(import.meta.dirname, '..', 'bin', 'paqvilo.mjs');
const READ = "fetch('/_api/x_orders?$select=x_total')";
const QUERY = "'/_api/x_orders?$select=x_total'";
const inScript = (code) => `<script>${code}</script>`;
const template = (name, number, source) => ({
  [`web-templates/${name}/${name}.webtemplate.yml`]: `adx_name: ${name}\nadx_webtemplateid: ${id(number)}\n`,
  [`web-templates/${name}/${name}.webtemplate.source.html`]: source,
});
const snippet = (name, number, value) => ({
  [`content-snippets/s${number}/s${number}.contentsnippet.yml`]: `adx_name: ${name}\nadx_contentsnippetid: ${id(number)}\nadx_value: ${JSON.stringify(value)}\n`,
});
const webFile = (name, number, text) => ({
  [`web-files/${name}`]: text,
  [`web-files/${name}.webfile.yml`]: `adx_name: ${name}\nadx_partialurl: ${name}\nadx_webfileid: ${id(number)}\n`,
});
const page = (copy, js = '') => ({
  'web-pages/home/Home.webpage.yml': `adx_name: Home\nadx_partialurl: /\nadx_webpageid: ${id(50)}\n`,
  'web-pages/home/Home.webpage.copy.html': copy,
  'web-pages/home/Home.webpage.custom_javascript.js': js,
});

function site(t, files) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'paq-reachable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = { enabled: 'true', fields: 'x_orderid,x_name' };
  const all = {
    'website.yml': `adx_name: Orders\nadx_websiteid: ${id(100)}\nadx_headerwebtemplateid: ${id(1)}\n`,
    'sitesetting.yml': Object.entries(settings)
      .map(
        ([name, value], index) =>
          `- adx_name: Webapi/x_order/${name}\n  adx_sitesettingid: ${id(index + 101)}\n  adx_value: "${value}"\n`,
      )
      .join(''),
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
function analyse(root, options = {}) {
  const report = analyzeProject(undefined, {
    failOn: 'warning',
    sourceRoots: [{ path: root, id: 'portal', kind: 'portal' }],
    ...options,
  });
  const findings = report.findings.filter(({ ruleId }) => ruleId === 'PP-API-006');
  return { report, findings, coverage: report.coverage.webApiReachability };
}
const marks = ({ findings }) => findings.map(({ unreachable }) => unreachable?.name ?? null);

const unreadCode = (value) => `const r = { totals: ${value}, names: '/names' };\nopen(r.names);`;
const unread = (value) => page('', unreadCode(value));

const DEAD = [
  ['a declared function', page('', `function loadOld() { ${READ}; }`), 'function', 'loadOld'],
  ['a function in a variable', page('', `const loadOld = async () => {\n ${READ};\n};`), 'function', 'loadOld'],
  ['an arrow without a block', page('', `const loadOld = () => ${READ}\nstart();`), 'function', 'loadOld'],
  ['a call that is commented out', page('', `// loadOld();\nfunction loadOld() { ${READ}; }`), 'function', 'loadOld'],
  ...[
    ['a message that ends with the first letters of its name', 'console.log("error in load" + e);'],
    ['a message that is only the first letters of its name', "console.log('load' + e);"],
    ['a label of a template text', 'show(`load${e}`);'],
    ['a text that is kept and never looks a member up', "const note = 'load' + e;\nconsole.log(note, rows[index]);"],
    ['a list of texts', "const all = ['load' + e];\nconsole.log(all);"],
  ].map(([name, code]) => [
    `a function beside ${name}`,
    page('', `function loadOld() { ${READ}; }\n${code}`),
    'function',
    'loadOld',
  ]),
  [
    'a function beside text of markup that Liquid completes',
    page('<p>load{{ kind }}</p>', `function loadOld() { ${READ}; }`),
    'function',
    'loadOld',
  ],
  [
    'a function that only an unused function calls',
    page('', `function first() { second(); }\nfunction second() { ${READ}; first(); }`),
    'function',
    'second',
  ],
  ['a snippet', { ...page('text'), ...snippet('Order Totals', 5, inScript(READ)) }, 'content-snippet', 'Order Totals'],
  [
    'a web template',
    { ...page('text'), ...template('Order Totals', 6, inScript(READ)) },
    'web-template',
    'Order Totals',
  ],
  [
    'a snippet that only an unused template names',
    {
      ...template('Old Totals', 6, "{{ snippets['Order Totals'] }}"),
      ...snippet('Order Totals', 5, inScript(READ)),
    },
    'content-snippet',
    'Order Totals',
  ],
  ['a web file', { ...page('text'), ...webFile('totals.js', 7, READ) }, 'web-file', 'totals.js'],
  [
    'a function in a namespace object',
    page('', `Shop.orders = { loadOld: function () { ${READ}; }, show() {} };\nShop.orders.show();`),
    'function',
    'loadOld',
  ],
  [
    'a key of an object',
    page('', `const urls = { totals: ${QUERY}, names: '/names' };\nopen(urls.names, urls['names']);`),
    'object-key',
    'totals',
  ],
  [
    'a key of an object that only a condition names',
    page('', `const urls = { totals: ${QUERY}, names: '/names' };\nopen(urls ?.5 : urls.names);`),
    'object-key',
    'totals',
  ],
  [
    'a key of an object under a second name',
    page('', `Shop.urls = { totals: ${QUERY} };\nconst urls = Shop.urls;\nif (Shop.urls && urls.names) stop();`),
    'object-key',
    'totals',
  ],
  [
    'a key of a snippet that is one object',
    {
      ...page('', 'open(Shop.urls.names);'),
      ...template('Header', 1, inScript("Shop = { urls: {{ snippets['Order Urls'] }} };")),
      ...snippet('Order Urls', 5, `{ "totals": ${QUERY}, "names": "/names" }`),
    },
    'object-key',
    'totals',
  ],
  [
    'a snippet that only an unused key inserts',
    {
      ...page("{% include 'Shop Urls' %}", 'open(Shop.urls.names);'),
      ...template(
        'Shop Urls',
        6,
        "Shop.urls = {\n names: '/names',\n totals: function () { return {{ snippets['Order Totals'] }}; }\n};",
      ),
      ...snippet('Order Totals', 5, QUERY),
    },
    'content-snippet',
    'Order Totals',
  ],
  ...[
    ['a key with an address that a call completes', `${QUERY} + '&$filter=' + encodeURIComponent(kind)`],
    ['a key with an array of addresses', `[${QUERY}, '/other']`],
    ['a key with an array of functions', `[() => ${READ}]`],
    ['a key with a function in parentheses', `(() => ${READ})`],
    ['a key with a class whose method reads', `class { load() { ${READ}; } }`],
    ['a key with functions that call one another', `[function () { run(() => ${READ}); }]`],
  ].map(([name, value]) => [name, unread(value), 'object-key', 'totals']),
  ['a bound function in a key', unread(`function () { ${READ}; }.bind(this)`), 'function', 'totals'],
  ['a key with a default parameter value', unread(`(rows = ${READ}) => rows`), 'object-key', 'totals'],
  ['a default parameter value', page('', `function loadOld(rows = ${READ}) { show(rows); }`), 'function', 'loadOld'],
  [
    'an object that an unused function makes',
    page('', `function loadOld() { const r = { totals: ${READ}, names: '' }; open(r.names); }`),
    'function',
    'loadOld',
  ],
  ...[
    ['a function', 'function pick(record, key) { return record[key]; }', "pick(urls, 'names')"],
    [
      'a function with the same name for the object',
      'function pick(urls, key) { return urls[key]; }',
      "pick(urls, 'names')",
    ],
    ['an arrow function', 'const pick = (record, key) => record?.[key];', "pick(urls, 'names')"],
    ['a method', 'const tools = { pick(record, key) { return (record || {})[key]; } };', "tools.pick(urls, 'names')"],
    [
      'a function of a property',
      'Shop.pick = function (key, record) { return record[key]; };',
      "Shop.pick('names', urls)",
    ],
    [
      'a function that tests the object first',
      "function pick(record, key, other = '') {\n if (!record || !(key in record)) return other;\n return Object.hasOwn(record, key) ? record[key] : other;\n}",
      'pick(urls, "names", 1)',
    ],
  ].map(([name, helper, call]) => [
    `a key of an object that ${name} reads by another key`,
    page('', `${helper}\nconst urls = { totals: ${QUERY}, names: '/names' };\nopen(${call});`),
    'object-key',
    'totals',
  ]),
];
for (const [name, files, kind, unused] of DEAD)
  test(`nothing uses ${name}`, (t) => {
    const root = site(t, files);
    const { report, findings, coverage } = analyse(root);
    assert.deepEqual(
      findings.map(({ reachable, unreachable }) => ({ reachable, unreachable })),
      [{ reachable: false, unreachable: { kind, name: unused } }],
    );
    assert.match(findings[0].message, new RegExp(`Not reachable: nothing in the sources .* ${unused}\\.$`));
    assert.deepEqual([coverage.findings, coverage.unreachable, coverage.byKind], [1, 1, { [kind]: 1 }]);
    assert.deepEqual([report.verdict, report.counts.warning], ['ready', 1]);
    assert.equal(analyse(root, { failOnUnreachable: true }).report.verdict, 'error');
  });

const PICK = 'function pick(record, key) { return record[key]; }';
const USED = [
  ['code outside a function', page('', READ)],
  ['a call in the same script', page('', `function load() { ${READ}; }\nload();`)],
  ['a name in a handler of markup', page('<button onclick="load()">Go</button>', `function load() { ${READ}; }`)],
  ['a name in a string', page('', `function load() { ${READ}; }\nwindow['load']();`)],
  ['a name put together', page('', `function loadOrders() { ${READ}; }\nwindow['load' + kind]();`)],
  ...[
    ['in a template text', 'window[`load${kind}`]();'],
    ['after the objects that lead to it', "run(window[('load' + kind)]);"],
    ['in a variable', "const name = 'load' + kind;\nwindow[name]();"],
    ['in a variable that another one takes over', "const first = 'load' + kind;\nconst name = first;\nwindow[name]();"],
    ['in an entry', "const given = { handler: 'load' + kind };\nwindow[given.handler]();"],
    ['by a function that returns it', "function nameOf() { return 'load' + kind; }\nwindow[nameOf()]();"],
    ['for a function that looks it up', "function run(name) { window[name](); }\nrun('load' + kind);"],
    ['in the text of a handler', "button.innerHTML = '<a onclick=\"load' + kind + '()\">Go</a>';"],
    ['by Liquid in a script', 'load{{ kind }}();'],
  ].map(([name, code]) => [
    `a name put together ${name}`,
    page(
      code.includes('{{') ? inScript(code) : '',
      `function loadOrders() { ${READ}; }\n${code.includes('{{') ? '' : code}`,
    ),
  ]),
  ...[
    ['in a handler', '<button onclick="load{{ kind }}()">Go</button>', ''],
    [
      'in an attribute',
      '<button data-order-action="load{{ kind }}">Go</button>',
      'window[button.dataset.orderAction]();',
    ],
  ].map(([name, copy, code]) => [
    `a name put together ${name} of markup`,
    page(copy, `function loadOrders() { ${READ}; }\n${code}`),
  ]),
  ['an exported function', { ...page('main.js'), ...webFile('main.js', 7, `export function load() { ${READ}; }`) }],
  ['a function that runs where it stands', page('', `const orders = function () { ${READ}; }();`)],
  ['a named function in an expression', page('', `$(document).ready(function start() { ${READ}; });`)],
  ['a method', page('', `const api = { load() { ${READ}; } };`)],
  ['an option of a call', page('', `$.ajax({ url: ${QUERY}, success() {} });`)],
  [
    'an option of an object that is passed on',
    page('', `const options = { url: ${QUERY} };\noptions.type = 'GET';\n$.ajax(options);`),
  ],
  ['an entry read by a computed key', page('', `const urls = { totals: ${QUERY} };\nopen(urls.names, urls[kind]);`)],
  ...['?.[kind]', '?.[kind]()', '?.[kind]?.()', ' ?. [kind]()', '?.[kind] ? 1 : 2'].map((access) => [
    `an entry read by a computed key as urls${access}`,
    page('', `const urls = { totals: () => ${READ} };\nopen(urls.names);\nurls${access};`),
  ]),
  ['an entry of an object that nothing here reads', page('', `window.LibraryOptions = { totals: ${QUERY} };`)],
  [
    'an entry of an object passed on under a second name',
    page('', `Shop.urls = { totals: ${QUERY} };\nconst urls = Shop.urls;\nObject.values(urls);\nurls.names;`),
  ],
  ['an entry that is read', page('', `const urls = { totals: ${QUERY} };\nopen(urls.totals);`)],
  ['a following statement', page('', `const old = () => stop()\n${READ}`)],
  ['the header template', template('Header', 1, inScript(READ))],
  [
    'a template of a page template',
    {
      ...template('Totals page', 6, inScript(READ)),
      'page-templates/Totals.pagetemplate.yml': `adx_name: Totals\nadx_webtemplateid: ${id(6)}\n`,
    },
  ],
  ['an included template', { ...page("{% include 'order totals' %}"), ...template('Order Totals', 6, inScript(READ)) }],
  [
    'a template next to a computed include',
    { ...page('{% include kind %}'), ...template('Order Totals', 6, inScript(READ)) },
  ],
  ['a named snippet', { ...page("{{ snippets['Order Totals'] }}"), ...snippet('Order Totals', 5, inScript(READ)) }],
  [
    'a snippet by an include parameter',
    { ...page("{% include 'snippet' snippet_name:'Order Totals' %}"), ...snippet('Order Totals', 5, inScript(READ)) },
  ],
  [
    'a snippet next to a computed name',
    { ...page('{{ snippets[kind] }}'), ...snippet('Order Totals', 5, inScript(READ)) },
  ],
  ['a snippet of the platform', snippet('Account/SignIn/PageCopy', 5, inScript(READ))],
  ['a loaded web file', { ...page('<script src="/totals.js"></script>'), ...webFile('totals.js', 7, READ) }],
  ['a script without a web file record', { 'web-files/totals.js': READ }],
  // The value of an entry that nothing reads, which runs as the object is made.
  ...[
    ['a call', READ],
    ['an awaited call', `await ${READ}`],
    ['a call in a condition', `kind && ${READ}`],
    ['a chained call', `${READ}.then((rows) => rows.json())`],
    ['a constructor', `new Request(${QUERY})`],
    ['a call with options', `$.ajax({ url: ${QUERY} })`],
    ['an optional call', `window.fetch?.(${QUERY})`],
    ['a function that runs in place', `function () { return ${READ}; }()`],
    ['a function run by call', `function () { return ${READ}; }.call(this)`],
    ['a function in parentheses that runs in place', `(function () { return ${READ}; })()`],
    ['an arrow function that runs in place', `(() => ${READ})()`],
    ['an async arrow function that runs in place', `(async () => { await ${READ}; })()`],
    ['a function handed to a call', `once(() => ${READ})`],
    ['an array', `[${READ}, '/other']`],
    ['an array whose addresses are called', `[${QUERY}].map((url) => fetch(url))`],
    ['a nested object', `{ first: { second: ${READ} } }`],
    ['a sequence', `(url = ${QUERY}, fetch(url))`],
    ['a static class field', `class { static rows = ${READ}; }`],
    ['a class field of an object made in place', `new (class { rows = ${READ}; })()`],
  ].map(([name, value]) => [`${name} in an unread entry`, unread(value)]),
  [
    'a class field with an unread entry',
    page('', `class Orders { r = { totals: ${READ}, names: '' }; }\nopen(r.names);`),
  ],
  [
    'an unread entry in a default parameter value',
    page('', `function load(r = { totals: ${READ}, names: '' }) { open(r.names); }\nload();`),
  ],
  ['a variable with a function run by call', page('', `const rows = function () { ${READ}; }.call(this);`)],
  ...[
    ['called', 'load()'],
    ['called through its object', "window['own'].load()"],
    ['constructed', 'new load'],
    ['handed to a call', 'once(load)'],
  ].map(([name, value]) => [
    `a function that is ${name} in an unread entry`,
    page('', `function load() { ${READ}; }\n${unreadCode(value)}`),
  ]),
  // A function that is given an object and a key, and a call that does not show which entry it reads.
  ...[
    ['the key itself', PICK, "pick(urls, 'totals')"],
    ['a key from a variable', PICK, 'pick(urls, kind)'],
    ['a key that is put together', PICK, 'pick(urls, `tot${kind}`)'],
    ['a key that Liquid completes', PICK, "pick(urls, '{{ kind }}')"],
    ['no key', PICK, 'pick(urls)'],
    ['a list of arguments', PICK, "pick(...given, urls, 'names')"],
    ['a function that is not in the sources', '', "pick(urls, 'names')"],
    ['a function that passes the object on', 'function pick(record, key) { show(record); return record[key]; }'],
    [
      'a function that walks through the object',
      'function pick(record, key) { for (const own in record) open(record[own]); return record[key]; }',
    ],
    ['a function that returns the object', 'function pick(record, key) { return record[key] ? record : null; }'],
    [
      'a function that calls another one',
      'function pick(record, key) { return first(record, key); }\nfunction first(record, key) { return record[key]; }',
    ],
    ['a function that changes the key', "function pick(record, key) { key = 'tot' + kind; return record[key]; }"],
    [
      'a function with an inner key of the same name',
      'function pick(record, key) { return [key, kind].map((key) => record[key]); }',
    ],
    [
      'a function with an inner key that a loop gives',
      'function pick(record, key) { for (const [key] of kinds) open(record[key]); return record[key]; }',
    ],
    ['a function that reads its arguments', 'function pick(record, key) { show(arguments[0]); return record[key]; }'],
    [
      'one of two functions of the name',
      `${PICK}\nconst other = { pick(record, key) { return Object.values(record); } };`,
    ],
    ['a name that is given another function', `let pick = (record, key) => record[key];\npick = show;`],
    ['a name that a parameter gives', `${PICK}\nfunction run(pick) { pick(urls, 'names'); }`],
    ['a function that is replaced by its name', `${PICK}\nwindow['pick'] = show;`],
  ].map(([name, helper, call = "pick(urls, 'names')"]) => [
    `an entry of an object given to a function with ${name}`,
    page('', `${helper}\nconst urls = { totals: ${QUERY}, names: '/names' };\nopen(${call}, urls.names);`),
  ]),
  [
    'an entry of an object that a function hands out',
    page(
      '',
      `${PICK}\nconst shop = { urls: { totals: ${QUERY}, names: '' } };\nopen(shop.urls.names);\nObject.values(pick(shop, 'urls'));`,
    ),
  ],
];
for (const [name, files] of USED)
  test(`stays unmarked: ${name}`, (t) => {
    const result = analyse(site(t, files));
    assert.deepEqual(marks(result), [null]);
    assert.equal(Object.hasOwn(result.findings[0], 'reachable'), false);
    assert.equal(result.report.verdict, 'error');
  });

test('requests in unused code have a finding of their own, which suggests nothing for the others', (t) => {
  const other = READ.replace('x_total', 'x_code');
  const { report, findings, coverage } = analyse(
    site(t, page('', `${READ};\nfunction loadOld() { ${other}; }\nfunction loadGone() { ${other}; }`)),
  );
  const used = findings.filter(({ reachable }) => reachable !== false);
  const unused = findings.filter(({ reachable }) => reachable === false);
  assert.deepEqual(
    [used.map(({ columns }) => columns), unused.map(({ columns }) => columns)],
    [[['x_total']], [['x_code']]],
  );
  assert.match(used[0].message, /include: \[x_total\]/);
  assert.deepEqual(
    unused[0].requests.map(({ unreachable }) => unreachable.name),
    ['loadOld', 'loadGone'],
  );
  assert.doesNotMatch(unused[0].message, /- \{ id:/, 'the table has one suggested entry');
  assert.match(unused[0].message, /calls the function loadOld, and nothing .* the function loadGone\.$/);
  assert.deepEqual([coverage.findings, coverage.unreachable, report.counts.warning], [2, 1, 2]);
});

test('a source that was not read can hold the use: nothing is marked', (t) => {
  const root = site(t, page('', `function loadOld() { ${READ}; }`));
  fs.writeFileSync(path.join(root, 'web-files.js'), `loadOld();${' '.repeat(5000)}`);
  const result = analyse(root, { limits: { fileBytes: 4000 } });
  assert.deepEqual([marks(result), result.coverage.reason], [[null], 'sources-not-read']);
});

test('the coverage names the kinds of source without references', (t) => {
  const files = { ...page('{{ snippets[kind] }}'), ...snippet('Order Totals', 5, inScript(READ)) };
  assert.deepEqual(analyse(site(t, files)).coverage.notCheckedKinds, [
    'web-page',
    'basic-form',
    'advanced-form-step',
    'list',
    'content-snippet',
  ]);
});

test('the command leaves such findings out of --fail-on until asked', (t) => {
  const root = site(t, page('', `function loadOld() { ${READ}; }`));
  const portal = path.join(root, 'portal');
  fs.mkdirSync(portal);
  for (const name of fs.readdirSync(root))
    if (name !== 'portal') fs.renameSync(path.join(root, name), path.join(portal, name));
  fs.writeFileSync(path.join(root, 'project.yml'), 'version: 2\nportals: [{ id: main, path: ./portal }]\n');
  const run = (...more) =>
    spawnSync(process.execPath, [CLI, 'analyze', '--project', 'project.yml', '--fail-on', 'warning', ...more], {
      cwd: root,
      encoding: 'utf8',
    });
  const plain = run();
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.match(
    plain.stdout,
    /WARNING \[PP-API-006\] .* Not reachable: nothing in the sources calls the function loadOld\./,
  );
  assert.match(plain.stdout, /Code that nothing uses: 1 of 1 Web API field finding, left out of --fail-on \(/);
  const strict = run('--fail-on-unreachable', '--json');
  assert.equal(strict.status, 1, strict.stdout + strict.stderr);
  const { analysis } = JSON.parse(strict.stdout).reports[0];
  assert.deepEqual([analysis.verdict, analysis.failOnUnreachable], ['error', true]);
});
