// Resolve a form's record and initial field values from the current visitor, session history and URL.
import { canonicalId, componentError, scalarValue, fieldOf, truthy } from './native-component-settings.mjs';
import { nativeControlKind } from './native-form-fields.mjs';

const savedStep = (session, stepId) =>
  session?.history.find((entry) => canonicalId(entry.stepId) === canonicalId(stepId));

export function sessionRecord(session, stepId) {
  return savedStep(session, stepId)?.recordId ?? null;
}
/** The steps this session saved before `stepId` (every saved step when it has not saved that one). */
function stepsSavedBefore(session, stepId) {
  const history = session?.history ?? [];
  const index = history.findIndex((entry) => canonicalId(entry.stepId) === canonicalId(stepId));
  return index >= 0 ? history.slice(0, index) : history;
}
/** The record of the step saved before `stepId` (or the latest saved step) in this session. */
function previousSessionRecord(session, stepId) {
  return [...stepsSavedBefore(session, stepId)].reverse().find((entry) => entry.recordId)?.recordId ?? null;
}
/** What the first step of the session saved ({ stepId, recordId, entity, inserts }), for a step after it; else null. */
function firstSavedStep(session, schema) {
  const [first] = stepsSavedBefore(session, schema.stepId);
  return first?.recordId ? first : null;
}
/**
 * The row an insert step edits instead of making one: the row it saved already, or the one of an inserting first step on
 * the same table (recorded 2027-01-02, two runs each on two hosted sites, with Edit Existing Record Permitted on).
 */
export function insertStepRecord(session, schema) {
  const own = sessionRecord(session, schema.stepId);
  if (own) return own;
  const first = firstSavedStep(session, schema);
  const sameTable = first?.inserts && canonicalId(first.entity) === canonicalId(schema.entity);
  const permitted = String(fieldOf(schema.metadata ?? {}, 'editexistingrecordpermitted') ?? true);
  return sameTable && !/^(?:false|0)$/i.test(permitted) ? first.recordId : null;
}
/** A query parameter of a multistep form page; the letter case of its name does not matter. */
function stepParameter(params, name) {
  if (params[name] != null) return params[name];
  const wanted = name.toLowerCase();
  return Object.entries(params).find(([key]) => key.toLowerCase() === wanted)?.[1];
}

export const FORM_MODE = { insert: 100000000, edit: 100000001, readOnly: 100000002 };

/** Locate the form record from the native record source settings. */
/* NOSONAR: preserve asynchronous lifecycle and concurrent operation ordering */ export async function resolveFormRecord({
  kind,
  definition,
  schema,
  metadata: _metadata,
  context,
  readProvider,
  store,
  identity,
  modal,
  session,
}) {
  const mode = Number(schema.mode ?? definition?.mode ?? FORM_MODE.insert);
  const params = context.request?.params ?? {};
  const component = schema.metadata ?? definition?.metadata ?? {};
  if (schema.recordId) return { mode, id: schema.recordId };
  if (kind === 'webform') {
    // A step already saved in this session is edited rather than inserted again.
    // No parameter names a session's row (queryName ''), so a redirect keeps another row's ID of the address as it is.
    if (mode === FORM_MODE.insert) {
      const id = insertStepRecord(session, schema);
      return id ? { mode: FORM_MODE.edit, id, queryName: '' } : { mode, id: null };
    }
    // Previous can return to a read-only step that showed the first step's row from another table.
    const own = savedStep(session, schema.stepId);
    if (own?.recordId) return { mode, id: own.recordId, entity: own.entity, queryName: '' };
    // WebForm.cs: a later step whose source is "Result From Previous Step" (or
    // that declares no source) edits the record saved by the previous step.
    const sourceType = Number(fieldOf(component, 'entitysourcetype') ?? 100000003);
    if (sourceType === 100000003) {
      const sourceStep = fieldOf(component, 'entitysourcestep');
      const previous = sourceStep ? sessionRecord(session, sourceStep) : previousSessionRecord(session, schema.stepId);
      return previous ? { mode, id: previous, queryName: '' } : { mode, id: params.id ?? null, queryName: 'id' };
    }
  }
  if (mode === FORM_MODE.insert) return { mode, id: null };
  const sourceType = Number(fieldOf(component, 'entitysourcetype') ?? (kind === 'webform' ? 100000001 : 756150001));
  const queryName =
    fieldOf(
      component,
      kind === 'webform' ? 'primarykeyquerystringparametername' : 'recordidquerystringparametername',
    ) ||
    fieldOf(component, 'recordidquerystringparametername') ||
    'id';
  const contactId = identity?.contactId ?? identity?.id;
  if (sourceType === 756150002 || sourceType === 100000002) return { mode, id: contactId ?? null, sourceType };
  if (sourceType === 756150003 || sourceType === 100000004) {
    const relationship = fieldOf(component, 'recordsourcerelationshipname');
    const contactMapping = store.resolveMapping('contact');
    const entry = Object.entries(contactMapping.relationships ?? {}).find(
      ([name, relation]) => name === relationship || relation.schemaName === relationship,
    );
    let id = null;
    if (entry && contactId) {
      const [, relation] = entry;
      if (relation.many === false) {
        const contact = await readProvider.get('contact', contactId, identity);
        id = scalarValue(contact?.[relation.from]) ?? null;
      } else {
        const result = await readProvider.query(
          relation.entity,
          { $filter: `${relation.to} eq ${contactId}`, $top: 2 },
          identity,
        );
        if ((result.value ?? []).length > 1) {
          throw componentError('Sequence contains more than one element', 500, 'FORM_RECORD_SOURCE_AMBIGUOUS');
        }
        const target = store.resolveMapping(relation.entity);
        id = result.value?.[0]?.[target.idColumn] ?? null;
      }
    }
    if (!id && truthy(fieldOf(component, 'recordsourceallowcreateonnull')))
      return { mode: FORM_MODE.insert, id: null, createOnNull: true };
    return { mode, id, sourceType };
  }
  if (kind !== 'webform') return { mode, id: params[queryName] ?? (modal ? params.id : undefined) ?? null, queryName };
  const named = stepParameter(params, queryName);
  if (named != null) return { mode, id: named, queryName, ownParameter: true };
  // A step whose own parameter is absent binds the page's `id` (the step reached by Next keeps it).
  const pageId = stepParameter(params, 'id');
  if (pageId != null) return { mode, id: pageId, queryName, idFallback: true };
  // Without an ID the step takes the row of the session's first step, also when it is in another table (`entity`).
  const first = firstSavedStep(session, schema);
  return first ? { mode, id: first.recordId, entity: first.entity, queryName: '' } : { mode, id: null, queryName };
}

