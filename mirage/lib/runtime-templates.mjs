import { EMBEDDED_TEMPLATES } from './liquid-builtins.mjs';
import { nameKey } from './portal-records.mjs';

// ---- Template resolution
/**
 * Local adapters for runtime templates whose native implementation is a platform control:
 * entity lists render through the shared component renderer. The embedded poll and ad templates
 * render placement placeholders that the ad and poll services fill (mirage_poll, mirage_ad).
 */
const ADAPTER_TEMPLATES = {
  entity_list: '{% entitylist key:key %}{% endentitylist %}',
};
/** Display names of managed web templates that PAC exports may contain without source. */
const MANAGED_DISPLAY_NAMES = {
  'page copy': 'page_copy',
  'page header': 'page_header',
  snippet: 'snippet',
  breadcrumbs: 'breadcrumbs',
  'layout 1 column': 'layout_1_column',
  'layout 2 column wide left': 'layout_2_column_wide_left',
  'layout 2 column wide right': 'layout_2_column_wide_right',
  'layout 3 column wide middle': 'layout_3_column_wide_middle',
  'side navigation': 'side_navigation',
  'child link list group': 'child_link_list_group',
  'weblink list group': 'weblink_list_group',
  'top navigation': 'top_navigation',
  search: 'search',
  poll: 'poll',
  ad: 'ad',
};
/**
 * Managed web templates whose output on the live platform differs from the embedded Adxstudio
 * template: the local contract nests the editable wrapper inside div.page-copy.
 * lib/observed-pagecopy-layout.mjs records explicitly captured structures.
 */
const MANAGED_SOURCES = {
  page_copy: "<div class=\"page-copy\">{% editable page 'adx_copy' type: 'html', liquid: true %}</div>",
};
const builtinSource = (name) => {
  if (Object.hasOwn(EMBEDDED_TEMPLATES, name)) return EMBEDDED_TEMPLATES[name];
  if (Object.hasOwn(ADAPTER_TEMPLATES, name)) return ADAPTER_TEMPLATES[name];
  return undefined;
};
const managedSource = (managed) => MANAGED_SOURCES[managed] ?? builtinSource(managed);

/**
 * The runtime template body an include name selects when no exported source supplies one, with the
 * same rules for inspection and rendering: an exported `record` without source uses the managed
 * template of its display name (or of its exact embedded name); without a record, the embedded or
 * adapter template of that exact name, else the managed template of the display name. Null when
 * the exported record has its own source or the runtime has no template of that name. Static
 * inspection (page-resources.mjs) reads this so both sides share one list of built-in templates.
 */
export function runtimeTemplateFallback(name, record = null) {
  if (name == null) return null;
  const text = String(name);
  if (record) {
    if (typeof record.source === 'string' && record.source.trim()) return null;
    const managed = MANAGED_DISPLAY_NAMES[nameKey(text)] ?? (builtinSource(text) === undefined ? undefined : text);
    return managed && builtinSource(managed) !== undefined
      ? { name: managed, source: managedSource(managed), origin: 'empty-export' }
      : null;
  }
  if (builtinSource(text) !== undefined) return { name: text, source: builtinSource(text), origin: 'embedded' };
  const managed = MANAGED_DISPLAY_NAMES[nameKey(text)];
  return managed && builtinSource(managed) !== undefined
    ? { name: managed, source: managedSource(managed), origin: 'managed-display-name' }
    : null;
}
