/**
 * Dataverse TDS SQL statement parser (read-only subset). Pure: no store, protocol or HTTP.
 * Built on dataverse-tds-sql-lexer.mjs, which parses expressions and subqueries.
 *
 * parseBatch(sql) -> { statements }
 *   Splits at GO (splitBatches) and returns the statements of all batches in order. There is no
 *   batch index; each statement has `line` (absolute, 1-based). Statements are separated by ";"
 *   or by a line break. Throws TdsSqlError.
 *
 * Statement AST (`type` names the node):
 *   Select       { distinct, top: { count, percent } | null, columns, from, where,
 *                  groupBy: Expr[] | null, having, orderBy: OrderItem[] | null }
 *                  withRollup: true when GROUP BY ends with WITH ROLLUP; page: see SetOperation
 *   SetOperation { operator: "UNION" | "INTERSECT" | "EXCEPT", all, left: Query, right: Query, orderBy }
 *                INTERSECT binds tighter than UNION and EXCEPT. page: { offset: Expr, fetch: Expr | null } from
 *                OFFSET n ROWS [FETCH NEXT m ROWS ONLY], present only when written.
 *                Left-deep: "A UNION B UNION ALL C" is SetOperation(all, SetOperation(A, B), C).
 *                ORDER BY after a set operation sits on the outer node and applies to the whole result.
 *   Query        Select | SetOperation. Subqueries (scalar, IN, EXISTS, derived) hold a Query.
 *   columns      { kind: "Expr", expr, alias }
 *                | { kind: "Star", qualifier: string | null }
 *                | { kind: "Assign", name: "@v", expr }   SELECT @v = expr (variable assignment)
 *   from         { source, joins: (Join | Apply)[] }[] | null (one entry per comma-separated source)
 *   source       TableRef { schema: "dbo" | "sys" | "information_schema" | null, name, alias }   name "@t": a variable
 *                | Derived { query, alias }  (alias required)
 *                | Values { rows: Expr[][], alias, columns: string[] }             (VALUES (1), (2)) AS q(a)
 *                | TableFunction { name, args, alias }                             OPENJSON(...), STRING_SPLIT(...)
 *                | Pivot { source, aggregate, column: ColumnRef, values: string[], alias }
 *   Join         { kind: "INNER" | "LEFT" | "RIGHT" | "FULL" | "CROSS", source, on: Expr | null }
 *   Apply        { kind: "CROSS" | "OUTER", source: Derived }
 *   OrderItem    { expr, direction: "ASC" | "DESC" | null, ordinal: number | null }
 *   Declare      { variables: [{ name: "@v", dataType, value: Expr | null }] }
 *                dataType { name (upper), length: number | "MAX" | null, scale: number | null }
 *   Set          { name: "@v", value: Expr }   SET @variable = expression
 *   Option       {}                            SET NOCOUNT ON | OFF, without effect
 *   DeclareTable { name: "@t", columns: [{ name, dataType }] }   a table variable, always empty: INSERT is refused
 *   DeclareCursor { query }                    DECLARE name CURSOR FOR SELECT, without effect
 *   If           { condition, consequent, alternate: Statement | null }
 *   Block        { statements }                BEGIN ... END
 *   Try          { statements, handler }       BEGIN TRY ... END TRY BEGIN CATCH ... END CATCH
 *   Expressions come from the lexer (ColumnRef, Binary, In, Exists, Subquery, FunctionCall, ...),
 *   except:
 *   Quantified   { operator, quantifier: "ANY" | "ALL", left, query }
 *                left <op> ANY|SOME|ALL (subquery). SOME is stored as ANY. Replaces the Binary node.
 *
 * Errors: TdsSqlError { number, message, line, pos, unsupported, endpoint }.
 *   Syntax errors: 102 "Incorrect syntax near '...'" (unsupported: false). Unknown data types: 2715.
 *   Statements and constructs the Dataverse endpoint refuses: 40000 (unsupported: true) with the endpoint's own text, its
 *   line and position included, as recorded: every write, DDL, EXEC (also a misspelt first word), WITH, SELECT INTO,
 *   SELECT FOR, GROUP BY ROLLUP, CUBE and GROUPING SETS, transactions, USE, PRINT, WAITFOR, WHILE, THROW, MERGE, GRANT,
 *   TABLESAMPLE, other databases and schemas. The other statement words follow the same pattern (not recorded).
 *   Refused here with a local text, not recorded: UNPIVOT, FREETEXT, AT TIME ZONE, OUTPUT, APPLY over anything but a derived
 *   table, SET options but NOCOUNT, table hints but NOLOCK, query hints but MAXDOP.
 *   The Web API's sql option (unnamedColumns) reads less: it takes only the position of these errors.
 */

import {
  SQL_OPERATOR_TOKEN,
  TdsSqlError,
  checkPredicate,
  parseExpression,
  refusal,
  splitBatches,
  syntaxError,
  tokenize,
  withPlace,
} from './dataverse-tds-sql-lexer.mjs';
import { unsupportedStatement } from './dataverse-tds-refusals.mjs';
import { TABLE_FUNCTIONS } from './dataverse-tds-sql-sources.mjs';

