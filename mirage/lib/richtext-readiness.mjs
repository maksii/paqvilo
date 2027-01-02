/**
 * Whether the captured CKEditor is used. A capture states whether it qualified; one that took every editor file but saw no
 * hosted control (a page without a rich text column, or read without signing in) still shows the real editor. Older
 * caches must at least include languages.
 */
export function nativeRichTextReady(manifest, profile, origin) {
  const assets = (manifest?.assets ?? []).filter((asset) => !origin || asset.origin === origin);
  const paths = assets.map((asset) => asset.path ?? asset.requestedPath ?? '');
  const core = paths.some((path) => /\/ckeditor\.js(?:\?|$)/i.test(path));
  const qualified = profile?.richTextReadiness;
  if (qualified?.origin && origin && qualified.origin !== origin) return false;
  if (!core) return false;
  if (qualified?.nativeReady === true || qualified?.editorReady === true) return true;
  if (qualified?.nativeReady === false) return false;
  return paths.some((path) =>
    /\/ckeditor_latest\/lang\/(?:editor-language-resources|[a-z]{2}(?:-[a-z]{2})?)\.js(?:\?|$)/i.test(path),
  );
}
