// @test-kind observation: request paths of the direct Dataverse Web API over loopback HTTP, checked against live answers recorded on 2026-12-17 (dec17 runs open39 key.*, raw.*, set.*, after.*, OPTIONS.*, HEAD.*, anonymous.* and open40 path.*; steps cited per test); invented schema, not replay cases
// What the servers in front of the service refuse in a path (dataverse-request-path.mjs refusedPath), how the service reads the
// segments that remain (servicePath) and why it cannot read some of them (pathProblem through unreadPath in dataverse-api.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { WIDGET, fault, keyRulesApi } from './support/dataverse-key-rules.mjs';

const SYNTAX = [400, '0x80060888', 'Bad Request - Error in query syntax.'];
const notFound = (segment, period = '.') => [
  404,
  '0x80060888',
  `Resource not found for the segment '${segment}'${period}`,
];
const lastSegment = (name, status) => [
  status,
  '0x80060888',
  `The request URI is not valid. The segment '${name}' must be the last segment in the URI because it is one of the following: $ref, $batch, $count, $value, $metadata, a named media resource, an action, a noncomposable function, an action import, a noncomposable function import, an operation with void return type, or an operation import with void return type.`,
];
// The page the operating system's HTTP listener writes (live open39 key.c0).
const LISTENER_PAGE = [
  '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN""http://www.w3.org/TR/html4/strict.dtd">',
  '<HTML><HEAD><TITLE>Bad Request</TITLE>',
  '<META HTTP-EQUIV="Content-Type" Content="text/html; charset=us-ascii"></HEAD>',
  '<BODY><h2>Bad Request - Invalid URL</h2>',
  '<hr><p>HTTP Error 400. The request URL is invalid.</p>',
  '</BODY></HTML>',
  '',
].join('\r\n');

