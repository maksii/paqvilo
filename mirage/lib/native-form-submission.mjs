import {
  NativePostbackError,
  parseNativePostback,
  decodeNativeViewState,
  numberCultureMarks,
} from './native-postback.mjs';
import { nativeFormSubmissionContext, submitPortalForm, validateFormCaptcha } from './form-service.mjs';
import { approximateFormSchema, approximateAdvancedFormSchema } from './form-schema-fallback.mjs';
import { formRichTextField, nativeControlKind, schemaFromFormXml } from './native-form-fields.mjs';
import { parseNumericLiteral } from './exact-numeric.mjs';
import { formWriteError } from './form-error-presentation.mjs';
import { pcfHiddenValue } from './pcf-field-host.mjs';
import { DataError } from './data-error.mjs';
import { siteSetting } from './redirects.mjs';

function nativeSubmissionContext(item) {
  const context = nativeFormSubmissionContext(item?.context ?? {});
  if (item?.descriptor?.kind !== context.kind || item.descriptor.formId !== context.formId)
    throw new NativePostbackError('Rendered native form context differs from its descriptor');
  return context;
}

// What all carried lookup names of a form may hold together. __VIEWSTATE keeps them beside the earlier tabs' values, and one
// that is too long is not read back at all (native-postback.mjs decodeNativeViewState).
const LOOKUP_NAMES_LIMIT = 16384;
const LOGICAL_NAME_LIMIT = 128;
// The display name and table each lookup posts beside its record id, with those an earlier tab carried.
function postedLookups(entries, descriptor, carried) {
  const posted = new Map(entries);
  const lookups = { ...carried?.lookups };
  for (const { name, wireName } of descriptor.fields)
    if (posted.has(wireName + '_entityname'))
      lookups[name] = {
        entity: posted.get(wireName + '_entityname').slice(0, LOGICAL_NAME_LIMIT),
        name: posted.get(wireName + '_name') ?? '',
      };
  let room = LOOKUP_NAMES_LIMIT;
  for (const lookup of Object.values(lookups)) {
    if (lookup.name.length > room) lookup.name = '';
    room -= lookup.name.length;
  }
  return Object.keys(lookups).length ? { lookups } : {};
}

// The bound fields whose hidden input posts JSON text (a mounted code component, a rich text editor). A form shown
// again after its postback re-shows that text as posted, not as a column value (lib/platform.mjs).
function postedHiddenJson(descriptor) {
  const fields = descriptor.fields.filter((field) => field.pcf || field.richText);
  return fields.length
    ? { hiddenJson: Object.fromEntries(fields.map((field) => [field.name, field.pcf ? 'pcf' : 'richtext'])) }
    : {};
}

function selectNativeSubmissionContext(contexts, decoded, entries) {
  const selected = contexts.filter((context) => context.kind === decoded.kind && context.formId === decoded.formId);
  if (selected.length !== 1) throw new NativePostbackError('Rendered native form context is ambiguous');
  // An auto-generated step form: the earlier tabs' values and the current tab come from __VIEWSTATE.
  const viewState = decodeNativeViewState([...entries].find(([name]) => name === '__VIEWSTATE')?.[1]);
  const carried = viewState?.form === decoded.formId ? viewState : null;
  let context;
  if (decoded.body.action === 'tab') context = { ...selected[0], autoStep: decoded.body.actionIndex };
  else if (carried) context = { ...selected[0], autoStep: carried.autoStep };
  else context = selected[0];
  return { context, carried };
}

function nativeSubmissionPage(requestUrl) {
  let page;
  try {
    page = new URL(requestUrl);
  } catch {
    throw new NativePostbackError('Native submission page URL required');
  }
  if (!['http:', 'https:'].includes(page.protocol) || page.username || page.password)
    throw new NativePostbackError('Native submission page URL required');
  return page;
}