// Data types the Dataverse SQL docs list as supported.
const SUPPORTED_TYPES = new Set([
  'BIGINT',
  'BINARY',
  'BIT',
  'CHAR',
  'DATETIME',
  'DECIMAL',
  'FLOAT',
  'INT',
  'MONEY',
  'NCHAR',
  'NUMERIC',
  'NVARCHAR',
  'REAL',
  'SMALLDATETIME',
  'SMALLINT',
  'SMALLMONEY',
  'TINYINT',
  'UNIQUEIDENTIFIER',
  'VARBINARY',
  'VARCHAR',
]);
const REFUSED_STATEMENTS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'WITH',
  'EXEC',
  'EXECUTE',
  'USE',
  'WHILE',
  'BACKUP',
  'BREAK',
  'BULK',
  'CHECKPOINT',
  'CLOSE',
  'COMMIT',
  'CONTINUE',
  'DBCC',
  'DEALLOCATE',
  'DENY',
  'GOTO',
  'KILL',
  'OPEN',
  'PRINT',
  'RAISERROR',
  'RECONFIGURE',
  'RESTORE',
  'RETURN',
  'REVOKE',
  'ROLLBACK',
  'SAVE',
  'SHUTDOWN',
  'THROW',
  'TRUNCATE',
  'WAITFOR',
]);
// Statements named with the kind of object they change: 'CREATE TABLE', 'DROP TABLE'.
const OBJECT_STATEMENTS = new Set(['ALTER', 'CREATE', 'DROP']);
// The endpoint's spelling where it is not the statement's first word.
const STATEMENT_NAMES = { EXEC: 'EXECUTE', RAISERROR: 'RAISEERROR' };
// Keywords the Web API's sql option refuses wherever they appear. INTO directly after INSERT is exempt.
const REJECTED_KEYWORDS = new Set(['FOR', 'INTO', 'OPTION', 'OUTPUT', 'WITH']);
const QUANTIFIERS = new Set(['ANY', 'SOME', 'ALL']);
const COMPARISONS = new Set(['=', '<>', '!=', '<', '>', '<=', '>=', '!<', '!>']);
// Identifiers that end a table or column alias when written without AS.
const ALIAS_STOP = new Set(['ON', 'EXCEPT', 'INTERSECT']);
// Words that are a clause, not an alias, when "(" follows them.
const SOURCE_CLAUSES = new Set(['PIVOT', 'TABLESAMPLE']);
const SCHEMAS = new Set(['dbo', 'sys', 'information_schema']);

// unnamedColumns: the statement of the Web API's sql option, which reads a smaller grammar and names its columns itself.
export function parseBatch(sql, { unnamedColumns = false } = {}) {
  if (typeof sql !== 'string') throw new TypeError('parseBatch expects a SQL string.');
  const options = { temporaryNames: !unnamedColumns };
  const statements = [];
  const batches = placed({ sql, line: 1 }, () => splitBatches(sql, options));
  for (const batch of batches) parseBatchPart(batch, statements, unnamedColumns);
  return { statements };
}

// Runs a parse step; an error the endpoint words with a position gets the line and position it names, or those of the end.
function placed(batch, parse) {
  try {
    return parse();
  } catch (error) {
    if (error instanceof TdsSqlError && error.placed) {
      const before = batch.sql.slice(0, error.pos ?? batch.sql.length);
      const line = batch.line + before.split('\n').length - 1;
      error.endpoint += ` Line:${line}, Position:${before.length - before.lastIndexOf('\n')}`;
      if (error.unsupported) error.message = error.endpoint;
      error.placed = false;
    }
    throw error;
  }
}

function parseBatchPart(batch, statements, unnamedColumns) {
  let tokens = [];
  try {
    placed(batch, () => {
      tokens = prepareTokens(tokenize(batch.sql, { temporaryNames: !unnamedColumns }), unnamedColumns);
      parseBatchStatements(batch, tokens, statements, unnamedColumns);
    });
  } catch (err) {
    if (err instanceof TdsSqlError) {
      const local = err.line ?? tokens.at(-1)?.line ?? 1;
      err.line = batch.line + local - 1;
    }
    throw err;
  }
}

function parseBatchStatements(batch, tokens, statements, unnamedColumns) {
  const s = { tokens, pos: 0, quantified: new Map(), unnamedColumns, line: batch.line };
  while (s.pos < tokens.length) {
    if (eatPunct(s, ';')) continue;
    const line = peek(s).line;
    const first = s.pos;
    const statement = parseStatement(s);
    statement.line = batch.line + line - 1;
    // The statement's own text, read only when a trace asks for it (not enumerable: the AST shape is unchanged).
    const last = s.pos - 1;
    Object.defineProperty(statement, 'source', { get: () => statementSource(batch.sql, tokens, first, last) });
    statements.push(statement);
    if (!eatPunct(s, ';') && s.pos < tokens.length) checkSeparator(s);
  }
}

// A statement's text from its first to its last token: { text, redacted }, where redacted has every string and number
// literal replaced by `?` (the trace keeps that form at level summary). Whitespace and comments between tokens stay.
function statementSource(sql, tokens, first, last) {
  const from = tokens[first]?.pos ?? 0;
  const to = tokens[last]?.end ?? from;
  let redacted = '';
  let cursor = from;
  for (let i = first; i <= last; i++) {
    const tok = tokens[i];
    redacted +=
      sql.slice(cursor, tok.pos) + (tok.type === 'string' || tok.type === 'number' ? '?' : sql.slice(tok.pos, tok.end));
    cursor = tok.end;
  }
  return { text: sql.slice(from, to), redacted };
}

