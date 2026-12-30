import { portalField, portalRecordId as id } from './portal-field.mjs';

/**
 * Order of preference between content snippets that share a name: a snippet in the selected
 * language, else one without a language (Content Snippet Language left blank), else one in the
 * site's default language, else any other. Higher ranks sort later and win, because the
 * importer keeps the last value per name; equal ranks keep export order. Microsoft Learn
 * ("Customize content by using content snippets", "Enable multiple-language website support")
 * documents the snippet language column but states no fallback order; this order is a
 * deterministic local model, not native evidence.
 */
export function snippetLanguageRank(languageId, defaultLanguageId = null) {
  const selected = id(languageId),
    fallback = id(defaultLanguageId);
  return (record) => {
    const language = id(portalField(record, 'contentsnippetlanguageid'));
    if (selected && language === selected) return 3;
    if (!language) return 2;
    if (fallback && language === fallback) return 1;
    return 0;
  };
}

/**
 * Order of preference on a page in `languageId`: a snippet in that language, else the one the site's default language
 * shows (snippetLanguageRank for that language). A local model as well: no hosted page has settled the order.
 */
export function pageSnippetRank(languageId, defaultLanguageId) {
  const selected = id(languageId),
    rank = snippetLanguageRank(defaultLanguageId, defaultLanguageId);
  return (record) => (selected && id(portalField(record, 'contentsnippetlanguageid')) === selected ? 4 : rank(record));
}

const websiteDefaultLanguage = (records) =>
  portalField(records.find((record) => record.kind === 'website') ?? {}, 'defaultlanguage');

/** Shared effective snippet identity: per name the record of the highest rank. */
export function effectiveSnippetRecords(
  records,
  languageId,
  defaultLanguageId = websiteDefaultLanguage(records),
  rank = snippetLanguageRank(languageId, defaultLanguageId),
) {
  const winners = new Map(),
    exact = new Map();
  const rows = records
    .filter((record) => record.kind === 'contentsnippet' && Number(portalField(record, 'statecode', 0)) !== 1)
    .sort((a, b) => rank(a) - rank(b));
  const names = (record) => [String(record.name), record._originalName ?? String(record.name)];
  for (const record of rows) for (const name of names(record)) exact.set(name, record);
  for (const name of rows.toSorted((a, b) => rank(b) - rank(a)).flatMap(names))
    if (!winners.has(name.toLowerCase())) winners.set(name.toLowerCase(), exact.get(name));
  // Names that differ only in case are one snippet: a record in a selected language (rank 3 and above) wins before the
  // exact spelling of a lower one.
  const resolve = (name) => {
    const same = exact.get(String(name)),
      best = winners.get(String(name).toLowerCase());
    return same && (rank(best) < 3 || rank(same) === rank(best)) ? same : best;
  };
  Object.defineProperty(winners, 'resolve', { value: resolve });
  Object.defineProperty(winners, 'records', { value: () => [...new Set(exact.values())] });
  return winners;
}

/** The snippet records that a page of the portal shows in a website language, as portal-languages.mjs reads their values. */
export function pageSnippetRecords(portal, languageId) {
  const records = portal.records ?? [];
  const website = portal.website ?? records.find((record) => record.kind === 'website') ?? {};
  const fallback = portalField(website, 'defaultlanguage');
  return effectiveSnippetRecords(records, languageId, fallback, pageSnippetRank(languageId, fallback));
}
