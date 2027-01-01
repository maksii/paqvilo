// Rendering and submission must agree on the control, options and validation of each systemform field.
import { decodeXml, xmlAttributes } from './xml-text.mjs';
import { isNativeTextarea, portalField } from './portal-field.mjs';
import { choiceFieldOptions } from './dataverse-values.mjs';
import { scalarValue } from './native-component-settings.mjs';

/** Dataverse systemform XML can accompany the PAC export or be supplied in an admin schema. */
export function schemaFromFormXml(xml, { entity, title, fieldTypes = {}, lcid = 1033 } = {}) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Form XML declarations are not supported');
  if (!/<form\b/i.test(xml) || !/<\/form>/i.test(xml))
    throw new Error('A complete systemform form XML document is required');
  const attributes = (markup) =>
    Object.fromEntries(xmlAttributes(markup).map(([name, value]) => [name, decodeXml(value)]));
  const label = (body) => {
    const labels = [...body.matchAll(/<label\b([^>]*)>/gi)].map((m) => attributes(m[1]));
    return (labels.find((l) => Number(l.languagecode) === Number(lcid)) ?? labels[0])?.description;
  };
  const fields = [];
  for (const cell of xml.matchAll(/<cell\b([^>]*)(?<!\/)>([\s\S]*?)<\/cell>/gi)) {
    const control = /<control\b([^>]*)>/i.exec(cell[2]);
    if (!control) continue;
    const attrs = attributes(control[1]);
    const name = attrs.datafieldname;
    if (!name) continue;
    if (!/^[a-z]\w*$/i.test(name)) throw new Error(`Invalid form field ${name}`);
    const config = typeof fieldTypes[name] === 'object' ? fieldTypes[name] : { type: fieldTypes[name] };
    const cellAttrs = attributes(cell[1]);
    fields.push({
      name,
      id: attrs.id ?? name,
      label: label(cell[2]) ?? name,
      type: config.type ?? 'text',
      readOnly: attrs.disabled === 'true',
      hidden: cellAttrs.visible === 'false',
      ...(Number(cellAttrs.rowspan) === 1 && isNativeTextarea(config) ? { rowspan: 1 } : {}),
      ...config,
    });
  }
  if (!fields.length) throw new Error('Form XML has no bound control fields');
  return { entity, title, fields, source: 'systemform-xml' };
}

/** The lookup's exported default for both dropdown rendering and form submission. */
export function formLookupView(field, entity, metadata) {
  if (field.lookupView?.entity === entity) return field.lookupView;
  return (metadata?.views ?? []).find(
    (candidate) =>
      candidate.entity === entity && candidate.queryType === 64 && candidate.isDefault && candidate.fetchXml,
  );
}

// A rich text column whose FormXml binds only the rich text editor renders the plain native textarea; the editor renders
// when the form's attribute metadata gives the column code component style (756150001). Hosted capture F2 (2026-11-27,
// runs a and b of choices and choices-rte): the platform then hosts MscrmControls.RichTextEditorV2.RichTextEditorControlV2.
const CODE_COMPONENT_STYLE = 756150001;

