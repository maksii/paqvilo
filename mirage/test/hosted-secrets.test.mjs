// @test-kind security: a value that is used as a secret leaves the hosted site and the export only as a keyed hash, whatever its own name says (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { plainValueNames } from '../lib/corrections-settings.mjs';
import { HOME, hostedSite, recordId } from './support/hosted-site.mjs';

// Ordinary words, so that nothing but the use of the values makes them secret.
const HOSTED = 'winter holiday marker one';
const LOCAL = 'summer holiday marker two';
const OTHER = 'autumn holiday marker three';
const CLIENT_SECRET = 'Authentication/OpenIdConnect/Sample/ClientSecret';
const setting = (id, name, fields) =>
  `- adx_sitesettingid: ${id}\n  adx_name: ${name}\n${Object.entries(fields)
    .map(([field, value]) => `  adx_${field}: ${value}\n`)
    .join('')}`;

const flow = (definition) => ({
  schemaVersion: '1.0.0.0',
  properties: { connectionReferences: {}, definition: { triggers: {}, actions: {}, ...definition } },
});
const WORKFLOW = '33333333-3333-4333-8333-333333333333';

/** Every place that gives the variable x_Sample a use as a secret; `prepare` writes the sources that hold it. */
const USES = {
  'a site setting of the export': {
    prepare: ({ write }) =>
      write('portal/sitesetting.yml', setting(recordId(1), CLIENT_SECRET, { source: 1, envvar_schema: 'x_Sample' })),
  },
  'a site setting of the hosted site alone': {
    records: [['sitesetting', recordId(1), CLIENT_SECRET, { source: 1, envvar_schema: 'x_Sample' }]],
  },
  'the secret type of the platform': { type: 100000005 },
  'a server logic file': {
    prepare: ({ write }) => {
      write(
        'portal/server-logics/orders/orders.serverlogic.yml',
        `adx_serverlogicid: ${recordId(2)}\nadx_name: orders\n`,
      );
      write(
        'portal/server-logics/orders/orders.serverlogic.js',
        "function get() { const apiKey = Server.EnvironmentVariable.get('x_Sample'); return apiKey; }\n",
      );
    },
  },
  'a parameter of a cloud flow': {
    prepare: ({ write }) => {
      const name = `Orders-${WORKFLOW.toUpperCase()}`;
      write(
        `solution/Workflows/${name}.json.data.xml`,
        `<Workflow WorkflowId="{${WORKFLOW}}" Name="Orders"><JsonFileName>/Workflows/${name}.json</JsonFileName><Category>5</Category><StateCode>1</StateCode></Workflow>`,
      );
      write(
        `solution/Workflows/${name}.json`,
        flow({
          parameters: { 'Sample (x_Sample)': { type: 'String', metadata: { schemaName: 'x_Sample' } } },
          actions: {
            Call: {
              type: 'Http',
              inputs: { headers: { 'x-api-key': "@parameters('Sample (x_Sample)')" } },
            },
          },
        }),
      );
    },
  },
};

const serverLogic = (code) => ({
  prepare({ write }) {
    write(
      'portal/server-logics/orders/orders.serverlogic.yml',
      `adx_serverlogicid: ${recordId(2)}\nadx_name: orders\n`,
    );
    write('portal/server-logics/orders/orders.serverlogic.js', `function get() { ${code} }\n`);
  },
});
const GET = "Server.EnvironmentVariable.get('x_Sample')";
/** Places that pass the value on, so that nothing proves it harmless; the capture gives the reason where it is no name. */
const PASSED_ON = {
  'a header in brackets': serverLogic(`headers["X-Sample-Key"] = ${GET};`),
  'the argument of a header call': serverLogic(`headers.append("x-api-key", ${GET});`),
  'a second code variable': serverLogic(`const first = ${GET}; const second = first; call({ apiKey: second });`),
  'a header with an ordinary name': serverLogic(`headers.set("x-sample", ${GET});`),
  'a Liquid variable': {
    prepare: ({ write }) =>
      write(
        'portal/content-snippets/note/note.contentsnippet.yml',
        `adx_contentsnippetid: ${recordId(4)}\nadx_name: Note\nadx_value: "{% assign first = environment['x_Sample'] %}"\n`,
      ),
  },
  nothing: {},
};

const filesBelow = (folder) =>
  fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