/** The lookup field and value a form's Set Entity Reference query parameter supplies, or null. */
export async function resolveEntityReference({ componentMetadata, mode, params, store, readProvider, identity }) {
  if (mode !== FORM_MODE.insert || !truthy(fieldOf(componentMetadata, 'setentityreference'))) return null;
  // Basic forms name the query-string source 756150000, advanced form steps 100000000.
  if (![756150000, 100000000].includes(Number(fieldOf(componentMetadata, 'referenceentitysourcetype') ?? 756150000)))
    return null;
  const parameter = fieldOf(componentMetadata, 'referencequerystringname');
  const entity = canonicalId(fieldOf(componentMetadata, 'referenceentitylogicalname'));
  const field = canonicalId(fieldOf(componentMetadata, 'referencetargetlookupattributelogicalname'));
  const raw = parameter ? params[parameter] : null;
  const primaryKey = fieldOf(componentMetadata, 'referencequerystringisprimarykey') !== false;
  if (!raw || !entity || !field || typeof readProvider?.[primaryKey ? 'get' : 'query'] !== 'function') return null;
  let row;
  try {
    if (primaryKey) {
      row = await readProvider.get(entity, String(raw), identity);
    } else {
      const attribute = canonicalId(fieldOf(componentMetadata, 'referencequeryattributelogicalname'));
      if (!/^[a-z_][a-z0-9_]*$/i.test(attribute)) return { field, value: null };
      const literal = String(raw).replaceAll("'", "''");
      const result = await readProvider.query(entity, { $filter: `${attribute} eq '${literal}'`, $top: 1 }, identity);
      row = result?.value?.[0] ?? null;
    }
  } catch {
    return null;
  }
  if (!row) return { field, value: null };
  const mapping = store.resolveMapping(entity);
  return {
    field,
    value: {
      id: canonicalId(row[mapping.idColumn]),
      logical_name: entity,
      name: String(row[mapping.nameColumn] ?? ''),
    },
  };
}

function prepopulateValue(row, identity, now) {
  const type = Number(fieldOf(row, 'prepopulatetype'));
  if (type === 100000000) return fieldOf(row, 'prepopulatevalue');
  if (type === 100000001) return now.toISOString();
  if (type === 100000002) {
    const attribute = fieldOf(row, 'prepopulatefromattribute') || 'contactid';
    if (attribute === 'contactid')
      return (identity?.contactId ?? identity?.id)
        ? {
            id: identity.contactId ?? identity.id,
            logical_name: 'contact',
            name: identity.fullname ?? identity.name ?? '',
          }
        : undefined;
    return identity?.[attribute];
  }
  return undefined;
}

