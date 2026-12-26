// SET options, table hints, join hints and query hints of the TDS parser. What is accepted, the unknown names and the
// refusals follow a live organization (recorded). Hints change nothing here. A name SQL Server knows and the recording
// does not have is refused with a local text.
import { refusal, syntaxError } from './dataverse-tds-sql-lexer.mjs';
import {
  advance,
  eatPunct,
  eatWord,
  expectPunct,
  expectWord,
  integerToken,
  isKeyword,
  isName,
  isOperator,
  isPunct,
  isWord,
  peek,
  wordOf,
} from './dataverse-tds-sql-stream.mjs';

export const unmodelled = (tok, what) =>
  refusal(tok, `${what} is not supported by the local Dataverse SQL endpoint.`, { placed: false });

// ---- SET

const SWITCHES = new Set([
  'ANSI_NULLS',
  'ANSI_NULL_DFLT_ON',
  'ANSI_PADDING',
  'ANSI_WARNINGS',
  'ARITHABORT',
  'CONCAT_NULL_YIELDS_NULL',
  'CURSOR_CLOSE_ON_COMMIT',
  'FMTONLY',
  'IMPLICIT_TRANSACTIONS',
  'NOCOUNT',
  'NOEXEC',
  'NUMERIC_ROUNDABORT',
  'PARSEONLY',
  'QUOTED_IDENTIFIER',
  'SHOWPLAN_ALL',
  'SHOWPLAN_TEXT',
  'XACT_ABORT',
]);
// The options that take a number, a name, a text or a variable.
const SETTINGS = new Set([
  'DATEFIRST',
  'DATEFORMAT',
  'DEADLOCK_PRIORITY',
  'LANGUAGE',
  'LOCK_TIMEOUT',
  'ROWCOUNT',
  'TEXTSIZE',
]);
const UNRECORDED_OPTIONS = new Set([
  'ANSI_DEFAULTS',
  'ANSI_NULL_DFLT_OFF',
  'ARITHIGNORE',
  'FIPS_FLAGGER',
  'FORCEPLAN',
  'OFFSETS',
  'QUERY_GOVERNOR_COST_LIMIT',
  'REMOTE_PROC_TRANSACTIONS',
  'SHOWPLAN_XML',
]);
const ISOLATION_LEVELS = ['READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SNAPSHOT', 'SERIALIZABLE'];

/** The rest of a SET that assigns no variable: { type: 'Option', settings: [{ name, value }] }. value is an Expr or a switch. */
export function parseSetOption(s) {
  const tok = advance(s);
  const word = wordOf(tok);
  if (word === 'CONTEXT_INFO') throw refusal(peek(s), 'Unsupported sql statement.');
  if (word === 'IDENTITY_INSERT') throw refusedIdentityInsert(s, tok);
  if (UNRECORDED_OPTIONS.has(word)) throw unmodelled(tok, `The SET option ${tok.raw}`);
  if (SETTINGS.has(word)) return option([{ name: word, value: parseSetting(s) }]);
  if (word === 'TRANSACTION') return parseIsolationLevel(s);
  if (word === 'STATISTICS') return parseStatistics(s);
  if (!SWITCHES.has(word)) throw syntaxError(tok);
  const names = [word];
  while (eatPunct(s, ',')) {
    if (!SWITCHES.has(wordOf(peek(s)))) throw syntaxError(peek(s));
    names.push(wordOf(advance(s)));
  }
  const value = parseSwitch(s);
  return option(names.map((name) => ({ name, value })));
}

const option = (settings) => ({ type: 'Option', settings });

function parseSwitch(s) {
  if (eatWord(s, 'ON')) return true;
  expectWord(s, 'OFF');
  return false;
}

function refusedIdentityInsert(s, tok) {
  const names = [];
  do {
    if (!isName(peek(s))) return syntaxError(peek(s));
    names.push(advance(s).value);
  } while (eatPunct(s, '.'));
  const text = `Cannot find the object "${names.join('.')}" because it does not exist or you do not have permissions.`;
  return refusal(tok, text, { placed: false });
}

function parseSetting(s) {
  const negative = isOperator(peek(s), '-');
  if (negative) advance(s);
  const tok = peek(s);
  if (tok?.type === 'number') return { type: 'Literal', kind: 'number', numberType: 'int', text: signed(s, negative) };
  if (negative || !tok) throw syntaxError(tok);
  if (tok.type === 'variable') return { type: 'Variable', name: advance(s).value };
  if (tok.type !== 'string' && !isName(tok)) throw syntaxError(tok);
  return { type: 'Literal', kind: 'string', value: advance(s).value, national: false };
}

const signed = (s, negative) => `${negative ? '-' : ''}${integerToken(s)}`;

function parseIsolationLevel(s) {
  expectWord(s, 'ISOLATION');
  expectWord(s, 'LEVEL');
  const tok = peek(s);
  const level = ISOLATION_LEVELS.map((name) => name.split(' ')).find((words) =>
    words.every((word, i) => isWord(peek(s, i), word)),
  );
  if (!level) throw syntaxError(tok);
  for (const word of level) expectWord(s, word);
  return option([]);
}