/** Runs every command that reads the values and answers all they print, with every file that they wrote. */
async function everyOutput(site, { compareProfiles }) {
  const sources = new Set(filesBelow(site.directory));
  for (const [profile, Value] of Object.entries({ dev: LOCAL, test: OTHER }))
    site.write(`settings/${profile}.json`, { EnvironmentVariables: [{ SchemaName: 'x_Sample', Value }] });
  const taken = await site.capture();
  const outputs = { capture: fs.readFileSync(taken.file, 'utf8'), result: JSON.stringify(taken) };
  const S = ['--site', 'contoso'];
  for (const [name, args] of Object.entries({
    json: ['mirage', 'compare-hosted', ...S, '--env', 'dev', '--json'],
    text: ['mirage', 'compare-hosted', ...S, '--env', 'dev'],
    draft: ['mirage', 'compare-hosted', ...S, '--env', 'dev', '--draft', 'out/draft.yml', '--report', 'out/owner.md'],
    owner: ['mirage', 'compare-hosted', ...S, '--env', 'dev', '--report', 'out/owner.json'],
    refused: ['mirage', 'compare-hosted', ...S, '--env', 'dev', '--draft', 'portal/draft.yml'],
    // It shows values of the user's own files, and masks the known secrets only.
    ...(compareProfiles && {
      profiles: ['mirage', 'compare-profiles', ...S, '--json'],
      suggested: ['mirage', 'compare-profiles', ...S, '--suggest', 'dev=test'],
    }),
    doctor: ['lense', 'doctor', '--mirage', '--json'],
    doctorText: ['lense', 'doctor', '--mirage'],
  })) {
    const { stdout, stderr } = await site.hosted(...args);
    outputs[name] = stdout + stderr;
  }
  for (const file of filesBelow(site.directory))
    if (!sources.has(file) && path.basename(path.dirname(file)) !== 'settings')
      outputs[path.relative(site.directory, file)] = fs.readFileSync(file, 'utf8');
  return outputs;
}

for (const [use, { prepare, records = [], type }] of Object.entries({ ...USES, ...PASSED_ON }))
  test(`a variable with an ordinary name that ${use} uses stands in no file and no output`, async (t) => {
    const site = hostedSite(t, {
      records,
      variables: [{ name: 'x_Sample', type, hosted: HOSTED }],
      mirage: {
        deploymentProfiles: {
          default: 'dev',
          profiles: {
            dev: { pages: { source: 'deployment-profiles/dev.yml' }, environmentVariables: 'settings/dev.json' },
            test: { pages: { source: 'deployment-profiles/dev.yml' }, environmentVariables: 'settings/test.json' },
          },
        },
      },
    });
    prepare?.(site);
    const outputs = await everyOutput(site, { compareProfiles: !Object.hasOwn(PASSED_ON, use) });
    for (const name of ['out/draft.yml', 'out/owner.md', 'out/owner.json'])
      assert.ok(Object.hasOwn(outputs, path.normalize(name)), `${name} was written`);
    for (const [name, text] of Object.entries(outputs))
      for (const value of [HOSTED, LOCAL, OTHER]) assert.ok(!text.includes(value), `${name} holds ${value}`);
    const { comparisons } = JSON.parse(outputs.json);
    const row = comparisons[0].rows.find(({ key }) => key === 'x_Sample');
    assert.equal(row.result, 'differs', 'the values are still compared');
    assert.match(outputs.doctorText, /hosted configuration: dev/);
    assert.match(outputs[path.normalize('out/draft.yml')], /FILL IN .*x_Sample/);
    if (Object.hasOwn(PASSED_ON, use)) return;
    assert.match(outputs.suggested, /x_Sample/);
    assert.ok(
      JSON.parse(outputs.profiles).rows.some(({ key }) => key === 'x_Sample'),
      'the profiles are compared',
    );
  });

test('a text that repeats a secret of the hosted site is stored as a hash too', async (t) => {
  const site = hostedSite(t, {
    records: [
      ['sitesetting', recordId(1), CLIENT_SECRET, { value: HOSTED }],
      ['contentsnippet', recordId(3), 'Orders/Note', { value: `Note: ${HOSTED}.` }],
    ],
  });
  const { file } = await site.capture();
  assert.ok(!fs.readFileSync(file, 'utf8').includes(HOSTED));
});

// The text of the home page, which every visitor gets.
const label = (text) => [['webpage', HOME, 'Home', { copy: text }]];
const template = (number, name, source) => ['webtemplate', recordId(number), name, { source }];
const settingOf = (value) => ['sitesetting', recordId(1), 'Orders/Region', { value }];

/** Captures the setting Orders/Region and answers what the capture holds of it, with the notices. */
async function capturedRegion(t, value, { records = [], mirage, prepare } = {}) {
  const site = hostedSite(t, { records: [settingOf(value), ...records], mirage });
  prepare?.(site);
  const { capture, notices } = await site.capture();
  return { value: capture.records.sitesetting[0].values.value, notices: notices.join('\n'), site };
}

test('a value that every use proves harmless stays readable, in the draft too', async (t) => {
  const records = label(
    "<h1>{{ settings['Orders/Region'] }}</h1>{% if settings['Orders/Region'] == 'x' %}a{% endif %}",
  );
  const { value, notices, site } = await capturedRegion(t, 'north side', { records });
  assert.deepEqual(value, { text: 'north side' });
  assert.doesNotMatch(notices, /classified/);
  const draft = await site.compare('--draft', 'out/draft.yml');
  assert.equal(draft.status, 0, draft.stderr);
  assert.match(fs.readFileSync(site.file('out/draft.yml'), 'utf8'), /value: north side/);
});