function nativeSubmissionQuery(context, page) {
  const query = Object.fromEntries(page.searchParams);
  // Only the page's resolved record and session can reach the submission service.
  // A record query parameter the page URL carries is pinned to the resolved record; one it does not
  // carry stays absent, so step URLs keep the page's own query (e.g. ?stepid=… after Previous).
  if (context.recordQueryName && context.recordId && page.searchParams.has(context.recordQueryName))
    query[context.recordQueryName] = context.recordId;
  if (context.stepId) query.stepid = context.stepId;
  else delete query.stepid;
  if (context.sessionId) query.sessionid = context.sessionId;
  else delete query.sessionid;
  return query;
}

const literalPatterns = new Map();
const SPACE_GROUP_MARKS = /^[\u0020\u00a0\u202f]$/u;
const SPACE_GROUP_CLASS = String.raw`[\u0020\u00a0\u202f]`;
const escapeMark = (mark) => mark.replaceAll(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`);

// The page culture's number literal, with the culture's marks from the locale data (lib/native-postback.mjs): group
// marks are ignored in the integer part (also noncanonical group sizes) and the decimal mark starts the fraction.
function cultureLiteralPattern(locale) {
  if (literalPatterns.has(locale)) return literalPatterns.get(locale);
  const marks = numberCultureMarks(locale);
  let culture = null;
  if (marks) {
    // A space group mark (fr-FR U+202F in the locale data, U+00A0 in other culture data) accepts every space a visitor
    // can type or paste there: U+0020, U+00A0 and U+202F.
    const spaceGroup = marks.group != null && SPACE_GROUP_MARKS.test(marks.group);
    let groupMark = null;
    if (spaceGroup) groupMark = SPACE_GROUP_CLASS;
    else if (marks.group) groupMark = escapeMark(marks.group);
    const group = groupMark ? String.raw`(?:${groupMark}\d+)*` : '';
    const decimal = escapeMark(marks.decimal);
    const pattern = new RegExp(String.raw`^([+-]?\d+${group})(?:${decimal}(\d*))?([eE][+-]?\d+)?$`);
    culture = { pattern, group: groupMark && new RegExp(groupMark, 'g') };
  }
  if (literalPatterns.size < 64) literalPatterns.set(locale, culture);
  return culture;
}

function nativeNumberLiteral(value, locale) {
  if (!locale) return /^[+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?$/.test(value) ? value : null;
  const culture = cultureLiteralPattern(locale);
  const parts = culture?.pattern.exec(value);
  if (!parts) return null;
  const [, integer, fraction, exponent] = parts;
  return (
    (culture.group ? integer.replaceAll(culture.group, '') : integer) +
    (fraction == null ? '' : '.' + fraction) +
    (exponent ?? '')
  );
}

// The choices control posts its selection as a JSON array of the selected options' metadata (hosted F2): an empty array
// clears the column, text that is not such an array fails the save with HTTP 500. A comma list of option values, which
// the local runtime has always accepted, stays accepted. The values are stored as the column's comma list.
function postedChoices(value) {
  const text = value.trim();
  let items;
  if (/^\d+(?:\s*,\s*\d+)*$/.test(text)) items = text.split(',').map(Number);
  else
    try {
      items = JSON.parse(text);
    } catch {
      items = null;
    }
  const values = Array.isArray(items)
    ? items.map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? item.Value : item))
    : null;
  if (!values || values.some((item) => !Number.isSafeInteger(item)))
    throw new DataError('The posted choices value is not a list of options', 500, 'FormChoicesValueInvalid');
  return values.length ? [...new Set(values)].join(',') : null;
}

/* NOSONAR */ function normalizePostedValue(value, control, numberLocale) {
  if (typeof value !== 'string') return value;
  if (value === '') return null;
  if (['integer', 'decimal', 'money', 'double', 'picklist'].includes(control)) {
    // Malformed text remains textual for the native format validator. Exact
    // decimal/Int64 tokens never pass through a rounded JavaScript Number.
    const literal = nativeNumberLiteral(value, numberLocale);
    if (literal != null) {
      try {
        return control === 'double' ? Number(literal) : parseNumericLiteral(literal);
      } catch {
        /* The service will reject the original textbox value. */
      }
    }
    return value;
  }
  if (control === 'boolean' && /^(?:0|1|true|false)$/i.test(value)) return /^(?:1|true)$/i.test(value);
  if (control === 'multiselect') return postedChoices(value);
  if (control === 'textarea') return value.replace(/\r\n|\r/g, '\n');
  // The rich text control's hidden value is the editor's HTML as a JSON string (lib/platform.mjs).
  // An emptied editor posts the JSON string of no text (""), which is stored like an empty post.
  if (control === 'richtext' && value.startsWith('"')) {
    try {
      const html = JSON.parse(value);
      return html === '' ? null : html;
    } catch {
      /* posted text stays as typed */
    }
  }
  return value;
}

// What a lookup postback that cannot be bound was about: the column, the table written, the tables the form posted and
// the many-to-one relationships the column has in the mappings (a missing one is the usual cause).
function lookupContext(field, mapping, entities, relationships) {
  const quoted = entities.filter(Boolean).map((name) => `'${name.slice(0, LOGICAL_NAME_LIMIT)}'`);
  const posted = quoted.length ? [...new Set(quoted)].slice(0, 4).join(', ') : 'none';
  const candidates = relationships.map(([navigation, relation]) => `${navigation} (${relation.entity})`);
  return `column '${field.name}' of table '${mapping?.logicalName}', posted lookup table ${posted}; candidate relationships: ${
    candidates.join(', ') || 'none'
  }`;
}

function applyNativeLookup(field, value, posted, descriptor, mapping, submission, store) {
  const relationships = Object.entries(mapping?.relationships ?? {}).filter(
    ([, relation]) => relation.many === false && relation.from === field.name,
  );
  const wire = descriptor.fields.find((item) => item.name === field.name)?.wireName;
  // A lookup of an earlier auto-generated step tab has no control on this one: its table was carried with its value.
  const postedEntities = wire
    ? posted.filter(([name]) => name === wire + '_entityname').map(([, text]) => text)
    : [submission.context.lookups?.[field.name]?.entity ?? ''];
  const refusal = (reason) =>
    new NativePostbackError(`${reason}: ${lookupContext(field, mapping, postedEntities, relationships)}.`);
  if (postedEntities.length > 1) throw refusal('Ambiguous native lookup target');
  // An unselected native lookup posts both hidden controls as empty.
  const entities = postedEntities.filter((text) => text !== '');
  const targets = entities.length
    ? relationships.filter(([, relation]) => relation.entity === entities[0])
    : relationships;
  if (value == null) {
    if (!relationships.length || (entities.length && !targets.length))
      throw refusal('Native lookup target is unresolved');
    // A polymorphic column has several navigation names but one stored
    // value. Clearing each navigation separately supplies the same column
    // twice; use the source-bound column's explicit null instead.
    if (submission.context.mode === 100000000) delete submission.body.values[field.name];
    else submission.body.values[field.name] = null;
    return;
  }
  if (targets.length !== 1) throw refusal('Native lookup target is unresolved');
  const [navigation, relation] = targets[0],
    target = store.resolveMapping(relation.entity);
  delete submission.body.values[field.name];
  submission.body.values[navigation + '@odata.bind'] = `/${target.entitySet}(${encodeURIComponent(value)})`;
}

function resolveSubmissionSchema(submission, options, definition) {
  let schema = options.schemas?.[definition?.id] ?? options.schemas?.[definition?.name];
  if (submission.kind === 'entityform' && !schema)
    schema = approximateFormSchema({ definition, portal: options.portal, metadata: options.metadata });
  if (submission.kind === 'webform')
    schema = approximateAdvancedFormSchema({ definition, portal: options.portal, metadata: options.metadata, schema });
  if (schema?.steps) schema = schema.steps.find((step) => step.stepId === submission.context.stepId);
  return schema;
}

/** Decode against descriptors collected while rendering this server-owned page. */
export function resolveNativeFormSubmission(entries, rendered, requestUrl) {
  if (!Array.isArray(rendered)) throw new NativePostbackError('Rendered native forms required');
  const contexts = rendered.map(nativeSubmissionContext);
  const decoded = parseNativePostback(
    entries,
    rendered.map((item) => item.descriptor),
  );
  const { context, carried } = selectNativeSubmissionContext(contexts, decoded, entries);
  const { descriptor } = rendered.find(
    (item) => item.descriptor.kind === decoded.kind && item.descriptor.formId === decoded.formId,
  );
  const page = nativeSubmissionPage(requestUrl);
  const query = nativeSubmissionQuery(context, page);
  return {
    kind: decoded.kind,
    formId: decoded.formId,
    context: { ...context, ...postedLookups(entries, descriptor, carried), ...postedHiddenJson(descriptor) },
    body: {
      ...decoded.body,
      // WebForms posts the whole page, but navigation/state handlers do not save
      // the editable successful controls included in that request.
      ...(decoded.body.action === 'submit' || decoded.body.action === 'tab'
        ? { values: { ...carried?.values, ...decoded.body.values } }
        : { values: {} }),
      recordId: context.recordId,
      ...(context.stepId ? { stepId: context.stepId } : {}),
      query,
      pageUrl: page.pathname,
    },
    ignoredEntryCount: decoded.ignoredEntryCount,
  };
}

function fixtureProof(posted, names) {
  const controls = new URLSearchParams(posted);
  const ids = controls.getAll(`${names}captcha$FixtureChallengeToken`);
  const answers = controls.getAll(`${names}captcha$FixtureAnswerToken`);
  return ids.length === 1 && answers.length === 1 ? { challengeId: ids[0], answer: answers[0] } : null;
}

function applyNativeCaptcha(submission, schema, definition, descriptor, posted, options) {
  if (options.verifyCaptcha && submission.body.action === 'submit') {
    submission.body.captchaProofToken = fixtureProof(posted, descriptor.ids.names);
    return;
  }
  // Without a local fixture, retain the native CAPTCHA outcome before textbox coercion and lookup binding.
  validateFormCaptcha(submission.body.action, schema?.metadata ?? definition.metadata, options.identity);
}

/** Converts the posted values of the schema's fields to the values the form service accepts. */
function normalizeNativeValues(schema, submission, descriptor, posted, mapping, options) {
  const postbackFields = new Map(descriptor.fields.map((field) => [field.name, field]));
  for (const field of schema?.fields ?? []) {
    if (!Object.hasOwn(submission.body.values, field.name)) continue;
    const rawValue = submission.body.values[field.name];
    const binding = postbackFields.get(field.name);
    // The hidden input of a mounted field component is decoded by the form service (lib/pcf-field-host.mjs).
    if (binding?.pcf) {
      submission.body.values[field.name] = pcfHiddenValue(rawValue);
      continue;
    }
    // A rich text binding the form rendered as a plain textarea (no code component metadata) posts textarea text.
    const control = nativeControlKind(binding && !binding.richText ? formRichTextField(field, null) : field);
    // A value carried from an earlier auto-generated step tab has no binding on this tab: its field's page culture
    // comes from the form's number locales.
    const numberLocale = binding ? binding.numberLocale : descriptor.numberLocales?.[field.name]?.parse;
    const value = normalizePostedValue(rawValue, control, numberLocale);
    if (control === 'lookup') applyNativeLookup(field, value, posted, descriptor, mapping, submission, options.store);
    else submission.body.values[field.name] = value;
  }
}

const REQUEST_VALIDATION_MESSAGE =
  'Request validation has detected potentially dangerous input value(s) such as HTML, or script. Please review the input value(s) and try again.';

// The default rule (Site/DisableFormDataSafeHtmlValidation absent or true): only a script block is refused. Hosted F2
// state-0 runs s0g, s0h and s0r refused `<script>` on a basic form and on a multistep step and accepted, stored as posted,
// `<img src=x onerror=…>`, `<svg onload=…>`, `<a href="javascript:…">`, `<iframe …>`, `<b onclick=…>` and `<p><strong>`.
const SCRIPT_BLOCK = /<\s*script\b/i;
// The safe-HTML rule (the setting false), recorded 2026-12-24 in two runs with 29 texts on a basic form, a multistep form
// and the rich text input. The posted text is read as markup: these tags are saved as they are, every other tag is refused.
// A tag, an attribute or an address that was not sent gets the refusal, too: http links, lists, images without a handler.
const savedTags = (addresses) =>
  new RegExp(
    String.raw`<(?:/(?:a|b|p|strong)|p|strong|b(?:\s+title="[^"<>]*")?|a(?:\s+href="(?:${addresses})[^"<>]*")?)\s*>`,
    'gi',
  );
const SAVED_TAGS = savedTags('https://');
// In the JSON string of the rich text input the hosted site does not judge these addresses.
const SAVED_RICH_TEXT_TAGS = savedTags('https://|javascript:|vbscript:|data:text/html,|&#106;avascript:');
const UNSAFE_MARKUP = [/<[a-z/!?]/i, /<\s*(?:script|iframe|object|embed|frame|frameset)\b/i];
// The same rule's tokens that count after a `<` that starts no tag, up to the next `>` (not recorded, so refused): an
// event-handler attribute, a script or HTML-document URL and an entity. None of them can hold `<` or `>`.
const UNSAFE_IN_TAG = [/[\s/"'`]on[a-z]+\s*=/gi, /(?:javascript|vbscript)\s*:/gi, /data\s*:\s*text\/html/gi, /&#/g];

