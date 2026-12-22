import { effectiveSnippetRecords, pageSnippetRank, portalField } from './importer.mjs';

/** The snippet records that a page of the portal shows in a website language, as portal-languages.mjs reads their values. */
export function pageSnippetRecords(portal, languageId) {
  const records = portal.records ?? [];
  const website = portal.website ?? records.find((record) => record.kind === 'website') ?? {};
  const fallback = portalField(website, 'defaultlanguage');
  return effectiveSnippetRecords(records, languageId, fallback, pageSnippetRank(languageId, fallback));
}