test('a variable that fills a harmless platform setting stays readable', async (t) => {
  const site = hostedSite(t, {
    records: [['sitesetting', recordId(1), 'Webapi/x_order/fields', { source: 1, envvar_schema: 'x_Sample' }]],
    variables: [{ name: 'x_Sample', hosted: 'x_name,x_total' }],
  });
  const { capture } = await site.capture();
  assert.deepEqual(capture.variables.found[0].value, { text: 'x_name,x_total' });
});

// Each holds something in one part that only a program makes up, or that the parsed address does not show.
const GENERATED_ADDRESSES = [
  'https://eo1a2b3c4d5e6f7g8h.hooks.example.test/',
  'https://8f14e45fceea167a5a36dedd4bea2543.example/',
  'https://k3x9q7.example.test',
  'https://qzkxwvbnmtrp.example.test/',
  'https://kqzv-bnmx-trwp.example.test/',
  'https://orders.example.test/hooks/qwertyuiopasdf',
  'https://orders.example.test/hooks/correct-horse-battery-staple',
  `https://orders.example.test/hooks/${recordId(1)}`,
  'https://orders.example.test/T0A1B2C3D4/../api',
  'https://orders.example.test/%61bc',
  'https://orders.example.test/api;north',
  'https://orders.example.test/api#north',
  'https://north:side@orders.example.test/api',
];

test('a harmless form needs no use, and a generated part of an address is not harmless', async (t) => {
  for (const value of [
    'true',
    '12',
    'https://orders.example.test/api/v2',
    'https://contoso-dev.crm4.example.com:8443/customer-orders/v9.2/',
    'http://10.0.0.1/api',
    recordId(1),
  ])
    assert.deepEqual((await capturedRegion(t, value)).value, { text: value }, value);
  for (const value of [
    '1234',
    '123456',
    'north',
    recordId(77),
    'https://orders.example.test/hooks/T0A1B2C3D4',
    'https://orders.example.test/api?code=north',
    ...GENERATED_ADDRESSES,
  ])
    assert.equal((await capturedRegion(t, value)).value.secret, true, value);
});

test('one use that is not known to be harmless keeps the value as a hash', async (t) => {
  const shown = "<h1>{{ settings['Orders/Region'] }}</h1>";
  for (const [use, text] of Object.entries({
    'a script': `${shown}<script>const a = "{{ settings['Orders/Region'] }}";</script>`,
    'a hidden field': `${shown}<input type="hidden" value="{{ settings['Orders/Region'] }}">`,
    'a query': `${shown}<a href="/orders?region={{ settings['Orders/Region'] }}">Orders</a>`,
    'an assign': `${shown}{% assign a = settings['Orders/Region'] %}`,
    'a computed name': `${shown}{% assign a = 'Orders/' | append: 'Region' %}{{ settings[a] }}`,
    'a capture': `{% capture a %}${shown}{% endcapture %}`,
    'a label for some people': `${shown}{% if user %}<p>{{ settings['Orders/Region'] }}</p>{% endif %}`,
    'an HTML comment': `${shown}<!-- <p>{{ settings['Orders/Region'] }}</p> -->`,
  })) {
    const { value, notices } = await capturedRegion(t, 'north side', { records: label(text) });
    assert.equal(value.unclassified, true, use);
    assert.ok(!('text' in value), use);
    assert.match(notices, /kept as a hash because its use could not be classified: Orders\/Region/, use);
  }
  const archive = await capturedRegion(t, 'north side', {
    records: label(shown),
    prepare: ({ write }) => write('solution/CanvasApps/orders.msapp', 'x'),
  });
  assert.equal(archive.value.unclassified, true, 'an archive can hold any use');
});