// Whether the global `pattern` (whose match holds neither `<` nor `>`) matches after a `<` with no `>` between them: the
// test `/<[^>]*(?:pattern)/` makes, in one pass instead of one backtracking scan per `<`.
function matchesInsideTag(text, pattern) {
  let cursor = 0,
    open = false;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    for (; cursor < match.index; cursor++) {
      if (text[cursor] === '<') open = true;
      else if (text[cursor] === '>') open = false;
    }
    if (open) return true;
  }
  return false;
}

/** The markup in the JSON string that the rich text editor posts; null for another text. */
function richTextMarkup(text) {
  try {
    const markup = JSON.parse(text);
    return typeof markup === 'string' ? markup : null;
  } catch {
    return null;
  }
}

/** Whether the safe-HTML rule saves a posted text; `richText` is the markup of the rich text input, else null. */
function safeMarkup(text, richText) {
  // A saved tag leaves its `>`, so that nothing before and after it joins to another tag.
  const rest = richText === null ? text.replace(SAVED_TAGS, '>') : richText.replace(SAVED_RICH_TEXT_TAGS, '>');
  return (
    !UNSAFE_MARKUP.some((pattern) => pattern.test(rest)) &&
    !UNSAFE_IN_TAG.some((pattern) => matchesInsideTag(rest, pattern))
  );
}

