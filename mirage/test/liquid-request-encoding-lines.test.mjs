// @test-kind security+observation: recorded on a hosted Power Pages site, 2026-12-24, two agreeing runs with pages of their own and the lines in opposite order, for ?q=a%26b&w=c%26d: every recorded line with the text the site writes into it, made visible by a raw block, and with what it prints
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalRenderer } from '../lib/liquid.mjs';
import { drainFixture } from '../testing/owned-fixture.mjs';
import { monitorPortal, monitorState, startMonitorRuntime } from './support/monitor-runtime.mjs';

const EMPTY_PORTAL = { templates: {}, snippets: {}, settings: {}, pages: [], webFiles: [], records: [], website: {} };
const PAGE = { id: '00000000-0000-4000-8000-000000000001', url: '/', metadata: {} };
const USER = { fullname: 'Ana Lind', roles: ['Authenticated Users'], liquidHasRole: () => true };

/** Prints a template for ?q=a%26b&w=c%26d, where params.q is `a&b` and params.w is `c&d`. */
function render(source, observed = {}) {
  const renderer = createPortalRenderer(EMPTY_PORTAL, { observed });
  return renderer.renderString(source, { ...renderer.contextForPage(PAGE, '/?q=a%26b&w=c%26d'), user: USER });
}

// [name, template, the text the site makes of it (null: not recorded for a line with a raw block), what it prints]
const GROUPS = {
  'an output before an assign with a filter': [
    [
      'output, then filtered assign',
      "{% assign t = 'x' %}P[{{ params.q }}] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}P[{{ params.q  | encode }}] {% assign a = params.q  | encode | strip %}A[{{ a }}]",
      'P[a&amp;b] A[a&amp;b]',
    ],
    [
      'filtered output, then filtered assign',
      "{% assign t = 'x' %}P[{{ params.q | strip }}] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}P[{{ params.q  | encode  | encode | strip }}] {% assign a = params.q | strip %}A[{{ a }}]",
      'P[a&amp;amp;b] A[a&b]',
    ],
    [
      'output of request, assign of params',
      "{% assign t = 'x' %}P[{{ request.params.q }}] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}P[{{ request.params.q  | encode }}] {% assign a = params.q  | encode | strip %}A[{{ a }}]",
      'P[a&amp;b] A[a&amp;b]',
    ],
    [
      'two outputs, then filtered assign',
      "{% assign t = 'x' %}P[{{ params.q }}] W[{{ params.w }}] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}P[{{ params.q  | encode }}] W[{{ params.w  | encode }}] {% assign a = params.q  | encode | strip %}A[{{ a }}]",
      'P[a&amp;b] W[c&amp;d] A[a&amp;b]',
    ],
    [
      'output with escape, then filtered assign',
      "{% assign t = 'x' %}P[{{ params.q | escape }}] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}P[{{ params.q  | encode | escape }}] {% assign a = params.q | strip %}A[{{ a }}]",
      'P[a&amp;amp;b] A[a&b]',
    ],
    [
      'output after an assign of the same object',
      '{% assign b = params.q %}P[{{ params.q }}] {% assign a = params.q | strip %}A[{{ a }}] B[{{ b }}]',
      '{% assign b = params.q %}P[{{ params.q  | encode }}] {% assign a = params.q  | encode | strip %}A[{{ a }}] B[{{ b }}]',
      'P[a&amp;b] A[a&amp;b] B[a&b]',
    ],
    [
      'output, then plain assign',
      "{% assign t = 'x' %}P[{{ params.q }}] {% assign a = params.q %}A[{{ a }}]",
      "{% assign t = 'x' %}P[{{ params.q  | encode }}] {% assign a = params.q  | encode %}A[{{ a }}]",
      'P[a&amp;b] A[a&amp;b]',
    ],
    [
      'control no output',
      "{% assign t = 'x' %}P[] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}P[] {% assign a = params.q  | encode | strip %}A[{{ a }}]",
      'P[] A[a&amp;b]',
    ],
    [
      'control output on the line before',
      "{% assign t = 'x' %}P[{{ params.q }}]\n{% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}P[{{ params.q  | encode }}]\n{% assign a = params.q  | encode | strip %}A[{{ a }}]",
      'P[a&amp;b]\nA[a&amp;b]',
    ],
    [
      'control output first',
      'P[{{ params.q }}] {% assign a = params.q | strip %}A[{{ a }}]',
      'P[{{ params.q  | encode }}] {% assign a = params.q  | encode | strip %}A[{{ a }}]',
      'P[a&amp;b] A[a&amp;b]',
    ],
  ],
  escape: [
    [
      'assign escape',
      '{% assign a = params.q | escape %}A[{{ a }}]',
      '{% assign a = params.q | escape %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'assign strip escape',
      '{% assign a = params.q | strip | escape %}A[{{ a }}]',
      '{% assign a = params.q | strip | escape %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'assign escape strip',
      '{% assign a = params.q | escape | strip %}A[{{ a }}]',
      '{% assign a = params.q | escape | strip %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'assign escape, then plain assign',
      '{% assign a = params.q | escape %}{% assign b = params.w %}A[{{ a }}] B[{{ b }}]',
      '{% assign a = params.q | escape %}{% assign b = params.w  | encode %}A[{{ a }}] B[{{ b }}]',
      'A[a&amp;b] B[c&amp;d]',
    ],
    [
      'plain assign, then assign escape',
      '{% assign b = params.w %}{% assign a = params.q | escape %}A[{{ a }}] B[{{ b }}]',
      '{% assign b = params.w %}{% assign a = params.q | escape %}A[{{ a }}] B[{{ b }}]',
      'A[a&amp;b] B[c&d]',
    ],
    [
      'assign html_safe_escape',
      '{% assign a = params.q | html_safe_escape %}A[{{ a }}]',
      '{% assign a = params.q  | encode | html_safe_escape %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'assign url_escape',
      '{% assign a = params.q | url_escape %}A[{{ a }}]',
      '{% assign a = params.q  | encode | url_escape %}A[{{ a }}]',
      'A[a%26amp%3Bb]',
    ],
    [
      'assign append escape text',
      "{% assign a = params.q | append: ' escape' %}A[{{ a }}]",
      "{% assign a = params.q  | encode | append: ' escape' %}A[{{ a }}]",
      'A[a&amp;b escape]',
    ],
    ['output escape', 'P[{{ params.q | escape }}]', 'P[{{ params.q | escape }}]', 'P[a&amp;b]'],
    [
      'output html_safe_escape',
      'P[{{ params.q | html_safe_escape }}]',
      'P[{{ params.q  | encode | html_safe_escape }}]',
      'P[a&amp;b]',
    ],
    [
      'output url_escape',
      'P[{{ params.q | url_escape }}]',
      'P[{{ params.q  | encode | url_escape }}]',
      'P[a%26amp%3Bb]',
    ],
    [
      'output xml_escape',
      'P[{{ params.q | xml_escape }}]',
      'P[{{ params.q  | encode | xml_escape }}]',
      'P[a&amp;amp;b]',
    ],
    [
      'output append escape text',
      "P[{{ params.q | append: ' escape' }}]",
      "P[{{ params.q  | encode | append: ' escape' }}]",
      'P[a&amp;b escape]',
    ],
    [
      'control plain',
      '{% assign a = params.q %}A[{{ a }}]',
      '{% assign a = params.q  | encode %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
  ],
  'hyphens of an assign': [
    ['both hyphens', '{%- assign a = params.q -%}A[{{ a }}]', '{% assign a = params.q %}A[{{ a }}]', 'A[a&b]'],
    [
      'both hyphens, filter',
      '{%- assign a = params.q | strip -%}A[{{ a }}]',
      '{% assign a = params.q | strip %}A[{{ a }}]',
      'A[a&b]',
    ],
    ['left hyphen', '{%- assign a = params.q %}A[{{ a }}]', '{% assign a = params.q %}A[{{ a }}]', 'A[a&b]'],
    [
      'right hyphen',
      '{% assign a = params.q -%}A[{{ a }}]',
      '{% assign a = params.q - | encode %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'left hyphen, filter',
      '{%- assign a = params.q | strip %}A[{{ a }}]',
      '{% assign a = params.q | strip %}A[{{ a }}]',
      'A[a&b]',
    ],
    [
      'two hyphen assigns',
      '{%- assign b = params.q -%}{%- assign a = params.q -%}A[{{ a }}] B[{{ b }}]',
      '{% assign b = params.q %}{% assign a = params.q %}A[{{ a }}] B[{{ b }}]',
      'A[a&b] B[a&b]',
    ],
    [
      'plain, then hyphen assign',
      '{% assign b = params.q %}{%- assign a = params.q -%}A[{{ a }}] B[{{ b }}]',
      '{% assign b = params.q %}{% assign a = params.q - | encode %}A[{{ a }}] B[{{ b }}]',
      'A[a&amp;b] B[a&b]',
    ],
    [
      'hyphen, then plain assign',
      '{%- assign b = params.q -%}{% assign a = params.q %}A[{{ a }}] B[{{ b }}]',
      '{% assign b = params.q %}{% assign a = params.q  | encode %}A[{{ a }}] B[{{ b }}]',
      'A[a&amp;b] B[a&b]',
    ],
    [
      'hyphen assign, a bar, hyphen filtered assign',
      "{%- assign t = 'x' -%}[m | n] {%- assign a = params.q | strip -%}A[{{ a }}]",
      "{% assign t = 'x' %}[m | n]{% assign a = params.q | strip %}A[{{ a }}]",
      '[m | n]A[a&b]',
    ],
    ['no spaces', '{%assign a = params.q%}A[{{ a }}]', '{%assign a = params.q | encode %}A[{{ a }}]', 'A[a&amp;b]'],
    [
      'many spaces',
      '{%  assign  a  =  params.q  %}A[{{ a }}]',
      '{%  assign  a  =  params.q   | encode %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'no spaces round =',
      '{% assign a=params.q %}A[{{ a }}]',
      '{% assign a=params.q  | encode %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    ['control', '{% assign a = params.q %}A[{{ a }}]', '{% assign a = params.q  | encode %}A[{{ a }}]', 'A[a&amp;b]'],
  ],
  'one hyphen at a time': [
    [
      'literal assign, then left hyphen',
      "{% assign t = 'x' %}{%- assign a = params.q %}A[{{ a }}]",
      "{% assign t = 'x' %}{% assign a = params.q  | encode %}A[{{ a }}]",
      'A[a&amp;b]',
    ],
    [
      'literal assign, then left hyphen, filter',
      "{% assign t = 'x' %}{%- assign a = params.q | strip %}A[{{ a }}]",
      "{% assign t = 'x' %}{% assign a = params.q  | encode | strip %}A[{{ a }}]",
      'A[a&amp;b]',
    ],
    [
      'left hyphen, then literal assign',
      "{%- assign a = params.q %}{% assign t = 'x' %}A[{{ a }}]",
      "{% assign a = params.q %}{% assign t = 'x' %}A[{{ a }}]",
      'A[a&b]',
    ],
    [
      'left hyphen on the line after',
      "{% assign t = 'x' %}\n{%- assign a = params.q %}A[{{ a }}]",
      "{% assign t = 'x' %}\n{% assign a = params.q %}A[{{ a }}]",
      '\nA[a&b]',
    ],
    [
      'right hyphen, filter',
      '{% assign a = params.q | strip -%}A[{{ a }}]',
      '{% assign a = params.q  | encode | strip %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    ['output left hyphen', 'P[{{- params.q }}]', 'P[{{ params.q }}]', 'P[a&b]'],
    ['output right hyphen', 'P[{{ params.q -}}]', 'P[{{ params.q - | encode }}]', 'P[a&amp;b]'],
    ['output right hyphen, filter', 'P[{{ params.q | strip -}}]', 'P[{{ params.q  | encode | strip }}]', 'P[a&amp;b]'],
    ['output no spaces', 'P[{{params.q}}]', 'P[{{params.q | encode }}]', 'P[a&amp;b]'],
  ],
  'hyphens of an output': [
    ['hyphen output', 'P[{{- params.q -}}]', 'P[{{ params.q }}]', 'P[a&b]'],
    ['hyphen output with filter', 'P[{{- params.q | strip -}}]', 'P[{{ params.q | strip }}]', 'P[a&b]'],
    ['control', 'P[{{ params.q }}]', 'P[{{ params.q  | encode }}]', 'P[a&amp;b]'],
  ],
  'a whole object': [
    ['params', '{% assign r = params %}R[{{ r.q }}]', '{% assign r = params %}R[{{ r.q  | encode }}]', 'R[a&amp;b]'],
    [
      'params, then a param',
      '{% assign r = params %}{% assign a = params.q %}A[{{ a }}] R[{{ r.q }}]',
      '{% assign r = params %}{% assign a = params.q  | encode %}A[{{ a }}] R[{{ r.q  | encode }}]',
      'A[a&amp;b] R[a&amp;b]',
    ],
    [
      'a param, then params',
      '{% assign a = params.q %}{% assign r = params %}A[{{ a }}] R[{{ r.q }}]',
      '{% assign a = params.q  | encode %}{% assign r = params %}A[{{ a }}] R[{{ r.q }}]',
      'A[a&amp;b] R[a&b]',
    ],
    [
      'request',
      '{% assign r = request %}R[{{ r.params.q }}]',
      '{% assign r = request %}R[{{ r.params.q  | encode }}]',
      'R[a&amp;b]',
    ],
    [
      'a param, then request',
      '{% assign a = request.params.q %}{% assign r = request %}A[{{ a }}] R[{{ r.params.q }}]',
      '{% assign a = request.params.q  | encode %}{% assign r = request %}A[{{ a }}] R[{{ r.params.q }}]',
      'A[a&amp;b] R[a&b]',
    ],
    [
      'request.params',
      '{% assign r = request.params %}R[{{ r.q }}]',
      '{% assign r = request.params  | encode %}R[{{ r.q }}]',
      'R[a&b]',
    ],
    [
      'a param, then request.params',
      '{% assign a = request.params.q %}{% assign r = request.params %}A[{{ a }}] R[{{ r.q }}]',
      '{% assign a = request.params.q %}{% assign r = request.params  | encode %}A[{{ a }}] R[{{ r.q }}]',
      'A[a&b] R[a&b]',
    ],
    [
      'user | has_role',
      "{% assign h = user | has_role: 'Authenticated Users' %}H[{{ h }}]",
      "{% assign h = user | has_role: 'Authenticated Users' %}H[{{ h }}]",
      'H[true]',
    ],
    [
      'output user | has_role',
      "H[{{ user | has_role: 'Authenticated Users' }}]",
      "H[{{ user | has_role: 'Authenticated Users' }}]",
      'H[true]',
    ],
    [
      'if user',
      "{% assign u = user %}U[{% if u %}yes{% else %}no{% endif %}] R[{% if u.roles contains 'Authenticated Users' %}yes{% else %}no{% endif %}]",
      "{% assign u = user %}U[{% if u %}yes{% else %}no{% endif %}] R[{% if u.roles contains 'Authenticated Users' %}yes{% else %}no{% endif %}]",
      'U[yes] R[yes]',
    ],
    [
      'params | default',
      "{% assign r = params | default: 'none' %}R[{{ r.q }}]",
      "{% assign r = params | default: 'none' %}R[{{ r.q }}]",
      'R[a&b]',
    ],
    [
      'control',
      '{% assign a = params.q %}{% assign b = params.q %}A[{{ a }}] B[{{ b }}]',
      '{% assign a = params.q %}{% assign b = params.q  | encode %}A[{{ a }}] B[{{ b }}]',
      'A[a&b] B[a&amp;b]',
    ],
  ],
  'the outputs of a variable that holds a whole object': [
    [
      'params',
      "{% assign r = params %}R[{{ r.q }}] S[{{ r.w | strip }}] E[{{ r.q | escape }}] I[{{ r['q'] }}]",
      "{% assign r = params %}R[{{ r.q  | encode }}] S[{{ r.w  | encode | strip }}] E[{{ r.q | escape }}] I[{{ r['q'] }}]",
      'R[a&amp;b] S[c&amp;d] E[a&amp;b] I[a&b]',
    ],
    [
      'params, output on the next line',
      '{% assign r = params %}\nR[{{ r.q }}]',
      '{% assign r = params %}\nR[{{ r.q  | encode }}]',
      '\nR[a&amp;b]',
    ],
    [
      'request',
      "{% assign r = request %}R[{{ r.params.q }}] P[{{ r.params['w'] }}]",
      "{% assign r = request %}R[{{ r.params.q  | encode }}] P[{{ r.params['w']  | encode }}]",
      'R[a&amp;b] P[c&amp;d]',
    ],
    [
      'user',
      '{% assign r = user %}R[{{ r.fullname }}] E[{{ r.fullname | escape }}]',
      '{% assign r = user %}R[{{ r.fullname  | encode }}] E[{{ r.fullname | escape }}]',
      'R[Ana Lind] E[Ana Lind]',
    ],
    [
      'output before',
      'R[{{ r.q }}] {% assign r = params %}S[{{ r.q }}]',
      'R[{{ r.q  | encode }}] {% assign r = params %}S[{{ r.q  | encode }}]',
      'R[] S[a&amp;b]',
    ],
    [
      'params, then request',
      '{% assign r = params %}{% assign s = request %}R[{{ r.q }}] S[{{ s.params.q }}]',
      '{% assign r = params %}{% assign s = request %}R[{{ r.q  | encode }}] S[{{ s.params.q }}]',
      'R[a&amp;b] S[a&b]',
    ],
    [
      'params twice',
      '{% assign r = params %}{% assign s = params %}R[{{ r.q }}] S[{{ s.q }}]',
      '{% assign r = params %}{% assign s = params %}R[{{ r.q }}] S[{{ s.q }}]',
      'R[a&b] S[a&b]',
    ],
    [
      'literal, then params',
      "{% assign t = 'x' %}{% assign r = params %}T[{{ t }}] R[{{ r.q }}]",
      "{% assign t = 'x' %}{% assign r = params %}T[{{ t }}] R[{{ r.q }}]",
      'T[x] R[a&b]',
    ],
    [
      'params, then literal',
      "{% assign r = params %}{% assign t = 'x' %}T[{{ t }}] R[{{ r.q }}]",
      "{% assign r = params %}{% assign t = 'x' %}T[{{ t }}] R[{{ r.q  | encode }}]",
      'T[x] R[a&amp;b]',
    ],
    [
      'params, then a param of it',
      '{% assign r = params %}{% assign a = r.q %}A[{{ a }}] R[{{ r.q }}]',
      '{% assign r = params %}{% assign a = r.q %}A[{{ a }}] R[{{ r.q  | encode }}]',
      'A[a&b] R[a&amp;b]',
    ],
    [
      'params, in a condition and an argument',
      "{% assign r = params %}I[{% if r.q == 'a&b' %}yes{% else %}no{% endif %}] F[{{ 'x' | append: r.q }}]",
      "{% assign r = params %}I[{% if r.q == 'a&b' %}yes{% else %}no{% endif %}] F[{{ 'x' | append: r.q }}]",
      'I[yes] F[xa&b]',
    ],
    [
      'longer name',
      '{% assign r = params %}{% assign rx = params.w %}R[{{ r.q }}] X[{{ rx }}]',
      '{% assign r = params %}{% assign rx = params.w  | encode %}R[{{ r.q  | encode }}] X[{{ rx }}]',
      'R[a&amp;b] X[c&amp;d]',
    ],
    ['hyphens', '{%- assign r = params -%}R[{{ r.q }}]', '{% assign r = params %}R[{{ r.q }}]', 'R[a&b]'],
    ['no spaces', '{%assign r=params%}R[{{r.q}}]', '{%assign r=params%}R[{{r.q | encode }}]', 'R[a&amp;b]'],
    [
      'a param on the line before',
      '{% assign a = params.q %}\n{% assign r = params %}A[{{ a }}] R[{{ r.q }}]',
      '{% assign a = params.q  | encode %}\n{% assign r = params %}A[{{ a }}] R[{{ r.q  | encode }}]',
      '\nA[a&amp;b] R[a&amp;b]',
    ],
    [
      'params, alias printed on two lines',
      '{% assign r = params %}R[{{ r.q }}]\n{% assign b = params.w %}S[{{ r.q }}] B[{{ b }}]',
      '{% assign r = params %}R[{{ r.q  | encode }}]\n{% assign b = params.w  | encode %}S[{{ r.q  | encode }}] B[{{ b }}]',
      'R[a&amp;b]\nS[a&amp;b] B[c&amp;d]',
    ],
  ],
  'comment, literal and raw blocks': [
    [
      'comment after',
      '{% assign a = params.q %}{% comment %}{% assign z = params.q %}{% endcomment %}A[{{ a }}]',
      '{% assign a = params.q %}{% comment %}{% assign z = params.q  | encode %}{% endcomment %}A[{{ a }}]',
      'A[a&b]',
    ],
    [
      'literal after',
      '{% assign a = params.q %}{% literal %}{% assign z = params.q %}{% endliteral %}A[{{ a }}]',
      '{% assign a = params.q %}{% literal %}{% assign z = params.q  | encode %}{% endliteral %}A[{{ a }}]',
      '{% assign z = params.q  | encode %}A[a&b]',
    ],
    [
      'control raw after',
      '{% assign a = params.q %}{% raw %}{% assign z = params.q %}{% endraw %}A[{{ a }}]',
      null,
      '{% assign z = params.q  | encode %}A[a&b]',
    ],
    [
      'control nothing after',
      '{% assign a = params.q %}A[{{ a }}]',
      '{% assign a = params.q  | encode %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'comment before',
      '{% comment %}{% assign z = params.q %}{% endcomment %}{% assign a = params.q %}A[{{ a }}]',
      '{% comment %}{% assign z = params.q %}{% endcomment %}{% assign a = params.q  | encode %}A[{{ a }}]',
      'A[a&amp;b]',
    ],
    [
      'comment, a bar, filtered assign',
      "{% comment %}{% assign z = 'x' %}{% endcomment %}[m | n] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% comment %}{% assign z = 'x' %}{% endcomment %}[m  | encode | n] {% assign a = params.q | strip %}A[{{ a }}]",
      '[m  | encode | n] A[a&b]',
    ],
    [
      'literal, a bar, filtered assign',
      "{% literal %}{% assign z = 'x' %}{% endliteral %}[m | n] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% literal %}{% assign z = 'x' %}{% endliteral %}[m  | encode | n] {% assign a = params.q | strip %}A[{{ a }}]",
      "{% assign z = 'x' %}[m  | encode | n] A[a&b]",
    ],
    [
      'output in literal',
      'L[{% literal %}{{ params.q }}{% endliteral %}]',
      'L[{% literal %}{{ params.q  | encode }}{% endliteral %}]',
      'L[{{ params.q  | encode }}]',
    ],
    ['output in raw', 'L[{% raw %}{{ params.q }}{% endraw %}]', null, 'L[{{ params.q  | encode }}]'],
    [
      'output in comment',
      'L[{% comment %}{{ params.q }}{% endcomment %}]',
      'L[{% comment %}{{ params.q  | encode }}{% endcomment %}]',
      'L[]',
    ],
  ],
  'brackets behind the name of an object': [
    ["params['q']", "P[{{ params['q'] }}]", "P[{{ params['q']  | encode }}]", 'P[a&amp;b]'],
    ["request.params['q']", "P[{{ request.params['q'] }}]", "P[{{ request.params['q']  | encode }}]", 'P[a&amp;b]'],
    ['params["q"]', 'P[{{ params["q"] }}]', 'P[{{ params["q"]  | encode }}]', 'P[a&amp;b]'],
    ['request["params"].q', "P[{{ request['params'].q }}]", "P[{{ request['params'].q }}]", 'P[a&b]'],
    ["user['fullname']", "P[{{ user['fullname'] }}]", "P[{{ user['fullname'] }}]", 'P[Ana Lind]'],
    ["params['q'] | strip", "P[{{ params['q'] | strip }}]", "P[{{ params['q']  | encode | strip }}]", 'P[a&amp;b]'],
    [
      "request.params['q'] | strip",
      "P[{{ request.params['q'] | strip }}]",
      "P[{{ request.params['q']  | encode | strip }}]",
      'P[a&amp;b]',
    ],
    ["params['q'] | escape", "P[{{ params['q'] | escape }}]", "P[{{ params['q'] | escape }}]", 'P[a&amp;b]'],
    [
      'params[k]',
      "{% assign k = 'q' %}P[{{ params[k] }}]",
      "{% assign k = 'q' %}P[{{ params[k]  | encode }}]",
      'P[a&amp;b]',
    ],
    [
      "assign params['q']",
      "{% assign a = params['q'] %}A[{{ a }}]",
      "{% assign a = params['q'] %}A[{{ a }}]",
      'A[a&b]',
    ],
    [
      "assign request.params['q']",
      "{% assign a = request.params['q'] %}A[{{ a }}]",
      "{% assign a = request.params['q']  | encode %}A[{{ a }}]",
      'A[a&amp;b]',
    ],
    [
      'assign params["q"]',
      '{% assign a = params["q"] %}A[{{ a }}]',
      '{% assign a = params["q"] %}A[{{ a }}]',
      'A[a&b]',
    ],
    [
      "assign user['fullname']",
      "{% assign a = user['fullname'] %}A[{{ a }}]",
      "{% assign a = user['fullname'] %}A[{{ a }}]",
      'A[Ana Lind]',
    ],
    [
      "assign params['q'] | strip",
      "{% assign a = params['q'] | strip %}A[{{ a }}]",
      "{% assign a = params['q'] | strip %}A[{{ a }}]",
      'A[a&b]',
    ],
    [
      "assign request.params['q'] | strip",
      "{% assign a = request.params['q'] | strip %}A[{{ a }}]",
      "{% assign a = request.params['q']  | encode | strip %}A[{{ a }}]",
      'A[a&amp;b]',
    ],
    [
      "assign params.w, then params['q']",
      "{% assign b = params.w %}{% assign a = params['q'] %}A[{{ a }}] B[{{ b }}]",
      "{% assign b = params.w  | encode %}{% assign a = params['q'] %}A[{{ a }}] B[{{ b }}]",
      'A[a&b] B[c&amp;d]',
    ],
    [
      "assign params['q'], then params.w",
      "{% assign a = params['q'] %}{% assign b = params.w %}A[{{ a }}] B[{{ b }}]",
      "{% assign a = params['q'] %}{% assign b = params.w  | encode %}A[{{ a }}] B[{{ b }}]",
      'A[a&b] B[c&amp;d]',
    ],
    [
      'alias of params',
      "{% assign r = params %}I[{{ r['q'] }}] D[{{ r.q }}]",
      "{% assign r = params %}I[{{ r['q'] }}] D[{{ r.q  | encode }}]",
      'I[a&b] D[a&amp;b]',
    ],
    [
      'alias of request',
      "{% assign r = request %}I[{{ r['params'].q }}] J[{{ r.params['q'] }}] D[{{ r.params.q }}]",
      "{% assign r = request %}I[{{ r['params'].q }}] J[{{ r.params['q']  | encode }}] D[{{ r.params.q  | encode }}]",
      'I[a&b] J[a&amp;b] D[a&amp;b]',
    ],
    [
      'alias of request.params',
      "{% assign r = request.params %}I[{{ r['q'] }}] D[{{ r.q }}]",
      "{% assign r = request.params  | encode %}I[{{ r['q'] }}] D[{{ r.q }}]",
      'I[a&b] D[a&b]',
    ],
  ],
  'the name of an object in another case': [
    ['Params', 'P[{{ Params.q }}]', 'P[{{ Params.q }}]', 'P[a&b]'],
    ['REQUEST.PARAMS', 'P[{{ REQUEST.PARAMS.q }}]', 'P[{{ REQUEST.PARAMS.q }}]', 'P[a&b]'],
    [
      'User',
      'U[{{ User.fullname }}{{ USER.fullname }}]',
      'U[{{ User.fullname }}{{ USER.fullname }}]',
      'U[Ana LindAna Lind]',
    ],
    ['assign of Params', '{% assign a = Params.q %}A[{{ a }}]', '{% assign a = Params.q %}A[{{ a }}]', 'A[a&b]'],
    [
      'a variable that holds Params',
      '{% assign r = Params %}R[{{ r.q }}]',
      '{% assign r = Params %}R[{{ r.q }}]',
      'R[a&b]',
    ],
    [
      'the member in another case',
      'P[{{ params.Q }}] R[{{ request.Params.q }}]',
      'P[{{ params.Q  | encode }}] R[{{ request.Params.q  | encode }}]',
      'P[a&amp;b] R[a&amp;b]',
    ],
  ],
  'escape in a tag': [
    ['without a space', 'P[{{ params.q |escape }}]', 'P[{{ params.q |escape }}]', 'P[a&amp;b]'],
    [
      'more spaces, a second filter',
      'P[{{ params.q | strip |   escape   }}]',
      'P[{{ params.q | strip |   escape   }}]',
      'P[a&amp;b]',
    ],
    ['a longer filter name', 'P[{{ params.q | escapex }}]', 'P[{{ params.q | escapex }}]', 'P[a&b]'],
    [
      'in a quoted text',
      "P[{{ params.q | append: '| escape' }}]",
      "P[{{ params.q | append: '| escape' }}]",
      'P[a&b| escape]',
    ],
    [
      'in a quoted text of an assign',
      "{% assign a = params.q | append: '| escape' %}A[{{ a }}]",
      "{% assign a = params.q | append: '| escape' %}A[{{ a }}]",
      'A[a&b| escape]',
    ],
    [
      'a pipe behind it',
      "P[{{ params.q | append: 'escape |' }}]",
      "P[{{ params.q  | encode | append: 'escape |' }}]",
      'P[a&amp;bescape |]',
    ],
    [
      'a quoted text without a pipe',
      "P[{{ params.q | default: 'escape' }}]",
      "P[{{ params.q  | encode | default: 'escape' }}]",
      'P[a&amp;b]',
    ],
    [
      'another case',
      'P[{{ params.q | Escape }}] Q[{{ params.q | ESCAPE }}]',
      'P[{{ params.q  | encode | Escape }}] Q[{{ params.q  | encode | ESCAPE }}]',
      'P[a&amp;b] Q[a&amp;b]',
    ],
    ['h', 'P[{{ params.q | h }}]', 'P[{{ params.q  | encode | h }}]', 'P[a&amp;amp;b]'],
    ['url_escape', 'P[{{ params.q | url_escape }}]', 'P[{{ params.q  | encode | url_escape }}]', 'P[a%26amp%3Bb]'],
    ['behind the output', 'P[{{ params.q }} | escape]', 'P[{{ params.q  | encode }} | escape]', 'P[a&amp;b | escape]'],
  ],
  'brackets in an assign': [
    [
      'a variable as the name',
      "{% assign k = 'q' %}{% assign a = params[k] %}A[{{ a }}]",
      "{% assign k = 'q' %}{% assign a = params[k] %}A[{{ a }}]",
      'A[a&b]',
    ],
    [
      'params in brackets',
      "{% assign a = request['params'].q %}A[{{ a }}]",
      "{% assign a = request['params'].q %}A[{{ a }}]",
      'A[a&b]',
    ],
    [
      'both in brackets',
      "{% assign a = request['params']['q'] %}A[{{ a }}]",
      "{% assign a = request['params']['q'] %}A[{{ a }}]",
      'A[a&b]',
    ],
  ],
  'assigns of two objects with a filter on one line': [
    [
      'params, then request',
      '{% assign a = params.q | upcase %}{% assign b = request.params.w | upcase %}A[{{ a }}] B[{{ b }}]',
      '{% assign a = params.q  | encode  | encode | upcase %}{% assign b = request.params.w | upcase %}A[{{ a }}] B[{{ b }}]',
      'A[A&AMP;AMP;B] B[C&D]',
    ],
    [
      'one plain, one with a filter',
      '{% assign a = params.q %}{% assign b = request.params.w | upcase %}A[{{ a }}] B[{{ b }}]',
      '{% assign a = params.q  | encode %}{% assign b = request.params.w  | encode | upcase %}A[{{ a }}] B[{{ b }}]',
      'A[a&amp;b] B[C&AMP;D]',
    ],
  ],
};

/** A raw block around each line, as the lines were recorded. */
const shown = (source) => source.replaceAll(/^.*$/gm, '{% raw %}$&{% endraw %}');
for (const [group, lines] of Object.entries(GROUPS))
  test(`${group}: each line is rewritten and prints as recorded`, async () => {
    for (const [name, source, written, printed] of lines) {
      if (written !== null) assert.equal(await render(shown(source)), written, `${name}: ${source}`);
      assert.equal(await render(source), printed, `${name}: ${source}`);
    }
  });

test('escape_once turns the encoding off and hands the text on', async () => {
  const source = 'P[{{ params.q | escape_once }}]';
  assert.equal(await render(shown(source)), source);
  assert.equal(await render(source, { liquidEscapeOnce: 'passthrough' }), 'P[a&b]');
});

test('the site writes its filters into a substitution block twice', async () => {
  const block = (body) => `{% substitution %}${body}{% endsubstitution %}`;
  for (const [source, printed] of [
    [block('{% raw %}{{ params.q }}{% endraw %}'), '{{ params.q   | encode | encode }}'],
    [block('P[{{ params.q }}]'), 'P[a&amp;amp;b]'],
    [block('{% assign a = params.q | upcase %}A[{{ a }}]'), 'A[A&AMP;AMP;B]'],
    [block('P[{{ params.q | escape }}]'), 'P[a&amp;b]'],
    [block("{% assign k = 'q' %}{% assign a = params[k] %}A[{{ a }}]"), 'A[a&b]'],
    [`{% assign a = params.q %}${block('A[{{ a }}]')}`, 'A[]'],
  ])
    assert.equal(await render(source), printed, source);
});

const OWN = '{% assign b = params.q %}{% assign c = params.q %}B[{{ b }}] C[{{ c }}] D[{{ params.q }}]';
const OWN_TEXT = 'B[a&b] C[a&amp;b] D[a&amp;b]';
const HERE = '{% assign a = params.q %}A[{{ a }}] ';
const editable = (language) =>
  `<div class="xrm-editable-html&#32;xrm-attribute"${language}><div class="xrm-attribute-value">${OWN_TEXT}</div></div>`;
const PARTS = [
  [`${HERE}Z[{{ page.adx_copy }}]`, `A[a&amp;b] Z[${OWN}]`],
  [`${HERE}Z[{{ page.adx_copy | liquid }}]`, `A[a&amp;b] Z[${OWN_TEXT}]`],
  [
    `${HERE}Z[{% editable page 'adx_copy' type: 'html', escape: false, liquid: true %}]`,
    `A[a&amp;b] Z[${editable('')}]`,
  ],
  [`${HERE}Z[{{ snippets['x snip'] }}]`, `A[a&amp;b] Z[${OWN_TEXT}]`],
  [`${HERE}Z[{{ snippets['x snip'] | liquid }}]`, `A[a&amp;b] Z[${OWN_TEXT}]`],
  [
    `${HERE}Z[{% editable snippets 'x snip' type: 'html', liquid: true %}]`,
    `A[a&amp;b] Z[${editable(' data-languageContext="English"')}]`,
  ],
  [`Z[{{ snippets['x snip'] | liquid }}] ${HERE}`, `Z[${OWN_TEXT}] A[a&amp;b] `],
  [`${HERE}Z[{% include 'x_own' %}]`, `A[a&amp;b] Z[${OWN_TEXT}]`],
];

test('a page copy, a snippet and an included template each count their own assigns', async (t) => {
  const closers = [];
  t.after(() => drainFixture(closers));
  const files = monitorPortal({
    name: 'Parts',
    source: PARTS.map(([source]) => source).join('\n'),
    extra: {
      'websitelanguage.yml': '- adx_websitelanguageid: lang-en\n  adx_name: English',
      'Own.webtemplate.yml': 'adx_webtemplateid: own\nadx_name: x_own',
      'Own.webtemplate.source.html': OWN,
      'contentsnippet.yml': `- adx_contentsnippetid: snip\n  adx_name: x snip\n  adx_contentsnippetlanguageid: lang-en\n  adx_value: "${OWN}"`,
    },
  });
  files['Main.pagetemplate.yml'] += '\nadx_usewebsiteheaderandfooter: false';
  files['Home.webpage.yml'] += `\nadx_copy: "${OWN}"`;
  const { sim } = await startMonitorRuntime(closers, { prefix: 'liquid-lines-', files, state: monitorState() });
  const response = await fetch(`${sim.url}/?q=a%26b&w=c%26d`);
  assert.deepEqual(
    (await response.text()).replace(/\r\n$/, '').split('\n'),
    PARTS.map(([, printed]) => printed),
  );
});
