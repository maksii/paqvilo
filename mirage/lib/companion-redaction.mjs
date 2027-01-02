// Which texts to mask in what a started process prints: companion services, Code App dev servers and the Functions host.

// A client can quote the key of a connection string without the rest of it.
const CONNECTION_KEY = /(?:^|;)\s*(?:AccountKey|SharedAccessKey|SharedAccessSignature)\s*=\s*([^;\r\n]+)/gi;
const withConnectionKeys = (raw) =>
  raw ? [raw, ...Array.from(String(raw).matchAll(CONNECTION_KEY), ([, key]) => key.trim())] : [];

// Both child diagnostics and plug-in traces can quote a value as plain text, JSON, a URL or a form field.
export function companionRedactions(inputs) {
  const values = new Set();
  for (const raw of [...inputs].flatMap(withConnectionKeys)) {
    const value = String(raw).toWellFormed();
    values.add(value);
    values.add(encodeURIComponent(value));
    values.add(new URLSearchParams({ v: value }).toString().slice(2));
    values.add(JSON.stringify(value).slice(1, -1));
  }
  return [...values].sort((a, b) => b.length - a.length);
}

// A shorter value occurs inside ordinary words and numbers.
const SHORT = 8;
const SECRET_NAME = /key|secret|token|credential|connection|signature|csrf|cookie|authorization|identity_?header/i;
// The last part finds the end of a joined name, as in DBPASS and dbpw.
const PASSWORD_NAME = /pass(?:wo?r?d|phrase|code)|pwd|pswd|(?:pass|psw|pw)(?![a-z])/i;
// Parts of ordinary words, so only a whole word of the name counts.
const SECRET_WORDS = new Set([
  'sas',
  'sig',
  'pin',
  'otp',
  'pat',
  'pass',
  'pw',
  'psw',
  'pwrd',
  'pword',
  'auth',
  'bearer',
  'jwt',
  'pem',
  'pfx',
  'cert',
  'conn',
  'dsn',
  'salt',
]);
const wordsOf = (name) =>
  name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2') // as in PWFile
    .toLowerCase()
    .split(/[^a-z]+/);
/** Whether a name alone marks a secret. */
export const namesSecret = (name) =>
  SECRET_NAME.test(name) ||
  PASSWORD_NAME.test(name) ||
  /^code$/i.test(name) ||
  wordsOf(name).some((word) => SECRET_WORDS.has(word));

// Ordinary words in which a word for a secret occurs by chance.
const ORDINARY_WORDS =
  'secretariat secretarial secretaries secretary secretion keyword keyboard keynote keystone'.split(' ');
// Short ones count only where a word starts: x_commonkey is a key.
const SHORT_WORDS =
  'monkey turkey donkey hockey jockey whiskey bypass compass surpass trespass overpass underpass encompass'.split(' ');
const ORDINARY = new RegExp(`${ORDINARY_WORDS.join('|')}|(?<![a-z])(?:${SHORT_WORDS.join('|')})`, 'gi');
/**
 * Whether the logical name of a column marks a secret. It is strict, because nothing separates the words of such a name
 * (x_clientsecretvalue) and the answer is a question to a person: only known ordinary words are taken out.
 */
export const columnNamesSecret = (column) => namesSecret(column.replaceAll(ORDINARY, '_'));