/**
 * Request validation of a basic or multistep form post (Microsoft Learn, basic forms, "Request validation"): the default
 * rule refuses script blocks only; with Site/DisableFormDataSafeHtmlValidation false the safe-HTML rule applies.
 * DisableValidationWebTemplate true turns request validation off. The rich text editor posts its HTML as one JSON string
 * that follows the same rule as any other field (recorded 2026-12-24, two runs, the default rule). Every posted text is
 * checked, array values included; a post whose form is not in the sources is checked as a whole.
 */
function validateNativeRequest(submission, portal, descriptor) {
  const setting = (name) =>
    String(siteSetting(portal ?? {}, name) ?? '')
      .trim()
      .toLowerCase();
  if (setting('DisableValidationWebTemplate') === 'true') return;
  const safeHtml = setting('Site/DisableFormDataSafeHtmlValidation') === 'false';
  const richText = new Set((descriptor?.fields ?? []).filter((field) => field.richText).map(({ name }) => name));
  const unsafe = (text, name) =>
    SCRIPT_BLOCK.test(text) || (safeHtml && !safeMarkup(text, richText.has(name) ? richTextMarkup(text) : null));
  for (const [name, value] of Object.entries(submission.body.values ?? {})) {
    const texts = (Array.isArray(value) ? value : [value]).filter((item) => typeof item === 'string');
    if (texts.some((text) => unsafe(text, name)))
      throw new DataError(REQUEST_VALIDATION_MESSAGE, 400, 'FormRequestValidation', { requestValidation: true });
  }
}

