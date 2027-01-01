// @test-kind contract: mirage/docs/bootstrap-and-sources.md: which visitor text mirage inspect names, and where it does not
import test from 'node:test';
import assert from 'node:assert/strict';
import { smallPortal } from './helpers/small-portal.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { portalVisitorTextFindings } from '../mirage/lib/portal-visitor-text.mjs';

// [template, the form that the check names, once for each place]
const FOUND = [
  ['{{- params.q }}', 'output'],
  ['{{- request.params.q -}}', 'output'],
  ["{{- params['q'] | strip | default: 'x' }}", 'output'],
  ['{{- user.fullname }}', 'output'],
  ['{{- request.url }}', 'output'],
  ['{%- assign a = params.q -%}{{ a }}', 'output'],
  ["{%- assign a = params.q | default: '' -%}\n<p>{{ a }}</p><p>{{ a }}</p>", 'output', 'output'],
  ['{% assign a = params.q %}{% assign b = params.w %}{{ a }}{{ b }}', 'output'],
  ["{% assign r = params %}{{ r.q }}{{ r['q'] }}", 'output'],
  ['{% assign r = request.params %}{{ r.q }}', 'output'],
  ['{% x {{- params.q }}', 'output'],
  // The name of the object in another case.
  ['{{ Params.q }}{{ REQUEST.PARAMS.q | strip }}{{ params.Q }}', 'name', 'name'],
  ['{% assign a = User.fullname %}{{ a }}', 'name'],
  ['{% assign r = Params %}{{ r.q }}', 'name'],
  // A tag with "| escape" that is not the filter escape.
  [
    "{{ params.q | escape_once }}{{ params.q | escapex }}{{ params.q | append: '| escape' }}",
    'escape',
    'escape',
    'escape',
  ],
  ["{% assign a = params.q | default: '| escape' %}{{ a }}", 'escape'],
  // Brackets directly behind the name of the object.
  ["{% assign a = params['q'] %}\n<p>{{ a }}</p>", 'output'],
  ['{% assign a = params["q"] | strip %}{{ a }}', 'output'],
  ["{% assign b = params.w %}{% assign a = params['q'] %}{{ a }}{{ b }}", 'output'],
  ["{% assign a = user['fullname'] %}{{ a }}", 'output'],
  ["{{ request['params'].q }}{{ request['params']['q'] | strip }}{{ request['url'] }}", 'output', 'output', 'output'],
  ["{{ user['fullname'] }}", 'output'],
  ["{% assign r = request %}{{ r['params'].q }}{{ r.params['q'] }}{{ r.params.q }}", 'output'],
  ["{% assign r = request.params %}{{ r['q'] }}{{ r.q }}", 'output', 'output'],
  ["{% assign u = user %}{{ u['fullname'] }}{{ u.fullname }}", 'output'],
  [
    "{% assign k = 'q' %}{% assign a = params[k] %}{{ a }}{% assign b = request['params'].q %}{{ b }}",
    'output',
    'output',
  ],
  ["{% assign part = params['q'] %}{% include part %}", 'include'],
  ['{% include params.q %}', 'include'],
  ['{%- assign part = params.q -%}{% include part %}', 'include'],
  ["{{ 5 | format: 'N2', params.q }}", 'culture'],
  ["{{ 5 | format: 'N2', params.q | escape }}", 'culture'],
];
const NOT_FOUND = [
  // The site encodes these.
  '{{ params.q }}',
  '{% assign a = params.q %}{{ a }}',
  '{% assign r = params %}{{ r.q }}',
  '{% assign part = params.q %}{% include part %}',
  `{{ params['q'] }}{{ params["q"] | strip }}{{ request.params['q'] }}`,
  "{% assign k = 'q' %}{{ params[k] }}",
  "{% assign a = request.params['q'] | strip %}{{ a }}",
  "{% assign a = params['q'] %}{% assign b = params.w %}{{ b }}",
  // Encoded by the template, or no markup is left.
  '{{- params.q | escape }}',
  "{{ Params.q | escape }}{{ params.q | escape | append: '| escape' }}",
  "{{ request['params'].q | escape }}{{ user['fullname'] | escape }}{% assign a = params['q'] %}{{ a | escape }}",
  '{%- assign a = params.q -%}{{ a | escape }}',
  '{%- assign a = params.q | escape -%}{{ a }}',
  '{{- params.q | integer }}',
  '{%- assign a = params.q | url_escape -%}{{ a }}',
  '{{- request.path }}{{- user.id }}{{- user.roles | size }}{{- params.q.size }}',
  // Nothing ends the output, however often it begins.
  '{% x {{- params.q '.repeat(50_000),
  "{{ params.q | Escape }}{{ params.q | h }}{{ params.q | default: 'escape' }}",
  "{% assign n = 'fullname' %}{{ user[n] }}{{ User.id }}",
  // Not certainly the text of the visitor.
  "{{ request['path'] }}{{ user['id'] }}{{ request['params'].q.size }}{{ x['params'].q }}",
  "{%- assign a = params.q -%}{%- assign a = 'x' -%}{{ a }}",
  '{%- assign a = params.q -%}{% capture a %}x{% endcapture %}{{ a }}',
  '{%- assign a = params.q -%}{% for a in list %}{{ a }}{% endfor %}',
  '{{ a }}{%- assign a = params.q -%}',
  "{%- assign a = 'params.q' -%}{{ a }}",
  // Not printed.
  '{%- assign a = params.q -%}{% if a == 1 %}x{% endif %}',
  '{% comment %}{{- params.q }}{% endcomment %}{% raw %}{{- params.q }}{% endraw %}',
  "{% include 'x_part' q: params.q %}{{ 5 | format: 'N2', 'en-US' }}{{ params.q | format: 'N2' }}",
  '{{ x_params.q }}{{- my.params.q }}{{- parameters.q }}',
];

