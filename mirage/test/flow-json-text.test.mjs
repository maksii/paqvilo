// @test-kind observation: recorded on hosted flows, 2026-12-24, two runs: what json() reads beyond strict JSON, and the reason it gives for a text that it cannot read
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFlowValue } from '../lib/flow-runtime.mjs';

const json = (text) =>
  resolveFlowValue('@json(triggerBody())', { input: text, variables: {}, parameters: {}, results: {}, items: [] });
const failure = (text) => {
  try {
    json(text);
  } catch (error) {
    assert.equal(error.code, 'LocalFlowExpression');
    return error.message;
  }
  return assert.fail(`json() read ${text}`);
};
const reason = (text, why) =>
  `The template language function 'json' parameter is not valid. The provided value '${text}' cannot be parsed: '${why}'. Please see https://aka.ms/logicexpressions#json for usage details.`;

test('json() ignores the text after the first value', () => {
  for (const [text, value] of [
    ['1 2', 1],
    ['{"a":1}x', { a: 1 }],
    ['{"a":1} {', { a: 1 }],
    ['[1]x', [1]],
    ['[1]]', [1]],
    ['{}}', {}],
  ])
    assert.deepEqual(json(text), value, text);
});

test('json() reads names without quotes, single quotes, further commas, comments and further words and numbers', () => {
  for (const [text, value] of [
    ['[1,]', [1]],
    ['{"a":1,}', { a: 1 }],
    ['[,1]', [null, 1]],
    ['{a:1}', { a: 1 }],
    ["{'a':1}", { a: 1 }],
    ['{1:2}', { 1: 2 }],
    ['{"a":1,"a":2}', { a: 2 }],
    ["'abc'", 'abc'],
    ['"a\tb"', 'a\tb'],
    ['undefined', null],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['.5', 0.5],
    ['1.', 1],
    ['01', 1],
    ['0x1F', 31],
    ['-1.5e3', -1500],
    ['', null],
    [' ', null],
    ['\n', null],
    ['//c\n1', 1],
    ['/*c*/{"a":1}', { a: 1 }],
    ['new Date(1)', '1970-01-01T00:00:00.001Z'],
  ])
    assert.deepEqual(json(text), value, JSON.stringify(text));
});

test('json() names what it cannot read and where', () => {
  const start = (char) => `Unexpected character encountered while parsing value: ${char}. Path '', line 0, position 0.`,
    ended = "Unexpected end when reading token. Path ''.";
  for (const [text, why] of [
    ...['{', '[', '[1,', '\t{'].map((text) => [text, ended]),
    ...['}', 'abc', 'True', '+1', '#', '@', '?', 'é', '(1)'].map((text) => [text, start(text[0])]),
    ['\n\n  abc', "Unexpected character encountered while parsing value: a. Path '', line 3, position 2."],
    [']', "JsonToken EndArray is not valid for closing JsonType None. Path '', line 1, position 1."],
    ['{"a":}', "Unexpected character encountered while parsing value: }. Path 'a', line 1, position 5."],
    ['{\n"a": x}', "Unexpected character encountered while parsing value: x. Path 'a', line 2, position 5."],
    ['{"a" 1}', "Invalid character after parsing property name. Expected ':' but got: 1. Path '', line 1, position 5."],
    [
      '{"a":1 "b":2}',
      "After parsing a value an unexpected character was encountered: \". Path 'a', line 1, position 7.",
    ],
    ['[1 2]', "After parsing a value an unexpected character was encountered: 2. Path '[0]', line 1, position 3."],
    ['"abc', "Unterminated string. Expected delimiter: \". Path '', line 1, position 4."],
    ['"', "Unterminated string. Expected delimiter: \". Path '', line 1, position 1."],
    ['{"a', "Unterminated string. Expected delimiter: \". Path '', line 1, position 3."],
    ['{"a":"b', "Unterminated string. Expected delimiter: \". Path 'a', line 1, position 7."],
    ...['tru', 'nul', 't', 'f', 'n'].map((text) => [
      text,
      `Unexpected end when reading JSON. Path '', line 1, position ${text.length}.`,
    ]),
    ['NULL', "Error parsing NaN value. Path '', line 1, position 1."],
    ['[tru]', "Error parsing boolean value. Path '', line 1, position 4."],
    ...['-', '1e', '-a', '12a'].map((text) => [
      text,
      `Input string '${text}' is not a valid number. Path '', line 1, position ${text.length}.`,
    ]),
    ['1_000', "Unexpected character encountered while parsing number: _. Path '', line 1, position 1."],
    ['{,}', "Invalid property identifier character: ,. Path '', line 1, position 1."],
    ['{"a":1,,"b":2}', "Invalid property identifier character: ,. Path 'a', line 1, position 7."],
    [String.raw`"\q"`, String.raw`Bad JSON escape sequence: \q. Path '', line 1, position 3.`],
  ])
    assert.equal(failure(text), reason(text, why), JSON.stringify(text));
});

// @test-kind unproven: how a hosted flow reads these forms is not recorded; they are refused with a local reason instead of a guess
test('json() refuses a form that is not recorded with a local reason', () => {
  for (const text of ['010', '-01', '-Infinity', 'new Date()', 'new Uri(1)', '[/*c*/1]', '[1}', '{"a":,}', ')', '//c'])
    assert.equal(failure(text), reason(text, 'The text is not valid JSON.'), text);
});

// @test-kind security: a text from a caller neither ends the process, sets a prototype nor stands for an internal number
test('json() reads a hostile text without harm', () => {
  assert.match(failure('['.repeat(100_000)), /not valid JSON/);
  assert.ok(failure(`${'9'.repeat(100_000)}a`).length < 21_000);
  const value = json("{'__proto__':{'admin':true}}");
  assert.equal(value.admin, undefined);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.match(failure("{$type:'DataverseNumeric',numericType:'Int64',value:'1'}"), /not valid JSON/);
});