// The file and image columns a save changes. The chosen file is the part named after the column; without one, the hidden
// fields the upload script fills tell a deleted file from an unchanged one. Every other file part of the page belongs to
// another form or to the page's own markup and is ignored.
function postedFileColumns(descriptor, posted, files) {
  const controls = new URLSearchParams(posted);
  return (descriptor?.fileColumns ?? []).flatMap(({ name, control, wireName }) => {
    const file = files.find((item) => item.field === `${wireName}_input_file`);
    if (file) return [{ field: name, operation: 'upload', name: file.name, type: file.type, content: file.content }];
    if (control === 'image') {
      const cleared =
        /^true$/i.test(controls.get(`${wireName}hidden_image_change`) ?? '') && !controls.get(`${wireName}hidden`);
      return cleared ? [{ field: name, operation: 'delete' }] : [];
    }
    // The posted file id counts for a deletion alone (form-service.mjs submittedFileColumns).
    return /^delete$/i.test(controls.get(`${wireName}hidden_file_change`) ?? '')
      ? [{ field: name, operation: 'delete', fileId: controls.get(`${wireName}hidden_file_id`) }]
      : [];
  });
}

/** Transport-neutral adapter: source/session/permission checks stay in the service. */
export async function submitNativePostback(entries, rendered, options) {
  const posted = [...entries];
  const submission = resolveNativeFormSubmission(posted, rendered, options?.requestUrl);
  const descriptor = rendered.find(
    (item) => item.descriptor.kind === submission.kind && item.descriptor.formId === submission.formId,
  )?.descriptor;
  const files = Array.isArray(options?.attachments) ? options.attachments : [];
  // The files of the submitted form's own attach-file control are the submission's attachments (a staged file has no
  // part name).
  const attachments = files.filter(
    ({ field }) => field === undefined || field === `${descriptor?.ids.names}AttachFile`,
  );
  if (attachments.length)
    submission.body.attachments = attachments.map(({ name, type, content, noteId, regarding, stored }) => ({
      name,
      type,
      content,
      // A staged note row of the runtime's own upload staging (server.mjs), never a posted value.
      ...(noteId ? { noteId, regarding, stored } : {}),
    }));
  const fileColumns = postedFileColumns(descriptor, posted, files);
  if (fileColumns.length && submission.body.action === 'submit') submission.body.fileColumns = fileColumns;
  // Next/Previous of an auto-generated step form re-render the page on another tab without a save.
  if (submission.body.action === 'tab') {
    // The page's hidden state carries text values to the next tab, no file.
    for (const { field, operation } of fileColumns)
      options.diagnostic?.({
        code: 'FORM_TAB_FILE_NOT_KEPT',
        severity: 'warning',
        message: `The ${operation === 'delete' ? 'deletion of the file' : 'file chosen'} in column '${field}' is not kept on another step of an auto-generated step form. Choose it on the last step.`,
      });
    return { result: { outcome: { type: 'tab' } }, context: submission.context };
  }
  const definition = (submission.kind === 'webform' ? options.portal.advancedForms : options.portal.forms)?.find(
    (row) => row.id === submission.formId,
  );
  // Request validation reads the whole post before the form handles it, for every form kind and without a known form.
  validateNativeRequest(submission, options.portal, descriptor);
  if (!definition)
    return {
      result: await submitPortalForm(submission.kind, submission.formId, submission.body, options),
      context: submission.context,
    };
  let schema = resolveSubmissionSchema(submission, options, definition);
  applyNativeCaptcha(submission, schema, definition, descriptor, posted, options);

  if (schema?.formXml)
    schema = {
      ...schema,
      ...schemaFromFormXml(schema.formXml, { ...schema, entity: schema.entity ?? definition?.entityName }),
    };
  const mapping = schema?.entity ? options.store.resolveMapping(schema.entity) : null;
  normalizeNativeValues(schema, submission, descriptor, posted, mapping, options);
  const result = await submitPortalForm(submission.kind, submission.formId, submission.body, {
    ...options,
    nativePostback: true,
    // The page language of each localized number field's validation copy.
    nativeNumberLocales: new Map(
      Object.entries(descriptor.numberLocales ?? {}).map(([name, locale]) => [name, locale.messages]),
    ),
  });
  return { result, context: submission.context };
}