const FORMS = {
  name: /in lower case\. Correct the name, or add \| escape\.$/,
  escape: /turns the encoding off\. Add \| escape\.$/,
  output: /Add \| escape\.$/,
  include: /Never include by it\.$/,
  culture: /Use a fixed culture\.$/,
};

test('the check names a text of the visitor only where a hosted site prints it without encoding', (t) => {
  const { file, write } = smallPortal(t);
  const forms = (source) => {
    write('portal/web-templates/x_case/x_case.webtemplate.source.html', source);
    return portalVisitorTextFindings({ sourceDir: file('portal') }).map(({ message }) =>
      Object.keys(FORMS).find((form) => FORMS[form].test(message)),
    );
  };
  for (const [source, ...named] of FOUND) assert.deepEqual(forms(source), named, source);
  for (const source of NOT_FOUND) assert.deepEqual(forms(source), [], source);
});

test('inspect warns with file and line about visitor text', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { write, hosted: run } = smallPortal(t);
  const id = (n) => `77777777-7777-4777-8777-77777777777${n}`;
  write('portal/web-templates/x_top/x_top.webtemplate.yml', `adx_name: x_top\nadx_webtemplateid: ${id(1)}\n`);
  write(
    'portal/web-templates/x_top/x_top.webtemplate.source.html',
    '<p>\n  {{- params.q }}\n</p>\n{% include params.p %}\n',
  );
  write('portal/web-pages/home/Home.webpage.copy.html', '{{ params.q }}\n\n{{- user.fullname }}\n');
  write(
    'portal/content-snippets/x_note/x_note.contentsnippet.yml',
    `adx_name: x_note\nadx_contentsnippetid: ${id(2)}\nadx_value: "{{- params.q }}"\n`,
  );
  // A web file does not run as Liquid.
  write('portal/web-files/x.html', '{{- params.q }}');
  write('portal/web-files/x.html.webfile.yml', 'adx_name: x.html\nadx_partialurl: x.html\n');
  const { status, stdout } = await run('mirage', 'inspect', '--source', 'portal', '--json');
  const report = JSON.parse(stdout);
  assert.deepEqual([status, report.ok, report.errors], [0, true, []], report.error?.message);
  const diagnostics = [...report.diagnostics, ...(report.portals?.[0].diagnostics ?? [])];
  const found = diagnostics
    .filter(({ code }) => code === 'PORTAL_VISITOR_TEXT_UNENCODED')
    .map(({ file, line, severity }) => `${file.split(/[\\/]/).at(-1)}:${line} ${severity}`);
  assert.deepEqual(found.toSorted(), [
    'Home.webpage.copy.html:3 warning',
    'x_note.contentsnippet.yml:3 warning',
    'x_top.webtemplate.source.html:2 warning',
    'x_top.webtemplate.source.html:4 warning',
  ]);
});