function parseStatistics(s) {
  const tok = advance(s);
  if (isWord(tok, 'PROFILE') || isWord(tok, 'XML')) throw unmodelled(tok, `The SET option STATISTICS ${tok.raw}`);
  if (!isWord(tok, 'IO') && !isWord(tok, 'TIME')) throw syntaxError(tok);
  parseSwitch(s);
  return option([]);
}

// ---- table hints

const TABLE_HINTS = new Set([
  'FORCESEEK',
  'HOLDLOCK',
  'INDEX',
  'NOEXPAND',
  'NOLOCK',
  'READCOMMITTED',
  'READPAST',
  'READUNCOMMITTED',
  'ROWLOCK',
  'SERIALIZABLE',
  'TABLOCK',
  'TABLOCKX',
  'UPDLOCK',
]);
const UNRECORDED_TABLE_HINTS = new Set([
  'FORCESCAN',
  'NOWAIT',
  'PAGLOCK',
  'READCOMMITTEDLOCK',
  'REPEATABLEREAD',
  'SNAPSHOT',
  'SPATIAL_WINDOW_MAX_CELLS',
  'XLOCK',
]);

/** WITH (hint, ...) or (hint, ...) after a table. */
export function parseTableHints(s) {
  if (isKeyword(peek(s), 'WITH') && isPunct(peek(s, 1), '(')) advance(s);
  else if (!isPunct(peek(s), '(') || !TABLE_HINTS.has(wordOf(peek(s, 1)))) return;
  advance(s);
  do {
    parseTableHint(s);
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
}

function parseTableHint(s) {
  const tok = advance(s);
  const word = wordOf(tok);
  if (!tok) throw syntaxError(tok);
  if (UNRECORDED_TABLE_HINTS.has(word)) throw unmodelled(tok, `The table hint ${tok.raw}`);
  if (!TABLE_HINTS.has(word)) throw refusal(tok, `${tok.raw} is not a recognized table or a view hint.`);
  if (word === 'INDEX') parseIndexHint(s);
}

// INDEX(1), INDEX(name, ...) or INDEX = 1.
function parseIndexHint(s) {
  const index = () => (isName(peek(s)) ? advance(s) : integerToken(s));
  if (isOperator(peek(s), '=')) {
    advance(s);
    index();
    return;
  }
  expectPunct(s, '(');
  do {
    index();
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
}

// ---- join hints

const JOIN_HINTS = ['HASH', 'LOOP', 'MERGE'];

/** The hint between the kind of a join and JOIN: INNER HASH JOIN. HASH is recorded; the others are its siblings. */
export function eatJoinHint(s) {
  if (JOIN_HINTS.includes(wordOf(peek(s))) && isKeyword(peek(s, 1), 'JOIN')) advance(s);
}

// ---- query hints

// The words of each hint and what follows them.
const QUERY_HINTS = [
  [['MAXDOP'], integerToken],
  [['RECOMPILE']],
  ...JOIN_HINTS.map((hint) => [[hint, 'JOIN']]),
  [['FORCE', 'ORDER']],
  [['FAST'], integerToken],
  [['OPTIMIZE', 'FOR', 'UNKNOWN']],
  [['MAXRECURSION'], integerToken],
  [['LABEL'], parseLabel],
  [['USE', 'HINT'], parseUseHint],
];
const UNRECORDED_QUERY_HINTS = new Set([
  'CONCAT',
  'EXPAND',
  'HASH',
  'KEEP',
  'KEEPFIXED',
  'MAX_GRANT_PERCENT',
  'MERGE',
  'MIN_GRANT_PERCENT',
  'OPTIMIZE',
  'ORDER',
  'PARAMETERIZATION',
  'QUERYTRACEON',
  'ROBUST',
  'TABLE',
  'USE',
]);

/** OPTION (hint, ...) after a SELECT, when the stream is on it. */
export function eatQueryHints(s) {
  if (!isKeyword(peek(s), 'OPTION')) return;
  advance(s);
  expectPunct(s, '(');
  do {
    parseQueryHint(s);
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
}

function parseQueryHint(s) {
  const tok = peek(s);
  const [words, rest] = QUERY_HINTS.find(([names]) => names.every((name, i) => isWord(peek(s, i), name))) ?? [];
  if (!words) {
    if (UNRECORDED_QUERY_HINTS.has(wordOf(tok))) throw unmodelled(tok, `The query hint ${tok.raw}`);
    throw syntaxError(tok);
  }
  for (const word of words) expectWord(s, word);
  rest?.(s);
}

function parseLabel(s) {
  if (!isOperator(peek(s), '=')) throw syntaxError(peek(s));
  advance(s);
  expectText(s);
}

function parseUseHint(s) {
  expectPunct(s, '(');
  do {
    expectText(s);
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
}

function expectText(s) {
  if (peek(s)?.type !== 'string') throw syntaxError(peek(s));
  advance(s);
}
