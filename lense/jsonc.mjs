/** JSON with comments and trailing commas, as VS Code's editor files and the Functions host's settings may be written. */
export function parseJsonc(text) {
  const tokens = /("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[^]*?\*\//g;
  const plain = text.replaceAll(tokens, (_, string) => string ?? ' ');
  return JSON.parse(plain.replaceAll(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, string) => string ?? ''));
}