const PRINTED = "<p>{{ settings['Orders/Region'] }}</p>";
const CHECKED = "{% if settings['Orders/Region'] != blank %}<p>ready</p>{% endif %}";
// Sources that name the setting and print its value to nobody, or not to everybody.
const NOT_PRINTED = {
  'a check that it is set': CHECKED,
  'a check without a comparison': "{% if settings['Orders/Region'] %}<p>ready</p>{% endif %}",
  'a comparison with a fixed word': "{% unless settings['Orders/Region'] == 'x' %}<p>ready</p>{% endunless %}",
  'a Liquid comment': `{% comment %}${PRINTED}{% endcomment %}`,
  'a Liquid comment that trims': `{%- comment -%}${PRINTED}{%- endcomment -%}`,
  'a comment in a comment': `{% comment %}{% comment %}a{% endcomment %}${PRINTED}{% endcomment %}`,
  'a comment that does not end': `{% comment %}${PRINTED}`,
  'raw text': `{% raw %}${PRINTED}{% endraw %}`,
  'an inline comment': "{% # <p>{{ settings['Orders/Region'] }}</p> %}",
  'an HTML comment': `<!-- ${PRINTED} -->`,
  'an HTML comment that does not end': `<!-- a --><!-- ${PRINTED}`,
  'an HTML template': `<template>${PRINTED}</template>`,
  'a check of the user': `{% if user %}${PRINTED}{% endif %}`,
  'the other branch of such a check': `{% if user %}a{% else %}${PRINTED}{% endif %}`,
  'a later branch': `{% if settings['Orders/Region'] %}a{% elsif user %}${PRINTED}{% endif %}`,
  'a check of another setting': `{% if settings['Orders/Other'] %}${PRINTED}{% endif %}`,
  'a check for one value': `{% if settings['Orders/Region'] == 'x' %}${PRINTED}{% endif %}`,
  'a loop': `{% for a in b %}${PRINTED}{% endfor %}`,
};

test('a source that names a setting without printing it to every visitor proves nothing', async (t) => {
  for (const [use, text] of Object.entries(NOT_PRINTED)) {
    const { value } = await capturedRegion(t, 'north side', { records: label(text) });
    assert.equal(value.unclassified, true, use);
    assert.ok(!('text' in value), use);
  }
});

// Hosted and local texts that print the setting, and no page of the hosted site writes.
const NOT_RENDERED = {
  'a web template that nothing includes': { records: [template(5, 'Banner', PRINTED)] },
  'a web template that only such a template includes': {
    records: [template(5, 'Banner', PRINTED), template(6, 'Old', "{% include 'Banner' %}")],
  },
  'a snippet that nothing includes': { records: [['contentsnippet', recordId(5), 'Banner', { value: PRINTED }]] },
  'a web template that a page includes for some people': {
    records: [template(5, 'Banner', PRINTED), ...label("{% if user %}{% include 'Banner' %}{% endif %}")],
  },
  'an include in a comment': {
    records: [template(5, 'Banner', PRINTED), ...label("{% comment %}{% include 'Banner' %}{% endcomment %}")],
  },
  'a computed include': {
    records: [template(5, 'Banner', PRINTED), ...label("{% assign a = 'Banner' %}{% include a %}")],
  },
  'an inactive web template': {
    records: [
      ['webtemplate', recordId(5), 'Banner', { source: PRINTED }, { statecode: 1 }],
      ...label("{% include 'Banner' %}"),
    ],
  },
  'a page that the export does not have': { records: [['webpage', recordId(5), 'News', { copy: PRINTED }]] },
  'a page with a template that the export does not have': {
    records: [['webpage', HOME, 'Home', { copy: PRINTED, pagetemplateid: recordId(77) }]],
  },
  'a web template of the export alone': {
    prepare: ({ write }) => {
      write(
        'portal/web-templates/banner/Banner.webtemplate.yml',
        `adx_name: Banner\nadx_webtemplateid: ${recordId(5)}\n`,
      );
      write('portal/web-templates/banner/Banner.webtemplate.source.html', PRINTED);
      write('portal/web-pages/home/Home.webpage.copy.html', "{% include 'Banner' %}");
    },
  },
  'a file outside the folders of the site': {
    prepare: ({ write }) => write('solution/notes/banner.html', PRINTED),
  },
};

test('a label that no page of the hosted site writes proves nothing', async (t) => {
  for (const [use, sources] of Object.entries(NOT_RENDERED)) {
    const { value, site } = await capturedRegion(t, 'zebra lands at noon', sources);
    assert.equal(value.unclassified, true, use);
    const draft = await site.compare('--draft', 'out/draft.yml', '--report', 'out/owner.md');
    assert.equal(draft.status, 0, draft.stderr);
    for (const file of ['out/draft.yml', 'out/owner.md'])
      assert.ok(!fs.readFileSync(site.file(file), 'utf8').includes('zebra lands at noon'), `${use}: ${file}`);
  }
});

