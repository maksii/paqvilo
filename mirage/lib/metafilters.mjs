// Metadata filters of entity lists (adx_filter_definition): the filter groups parsed from a list's definition, and the
// options of those groups with the ones the mf query selects checked. Pure functions over the definition text; they do
// no I/O and import nothing from the list, Liquid or server modules.
import { DataError } from './data-error.mjs';

/** The definition as a JSON object. A malformed definition fails as malformed grid settings do. */
function parseDefinition(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new DataError('Grid filter definition JSON is malformed', 501, 'GRID_SETTINGS_INVALID');
  }
}

/** Whether the definition asks for distinct rows; its query does once a filter is chosen. */
export const metaFilterDistinct = (definition) => parseDefinition(definition).distinct === true;

/** The table a definition filters, in lower case. */
export const metaFilterDefinitionEntity = (definition) =>
  String(parseDefinition(definition).entity?.name ?? '').toLowerCase();

/**
 * The link of a lookup group that holds its name, its view and its conditions. The list editor writes them on the link to
 * the filtered table: the group's own link for a lookup, and for a many-to-many relationship the one inside the link to
 * the intersect table.
 */
export const filterLink = (node) => (node.intersect === true ? (node.links?.[0] ?? {}) : node);

/** Metadata filter definition (adx_filter_definition) applied from the serialized "mf" query. */
export function metaFilterGroups(definition) {
  const parsed = parseDefinition(definition || '{}');
  const entity = parsed.entity ?? {};
  const groups = [];
  for (const filter of entity.filters ?? []) groups.push({ kind: 'filter', node: filter });
  for (const link of entity.links ?? []) groups.push({ kind: 'link', node: link });
  return groups
    .map(({ kind, node }) => ({
      kind,
      node,
      id: String(node['adx.id'] ?? ''),
      label: filterLink(node)['adx.uiname'] ?? node['adx.attribute'] ?? '',
      order: Number(node['adx.uiorder'] ?? 0),
      type: node['adx.filtertype'] ?? '',
      selectionMode: node['adx.uiselectionmode'] ?? (node['adx.filtertype'] === 'textfilter' ? 'Text' : 'Multiple'),
    }))
    .sort((a, b) => a.order - b.order);
}

/** The column of a dynamic filter group. */
export const dynamicFilterColumn = (node) => node['adx.attribute'] ?? node.conditions?.[0]?.attribute;

/**
 * Whether the page shows no filter panel for these groups: one of them is a dynamic filter on a choices (multi-select)
 * column. The other groups are gone with it (recorded 2026-12-24, two runs). `fields` are the columns of the list's table.
 */
export const hidesFilterPanel = (groups, fields) =>
  groups.some(
    ({ type, node }) =>
      type === 'dynamicpicklistset' &&
      /^multiselectpicklist$/i.test(fields?.[dynamicFilterColumn(node)]?.dataverseType ?? ''),
  );

const selectedValues = (params, id) =>
  params
    .getAll(id)
    .map((value) => value.trim())
    .filter(Boolean);
/** The nodes a group offers as options: a link group keeps them in its static filter, the others on the node itself. */
export const filterOptionNodes = (group) => {
  const holder = group.kind === 'link' ? (filterLink(group.node).filters?.[0] ?? {}) : group.node;
  if (holder.conditions?.length) return holder.conditions;
  return group.kind === 'link' ? [] : (holder.filters ?? []);
};

/** A condition the visitor types a value for (adx:uiinputtype="text"); the others are options the definition fixes. */
export const isTextCondition = (node) => node['adx.uiinputtype'] === 'text';

/** A date filter has one input per condition. Even an empty bound occupies its place in the submitted group. */
export function isDateGroup(group) {
  if (group.type !== 'fetchfilter') return false;
  if (group.node['adx.uiinputtype'] === 'date') return true;
  const conditions = filterOptionNodes(group);
  return conditions.length > 0 && conditions.every((node) => node['adx.uiinputtype'] === 'date');
}

/** A condition that takes its value from the chosen record or choice (adx:uiinputtype="dynamic"). */
export const isDynamicCondition = (node) => node['adx.uiinputtype'] === 'dynamic';

/** Whether a group lists the choices of a column or the rows of a view instead of options of the definition. */
export const isDynamicGroup = (group) => {
  if (group.type === 'dynamicpicklistset') return true;
  const [first] = filterOptionNodes(group);
  return Boolean(first && isDynamicCondition(first) && (group.kind === 'link' || group.node['adx.attribute']));
};

// A range is named by its own name, else by the values of its two ends.
const optionLabel = (node) =>
  String(
    node.uiname ??
      node['adx.uiname'] ??
      (node.conditions ? node.conditions.map(optionLabel).join(' - ') : node.value) ??
      '',
  );

function filterOptionType(node, date) {
  if (date) return 'date';
  return isTextCondition(node) ? 'text' : 'option';
}

/** The options the definition itself holds, including the text and date inputs. */
export function definedFilterOptions(group) {
  const date = isDateGroup(group);
  return filterOptionNodes(group).map((node, index) => ({
    id: String(node['adx.id'] ?? (date ? index : '')),
    label: optionLabel(node),
    type: filterOptionType(node, date),
  }));
}

/** What the text box of a group shows: everything the mf query posts for the group, as the platform joins it. */
export const filterText = (params, id) => selectedValues(params, id).join(',');

function optionGroup(group, params, dynamicOptions) {
  const info = { id: group.id, label: group.label, selection_mode: group.selectionMode };
  if (isDateGroup(group)) {
    const dates = params.getAll(group.id);
    const options = definedFilterOptions(group).map((option, index) => ({
      ...option,
      text: dates[index] ?? '',
      checked: false,
    }));
    return { ...info, options };
  }
  const selected = selectedValues(params, group.id);
  const options =
    group.type === 'textfilter'
      ? [{ id: group.id, label: group.label, type: 'text', text: selected[0] ?? '', checked: selected.length > 0 }]
      : (dynamicOptions?.map((option) => ({ ...option, type: 'dynamic' })) ?? definedFilterOptions(group)).map(
          ({ id, label, type }) => ({
            id,
            label,
            type,
            text: type === 'text' ? filterText(params, group.id) : null,
            checked: selected.includes(id),
          }),
        );
  return { ...info, options };
}

/**
 * The filter groups of a definition, each option checked when the mf query (a serialized query string) selects it.
 * `dynamicOptions` holds the { id, label } options of the dynamic groups (isDynamicGroup) by group id, where the host
 * has read them; a group without them lists what the definition holds.
 */
export function metaFilterOptionGroups(definition, query, dynamicOptions = new Map()) {
  const params = new URLSearchParams(query ?? '');
  return metaFilterGroups(definition).map((group) => optionGroup(group, params, dynamicOptions.get(group.id)));
}