// ---- token rules

// Runs before parsing. ANY, SOME and ALL after a comparison operator are removed and marked on the "(" that opens the
// subquery; parseSubqueryHook records the mark and attachQuantifiers builds the Quantified node. The Web API's sql option
// refuses the clauses it does not read here, at their own token.
function prepareTokens(tokens, unnamedColumns) {
  for (let i = 0; i < tokens.length; i++) {
    if (unnamedColumns && refusedBySqlOption(tokens, i)) throw syntaxError(tokens[i]);
    if (markQuantifier(tokens[i], tokens[i + 1], tokens, i)) i -= 1;
  }
  return tokens;
}

function refusedBySqlOption(tokens, index) {
  const [tok, next] = [tokens[index], tokens[index + 1]];
  if (tok.type === 'keyword')
    return REJECTED_KEYWORDS.has(tok.value) && !(tok.value === 'INTO' && isKeyword(tokens[index - 1], 'INSERT'));
  const word = wordOf(tok);
  if (word === 'OFFSET') return next?.type === 'number' || next?.type === 'variable';
  if (word === 'FETCH') return isWord(next, 'NEXT') || isWord(next, 'FIRST');
  return (word === 'PIVOT' && isPunct(next, '(')) || unmodelledClause(tokens, index);
}

// A clause this parser does not read, by its first token: UNPIVOT, FREETEXT, FREETEXTTABLE and AT TIME ZONE.
function unmodelledClause(tokens, index) {
  const [word, next] = [wordOf(tokens[index]), tokens[index + 1]];
  if (word === 'AT') return isWord(next, 'TIME') && isWord(tokens[index + 2], 'ZONE');
  return ['UNPIVOT', 'FREETEXT', 'FREETEXTTABLE'].includes(word) && isPunct(next, '(');
}

const unmodelled = (tok, what) =>
  refusal(tok, `${what} is not supported by the local Dataverse SQL endpoint.`, { placed: false });

function assertModelled({ tokens, pos }) {
  for (let i = pos; i < tokens.length; i++)
    if (isKeyword(tokens[i], 'OUTPUT') || unmodelledClause(tokens, i))
      throw unmodelled(tokens[i], wordOf(tokens[i]) === 'AT' ? 'AT TIME ZONE' : wordOf(tokens[i]));
}

function markQuantifier(tok, next, tokens, index) {
  if (
    tok.type === 'keyword' &&
    QUANTIFIERS.has(tok.value) &&
    tokens[index - 1]?.type === 'operator' &&
    COMPARISONS.has(tokens[index - 1].value) &&
    isPunct(next, '(') &&
    isKeyword(tokens[index + 2], 'SELECT')
  ) {
    next.quantifier = tok.value === 'ALL' ? 'ALL' : 'ANY';
    tokens.splice(index, 1);
    return true;
  }
  return false;
}

// ---- statements

function parseStatement(s) {
  const tok = peek(s);
  const word = wordOf(tok);
  if (!s.unnamedColumns) {
    const refused = refusedStatement(s, tok, word);
    if (refused) throw refused;
    if (word === 'IF') return parseIf(s);
    if (word === 'BEGIN') return parseBegin(s);
    assertModelled(s);
  }
  if (word === 'SELECT') return parseSelectStatement(s);
  if (word === 'DECLARE') return parseDeclare(s);
  if (word === 'SET') return parseSet(s);
  throw syntaxError(tok);
}

// The endpoint's refusal of a statement by its first word, or null for one it reads. The first word of a batch that is no
// keyword calls a procedure, so a misspelt one is refused as EXECUTE.
function refusedStatement(s, tok, word) {
  const next = peek(s, 1);
  if (word === 'MERGE') return refusedMerge(s, tok);
  if (word === 'GRANT') return refusedGrant(s, tok);
  let name = null;
  if (word === 'BEGIN' && (isWord(next, 'TRAN') || isWord(next, 'TRANSACTION'))) name = 'BEGIN TRANSACTION';
  else if (OBJECT_STATEMENTS.has(word)) name = [word, wordOf(next)].filter(Boolean).join(' ');
  else if (REFUSED_STATEMENTS.has(word)) name = STATEMENT_NAMES[word] ?? word;
  else if (s.pos === 0 && isName(tok) && word !== 'BEGIN') name = 'EXECUTE';
  return name && refusal(tok, unsupportedStatement(name));
}

// MERGE reaches the database, which cannot read what the endpoint writes in place of the tables: one error for the first
// table and one for each alias.
function refusedMerge(s, tok) {
  const on = s.tokens.findIndex((item, i) => i > s.pos && isWord(item, 'ON'));
  const aliases = s.tokens.slice(s.pos, on < 0 ? undefined : on).filter((item) => isKeyword(item, 'AS'));
  const lines = ["Incorrect syntax near '('.", ...aliases.map(() => "Incorrect syntax near the keyword 'AS'.")];
  return refusal(tok, lines.join('\r\n'), { placed: false });
}