test('a label of a template or a snippet that a page includes stays readable', async (t) => {
  const PAGE_TEMPLATE = recordId(20);
  const snippet = (fields) => ['contentsnippet', recordId(7), 'Banner', { value: PRINTED, ...fields }];
  for (const [use, sources] of Object.entries({
    'an include in an include': {
      records: [
        template(5, 'Banner', PRINTED),
        template(6, 'Top', "{% include 'Banner' %}"),
        ...label("{% include 'Top' %}"),
      ],
    },
    'a snippet': { records: [snippet(), ...label("{{ snippets['Banner'] }}")] },
    'the web template of a page template': {
      records: [template(5, 'Layout', PRINTED), ['webpage', HOME, 'Home', { pagetemplateid: PAGE_TEMPLATE }]],
      prepare: ({ write }) =>
        write(
          'portal/page-templates/Layout.pagetemplate.yml',
          `adx_name: Layout\nadx_pagetemplateid: ${PAGE_TEMPLATE}\nadx_type: 756150001\nadx_webtemplateid: ${recordId(5)}\n`,
        ),
    },
    'the language copy of a page': {
      records: [['webpage', recordId(8), 'Home', { copy: PRINTED, rootwebpageid: HOME }]],
      prepare: ({ write }) =>
        write(
          'portal/web-pages/home/content-pages/Home.en-US.webpage.yml',
          `adx_isroot: false\nadx_name: Home\nadx_rootwebpageid: ${HOME}\nadx_webpageid: ${recordId(8)}\nadx_webpagelanguageid: ${recordId(9)}\n`,
        ),
    },
    'the header of the website': {
      records: [template(5, 'Header', PRINTED)],
      prepare: ({ write }) =>
        write(
          'portal/website.yml',
          `adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\nadx_headerwebtemplateid: ${recordId(5)}\n`,
        ),
    },
  })) {
    const { value } = await capturedRegion(t, 'north side', sources);
    assert.deepEqual(value, { text: 'north side' }, use);
  }
});

const RESTRICTED = recordId(30);
const CHILD = recordId(31);
const GRANDCHILD = recordId(32);
const STAFF = recordId(33);
const DRAFT = recordId(34);
/** Writes the pages /staff/, /staff/team/ and /staff/team/rota/ of the export, with a role and a hidden publishing state. */
function writePages({ write }, { state } = {}) {
  for (const [name, id, parent] of [
    ['staff', RESTRICTED, HOME],
    ['team', CHILD, RESTRICTED],
    ['rota', GRANDCHILD, CHILD],
  ])
    write(
      `portal/web-pages/${name}/${name}.webpage.yml`,
      `adx_isroot: true\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_webpageid: ${id}\nadx_parentpageid: ${parent}\n${state ? `adx_publishingstateid: ${state}\n` : ''}`,
    );
  write('portal/webrole.yml', `- adx_webroleid: ${STAFF}\n  adx_name: Staff\n`);
  write('portal/publishingstate.yml', `- adx_publishingstateid: ${DRAFT}\n  adx_name: Draft\n  adx_isvisible: false\n`);
}
/** The rule that only the role Staff may read /staff/, in the export. */
const writeRule = ({ write }) =>
  write(
    'portal/webpageaccesscontrolrule.yml',
    `- adx_webpageaccesscontrolruleid: ${recordId(35)}\n  adx_name: Staff only\n  adx_right: 2\n  adx_scope: 1\n  adx_webpageid: ${RESTRICTED}\n  adx_webpageaccesscontrolrule_webrole:\n    - ${STAFF}\n`,
  );
const hostedRule = (fields = { webpageid: RESTRICTED }) => [
  'webpageaccesscontrolrule',
  recordId(35),
  'Staff only',
  { right: 2, scope: 1, webpageaccesscontrolrule_webrole: [STAFF], ...fields },
];
/** The hosted pages, of which the one with the ID `printing` has the label. */
const hostedPages = (printing, fields = {}) =>
  [HOME, RESTRICTED, CHILD, GRANDCHILD].map((id) => [
    'webpage',
    id,
    id,
    id === printing ? { copy: PRINTED, ...fields } : {},
  ]);

// @test-kind security: a page that only some visitors may read is no proof that a value is public
test('a label proves something on an open page, and not on a restricted page, below one or on a draft', async (t) => {
  const open = (records, prepare = () => {}) => ({ isOpen: true, records, prepare });
  const closed = (records, prepare = () => {}) => ({ isOpen: false, records, prepare });
  for (const [use, { isOpen, records, prepare }] of Object.entries({
    'a page without a rule': open(hostedPages(RESTRICTED)),
    'a page below it': open(hostedPages(GRANDCHILD)),
    'a page beside the restricted one': open(hostedPages(HOME), writeRule),
    'a restricted page': closed(hostedPages(RESTRICTED), writeRule),
    'a child of a restricted page': closed(hostedPages(CHILD), writeRule),
    'a grandchild of a restricted page': closed(hostedPages(GRANDCHILD), writeRule),
    'a template that only a restricted page includes': closed(
      [
        template(5, 'Banner', PRINTED),
        ...hostedPages(null).filter(([, id]) => id !== CHILD),
        ['webpage', CHILD, 'team', { copy: "{% include 'Banner' %}" }],
      ],
      writeRule,
    ),
    'a page that only the hosted site restricts': closed([...hostedPages(CHILD), hostedRule()]),
    'a hosted rule that names no page': closed([...hostedPages(CHILD), hostedRule({})]),
    'a page that the hosted site has below another one': closed(hostedPages(CHILD, { parentpageid: recordId(77) })),
    'a page whose parent is not on the hosted site': closed(hostedPages(CHILD).filter(([, id]) => id !== RESTRICTED)),
    'a draft of the export': closed(hostedPages(CHILD), (site) => writePages(site, { state: DRAFT })),
    'a draft of the hosted site': closed(hostedPages(CHILD, { publishingstateid: DRAFT })),
    'a publishing state that the export does not have': closed(hostedPages(CHILD, { publishingstateid: recordId(77) })),
  })) {
    const { value } = await capturedRegion(t, 'north side', {
      records,
      prepare: (site) => {
        writePages(site);
        prepare(site);
      },
    });
    if (isOpen) assert.deepEqual(value, { text: 'north side' }, use);
    else assert.equal(value.unclassified, true, use);
  }
});

