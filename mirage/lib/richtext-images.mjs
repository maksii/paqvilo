import { portalField } from './portal-field.mjs';
import { formMetadataRows } from './form-schema-fallback.mjs';
import { findRichTextResource } from './richtext-config.mjs';
import { savedText } from '../../lense/local-file.mjs';
import { webFileBytesSync } from './web-file-source.mjs';

const truthy = (value) => value === true || /^(true|1)$/i.test(String(value ?? ''));
const CODE_COMPONENT_STYLE = 756150001;
/** The only image column that the portal's address answers for the editor (RICH_TEXT_IMAGE, admin-origin.mjs). */
export const RICH_TEXT_IMAGE_ENTITY = Object.freeze({ entitySet: 'msdyn_richtextfiles', column: 'msdyn_imageblob' });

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

/** The columns whose rich text editor is configured to store its images where Mirage does not serve them. */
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
  return layouts.flatMap(({ component, form, fields, rows }) =>
    (fields ?? []).flatMap((field) => {
      const own = field.richText?.configUrl && ownImageFile(portal, field.richText.configUrl);
      if (!own || !styledAsComponent(rows(), field.name)) return [];
      return [
        {
          code: 'RICHTEXT_IMAGE_ENTITY_UNSUPPORTED',
          severity: 'warning',
          component,
          form: form.name,
          field: field.name,
          setting: 'imageEntity',
          message: `Form '${form.name}', column ${field.name}: imageEntity in ${own.file} stores images in ${own.entity}. Mirage serves only ${RICH_TEXT_IMAGE_ENTITY.entitySet}.${RICH_TEXT_IMAGE_ENTITY.column}, so its rich text editor refuses images in this column.`,
        },
      ];
    }),
  );
}