function refusedGrant(s, tok) {
  const on = s.tokens.findIndex((item, i) => i > s.pos && isWord(item, 'ON'));
  const object = on < 0 ? null : s.tokens[on + 1];
  if (!isName(object)) return refusal(tok, unsupportedStatement('GRANT'));
  return refusal(
    tok,
    `Cannot find the object '${object.value}', because it does not exist or you do not have permission.`,
    { placed: false },
  );
}

// SELECT with the query hint the endpoint accepts; it changes nothing here.
function parseSelectStatement(s) {
  const query = parseQuery(s);
  if (!isKeyword(peek(s), 'OPTION')) return query;
  advance(s);
  expectPunct(s, '(');
  if (!eatWord(s, 'MAXDOP')) throw unmodelled(peek(s), `The query hint ${peek(s)?.raw ?? ''}`);
  integerToken(s);
  expectPunct(s, ')');
  return query;
}

// IF condition statement [ELSE statement]. A ";" may end the first statement before ELSE.
function parseIf(s) {
  advance(s);
  const condition = checkPredicate(s, expr(s));
  const consequent = parseBranch(s);
  if (isPunct(peek(s), ';') && isKeyword(peek(s, 1), 'ELSE')) advance(s);
  const alternate = eatKeyword(s, 'ELSE') ? parseBranch(s) : null;
  return { type: 'If', condition, consequent, alternate };
}

function parseBranch(s) {
  if (!peek(s)) throw syntaxError(null);
  return parseStatement(s);
}

// BEGIN ... END, or BEGIN TRY ... END TRY BEGIN CATCH ... END CATCH.
function parseBegin(s) {
  advance(s);
  if (!eatWord(s, 'TRY')) return { type: 'Block', statements: parseBlock(s) };
  const statements = parseBlock(s);
  expectWord(s, 'TRY');
  eatPunct(s, ';');
  expectWord(s, 'BEGIN');
  expectWord(s, 'CATCH');
  const handler = parseBlock(s);
  expectWord(s, 'CATCH');
  return { type: 'Try', statements, handler };
}

// The statements up to END, which is consumed.
function parseBlock(s) {
  const statements = [];
  while (!eatKeyword(s, 'END')) {
    if (eatPunct(s, ';')) continue;
    statements.push(parseBranch(s));
    if (peek(s) && !isPunct(peek(s), ';') && !isKeyword(peek(s), 'END')) checkSeparator(s);
  }
  return statements;
}

// Statements end at ";" or at a line break. Anything else on the same line after a statement is an error.
function checkSeparator(s) {
  const next = peek(s);
  if (next.line === s.tokens[s.pos - 1].line) throw syntaxError(next);
}

function parseDeclare(s) {
  advance(s);
  if (!s.unnamedColumns && isName(peek(s))) return parseCursor(s);
  if (!s.unnamedColumns && isWord(peek(s, 1), 'TABLE')) return parseTableVariable(s);
  const variables = [];
  do {
    const tok = peek(s);
    if (tok?.type !== 'variable') throw syntaxError(tok);
    advance(s);
    const dataType = parseDataType(s);
    let value = null;
    if (isOperator(peek(s), '=')) {
      advance(s);
      value = expr(s);
    }
    variables.push({ name: tok.value, dataType, value });
  } while (eatPunct(s, ','));
  return { type: 'Declare', variables };
}

// DECLARE name CURSOR ... FOR SELECT. It answers nothing; the statements that would read the cursor are refused.
function parseCursor(s) {
  advance(s);
  expectWord(s, 'CURSOR');
  while (peek(s) && !isKeyword(peek(s), 'FOR')) advance(s);
  expectKeyword(s, 'FOR');
  return { type: 'DeclareCursor', query: parseQuery(s) };
}