test('a page that prints a setting keeps it readable beside checks and comments', async (t) => {
  for (const text of [
    `${CHECKED}{% comment %}<script>"{{ settings['Orders/Region'] }}"</script>{% endcomment %}${PRINTED}`,
    `<!-- a -->{% if settings['Orders/Region'] != blank %}${PRINTED}{% else %}<p>none</p>{% endif %}`,
    `{% if user %}a{% endif %}{% block main %}${PRINTED}{% endblock %}`,
  ]) {
    const { value } = await capturedRegion(t, 'north side', { records: label(text) });
    assert.deepEqual(value, { text: 'north side' }, text);
  }
  const address = await capturedRegion(t, GENERATED_ADDRESSES[0], { records: label(PRINTED) });
  assert.equal(address.value.unclassified, true, 'an address is judged by its own text');
});

// Hosted and local value of each form, which differ so that the draft and the report have a line for it.
const UNPROVEN = {
  x_Checked: ['blue falcon lands softly', 'blue falcon waits'],
  x_Hidden: ['green falcon lands softly', 'green falcon waits'],
  x_Hook: [GENERATED_ADDRESSES[0], 'https://zx9y8w7v6u5t4s3r2q.hooks.example.test/'],
  x_DoorCode: ['471199', '582200'],
};
const BOUND = { x_Checked: 'Orders/Handshake', x_Hidden: 'Orders/Notice' };
/** A site whose settings and variables hold these values, hosted and here, with what every file and output of it holds. */
async function unprovenSite(t, plainValues) {
  const site = hostedSite(t, {
    variables: Object.entries(UNPROVEN).map(([name, [hosted]]) => ({
      name,
      hosted,
      ...(name === 'x_DoorCode' ? { type: 100000001 } : {}),
    })),
    records: [
      ...Object.values(BOUND).map((name, index) => [
        'sitesetting',
        recordId(50 + index),
        name,
        { value: Object.values(UNPROVEN)[index][0] },
      ]),
      ...label(
        "{% if settings['Orders/Handshake'] != blank %}<p>ready</p>{% endif %}{% comment %}<p>{{ settings['Orders/Notice'] }}</p>{% endcomment %}",
      ),
    ],
    mirage: {
      plainValues,
      deploymentProfiles: {
        default: 'dev',
        profiles: {
          dev: { pages: { source: 'deployment-profiles/dev.yml' }, environmentVariables: 'settings/dev.json' },
        },
      },
    },
  });
  site.write('settings/dev.json', {
    EnvironmentVariables: Object.entries(UNPROVEN).map(([SchemaName, [, Value]]) => ({ SchemaName, Value })),
  });
  const { file, notices } = await site.capture();
  const drafted = await site.compare('--draft', 'out/draft.yml', '--report', 'out/owner.md');
  assert.equal(drafted.status, 0, drafted.stderr);
  const texts = {
    capture: fs.readFileSync(file, 'utf8'),
    draft: fs.readFileSync(site.file('out/draft.yml'), 'utf8'),
    report: fs.readFileSync(site.file('out/owner.md'), 'utf8'),
  };
  return { texts, outputs: { ...texts, notices: notices.join('\n'), json: drafted.stdout } };
}

test('a value that only a check, a comment or an address names stands in no capture, draft or report', async (t) => {
  const { outputs } = await unprovenSite(t, []);
  for (const [output, text] of Object.entries(outputs))
    for (const value of Object.values(UNPROVEN).flat()) assert.ok(!text.includes(value), `${output} holds ${value}`);
  for (const name of Object.keys(UNPROVEN)) assert.match(outputs.draft, new RegExp(`FILL IN yourself: .*${name}`));
});

test('plainValues is what makes such a value readable in the capture, the draft and the report', async (t) => {
  const { texts } = await unprovenSite(t, [...Object.keys(UNPROVEN), ...Object.values(BOUND)]);
  for (const [output, text] of Object.entries(texts))
    for (const [hosted] of Object.values(UNPROVEN)) assert.ok(text.includes(hosted), `${output} lacks ${hosted}`);
});

