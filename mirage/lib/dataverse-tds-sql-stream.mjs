// The token stream of the TDS statement parser: { tokens, pos } and the ways to look at its next token and to take it.
import { syntaxError } from './dataverse-tds-sql-lexer.mjs';

export const peek = (s, k = 0) => s.tokens[s.pos + k];
export const advance = (s) => s.tokens[s.pos++];
export const isName = (tok) => tok?.type === 'identifier';
export const isKeyword = (tok, value) => tok?.type === 'keyword' && tok.value === value;
export const isPunct = (tok, value) => tok?.type === 'punct' && tok.value === value;
export const isOperator = (tok, value) => tok?.type === 'operator' && tok.value === value;
// Upper-case keyword value, or upper-case unquoted identifier. Null for anything else.
export const wordOf = (tok) => {
  if (tok?.type === 'keyword') return tok.value;
  if (tok?.type === 'identifier' && tok.quoting === 'none') return tok.value.toUpperCase();
  return null;
};
export const isWord = (tok, value) => wordOf(tok) === value;

export function eatKeyword(s, value) {
  if (!isKeyword(peek(s), value)) return false;
  advance(s);
  return true;
}

export function eatWord(s, value) {
  if (!isWord(peek(s), value)) return false;
  advance(s);
  return true;
}

export function eatPunct(s, value) {
  if (!isPunct(peek(s), value)) return false;
  advance(s);
  return true;
}

export function expectWord(s, value) {
  if (!isWord(peek(s), value)) throw syntaxError(peek(s));
  return advance(s);
}

export function expectKeyword(s, value) {
  if (!isKeyword(peek(s), value)) throw syntaxError(peek(s));
  return advance(s);
}

export function expectPunct(s, value) {
  if (!isPunct(peek(s), value)) throw syntaxError(peek(s));
  return advance(s);
}

export function integerToken(s) {
  const tok = peek(s);
  if (tok?.type !== 'number' || !/^\d+$/.test(tok.value)) throw syntaxError(tok);
  advance(s);
  return Number(tok.value);
}
