// Which texts of a hosted site its pages write for everybody. The pages, page templates and bindings are those of the export;
// the page copies, web templates and snippets are the hosted ones. What the export does not place on a page is not decided.
import { visitorAccess } from './page-access.mjs';
import { resolvePageResources } from './page-resources.mjs';
import { effectiveSnippetRecords, pageSnippetRank } from './page-snippets.mjs';
import { portalField, portalRecordId } from './portal-field.mjs';
import { pageTemplateInactive } from './portal-records.mjs';

const RULE = 'webpageaccesscontrolrule';
const PROBE = 'rendered-text:';
const textOf = (record, field) => String(portalField(record, field) ?? '');
/** The name of a text: the kind and the ID of its record. */
export const placeOf = (kind, { id }) => `${kind}/${id}`;
const isActive = (record) => Number(record.statecode ?? 0) !== 1;

/** A page or one of its language copies with the hosted texts, or null when the hosted site has no such active record. */
function hostedCopy(copy, root, { pages, pageTemplates, probed }) {
  const record = pages.get(portalRecordId(copy.metadata?.id ?? root.id));
  if (!record) return null;
  const pageTemplateId = portalRecordId(portalField({ ...root, ...record }, 'pagetemplateid')) || null;
  // Without its template nothing tells what the page writes.
  if (pageTemplateId && !pageTemplates.has(pageTemplateId)) return null;
  const state = portalField({ ...root, ...record }, 'publishingstateid');
  return {
    ...copy,
    pageTemplateId,
    metadata: state === null ? copy.metadata : { ...copy.metadata, adx_publishingstateid: state },
    html: probed('webpage', record, 'copy'),
    css: textOf(record, 'customcss'),
    js: textOf(record, 'customjavascript'),
  };
}

/** The pages with their hosted parents. A page whose parent is not there is made its own, which no visitor may read. */
function withParents(pages, records) {
  const known = new Set(pages.map(({ id }) => id));
  return pages.map((page) => {
    const parentId = portalRecordId(portalField(records.get(portalRecordId(page.id)), 'parentpageid', page.parentId));
    return { ...page, parentId: !parentId || known.has(parentId) ? parentId : page.id };
  });
}

/** The portal of the export with the texts of the hosted site, where each text in `places` ends in an output of its own. */
function hostedPortal(portal, read, places) {
  const active = (kind) => (read.get(kind) ?? []).filter(isActive);
  const probed = (kind, record, field) => {
    const place = placeOf(kind, record);
    return textOf(record, field) + (places.has(place) ? `{{ settings['${PROBE}${place}'] }}` : '');
  };
  const pages = new Map(active('webpage').map((record) => [record.id, record]));
  const pageTemplates = new Set((portal.pageTemplates ?? []).map(({ id }) => portalRecordId(id)));
  const facts = { pages, pageTemplates, probed };
  const templates = active('webtemplate').flatMap((record) => {
    const { id, name } = record;
    const template = { id, name, source: probed('webtemplate', record, 'source'), metadata: { id, name } };
    return [
      [id, template],
      [name, template],
    ];
  });
  const snippets = active('contentsnippet').map((record) => ({
    id: record.id,
    name: record.name,
    kind: 'contentsnippet',
    value: probed('contentsnippet', record, 'value'),
    contentsnippetlanguageid: record.languageId,
  }));
  const fallback = portalField(portal.website ?? {}, 'defaultlanguage');
  const valuesIn = (language) => {
    const rank = pageSnippetRank(language, fallback);
    const winners = effectiveSnippetRecords(snippets, language, fallback, rank).records();
    return Object.fromEntries(winners.map(({ name, value }) => [name, value]));
  };
  const languages = new Set(snippets.map((record) => record.contentsnippetlanguageid).filter(Boolean));
  const rules = active(RULE).map((record) => ({ ...record, kind: RULE }));
  const kept = (portal.records ?? []).filter(({ kind }) => kind !== 'contentsnippet' && kind !== RULE);
  const hostedPages = (portal.pages ?? []).flatMap((page) => {
    const root = pages.get(portalRecordId(page.id));
    const copy = root && hostedCopy(page, root, facts);
    if (!copy) return [];
    const translations = Object.entries(page.translations ?? {})
      .map(([language, item]) => [language, hostedCopy(item, root, facts)])
      .filter(([, item]) => item);
    return [{ ...copy, translations: Object.fromEntries(translations) }];
  });
  return {
    ...portal,
    templates: Object.fromEntries(templates),
    records: [...kept, ...rules, ...snippets],
    snippets: valuesIn(portal.selectedLanguageId),
    snippetTranslations: Object.fromEntries([...languages].map((language) => [language, valuesIn(language)])),
    pages: withParents(hostedPages, pages),
  };
}

/** Whether a visitor who is not signed in may read a page, by the rules and the publishing states of this portal. */
function publicPages(portal, languageId) {
  // Only web files have dates.
  const access = visitorAccess(portal, {}, { languageId, now: 0 });
  const pages = new Map((portal.pages ?? []).map((page) => [page.id, page]));
  return ({ id }) => {
    const { allowed, diagnostics } = access.target(pages.get(id));
    return allowed && !diagnostics.some(({ code }) => code === 'PUBLISHING_STATE_UNRESOLVED');
  };
}

/** Whether the rules of the hosted site were read, each with the page that it protects. */
const areRulesKnown = (rules) => Boolean(rules?.every((rule) => !isActive(rule) || portalField(rule, 'webpageid')));

/**
 * Those of `places` (placeOf) whose text a page of the hosted site always writes for everybody, by the graph that
 * `mirage inspect` walks: not only in one branch or loop, and not a text that no page includes. A page counts when a visitor
 * who is not signed in may read it, by the export and by the hosted site. `read` holds the hosted records by kind.
 */
export function renderedPlaces(portal, read, places) {
  const wanted = new Set(places);
  const rendered = new Set();
  if (!areRulesKnown(read.get(RULE))) return rendered;
  const hosted = hostedPortal(portal, read, wanted);
  const copies = hosted.pages.flatMap(({ translations }) => Object.keys(translations));
  const languages = [null, ...new Set([...copies, ...Object.keys(hosted.snippetTranslations)])];
  const pages = hosted.pages.filter((page) => !pageTemplateInactive(hosted, page));
  for (const languageId of languages) {
    const isPublic = [portal, hosted].map((each) => publicPages(each, languageId));
    for (const page of pages.filter((each) => isPublic.every((test) => test(each)))) {
      if (rendered.size === wanted.size) return rendered;
      for (const { kind, reference, certainty } of resolvePageResources(hosted, page.url, { languageId }).usages)
        if (kind === 'setting' && certainty === 'declared' && reference.startsWith(PROBE))
          rendered.add(reference.slice(PROBE.length));
    }
  }
  return rendered;
}