const nativeValidationCodes = new Set([
  'FormFieldRequired',
  'FormFieldInvalid',
  'FormFieldOutOfRange',
  'FormFieldTooLong',
  'FormAttachmentRequired',
  'FormAttachmentTooMany',
  'FormAttachmentTooLarge',
  'FormAttachmentType',
  'FormConstantSumInvalid',
  'FormMultipleChoiceInvalid',
  'FormRankOrderTie',
  'FormFileColumnInvalid',
  'CaptchaInvalid',
  // A posted lookup names a record the visitor may not read: the save's own entry in the summary, of no field.
  'PermissionDenied',
]);

/**
 * Only native field validators have an observed successful HTML response status. The survey group rules and the file size
 * and type of Attach File are validators of the same form, so their messages answer in the form's summary as well; the
 * hosted answer to those is not recorded.
 */
export function nativePostbackResponse({ result, error, context, values, observed, portal }) {
  if (error) {
    // Request validation re-renders the form with its own error panel (hosted F2: `message alert error alert alert-danger`).
    if (error.code === 'FormRequestValidation' && error.details?.requestValidation === true)
      return {
        status: 200,
        state: { ...context, values, outcome: { type: 'error', panel: 'request-validation', message: error.message } },
      };
    const presentation = formWriteError(error, observed, context?.kind, portal);
    if (presentation) return { status: 200, state: { ...context, values, outcome: presentation } };
    const errors = error.details?.validationErrors;
    if (
      ![400, 403].includes(error.status) ||
      !Array.isArray(errors) ||
      !errors.length ||
      errors.some((item) => !nativeValidationCodes.has(item.code))
    )
      throw error;
    return { status: 200, state: { ...context, values, validationErrors: errors } };
  }
  const outcome = result?.outcome;
  if (['redirect', 'step'].includes(outcome?.type) && typeof outcome.url === 'string' && outcome.url)
    return { status: 302, location: outcome.url };
  if (outcome?.type === 'tab') return { status: 200, state: { ...context, values, outcome: { type: 'none' } } };
  // A form that stays visible after its save re-renders the posted values.
  return {
    status: 200,
    state: {
      ...context,
      ...(outcome?.type === 'message' && outcome.hideForm === false && values ? { values } : {}),
      outcome: outcome ?? { type: 'none' },
      savedId: result?.recordId ?? null,
      savedName: result?.name ?? null,
    },
  };
}