test('a platform setting is readable only with a value of its own form', async (t) => {
  const SAMPLE = 'Authentication/OpenIdConnect/Sample';
  const TENANT = '8b2f6c1e-4d3a-4f5b-9c7d-1a2b3c4d5e6f';
  for (const [name, [good, bad]] of Object.entries({
    'Webapi/x_order/fields': ['x_name,cr1a2_address1_line1', 'a8f3c2e19b7d4056'],
    [`${SAMPLE}/ClientId`]: [TENANT, 'some~Value.8Q-north'],
    [`${SAMPLE}/Authority`]: [`https://sign-in.example.test/${TENANT}/v2.0/`, GENERATED_ADDRESSES[0]],
    [`${SAMPLE}/RedirectUri`]: ['https://orders.example.test/signin-sample', GENERATED_ADDRESSES[5]],
    'HTTP/X-Frame-Options': ['SAMEORIGIN', 'north'],
    'HTTP/Content-Security-Policy': ["default-src 'self'; img-src https:", 'north side'],
    'Site/FileManagement/SupportedMimeType': ['image/png;application/pdf', 'north'],
    'Search/Query': [null, 'dGhpc2lzYXNlY3JldA'],
  })) {
    const site = hostedSite(t, {
      records: [
        ['sitesetting', recordId(1), name, { value: good }],
        ['sitesetting', recordId(2), name, { value: bad }],
        ['sitesetting', recordId(6), name, { source: 1, envvar_schema: 'x_Good' }],
        ['sitesetting', recordId(7), name.replace('x_order', 'x_other'), { source: 1, envvar_schema: 'x_Bad' }],
      ],
      variables: [
        { name: 'x_Good', hosted: good ?? '' },
        { name: 'x_Bad', hosted: bad },
      ],
    });
    const { capture } = await site.capture();
    const [first, second] = capture.records.sitesetting.map(({ values }) => values.value);
    const [proven, open] = ['x_Good', 'x_Bad'].map(
      (variable) => capture.variables.found.find((each) => each.name === variable).value,
    );
    assert.deepEqual([first, proven], good === null ? [null, null] : [{ text: good }, { text: good }], name);
    assert.deepEqual([second.unclassified, open.unclassified], [true, true], name);
  }
});

// Each form of a platform setting that is closed: what it takes, and what stays a hash although it looks alike.
const CLOSED_FORMS = {
  'Webapi/x_order/fields': {
    takes: ['_x_parent_value', 'x_name, _x_parent_value,_ownerid_value', '_cr1a2_orderid_value', '_x_value_value', '*'],
    leaves: [
      '_x_parent',
      'x_name,_x_parent',
      '__x_parent_value',
      '__value',
      '_value',
      '_*_value',
      '_1x_value',
      '_x parent_value',
      '_X_Parent_value',
      '_x-parent_value',
      '_a8f3c2e19b7d4056_value',
      '_x_a8f3c2e19b7d4056_value',
      `_${'x'.repeat(65)}_value`,
      'x_name,_x_parent_value,north side',
    ],
  },
  'Webapi/x_line/fields': {
    takes: ['x_name,x_total', 'x_name, x_total', 'x_name,x_total,', 'x_name,,x_total', '*,'],
    leaves: [
      ',',
      ', ,',
      'x_name,a8f3c2e19b7d4056',
      'x_name,a8f3c2e19b7d4056,',
      'x_Name,x_total',
      'x_name x_total',
      'x_name,=north',
      'x_name:x_total',
    ],
  },
  'Search/Filters': {
    takes: ['Content:adx_webpage,adx_webfile', 'Blogs:adx_blog;Open Cases:incident;'],
    leaves: [
      'north:side',
      'Content:north',
      'Content:x_order',
      'Content',
      'Content:',
      ':adx_webpage',
      'a8F3c2:adx_webpage',
      'Content:adx_webpage:north',
      'Content:adx_webpage;north',
      'Content:adx_a8f3c2e1',
      ';',
    ],
  },
  'Search/RecordTypeFacetsEntities': {
    takes: ['Downloads:annotation,adx_webfile'],
    leaves: ['Downloads:annotation,north', 'dGhpc2lz:annotation'],
  },
  'KnowledgeManagement/NotesFilter': { takes: ['*WEB*'], leaves: ['WEB', '*north*', '*WEB* north'] },
  'HTTP/Access-Control-Allow-Headers': {
    takes: ['*', 'Content-Type, Authorization'],
    leaves: ['x-api-north', 'Authorization north', 'Content-Type,north'],
  },
  ...Object.fromEntries(
    [
      'Authentication/LoginThrottling/MaxAttemptsTimeLimitTimeSpan',
      'Authentication/LoginThrottling/IpAddressTimeoutTimeSpan',
      'Authentication/UserManager/DefaultAccountLockoutTimeSpan',
    ].map((name) => [
      name,
      {
        takes: ['00:03:00', '24:00:00', '1.00:00:00'],
        leaves: ['47:11:99', '99:59:59', '4711.00:00:00', '00:03', '471199', '00:03:00.4711', '00:03:00 north'],
      },
    ]),
  ),
  'DateTime/DateFormat': {
    takes: ['M/d/yyyy', 'dd.MM.yyyy', 'yyyy-MM-dd', 'dddd, d MMMM yyyy'],
    leaves: ['MdHms', 'yyyyMMdd', 'd/d/d/d', 'dd-xx-yyyy', "dd 'north' yyyy", 'ddddd', 'M//d', 'M/d/yyyy/', 'M/d/4711'],
  },
  'DateTime/TimeFormat': { takes: ['h:mm tt', 'HH:mm:ss'], leaves: ['hmst', 'HHmmss', 'h:mm:tt:471199'] },
  'DateTime/DateTimeFormat': { takes: ['M/d/yyyy h:mm tt'], leaves: ['M/d/yyyy  h:mm', 'north side'] },
  'Summarization/Data/ContentSizeLimit': {
    takes: ['100000', '5000', '1000000'],
    leaves: ['471199', '4711', '0471000', '10000000', '-5000', '5000.0', '5000 north'],
  },
};

