// Text for a terminal: names, messages and paths of sources, records and answers, without control characters.
// C0 and C1 control characters, such as ESC and line breaks: what a portal export, a file or a server says is untrusted
// text for a terminal.
const control = (character) => {
  const code = character.codePointAt(0);
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
};

/** The value with every string stripped of control characters, for printing. */
export function printable(value) {
  if (typeof value === 'string')
    return Array.from(value, (character) => (control(character) ? '?' : character)).join('');
  if (Array.isArray(value)) return value.map(printable);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [printable(key), printable(item)]));
  return value;
}

/** The text of a report or a failure for a terminal: its line breaks stay, every other control character is stripped. */
export const printableText = (text) => String(text).split(/\r?\n/).map(printable).join('\n');