// The three refusals in front of the service, with the headers each one writes.
function listener(answer, label, head) {
  assert.equal(answer.status, 400, label);
  assert.equal(answer.headers['content-type'], 'text/html; charset=us-ascii', label);
  // The listener knows no service: neither its request id nor its transport policy.
  assert.equal(answer.headers['x-ms-service-request-id'], undefined, label);
  assert.equal(answer.headers['strict-transport-security'], undefined, label);
  assert.equal(answer.text, head ? '' : LISTENER_PAGE, label);
}
function webServer(answer, label, head) {
  assert.equal(answer.status, 404, label);
  assert.equal(answer.headers['content-type'], 'text/html', label);
  assert.equal(answer.headers['x-ms-service-request-id'], '', label);
  assert.equal(answer.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains', label);
  assert.equal(answer.headers['cache-control'], undefined, label);
  if (head) return assert.equal(answer.text, '', label);
  assert.match(answer.text, /^<!DOCTYPE html PUBLIC "-\/\/W3C\/\/DTD XHTML 1\.0 Strict\/\/EN"/, label);
  assert.match(answer.text, /<title>404 - File or directory not found\.<\/title>\r\n/, label);
  assert.match(
    answer.text,
    /<h3>The resource you are looking for might have been removed, had its name changed, or is temporarily unavailable\.<\/h3>/,
    label,
  );
}
function runtime(answer, label, head) {
  assert.equal(answer.status, 400, label);
  assert.equal(answer.headers['content-type'], 'text/html; charset=utf-8', label);
  assert.equal(answer.headers['cache-control'], 'private', label);
  assert.equal(answer.headers['x-ms-service-request-id'], '', label);
  assert.equal(answer.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains', label);
  if (head) return assert.equal(answer.text, '', label);
  assert.match(answer.text, /^<!DOCTYPE html>\r\n<html>\r\n {4}<head>\r\n {8}<title>Runtime Error<\/title>/, label);
  assert.match(answer.text, /Server Error in '\/' Application\./, label);
}

// Checks an answer against the refusal a case names, through the declared helpers so that their assertions show at the call.
function refusedBy(refusal, answer, label, head) {
  if (refusal === listener) return listener(answer, label, head);
  if (refusal === webServer) return webServer(answer, label, head);
  if (refusal === runtime) return runtime(answer, label, head);
  assert.fail(`${label}: not one of the refusals in front of the service`);
}

test('a path the servers in front of the service refuse never reaches it', async (t) => {
  const { send } = await keyRulesApi(t);
  // [recorded step, path, refusal]
  const cases = [
    ['open39 key.c9', "widgets(code='a%09b')", listener],
    ['open39 key.c31', "widgets(code='a%1fb')", listener],
    ['open39 key.c127', "widgets(code='a%7Fb')", listener],
    ['open39 set.c9', 'wid%09gets', listener],
    ['open39 after.c127', 'widgets%7F', listener],
    ['open39 raw.plus', "widgets(code='a+b')", webServer],
    ['open39 key.c43', "widgets(code='a%2Bb')", webServer],
    ['open39 key.double41', "widgets(code='a%2541b')", webServer],
    ['open39 key.double25', "widgets(code='a%2525b')", webServer],
    ['open39 set.c43', 'wid%2Bgets', webServer],
    ['open39 after.double41', 'widgets%2541', webServer],
    ['open39 raw.amp', "widgets(code='a&b')", runtime],
    ['open39 key.c38', "widgets(code='a%26b')", runtime],
    ['open39 after.c63', 'widgets%3F', runtime],
    ['open39 after.c38', 'widgets%26', runtime],
  ];
  for (const [step, path, refusal] of cases) refusedBy(refusal, await send('GET', path), `${step} ${path}`);
  // No caller is known there: the same answers without a token, and for OPTIONS and HEAD (live open39 anonymous.*, OPTIONS.*,
  // HEAD.*; HEAD has no body).
  for (const [step, path, refusal] of [
    ['c9', "widgets(code='a%09b')", listener],
    ['c43', "widgets(code='a%2Bb')", webServer],
    ['c38', "widgets(code='a%26b')", runtime],
  ]) {
    refusedBy(refusal, await send('GET', path, { anonymous: true }), `open39 anonymous.${step}`);
    refusedBy(refusal, await send('OPTIONS', path), `open39 OPTIONS.${step}`);
    refusedBy(refusal, await send('OPTIONS', path, { anonymous: true }), `anonymous OPTIONS.${step}`);
    refusedBy(refusal, await send('HEAD', path), `open39 HEAD.${step}`, true);
  }
});

test('an escape the servers read once and leave alone reaches the service', async (t) => {
  const { send } = await keyRulesApi(t);
  const missing = [404, '0x80060891', 'A record with the specified key values does not exist in widget entity'];
  // open39 key.c37, key.c32, raw.colon, key.nonchar: a single %25, a space or another sign is a key value like any other.
  for (const path of [
    "widgets(code='a%25b')",
    "widgets(code='a%25zz')",
    "widgets(code='a%20b')",
    "widgets(code='a:b')",
    "widgets(code='a%EF%BF%BFb')",
  ])
    assert.deepEqual(fault(await send('GET', path)), missing, path);
});

test('an escaped slash and a backslash part segments; empty segments and trailing spaces count for nothing', async (t) => {
  const { send } = await keyRulesApi(t);
  // open39 key.c47, key.c92, raw.slash, raw.backslash: inside a quoted key the key is cut open.
  for (const path of ["widgets(code='a%2Fb')", "widgets(code='a%5Cb')", "widgets(code='a/b')", "widgets(code='a\\b')"])
    assert.deepEqual(fault(await send('GET', path)), SYNTAX, path);
  // open39 after.c47, after.c92, after.c32 and open40 path.trailing, path.trailing2, path.countTrailing, path.doubleCount,
  // path.whoTrailing, path.whoSpace, path.root, path.rootSpace.
  for (const path of [
    'widgets/?$select=name',
    'widgets//?$select=name',
    'widgets%2F',
    'widgets%5C',
    'widgets%20',
    'widgets%20%20',
    'WhoAmI/',
    'WhoAmI()/',
    'WhoAmI%20',
    '',
    '%20',
  ])
    assert.equal((await send('GET', path)).status, 200, path);
  for (const path of ['widgets/$count/', 'widgets//$count']) {
    const count = await send('GET', path);
    assert.equal(count.status, 200, path);
    assert.equal(count.text, '\ufeff2', path);
  }
  // open40 path.double, path.rowTrailing: below a row too.
  const value = await send('GET', `widgets(${WIDGET(1)})//name`);
  assert.equal(value.status, 200);
  assert.equal(value.json.value, 'w1');
  const row = await send('GET', `widgets(${WIDGET(1)})/?$select=name`);
  assert.equal(row.status, 200);
  assert.equal(row.json.name, 'w1');
  // open40 path.spaceKey, path.spaceCount, path.spaceBefore, path.spaceIn: a space inside the path stays.
  assert.deepEqual(fault(await send('GET', `widgets%20(${WIDGET(1)})`)), notFound('widgets '));
  assert.deepEqual(fault(await send('GET', 'widgets%20/$count')), notFound('widgets '));
  assert.deepEqual(fault(await send('GET', '%20widgets?$top=1')), notFound(' widgets'));
  assert.deepEqual(fault(await send('GET', `widgets(${WIDGET(1)})%20/name`)), SYNTAX);
});

test('the segments the service cannot read, in its words', async (t) => {
  const { send } = await keyRulesApi(t);
  const row = `widgets(${WIDGET(1)})`;
  const collection = (name) => [
    400,
    '0x80060888',
    `The request URI is not valid. Since the segment '${name}' refers to a collection, this must be the last segment in the request URI or it must be followed by an function or action that can be bound to it otherwise all intermediate segments must refer to a single resource.`,
  ];
  // [recorded step, path, [status, code, message]]
  const cases = [
    ['open40 path.unknown', 'nope', notFound('nope')],
    ['open40 path.unknownDash', 'no-pe', notFound('no-pe')],
    ['open40 path.unknownDot', 'no.pe', notFound('no.pe')],
    ['open40 path.unknownDollar', '$nope', notFound('$nope')],
    ['open40 path.unknownDigit', '1nope', notFound('1nope')],
    ['open40 path.unknownKey', `no-pe(${WIDGET(1)})`, notFound('no-pe')],
    ['open40 path.unknownCall', 'no-pe()', notFound('no-pe')],
    ['open40 path.unknownWordThree', 'nope/x/y', notFound('nope')],
    ['open40 path.closeOnly', 'widgets)', notFound('widgets)')],
    ['open39 after.c42', 'widgets%2A', notFound('widgets*')],
    ['open39 after.c37', 'widgets%25', notFound('widgets%')],
    ['open40 path.metadataMore', '$metadata/widgets', lastSegment('$metadata', 404)],
    ['open40 path.whoSegment', 'WhoAmI/UserId', lastSegment('WhoAmI', 400)],
    ['open40 path.whoSegment2', 'WhoAmI()/UserId', lastSegment('WhoAmI', 400)],
    ['open40 path.knownTwo', 'widgets/name', SYNTAX],
    ['open40 path.knownTwoDash', 'widgets/no-pe', SYNTAX],
    ['open40 path.knownThree', 'widgets/name/x', SYNTAX],
    ['open40 path.knownNav', 'widgets/widget_parts', SYNTAX],
    ['open40 path.knownValue', 'widgets/$value', [400, '0x80060888', '$value cannot be applied to a collection.']],
    ['open40 path.knownMetadata', 'widgets/$metadata', collection('widgets')],
    ['open40 path.knownNope', 'widgets/$nope', collection('widgets')],
    ['open40 path.columnDash', `${row}/no-pe`, notFound('no-pe', '')],
    ['open40 path.columnDot', `${row}/no.pe`, notFound('no.pe', '')],
    ['open40 path.columnDollar', `${row}/$nope`, notFound('$nope', '')],
    [
      'open40 path.unknownMore',
      `${row}/nope/x`,
      [400, '0x80060888', "The URI segment 'x' is invalid after the segment 'nope'."],
    ],
    [
      'open40 path.unknownMore3',
      `${row}/nope/x/y`,
      [400, '0x80060888', "The URI segment 'x' is invalid after the segment 'nope'."],
    ],
    [
      'open40 path.dashValue',
      `${row}/no-pe/$value`,
      [400, '0x80060888', "The URI segment '$value' is invalid after the segment 'no-pe'."],
    ],
    [
      'open40 path.columnMore',
      `${row}/name/x`,
      [
        404,
        '0x80060888',
        "The segment 'x' in the request URI is not valid. The segment 'name' refers to a primitive property, function, or service operation, so the only supported value from the next segment is '$value'.",
      ],
    ],
    ['open40 path.twoKeys', `${row}(${WIDGET(1)})`, SYNTAX],
    ['open40 path.afterKey', `${row}x`, SYNTAX],
    ['open40 path.openQuote', "widgets(code='a", SYNTAX],
    ['open40 path.openCall', 'WhoAmI(', SYNTAX],
    ['open38 id.braces', `widgets(%7B${WIDGET(1)}%7D)`, SYNTAX],
    ['open38 form.alias', "widgets(@k)?@k='c-1'", SYNTAX],
  ];
  for (const [step, path, expected] of cases)
    assert.deepEqual(fault(await send('GET', path)), expected, `${step} ${path}`);
  // open38 id.braces, form.alias were PATCH requests.
  for (const path of [`widgets(%7B${WIDGET(1)}%7D)`, "widgets(@k)?@k='c-1'"])
    assert.deepEqual(fault(await send('PATCH', path, { body: { name: 'never written' } })), SYNTAX, `PATCH ${path}`);
  // open40 path.word.post: the verb does not matter.
  assert.deepEqual(fault(await send('POST', 'no-pe', { body: {} })), notFound('no-pe'));
  // open40 path.knownRef, *.get.ref: a $ref below a set or a row is not implemented, by key or by alternate key.
  for (const path of ['widgets/$ref', `${row}/$ref`, "widgets(code='c-1')/$ref"]) {
    const answer = await send('GET', path);
    assert.equal(answer.status, 500, path);
    assert.equal(answer.headers['content-type'], 'application/json; charset=utf-8', path);
    assert.equal(answer.json.Message, 'The method or operation is not implemented.', path);
    assert.equal(answer.json.ExceptionType, 'System.NotImplementedException', path);
  }
  // open40 *.get.rowValue: a row has no raw value; Allow names POST twice.
  for (const path of [`${row}/$value`, "widgets(code='c-1')/$value"]) {
    const answer = await send('GET', path);
    assert.deepEqual(fault(answer), [405, '', "The requested resource does not support http method 'GET'."], path);
    assert.equal(answer.headers.allow, 'POST,OPTIONS,GET,HEAD,POST', path);
  }
  // open40 path.emptyKey: empty parentheses name the set.
  const set = await send('GET', 'widgets()?$select=name');
  assert.equal(set.status, 200);
  assert.deepEqual(
    set.json.value.map((item) => item.name),
    ['w1', 'w2'],
  );
});