test('a closed form of a platform setting is readable, and only there', async (t) => {
  for (const [name, { takes, leaves }] of Object.entries(CLOSED_FORMS)) {
    const values = [...takes, ...leaves];
    const site = hostedSite(t, {
      records: [
        ...values.map((value, index) => ['sitesetting', recordId(100 + index), name, { value }]),
        // The same text in a setting that the platform does not know.
        ...values.map((value, index) => ['sitesetting', recordId(200 + index), 'Orders/Region', { value }]),
      ],
    });
    const { capture } = await site.capture();
    const kept = capture.records.sitesetting.map(({ values: { value } }) => value);
    for (const [index, value] of values.entries()) {
      if (index < takes.length) assert.deepEqual(kept[index], { text: value }, `${name}: ${value}`);
      else assert.equal(kept[index].secret && !('text' in kept[index]), true, `${name}: ${value}`);
      assert.equal(kept[values.length + index].unclassified, true, `another setting: ${value}`);
    }
  }
});

test('a form of a platform setting makes no value readable that is used as a secret', async (t) => {
  const site = hostedSite(t, {
    records: [
      ['sitesetting', recordId(1), 'DateTime/DateFormat', { source: 1, envvar_schema: 'x_Sample' }],
      ['sitesetting', recordId(2), CLIENT_SECRET, { source: 1, envvar_schema: 'x_Sample' }],
    ],
    variables: [{ name: 'x_Sample', hosted: 'M/d/yyyy' }],
    mirage: { plainValues: ['x_Sample'] },
  });
  const { capture } = await site.capture();
  const { value } = capture.variables.found[0];
  assert.deepEqual([value.secret, 'text' in value, 'unclassified' in value], [true, false, false]);
});

test('a text that repeats an unclassified value is a hash too', async (t) => {
  const note = ['contentsnippet', recordId(3), 'Orders/Note', { value: `Note: ${HOSTED}.` }];
  const { site } = await capturedRegion(t, HOSTED, { records: [note] });
  const { file } = await site.capture();
  assert.ok(!fs.readFileSync(file, 'utf8').includes(HOSTED));
});

test('plainValues marks a reviewed name, and never a secret one', async (t) => {
  const marked = await capturedRegion(t, 'north side', { mirage: { plainValues: ['orders/region'] } });
  assert.deepEqual(marked.value, { text: 'north side' });
  const site = hostedSite(t, {
    records: [['sitesetting', recordId(1), CLIENT_SECRET, { value: HOSTED }]],
    mirage: { plainValues: [CLIENT_SECRET] },
  });
  const { capture, notices } = await site.capture();
  assert.equal(capture.records.sitesetting[0].values.value.secret, true);
  assert.match(notices.join('\n'), /mirage\.plainValues names .*ClientSecret, which stays a hash/);
  for (const value of [
    'Server=north;User Id=x;Password=side',
    'https://north:side@orders.example.test/api',
    'https://orders.example.test/api?sig=north',
    'dGhpc2lzYVNlY3JldGtleQ12',
  ]) {
    const listed = await capturedRegion(t, value, {
      records: label(PRINTED),
      mirage: { plainValues: ['Orders/Region'] },
    });
    assert.equal(listed.value.secret, true, value);
    assert.match(listed.notices, /plainValues names Orders\/Region, which stays a hash/, value);
  }
  for (const plainValues of ['Orders/Region', ['Orders/*'], ['']])
    assert.throws(() => plainValueNames(plainValues), /must be a list of names/);
});
