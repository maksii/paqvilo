import { portalField } from './portal-field.mjs';
import { formMetadataRows } from './form-schema-fallback.mjs';
import { findRichTextResource } from './richtext-config.mjs';
import { savedText } from '../../lense/local-file.mjs';
import { webFileBytesSync } from './web-file-source.mjs';
import { siteSetting } from './redirects.mjs';

const truthy = (value) => value === true || /^(true|1)$/i.test(String(value ?? ''));
const CODE_COMPONENT_STYLE = 756150001;
const SAFE_HTML_SETTING = 'Site/DisableFormDataSafeHtmlValidation';
/** The only image column that the portal's address answers for the editor (RICH_TEXT_IMAGE, admin-origin.mjs). */
export const RICH_TEXT_IMAGE_ENTITY = Object.freeze({ entitySet: 'msdyn_richtextfiles', column: 'msdyn_imageblob' });

/** The column of the same table for a text or PDF file (RICH_TEXT_FILE, admin-origin.mjs). */
export const RICH_TEXT_FILE_COLUMN = 'msdyn_fileblob';

/** The `<entity set>.<column>` of a configuration's own imageEntity, which Mirage cannot show; null for the standard one. */
export function ownImageEntity(configuration) {
  if (truthy(configuration?.disableImages)) return null;
  const { entitySet, column } = RICH_TEXT_IMAGE_ENTITY;
  const image = configuration?.imageEntity ?? {};
  const named = `${image.imageEntityName ?? entitySet}.${image.imageFileAttributeName ?? column}`;
  return named.toLowerCase() === `${entitySet}.${column}` ? null : named;
}

/** The configuration file of a rich text column and its own image entity; null without one or when it cannot be read. */
function ownImageFile(portal, configUrl) {
  try {
    const resource = findRichTextResource(portal, configUrl);
    if (!resource) return null;
    const entity = ownImageEntity(JSON.parse(savedText(webFileBytesSync(resource).toString('utf8'), resource.name)));
    return entity && { entity, file: resource.name };
  } catch {
    // An unreadable configuration is refused with its reason when the form renders (RICHTEXT_CONFIG_INVALID).
    return null;
  }
}

const styledAsComponent = (rows, name) =>
  rows.some(
    (row) =>
      String(portalField(row, 'attributelogicalname')).toLowerCase() === name.toLowerCase() &&
      Number(portalField(row, 'controlstyle')) === CODE_COMPONENT_STYLE,
  );

/**
 * The columns whose rich text editor cannot save: its images go where Mirage does not serve them, or the site refuses its
 * markup. With Site/DisableFormDataSafeHtmlValidation false the element that the editor writes around every changed value
 * is refused (recorded 2026-12-24, two runs).
 */
export function richTextImageFindings(portal, schemas) {
  const layouts = [
    ...(portal.forms ?? []).map((form) => ({
      component: 'entityform',
      form,
      fields: (schemas[form.id] ?? schemas[form.name])?.fields,
      rows: () => formMetadataRows(portal, form),
    })),
    ...(portal.advancedForms ?? []).flatMap((form) =>
      ((schemas[form.id] ?? schemas[form.name])?.steps ?? []).map((step) => ({
        component: 'webform',
        form,
        fields: step.fields,
        rows: () => formMetadataRows(portal, null, step.stepId),
      })),
    ),
  ];
  const safeHtml = /^\s*false\s*$/i.test(String(siteSetting(portal, SAFE_HTML_SETTING) ?? ''));
  return layouts.flatMap(({ component, form, fields, rows }) =>
    (fields ?? []).flatMap((field) => {
      const own = field.richText?.configUrl && ownImageFile(portal, field.richText.configUrl);
      const refused = safeHtml && field.richText;
      if (!(own || refused) || !styledAsComponent(rows(), field.name)) return [];
      const place = { severity: 'warning', component, form: form.name, field: field.name };
      return [
        refused && {
          code: 'RICHTEXT_REFUSED_BY_SAFE_HTML',
          ...place,
          setting: SAFE_HTML_SETTING,
          message: `Form '${form.name}', column ${field.name}: ${SAFE_HTML_SETTING} is false, so the form refuses every value that an author changes in the rich text editor, as a live site does. Remove the setting or set it to true.`,
        },
        own && {
          code: 'RICHTEXT_IMAGE_ENTITY_UNSUPPORTED',
          ...place,
          setting: 'imageEntity',
          message: `Form '${form.name}', column ${field.name}: imageEntity in ${own.file} stores images in ${own.entity}. Mirage serves only ${RICH_TEXT_IMAGE_ENTITY.entitySet}.${RICH_TEXT_IMAGE_ENTITY.column}, so its rich text editor refuses images in this column.`,
        },
      ].filter(Boolean);
    }),
  );
}