export function formFieldPrepopulate(row, identity, now) {
  return row && fieldOf(row, 'prepopulatetype') != null ? prepopulateValue(row, identity, now) : undefined;
}

export function resolveFormFieldValue(field, context) {
  const { record, mode } = context;
  if (
    record &&
    Object.hasOwn(record, field.name) &&
    record[field.name] !== undefined &&
    record[field.name] !== null &&
    mode !== FORM_MODE.insert
  )
    return record[field.name];
  // An empty field of an existing record also shows its prepopulated value.
  if (mode !== FORM_MODE.insert && field.prepopulate !== undefined && field.prepopulate !== null)
    return field.prepopulate;
  // Native radio choice controls render their exported default for an empty existing column.
  // This affects displayed selection only; other controls and stored values retain their semantics.
  if (
    mode !== FORM_MODE.insert &&
    record &&
    record[field.name] == null &&
    field.control === 'picklist' &&
    [100000000, 100000001].includes(field.controlStyle) &&
    !field.ignoreDefault
  ) {
    const defaultValue = field.default ?? field.defaultValue;
    if (defaultValue !== undefined) return defaultValue;
  }
  if (mode === FORM_MODE.insert) return insertFormFieldValue(field, context);
  return record?.[field.name] ?? null;
}

/**
 * The record a lookup of an editable form shows before the visitor edits it: the stored one, else one its form metadata
 * prepopulates, the page URL names or the column defaults to. A drop-down offers it whatever its view lists.
 */
export async function shownLookupValue(
  field,
  { record, insert, row, params, componentMetadata, fields, mapping, store, readProvider, identity, now },
) {
  const mode = insert ? FORM_MODE.insert : FORM_MODE.edit;
  const lookup = {
    ...field,
    control: 'lookup',
    prepopulate: formFieldPrepopulate(row, identity, now),
    ignoreDefault: truthy(fieldOf(row, 'ignoredefaultvalue')),
  };
  return resolveFormFieldValue(lookup, {
    record,
    mode,
    entityReference: await resolveEntityReference({ componentMetadata, mode, params, store, readProvider, identity }),
    reference: referenceParameters(params, mode),
    mapping,
    fields: fields.map((item) => ({ name: item.name, control: nativeControlKind(item) })),
  });
}

/** The parent record a subgrid's create link names in the page URL (refentity, refid, refrel), or null. */
export function referenceParameters(params, mode) {
  return mode === FORM_MODE.insert && params.refentity && params.refid && params.refrel
    ? { entity: params.refentity, id: params.refid, rel: params.refrel }
    : null;
}

function insertFormFieldValue(field, context) {
  const { entityReference, reference, record } = context;
  if (entityReference && field.name === entityReference.field) return entityReference.value;
  if (field.prepopulate !== undefined) return field.prepopulate;
  const relation = reference && field.control === 'lookup' ? referenceFieldRelation(field, context) : null;
  if (relation) {
    const id = opensWithoutParent(field, context) ? '' : canonicalId(reference.id);
    return { id, logical_name: relation.entity, name: '' };
  }
  // An explicit schema default, else the column's exported default (AppDefaultValue).
  if (!field.ignoreDefault && (field.default ?? field.defaultValue) !== undefined)
    return field.default ?? field.defaultValue;
  return record?.[field.name] ?? null;
}

/**
 * A basic form whose address names a parent, in a subgrid's create dialog or on a page, opens its lookup without the parent
 * and with the parent's table (recorded 2026-12-24, two runs). A required, a hidden, a read-only and a drop-down lookup and
 * a multistep form are not recorded and hold the parent.
 */
const opensWithoutParent = (field, { kind }) =>
  kind === 'entityform' && !field.required && !field.hidden && !field.readOnly && field.lookupStyle !== 'dropdown';

function referenceFieldRelation(field, context) {
  const { reference, mapping, fields } = context;
  const candidates = Object.values(mapping.relationships ?? {}).filter(
    (candidate) =>
      candidate.many === false && candidate.from === field.name && candidate.entity === canonicalId(reference.entity),
  );
  return (
    candidates.find((candidate) => candidate.schemaName === reference.rel) ??
    (candidates.length === 1 && referenceField(fields, mapping, reference) === field.name ? candidates[0] : null)
  );
}

/** The single lookup that references the native refentity parent. */
function referenceField(fields, mapping, reference) {
  const matches = fields.filter(
    (field) =>
      field.control === 'lookup' &&
      Object.values(mapping.relationships ?? {}).some(
        (relation) =>
          relation.many === false && relation.from === field.name && relation.entity === canonicalId(reference.entity),
      ),
  );
  return matches.length === 1 ? matches[0].name : null;
}
