import { portalField } from './portal-field.mjs';
import { bootstrapVariant } from './platform-manifest.mjs';
import { localizedSnippet } from './portal-languages.mjs';

/**
 * The active web files bootstrap.min.css without content that a Bootstrap 5 site links all the same; their address
 * answers 404, so the page loads no Bootstrap (recorded 2026-12-24, two runs). Not recorded: a Bootstrap 3 site, which
 * links the platform's stylesheet here, and any other web file without content.
 */
export function emptyBootstrapFiles(portal) {
  if (!portal.webFilesWithoutContent?.length || bootstrapVariant(portal.settings) !== 'BootstrapV5') return [];
  return portal.webFilesWithoutContent.filter(
    (file) => /\/bootstrap\.min\.css$/i.test(file.url) && !portal.webFiles.some((other) => other.url === file.url),
  );
}

/**
 * The stylesheets the platform layout links for a page (Adxstudio StyleExtensions.ContentStyles): web files whose
 * partial URL ends with ".css" and whose parent is the page or one of its ancestors, root first, then by display
 * order. bootstrap.min.css takes its own slot: the Head/Bootstrap snippet when it exists (bootstrapSnippet), else the
 * web file of that name when observed.bootstrapStylesheet (default: the home page has one) selects it (bootstrapFile).
 * A bootstrap.min.css without content counts too on a Bootstrap 5 site (emptyBootstrapFiles).
 * The platform keeps record (creation) order, which exports do not carry; locally the order is deterministic: page
 * path root first, then display order, then name. The snippet is the one of `languageId`, as every snippet of the page.
 * Shared by the renderer and source inspection.
 */
export function contentStylesheetFiles(portal, page, languageId = null) {
  const path = [];
  const visited = new Set();
  for (
    let current = page;
    current && !visited.has(current.id);
    current = (portal.pages ?? []).find((p) => p.id === current.parentId)
  ) {
    visited.add(current.id);
    path.push(String(current.id).toLowerCase());
  }
  const parentOf = (file) => {
    const parent = portalField(file.metadata ?? {}, 'parentpageid');
    return String((parent && typeof parent === 'object' ? parent.id : parent) ?? '')
      .replace(/[{}]/g, '')
      .toLowerCase();
  };
  const isBootstrap = (entry) => entry.partial.toLowerCase() === 'bootstrap.min.css';
  const styles = [...(portal.webFiles ?? []), ...emptyBootstrapFiles(portal)]
    .map((file, index) => ({
      file,
      index,
      offset: path.indexOf(parentOf(file)),
      partial: String(portalField(file.metadata ?? {}, 'partialurl') ?? '').replace(/^\/+/, ''),
      order: Number(portalField(file.metadata ?? {}, 'displayorder') ?? 0) || 0,
      name: String(file.name ?? ''),
    }))
    .filter((entry) => entry.offset >= 0 && entry.partial.endsWith('.css'))
    .sort((a, b) => {
      const difference = b.offset - a.offset || a.order - b.order;
      if (difference) return difference;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return a.index - b.index;
    });
  const bootstrapSnippet = localizedSnippet(portal, 'Head/Bootstrap', languageId);
  // A per-site observed.bootstrapStylesheet selects the platform stylesheet or exported web file.
  // The default is the web file when the home page has one.
  const homeHasBootstrap = styles.some((entry) => entry.offset === path.length - 1 && isBootstrap(entry));
  const bootstrapMode = portal.observed?.bootstrapStylesheet ?? (homeHasBootstrap ? 'web-file' : 'platform');
  // Otherwise the platform's own stylesheet (platformBootstrapPath) applies; it belongs to the platform bundle
  // slot (lib/platform-manifest.mjs), which serves captured or local bytes, so this slot is empty.
  const bootstrapFile = bootstrapMode === 'web-file' ? (styles.find(isBootstrap)?.file ?? null) : null;
  return {
    bootstrapSnippet: bootstrapSnippet ?? null,
    bootstrapFile: bootstrapSnippet != null ? null : bootstrapFile,
    content: styles.filter((entry) => !isBootstrap(entry)).map((entry) => entry.file),
  };
}
