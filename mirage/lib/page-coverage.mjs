// Which pages of the export a runtime has answered since it started, and which web templates those answers rendered
// (simulator.pageCoverage(), GET /_sim/api/page-coverage). Only counts are kept, one per page and template.
import { isPublishedPage } from './page-access.mjs';

const key = (id) => String(id).toLowerCase();

export function createPageCoverage() {
  const pages = new Map(),
    templates = new Map();
  const count = (map, id) => map.set(key(id), (map.get(key(id)) ?? 0) + 1);
  return {
    /** A rendered page was sent: `page` is the page of the export, `templateIds` its rendered web templates. */
    answered(page, templateIds) {
      if (page?.id == null) return;
      count(pages, page.id);
      for (const id of new Set(templateIds)) count(templates, id);
    },
    report(portal) {
      const pageRows = portal.pages.map((page) => ({
        id: page.id,
        name: page.name ?? null,
        url: page.url ?? null,
        published: isPublishedPage(portal, page),
        opened: pages.get(key(page.id)) ?? 0,
      }));
      // The import lists a template by its ID and by its name.
      const templateRows = [...new Set(Object.values(portal.templates ?? {}))].map((template) => ({
        id: template.id,
        name: template.name ?? null,
        rendered: templates.get(key(template.id)) ?? 0,
      }));
      return {
        pages: { total: pageRows.length, opened: pageRows.filter((row) => row.opened).length, items: pageRows },
        templates: {
          total: templateRows.length,
          rendered: templateRows.filter((row) => row.rendered).length,
          items: templateRows,
        },
      };
    },
  };
}

/** What happened between two reports of one runtime, as the acceptance report shows it: counts, and what is missing. */
export function coverageBetween(before, after) {
  const section = (name, counter) => {
    const earlier = new Map(before[name].items.map((row) => [key(row.id), row[counter]]));
    const reached = (row) => row[counter] > (earlier.get(key(row.id)) ?? 0);
    const { items } = after[name];
    return {
      total: items.length,
      [counter]: items.filter(reached).length,
      missing: items.filter((row) => !reached(row)),
    };
  };
  const pages = section('pages', 'opened'),
    templates = section('templates', 'rendered');
  return {
    pages: {
      total: pages.total,
      opened: pages.opened,
      notOpened: pages.missing.map(({ name, url, published }) => ({ name, url, published })),
    },
    templates: {
      total: templates.total,
      rendered: templates.rendered,
      notRendered: templates.missing.map(({ name }) => name),
    },
  };
}
