import fs from 'node:fs/promises';
import path from 'node:path';
import { readLocalFile } from '../../lense/local-file.mjs';
import { replaceEmails } from './text-scanning.mjs';
import { createHash, createHmac, randomBytes } from 'node:crypto';

export const sha256 = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');

// ---- Normalisation and redaction

export const GUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_DATETIME = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g; // NOSONAR: regex kept: a rewrite would change matches or captures
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const NUMERIC_DATE = /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g;
const LONG_DATE =
  /\b\d{1,2}(?:st|nd|rd|th)? (?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec) \d{4}\b/gi; // NOSONAR: regex kept: a rewrite would change matches or captures
const TIME = /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?\b/gi;
const TOKENISH = /\b[A-Za-z0-9_\-+/]{40,}={0,2}/g;
const LONG_NUMBER = /\b\d{5,}\b/g;

/** Normalise volatile and data-shaped substrings so equal structure compares equal. */
export function normalizeText(value, { origins = [] } = {}) {
  let text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  for (const origin of origins) if (origin) text = text.split(origin).join('@portal');
  return replaceEmails(text.replace(TOKENISH, '{token}').replace(GUID, '{guid}'), '{email}')
    .replace(ISO_DATETIME, '{datetime}')
    .replace(ISO_DATE, '{date}')
    .replace(LONG_DATE, '{date}')
    .replace(NUMERIC_DATE, '{date}')
    .replace(TIME, '{time}')
    .replace(LONG_NUMBER, '{n}');
}

/** Origin-relative URL with GUID/number path segments generalised and query values removed. */
/** Paging parameters whose small integer values carry no record data (kept for paging evidence). */
const PAGING_PARAMS = new Set(['count', 'page', 'top', '$top', 'pagesize', 'pageSize']);

export function redactUrl(value, { origins = [], base, keepPaging = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (/^(?:javascript|data|blob|mailto|tel):/i.test(raw)) return raw.split(':')[0].toLowerCase() + ':';
  // about:blank and its kin have an opaque origin ("null"): keep the URL itself instead of "null" + "blank".
  if (/^about:[\w-]*$/i.test(raw)) return raw.toLowerCase();
  if (raw.startsWith('#')) return '#' + normalizeText(raw.slice(1));
  let parsed;
  try {
    parsed = new URL(raw, base ?? origins[0] ?? 'https://portal.invalid');
  } catch {
    return '{invalid-url}';
  }
  const sameOrigin = origins.includes(parsed.origin) || (!/^[a-z][a-z\d+.-]*:/i.test(raw) && !raw.startsWith('//'));
  const pathname = parsed.pathname
    .split('/')
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        /* keep encoded segment */
      }
      return decoded
        .replace(GUID, '{guid}')
        .replace(/^\d{3,}$/, '{n}')
        .replace(TOKENISH, '{token}');
    })
    .join('/');
  const names = [...new Set(parsed.searchParams.keys())].sort(/* NOSONAR: preserve default string coercion */);
  const shown = (name) => {
    const valueOf = parsed.searchParams.get(name);
    return keepPaging && PAGING_PARAMS.has(name) && /^\d{1,6}$/.test(valueOf ?? '') ? valueOf : '…';
  };
  const query = names.length ? '?' + names.map((name) => `${name}=${shown(name)}`).join('&') : '';
  const fragment = parsed.hash ? '#' + normalizeText(parsed.hash.slice(1)) : '';
  return (sameOrigin ? '' : parsed.origin) + pathname + query + fragment;
}

/**
 * Live strings are saved only when they are source-derived (present in the exported portal
 * sources), equal to a local synthetic rendering, or trivially short. Everything else becomes a
 * shape plus an HMAC digest under a per-run key that is never written.
 */
export function createRedactor({ corpus = null, key = randomBytes(32), revealShort = 3 } = {}) {
  const local = new Set();
  const cache = new Map();
  const digest = (value) => createHmac('sha256', key).update(String(value)).digest('hex').slice(0, 12);
  const sourceDerived = (text) => {
    if (cache.has(text)) return cache.get(text);
    const result = Boolean(corpus && text.length >= 2 && corpus.has(text));
    cache.set(text, result);
    return result;
  };
  return {
    rememberLocal(text) {
      if (typeof text === 'string' && text) local.add(text);
    },
    /* NOSONAR: mixed return values are part of the contract */ reveal(text) {
      const value = String(text ?? '');
      const safe = (part) => {
        const residue = part.replace(/\{(?:guid|date|datetime|time|n|email|token|value|redacted|data|long:\d+)\}/g, '');
        return (
          !part || part.length <= revealShort || !/[A-Za-z0-9]/.test(residue) || local.has(part) || sourceDerived(part)
        );
      };
      if (safe(value)) return value;
      // Composed strings (for example "Page title · Site") are revealed when every part is.
      const parts = value
        .split(/(?<!\s)\s+[·|–-]\s+|,\s+/)
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length > 1 && parts.every(safe)) return value;
      return {
        redacted: true,
        length: value.length,
        words: value.split(/\s+/).filter(Boolean).length,
        digest: digest(value),
      };
    },
    digest,
    sourceDerived,
  };
}

const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

/** Whether the match at [start, end) has no letter, digit or underscore on either side. */
function atTokenBoundary(haystack, start, end) {
  // Each slice is spread into code points, so a surrogate pair next to the match counts as one character.
  const textBefore = haystack.slice(Math.max(0, start - 2), start);
  const textAfter = haystack.slice(end, end + 2);
  const before = [...textBefore].at(-1) ?? '';
  const after = [...textAfter][0] ?? '';
  return !WORD_CHARACTER.test(before) && !WORD_CHARACTER.test(after);
}

/** The first occurrence of needle at token boundaries, or -1. */
function indexAtTokenBoundary(haystack, needle) {
  for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + 1)) {
    if (atTokenBoundary(haystack, index, index + needle.length)) return index;
  }
  return -1;
}

/** Exported source text index used by the reveal policy. */
export async function loadSourceCorpus(sourceDir, { maxFileBytes = 4 * 1024 * 1024 } = {}) {
  const parts = [];
  async function walk(directory) {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || ['.git', 'node_modules', '.paqvilo', '.portalconfig'].includes(entry.name))
        continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && /\.(?:html?|ya?ml|js|json|xml|txt|liquid)$/i.test(entry.name)) {
        const stat = await fs.stat(file);
        if (stat.size <= maxFileBytes)
          parts.push(await readLocalFile(file, { root: sourceDir, maxBytes: maxFileBytes, encoding: 'utf8' }));
      }
    }
  }
  if (sourceDir) await walk(sourceDir);
  const decode = (text) =>
    text.replace(
      /&(?:nbsp|#160|amp|quot|#39|apos|lt|gt);/gi,
      (entity) =>
        ({
          '&nbsp;': ' ',
          '&#160;': ' ',
          '&amp;': '&',
          '&quot;': '"',
          '&#39;': "'",
          '&apos;': "'",
          '&lt;': '<',
          '&gt;': '>',
        })[entity.toLowerCase()],
    );
  const corpus = decode(parts.join('\n')).replace(/\s+/g, ' ');
  const lower = corpus.toLowerCase();
  const found = new Map();
  return {
    size: corpus.length,
    files: parts.length,
    has(text) {
      const needle = String(text).replace(/\s+/g, ' ').trim();
      if (!needle) return false;
      if (!found.has(needle)) {
        const exact = indexAtTokenBoundary(corpus, needle) !== -1;
        found.set(needle, exact || indexAtTokenBoundary(lower, needle.toLowerCase()) !== -1);
      }
      return found.get(needle);
    },
  };
}
