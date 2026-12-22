// @test-kind contract: the shared option check names the call, the unknown option and the nearest accepted name
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertKnownOptions } from '../lib/known-options.mjs';

const refusal = (options, allowed = ['config', 'port', 'scenario']) => {
  try {
    assertKnownOptions('start(options)', options, allowed);
  } catch (error) {
    assert.ok(error instanceof TypeError);
    return error.message;
  }
  return null;
};

test('known, absent and symbol options pass and the options object is returned', () => {
  const options = { config: 'x.yml', port: undefined, [Symbol('internal')]: true };
  assert.equal(assertKnownOptions('start(options)', options, ['config', 'port']), options);
  assert.equal(assertKnownOptions('start(options)', options, new Set(['config', 'port'])), options);
  assert.equal(assertKnownOptions('start(options)', undefined, []), undefined);
  assert.equal(assertKnownOptions('start(options)', {}, []).constructor, Object);
});

test('an unknown option is refused with the call, the nearest name and the accepted names', () => {
  assert.equal(
    refusal({ cofig: 'x.yml' }),
    "start(options) does not know the option 'cofig' (did you mean 'config'?). It accepts: config, port, scenario.",
  );
  assert.match(refusal({ prot: 0 }), /'prot' \(did you mean 'port'\?\)/);
  assert.match(refusal({ scenaro: 'a' }), /'scenaro' \(did you mean 'scenario'\?\)/);
});

test('a name near no accepted one has no suggestion, and every unknown name is listed', () => {
  const message = refusal({ __typo: 1, prot: 2, port: 3 });
  assert.match(message, /the option '__typo', 'prot' \(did you mean 'port'\?\)\. It accepts/);
  assert.match(refusal({ any: 1 }, []), /the option 'any'\. It accepts no options\.$/);
});

test('an unknown option is refused also when its value is undefined, and no value is shown', () => {
  assert.match(refusal({ prot: undefined }), /'prot'/);
  assert.doesNotMatch(refusal({ tokn: 'invented-secret' }), /invented-secret/);
});

test('names inherited from Object.prototype are not accepted options', () => {
  assert.match(refusal({ constructor: 1 }), /'constructor'/);
  assert.match(refusal(JSON.parse('{"__proto__": 1}')), /'__proto__'/);
});

test('a value that is not an options object is refused', () => {
  for (const value of [null, 'x.yml', 3, ['config'], () => {}])
    assert.equal(refusal(value), 'start(options) takes an options object.');
});