/** The field as its form renders it: without its rich text editor binding unless `metadataRow` enables the code component. */
export function formRichTextField(field, metadataRow) {
  if (!field?.richText || Number(portalField(metadataRow ?? {}, 'controlstyle')) === CODE_COMPONENT_STYLE) return field;
  const plain = { ...field };
  delete plain.richText;
  return plain;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ export function nativeControlKind(field) {
  const type = String(field.dataverseType ?? '').toLowerCase();
  if (field.richText) return 'richtext';
  if (field.type === 'lookup' || /^(lookup|customer|owner)$/.test(type)) return 'lookup';
  if (type === 'multiselectpicklist') return 'multiselect';
  if (type === 'file' || type === 'image') return type;
  if (/^(state|status)$/.test(type)) return type;
  if (type === 'picklist' || (field.options?.length && !/^(bit|boolean)$/.test(type) && field.type !== 'boolean'))
    return 'picklist';
  if (/^(bit|boolean)$/.test(type) || field.type === 'boolean' || field.type === 'checkbox') return 'boolean';
  if (type === 'datetime' || ['date', 'datetime-local'].includes(field.type)) return 'datetime';
  if (/^(int|integer|bigint)$/.test(type)) return 'integer';
  if (type === 'decimal') return 'decimal';
  if (/^(float|double)$/.test(type)) return 'double';
  if (type === 'money') return 'money';
  if (isNativeTextarea(field, type)) return 'textarea';
  if (field.type === 'number') return 'integer';
  if (field.type === 'email' || String(field.format ?? '').toLowerCase() === 'email') return 'email';
  return 'text';
}

const boundFormChoice = Symbol('boundFormChoice');

// The native control kind each choice column type binds to its global choice through.
const BOUND_CHOICE_CONTROLS = { picklist: 'picklist', multiselectpicklist: 'multiselect' };

/** Use published options for an authored native choice or choices field with a bound Dataverse column. */
export function formChoiceField(field, column, globalChoices, lcid) {
  const control = BOUND_CHOICE_CONTROLS[column?.dataverseType];
  if (
    !control ||
    !column.globalOptionSet ||
    !globalChoices ||
    field.codeComponent ||
    nativeControlKind(field) !== control
  )
    return field;
  const options = choiceFieldOptions({ ...column, options: field.options }, globalChoices, lcid);
  return { ...field, options, [boundFormChoice]: true };
}

export function acceptsFormChoice(field, value) {
  if (field[boundFormChoice] && !Number.isSafeInteger(value)) return false;
  if (!field[boundFormChoice] && !field.options?.length) return true;
  return field.options.some((option) => Number(option.value) === Number(value));
}

/** The first posted value of a bound choices field outside its effective options, or null when every value is listed. */
export function rejectedFormChoices(field, value) {
  // Dataverse refuses a value outside the column's options, its own or its bound global choice's (hosted F2).
  if (!field[boundFormChoice] && !field.options?.length) return null;
  return (
    multiSelectValues(value).find(
      (item) =>
        !/^-?\d+$/.test(item) ||
        !Number.isSafeInteger(Number(item)) ||
        !field.options.some((option) => Number(option.value) === Number(item)),
    ) ?? null
  );
}

/** Selected option values of a multi-select column: a record array, a comma list or the control's posted JSON array. */
export function multiSelectValues(current) {
  if (Array.isArray(current)) return current.map((item) => String(scalarValue(item)));
  const text = String(scalarValue(current) ?? '').trim();
  if (text.startsWith('[')) {
    try {
      return JSON.parse(text).map((item) => String(item && typeof item === 'object' ? item.Value : item));
    } catch {
      return [];
    }
  }
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

// The supported range of each Dataverse number column type (Microsoft.Xrm.Sdk.Metadata IntegerAttributeMetadata,
// DecimalAttributeMetadata, DoubleAttributeMetadata and MoneyAttributeMetadata MinSupportedValue/MaxSupportedValue).
const SUPPORTED_NUMBER_RANGE = {
  integer: [-2147483648, 2147483647],
  decimal: [-100000000000, 100000000000],
  double: [-100000000000, 100000000000],
  money: [-922337203685477, 922337203685477],
};

/**
 * The [minimum, maximum] a native number field validates. Dataverse metadata always carries both bounds, so a bound
 * the exported metadata omits beside a configured one is the column type's supported limit.
 */
export function nativeRangeBounds(field) {
  const bounds = [field.minimum ?? field.minValue, field.maximum ?? field.maxValue].map((value) =>
    value === '' || value == null ? null : value,
  );
  if (bounds.every((value) => value == null)) return bounds;
  const supported =
    String(field.dataverseType ?? '').toLowerCase() === 'bigint'
      ? null
      : SUPPORTED_NUMBER_RANGE[nativeControlKind(field)];
  return supported ? bounds.map((value, index) => value ?? supported[index]) : bounds;
}

export function numberBoxFormatter(locale, precision) {
  return new Intl.NumberFormat(locale, {
    numberingSystem: 'latn',
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
  });
}

/** Native numeric range messages use the column's exported decimal precision. */
export function nativeRangeMessage(field, locale) {
  const control = nativeControlKind(field);
  const precision =
    Number.isInteger(field.precision) && field.precision >= 0 && field.precision <= 100 ? field.precision : null;
  // Each bound is formatted on its own; whole numbers keep their digits ungrouped in every language (captured).
  const formatter = locale && precision != null && control !== 'integer' ? numberBoxFormatter(locale, precision) : null;
  const [lower, upper] = nativeRangeBounds(field).map((value) => {
    if (value == null) return '';
    if (formatter && Number.isFinite(Number(value))) return formatter.format(String(value));
    if (precision != null && control !== 'integer') return Number(value).toFixed(precision);
    return String(value);
  });
  const label = field.label ?? field.name;
  return locale === 'de-DE'
    ? `${label} muss einen Wert zwischen ${lower} und ${upper} haben.`
    : `${label} must have a value between ${lower} and ${upper}.`;
}

/** The native format validator copy of a number field (IntegerValidator/FloatValidator) in the page language. */
export function nativeNumberFormatMessage(field, locale, control = nativeControlKind(field)) {
  const label = field.label ?? field.name;
  if (locale === 'de-DE') {
    const kind = { integer: 'ganzzahliger Wert', double: 'Gleitkommawert' }[control] ?? 'Dezimalwert';
    return `${label} muss ein gültiger ${kind} sein.`;
  }
  const kind = { integer: 'integer', double: 'floating-point' }[control] ?? 'decimal';
  return `${label} must be a valid ${kind} value.`;
}

/** The exported Dataverse format takes precedence over the generic input type. */
export function nativeDateOnly(field) {
  const format = String(field.format ?? '').toLowerCase();
  return (
    !/^(datetime|dateandtime)$/.test(format) &&
    (/dateonly/i.test(field.dateTimeBehavior ?? field.behavior ?? format) ||
      /^(date|dateonly)$/.test(format) ||
      field.type === 'date' ||
      String(field.dataverseType).toLowerCase() === 'datetime')
  );
}

/** The stock date picker's format message. The platform leaves its second placeholder unfilled (hosted captures). */
export const dateFormatMessage = (label) => `${label} must have a valid date format. Example: {1}`;
