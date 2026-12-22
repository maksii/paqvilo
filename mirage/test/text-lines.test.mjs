// @test-kind contract: a line of a state journal or an MCP answer ends at \n only, whatever its text holds
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { textLines } from '../lib/text-lines.mjs';

const linesOf = async (chunks) => {
  const lines = [];
  for await (const line of textLines(Readable.from(chunks).setEncoding('utf8'))) lines.push(line);
  return lines;
};

test('text is split at \\n only, across chunks and inside a multi-byte character', async () => {
  const lines = ['one\u2028two\u2029three', '', 'a\rb\u0085c', 'x'.repeat(200_000), '\u{1f600}'];
  const bytes = Buffer.from(lines.join('\n') + '\n');
  assert.deepEqual(await linesOf([bytes]), lines);
  const pieces = [];
  for (let at = 0; at < bytes.length; at += 7) pieces.push(bytes.subarray(at, at + 7));
  assert.deepEqual(await linesOf(pieces), lines);
});

test('a last line without \\n is a line, and empty text has none', async () => {
  assert.deepEqual(await linesOf([Buffer.from('one\ntw'), Buffer.from('o')]), ['one', 'two']);
  assert.deepEqual(await linesOf([Buffer.from('one\n')]), ['one']);
  assert.deepEqual(await linesOf([]), []);
});

test('ending early destroys the stream, and a stream failure reaches the reader', async () => {
  const stream = Readable.from([Buffer.from('one\ntwo\n')]).setEncoding('utf8');
  for await (const line of textLines(stream)) {
    assert.equal(line, 'one');
    break;
  }
  assert.equal(stream.destroyed, true);
  const failing = new Readable({
    read() {
      this.destroy(new Error('read failed'));
    },
  });
  await assert.rejects(textLines(failing).next(), /read failed/);
});