/** The parts of a connection string that hold a credential. */
export const CONNECTION_SECRETS = ['AccountKey', 'SharedAccessKey', 'SharedAccessSignature', 'Password', 'Pwd'];
const CREDENTIAL_TEXT = new RegExp(String.raw`(?:${CONNECTION_SECRETS.join('|')})\s*=`, 'i');
// Long and random, as generated keys are.
const GENERATED = /^(?!\/)(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[\w+/=~-]{20,}$/;
/** Whether a text has the form of a generated key. */
export const looksGenerated = (text) => GENERATED.test(text);
// Settings that are no secrets: a number with its parts (a port, a version, an IP address, a time) and a date.
const PLAIN = [/^\d{1,5}(?:[.:]\d{1,5}){0,5}$/, /^\d{4}-\d\d-\d\d$/];
// The longer words among log levels, environments and switches, which occur in ordinary lines.
const KNOWN_WORDS = new Set([
  'verbose',
  'information',
  'notice',
  'warning',
  'critical',
  'silent',
  'development',
  'staging',
  'production',
  'testing',
  'enabled',
  'disabled',
]);
// A shorter word or number is a mode or a count rather than a credential.
const GUESSABLE = 6;
// One word or number, which can be a password or a PIN and also part of an ordinary line.
const LONE = /^(?:\p{L}{1,19}|\d{1,12}(?:[.:]\d{1,12}){0,5})$/u;
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|[*+])(?::\d{1,5})?$/i;
const PLAIN_SEGMENT = /^(?:[a-z]{0,19}|v?\d{1,4}(?:\.\d{1,4})?)$/i;
/** An address of this machine with nothing but words and versions in its path. */
function isLocalAddress(value) {
  const [host, ...segments] = value.replace(/^https?:\/\//i, '').split('/');
  return LOCAL_HOST.test(host) && segments.every((segment) => PLAIN_SEGMENT.test(segment));
}
// Such values protect nothing and occur in every line, address and time.
const FLAG = /^(?:0|true|false|yes|no)$/i;
const isSymbol = (value) => /^[^\p{L}\p{N}]{1,2}$/u.test(value);
const isPlain = (value) =>
  value.length < GUESSABLE ||
  KNOWN_WORDS.has(value.toLowerCase()) ||
  PLAIN.some((form) => form.test(value)) ||
  isLocalAddress(value);

/**
 * How to mask the value of the setting `name`: 'text' wherever it occurs, 'word' only where it stands alone, 'declared' or
 * 'lone' in the same two ways when the setting was made for this process, or null: it is no secret.
 */
export function maskingOf(name, value) {
  if (!value || FLAG.test(value) || isSymbol(value)) return null;
  if (namesSecret(name) || CREDENTIAL_TEXT.test(value)) return value.length < SHORT ? 'word' : 'text';
  if (GENERATED.test(value)) return 'text';
  if (isPlain(value)) return null;
  return value.length < SHORT || LONE.test(value) ? 'lone' : 'declared';
}

/** The same for a value from the environment of the user, whose name and text say nothing about what it protects. */
function maskingOfForwarded(value) {
  if (!value || FLAG.test(value) || isSymbol(value)) return null;
  return value.length < SHORT ? 'word' : 'text';
}

/** Whether a setting that is to be shown is likely a secret: by its name or its text, and more than a flag. */
export function looksSecret(name, value) {
  return value !== '1' && ['text', 'word'].includes(maskingOf(name, value));
}

const WORD = String.raw`[\p{L}\p{N}_]`;
// An encoded or escaped character, which is no part of the word beside it: %3D, \n, \u0027.
const ESCAPED = String.raw`%[\dA-Fa-f]{2}|\\[nrt]|\\u[\dA-Fa-f]{4}`;
const ENDS_ESCAPED = new RegExp(`(?:${ESCAPED})$`);
/** Matches `value` where it stands alone: not inside a word or a number, nor as one part of 127.0.0.1 or 1.5. */
function standingAlone(value) {
  const before = /^[\p{L}\p{N}_]/u.test(value) ? `(?:(?<=${ESCAPED})|(?<!${WORD}))` : '';
  const after = /[\p{L}\p{N}_]$/u.test(value) && !ENDS_ESCAPED.test(value) ? `(?!${WORD})` : '';
  const partBefore = /^\p{N}/u.test(value) ? String.raw`(?<!\p{N}\.)` : '';
  const partAfter = after && /\p{N}$/u.test(value) ? String.raw`(?!\.\p{N})` : '';
  return before + partBefore + value.replaceAll(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`) + partAfter + after;
}

/** The lines of the values that have several. */
const linesOf = (values) =>
  values
    .filter((value) => /[\r\n]/.test(value))
    .flatMap((value) => value.split(/[\r\n]+/))
    .filter((line) => /[\p{L}\p{N}]/u.test(line));

/**
 * Masks `texts` wherever they occur in a line of output and `words` only where they stand alone. A text of several lines
 * is masked line by line, a short line of it as a word. `found(line)` tells whether a value occurs, and `apply(line)` gives
 * the line without them.
 */
export function valueMask(texts, words = []) {
  const lines = linesOf(texts);
  const values = companionRedactions([...texts, ...lines.filter((line) => line.length >= SHORT)]);
  const alone = companionRedactions([...words, ...lines.filter((line) => line.length < SHORT)]).map(standingAlone);
  const pattern = alone.length ? new RegExp(alone.join('|'), 'gu') : null;
  // NUL cannot occur in a process environment value. Use it until all replacements are done so
  // a short value cannot match the replacement text and repeatedly expand the diagnostic.
  const replaced = (input) => {
    let line = input;
    for (const value of values) line = line.replaceAll(value, '\0');
    return pattern ? line.replace(pattern, '\0') : line;
  };
  return {
    found: (line) => replaced(line) !== line,
    apply: (line) => replaced(line).replaceAll('\0', '[redacted]'),
  };
}

/**
 * The mask of declared settings, an iterable of [name, value, isForwarded]; `texts` are masked as well, whatever their
 * name. `shown` are texts that the configuration states openly, such as names: a lone word among them stays readable.
 */
export function settingsMask(settings, texts = [], shown = []) {
  const found = { text: [...texts], word: [] };
  const open = new Set(shown);
  for (const [name, value, isForwarded = false] of settings) {
    const kind = isForwarded ? maskingOfForwarded(value) : maskingOf(name, value);
    if (!kind || (kind === 'lone' && open.has(value))) continue;
    found[['word', 'lone'].includes(kind) ? 'word' : 'text'].push(value);
  }
  return valueMask(found.text, found.word);
}