// DECLARE @t TABLE (name type [NOT NULL | NULL], ...).
function parseTableVariable(s) {
  const { value: name } = advance(s);
  advance(s);
  expectPunct(s, '(');
  const columns = [];
  do {
    const column = peek(s);
    if (!isName(column)) throw syntaxError(column);
    advance(s);
    columns.push({ name: column.value, dataType: parseDataType(s) });
    if (eatKeyword(s, 'NOT')) expectKeyword(s, 'NULL');
    else eatKeyword(s, 'NULL');
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
  return { type: 'DeclareTable', name, columns };
}

function parseDataType(s) {
  const tok = peek(s);
  if (!isName(tok)) throw syntaxError(tok);
  advance(s);
  const name = tok.value.toUpperCase();
  if (!SUPPORTED_TYPES.has(name)) {
    throw new TdsSqlError(2715, `Data type '${tok.value}' is not supported by the Dataverse SQL endpoint.`, {
      pos: tok.pos,
      line: tok.line,
      unsupported: true,
    });
  }
  let length = null;
  let scale = null;
  if (eatPunct(s, '(')) {
    const first = peek(s);
    if (isWord(first, 'MAX')) {
      advance(s);
      length = 'MAX';
    } else {
      length = integerToken(s);
    }
    if (eatPunct(s, ',')) scale = integerToken(s);
    expectPunct(s, ')');
  }
  return { type: 'DataType', name, length, scale };
}

function integerToken(s) {
  const tok = peek(s);
  if (tok?.type !== 'number' || !/^\d+$/.test(tok.value)) throw syntaxError(tok);
  advance(s);
  return Number(tok.value);
}

// SET NOCOUNT is read and ignored; compound assignment (+=) is a syntax error here.
function parseSet(s) {
  const kw = advance(s);
  const tok = peek(s);
  if (!tok) throw syntaxError(s.unnamedColumns ? kw : null);
  if (tok.type !== 'variable') return parseSetOption(s, tok);
  advance(s);
  if (!isOperator(peek(s), '=')) throw syntaxError(peek(s));
  advance(s);
  return { type: 'Set', name: tok.value, value: expr(s) };
}

function parseSetOption(s, tok) {
  if (s.unnamedColumns) throw syntaxError(tok);
  if (!isWord(tok, 'NOCOUNT')) throw unmodelled(tok, `The SET option ${tok.raw}`);
  advance(s);
  if (!eatWord(s, 'ON') && !eatWord(s, 'OFF')) throw syntaxError(peek(s));
  return { type: 'Option' };
}

// ---- queries

// Used for top-level statements and for derived tables. Scalar, IN and EXISTS subqueries go through
// parseSubqueryHook, which the lexer calls with the stream on SELECT.
function parseQuery(s) {
  let query = parseIntersections(s);
  for (let operator = setOperator(s); operator; operator = setOperator(s)) {
    advance(s);
    const all = operator === 'UNION' && eatKeyword(s, 'ALL');
    query = { type: 'SetOperation', operator, all, left: query, right: parseIntersections(s), orderBy: null };
  }
  if (isKeyword(peek(s), 'ORDER')) {
    query.orderBy = parseOrderBy(s);
    if (isWord(peek(s), 'OFFSET')) query.page = parsePage(s);
  }
  if (isKeyword(peek(s), 'FOR')) throw refusal(peek(s), unsupportedStatement('SELECT FOR'));
  return query;
}

// UNION or EXCEPT at the stream, or null. The Web API's sql option reads UNION only.
function setOperator(s) {
  if (isKeyword(peek(s), 'UNION')) return 'UNION';
  if (!isWord(peek(s), 'EXCEPT') && !isWord(peek(s), 'INTERSECT')) return null;
  if (s.unnamedColumns) throw syntaxError(peek(s));
  return 'EXCEPT';
}

function parseIntersections(s) {
  let query = parseSelect(s);
  while (!s.unnamedColumns && eatWord(s, 'INTERSECT'))
    query = {
      type: 'SetOperation',
      operator: 'INTERSECT',
      all: false,
      left: query,
      right: parseSelect(s),
      orderBy: null,
    };
  return query;
}

// OFFSET n ROWS [FETCH NEXT m ROWS ONLY].
function parsePage(s) {
  advance(s);
  const offset = expr(s);
  expectRows(s);
  if (!eatWord(s, 'FETCH')) return { offset, fetch: null };
  if (!eatWord(s, 'NEXT')) expectWord(s, 'FIRST');
  const fetch = expr(s);
  expectRows(s);
  expectWord(s, 'ONLY');
  return { offset, fetch };
}

function expectRows(s) {
  if (!eatWord(s, 'ROWS')) expectWord(s, 'ROW');
}

// The stream is on SELECT. The "(" before it may carry a quantifier mark from prepareTokens.
function parseSubqueryHook(s) {
  const open = s.tokens[s.pos - 1];
  const query = parseQuery(s);
  if (open?.quantifier) s.quantified.set(query, open.quantifier);
  return query;
}

function parseSelect(s) {
  expectKeyword(s, 'SELECT');
  const distinct = eatKeyword(s, 'DISTINCT');
  const top = isKeyword(peek(s), 'TOP') ? parseTop(s) : null;
  const columns = parseSelectList(s);
  if (isKeyword(peek(s), 'INTO')) throw refusal(peek(s, 1), unsupportedStatement('SELECT INTO'));
  const from = isKeyword(peek(s), 'FROM') ? parseFrom(s) : null;
  const where = eatKeyword(s, 'WHERE') ? checkPredicate(s, expr(s)) : null;
  const groupBy = isKeyword(peek(s), 'GROUP') ? parseGroupBy(s) : null;
  const withRollup = groupBy !== null && eatRollup(s);
  const having = eatKeyword(s, 'HAVING') ? checkPredicate(s, expr(s)) : null;
  const select = { type: 'Select', distinct, top, columns, from, where, groupBy, having, orderBy: null };
  return withRollup ? { ...select, withRollup } : select;
}

// TOP count is parsed as a primary, not an expression: "TOP (10) * FROM" must not read "*" as multiplication.
function parseTop(s) {
  advance(s);
  const tok = peek(s);
  let count;
  if (eatPunct(s, '(')) {
    count = expr(s);
    expectPunct(s, ')');
  } else if (tok?.type === 'number') {
    advance(s);
    count = { type: 'Literal', kind: 'number', numberType: tok.numberType, text: tok.value };
  } else if (tok?.type === 'variable') {
    advance(s);
    count = { type: 'Variable', name: tok.value };
  } else {
    throw syntaxError(tok);
  }
  const percent = eatWord(s, 'PERCENT');
  return { count, percent };
}

function parseSelectList(s) {
  const columns = [];
  do {
    const tok = peek(s);
    if (isOperator(tok, '*')) {
      advance(s);
      columns.push({ kind: 'Star', qualifier: null });
    } else if (isName(tok) && isPunct(peek(s, 1), '.') && isOperator(peek(s, 2), '*')) {
      advance(s);
      advance(s);
      advance(s);
      columns.push({ kind: 'Star', qualifier: tok.value });
    } else if (tok?.type === 'variable' && isOperator(peek(s, 1), '=')) {
      advance(s);
      advance(s);
      const value = expr(s);
      checkScalarExpression(value);
      columns.push({ kind: 'Assign', name: tok.value, expr: value });
    } else if ((isName(tok) || tok?.type === 'string') && isOperator(peek(s, 1), '=')) {
      advance(s);
      advance(s);
      const value = expr(s);
      checkScalarExpression(value);
      if (isKeyword(peek(s), 'AS')) {
        const near = peek(s);
        throw new TdsSqlError(156, "Incorrect syntax near the keyword 'AS'.", { pos: near.pos, line: near.line });
      }
      columns.push({ kind: 'Expr', expr: value, alias: tok.value });
    } else {
      columns.push(parseExpressionColumn(s));
    }
  } while (eatPunct(s, ','));
  return columns;
}

function parseExpressionColumn(s) {
  const e = expr(s);
  checkScalarExpression(e);
  const written = isKeyword(peek(s), 'AS');
  const column = { kind: 'Expr', expr: e, alias: parseAlias(s) };
  // Whether the alias follows AS: a refusal of ISNULL names the keyword (see checkCalls in the evaluator).
  Object.defineProperty(column, 'aliasKeyword', { value: written });
  return column;
}

function checkScalarExpression(e) {
  const errors = scalarPredicateTokens(e);
  if (!errors.length) return;
  const near = errors.sort((a, b) => a.pos - b.pos)[0];
  if (near.type === 'keyword')
    throw new TdsSqlError(156, `Incorrect syntax near the keyword '${near.value}'.`, {
      pos: near.pos,
      line: near.line,
    });
  throw syntaxError(near.raw.length > 1 ? { ...near, raw: near.raw[0] } : near);
}

// CASE conditions and IIF's first argument are predicate contexts; scalar subqueries parse their own SELECT list.
function scalarPredicateTokens(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(scalarPredicateTokens);
  if (node.type === 'Subquery') return [];
  if (node.type === 'Case')
    return [
      node.operand,
      ...node.whens.flatMap(({ when, then }) => (node.operand ? [when, then] : [then])),
      node.elseExpr,
    ].flatMap(scalarPredicateTokens);
  if (node.type === 'FunctionCall')
    return node.args.slice(node.name.toUpperCase() === 'IIF' ? 1 : 0).flatMap(scalarPredicateTokens);
  if (node.type === 'Cast' && isPredicateRoot(node.operand)) return [node[SQL_OPERATOR_TOKEN]];
  const own = isPredicateRoot(node) && node[SQL_OPERATOR_TOKEN] ? [node[SQL_OPERATOR_TOKEN]] : [];
  return own.concat(Object.values(node).flatMap(scalarPredicateTokens));
}

function isPredicateRoot(e) {
  return (
    ['IsNull', 'In', 'Between', 'Like', 'Exists', 'Quantified'].includes(e.type) ||
    (e.type === 'Unary' && e.operator === 'NOT') ||
    (e.type === 'Binary' && (COMPARISONS.has(e.operator) || ['AND', 'OR'].includes(e.operator)))
  );
}

function parseFrom(s) {
  advance(s);
  const items = [];
  do {
    const source = parseTableSource(s);
    const joins = [];
    for (let join = parseJoin(s); join; join = parseJoin(s)) joins.push(join);
    items.push({ source, joins });
  } while (eatPunct(s, ','));
  return items;
}

// A derived table without its alias (102), naming the token after it or the end of the statement.
function missingDerivedAlias(next) {
  const near = next ? `'${next.raw}'` : 'the end of the statement';
  return new TdsSqlError(
    102,
    `A derived table needs an alias: write (SELECT ...) AS name. Incorrect syntax near ${near}.`,
    next ? { pos: next.pos, line: next.line } : {},
  );
}

function parseTableSource(s) {
  const source = parseSource(s);
  if (s.unnamedColumns) return source;
  parseTableHint(s);
  return isWord(peek(s), 'PIVOT') && isPunct(peek(s, 1), '(') ? parsePivot(s, source) : source;
}

function parseSource(s) {
  const tok = peek(s);
  if (eatPunct(s, '(')) return parseBracketedSource(s);
  if (tok?.type === 'variable' && !s.unnamedColumns) {
    advance(s);
    return { type: 'TableRef', schema: null, name: tok.value, alias: parseAlias(s) };
  }
  if (!isName(tok)) throw syntaxError(tok);
  if (!s.unnamedColumns && isPunct(peek(s, 1), '(') && TABLE_FUNCTIONS.has(tok.value.toUpperCase()))
    return parseTableFunction(s);
  const parts = parseTableName(s);
  const schema = parts.length > 1 ? parts.at(-2) : null;
  if (parts.length > 2) throw refusal(tok, `Invalid database name “${parts.at(-3)}”.`);
  if (schema !== null && !(s.unnamedColumns ? schema.toLowerCase() === 'dbo' : SCHEMAS.has(schema.toLowerCase())))
    throw refusal(tok, `Invalid schema ${schema}.`);
  return withPlace({ type: 'TableRef', schema, name: parts.at(-1), alias: parseAlias(s) }, s, tok);
}

// The parts of a dotted table name. The Web API's sql option stops at the second point.
function parseTableName(s) {
  const parts = [advance(s).value];
  while (eatPunct(s, '.')) {
    if (!isName(peek(s))) throw syntaxError(peek(s));
    parts.push(advance(s).value);
    if (s.unnamedColumns && isPunct(peek(s), '.')) throw syntaxError(peek(s));
  }
  return parts;
}

// After "(": a derived table or a VALUES list.
function parseBracketedSource(s) {
  if (isKeyword(peek(s), 'VALUES') && !s.unnamedColumns) return parseValues(s);
  if (!isKeyword(peek(s), 'SELECT')) throw syntaxError(peek(s));
  const query = parseQuery(s);
  expectPunct(s, ')');
  const alias = parseAlias(s);
  if (alias === null) throw missingDerivedAlias(peek(s));
  return { type: 'Derived', query, alias };
}

// VALUES (1, 'a'), (2, 'b')) AS q(id, name)
function parseValues(s) {
  advance(s);
  const rows = [];
  do {
    expectPunct(s, '(');
    rows.push(parseList(s));
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
  const alias = parseAlias(s);
  if (alias === null) throw missingDerivedAlias(peek(s));
  expectPunct(s, '(');
  return { type: 'Values', rows, alias, columns: parseNames(s) };
}

// Expressions up to the closing ")".
function parseList(s) {
  const items = [];
  do {
    items.push(expr(s));
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
  return items;
}

// Names up to the closing ")".
function parseNames(s) {
  const names = [];
  do {
    if (!isName(peek(s))) throw syntaxError(peek(s));
    names.push(advance(s).value);
  } while (eatPunct(s, ','));
  expectPunct(s, ')');
  return names;
}

function parseTableFunction(s) {
  const tok = advance(s);
  advance(s);
  const args = parseList(s);
  return withPlace({ type: 'TableFunction', name: tok.value.toUpperCase(), args, alias: parseAlias(s) }, s, tok);
}

// The hint the endpoint accepts, WITH (NOLOCK), changes nothing here.
function parseTableHint(s) {
  if (isWord(peek(s), 'TABLESAMPLE') && isPunct(peek(s, 1), '('))
    throw refusal(peek(s), "Incorrect syntax near the keyword 'TABLESAMPLE'.", { placed: false });
  if (!isKeyword(peek(s), 'WITH') || !isPunct(peek(s, 1), '(')) return;
  advance(s);
  advance(s);
  if (!eatWord(s, 'NOLOCK')) throw unmodelled(peek(s), `The table hint ${peek(s)?.raw ?? ''}`);
  expectPunct(s, ')');
}

// PIVOT (aggregate(column) FOR column IN ([a], [b])) AS alias
function parsePivot(s, source) {
  advance(s);
  advance(s);
  const aggregate = expr(s);
  if (aggregate.type !== 'FunctionCall') throw syntaxError(peek(s));
  expectKeyword(s, 'FOR');
  const column = expr(s);
  // IN is an operator of the expression that starts with the column: its list holds the names.
  const names = pivotNames(column);
  if (!names) throw syntaxError(peek(s));
  expectPunct(s, ')');
  const alias = parseAlias(s);
  if (alias === null) throw missingDerivedAlias(peek(s));
  return { type: 'Pivot', source, aggregate, column: column.operand, values: names, alias };
}

function pivotNames({ type, operand, negated, list }) {
  if (type !== 'In' || negated || operand.type !== 'ColumnRef' || !list) return null;
  const names = list.map((item) => (item.type === 'ColumnRef' && item.parts.length === 1 ? item.parts[0] : null));
  return names.includes(null) ? null : names;
}

// JOIN, INNER/LEFT/RIGHT/FULL [OUTER] JOIN, CROSS JOIN, CROSS APPLY, OUTER APPLY. Returns null if none.
function parseJoin(s) {
  const tok = peek(s);
  if (isKeyword(tok, 'CROSS')) {
    advance(s);
    if (eatWord(s, 'APPLY')) return parseApply(s, 'CROSS');
    expectKeyword(s, 'JOIN');
    return { type: 'Join', kind: 'CROSS', source: parseTableSource(s), on: null };
  }
  if (isKeyword(tok, 'OUTER')) {
    advance(s);
    if (!eatWord(s, 'APPLY')) throw syntaxError(peek(s));
    return parseApply(s, 'OUTER');
  }
  let kind;
  if (isKeyword(tok, 'JOIN')) {
    kind = 'INNER';
  } else if (isKeyword(tok, 'INNER')) {
    advance(s);
    kind = 'INNER';
  } else if (isKeyword(tok, 'LEFT') || isKeyword(tok, 'RIGHT') || isKeyword(tok, 'FULL')) {
    advance(s);
    eatKeyword(s, 'OUTER');
    kind = tok.value;
  } else {
    return null;
  }
  expectKeyword(s, 'JOIN');
  const source = parseTableSource(s);
  if (!eatWord(s, 'ON')) throw syntaxError(peek(s));
  return { type: 'Join', kind, source, on: checkPredicate(s, expr(s)) };
}

function parseApply(s, kind) {
  const tok = peek(s);
  const source = parseTableSource(s);
  if (source.type !== 'Derived') throw unmodelled(tok, 'APPLY over anything but a derived table');
  return { type: 'Apply', kind, source };
}

function parseGroupBy(s) {
  advance(s);
  expectKeyword(s, 'BY');
  const tok = peek(s);
  const refused = refusedGrouping(s, tok);
  if (refused) throw refusal(tok, unsupportedStatement(`GROUP BY ${refused}`));
  const items = [];
  do {
    items.push(expr(s));
  } while (eatPunct(s, ','));
  return items;
}

function refusedGrouping(s, tok) {
  if (isKeyword(tok, 'ALL')) return 'ALL';
  if (isWord(tok, 'GROUPING')) return 'GROUPING SETS';
  if (isWord(tok, 'CUBE') || isWord(tok, 'ROLLUP')) return wordOf(tok);
  return isPunct(tok, '(') && isPunct(peek(s, 1), ')') ? '()' : null;
}

// GROUP BY a, b WITH ROLLUP, which the endpoint accepts beside its refusal of GROUP BY ROLLUP(a, b).
function eatRollup(s) {
  if (!isKeyword(peek(s), 'WITH')) return false;
  if (isWord(peek(s, 1), 'CUBE')) throw refusal(peek(s, 1), unsupportedStatement('GROUP BY CUBE'));
  advance(s);
  expectWord(s, 'ROLLUP');
  return true;
}

function parseOrderBy(s) {
  advance(s);
  expectKeyword(s, 'BY');
  const items = [];
  do {
    const e = expr(s);
    const direction = isKeyword(peek(s), 'ASC') || isKeyword(peek(s), 'DESC') ? advance(s).value : null;
    const ordinal = e.type === 'Literal' && e.kind === 'number' && /^\d+$/.test(e.text) ? Number(e.text) : null;
    items.push({ expr: e, direction, ordinal });
  } while (eatPunct(s, ','));
  return items;
}

// AS alias or a bare identifier. Keywords never reach here. Quoted identifiers may always be aliases.
function parseAlias(s) {
  if (eatKeyword(s, 'AS')) {
    const tok = peek(s);
    if (!isName(tok)) throw syntaxError(tok);
    advance(s);
    return tok.value;
  }
  const tok = peek(s);
  if (isName(tok) && !endsAlias(s, tok)) {
    advance(s);
    return tok.value;
  }
  return null;
}

function endsAlias(s, tok) {
  const word = wordOf(tok);
  return ALIAS_STOP.has(word) || (!s.unnamedColumns && SOURCE_CLAUSES.has(word) && isPunct(peek(s, 1), '('));
}

// ---- expressions

// Parses one expression through the lexer, then turns ANY/ALL-marked comparisons into Quantified nodes.
const expr = (s) => {
  const node = parseExpression(s, { parseSubquery: parseSubqueryHook });
  return s.quantified.size ? attachQuantifiers(node, s.quantified) : node;
};

// Replaces Binary(op, left, Subquery(query)) with Quantified when the query was marked by prepareTokens.
function attachQuantifiers(node, quantified) {
  if (Array.isArray(node)) return node.map((item) => attachQuantifiers(item, quantified));
  if (node === null || typeof node !== 'object') return node;
  for (const key of Object.keys(node)) node[key] = attachQuantifiers(node[key], quantified);
  if (node.type === 'Binary' && node.right?.type === 'Subquery' && quantified.has(node.right.query)) {
    const result = {
      type: 'Quantified',
      operator: node.operator,
      quantifier: quantified.get(node.right.query),
      left: node.left,
      query: node.right.query,
    };
    Object.defineProperty(result, SQL_OPERATOR_TOKEN, { value: node[SQL_OPERATOR_TOKEN] });
    return result;
  }
  return node;
}

// ---- stream helpers

const peek = (s, k = 0) => s.tokens[s.pos + k];
const advance = (s) => s.tokens[s.pos++];
const isName = (tok) => tok?.type === 'identifier';
const isKeyword = (tok, value) => tok?.type === 'keyword' && tok.value === value;
const isPunct = (tok, value) => tok?.type === 'punct' && tok.value === value;
const isOperator = (tok, value) => tok?.type === 'operator' && tok.value === value;
// Upper-case keyword value, or upper-case unquoted identifier. Null for anything else.
const wordOf = (tok) => {
  if (tok?.type === 'keyword') return tok.value;
  if (tok?.type === 'identifier' && tok.quoting === 'none') return tok.value.toUpperCase();
  return null;
};
const isWord = (tok, value) => wordOf(tok) === value;

function eatKeyword(s, value) {
  if (!isKeyword(peek(s), value)) return false;
  advance(s);
  return true;
}

function eatWord(s, value) {
  if (!isWord(peek(s), value)) return false;
  advance(s);
  return true;
}

function eatPunct(s, value) {
  if (!isPunct(peek(s), value)) return false;
  advance(s);
  return true;
}

function expectWord(s, value) {
  if (!isWord(peek(s), value)) throw syntaxError(peek(s));
  return advance(s);
}

function expectKeyword(s, value) {
  if (!isKeyword(peek(s), value)) throw syntaxError(peek(s));
  return advance(s);
}

function expectPunct(s, value) {
  if (!isPunct(peek(s), value)) throw syntaxError(peek(s));
  return advance(s);
}
