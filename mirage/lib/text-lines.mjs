/**
 * The lines of a text stream (with an encoding set), split at \n only. node:readline also splits at U+2028 and U+2029,
 * which JSON.stringify writes into a line as they are. A last line without \n is a line; ending early destroys the stream.
 */
export async function* textLines(stream) {
  // The pieces of a line that spans chunks are joined once.
  let pieces = [];
  for await (const chunk of stream) {
    let start = 0,
      end;
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      const last = chunk.slice(start, end);
      start = end + 1;
      if (pieces.length) {
        pieces.push(last);
        const line = pieces.join('');
        pieces = [];
        yield line;
      } else yield last;
    }
    if (start < chunk.length) pieces.push(chunk.slice(start));
  }
  if (pieces.length) yield pieces.join('');
}
