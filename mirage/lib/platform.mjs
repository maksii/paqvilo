import { throughGridOrBasicForm, throughService } from './inactive-parent.mjs';
import { redactUrlQuery, redactUrlUserinfo } from './query-redaction.mjs';
import { isAnonymous } from './permission-query.mjs';
import { dropdownLookupWithheld } from './dropdown-lookup-rights.mjs';
import { debugScript, exportFieldFile } from './source-debug.mjs';
import { RICH_TEXT_FILE_COLUMN, RICH_TEXT_IMAGE_ENTITY, ownImageEntity } from './richtext-images.mjs';
import { savedText } from '../../lense/local-file.mjs';
import { decodeXml, portalField } from './importer.mjs';
import { formMetadataApplies } from './portal-field.mjs';
import { xmlAttributes } from './xml-text.mjs';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { renderFormLabel } from './form-labels.mjs';
import { clockFunction, systemClock } from './runtime-clock.mjs';
import { clientManagedControlsRuntime, validateManagedControlDefinition } from './managed-controls.mjs';
import { mountRichTextEditors } from './richtext-client.mjs';
import { customTable, notesRichTextEnabled, PORTAL_COMMENT_TABLE } from './portal-timeline.mjs';
import { TIMELINE_METADATA_TYPE, timelineFileRules } from './timeline-files.mjs';
import { clientLocalSelfOriginRuntime } from './local-self-origin.mjs';
import { clientDateControlsRuntime } from './date-controls.mjs';
import {
  buildLayout,
  actionLinks,
  hasIgnoredWorkflowTexts,
  hasUnnamedWorkflow,
  drawsWorkflowLinks,
  formDrawsWorkflowButton,
  hasUnrecordedModernWorkflow,
  subgridDrawsWorkflowLinks,
  listModel,
  subgridModel,
  lookupModel as nativeLookupModel,
  associateModel,
  localizedText,
  formCells,
  executeGridQuery,
  readDenied,
  gridMasked,
  protectConfiguration,
  settingsJson,
} from './native-services.mjs';
import { dynamicFilterColumn, hidesFilterPanel, metaFilterGroups } from './metafilters.mjs';
import { gridItemActions } from './grid-item-actions.mjs';
import { modernListUnservedActions } from './platform-changes.mjs';
import {
  webFormSession,
  sessionRecord,
  previousSessionRecord,
  formText,
  webFormSessionOwner,
  advancedFormAccess,
  appendRedirectRecordId,
  nativeFormSubmissionContext,
  formCreateAllowed,
  formAttachmentCount,
  formAttachmentLimit,
  formAttachmentAllowed,
} from './form-service.mjs';
import { formErrorPanel, createAccessDeniedForm } from './form-error-presentation.mjs';
import { portalDocumentAccess } from './permissions.mjs';
import { sharePointControlMarkup } from './sharepoint-documents.mjs';
import { deniedPageRoute } from './redirects.mjs';
import { approximateFormSchema, approximateAdvancedFormSchema } from './form-schema-fallback.mjs';
import { isNativeTextarea, systemFormSchemaFor } from './solution-metadata.mjs';
import { webFileBytes } from './web-file-source.mjs';
import { hasPlatformBundles, bootstrapVariant } from './platform-manifest.mjs';
import { documentAnchors, insertAt, scriptMarker } from './document-injection.mjs';
import { localizedSnippet, portalLanguage } from './portal-languages.mjs';
import { clientPortalObjectRuntime } from './portal-client-object.mjs';
import { parseDateValue, choiceFieldOptions } from './dataverse-values.mjs';
import { maxBytes } from './dataverse-files.mjs';
import {
  nativeFormActions,
  nativeFormActionApplies,
  nativeFormActionShown,
  askCriteriaOfRefusedForm,
  isServiceAction,
  pipelinePhaseOptions,
  nativeFormWorkflowId,
  NATIVE_FORM_WORKFLOW,
  NATIVE_STATE_ACTIONS,
  nativeStateActionKey,
} from './native-form-actions.mjs';
import { timeZoneChoices } from './platform-time-zones.mjs';
import {
  missingLiquidComponent,
  observedChartMarkup,
  observedSearchUnavailable,
} from './liquid-service-observations.mjs';
import {
  compactNativeControlId as compactId,
  nativeFormControlIds,
  nativeFormPostbackDescriptor,
  nativeFormTransport,
  encodeNativeViewState,
  numberCultureMarks,
  localizedNumberCulture,
} from './native-postback.mjs';
import { renderCalendarList } from './list-views.mjs';
import { portalSearch } from './portal-search.mjs';
import { LiquidDrop, LiquidError } from './liquid-engine.mjs';
import { exceedsPermissionLimit, failedFormPage, limitText } from './permission-limit.mjs';
import { attributeTypeCode, attributeTypeCodeName } from './attribute-metadata.mjs';
import { choiceColumnsOf, choiceTextRow } from './liquid.mjs';
import { PCF_HOST_SCRIPT } from './code-components.mjs';
import { formDataFetch, stepRecordFetches, activeSessionFetch, recordIdFilter } from './form-read-messages.mjs';
import {
  nativeFieldAdmission,
  nativeFieldRefusal,
  nativeFieldRefusalSummary,
  nativeFieldUnknownProblem,
  nativeFieldHostId,
  nativeFieldServerValue,
  nativeFieldHiddenValue,
  pcfHiddenValue,
} from './pcf-field-host.mjs';
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/** The lookup's exported default for both dropdown rendering and form submission. */
export function formLookupView(field, entity, metadata) {
  if (field.lookupView?.entity === entity) return field.lookupView;
  return (metadata?.views ?? []).find(
    (candidate) =>
      candidate.entity === entity && candidate.queryType === 64 && candidate.isDefault && candidate.fetchXml,
  );
}

/** The visitor of a list, form or other component, whose reads are requests of their own beside those of Liquid. */
/** The ID column of a lookup's table, or null for a table that the project does not know, such as the owner of a row. */
function lookupIdColumn(store, logical) {
  try {
    return store.resolveMapping(logical).idColumn;
  } catch {
    return null;
  }
}
const componentIdentity = (context) => throughService(context.user ?? context.identity);

/**
 * Complete an exported lookup view without silently dropping later pages. `diagnostic` receives the findings about the view
 * `name`.
 */
export async function readLookupView(fetchXml, readProvider, identity, { name, diagnostic } = {}) {
  const root = lookupFetchRoot(fetchXml);
  const { initialPage, baseAttributes } = root;
  const rows = [],
    cookies = new Set();
  const options = diagnostic ? { gridView: { name }, reportUncheckedRead: diagnostic } : undefined;
  let xml = fetchXml;
  for (let page = initialPage; page < initialPage + 100; page++) {
    const result = await readProvider.fetchXml(xml, identity, options);
    rows.push(...(result.entities ?? result.value ?? []));
    if (rows.length > 100000)
      throw Object.assign(new Error('Lookup view exceeds the bounded 100,000-row limit.'), {
        status: 501,
        code: 'LOOKUP_VIEW_LIMIT',
      });
    if (!result.more_records) return rows;
    const cookie = result.paging_cookie;
    if (!cookie || cookies.has(cookie) || !(result.entities ?? result.value)?.length)
      throw Object.assign(new Error('Lookup view pagination did not provide a new usable paging cookie.'), {
        status: 501,
        code: 'LOOKUP_VIEW_PAGING_UNRESOLVED',
      });
    cookies.add(cookie);
    xml =
      fetchXml.slice(0, root.start) +
      `${root.tag}${baseAttributes} page="${page + 1}" paging-cookie="${escape(cookie)}">` +
      fetchXml.slice(root.end);
  }
  throw Object.assign(new Error('Lookup view exceeds the bounded 100-page limit.'), {
    status: 501,
    code: 'LOOKUP_VIEW_LIMIT',
  });
}

// Walk each attribute once. A global whitespace/backreference expression can
// repeatedly rescan a long missing quote or whitespace run. Quoted values also
// must stay opaque: text such as ` page='2'` inside another value is not paging.
function tagEnd(source, start, stats) {
  let quote = '',
    end = start;
  for (; end < source.length; end++) {
    const char = source[end];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') break;
  }
  if (stats) stats.positions += end - start;
  return end;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function fetchAttribute(attributes, at) {
  const whitespace = at;
  while (at < attributes.length && /\s/.test(attributes[at])) at++;
  const nameStart = at;
  while (at < attributes.length && /[\w:.-]/.test(attributes[at])) at++;
  if (at === nameStart) return { at: at + 1 };
  const name = attributes.slice(nameStart, at).toLowerCase();
  while (at < attributes.length && /\s/.test(attributes[at])) at++;
  if (attributes[at] !== '=') return { at };
  at++;
  while (at < attributes.length && /\s/.test(attributes[at])) at++;
  const delimiter = attributes[at];
  if (delimiter !== '"' && delimiter !== "'") {
    while (at < attributes.length && !/\s/.test(attributes[at])) at++;
    return { at };
  }
  const valueStart = ++at;
  while (at < attributes.length && attributes[at] !== delimiter) at++;
  if (at === attributes.length) return { at, incomplete: true };
  return { at: at + 1, name, whitespace, value: attributes.slice(valueStart, at) };
}

function lookupFetchRoot(xml) {
  const match = /<fetch\b/i.exec(xml);
  if (!match) throw new Error('Lookup view requires a FetchXML root.');
  const start = match.index,
    attributesStart = start + match[0].length;
  const end = tagEnd(xml, attributesStart);
  if (end === xml.length) throw new Error('Lookup view requires a complete FetchXML root.');
  const attributes = xml.slice(attributesStart, end),
    parts = [];
  let at = 0,
    copied = 0,
    initialPage;
  while (at < attributes.length) {
    const parsed = fetchAttribute(attributes, at);
    at = parsed.at;
    if (parsed.incomplete) break;
    if (parsed.name === 'page' || parsed.name === 'paging-cookie') {
      parts.push(attributes.slice(copied, parsed.whitespace));
      copied = at;
      if (parsed.name === 'page' && initialPage === undefined && /^\d+$/.test(parsed.value))
        initialPage = Number(parsed.value);
    }
  }
  parts.push(attributes.slice(copied));
  return { start, end: end + 1, tag: match[0], initialPage: initialPage ?? 1, baseAttributes: parts.join('') };
}

/**
 * Power Pages view controls substitute context-marked conditions at any depth. `stats`, when a caller passes one, gets
 * `positions`: the characters the tag, attribute and delimiter scans step over (tests use it to bound the work).
 */
export function contextualViewFetchXml(xml, { user, identity, website } = {}, stats = undefined) {
  const contact = user ?? identity;
  const ids = {
    contact: contact?.contactId ?? contact?.id,
    account: contact?.accountId ?? contact?.parentcustomerid?.id ?? contact?.parentcustomerid,
    adx_website: website?.id,
  };
  const parts = [];
  let copied = 0,
    position = 0;
  while (position < xml.length) {
    const start = xml.indexOf('<', position);
    if (stats) stats.positions += (start < 0 ? xml.length : start + 1) - position;
    if (start < 0) break;
    position = start + 1;
    if (xml.slice(start + 1, start + 10).toLowerCase() !== 'condition' || /\w/.test(xml[start + 10] ?? '')) continue;
    const end = tagEnd(xml, start + 10, stats);
    // An unterminated tag/attribute is left as authored; do not rescan each
    // nested '<condition' prefix in its suffix.
    if (end === xml.length) break;
    const tag = xml.slice(start, end + 1);
    const replacement = contextualConditionTag(tag, ids, stats);
    parts.push(xml.slice(copied, start), replacement);
    copied = end + 1;
    position = end + 1;
  }
  parts.push(xml.slice(copied));
  return parts.join('');
}

function contextualConditionTag(tag, ids, stats) {
  const attributes = conditionAttributes(tag, stats);
  const type = attributes.type?.toLowerCase();
  if (!Object.hasOwn(ids, type)) return tag;
  const value = escape(ids[type] || '00000000-0000-0000-0000-000000000000');
  if (attributes.value)
    return tag.slice(0, attributes.value.start) + `value="${value}"` + tag.slice(attributes.value.end);
  if (attributes.hasValue) return tag;
  let close = tag.length - 1;
  while (close > 0 && /\s/.test(tag[close - 1])) {
    close--;
    if (stats) stats.positions++;
  }
  if (tag[close - 1] === '/') close--;
  return tag.slice(0, close) + ` value="${value}"` + tag.slice(close);
}

// Read only the two contextual attributes, preserving all authored spacing,
// quoting and unknown attributes outside the replaced value span.
function conditionAttributes(tag, stats) {
  const result = { hasValue: false };
  let at = 10;
  while (at < tag.length - 1) {
    const parsed = readConditionAttribute(tag, at);
    if (stats) stats.positions += parsed.at - at;
    at = parsed.at;
    if (parsed.hasValue) result.hasValue = true;
    if (parsed.done) break;
    if (parsed.name === 'uitype') result.type ??= parsed.value;
    if (parsed.name === 'value' && parsed.valueSpan) result.value ??= parsed.valueSpan;
  }
  return result;
}

/* NOSONAR: single-pass routine, splitting it would change shared state */ function readConditionAttribute(tag, at) {
  if (!/[\w:.-]/.test(tag[at])) return { at: at + 1 };
  const start = at;
  while (at < tag.length - 1 && /[\w:.-]/.test(tag[at])) at++;
  const name = tag.slice(start, at).toLowerCase();
  while (at < tag.length - 1 && /\s/.test(tag[at])) at++;
  if (tag[at] !== '=') return { at };
  at++;
  while (at < tag.length - 1 && /\s/.test(tag[at])) at++;
  const hasValue = name === 'value';
  const quote = tag[at];
  if (quote !== '"' && quote !== "'") {
    while (at < tag.length - 1 && !/\s/.test(tag[at])) at++;
    return { at, hasValue };
  }
  const valueStart = ++at;
  while (at < tag.length - 1 && tag[at] !== quote) at++;
  if (at === tag.length - 1) return { at, hasValue, done: true };
  const value = tag.slice(valueStart, at);
  const valueSpan = hasValue ? { start, end: at + 1 } : undefined;
  return { at: at + 1, name, hasValue, value, valueSpan };
}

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

/** Client shims only for portal-owned APIs, leaving the export's scripts and markup intact. */
// traceId: the page's audit id (X-Sim-Parent-Trace); site.rootTraceId: its trace-store trace id (X-Trace-Id), so
// same-origin follow-up requests join the page's trace (docs/design/tracing.md).
export function clientRuntime(token, revision, identity = {}, traceId = null, site = {}) {
  identity ??= {};
  const { rootTraceId = null, ...portalSite } = site ?? {};
  const scriptJson = (value) => JSON.stringify(value).replaceAll('<', String.raw`\u003c`);
  return `(() => {
    const token = ${JSON.stringify(token)};
    const simulation=window.__portalSimulation ||= {};simulation.revision=${JSON.stringify(revision)};simulation.local=true;
    // The local postback verification token: native postbacks carry it without the token request
    // live never makes for a postback (lib/webforms-compat.js reads it before shell.getTokenDeferred).
    simulation.postbackToken=token;
    if(simulation.runtimeInstalled)return;simulation.runtimeInstalled=true;
    // The zone cookies of the platform's page script; the server answers them with timeZoneCode (lib/portal-visitor-zone.mjs).
    try{const now=new Date(),offset=now.getTimezoneOffset(),[january,july]=[0,6].map(month=>new Date(now.getFullYear(),month,1).getTimezoneOffset());
      for(const [name,value] of Object.entries({timezoneoffset:offset,isDSTSupport:january!==july,isDSTObserved:january!==july&&offset===Math.min(january,july)}))document.cookie=name+'='+value+'; path=/';}catch{}
    ${clientLocalSelfOriginRuntime()}
    ${clientDateControlsRuntime()}
    const parentTrace=${scriptJson(traceId)};const rootTrace=${scriptJson(rootTraceId)};
    if(parentTrace){
      const sameOrigin=value=>{try{return new URL(localSelfUrl(typeof value==='string'?value:value?.url||String(value)),location.href).origin===location.origin;}catch{return false;}};
      if(typeof window.fetch==='function'){const fetch=window.fetch;window.fetch=function(input,options){if(!sameOrigin(input))return fetch.call(this,input,options);const headers=new Headers(options?.headers??input?.headers);if(!headers.has('X-Sim-Parent-Trace')){headers.set('X-Sim-Parent-Trace',parentTrace);if(rootTrace&&!headers.has('X-Trace-Id'))headers.set('X-Trace-Id',rootTrace);}return fetch.call(this,input,{...options,headers});};}
      const xhr=window.XMLHttpRequest?.prototype;if(xhr){const open=xhr.open,set=xhr.setRequestHeader,send=xhr.send;xhr.open=function(method,url,...args){this.__ppSimSameOrigin=sameOrigin(url);this.__ppSimExplicitTrace=false;return open.call(this,method,url,...args);};xhr.setRequestHeader=function(name,value){if(/^x-(?:sim-parent-trace|sim-trace-id|trace-id)$/i.test(String(name)))this.__ppSimExplicitTrace=true;return set.call(this,name,value);};xhr.send=function(...args){if(this.__ppSimSameOrigin&&!this.__ppSimExplicitTrace){set.call(this,'X-Sim-Parent-Trace',parentTrace);if(rootTrace)set.call(this,'X-Trace-Id',rootTrace);}return send.apply(this,args);};}
    }
    for (const prototype of [String.prototype, Array.prototype]) if (!prototype.contains) Object.defineProperty(prototype, 'contains', { value: function(value) { return this.includes(value); }, configurable: true, writable: true });
    // Native shell (postpreform.bundle antiforgerytoken): the platform renders
    // div#antiforgerytoken empty; the first caller fetches its data-url (GET, cache-busted,
    // three attempts), the holder receives the returned input and queued callers resolve.
    window.shell ||= {};
    const tokenInput=()=>document.querySelector('#antiforgerytoken input[name="__RequestVerificationToken"]');
    const pendingTokens=[];
    const deferredOf=()=>{
      const jq=typeof window.jQuery?.Deferred==='function'?window.jQuery:null;
      if(jq)return jq.Deferred();
      let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});
      const deferred={resolve:(...v)=>{resolve(v[0]);return deferred;},reject:(...v)=>{reject(v[0]);return deferred;},rejectWith:(_c,v)=>{reject(v?.[0]);return deferred;},promise:()=>{promise.done=fn=>{promise.then(fn);return promise;};promise.fail=fn=>{promise.catch(fn);return promise;};return promise;}};
      promise.catch(()=>{});return deferred;
    };
    const tokenRequest=(url,attempts)=>{
      const jq=typeof window.jQuery?.ajax==='function'?window.jQuery:null;
      const once=()=>jq?new Promise((resolve,reject)=>jq.ajax({type:'GET',url,cache:false}).done(resolve).fail((xhr)=>reject(xhr))):fetch(url+(url.includes('?')?'&':'?')+'_='+Date.now(),{credentials:'same-origin',cache:'no-store'}).then(r=>r.ok?r.text():Promise.reject({responseText:'HTTP '+r.status}));
      const run=left=>once().catch(error=>{console.log('AjaxRetry attempt :'+left);if(left-1>0)return run(left-1);throw error;});
      return run(attempts);
    };
    window.shell.getTokenDeferred = function () {
      const deferred=deferredOf();
      const holder=document.getElementById('antiforgerytoken');
      const value=tokenInput()?.value||(holder?'':token);
      if(value){deferred.resolve(value);return deferred.promise();}
      pendingTokens.push(deferred);
      if(pendingTokens.length===1)
        tokenRequest(holder.getAttribute('data-url')||'/_layout/tokenhtml',3).then(html=>{
          const target=document.getElementById('antiforgerytoken');if(target)target.innerHTML=html;
          const current=tokenInput()?.value;for(const queued of pendingTokens.splice(0))queued.resolve(current);
        },error=>{
          if(error?.responseText)console.log('GetAntiForgeryToken failedDetails: '+error.responseText);
          for(const queued of pendingTokens.splice(0))queued.reject();
        });
      return deferred.promise();
    };
    window.shell.refreshToken ||= function () {
      const url=document.getElementById('antiforgerytoken')?.getAttribute('data-url')||'/_layout/tokenhtml';
      return tokenRequest(url,3).then(html=>{
        for(const input of [...document.querySelectorAll('input[name="__RequestVerificationToken"]')]){const template=document.createElement('template');template.innerHTML=html;input.replaceWith(...template.content.childNodes);}
        const holder=document.getElementById('antiforgerytoken');if(holder&&!tokenInput())holder.innerHTML=html;
        return /value="([^"]+)"/.exec(html)?.[1];
      },error=>{if(error?.responseText)console.log('GetAntiForgeryToken failedDetails: '+error.responseText);});
    };
    window.shell.ajaxSafePost ||= function (options, form) {
      const jq=typeof window.jQuery?.Deferred==='function'?window.jQuery:null;const deferred=deferredOf();
      window.shell.getTokenDeferred().done(value=>{
        if(options.mimeType==='multipart/form-data'){if(!options.data)options.data=new FormData();options.data.append('__RequestVerificationToken',value);}
        else if(form&&jq)jq('<input>').attr('name','__RequestVerificationToken').attr('type','hidden').appendTo(form).val(value);
        else{options.headers||={};options.headers.__RequestVerificationToken=value;}
        if(form&&typeof form.ajaxSubmit==='function'){const complete=options.complete;options.complete=xhr=>window.validateLoginSession(null,null,xhr,complete);form.ajaxSubmit(options);return;}
        if(!jq){deferred.reject();return;}
        jq.ajax(options).done((data,status,xhr)=>window.validateLoginSession(data,status,xhr,deferred.resolve)).fail(deferred.reject);
      }).fail(function(){deferred.rejectWith(this,arguments);});
      return deferred.promise();
    };
    // Native: an AJAX response whose X-Responded-JSON reports 401/403 sends the browser to sign-in.
    window.redirectToLogin ||= function () { window.location.replace(window.location.origin+'/SignIn?returnUrl='+encodeURIComponent(window.location.href)); };
    window.validateLoginSession ||= function (data, status, xhr, callback) {
      let responded=null;try{responded=JSON.parse(xhr?.getResponseHeader?.('x-responded-json')??'null');}catch{responded=null;}
      if(responded?.status===401||responded?.status===403){window.redirectToLogin();return;}
      if(typeof callback==='function')callback(data,status,xhr);
    };
    window.portal ||= {};window.portal.IsRequestedFromMaker ||= function(){return false;};
    const installLegacyJQueryEvents=()=>{const jq=window.jQuery;if(!jq?.fn||jq.fn.load?.__ppSimLegacy)return;const load=jq.fn.load;const handler=function(first,...rest){return typeof first==='function'?this.on('load',first):load.apply(this,[first,...rest]);};handler.__ppSimLegacy=true;jq.fn.load=handler;};installLegacyJQueryEvents();document.addEventListener('load',installLegacyJQueryEvents,true);
    ${clientPortalObjectRuntime(identity, { ...portalSite, traceId })}
    // One stream per portal tab. Parent navigation reloads its managed frames;
    // per-frame streams exhaust the browser's same-origin HTTP connection pool.
    if(window.parent===window){
      const connect=()=>{
        if(simulation.reloadStream&&simulation.reloadStream.readyState!==2)return;
        const events=simulation.reloadStream=new EventSource('/__sim/events');
        // A source change can finish before the initial stream connects, or
        // while a page is suspended. The ready revision closes that event gap.
        events.addEventListener('ready',event=>{
          const rendered=Number(simulation.revision),current=Number(event.data);
          if(simulation.reloadStream===events&&Number.isSafeInteger(rendered)&&Number.isSafeInteger(current)&&rendered!==current)location.reload();
        });
        events.addEventListener('reload',()=>location.reload());
      };
      const close=()=>{simulation.reloadStream?.close();simulation.reloadStream=null;};
      window.addEventListener('pagehide',close);window.addEventListener('pageshow',connect);connect();
    }
  })();`;
}

/**
 * The local $pages client API and modern list / document grid adapter (lib/pages-client-api.js), loaded right after the
 * page runtime script, before authored scripts. server.mjs serves it at PAGES_CLIENT_API_SCRIPT. A page that loads the
 * platform bundles references no /__sim-static path (platform-manifest.test.mjs), so there it runs inline.
 */
export const PAGES_CLIENT_API_SCRIPT = '/__sim-static/pages-client-api.js';
export const PAGES_CLIENT_API_FILE = new URL('./pages-client-api.js', import.meta.url);
const PAGES_CLIENT_API_SOURCE = readFileSync(PAGES_CLIENT_API_FILE, 'utf8').replace(
  /<\/script/gi,
  String.raw`<\/script`,
);
/** Static native platform compatibility scripts served by lib/native-services.mjs. */
const NATIVE_GRID_SCRIPT = '/__sim-static/native/entity-grid-compat.js';
/**
 * A native form control the platform cannot render aborts the server form's content: the
 * control's output stops at the failed cell (closing the section wrapper, column and tab; a
 * bottom progress indicator lands after the wrapper), the Liquid closing tags directly after the
 * control still appear, then the server form ends (triggers include an inline web resource, a quick
 * view on a postback-rendered step, a control id clashing with a reference entity's read-only
 * form). lib/platform-manifest.mjs webFormsForm cuts the content after this marker.
 */
export const RENDER_ABORT_MARKER = '<!--paqvilo-mirage-render-aborted-->';
/** A form showing a captcha to the visitor (lib/platform-manifest.mjs registers its script resources). */
const CAPTCHA_MARKER = '<!--pp-captcha-->';
const RADCAPTCHA_VERSION = '2026.2.708.462';
const CAPTCHA_ERROR =
  "<a href='#captcha' onclick='javascript:scrollToAndFocusCapatch();return false;'>Captcha is incorrect, please re-enter captcha.</a>";
/** The application root relative to a page path, as ASP.NET writes control URLs ("/a/b/" → "../../"). */
const applicationRoot = (pathname) => '../'.repeat(Math.max(0, String(pathname).split('/').length - 2));
/**
 * The refreshable part of the Telerik RadCaptcha control (its update panel ctl01): the image, the
 * refresh link and the audio link of one challenge, named after the control's unique id
 * ("…$captcha"); the challenge guid is per render. Mirage serves a placeholder image and
 * silent audio and accepts no answer (native-form-submission.mjs rejects a captcha step).
 */
function captchaChallenge(unique, pathname, guid = randomUUID(), selfClose = false) {
  const client = unique.replaceAll('$', '_');
  const resource = (type) =>
    `${applicationRoot(pathname)}Telerik.Web.UI.WebResource.axd?type=${type}&amp;isc=cust&amp;guid=${guid}`;
  return `<img id="${client}_CaptchaImageUP" alt="This&#32;is&#32;a&#32;CAPTCHA&#32;image,&#32;use&#32;shortcut&#32;Ctrl&#32;+&#32;Alt&#32;+&#32;P&#32;to&#32;play&#32;the&#32;alphabet&#32;audio&#32;for&#32;this&#32;image" src="${resource('rca')}" style="height:50px;width:180px;display:block;"${selfClose ? ' /' : ''}><a id="${client}_CaptchaLinkButton" class="rcRefreshImage" title="Generate&#32;a&#32;new&#32;image" href="javascript:__doPostBack(&#39;${attr(jsText(unique))}$CaptchaLinkButton&#39;,&#39;&#39;)" style="display:block;">Generate a new image</a><a href="${resource('cah')}" id="${client}_CaptchaAudioCodeUP" title="Play&#32;the&#32;audio&#32;code" class="rcCaptchaAudioLink" style="display:block;">Play the audio code</a>`;
}
function renderFixtureCaptcha(unique, challenge) {
  const client = unique.replaceAll('$', '_');
  return `<div class="tr"><div class="captcha-cell" id="captcha"><span id="${attr(client)}_ctl00" style="display:none"></span><input type="hidden" data-pp-captcha-challenge name="${attr(unique)}$FixtureChallengeToken" value="${attr(challenge.id)}"><label for="${attr(client)}_Answer">${escape(challenge.prompt)}</label><input type="text" data-pp-captcha-answer name="${attr(unique)}$FixtureAnswerToken" id="${attr(client)}_Answer" maxlength="80" autocomplete="off" required></div></div>`;
}

/** The RadCaptcha control after a form's honeypot box; rcInvalid after a rejected answer. */
function captchaControl(unique, pathname, invalid = false) {
  const client = unique.replaceAll('$', '_');
  return `<div class="tr"><div class="captcha-cell"><div id="${client}" class="RadCaptcha&#32;RadCaptcha_Default${invalid ? '&#32;rcInvalid' : ''}">\n\t\t\t\t<!-- ${RADCAPTCHA_VERSION} --><span id="${client}_ctl00" style="display:none;"></span><div id="${client}_SpamProtectorPanel">\n\t\t\t\t\t<div id="${client}_ctl01">\n\t\t\t\t\t\t${captchaChallenge(unique, pathname)}\n\t\t\t\t\t</div><p><input name="${unique}$CaptchaTextBox" type="text" maxlength="7" id="${client}_CaptchaTextBox"><label for="${client}_CaptchaTextBox" id="${client}_CaptchaTextBoxLabel">Enter the code from the image</label></p>\n\t\t\t\t</div><input id="${client}_ClientState" name="${client}_ClientState" type="hidden">\n\t\t\t</div></div></div>`;
}
/**
 * The ASP.NET AJAX delta answer of the captcha refresh postback (the platform's
 * radcaptcha.onClientLoad refreshes the challenge once the control loads). The page's hidden
 * fields travel back as posted (__VIEWSTATE keeps the anti-forgery key).
 */
export function captchaRefreshDelta(unique, pathname, posted = new URLSearchParams()) {
  const segment = (type, id, content) => `${content.length}|${type}|${id}|${content}|`;
  const panel = `${unique}$ctl01`;
  const announce =
    "$('a.rcRefreshImage').parent().append('<div class=\"alert sr-only\" role=\"alert\"  aria-label=\"The new image is ready\"><span aria-hidden=\"true\">The new image is ready</span></div>');$(document).keydown(function(event){if(event.altKey && event.ctrlKey &&event.key == 'p'){$('.RadCaptcha').find('audio').first()[0].play();}});";
  return (
    segment('#', '', '4') +
    segment('updatePanel', panel.replaceAll('$', '_'), captchaChallenge(unique, pathname, randomUUID(), true)) +
    segment('hiddenField', '__EVENTTARGET', '') +
    segment('hiddenField', '__EVENTARGUMENT', '') +
    ['__VIEWSTATE', '__VIEWSTATEGENERATOR', '__VIEWSTATEENCRYPTED', '__EVENTVALIDATION']
      .filter((name) => posted.has(name))
      .map((name) => segment('hiddenField', name, posted.get(name)))
      .join('') +
    segment('asyncPostBackControlIDs', '', `${unique}$CaptchaLinkButton,`) +
    segment('postBackControlIDs', '', '') +
    segment('updatePanelIDs', '', `t${panel},`) +
    segment('childUpdatePanelIDs', '', '') +
    segment('panelsToRefreshIDs', '', `${panel},`) +
    segment('asyncPostBackTimeout', '', '90') +
    segment('formAction', '', pathname) +
    segment('scriptStartupBlock', 'ScriptContentNoTags', announce)
  );
}
// The basic form control registers its custom client-validation hook, also ahead of a create denial.
const ENTITY_FORM_CLIENT_VALIDATE = `<script type="text/javascript">function entityFormClientValidate() { // Custom client side validation. Method is called by the submit button's onclick event.\n// Must return true or false. Returning false will prevent the form from submitting.\nreturn true; }</script>`;

/** A __VIEWSTATE value with the anti-forgery key: Mirage's own payload gains k; any other becomes {v:1,k}. */
export function viewStateWithKey(value, key) {
  let state = null;
  if (String(value).startsWith('/wE')) {
    try {
      state = JSON.parse(Buffer.from(String(value).slice(3), 'base64').toString('utf8'));
    } catch {
      state = null;
    }
  }
  return (
    '/wE' +
    Buffer.from(
      JSON.stringify(state && typeof state === 'object' && state.v === 1 ? { ...state, k: key } : { v: 1, k: key }),
    ).toString('base64')
  );
}

/** The website id and language of a rendered platform page (its ResourceManager script). */
function pageSite(html) {
  const resources =
    /\/_portal\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/Resources\/ResourceManager\?lang=([A-Z]{2,3}(?:-[A-Z0-9]+)*)/i.exec(
      html,
    );
  const language = resources?.[2] ?? /<html\b[^>]*\blang=["']([^"']+)["']/i.exec(html)?.[1] ?? '';
  return { websiteId: resources?.[1] ?? '', language };
}

export function injectRuntime(
  html,
  token,
  revision,
  identity = {},
  traceId = null,
  languages = null,
  // rootTraceId: the page's trace-store trace id; sent: shown the document as it leaves here (the caller's record of
  // what it answers), it changes nothing; injectedScripts: the response's injected-script marker under a nonce policy
  // (lib/document-injection.mjs scriptMarker); pageClock: the script of page-clock.mjs, which must run first
  { rootTraceId = null, sent = null, site = {}, injectedScripts = null, pageClock = '' } = {},
) {
  // The trace id travels in the x-sim-trace-id header and the runtime script only: a meta
  // element would shift every head child the platform renders (charset, viewport, links).
  // The $pages client API (lib/pages-client-api.js) runs right after the runtime, before authored scripts.
  // languages: the site's active website language codes (the client object's activeLanguages, $pages.languages.getAll).
  let runtime =
    pageClock +
    clientRuntime(token, revision, identity, traceId, {
      ...pageSite(html),
      ...(languages?.length ? { languages } : {}),
      ...site,
      rootTraceId,
    });
  if (html.includes(LOCAL_POWERBI_ATTRIBUTES)) runtime += `\n;(${installLocalPowerBi})();`;
  const mark = scriptMarker(injectedScripts);
  const script = hasPlatformBundles(html)
    ? `<script${mark} data-paqvilo-mirage-runtime>${runtime}\n${PAGES_CLIENT_API_SOURCE}</script>`
    : `<script${mark} data-paqvilo-mirage-runtime>${runtime}</script><script${mark} src="${PAGES_CLIENT_API_SCRIPT}" data-paqvilo-mirage-runtime></script>`;
  // The server form's __VIEWSTATE carries the visitor's anti-forgery key (k), as ASP.NET binds
  // ViewState to the visitor (ViewStateUserKey): WebForms postbacks then post the page's own
  // fields only (the bodies carry no __RequestVerificationToken; lib/native-postback.mjs
  // nativeViewStateKey, lib/webforms-compat.js).
  // Decode the attribute once: chained replacements would decode nested entities twice. A proved document stamps the
  // input with its binding directly after the tag name (lib/render-provenance.mjs attributeOffset).
  if (token && !site.isSpaSite)
    html = html.replace(
      /(<input(?: data-paqvilo-source="[^"]*")? type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value=")([^"]*)(")/g,
      (_match, open, value, close) =>
        `${open}${attr(
          viewStateWithKey(
            value.replace(/&(?:amp|quot);/g, (entity) => (entity === '&amp;' ? '&' : '"')),
            token,
          ),
        )}${close}`,
    );
  // The insertions go to the document's real head and body tags (lib/document-injection.mjs), the last one first so
  // the earlier offsets stay valid.
  const anchors = documentAnchors(html);
  // The managed grid/lookup/notes runtime loads after the page content, like
  // the native app bundle, so authored ready handlers are registered first. Documents
  // with the platform bundles get it from the app bundle's local equivalent.
  const grid = `<script${mark} src="${NATIVE_GRID_SCRIPT}" data-paqvilo-mirage-native></script>`;
  if (!site.isSpaSite && !html.includes(NATIVE_GRID_SCRIPT) && !hasPlatformBundles(html))
    html = anchors.bodyEnd >= 0 ? insertAt(html, anchors.bodyEnd, grid) : html + grid;
  // Native pages always carry the empty anti-forgery holder and its token URL.
  if (!/\bid=["']antiforgerytoken["']/i.test(html) && anchors.bodyStart >= 0)
    html = insertAt(html, anchors.bodyStart, `<div id="antiforgerytoken" data-url="/_layout/tokenhtml"></div>`);
  const answered = anchors.headStart >= 0 ? insertAt(html, anchors.headStart, script) : script + html;
  sent?.(answered);
  return answered;
}

/**
 * Use the observed managed CKEditor bytes, binding HTML as the native JSON input.
 * The compatibility editor's DOMPurify factory runs with its own module/exports
 * and no AMD define, so its instance is private to the editor: it neither
 * replaces a page's DOMPurify global nor registers with a page's AMD loader.
 */
let compatibilitySanitizerSource;
let compatibilityStylesSource;
function clientRichTextRuntime(settings) {
  const data = JSON.stringify(settings).replaceAll('<', String.raw`\u003c`);
  const compatibility = Object.values(settings).some((setting) => setting.compatibility);
  if (compatibility) {
    compatibilitySanitizerSource ??=
      '(function(){var module={exports:{}},exports=module.exports,define;\n' +
      readFileSync(createRequire(import.meta.url).resolve('dompurify/purify.min.js'), 'utf8').replace(
        /<\/script/gi,
        String.raw`<\/script`,
      ) +
      '\nreturn module.exports;})()';
    // Only package-owned CSS reaches the compatibility editor's constructed stylesheets.
    compatibilityStylesSource ??= JSON.stringify(
      readFileSync(new URL('./richtext-compat.css', import.meta.url), 'utf8'),
    ).replaceAll('<', String.raw`\u003c`);
  }
  return (
    '(' +
    mountRichTextEditors.toString() +
    ')(' +
    data +
    (compatibility ? ',' + compatibilitySanitizerSource + ',' + compatibilityStylesSource : '') +
    ');'
  );
}

// Native component rendering (basic forms, advanced forms, lists, subgrids,
// lookups). Local markup contracts are described in
// mirage/docs/forms-lists-parity.md; behaviour is supplied by webforms-compat.js and
// entity-grid-compat.js against the services in native-services.mjs.

const canonicalId = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
const scalarValue = (value) => (value && typeof value === 'object' ? (value.id ?? value.value) : value);
const json = (value) => JSON.stringify(value).replaceAll('<', String.raw`\u003c`);
const attr = (value) => escape(value);
// Escapes text for the inside of a JavaScript string literal. Callers add the quotes, and inside an
// HTML attribute they also attribute-escape the result.
const JS_TEXT_ESCAPES = {
  '\\': String.raw`\\`,
  '"': String.raw`\"`,
  "'": String.raw`\'`,
  '<': String.raw`\u003c`,
  '>': String.raw`\u003e`,
  '&': String.raw`\u0026`,
  '\n': String.raw`\n`,
  '\r': String.raw`\r`,
  '\u2028': String.raw`\u2028`,
  '\u2029': String.raw`\u2029`,
};
const jsText = (value) => String(value ?? '').replaceAll(/[\\"'<>&\n\r\u2028\u2029]/g, (char) => JS_TEXT_ESCAPES[char]);
const fieldOf = (record, name) => portalField(record ?? {}, name);
const truthy = (value) => value === true || /^(true|1)$/i.test(String(value ?? ''));
const base64Json = (value) => Buffer.from(JSON.stringify(value)).toString('base64');

const RADIO_CLASS = '67fac785-cd58-4f9f-abb3-4b7ddc6ed5ed';
const DROPDOWN_CLASS = '3ef39988-22bb-4f0b-bbbe-64b5a3748aee';
const FORM_MODE = { insert: 100000000, edit: 100000001, readOnly: 100000002 };

function componentError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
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

/** Merge basic/advanced form metadata (adx_entityformmetadata / adx_webformmetadata). */
function formMetadataRows(portal, definition, stepId) {
  return (portal.records ?? []).filter(
    (row) =>
      ['basicformmetadata', 'advancedformmetadata'].includes(row.kind) &&
      formMetadataApplies(row) &&
      ((definition && canonicalId(fieldOf(row, 'entityform')) === canonicalId(definition.id)) ||
        (stepId && canonicalId(fieldOf(row, 'webformstep')) === canonicalId(stepId))),
  );
}

const metadataFor = (rows, type, predicate) =>
  rows.find((row) => Number(fieldOf(row, 'type') ?? 100000000) === type && predicate(row));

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
    const own = sessionRecord(session, schema.stepId);
    if (own) return { mode: mode === FORM_MODE.insert ? FORM_MODE.edit : mode, id: own };
    if (mode === FORM_MODE.insert) return { mode, id: null };
    // WebForm.cs: a later step whose source is "Result From Previous Step" (or
    // that declares no source) edits the record saved by the previous step.
    const sourceType = Number(fieldOf(component, 'entitysourcetype') ?? 100000003);
    if (sourceType === 100000003) {
      const sourceStep = fieldOf(component, 'entitysourcestep');
      const previous = sourceStep ? sessionRecord(session, sourceStep) : previousSessionRecord(session, schema.stepId);
      return { mode, id: previous ?? params.id ?? null, queryName: 'id' };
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
  const id = params[queryName] ?? (modal ? params.id : undefined) ?? (kind === 'webform' ? params.id : undefined);
  // An advanced form step whose own parameter is absent binds the page's `id` (the step reached by Next keeps it).
  const own = params[queryName] != null;
  const fallback = kind === 'webform' && !own && id != null;
  return {
    mode,
    id: id ?? null,
    queryName,
    ...(fallback ? { idFallback: true } : {}),
    ...(kind === 'webform' && own ? { ownParameter: true } : {}),
  };
}

// The static arguments of a native field component. The bound value is not an argument: the host reads it from the
// field's hidden input. A FormXml binding of another column is not honoured by the Power Pages host (that property
// gets no value, captured), so it is left out and named.
function nativeCodeComponentBindings(field, component) {
  const args = { disabled: field.readOnly };
  const properties = [];
  const propertyTypes = {};
  const ignored = [];
  for (const [name, parameter] of Object.entries(component.parameters)) {
    if (parameter.kind === 'static') {
      args[name] = parameter.value;
      continue;
    }
    if (parameter.kind !== 'binding')
      return {
        error: `Code component ${component.name} has an unresolved or unsupported native property binding: ${name}.`,
      };
    if (parameter.column !== field.name) {
      ignored.push(name);
      continue;
    }
    properties.push(name);
    if (parameter.type) propertyTypes[name] = parameter.type;
  }
  return { args, properties, propertyTypes, ignored };
}

// Skip findings are reported once per loaded portal sources (form, field, reason): every page render and quick view
// reload would otherwise repeat them in the bounded diagnostic buffer. A source reload reports them again.
const reportedNativeSkips = new WeakMap();
function nativeSkipUnreported(portal, key) {
  if (!portal || typeof portal !== 'object') return true;
  let reported = reportedNativeSkips.get(portal);
  if (!reported) {
    reported = new Set();
    reportedNativeSkips.set(portal, reported);
  }
  const text = JSON.stringify(key);
  if (reported.has(text)) return false;
  reported.add(text);
  return true;
}

function nativeOtherColumnBindingMessage(component, field, ignored) {
  const which = ignored.length === 1 ? 'that property' : 'those properties';
  return `Code component ${component.name} on ${field.label} binds ${ignored.join(', ')} to other columns; like the Power Pages host, Mirage gives ${which} no value.`;
}

// The column facts the field host derives the bound property's attributes from (lib/code-components-client.js).
function nativeBindingColumnFacts(field, tableFields) {
  // LOCAL MODEL, unproven: the captured columns were not secured (IsSecured false, security editable and readable on
  // edit, insert and read-only forms). A column-secured field reports IsSecured and, when the form renders it
  // read-only for the visitor, a security that is not editable.
  const secured = field.isSecured === true || tableFields[field.name]?.isSecured === true;
  return {
    attributes: {
      LogicalName: field.name,
      Options: nativeCodeComponentOptions(field) ?? null,
      // The column's own maximum length (a text property reports it up to 100, captured).
      MaxLength: Number.isInteger(field.maxLength) ? field.maxLength : null,
      IsSecured: secured,
    },
    security: { secured, readable: true, editable: !(secured && field.readOnly === true) },
    column: {
      logicalName: field.name,
      dataverseType: field.dataverseType ?? null,
      ...(field.control === 'datetime' ? { dateOnly: nativeDateOnly(field) } : {}),
    },
  };
}

/** Why an exported or enabled field component is not mounted on a native field that renders without it, or null. */
function nativeCodeComponentSkip(field, referenceForm, readOnlyForm) {
  const enabled = field.controlStyle === 756150001;
  if (enabled && field.hidden)
    return {
      reason: 'PCF_NATIVE_HIDDEN_FIELD',
      message: `Code component metadata for ${field.label} is enabled on a hidden field; like the Power Pages host, Mirage renders neither the cell nor an input for it, so the form posts no value.`,
    };
  if (enabled && readOnlyForm && field.codeComponent && ['richtext', 'status', 'state'].includes(field.control))
    return {
      reason: 'PCF_NATIVE_READ_ONLY_FIELD',
      message: `Code component ${field.codeComponent.name} on ${field.label} is not mounted on a read-only form: like the Power Pages host, Mirage renders the native read-only ${field.control === 'richtext' ? 'text' : 'status'} control.`,
    };
  if (referenceForm && field.codeComponent)
    return {
      reason: 'PCF_NATIVE_REFERENCE_FORM',
      message: `Code component ${field.codeComponent.name} on ${field.label} is exported on a quick view or reference read-only form; like the Power Pages host, Mirage renders it without a code component host.`,
    };
  return null;
}

/** The saved primary name of the form record when the form renders the name column visibly and it is not column-secured; else null. */
function nativeRecordName(record, mapping, fields, tableFields) {
  const column = mapping.nameColumn;
  const field = column && fields.find((candidate) => candidate.name === column);
  if (!field || field.hidden || field.isSecured || tableFields[column]?.isSecured) return null;
  const name = scalarValue(record?.[column]);
  return name == null ? null : String(name);
}

// Choice options of a native PCF field: the column options with their colour; Two Options use the labels the native
// control renders (No/Yes by default); a status (statecode) column hands the component none (captured).
function nativeCodeComponentOptions(field) {
  if (field.control === 'state') return [];
  const options =
    field.control === 'boolean' && !field.options?.length
      ? [
          { value: 0, label: 'No' },
          { value: 1, label: 'Yes' },
        ]
      : field.options;
  return options?.map((option) => ({
    Label: option.label,
    Value: Number(option.value),
    ...(option.color ? { Color: option.color } : {}),
  }));
}

/** The native control kind and date behaviour of a field, as the field host's hidden value carries them. */
function nativeFieldColumn(field) {
  return {
    control: field.control,
    behavior: field.dateTimeBehavior ?? field.behavior ?? (nativeDateOnly(field) ? 'DateOnly' : 'UserLocal'),
  };
}

/** The Power Pages markup of a mounted field component (captured): no native control, the
 * host element named by the FormXml control, its configuration span and control view, and the hidden input that
 * holds the value as JSON and posts it. The local host script, mount element and mount script sit in the control view
 * (the platform loads its bundle script before the configuration span instead). A read-only form drops the change handler and marks the container. */
function nativeFieldComponentMarkup({
  field,
  component,
  host,
  nameAttribute,
  current,
  disabled,
  readOnlyForm,
  dynamic,
  statics = {},
  platformScripts = '',
}) {
  const id = field.id ?? field.name;
  const column = nativeFieldColumn(field);
  const value = nativeFieldServerValue(column, current);
  // Set static inputs stand next to the value (captured).
  const properties = { ...statics };
  if (['picklist', 'multiselect', 'status'].includes(field.control)) {
    properties.value_Options = (nativeCodeComponentOptions(field) ?? []).map((option) => ({
      Value: option.Value,
      Label: { LocalizedLabels: [{ Label: option.Label }], UserLocalizedLabel: { Label: option.Label } },
      Color: option.Color ?? null,
    }));
    properties.value_DefaultValue = null;
    if (field.control !== 'picklist') properties.value_DisplayName = field.label;
  }
  if (dynamic && value != null) properties.value = value;
  const controlContext = {
    UniqueId: `${id}_ControlView`,
    ControlId: id,
    GridDataControlId: null,
    ControlName: component.name,
    ControlProperties: properties,
    IsDisabled: disabled,
    PcfControlHiddenValueId: id,
    PcfDynamicProperyName: dynamic ?? null,
  };
  // The manifest configuration (data-pcf-control) is reduced: the local mount specification carries the manifest.
  const manifest = { SubscribedFunctionalities: {}, DataConnectors: [], AuthConfigPropertiesGroups: [], Resources: [] };
  const hostId = nativeFieldHostId(component.controlId, id);
  const hidden = dynamic ? nativeFieldHiddenValue(column, current) : '';
  return `<div id="${attr(hostId)}"${readOnlyForm ? '' : ' onchange="setIsDirty(this.id);"'}><span id="${attr(id)}_Container" class="flexbox"${readOnlyForm ? ' readonly="readonly"' : ''}>${platformScripts}<span id="PcfControlConfig_${attr(id)}" data-pcf-control="${attr(JSON.stringify(manifest))}" pcf-controlcontext="${attr(JSON.stringify(controlContext))}"></span><div id="${attr(id)}_ControlView" class="flexbox">${host}</div></span></div><input type="hidden" name="${nameAttribute}" id="${attr(id)}" value="${attr(hidden)}">`;
}

function buildNativeLookupLayouts(field, lookupBase, context) {
  const {
    portal,
    schemas,
    metadata,
    store,
    kind,
    definition,
    schema,
    identity,
    websiteId,
    formLanguage,
    bs,
    disableSorting,
    createForm,
    modal,
  } = context;
  const createSchema = createForm && (schemas[createForm.id] ?? schemas[createForm.name]);
  const createEntity = canonicalId(createSchema?.entity ?? createForm?.entityName);
  const isInsert = createForm && Number(createSchema?.mode ?? createForm.mode ?? FORM_MODE.insert) === FORM_MODE.insert;
  let layouts = [];
  try {
    const model = nativeLookupModel({
      portal,
      schemas,
      metadata,
      store,
      kind,
      formId: definition?.id,
      stepId: schema.stepId,
      field: field.name,
    });
    layouts = model.views.map((view) => {
      const entity = canonicalId(view.entity);
      const targetMapping = store.resolveMapping(entity);
      const canCreate =
        isInsert && (!createEntity || entity === createEntity) && formCreateAllowed(store, entity, identity ?? {});
      const viewModel = {
        ...lookupBase,
        entity,
        idColumn: targetMapping.idColumn,
        primaryName: targetMapping.nameColumn ?? null,
        views: [view],
        insertActionLink: canCreate ? { Enabled: true, Type: 3 } : undefined,
      };
      return buildLayout({
        view,
        entity,
        idColumn: targetMapping.idColumn,
        primaryName: targetMapping.nameColumn ?? null,
        metadata,
        masked: gridMasked({ store, identity }),
        disableSorting,
        settings: {},
        // A Bootstrap 5 lookup dialog's configuration carries the empty GUID as its id.
        configuration: {
          ...viewConfiguration(viewModel, view, { actions: [], websiteId, language: formLanguage }),
          ...(bs.v5 ? { Id: EMPTY_GUID } : {}),
        },
        secure: {
          t: 'lookup',
          w: websiteId,
          kind,
          form: definition?.id,
          step: schema.stepId ?? null,
          field: field.name,
          view: view.id,
          // The form stands in a create or edit dialog, not on a page (gridReadKind in native-services.mjs).
          ...(modal ? { dialog: true } : {}),
        },
        selectColumn: true,
      });
    });
  } catch (error) {
    if (!/LOOKUP_TARGET_UNRESOLVED|LookupNotBound|FormNotFound|FormSchemaRequired/.test(error.code ?? '')) throw error;
  }
  if (bs.v5) styleNativeLookupSelectionColumn(layouts);
  return layouts;
}

function styleNativeLookupSelectionColumn(layouts) {
  for (const layout of layouts) {
    for (const column of layout.Columns ?? []) {
      if (column.Type === 1 && typeof column.Name === 'string')
        column.Name = column.Name.replace('sr-only', 'visually-hidden');
    }
  }
}

function validatorMarkup(validators, { readonly = false } = {}) {
  return (
    validators
      // A regular expression validator renders no marker text.
      .map(
        (validator) =>
          `<span id="${attr(validator.id)}"${validator.isvalid === 'False' ? '' : validatorStyle(validator)}${readonly ? ' readonly="readonly"' : ''}>${validator.id.startsWith('RegularExpressionValidator') ? '' : '*'}</span>`,
      )
      .join('')
  );
}

function validatorStyle(validator) {
  return ` style="${validator.display === 'Dynamic' || validator.display === 'None' ? 'display:none;' : 'visibility:hidden;'}"`;
}

// Field ids the platform generates: letters, digits, '_', '-', '.' and ':'. Other ids are attribute-escaped and quoted.
const PLAIN_FIELD_ID = /^[\w.:-]+$/;
const referenceControlAttribute = (fieldId) =>
  PLAIN_FIELD_ID.test(String(fieldId)) ? `referenceControlId=${fieldId}` : `referenceControlId="${attr(fieldId)}"`;

// A lookup box focuses its visible name box.
export function summaryLink(fieldId, message, linksEnabled, focusId = fieldId) {
  if (!linksEnabled) return message;
  // The platform inserts the configured message as it is, with links on or off (native observation); only the field id is escaped.
  const labelId = `${fieldId}_label`;
  return `<a href='#${attr(labelId)}' onclick='javascript:scrollToAndFocus("${attr(jsText(fieldId + '_label'))}","${attr(jsText(focusId))}");return false;' ${referenceControlAttribute(fieldId)}>${message} </a>`;
}

/** The stock date picker's format message. The platform leaves its second placeholder unfilled (hosted captures). */
export const dateFormatMessage = (label) => `${label} must have a valid date format. Example: {1}`;

/** Native validators (ASP.NET ids, Page_Validators expandos) for one field. */
function fieldValidators(field, { linksEnabled, numberCopyLocale }) {
  // CellTemplate instantiates validators unless the field itself is read-only; a read-only
  // form keeps them.
  if ((field.fieldReadOnly ?? field.readOnly) || field.hidden) return [];
  // A required file or image column has no validator and is saved empty (hosted captures 2026-12-22 and 2026-12-24, two
  // runs each).
  if (['file', 'image'].includes(field.control)) return [];
  const validators = [];
  const label = field.label ?? field.name;
  const id = field.name;
  const focus = field.control === 'lookup' && field.lookupStyle !== 'dropdown' ? `${id}_name` : id;
  const checkbox =
    field.control === 'boolean' && ![RADIO_CLASS, DROPDOWN_CLASS].includes(canonicalId(field.controlClassId));
  if (field.required && checkbox)
    // CheckboxValidator is server-side only: its client evaluation always passes.
    validators.push({
      id: `RequiredFieldValidator${id}`,
      controltovalidate: id,
      errormessage: summaryLink(
        id,
        field.requiredMessage || `To continue, select the check box labeled "${label}".`,
        linksEnabled,
        focus,
      ),
      display: 'Dynamic',
      evaluationfunction: 'CustomValidatorEvaluateIsValid',
    });
  // The required validator follows the e-mail format validator and the number format and range
  // validators; for other boxes it comes first.
  const requiredLate = ['email', 'integer', 'decimal', 'double', 'money', 'datetime'].includes(field.control);
  const required =
    field.required && !checkbox
      ? {
          id: `RequiredFieldValidator${id}`,
          controltovalidate: field.controlToValidate ?? id,
          errormessage: summaryLink(id, field.requiredMessage || `${label} is a required field.`, linksEnabled, focus),
          display: 'Dynamic',
          evaluationfunction: 'RequiredFieldValidatorEvaluateIsValid',
          initialvalue: '',
        }
      : null;
  if (required && !requiredLate) validators.push(required);
  if (field.pattern)
    validators.push({
      id: `RegularExpressionValidator${id}`,
      controltovalidate: id,
      errormessage: summaryLink(id, field.patternMessage || `${label} is not valid.`, linksEnabled, focus),
      display: 'Dynamic',
      evaluationfunction: 'RegularExpressionValidatorEvaluateIsValid',
      validationexpression: field.pattern,
    });
  const format = {
    email: ['EmailFormatValidator', `${label} must be a valid email address.`],
    integer: ['IntegerValidator', nativeNumberFormatMessage(field, numberCopyLocale, 'integer')],
    decimal: ['FloatValidator', nativeNumberFormatMessage(field, numberCopyLocale, 'decimal')],
    double: ['FloatValidator', nativeNumberFormatMessage(field, numberCopyLocale, 'double')],
    datetime: ['DateFormatValidator', dateFormatMessage(label)],
  }[field.control];
  const formatValidator = format && {
    id: `${format[0]}${id}`,
    controltovalidate: id,
    errormessage: summaryLink(id, field.validationMessage || format[1], linksEnabled, focus),
    evaluationfunction: 'CustomValidatorEvaluateIsValid',
  };
  appendFormatAndLengthValidators({ field, validators, formatValidator, required, id, label, linksEnabled, focus });
  appendRangeAndLateRequired({ field, validators, required, requiredLate, id, linksEnabled, focus, numberCopyLocale });
  return validators;
}

function appendFormatAndLengthValidators({
  field,
  validators,
  formatValidator,
  required,
  id,
  label,
  linksEnabled,
  focus,
}) {
  // The e-mail format validator precedes the maximum length validator.
  if (formatValidator && field.control === 'email') validators.push(formatValidator);
  if (required && field.control === 'email') validators.push(required);
  if (field.maxLength && ['text', 'email', 'textarea'].includes(field.control))
    // Like the hosted control, these CustomValidators run on the server. They
    // deliberately have no clientvalidationfunction: a format error posts back.
    validators.push({
      id: `MaximumLengthValidator${id}`,
      controltovalidate: id,
      errormessage: summaryLink(
        id,
        `${label} exceeds the maximum length of ${field.maxLength} characters.`,
        linksEnabled,
        focus,
      ),
      evaluationfunction: 'CustomValidatorEvaluateIsValid',
    });
  if (formatValidator && field.control !== 'email') validators.push(formatValidator);
}

function appendRangeAndLateRequired({
  field,
  validators,
  required,
  requiredLate,
  id,
  linksEnabled,
  focus,
  numberCopyLocale,
}) {
  if (
    ['integer', 'decimal', 'double', 'money'].includes(field.control) &&
    (field.minimum != null || field.maximum != null)
  )
    validators.push({
      id: `RangeValidator${id}`,
      controltovalidate: id,
      errormessage: summaryLink(
        id,
        field.rangeMessage || nativeRangeMessage(field, numberCopyLocale),
        linksEnabled,
        focus,
      ),
      evaluationfunction: 'CustomValidatorEvaluateIsValid',
      ...nativeRangeValues(field),
      type: field.control === 'integer' ? 'Integer' : 'Double',
    });
  if (required && requiredLate && field.control !== 'email') validators.push(required);
}

/** The range validator's bounds, a bound absent from the metadata being the column type's supported limit. */
function nativeRangeValues(field) {
  const [minimum, maximum] = nativeRangeBounds(field);
  return { minimumvalue: String(minimum ?? ''), maximumvalue: String(maximum ?? '') };
}

function validatorStartupScript(validators, summaryId, summaryHeader, group = '') {
  const lines = [];
  lines.push(
    `var Page_ValidationSummaries = (window.Page_ValidationSummaries || []).concat([document.getElementById(${json(summaryId)})]);`,
    `var Page_Validators = (window.Page_Validators || []).concat([${validators.map((validator) => 'document.getElementById(' + json(validator.id) + ')').join(', ')}].filter(Boolean));`,
  );
  for (const validator of validators) {
    lines.push(`(function(){var v=document.getElementById(${json(validator.id)});if(!v)return;`);
    for (const [key, value] of Object.entries(validator))
      if (key !== 'id' && value !== undefined) lines.push(`v.${key}=${json(String(value))};`);
    // A form validation group scopes its validators and summary to its buttons.
    if (group) lines.push(`v.validationGroup=${json(String(group))};`);
    lines.push('})();');
  }
  lines.push(
    `(function(){var s=document.getElementById(${json(summaryId)});if(s){s.headertext=${json(summaryHeader)};s.displaymode="BulletList";${group ? 's.validationGroup=' + json(String(group)) + ';' : ''}}})();`,
    'if (typeof(ValidatorOnLoad) == "function") ValidatorOnLoad();',
  );
  return `<script type="text/javascript">//<![CDATA[\n${lines.join('\n')}\n//]]></script>`;
}

/** Bootstrap 3 / Bootstrap 5 tokens of the native control markup (site setting Site/BootstrapV5Enabled). */
const BOOTSTRAP_MARKUP = {
  BootstrapV3: {
    v5: false,
    srOnly: 'sr-only',
    toggle: 'data-toggle',
    dismiss: 'data-dismiss',
    backdrop: 'data-backdrop',
    right: 'pull-right',
    left: 'pull-left',
    info: 'info',
  },
  BootstrapV5: {
    v5: true,
    srOnly: 'visually-hidden',
    toggle: 'data-bs-toggle',
    dismiss: 'data-bs-dismiss',
    backdrop: 'data-bs-backdrop',
    right: 'float-end',
    left: 'float-start',
    info: 'table-info',
  },
};
export const bootstrapMarkup = (settings) => BOOTSTRAP_MARKUP[bootstrapVariant(settings)];
// Bootstrap 5 grid messages carry no inline display style, and the error text has two details spans.
// A message configured in the grid metadata (EmptyMessage, AccessDeniedMessage, ErrorMessage,
// LoadingMessage) renders as the plain text of its wrapper; the defaults keep their alert markup.
function gridMessages(bs = BOOTSTRAP_MARKUP.BootstrapV3, settings = {}, language = {}) {
  const custom = (name) => formText(settings?.[name], '', language);
  const empty = custom('EmptyMessage'),
    denied = custom('AccessDeniedMessage'),
    error = custom('ErrorMessage'),
    loading = custom('LoadingMessage');
  const hidden = bs.v5 ? '' : ' style="display:none"';
  const details = bs.v5
    ? '<span class="details"></span><span class="details"></span>'
    : '<span class="details"></span>';
  return (
    `<div aria-label="${attr(empty || 'There are no records to display.')}" aria-live="polite" class="view-empty message" role="status" tabindex="-1"${hidden}>${empty ? escape(empty) : '<div class="alert alert-block alert-warning">There are no records to display.</div>'}</div>` +
    `<div class="view-access-denied message" role="presentation" tabindex="0"${hidden}>${denied ? escape(denied) : '<div class="alert alert-block alert-danger">You don\'t have permissions to view these records.</div>'}</div>` +
    `<div class="view-error message" role="presentation" tabindex="0"${hidden}>${error ? escape(error) : '<div class="alert alert-block alert-danger">Error completing request.' + details + '</div>'}</div>` +
    `<div class="view-loading message text-center" role="presentation" tabindex="0"${hidden}>${loading ? escape(loading) : '<span class="fa fa-spinner fa-spin" aria-hidden="true"></span> Loading...'}</div>`
  );
}
const LOOKUP_GRID_MESSAGES = `<div aria-label="There are no records to display." aria-live="polite" class="view-empty message" role="status" tabindex="-1" style="display:none"><div class="alert alert-block alert-warning">There are no records to display.</div></div><div class="view-access-denied message" role="presentation" tabindex="0" style="display:none"><div class="alert alert-block alert-danger">You don't have permissions to view these records.</div></div><div class="view-error message" role="presentation" tabindex="0" style="display:none"><div class="alert alert-block alert-danger">Error completing request.<span class="details"></span></div></div><div class="view-loading message text-center" role="presentation" tabindex="0" style="display:none"><span class="fa fa-spinner fa-spin" aria-hidden="true"></span> Loading...</div>`;
const PAGINATION = '<div class="view-pagination" data-current-page="1" data-pages="1" data-pagesize=""></div>';
const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
const SUCCESS_PANEL_V5 = 'message alert success alert alert-success';
const closeButtonClass = (bs) => (bs.v5 ? 'btn-close' : 'close');
/**
 * The message panel's close button: a WebForms postback button that dismisses the alert. Its class and its dismiss
 * attribute are those of the Bootstrap version (recorded 2026-12-24 on the panel of a refused save). It validates the default group, so ASP.NET writes its client validation call only when
 * the form's validators are in that group; a form with a validation group gets none.
 */
function messageCloseButton(buttonPrefix, bs, group = '') {
  const name = `${buttonPrefix}btnCloseMessage`;
  return `<input type="submit" name="${attr(name)}" value="x"${group ? '' : ' onclick="' + attr('javascript:WebForm_DoPostBackWithOptions(new WebForm_PostBackOptions(' + json(name) + ', "", true, "", "", false, false))') + '"'} id="btnCloseMessage" class="${closeButtonClass(bs)}" ${bs.dismiss}="alert" aria-label="close" style="border-style: none">`; // NOSONAR: intentional local script execution or generated handler
}
// The platform's duration choices, in minutes.
const DURATION_MINUTES = [
  1,
  5,
  15,
  30,
  45,
  ...Array.from({ length: 15 }, (_, index) => 60 + index * 30),
  1440,
  2880,
  4320,
];
const plural = (count, unit) => `${count} ${unit}${count === 1 ? '' : 's'}`;
const durationLabel = (minutes) => {
  if (minutes < 60) return plural(minutes, 'minute');
  if (minutes < 1440) return plural(minutes / 60, 'hour');
  return plural(minutes / 1440, 'day');
};
/** Option lists of whole-number formats: duration (fixed minutes), time zone (platform definitions) and language (the site's languages). */
function integerFormatChoices(field, portal) {
  const format = String(field.format ?? '').toLowerCase();
  if (format === 'timezone') return timeZoneChoices();
  if (format === 'duration')
    return DURATION_MINUTES.map((minutes) => ({ value: minutes, label: durationLabel(minutes) }));
  if (format !== 'language') return null;
  const names = new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'standard' });
  const lcids = [...new Set((portal.websiteLanguages ?? []).map((language) => language.lcid).filter(Boolean))];
  return lcids
    .map((lcid) => ({ lcid, code: portalLanguage({ lcid })?.code }))
    .filter((language) => language.code)
    .map(({ lcid, code }) => ({ value: lcid, label: names.of(code) }));
}
// Dataverse column types the portal form does not render (an empty cell).
const UNSUPPORTED_FORM_TYPES = /^bigint$/i;
// HTML web resources (webresourcetype 1; the exported file name carries the extension).
const HTML_WEB_RESOURCE = /\.html?$/i;
// The platform's AttributeType names of those columns (the unsupported cell's message).
const UNSUPPORTED_TYPE_NAMES = { bigint: 'BigInt' };
// After a failed control the platform closes the form view, panel and control wrappers and one
// element past the control (four closing divs more
// than the section's own wrappers; the page's remaining closing tags follow the form's fields).
const TRUNCATED_CLOSE = '</div></div></div></div>';
// ASP.NET omits the value attribute of an input whose value is empty.
const valueAttr = (value) => (String(value ?? '') === '' ? '' : ` value="${attr(value)}"`);
function nativeModal({
  className,
  title,
  body,
  footer = '',
  size = '',
  label,
  bs = BOOTSTRAP_MARKUP.BootstrapV3,
  headingLabel = false,
  dismissText = 'Close',
  rawTitle = false,
  titleAttr = null,
  titleCss = '',
}) {
  // headingLabel: the Bootstrap 5 lookup dialog labels its heading instead of the section.
  // rawTitle: the label and title attributes carry the title markup as is (details, error dialogs).
  // Any other title is escaped markup, so its text is decoded before it is written as an attribute.
  const titleText = rawTitle ? title : decodeXml(plainText(title));
  const labelText = rawTitle ? title : (label ?? titleText);
  const labelAttr = ` aria-label="${attr(labelText)}"`;
  return `<section aria-hidden="true"${headingLabel ? '' : labelAttr} class="modal fade ${className}" ${bs.backdrop}="static" role="dialog" tabindex="-1"><div class="${size ? size + ' ' : ''}modal-dialog"><div class="modal-content"><div class="modal-header"><h1${headingLabel ? labelAttr : ''} class="modal-title${titleCss ? ' ' + attr(titleCss) : ''}" title="${attr(titleAttr ?? titleText)}">${title}</h1><button aria-label="Close" class="form-close" ${bs.dismiss}="modal" style="position: absolute; top: 3%;" tabindex="0" title="${attr(dismissText)}" type="button"><span aria-hidden="true">×</span><span class="${bs.srOnly}">${escape(dismissText)}</span></button></div><div class="modal-body">${body}</div>${footer ? '<div class="modal-footer">' + footer + '</div>' : ''}</div></div></section>`;
}
// An attribute value whose line breaks are CRLF: the HTML parser folds raw CR LF into LF, so the
// platform's indented JSON attributes keep their CR as character references.
const crlfAttr = (value) => attr(value).replaceAll('\n', '&#13;&#10;');
/**
 * Label markup as plain text. `stats`, when a caller passes one, gets `positions`: the characters the delimiter
 * searches step over (tests use it to bound the work).
 */
export function plainText(html, stats) {
  const text = String(html ?? ''),
    parts = [];
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf('<', position);
    const end = start < 0 ? -1 : text.indexOf('>', start + 1);
    if (stats) stats.positions += (end < 0 ? text.length : end + 1) - position;
    if (start < 0) break;
    if (end < 0) break;
    parts.push(text.slice(position, start));
    position = end + 1;
  }
  parts.push(text.slice(position));
  return parts.join('').replaceAll('&nbsp;', ' ').trim();
}
const formModalBody = (page) =>
  `<div class="form-loading"><span class="fa fa-spinner fa-spin fa-4x" aria-hidden="true"></span></div><iframe data-page="${attr(page)}" src="about:blank"></iframe>`;

/**
 * The grid error modal: the platform default (icon title, kept raw in the label and title
 * attributes) or the configured ErrorDialog (plain title, its CssClass on the section, its
 * DismissButtonSrText on the close control and its CloseButtonText in the footer).
 */
function gridErrorModal(bs = BOOTSTRAP_MARKUP.BootstrapV3, dialog = null, language = {}) {
  const title = formText(dialog?.Title, '', language);
  const dismiss = formText(dialog?.DismissButtonSrText, 'Close', language);
  const close = formText(dialog?.CloseButtonText, 'Close', language);
  const css = formText(dialog?.CssClass, '', language);
  const defaultTitle = "<span class='fa fa-exclamation-triangle' aria-hidden='true'></span> Error";
  return nativeModal({
    bs,
    className: `modal-error${css ? ' ' + attr(css) : ''}`,
    title: title ? escape(title) : defaultTitle,
    rawTitle: !title,
    dismissText: dismiss,
    body: "<p>We're sorry, an error has occurred.</p>",
    footer: `<button aria-label="Close" class="cancel btn btn-default" ${bs.dismiss}="modal" tabindex="0" title="Close" type="button">${escape(close)}</button>`,
  });
}

/** Native grid modals (create/edit/details forms, delete, error, workflow, (de)activate). */
function gridModals(page, settings = {}, language = {}, bs = BOOTSTRAP_MARKUP.BootstrapV3) {
  // A configured dialog (CreateFormDialog, EditFormDialog, DetailsFormDialog, DeleteDialog)
  // adds its CssClass to the section, sizes the dialog by Size (none, lg, sm),
  // shows its Title (the create and edit headings keep "Create"/"Edit" as their label and title
  // attribute), its LoadingMessage instead of the spinner and its DismissButtonSrText; the delete
  // dialog asks the delete action's confirmation with the dialog's button texts.
  const dialog = (name, fallback) => formText(settings?.[name]?.Title, fallback, language);
  const configured = (name) => settings?.[name] && typeof settings[name] === 'object';
  const css = (name) =>
    configured(name) && settings[name].CssClass ? ' ' + attr(formText(settings[name].CssClass, '', language)) : '';
  const size = (name) => (configured(name) ? (MODAL_SIZES[Number(settings[name].Size)] ?? '') : 'modal-lg');
  const dismiss = (name) => formText(settings?.[name]?.DismissButtonSrText, 'Close', language);
  // A configured Title is the HTML of the title bar (Learn; captured on a hosted Bootstrap 3 subgrid create dialog).
  const heading = (name, fallback) => (settings?.[name]?.Title ? dialog(name, '') : fallback);
  const body = (name) =>
    configured(name)
      ? `<div class="form-loading">${escape(formText(settings[name].LoadingMessage, '', language))}</div><iframe data-page="${attr(page)}" src="about:blank"></iframe>`
      : formModalBody(page);
  const detailsTitle = heading(
    'DetailsFormDialog',
    "<span class='fa fa-info-circle' aria-hidden='true'></span> View details",
  );
  const deleteAction = gridItemActions(settings).find((action) => action?.Type === 'CrmEntityFormView-DeleteAction');
  const primary = escape(localizedText(settings?.DeleteDialog?.PrimaryButtonText, 'Delete'));
  const close = escape(localizedText(settings?.DeleteDialog?.CloseButtonText, 'Cancel'));
  return [
    nativeModal({
      bs,
      className: `modal-form modal-form-insert${css('CreateFormDialog')}`,
      title: heading('CreateFormDialog', "<span class='fa fa-pencil-square-o' aria-hidden='true'></span> Create"),
      body: body('CreateFormDialog'),
      size: size('CreateFormDialog'),
      label: 'Create',
      titleAttr: 'Create',
      dismissText: dismiss('CreateFormDialog'),
    }),
    nativeModal({
      bs,
      className: `modal-form modal-form-edit${css('EditFormDialog')}`,
      title: heading('EditFormDialog', "<span class='fa fa-edit'></span> Edit"),
      body: body('EditFormDialog'),
      size: size('EditFormDialog'),
      label: 'Edit',
      titleAttr: 'Edit',
      dismissText: dismiss('EditFormDialog'),
    }),
    // The details dialog keeps its raw title markup in the label and title attributes.
    nativeModal({
      bs,
      className: `modal-form modal-form-details${css('DetailsFormDialog')}`,
      title: detailsTitle,
      rawTitle: true,
      body: body('DetailsFormDialog'),
      size: size('DetailsFormDialog'),
      dismissText: dismiss('DetailsFormDialog'),
    }),
    nativeModal({
      bs,
      className: `modal-delete${css('DeleteDialog')}`,
      title: heading('DeleteDialog', "<span class='fa fa-trash-o' aria-hidden='true'></span> Delete"),
      body: escape(
        formText(
          deleteAction?.Confirmation ?? settings?.DeleteDialog?.Confirmation,
          'Are you sure you want to delete this record?',
          language,
        ),
      ),
      footer: `<button aria-label="${primary}" class="primary btn btn-primary" tabindex="0" title="${primary}" type="button">${primary}</button><button aria-label="${close}" class="cancel btn btn-default" ${bs.dismiss}="modal" tabindex="0" title="${close}" type="button">${close}</button>`,
      label: configured('DeleteDialog') && settings.DeleteDialog.Title ? undefined : 'Delete',
      dismissText: dismiss('DeleteDialog'),
    }),
    gridErrorModal(bs, settings?.ErrorDialog, language),
    qualifyGridModal(bs, settings, language),
    // A grid with a Resolve Case action asks for the resolution in its resolve dialog (legacy ResolveCaseModal).
    ...gridItemActions(settings)
      .filter((action) => /^(?:CrmEntityFormView-)?ResolveCaseAction$/.test(action?.Type ?? ''))
      .slice(0, 1)
      .map((action) =>
        resolveCaseDialog({
          bs,
          action,
          dialog: settings?.ResolveCaseDialog,
          actionIndex: 'grid',
          formLabel: (value, fallback) => formText(value, fallback, language),
        }),
      ),
    // Bootstrap 5 subgrids render no (de)activate or disassociate dialogs; runWorkflowModal is their workflow dialog.
    ...(bs.v5
      ? []
      : [
          workflowGridModal(bs),
          nativeModal({
            bs,
            className: 'modal-deactivate',
            title: 'Deactivate',
            body: 'Are you sure you want to deactivate this record?',
            footer: `<button class="primary btn btn-primary" type="button">Deactivate</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">Cancel</button>`,
          }),
          nativeModal({
            bs,
            className: 'modal-activate',
            title: 'Activate',
            body: 'Are you sure you want to activate this record?',
            footer: `<button class="primary btn btn-primary" type="button">Activate</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">Cancel</button>`,
          }),
          nativeModal({
            bs,
            className: 'modal-disassociate',
            title: 'Disassociate',
            body: 'Are you sure you want to remove this association?',
            footer: `<button class="primary btn btn-primary" type="button">Remove</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">Cancel</button>`,
          }),
        ]),
  ].join('');
}

/**
 * The legacy grid's workflow dialog (a Bootstrap 3 subgrid): always the platform defaults. The list's WorkflowDialog
 * and its workflow actions' texts are not drawn (captured on lists, paqvilo-developer hosted-f2 summary-F2 LIST-01d).
 */
function workflowGridModal(bs) {
  return nativeModal({
    bs,
    className: 'modal-run-workflow',
    title: 'Run workflow',
    body: escape('<p>Are you sure you want to run this workflow?</p>'),
    footer: `<button class="primary btn btn-primary" type="button">Run workflow</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">Cancel</button>`,
  });
}

/**
 * The workflow dialog of a Bootstrap 5 subgrid and basic form (recorded 2026-12-24, two runs): another one than the list's.
 * The text that it holds before it opens is recorded for the form only.
 */
function runWorkflowModal(bs) {
  const button = (label, css, dismiss = '') =>
    `<button aria-label="${label}" class="${css}"${dismiss} tabindex="0" title="${label}" type="button">${label}</button>`;
  return nativeModal({
    bs,
    className: 'modal-run-workflow',
    title: 'Run workflow',
    body: '<p>Are you sure you want to run this workflow?</p>',
    footer:
      button('Proceed', 'primary btn btn-primary') +
      button('Cancel', 'cancel btn btn-default', ` ${bs.dismiss}="modal"`),
  });
}

/**
 * The list's workflow dialog: always drawn with the platform defaults and its body HTML-escaped; the list's
 * WorkflowDialog and its workflow actions' texts are ignored (captured, paqvilo-developer hosted-f2 summary-F2
 * LIST-01d, Bootstrap 5 and Bootstrap 3, runs a and b).
 */
function workflowListModal(bs) {
  return listModalV5({
    bs,
    className: 'modal-run-workflow',
    title: ' Run workflow',
    body: escape('<p>Are you sure you want to run this workflow?</p>'),
    footer: `<button class="primary btn btn-primary " type="button">Run workflow</button><button class="cancel btn btn-default " ${bs.dismiss}="modal" type="button">Cancel</button>`,
  });
}

/*
 * Bootstrap 5 list modals (entity_list template): plain div dialogs whose class, size and
 * title class slots come from the list's dialog settings (CssClass, Size, TitleCssClass).
 */
const MODAL_SIZES = { 1: 'modal-lg', 2: 'modal-sm' };
function listModalV5({
  bs = BOOTSTRAP_MARKUP.BootstrapV5,
  className,
  dialog = {},
  title,
  body = '',
  footer = '',
  language = {},
  labelledBy = '',
  label = '',
}) {
  const css = formText(dialog?.CssClass, '', language);
  const titleCss = formText(dialog?.TitleCssClass, '', language);
  const dismiss = formText(dialog?.DismissButtonSrText, 'Close', language);
  const heading = dialog?.Title ? escape(formText(dialog.Title, '', language)) : title;
  const titleHtml = `<h4${labelledBy ? ' id="' + attr(labelledBy) + '"' : ''} class="modal-title ${attr(titleCss)}">${heading}</h4>`;
  // The Bootstrap 3 list template draws its close button before the title (captured, hosted-f2 summary-F2 LIST-01d).
  const close = bs.v5
    ? `<button class="btn-close" data-bs-dismiss="modal" type="button"><span aria-hidden="true">&times;</span><span class="visually-hidden">${escape(dismiss)}</span></button>`
    : `<button class="close" data-dismiss="modal" type="button"><span aria-hidden="true">&times;</span><span class="sr-only">${escape(dismiss)}</span></button>`;
  return `<div aria-hidden="true" class="modal fade ${className} ${attr(css)}" role="dialog" tabindex="-1"${label ? ' aria-label="' + attr(label) + '"' : ''}${labelledBy ? ' aria-labelledby="' + attr(labelledBy) + '"' : ''}><div class="modal-dialog ${MODAL_SIZES[Number(dialog?.Size)] ?? ''}"><div class="modal-content"><div class="modal-header">${bs.v5 ? titleHtml + close : close + titleHtml}</div><div class="modal-body">${body}</div>${footer ? '<div class="modal-footer">' + footer + '</div>' : ''}</div></div></div>`;
}
function gridModalsV5(page, settings = {}, language = {}, listId = '', bs = BOOTSTRAP_MARKUP.BootstrapV5) {
  // A list without grid settings renders the platform defaults: the loading spinner, the resolve
  // dialog's default field names; a configured dialog repeats the default button classes after
  // its own. A Bootstrap 3 site draws the same template with its own tokens, icons and resolve form (captured,
  // paqvilo-developer hosted-f2 summary-F2 LIST-01d, lists-bs3 runs a and b).
  const defaults = !Object.keys(settings).length;
  const formBody = (dialog, hidden = false) =>
    `<div class="form-loading">${defaults ? '<span class="fa fa-spinner fa-spin fa-4x" aria-hidden="true"></span>' : escape(formText(dialog?.LoadingMessage, '', language))}</div><iframe${hidden ? ' aria-hidden="true"' : ''} data-page="${attr(page)}" src="about:blank"></iframe>`;
  const confirm = (name, primary, cancel = 'Cancel') =>
    `<button class="primary btn btn-primary ${settings?.[name] ? 'btn btn-primary' : ''}" type="button">${escape(formText(settings?.[name]?.PrimaryButtonText, primary, language))}</button><button class="cancel btn btn-default ${settings?.[name] ? 'btn btn-default' : ''}" ${bs.dismiss}="modal" type="button">${escape(formText(settings?.[name]?.CloseButtonText, cancel, language))}</button>`;
  const deleteAction = gridItemActions(settings).find((action) => action?.Type === 'CrmEntityFormView-DeleteAction');
  const [group, label, field] = bs.v5
    ? ['row mb-3', 'required col-form-label col-md-3', 'col-md-9']
    : ['form-group', 'required control-label col-sm-3', 'col-sm-9'];
  const resolve = `<div class="${group}"><label class="${label}">${defaults ? 'Resolution (required)' : ''}</label><div class="${field}"><input aria-required="true" class="resolution-input required form-control" type="text" aria-label="${defaults ? 'Resolution (required)' : ''}"></div></div><div class="${group}"><label class="${label}">${defaults ? 'Description of resolution' : ''}</label><div class="${field}"><textarea aria-required="true" class="resolution-description-input required form-control" cols="20" rows="6" aria-label="${defaults ? 'Description of resolution' : ''}"></textarea></div></div>`;
  return [
    listModalV5({
      bs,
      className: 'modal-form modal-form-insert',
      dialog: settings.CreateFormDialog,
      title: `<span class='fa ${bs.v5 ? 'fa-edit' : 'fa-pencil-square-o'}' aria-hidden='true'></span> Create`,
      body: formBody(settings.CreateFormDialog),
      language,
    }),
    listModalV5({
      bs,
      className: 'modal-form modal-form-edit',
      dialog: settings.EditFormDialog,
      title: "<span class='fa fa-edit' aria-hidden='true'></span> Edit",
      body: formBody(settings.EditFormDialog),
      language,
    }),
    listModalV5({
      bs,
      className: 'modal-form modal-form-details',
      dialog: settings.DetailsFormDialog,
      title: "<span class='fa fa-info-circle' aria-hidden='true'></span> View details",
      body: formBody(settings.DetailsFormDialog, true),
      language,
      labelledBy: `modalTitleID_${listId}`,
    }),
    listModalV5({
      bs,
      className: 'modal-delete',
      dialog: settings.DeleteDialog,
      title: `<span class='fa ${bs.v5 ? 'fa-trash-can' : 'fa-trash-o'}' aria-hidden='true'></span> Delete`,
      body: escape(
        formText(
          deleteAction?.Confirmation ?? settings.DeleteDialog?.Confirmation,
          defaults ? 'Are you sure you want to delete this record?' : '',
          language,
        ),
      ),
      footer: confirm('DeleteDialog', 'Delete'),
      language,
      label: 'Delete',
    }),
    // A configured error dialog shows its own body and close text; its close button repeats the default classes.
    listModalV5({
      bs,
      className: 'modal-error',
      dialog: settings.ErrorDialog,
      body: listErrorDialogBody(settings, defaults, language),
      title: "<span class='fa fa-exclamation-triangle' aria-hidden='true'></span> Error",
      footer: `<button class="cancel btn btn-default ${settings.ErrorDialog ? 'btn btn-default' : ''}" ${bs.dismiss}="modal" type="button">${escape(formText(settings.ErrorDialog?.CloseButtonText, 'Close', language))}</button>`,
      language,
    }),
    listModalV5({
      bs,
      className: 'modal-form modal-form-createrecord',
      dialog: settings.CreateRelatedRecordDialog,
      title: "<span class='fa fa-plus-circle' aria-hidden='true'></span> Create related record",
      body: formBody(settings.CreateRelatedRecordDialog),
      language,
    }),
    workflowListModal(bs),
    listModalV5({
      bs,
      className: 'modal-deactivate',
      dialog: settings.DeactivateDialog,
      title: ' Deactivate',
      body: defaults ? '<p>Are you sure you want to deactivate this record?</p>' : '',
      footer: confirm('DeactivateDialog', 'Deactivate'),
      language,
    }),
    listModalV5({
      bs,
      className: 'modal-activate',
      dialog: settings.ActivateDialog,
      title: ' Activate',
      body: defaults ? '<p>Are you sure you want to activate this record?</p>' : '',
      footer: confirm('ActivateDialog', 'Activate'),
      language,
    }),
    resolveCaseListModal(bs, resolve),
    qualifyGridModal(bs, settings, language),
  ].join('');
}

/** The list template's resolve case dialog; its close button comes before the title on Bootstrap 3 (captured). */
function resolveCaseListModal(bs, body) {
  const title = '<h4 class="modal-title "> Resolve case</h4>';
  const close = `<button class="form-close" ${bs.dismiss}="modal" tabindex="0" type="button"><span aria-hidden="true">&times;</span><span class="${bs.srOnly}">Close</span></button>`;
  return `<div aria-hidden="true" aria-label="Resolve case" class="modal fade modal-resolvecase  " data-backdrop="static" role="dialog" tabindex="-1"><div class="modal-dialog  "><div class="modal-content"><div class="modal-header">${bs.v5 ? title + close : close + title}</div><div class="${bs.v5 ? '' : 'form-horizontal '}modal-body">${body}</div><div class="modal-footer"><button tabindex="0" class="primary btn btn-success " type="button">Resolve</button><button tabindex="0" class="cancel btn btn-default " ${bs.dismiss}="modal" type="button">Cancel</button></div></div></div></div>`;
}

function listErrorDialogBody(settings, defaults, language) {
  if (settings.ErrorDialog?.Body) return escape(formText(settings.ErrorDialog.Body, '', language));
  if (defaults) return "<p>We're sorry, an error has occurred.</p>";
  return '';
}

/** Native ViewConfiguration subset consumed by the grid runtime. */
// The view's search box texts: a SearchAction among the grid's ViewActions replaces each non-blank text in the request
// language (legacy ViewConfiguration.SetViewActions: TooltipText, ButtonLabel, PlaceholderText); search itself is enabled
// by the list or subgrid, not by the action.
function viewSearch(model, settings, language) {
  const action = (settings.ViewActions ?? []).find((item) =>
    /^(?:CrmEntityFormView-)?SearchAction$/.test(item?.Type ?? ''),
  );
  const text = (value, fallback) => formText(value, '', language).trim() || fallback;
  return {
    Enabled: Boolean(model.search?.enabled),
    SearchQueryStringParameterName: 'query',
    PlaceholderText: text(action?.PlaceholderText, model.search?.placeholder ?? 'Search'),
    TooltipText: text(action?.TooltipText, model.search?.tooltip ?? ''),
    ButtonLabel: text(
      action?.ButtonLabel,
      "<span class='sr-only'>Search</span><span class='fa fa-search' aria-hidden='true'></span>",
    ),
  };
}

function viewConfiguration(model, view, { actions, websiteId, languageCode = 1033, language = {} }) {
  const link = (type) => actions.find((action) => action.Type === type) ?? null;
  const disabledLink = { Enabled: false, Type: 0, FilterCriteriaId: '00000000-0000-0000-0000-000000000000' };
  const settings = model.settings ?? {};
  return {
    EntityName: model.entity,
    PrimaryKeyName: model.idColumn,
    ViewName: view.name ?? null,
    ViewId: view.id,
    Id: view.id,
    PageSize: model.pageSize,
    ViewDisplayName: view.displayName ?? '',
    CssClass: settings.CssClass ?? '',
    GridCssClass: settings.GridCssClass ?? 'table-striped',
    GridColumnWidthStyle: Number(settings.GridColumnWidthStyle ?? 1),
    LoadingMessage: formText(settings.LoadingMessage, '', language),
    ErrorMessage: formText(settings.ErrorMessage, '', language),
    AccessDeniedMessage: formText(settings.AccessDeniedMessage, '', language),
    EmptyListText: model.emptyText || null,
    ColumnOverrides: (settings.ColumnOverrides ?? []).map((column) => ({
      AttributeLogicalName: column.AttributeLogicalName,
      DisplayName: formText(column.DisplayName, '', language),
      Width: column.Width ?? null,
    })),
    EnableEntityPermissions: true,
    Search: viewSearch(model, settings, language),
    FilterQueryStringParameterName: 'filter',
    SortQueryStringParameterName: 'sort',
    PageQueryStringParameterName: 'page',
    FilterByUserOptionLabel: 'My',
    FilterPortalUserAttributeName: model.userFilters?.portalUser ?? null,
    FilterAccountAttributeName: model.userFilters?.account ?? null,
    FilterWebsiteAttributeName: model.userFilters?.website ?? null,
    FilterSettings: {
      Enabled: Boolean(model.filter?.enabled),
      FilterQueryStringParameterName: 'mf',
      Orientation: model.filter?.vertical ? 756150001 : 756150000,
    },
    DetailsActionLink: link(1) ?? model.detailsActionLink ?? disabledLink,
    InsertActionLink: model.insertActionLink ?? disabledLink,
    EditActionLink: link(2) ?? disabledLink,
    DeleteActionLink: link(4) ?? disabledLink,
    AssociateActionLink: link(5) ?? disabledLink,
    DisassociateActionLink: link(6) ?? disabledLink,
    DeactivateActionLink: link(17) ?? disabledLink,
    ActivateActionLink: link(18) ?? disabledLink,
    CreateRelatedRecordActionLinks: [],
    ViewActionLinks: actions.filter((action) => action.position === 'view').map(stripAction),
    ItemActionLinks: actions.filter((action) => action.position === 'item').map(stripAction),
    ActionColumnHeaderText: "<span class='sr-only'>Actions</span>",
    ActionLinksColumnWidth: 20,
    PortalName: null,
    LanguageCode: languageCode,
    WebsiteId: websiteId,
  };
}
const stripAction = ({ source, position, FilterCriteria, ...action }) => action;
/** The site's observed.gridDisableSorting: "honoured" (the default) or "ignored" (native-services.mjs buildLayout). */
const gridDisableSorting = (options) => (options.observed ?? options.portal?.observed)?.gridDisableSorting;

function gridLayouts(
  model,
  { secureBase, websiteId, metadata, actions, selectColumn = false, language = {}, masked = null, disableSorting },
) {
  const actionColumn = actions.some((action) => action.position === 'item');
  const choiceLabelLcid = language.lcid ?? language.defaultLcid;
  return model.views.map((view) =>
    buildLayout({
      view,
      entity: canonicalId(view.entity ?? model.entity),
      idColumn: model.idColumn,
      primaryName: model.primaryName,
      metadata,
      settings: model.settings,
      configuration: viewConfiguration(model, view, { actions, websiteId, language }),
      secure: { ...secureBase, view: view.id, choiceLabelLcid },
      selectColumn,
      actionColumn,
      masked,
      disableSorting,
    }),
  );
}

/** A column's description (Dataverse attribute Description) in the request language, else the default or first. */
function columnDescription(field, language) {
  if (typeof field.description === 'string') return field.description;
  const labels = field.columnMetadata?.descriptionLabels ?? {};
  return (
    labels[String(language?.lcid)] ??
    labels[String(language?.defaultLcid)] ??
    labels['1033'] ??
    Object.values(labels)[0] ??
    ''
  );
}

/** The LCID grid action labels and dialog texts are localized in: the request language, else the default one. */
function actionLanguage(context, portal) {
  const { lcid, defaultLcid } = requestLanguage(context, portal);
  return lcid ?? defaultLcid ?? 1033;
}

function requestLanguage(context, portal) {
  return {
    lcid: context?.__language?.lcid ?? null,
    defaultLcid: (portal?.websiteLanguages ?? []).find((language) => language.isDefault)?.lcid ?? null,
  };
}

/** The legacy list control of a map list with credentials (EntityListControl map template). */
function mapListControl(list, metadata, viewId) {
  const id = compactId(list.id);
  const prefix = `ctl00$ContentContainer$EntityListControl_${id}$ctl00$`;
  const text = (value) =>
    `<span class="xrm-editable-text xrm-attribute"><span class="xrm-attribute-value">${escape(value)}</span></span>`;
  const units = Number(fieldOf(metadata, 'map_distanceunits')) === 756150000 ? 'km' : 'miles';
  const distances = String(fieldOf(metadata, 'map_distancevalues') ?? '5,10,25,50,100')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const coordinate = (name) => (Number(fieldOf(metadata, name)) || 0).toFixed(5);
  const host = [
    ['data-distance-units', units],
    ['data-longitude', coordinate('map_longitude')],
    ['data-latitude', coordinate('map_latitude')],
    ['data-pushpin-height', fieldOf(metadata, 'map_pushpinheight') ?? ''],
    ['data-pushpin-width', fieldOf(metadata, 'map_pushpinwidth') ?? ''],
    ['data-rest-url', fieldOf(metadata, 'map_resturl') ?? ''],
    ['id', 'entity-list-map'],
    ['data-zoom', fieldOf(metadata, 'map_zoom') ?? ''],
    ['data-pushpin-url', fieldOf(metadata, 'map_pushpinurl') ?? ''],
    ['data-infobox-offset-x', fieldOf(metadata, 'map_infoboxoffsetx') ?? ''],
    ['data-entity-list-id', canonicalId(list.id)],
    ['data-search-url', '/EntityList/Map/Search/'],
    ['data-view-id', canonicalId(viewId ?? '')],
    ['data-infobox-offset-y', fieldOf(metadata, 'map_infoboxoffsety') ?? ''],
    ['data-credentials', fieldOf(metadata, 'map_credentials') ?? ''],
  ]
    .map(([name, value]) => ` ${name}="${attr(String(value))}"`)
    .join('');
  const options = distances
    .map((value) => `<option value="${attr(value)}">${escape(value)} ${units}</option>`)
    .join('');
  const field = (label, target, name, extra = '') =>
    `<div class="control-group row mb-3"><label class="col-form-label fw-bold col-md-2" for="${target}"><span>${text(label)}</span></label><div class="controls col-md-8"><input name="${prefix}${name}" type="text" id="${target}" class="form-control"></div>${extra}</div>`;
  const dialog = `<section id="entity-list-map-directions-dialog" class="modal" tabindex="-1" role="dialog" aria-labelledby="entity-list-map-directions-dialog-label" aria-hidden="true"><div class="modal-dialog"><div class="modal-content"><div class="modal-header"><h1 id="entity-list-map-directions-dialog-label" class="modal-title h4"><span>${text('Get Directions')}</span></h1><button class="close" data-bs-dismiss="modal" aria-hidden="true" type="button">&times;</button></div><div class="modal-body  ">${field('From', 'entity-list-map-directions-from', 'ctl24', '<div class="col-md-2"><a id="entity-list-map-directions-reverse" class="btn btn-default" href="../../Pages/#"><span class="fa fa-refresh" aria-hidden="true"></span></a></div>')}${field('To', 'entity-list-map-directions-to', 'ctl30')}</div><div class="modal-footer"><input name="${prefix}ctl32" type="hidden" id="entity-list-map-directions-latitude"><input name="${prefix}ctl33" type="hidden" id="entity-list-map-directions-longitude"><button id="entity-list-map-directions-get" class="btn btn-primary"><span>${text('Get Directions')}</span></button></div></div></div></section>`;
  const provider = Number(fieldOf(metadata, 'map_type') ?? 756150000) === 756150000 ? 'bing' : 'other';
  return `<!--pp-server-list--><!--pp-map-list:${provider}--><div id="EntityListControl_${id}"><div class="entitylist"><div class="row clearfix"><div id="entity-list-map-options" class="span12 col-lg-12 form-inline"><span id="entity-list-map-location_label"><span class="xrm-editable-text xrm-attribute"><span class="xrm-attribute-value">Search for location near</span></span></span><input name="${prefix}ctl02" type="text" id="entity-list-map-location" class="form-control" placeholder="address" aria-labelledby="entity-list-map-location_label"><span id="entity-list-map-distance_label"><span class="xrm-editable-text xrm-attribute"><span class="xrm-attribute-value">within </span></span></span><select name="${prefix}entity-list-map-distance" id="entity-list-map-distance" class="form-control form-select" title="Distance" aria-labelledby="entity-list-map-distance_label">${options}</select>&nbsp;<button id="entity-list-map-search" class="btn btn-primary"><span>${text('Search')}</span></button></div><div id="entity-list-map-container" class="span8 col-lg-8"><div${host}></div></div><div id="entity-list-map-locations" class="span4 col-lg-4"><div id="entity-list-map-error" class="alert alert-block alert-danger"><p></p></div><table class="table table-hover unstyled"><tbody></tbody></table></div><div id="entity-list-map-directions"></div></div>${dialog}</div></div>`;
}

/** Server markup of a native list grid (entity_list built-in template). */
async function renderListGrid(model, context, options) {
  const websiteId = canonicalId(options.portal.website?.id);
  // A map view (adx_map_enabled) without map credentials renders the legacy list control empty: no
  // grid and no data request (the export carries no map key).
  const listMetadata = model.list?.metadata ?? {};
  if (truthy(fieldOf(listMetadata, 'map_enabled')) && !fieldOf(listMetadata, 'map_credentials'))
    return `<!--pp-server-list--><div id="EntityListControl_${compactId(model.list.id)}"><div class="entitylist"></div></div>`;
  // With map credentials the legacy list control renders the map: the location search, the map
  // host carrying the list's map settings, the locations table and the directions dialog (modelled
  // on the Bing map list; the Esri and Google variants with credentials are unverified).
  if (truthy(fieldOf(listMetadata, 'map_enabled'))) return mapListControl(model.list, listMetadata, model.views[0]?.id);
  if (model.calendar)
    return renderCalendarList({
      list: model.list,
      calendar: model.calendar,
      websiteId,
      viewId: model.views[0].id,
      variant: bootstrapVariant(options.portal.settings),
      culture:
        context.__language?.code ??
        options.portal.websiteLanguages?.find((candidate) => candidate.isDefault)?.code ??
        'en-US',
    });
  const language = requestLanguage(context, options.portal);
  const page = `/_portal/modal-form-template-path/${websiteId}`;
  const v5 = bootstrapMarkup(options.portal.settings).v5;
  // A list attached to a legacy ASPX page is the static EntityListControl of the WebForms master.
  const pageControl = options.args?.pp_page_control === true || options.args?.pp_page_control === 'true';
  const actions = listActionLinks(model, context, options, {
    websiteId,
    v5,
    pageControl,
    workflows: v5 && !pageControl ? 'list' : null,
  });
  const identity = componentIdentity(context);
  const layouts = gridLayouts(model, {
    secureBase: { t: 'list', w: websiteId, list: model.list.id },
    websiteId,
    metadata: options.metadata,
    disableSorting: gridDisableSorting(options),
    actions,
    language,
    masked: gridMasked({ store: options.store, identity: componentIdentity(context) }),
  });
  const settings = model.settings ?? {};
  const authenticated = Boolean(identity?.contactId ?? identity?.id);
  const bs = bootstrapMarkup(options.portal.settings);
  return renderListGridMarkup({
    model,
    context,
    options,
    websiteId,
    page,
    pageControl,
    identity,
    layouts,
    settings,
    authenticated,
    bs,
    language,
  });
}

/** Names a list whose workflow actions set texts that no dialog shows (recorded 2026-12-24, two runs). */
function reportIgnoredWorkflowTexts(model, options) {
  if (!options.diagnostic || !hasIgnoredWorkflowTexts(model.settings)) return;
  options.diagnostic({
    code: 'LIST_WORKFLOW_TEXTS_IGNORED',
    severity: 'info',
    component: 'entitylist',
    list: model.list.name,
    message: `A workflow action of list '${model.list.name}' sets a dialog title or button text, and the list has no WorkflowDialog. A hosted site does not show them then: its dialog has the platform's title and buttons, and shows only the Confirmation of the action. Without a Confirmation it asks the platform's question and shows its tags: '<p>Are you sure you want to run this workflow?</p>'. Set a Confirmation for a question of your own, and a WorkflowDialog on the list to show the title and button texts too.`,
  });
}

/** Names a list with a workflow action that draws nothing, because it has no WorkflowId (recorded 2026-12-24, two runs). */
function reportUnnamedWorkflow(model, options) {
  if (!options.diagnostic || !hasUnnamedWorkflow(model.settings)) return;
  options.diagnostic({
    code: 'LIST_WORKFLOW_ID_MISSING',
    severity: 'warning',
    component: 'entitylist',
    list: model.list.name,
    message: `A workflow action of list '${model.list.name}' names its workflow in Workflow and has no WorkflowId. A hosted site draws no link for it, and no action column when the list has no other action. Set WorkflowId to the id of the workflow.`,
  });
}

/** The list's action links (settings actions, details and create pages, the create privilege): one rule for the classic and modern list. */
function listActionLinks(model, context, options, { websiteId, v5, pageControl, workflows }) {
  const actions = actionLinks(model.settings, {
    portal: options.portal,
    requestUrl: context.request?.url ?? 'http://localhost/',
    website: websiteId,
    lcid: actionLanguage(context, options.portal),
    workflows,
  });
  if (workflows === 'list') {
    reportIgnoredWorkflowTexts(model, options);
    reportUnnamedWorkflow(model, options);
  }
  addListDetailsAction(model, options, actions);
  // The Bootstrap 5 page control has no create page link (InsertActionLink disabled).
  if (!(v5 && pageControl)) addListCreateAction(model, options, actions, v5);
  const identity = componentIdentity(context);
  // Without the create privilege the create links stay in the layout, disabled,
  // as the subgrids check it.
  const store = options.store;
  const canCreate =
    typeof store?.rules !== 'function' ||
    identity?.admin ||
    store.state?.settings?.permissionMode === 'permissive' ||
    store.rules(model.entity, 'create', identity ?? {}).length > 0;
  if (!canCreate) {
    if (model.insertActionLink) model.insertActionLink = { ...model.insertActionLink, Enabled: false };
    for (const action of actions) if (action.Type === 3) action.Enabled = false;
  }
  return actions;
}

function addListDetailsAction(model, options, actions) {
  if (!model.detailsPage || actions.some((action) => action.Type === 1)) return;
  const target = options.portal.pages.find((candidate) => canonicalId(candidate.id) === model.detailsPage);
  if (target)
    model.detailsActionLink = {
      Type: 1,
      Enabled: true,
      Target: 1,
      Label: model.detailsLabel,
      Tooltip: model.detailsLabel,
      URL: { PathWithQueryString: target.url, Path: target.url },
      QueryStringIdParameterName: model.idParameter,
      FilterCriteriaId: '00000000-0000-0000-0000-000000000000',
    };
}

function addListCreateAction(model, options, actions, v5) {
  if (model.createPage && v5) {
    // Bootstrap 5: the list's create page is the grid's InsertActionLink, beside any configured create action.
    const target = options.portal.pages.find((candidate) => canonicalId(candidate.id) === model.createPage);
    if (target)
      model.insertActionLink = {
        Type: 3,
        Enabled: true,
        Target: 2,
        Label: model.createLabel,
        Tooltip: 'Create',
        URL: { PathWithQueryString: target.url, Path: target.url },
        QueryStringIdParameterName: model.idParameter,
        FilterCriteriaId: '00000000-0000-0000-0000-000000000000',
      };
    return;
  }
  if (model.createPage && !actions.some((action) => action.Type === 3)) {
    const target = options.portal.pages.find((candidate) => canonicalId(candidate.id) === model.createPage);
    if (target)
      actions.push({
        position: 'view',
        Type: 3,
        Enabled: true,
        Target: 1,
        Label: model.createLabel,
        Tooltip: model.createLabel,
        URL: { PathWithQueryString: target.url, Path: target.url },
        FilterCriteriaId: '00000000-0000-0000-0000-000000000000',
        ActionIndex: 0,
      });
  }
}

async function renderListGridMarkup({
  model,
  context,
  options,
  websiteId,
  page,
  pageControl,
  identity,
  layouts,
  settings,
  authenticated,
  bs,
  language,
}) {
  const grid = listGridMarkup({
    model,
    settings,
    layouts,
    websiteId,
    identity,
    authenticated,
    page,
    language,
    bs,
    pageControl,
  });
  const filter = model.filter?.enabled ? await renderListFilter(model, context, options) : '';
  let body;
  if (filter && model.filter.vertical)
    body = `<div class="row"><div class="${bs.v5 ? 'col-lg-3' : 'col-md-3'} filter-vertical">${filter}</div><div class="${bs.v5 ? 'col-lg-9' : 'col-md-9'}">${grid}</div></div>`;
  else if (filter) body = filter + grid;
  else body = grid;
  const js =
    model.list.js && (options.renderLiquid ? await options.renderLiquid(model.list.js, context) : model.list.js);
  const script = js
    ? `<script type="text/javascript">${debugScript(js, exportFieldFile(model.list.metadata, 'custom_javascript.js'))}</script>`
    : '';
  if (bs.v5 && pageControl) return `<div id="EntityListControl"><div class="entitylist">${body}${script}</div></div>`;
  return `<div${pageControl ? ' id="EntityListControl"' : ''} class="entitylist">${body}${script}</div>`;
}

function listGridMarkup({
  model,
  settings,
  layouts,
  websiteId,
  identity,
  authenticated,
  page,
  language,
  bs,
  pageControl,
}) {
  // Bootstrap 5 page control: the legacy grid markup (as subgrids), not the Bootstrap 5 list markup.
  if (bs.v5 && pageControl)
    return `<div><div class="entity-grid entitylist${settings.CssClass ? ' ' + attr(settings.CssClass) : ''}" data-column-width-style="${Number(settings.GridColumnWidthStyle ?? 1) === 0 ? 'Pixels' : 'Percent'}" data-defer-loading="false" data-enable-actions="true" data-get-url="/_services/entity-grid-data.json/${websiteId}" data-grid-class="${attr(settings.GridCssClass ?? '')}" data-mobile-view-enabled="false" data-select-mode="None" data-selected-view="${attr(model.views[0].id)}" data-update-url="/_services/entity-grid-update-entity/${websiteId}" data-user-isauthenticated="${authenticated}" data-user-parent-account-name="${attr(identity?.parentcustomerid?.name ?? '')}" data-view-layouts="${base64Json(layouts)}"><div class="view-grid"></div>${gridMessages(bs, settings, language)}${PAGINATION}${gridModals(page, settings, language, bs)}</div></div>`;
  // A list renders the list template on Bootstrap 3 too, with Bootstrap 3 tokens (captured, paqvilo-developer hosted-f2
  // summary-F2 LIST-01d, lists-bs3 runs a and b); a page control keeps the legacy grid markup.
  if (!pageControl)
    return listGridV5({ model, settings, layouts, websiteId, identity, authenticated, page, language, bs });
  return `<div class="entity-grid entitylist${settings.CssClass ? ' ' + attr(settings.CssClass) : ''}" data-column-width-style="${Number(settings.GridColumnWidthStyle ?? 1) === 0 ? 'Pixels' : 'Percent'}" data-defer-loading="false" data-enable-actions="true" data-get-url="/_services/entity-grid-data.json/${websiteId}" data-grid-class="${attr(settings.GridCssClass ?? 'table-striped')}" data-select-mode="None" data-selected-view="${attr(model.views[0].id)}" data-view-layouts="${base64Json(layouts)}" data-user-isauthenticated="${authenticated}" data-user-parent-account-name="${attr(identity?.parentcustomerid?.name ?? '')}" data-mobile-view-enabled="true"><div class="view-grid"></div><div class="view-empty message">${model.emptyText ? model.emptyText : '<div class="alert alert-block alert-warning">There are no records to display.</div>'}</div><div class="view-access-denied message"><div class="alert alert-block alert-danger">You don't have permissions to view these records.</div></div><div class="view-error message"><div class="alert alert-block alert-danger">Error completing request.<span class="details"></span></div></div><div class="view-loading message text-center"><span class="fa fa-spinner fa-spin" aria-hidden="true"></span> Loading...</div>${PAGINATION}${gridModals(page, settings, language)}</div>`;
}

/**
 * A modern list (entity_list include with isModern 'true'), as a hosted page serves it: `pages-native-container` with
 * a `pages-grid` naming the list (captured, paqvilo-developer hosted-f2 summary-F2 LIST-01d, runs a and b, Bootstrap 5
 * and Bootstrap 3). The hosted page loads Microsoft's data_grid control from
 * content.powerapps.com/resource/powerappsportal/controls/data_grid/<build>/ (its locales/en-US/GridTranslation.json
 * among its requests), which Mirage does not serve; the local adapter (lib/pages-client-api.js) draws its grid in the
 * container instead and makes the control's calls: GET /_services/portal/GetListViewConfiguration/<list>
 * (listViewConfiguration) and the entity-grid-data pages with odataFilterQuery and nlSearchFilter. Views, search,
 * metadata filters, sorting and the details, edit, create, delete and download actions reuse the classic grid engine
 * (the same layouts and the grid, delete, download and modal form routes); other action types are reported
 * (MODERN_LIST_FEATURES_UNSERVED).
 */
async function renderModernList(model, context, options) {
  const unserved = modernListUnservedActions(model.list);
  if (hasUnrecordedModernWorkflow(options.portal, model.settings)) unserved.push('WorkflowAction');
  if (drawsWorkflowLinks(options.portal)) reportUnnamedWorkflow(model, options);
  if (unserved.length)
    options.diagnostic?.({
      code: 'MODERN_LIST_FEATURES_UNSERVED',
      severity: 'warning',
      component: 'entitylist',
      list: model.list.name,
      items: unserved,
      message: `Modern list '${model.list.name}' configures action(s) the local modern list does not serve: ${unserved.join(', ')}. They are absent from the local list.`,
    });
  const empty = model.emptyText ? model.emptyText : 'There are no records to display.';
  const views = '<select data-pp-modern-list-view aria-label="View" hidden></select>';
  const search = model.search?.enabled
    ? `<input type="search" data-pp-modern-list-search placeholder="${attr(model.search.placeholder)}" aria-label="${attr(model.search.placeholder)}" title="${attr(model.search.tooltip)}">`
    : '';
  const filter = model.filter?.enabled ? await renderListFilter(model, context, options) : '';
  const local = `<div id="list_${attr(compactId(model.list.id))}" class="pp-modern-list" data-mirage-component="modern-list" data-pp-modern-list data-list-id="${attr(canonicalId(model.list.id))}"><div class="pp-modern-list-toolbar">${views}${search}<span data-pp-modern-list-actions></span></div>${modernFilterMarkup(filter)}<table class="table" role="grid"><thead><tr></tr></thead><tbody></tbody></table><div class="view-empty message" hidden>${empty}</div><div class="view-access-denied message" hidden>You don't have permissions to view these records.</div><div class="view-error message" hidden>Error completing request.</div><div data-pp-modern-list-more aria-hidden="true" style="min-height:1px"></div><dialog data-pp-modern-list-dialog aria-label="Form"><button type="button" data-pp-modern-list-close>Close</button><iframe title="Form"></iframe></dialog></div>`;
  const grid = `<pages-grid list-id="${attr(canonicalId(model.list.id))}" table-style="" row-style="" header-style="" table-stripes="" ai-insights-enabled="false" ai-insights-title="AI Insights" ai-insights-expanded="true" ai-custom-prompt="" ai-chart-types="" ai-summary-heading-style="" ai-summary-content-style="" ai-insights-style="" ai-insights-position="top" nl-search-enabled="false" enable-streaming="true" name="Grid_1"></pages-grid>`;
  return `<pages-native-container>${local}${grid}</pages-native-container>`;
}

/** The layouts of a modern list: the classic list's layouts with the actions the local modern list serves. */
function modernListLayouts(model, context, options) {
  const websiteId = canonicalId(options.portal.website?.id);
  const actions = listActionLinks(model, context, options, {
    websiteId,
    v5: false,
    pageControl: false,
    workflows: drawsWorkflowLinks(options.portal) ? 'modern' : null,
  }).filter((action) => [1, 2, 3, 4, 7, 8].includes(action.Type));
  return gridLayouts(model, {
    secureBase: { t: 'list', w: websiteId, list: model.list.id },
    websiteId,
    metadata: options.metadata,
    disableSorting: gridDisableSorting(options),
    actions,
    language: requestLanguage(context, options.portal),
    masked: gridMasked({ store: options.store, identity: componentIdentity(context) }),
  });
}

const LIST_CONFIGURATION_DENIED = { status: 500, body: { message: "You don't have the appropriate permissions." } };
const LIST_CONFIGURATION_ABSENT = { status: 404, body: { message: 'The requested record was not found.' } };

/**
 * GET /_services/portal/GetListViewConfiguration/<id>, as { status, body } (recorded 2026-12-24, two runs). A list whose
 * table the visitor may read answers its configuration, whether or not a page includes it as a modern list. Without read
 * permission the answer is 500, for an id that no list or basic form has 404. The id of a basic form answers the
 * configuration without layouts.
 */
export function listViewConfiguration(id, context, options) {
  const { portal, store, identity, config } = options;
  const named = (candidate) => canonicalId(candidate.id) === canonicalId(id);
  const list = portal.lists?.find(named);
  const form = list ? null : portal.forms?.find(named);
  if (!list && !form) return LIST_CONFIGURATION_ABSENT;
  const model = list ? listModel({ portal, metadata: options.metadata, store, list, schemas: options.schemas }) : null;
  if (readDenied({ store, identity, config }, model?.entity ?? form.entityName)) return LIST_CONFIGURATION_DENIED;
  return { status: 200, body: listConfigurationBody(model, context, options) };
}

/** The captured keys and values: the layouts without their FetchXML, layout XML and view name. */
function listConfigurationBody(model, context, options) {
  const websiteId = canonicalId(options.portal.website?.id);
  const layouts = (model ? modernListLayouts(model, context, options) : []).map((layout) => ({
    Configuration: { ...layout.Configuration, ViewName: null, LayoutXml: null, FetchXml: null },
    Base64SecureConfiguration: layout.Base64SecureConfiguration,
    ViewName: layout.ViewName,
    Columns: layout.Columns,
    ColumnsTotalWidth: layout.ColumnsTotalWidth,
    SortExpression: layout.SortExpression,
    Id: layout.Id,
  }));
  return {
    filterenabled: Boolean(model?.filter?.enabled),
    getDataUrl: `/_services/entity-grid-data.json/${websiteId}`,
    getAiInsightsUrl: `/_services/entity-grid-ai-summary.json/${websiteId}`,
    layouts,
    defaultViewId: model?.views[0]?.id ?? null,
    modalFormTemplateUrl: `/_portal/modal-form-template-path/${websiteId}`,
  };
}

function modernFilterMarkup(filter) {
  if (!filter) return '';
  return `<div data-pp-modern-list-filter>${filter}</div>`;
}

/** Bootstrap 5 server markup of a list grid: the messages and dialogs the client fills. */
function gridColumnWidthStyle(settings) {
  if (settings.GridColumnWidthStyle == null) return '';
  return Number(settings.GridColumnWidthStyle) === 0 ? 'Pixels' : 'Percent';
}

function listGridV5({ model, settings, layouts, websiteId, identity, authenticated, page, language, bs }) {
  const attributes = [
    // No trailing space without a CssClass (captured, hosted-f2 summary-F2 LIST-01d).
    ['class', `entity-grid entitylist ${settings.CssClass ?? ''}`.trim()],
    // An instance id the platform derives from the render time.
    ['data-id', `${Date.now()}.${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`], // NOSONAR: pseudo-random value for simulation, not a secret
    ['data-column-width-style', gridColumnWidthStyle(settings)],
    ['data-defer-loading', 'false'],
    ['data-enable-actions', 'true'],
    ['data-get-url', `/_services/entity-grid-data.json/${websiteId}`],
    ['data-get-ai-insights-url', `/_services/entity-grid-ai-summary.json/${websiteId}`],
    ['data-update-url', `/_services/entity-grid-update-entity/${websiteId}`],
    // A Bootstrap 3 list keeps its striped default (not captured without a GridCssClass).
    ['data-grid-class', settings.GridCssClass ?? (bs?.v5 === false ? 'table-striped' : '')],
    ['data-select-mode', 'None'],
    ['data-selected-view', model.views[0].id],
    ['data-view-layouts', base64Json(layouts)],
    ['data-user-isauthenticated', String(authenticated)],
    ['data-user-parent-account-name', identity?.parentcustomerid?.name ?? ''],
    ['data-mobile-view-enabled', 'false'],
    ['data-ai-insights-enabled', 'false'],
    ['data-enable-streaming', 'true'],
    ['data-ai-insights-expanded', 'true'],
    ['data-is-nl-search-enabled', 'false'],
    ['data-ai-insights-position', 'top'],
    ['data-nl-search-filter', ''],
  ]
    .map(([name, value]) => ` ${name}="${attr(value)}"`)
    .join('');
  // The list's own messages (settings EmptyMessage, AccessDeniedMessage, ErrorMessage,
  // LoadingMessage) replace the platform defaults as plain text.
  const custom = (key) => formText(settings?.[key], '', language);
  const message = (className, key, fallback) =>
    `<div class="${className}">${custom(key) ? escape(custom(key)) : fallback}</div>`;
  const messages = `<div class="view-grid"></div>${message('view-empty message', 'EmptyMessage', 'There are no records to display.')}<div class="view-empty-maker message">To see records displayed here, choose preview.</div>${message('view-access-denied message', 'AccessDeniedMessage', '<div class="alert alert-block alert-danger">You don&#39;t have permissions to view these records.</div>')}${message('view-error message', 'ErrorMessage', '<div class="alert alert-block alert-danger">Error completing request. <span class=\'details\'></span></div>')}${message('view-loading message text-center', 'LoadingMessage', "<span class='fa fa-spinner fa-spin' aria-hidden='true'></span> Loading...")}${PAGINATION}`;
  return `<div${attributes}>${messages}${gridModalsV5(page, settings, language, model.list.id, bs)}</div>`;
}

const TEXT_FILTER_HINT = 'To search on partial text, use the asterisk (*) wildcard character. ';
/** Metadata filter panel (entity_list_filter built-in template). */
async function renderListFilter(model, context, options) {
  const groups = metaFilterGroups(model.filter.definition);
  if (!groups.length || hidesFilterPanel(groups, options?.metadata?.entities?.[model.entity]?.fields)) return '';
  const selected = new URLSearchParams(String(context.request?.params?.mf ?? ''));
  const bs = bootstrapMarkup(options.portal.settings);
  // Bootstrap 5: the option list items are presentational, text and option groups scroll in a box.
  const li = bs.v5
    ? '<li class="entitylist-filter-option" role="presentation">'
    : '<li class="entitylist-filter-option">';
  const addon = bs.v5 ? 'input-group-text' : 'input-group-addon';
  const items = [];
  for (const group of groups) {
    const elementId = `${String(group.selectionMode ?? '').toLowerCase()}_${group.id}`;
    let markup;
    if (group.type === 'textfilter') markup = renderTextFilterGroupMarkup(group, selected, bs, li, addon);
    else if (group.selectionMode === 'Dropdown') {
      const choices = await filterChoices(group, context, options, model);
      markup = renderDropdownFilterGroupMarkup(group, selected, bs, choices, elementId, li, addon);
    } else {
      const choices = await filterChoices(group, context, options, model);
      markup = renderChoiceFilterGroupMarkup(group, selected, bs, choices, li);
    }
    items.push(renderListFilterGroupMarkup(group, markup, bs, elementId));
  }
  // The Bootstrap 5 template leaves the panel's empty class slots as spaces.
  return `<div id="EntityList${attr(model.list.id)}" class="${bs.v5 ? 'content-panel card      entitylist-filter' : 'content-panel panel panel-default entitylist-filter'}"><div class="${bs.v5 ? 'card-body' : 'panel-body'}"><ul id="entitylist-filters" class="${model.filter.vertical ? ' list-unstyled ' : ' list-inline '}">${items.join('')}</ul><div class="${bs.right}"><button class="btn btn-default btn-entitylist-filter-submit" data-serialized-query="mf" data-target="#EntityList${attr(model.list.id)}">${escape(model.filter.applyLabel)}</button></div></div></div>`;
}

function renderListFilterGroupMarkup(group, markup, bs, elementId) {
  return `<li class="entitylist-filter-option-group${bs.v5 ? ' list-inline-item' : ''}"><label class="entitylist-filter-option-group-label h4" data-filter-id="${attr(group.id)}" for="${attr(['textfilter', 'fetchfilter'].includes(group.type) ? group.id : elementId)}">${escape(group.label)}</label><ul class="list-unstyled" role="presentation"${bs.v5 ? '' : ' data-pagesize="6"'}>${markup}</ul></li>`;
}

function renderTextFilterGroupMarkup(group, selected, bs, li, addon) {
  const markup = `${li}<div class="input-group entitylist-filter-option-text"><span class="${addon}"><span class="fa fa-filter" aria-hidden="true"></span></span><input class="form-control${bs.v5 ? ' has-tooltip' : ''}" type="text" name="${attr(group.id)}" value="${attr(selected.get(group.id) ?? '')}" id="${attr(group.id)}"${bs.v5 ? ' title="' + TEXT_FILTER_HINT + '"' : ''}></div></li>`;
  return bs.v5 ? `<div class="entitylist-filter-option-group-box-overflow">${markup}</div>` : markup;
}

function renderDropdownFilterGroupMarkup(group, selected, bs, choices, elementId, li, addon) {
  return `${li}<div class="input-group entitylist-filter-option-text"><span class="${addon}"><span class="fa fa-filter" aria-hidden="true"></span></span><select class="form-control${bs.v5 ? ' form-select' : ''}" name="${attr(group.id)}" id="${attr(elementId)}"><option value="" label=" "></option>${choices.map((choice) => '<option value="' + attr(choice.id) + '" label="' + attr(choice.label) + '"' + (selected.getAll(group.id).includes(choice.id) ? ' selected' : '') + '>' + escape(choice.label) + '</option>').join('')}</select></div></li>`;
}

function renderChoiceFilterGroupMarkup(group, selected, bs, choices, li) {
  const type = group.selectionMode === 'Single' ? 'radio' : 'checkbox';
  const markup = choices
    .map(
      (choice) =>
        `${li}<div class="${type}"><label><input type="${type}" name="${attr(group.id)}" value="${attr(choice.id)}"${selected.getAll(group.id).includes(choice.id) ? ' checked="checked" data-checked="true"' : ''} /> ${escape(choice.label)}</label></div></li>`,
    )
    .join('');
  return bs.v5 ? `<div class="entitylist-filter-option-group-box-overflow">${markup}</div>` : markup;
}

async function filterChoices(group, context, options, model = null) {
  const node = group.node;
  const indexed = (conditions) =>
    conditions.map((condition) => ({
      id: String(condition['adx.id'] ?? ''),
      label: condition.uiname ?? condition['adx.uiname'] ?? String(condition.value ?? ''),
    }));
  if (group.type === 'rangeset') return indexed(node.filters ?? []);
  if (group.type === 'dynamicpicklistset') {
    const attribute = dynamicFilterColumn(node);
    const field = options?.metadata?.entities?.[model?.entity]?.fields?.[attribute];
    const { lcid, defaultLcid } = requestLanguage(context, options?.portal);
    return choiceFieldOptions(field, options?.globalChoices, lcid ?? defaultLcid).map((option) => ({
      id: String(option.value),
      label: String(option.label ?? option.value),
    }));
  }
  if (group.kind === 'link') {
    const condition = node.filters?.[0]?.conditions?.[0] ?? {};
    if (condition['adx.uiinputtype'] !== 'dynamic') return indexed(node.filters?.[0]?.conditions ?? []);
    const viewId = condition['adx.view'];
    const labelColumn = condition['adx.labelcolumn'];
    const target = node.name;
    if (!options?.readProvider || !/^[a-z_]\w*$/i.test(String(target ?? ''))) return [];
    const view = (options.metadata?.views ?? []).find(
      (candidate) => candidate.id === canonicalId(viewId) && candidate.entity === canonicalId(target),
    );
    const mapping = options.store.resolveMapping(target);
    const labelField =
      options.metadata?.entities?.[canonicalId(target)]?.fields?.[labelColumn] ?? mapping.fields?.[labelColumn];
    const language = requestLanguage(context, options.portal);
    const xml =
      view?.fetchXml ??
      `<fetch><entity name="${attr(target)}"><attribute name="${attr(mapping.idColumn)}"/><attribute name="${attr(labelColumn || mapping.nameColumn || 'name')}"/></entity></fetch>`;
    const rows = await readLookupView(
      contextualViewFetchXml(xml, context),
      options.readProvider,
      componentIdentity(context),
      { name: view?.name ?? target, diagnostic: options.diagnostic },
    );
    return rows
      .map((row) => ({
        id: canonicalId(row[mapping.idColumn]),
        label: String(
          choiceRowLabel(row[labelColumn], labelField, options.globalChoices, language.lcid ?? language.defaultLcid) ??
            row[mapping.nameColumn ?? 'name'] ??
            row[mapping.idColumn] ??
            '',
        ),
      }))
      .filter((row) => row.id)
      .map((row) => ({ ...row, id: `{${row.id}}` }));
  }
  return (node.conditions ?? []).map((condition) => ({
    id: String(condition['adx.id'] ?? ''),
    label: condition.uiname ?? condition['adx.uiname'] ?? String(condition.value ?? ''),
  }));
}

/** The text a list of records shows for one column: a lookup's name, a choice's label, else the value itself. */
function choiceRowLabel(value, field, globalChoices, lcid) {
  if (value == null) return null;
  if (typeof value === 'object') return value.name || value.label || value.value || null;
  const choice = choiceFieldOptions(field, globalChoices, lcid).find(
    (option) => String(option.value) === String(value),
  );
  return choice?.label ?? value;
}

/** Liquid entitylist object (Power Pages Liquid reference, plus adx_* attributes). */
function entityListDrop(model, options, context) {
  const websiteId = canonicalId(options.portal.website?.id);
  const pageUrl = (id) =>
    options.portal.pages.find((candidate) => canonicalId(candidate.id) === canonicalId(id))?.url ?? null;
  const fields = options.metadata?.entities?.[model.entity]?.fields ?? {};
  const actions = actionLinks(model.settings, {
    portal: options.portal,
    requestUrl: context.request?.url ?? 'http://localhost/',
    website: websiteId,
    lcid: actionLanguage(context, options.portal),
  });
  const layouts = gridLayouts(model, {
    secureBase: { t: 'list', w: websiteId, list: model.list.id },
    websiteId,
    metadata: options.metadata,
    disableSorting: gridDisableSorting(options),
    actions,
    language: requestLanguage(context, options.portal),
    masked: gridMasked({ store: options.store, identity: componentIdentity(context) }),
  });
  return {
    ...model.list.metadata,
    id: model.list.id,
    name: model.list.name,
    logical_name: 'adx_entitylist',
    create_enabled: Boolean(model.createPage) || actions.some((action) => action.Type === 3),
    create_label: model.createLabel,
    create_url: pageUrl(model.createPage),
    detail_enabled: Boolean(model.detailsPage),
    detail_id_parameter: model.idParameter,
    detail_label: model.detailsLabel,
    detail_url: pageUrl(model.detailsPage),
    empty_list_text: model.emptyText,
    enable_entity_permissions: true,
    entity_logical_name: model.entity,
    filter_account_attribute_name: model.userFilters.account,
    filter_apply_label: model.filter.applyLabel,
    filter_definition: model.filter.definition,
    filter_enabled: model.filter.enabled,
    is_filter_vertical: model.filter.vertical,
    filter_portal_user_attribute_name: model.userFilters.portalUser,
    filter_website_attribute_name: model.userFilters.website,
    get_data_url: `/_services/entity-grid-data.json/${websiteId}`,
    layouts: base64Json(layouts),
    modal_form_template_url: `/_portal/modal-form-template-path/${websiteId}`,
    page_size: model.pageSize,
    primary_key_name: model.idColumn,
    search_enabled: model.search.enabled,
    search_placeholder: model.search.placeholder,
    search_tooltip: model.search.tooltip,
    default_view_id: model.views[0]?.id,
    language_code: 1033,
    views: model.views.map((view, index) => {
      const layout = layouts[index];
      return {
        id: view.id,
        name: view.displayName || view.name,
        display_name: view.displayName || view.name,
        entity_logical_name: model.entity,
        primary_key_logical_name: model.idColumn,
        language_code: 1033,
        sort_expression: layout.SortExpression,
        columns: layout.Columns.filter((column) => column.Type === 0).map((column) => ({
          logical_name: column.LogicalName,
          name: column.Name,
          width: column.Width,
          attribute_type: attributeTypeCode(fields[column.LogicalName]?.dataverseType),
          sort_disabled: column.SortDisabled,
          sort_enabled: !column.SortDisabled,
          sort_ascending: `${column.LogicalName} ASC`,
          sort_descending: `${column.LogicalName} DESC`,
        })),
      };
    }),
  };
}

function findList(portal, args, name) {
  const keys = [args?.id, args?.name, args?.key, name].filter((value) => value != null && value !== '');
  for (const key of keys) {
    const list = portal.lists?.find(
      (candidate) =>
        canonicalId(candidate.id) === canonicalId(key) ||
        candidate.name === key ||
        fieldOf(candidate.metadata, 'key') === key,
    );
    if (list) return list;
  }
  return null;
}

/** The layout a list renders in: modern, map, calendar or the classic grid. */
function entityListLayout(listMetadata, model, modern) {
  // A map, calendar or dataset code component list included as modern renders the modern grid of its view
  // (hosted-f2 summary-F2 LIST-01d and LIST-01f).
  if (modern) return 'modern';
  if (truthy(fieldOf(listMetadata, 'map_enabled'))) return 'map';
  if (model.calendar) return 'calendar';
  return 'grid';
}

/**
 * The dataset code component a list configured with one renders (component), or the fallback notice above its native
 * grid when no supported view binding is available; neither for a list without a code component.
 */
async function entityListCodeComponent(list, model, options) {
  if (!truthy(fieldOf(list.metadata, 'iscodecomponent'))) return { notice: '' };
  const name = options.metadata?.entities?.[model.entity]?.grid?.control;
  // A list with several views binds its first view and draws its view dropdown (renderNativeDataset).
  const supported =
    !model.approximated &&
    !model.calendar &&
    !truthy(fieldOf(list.metadata, 'map_enabled')) &&
    !Object.values(model.userFilters).some(Boolean);
  const component =
    supported && (await renderNativeDataset(options, model, { name, secure: { t: 'list', list: list.id } }));
  if (component) return { component };
  return { notice: nativeDatasetFallback(options, `List ${list.name}`, { component: 'entitylist', list: list.id }) };
}

async function renderEntityList(name, context, options) {
  const list = findList(options.portal, options.args, name);
  if (!list) {
    // The entity_list include of an absent list (deactivated lists are not loaded) renders the
    // platform's null-reference Liquid error.
    if (options.args?.key != null && options.args?.id == null && options.args?.name == null)
      throw new LiquidError('Object reference not set to an instance of an object.');
    missingLiquidComponent('entitylist', options, name ?? options.args?.name ?? options.args?.id);
    return { context: {}, html: '' };
  }
  const model = listModel({
    portal: options.portal,
    metadata: options.metadata,
    store: options.store,
    list,
    schemas: options.schemas,
  });
  if (model.approximated)
    options.diagnostic?.({
      code: 'SYSTEMVIEW_UNRESOLVED',
      severity: 'warning',
      component: 'entitylist',
      list: list.name,
      entity: model.entity,
      message: `List '${list.name}' uses a view that is absent from the configured solutions; the local grid shows the table's primary name column.`,
    });
  const drop = entityListDrop(model, options, context);
  // The built-in "entity_list" include ({% entitylist key:key %} with the
  // include's key variable) renders the native grid; an authored
  // {% entitylist %} block only exposes the entitylist object to its body.
  const key = options.args?.key;
  const pageControl = options.args?.pp_page_control === true || options.args?.pp_page_control === 'true';
  const builtin =
    pageControl ||
    (key != null &&
      options.args?.id == null &&
      options.args?.name == null &&
      context.key != null &&
      String(context.key) === String(key));
  if (!builtin) return { context: { entitylist: drop }, html: '' };
  // Render provenance (lib/component-provenance.mjs): the list, its views and its action settings.
  const modern = /^true$/i.test(String(context.isModern ?? options.args?.isModern ?? ''));
  const listMetadata = list.metadata ?? {};
  // The modern list serves every list a page includes as modern; a page control renders, and reports, the classic one.
  const servedModern = modern && !pageControl;
  const listLayout = entityListLayout(listMetadata, model, servedModern);
  options.onComponentRendered?.({
    type: 'list',
    id: canonicalId(list.id),
    name: list.name,
    entity: model.entity,
    views: model.views.map((view) => canonicalId(view.id)),
    layout: listLayout,
    settings: model.settings ?? {},
    scriptRecord: list.js != null ? list.metadata : null,
  });
  // The design studio's Modern list toggle is exported as the include's isModern argument (platform-changes.mjs). A
  // calendar or dataset code component list included as modern renders the modern grid of its view: no calendar and no
  // code component (hosted-f2 summary-F2 LIST-01f).
  if (servedModern) return { context: { entitylist: drop }, html: await renderModernList(model, context, options) };
  const { component, notice } = await entityListCodeComponent(list, model, options);
  if (component) return { context: { entitylist: drop }, html: component };
  if (modern)
    options.diagnostic?.({
      code: 'MODERN_LIST_RENDERED_CLASSIC',
      severity: 'warning',
      component: 'entitylist',
      list: list.name,
      message: `List '${list.name}' asks for the modern list, but the local modern list adapter does not serve page-control lists; the classic list renders instead.`,
    });
  return { context: { entitylist: drop }, html: notice + (await renderListGrid(model, context, options)) };
}

/**
 * The dataset code component of a list or subgrid, bound to its first view. Rows come from the native grid service of
 * its kind (entity-grid-data.json / entity-subgrid-data.json), signed for the dataset host (`pcf`), never from the
 * portal Web API (captured), so
 * the grid service's table permissions apply and no Web API site setting gates the component.
 *
 * With two or more views (a list's views, a subgrid with its view picker on) the list's or subgrid's own toolbar draws
 * its view dropdown above the control, whatever the control's manifest declares, and choosing a view destroys the
 * control and initialises a new one on that view (captured, paqvilo-developer pcf-parity summary-F section 4, runs fa
 * and fb). The control is then hosted in the grid element whose toolbar entity-grid-compat.js draws, as live.
 * `gridElement(layouts, view)` names the opening tag of a grid element that hosts the control whatever its number of
 * views (a form subgrid, captured: paqvilo-developer hosted-f2 summary-F2 "PCF subgrid chain").
 */
async function renderNativeDataset(options, model, { name, args = {}, secure, gridElement = null, ...binding }) {
  if (!options.codeComponent || !name || !model.views.length) return null;
  const view = model.views[0];
  const websiteId = canonicalId(options.portal.website?.id);
  const signed = (entry) =>
    buildLayout({
      view: entry,
      entity: model.entity,
      idColumn: model.idColumn,
      primaryName: model.primaryName,
      metadata: options.metadata,
      settings: model.settings,
      configuration: {},
      secure: { ...secure, w: websiteId, view: entry.id, pcf: true },
      disableSorting: gridDisableSorting(options),
    }).Base64SecureConfiguration;
  const service = secure.t === 'subgrid' ? 'entity-subgrid-data.json' : 'entity-grid-data.json';
  const views = model.views.length > 1 ? model.views.map((entry) => ({ id: entry.id, secure: signed(entry) })) : null;
  const component = await options.codeComponent({
    name,
    args,
    nativeDataset: {
      entity: model.entity,
      viewId: view.id,
      kind: secure.t,
      pageSize: Math.min(5000, Math.max(1, Math.floor(model.pageSize) || 25)),
      service: `/_services/${service}/${websiteId}`,
      update: `/_services/entity-grid-update-entity/${websiteId}`,
      secure: views ? views[0].secure : signed(view),
      ...(views ? { views } : {}),
      ...binding,
    },
  });
  if ((!views && !gridElement) || typeof component !== 'string' || !component.includes('__paqviloPcf.mount('))
    return component;
  // The grid's layouts name the views for the toolbar (the list's display names, else the saved query names); the
  // grid runtime draws only the toolbar of a grid marked data-pcf-view-host and leaves the rows to the control.
  const layouts = gridLayouts(model, {
    secureBase: { ...secure, w: websiteId },
    websiteId,
    metadata: options.metadata,
    disableSorting: gridDisableSorting(options),
    actions: [],
  });
  if (gridElement) return `${gridElement(layouts, view)}${component}</div>`;
  return `<div class="entity-grid ${secure.t === 'subgrid' ? 'subgrid' : 'entitylist'}" data-pcf-view-host data-selected-view="${attr(view.id)}" data-view-layouts="${base64Json(layouts)}">${component}</div>`;
}

function nativeDatasetFallback(options, label, source) {
  const message = `${label} uses a configured dataset code component. No supported exported view binding is available locally; the native grid below is a fallback.`;
  options.diagnostic?.({ code: 'PCF_NATIVE_DATASET_UNSUPPORTED', severity: 'warning', ...source, message });
  return `<div role="alert" data-mirage-component="codecomponent">${escape(message)}</div>`;
}

/** The members of an entityview that need its rows. */
const VIEW_RESULTS = new Set([
  'records',
  'total_records',
  'total_pages',
  'pages',
  'first_page',
  'last_page',
  'next_page',
]);
/**
 * An entityview whose query passes the limit of joins: each use of its results prints the error, `error` prints nothing and
 * the rest of the tag renders (records, total_records, total_pages and error recorded 2026-12-24, two runs).
 */
class FailedEntityViewDrop extends LiquidDrop {
  constructor(view, cause) {
    super();
    this.view = view;
    this.cause = cause;
  }
  liquidGet(key) {
    const name = String(key).toLowerCase();
    if (VIEW_RESULTS.has(name)) throw new LiquidError(limitText('entityview', this.cause), { cause: this.cause });
    return Object.hasOwn(this.view, name) ? this.view[name] : undefined;
  }
}

async function renderEntityView(name, context, options) {
  const args = options.args ?? {};
  const parentList = context.entitylist?.id
    ? options.portal.lists?.find((candidate) => canonicalId(candidate.id) === canonicalId(context.entitylist.id))
    : null;
  let model;
  if (parentList)
    model = listModel({
      portal: options.portal,
      metadata: options.metadata,
      store: options.store,
      list: parentList,
      schemas: options.schemas,
    });
  else {
    const views = options.metadata?.views ?? [];
    const view = views.find(
      (candidate) =>
        (args.id && candidate.id === canonicalId(args.id)) ||
        ((args.logical_name || args.logicalname) &&
          candidate.entity === canonicalId(args.logical_name || args.logicalname) &&
          candidate.name === args.name),
    );
    if (!view)
      return missingLiquidComponent('entityview', options, args.name ?? args.id)
        ? null
        : { context: { entityview: null } };
    const mapping = options.store.resolveMapping(view.entity);
    model = {
      kind: 'entityview',
      entity: view.entity,
      idColumn: mapping.idColumn,
      primaryName: mapping.nameColumn,
      views: [view],
      settings: {},
      pageSize: 10,
      search: { enabled: true },
      userFilters: {},
      filter: {},
    };
  }
  if (args.id)
    model = {
      ...model,
      views: model.views
        .filter((view) => view.id === canonicalId(args.id))
        .concat(model.views.filter((view) => view.id !== canonicalId(args.id))),
    };
  const pageSize = Number(args.page_size ?? args.pagesize ?? model.pageSize) || 10;
  const page = Math.max(1, Number(args.page ?? 1) || 1);
  const query = await executeGridQuery(
    { ...model, pageSize },
    {
      page,
      pageSize,
      allowLargePages: true,
      search: args.search ?? '',
      sortExpression: args.order ?? '',
      filter: args.filter ?? null,
      metaFilter: args.metafilter ?? null,
      viewId: model.views[0]?.id,
    },
    {
      portal: options.portal,
      store: options.store,
      readProvider: options.readProvider,
      identity: componentIdentity(context),
      metadata: options.metadata,
      config: options.config,
      secure: null,
      reportUncheckedRead: options.diagnostic,
      keepsFailure: exceedsPermissionLimit,
    },
  );
  const total = query.accessDenied ? 0 : Math.max(query.itemCount, 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const layout = query.layout;
  const entityview = {
    id: query.view.id,
    name: query.view.name,
    entity_logical_name: model.entity,
    primary_key_logical_name: model.idColumn,
    language_code: 1033,
    sort_expression: args.order || layout.SortExpression,
    entity_permission_denied: Boolean(query.accessDenied),
    columns: layout.Columns.filter((column) => column.Type === 0).map((column) => ({
      logical_name: column.LogicalName,
      name: column.Name,
      width: column.Width,
      sort_disabled: column.SortDisabled,
      sort_enabled: !column.SortDisabled,
      sort_ascending: `${column.LogicalName} ASC`,
      sort_descending: `${column.LogicalName} DESC`,
      attribute_type: attributeTypeCodeName(column.Metadata?.AttributeTypeName?.Value),
    })),
    records: (query.rows ?? []).map((row) => choiceTextRow(row, choiceColumnsOf(options.metadata, model.entity))),
    page,
    page_size: pageSize,
    pages: Array.from({ length: totalPages }, (_, index) => index + 1),
    total_pages: totalPages,
    total_records: total,
    first_page: totalPages ? 1 : null,
    last_page: totalPages || null,
    previous_page: page > 1 ? page - 1 : null,
    next_page: page < totalPages ? page + 1 : null,
  };
  return { context: { entityview: query.failure ? new FailedEntityViewDrop(entityview, query.failure) : entityview } };
}

// Only pages with the built-in container get this client, in the existing runtime script before
// authored scripts. A pack that renders its own report owns both the markup and the client.
const LOCAL_POWERBI_ATTRIBUTES =
  'class="powerbi portal-pbi-embedded paqvilo-powerbi-placeholder" data-mirage-component="powerbi"';

function installLocalPowerBi() {
  if (globalThis.powerbi) return;
  const reports = new WeakMap();
  function initialize(element) {
    const listeners = new Map();
    let filters = [];
    function emit(type) {
      for (const listener of listeners.get(type) ?? []) listener({ type, target: element });
    }
    // Let callers subscribe synchronously after get(), as they can after embedding a report.
    async function reload() {
      filters = [];
      await Promise.resolve();
      emit('loaded');
      emit('rendered');
    }
    void reload();
    reports.set(element, {
      on(type, handler) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(handler);
      },
      off(type, handler) {
        if (handler) listeners.get(type)?.delete(handler);
        else listeners.delete(type);
      },
      reload,
      print: () => Promise.resolve(),
      getFilters: () => Promise.resolve(structuredClone(filters)),
      async setFilters(value) {
        filters = structuredClone(value);
        await Promise.resolve();
        emit('rendered');
      },
    });
  }
  globalThis.powerbi = {
    get(element) {
      if (!element?.matches?.('.paqvilo-powerbi-placeholder[data-mirage-component="powerbi"]')) return undefined;
      if (!reports.has(element)) initialize(element);
      return reports.get(element);
    },
  };
}

// The host never requests a Power BI report. Trusted fixtures may supply local markup.
const POWERBI_INPUTS = [
  ['path', 'data-powerbi-path'],
  ['authentication_type', 'data-powerbi-authentication-type'],
  ['roles', 'data-powerbi-roles'],
  ['tileid', 'data-powerbi-tileid'],
  ['filter', 'data-powerbi-filter'],
];
// ponytail: redaction is a pattern over the userinfo of a `//` authority (`user:password@`, redacted first so a password
// holding `&` or `=` cannot pass as a query pair) and over `?key=value`, `&key=value` and `#key=value` pairs of any
// value with a query or fragment (absolute or relative), not a URL parser.
function powerBiPlaceholderMarkup(args, options) {
  const attributes = POWERBI_INPUTS.flatMap(([input, attribute]) =>
    args?.[input] == null || args[input] === ''
      ? []
      : [` ${attribute}="${escape(redactUrlQuery(redactUrlUserinfo(String(args[input]))))}"`],
  ).join('');
  // AAD and powerbiembedded need the platform's own Microsoft Entra application or Power BI Embedded service principal,
  // which issues the embed token; a local runtime cannot obtain one on the site's behalf.
  const secure = ['aad', 'powerbiembedded'].includes(powerBiAuthenticationType(args));
  options.diagnostic?.({
    code: 'LIQUID_POWERBI_PLACEHOLDER',
    severity: 'warning',
    component: 'powerbi',
    authenticationType: powerBiAuthenticationType(args),
    message: secure
      ? 'The powerbi tag emits a placeholder: a secure (AAD or powerbiembedded) report needs the embed token that the platform service principal issues, which a local runtime cannot obtain; check it on the live site with Lense. No request is made.'
      : 'The powerbi tag emits a placeholder; the Power BI report is not rendered locally and no request is made.',
  });
  return `<div ${LOCAL_POWERBI_ATTRIBUTES}${attributes}>Power BI report is not rendered locally.</div>`;
}

// Learn (Dataverse Liquid tags, powerbi): authentication_type is case-insensitive and Anonymous is the default.
function powerBiAuthenticationType(args) {
  return (
    String(args?.authentication_type ?? '')
      .trim()
      .toLowerCase() || 'anonymous'
  );
}
// Anonymous embeds a Power BI Publish to web report: Learn sends makers to Power BI's Publish to web embed code, whose
// public URL is https://app.powerbi.com/view?r=<embed key>. Only that shape becomes an iframe: any other path (another
// scheme, host or route, credentials or a port) keeps the redacting placeholder, so a value never becomes a frame of a
// script URL or of an arbitrary origin.
function publishToWebUrl(path) {
  let url;
  try {
    url = new URL(String(path ?? ''));
  } catch {
    return null;
  }
  const valid =
    url.protocol === 'https:' &&
    url.hostname.toLowerCase() === 'app.powerbi.com' &&
    !url.port &&
    !url.username &&
    !url.password &&
    url.pathname === '/view' &&
    Boolean(url.searchParams.get('r'));
  return valid ? url.href : null;
}
/**
 * The iframe of a Publish to web report, in the shape of Power BI's embed code (src, frameborder, allowFullScreen).
 * The wrapper markup that hosted Power Pages writes around it is not recorded, so the diagnostic names the shape.
 * Learn: an anonymous report does not support filtering, so filter, roles and tileid are not applied.
 */
function powerBiAnonymousMarkup(url, options) {
  options.diagnostic?.({
    code: 'LIQUID_POWERBI_ANONYMOUS_EMBED',
    severity: 'info',
    component: 'powerbi',
    message:
      "The powerbi tag renders the Publish to web report as an iframe in the shape of Power BI's embed code; the browser loads the public report from Power BI.",
  });
  return `<iframe class="powerbi" data-mirage-component="powerbi" title="Power BI report" src="${escape(url)}" frameborder="0" allowfullscreen="true"></iframe>`;
}

function powerBiMarkup(args, context, options) {
  const operation = options.serviceFixtures?.resolve('powerBi', 'embed');
  if (operation && operation.level !== 'disabled') {
    // Packs are explicitly trusted executable modules. Their HTML is authored fixture content,
    // not a remote service response; preserve it just like a trusted component renderer.
    const result = operation.run({ args: { ...args }, context, portal: options.portal });
    if (typeof result?.then === 'function') {
      // Refuse async fixtures while observing their rejection: a trusted ordinary function
      // can still return a rejected promise, which must not escape as an unhandled rejection.
      Promise.resolve(result).catch(() => {});
      throw new TypeError('powerBi.embed must synchronously return { html: string } or { error }.');
    }
    if (result?.html != null && typeof result.html !== 'string') {
      throw new TypeError('powerBi.embed must synchronously return { html: string } or { error }.');
    }
    if (typeof result?.html === 'string') return result.html;
    options.diagnostic?.({
      code: 'LIQUID_POWERBI_FIXTURE_UNAVAILABLE',
      severity: 'warning',
      component: 'powerbi',
      message: 'The Power BI fixture supplied no HTML.',
    });
  }
  if ((options.observed ?? options.portal?.observed)?.powerBiOutput === 'empty') {
    options.diagnostic?.({
      code: 'LIQUID_POWERBI_OBSERVED_EMPTY',
      severity: 'info',
      component: 'powerbi',
      message: 'The powerbi tag emits empty output according to this site’s recorded observation.',
    });
    return '';
  }
  const publicReport = powerBiAuthenticationType(args) === 'anonymous' ? publishToWebUrl(args?.path) : null;
  if (publicReport) return powerBiAnonymousMarkup(publicReport, options);
  return powerBiPlaceholderMarkup(args, options);
}

/** The searchindex tag (lib/portal-search.mjs): results filtered by the visitor's table permissions. */
async function renderSearchIndex(context, options) {
  const args = options.args ?? {};
  const identity = componentIdentity(context);
  const found = await portalSearch({
    portal: options.portal,
    store: options.store,
    readProvider: options.readProvider,
    metadata: options.metadata,
    config: options.config,
    identity,
    // Note bodies kept in a storage provider, read as this visitor (column security applies).
    attachmentBody: options.attachmentReader?.(identity) ?? null,
    query: args.query ?? '',
    recoverQuerySyntax: true,
    filter: args.filter ?? null,
    logicalNames: args.logical_names ?? null,
    page: args.page ?? 1,
    pageSize: args.page_size ?? 10,
    diagnostic: (entry) => options.diagnostic?.(entry),
  });
  // The observed site answers its Liquid error when search cannot run there (liquid-service-observations.mjs).
  if (found.unavailable && found.unavailable !== 'disabled') observedSearchUnavailable(options);
  const { unavailable, ...searchindex } = found;
  return { context: { searchindex } };
}

/** Explicit schemas make local forms editable even when Dataverse systemform XML is absent. */
export async function renderComponent(kind, name, context, options) {
  // {% entityview %} inside {% entitylist %} needs no arguments: it selects the list's default view.
  if (kind === 'entityview') return renderEntityView(name, context, options);
  if (kind === 'chart') {
    const markup = observedChartMarkup(options.args, context, options);
    if (markup !== null) return markup;
  }
  // Native `{% powerbi path: '...' %}` has no name, so this runs before the name check.
  if (kind === 'powerbi') return powerBiMarkup(options.args, context, options);
  // Native `{% searchindex query: ... %}` has no name either.
  if (kind === 'searchindex') return renderSearchIndex(context, options);
  if (name == null || name === '') return '';
  if (kind === 'entitylist') return renderEntityList(name, context, options);
  if (kind !== 'entityform' && kind !== 'webform')
    throw componentError(
      `Component ${kind} '${name}' is not implemented by the local runtime.`,
      501,
      'COMPONENT_UNSUPPORTED',
    );
  try {
    return await renderForm(kind, name, context, options);
  } catch (error) {
    throw exceedsPermissionLimit(error) ? failedFormPage(error) : error;
  }
}

/** The lookup field and value a form's Set Entity Reference query parameter supplies, or null. */
async function resolveEntityReference({ componentMetadata, mode, params, store, readProvider, identity }) {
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

// The portal's host clock (the store's clock, the same one the renderer uses); system time only when no store is injected.
function renderNow(store) {
  return new Date(clockFunction(store?.clock ?? systemClock)());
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

/* NOSONAR */ async function renderForm(kind, name, context, options) {
  const {
    portal,
    store,
    readProvider = store,
    schemas = {},
    managedControls: capturedManagedControls = {},
    richTextCompatibility = false,
    renderLiquid,
    metadata,
    modal = false,
  } = options;
  let managedControls = capturedManagedControls;
  const bs = bootstrapMarkup(portal.settings);
  // Labels and messages in the request's website language (context.__language).
  const formLanguage = requestLanguage(context, portal);
  const observedSite = options.observed ?? portal.observed;
  const transport = nativeFormTransport(observedSite);
  // Number formats follow the request's website language (en-US when it is unknown).
  const languageCode = portalLanguage({ lcid: formLanguage.lcid ?? formLanguage.defaultLcid })?.code ?? 'en-US';
  const decimalSeparator = numberCultureMarks(languageCode)?.decimal ?? '.';
  const formLabel = (value, fallback = '') => formText(value, fallback, formLanguage);
  const pageControl = options.args?.pp_page_control === true || options.args?.pp_page_control === 'true';
  // A multistep step's reference entity read-only form (options.referenceForm) is rendered as a
  // synthetic read-only basic form with the step's control names.
  const definition =
    options.referenceForm?.definition ??
    (kind === 'webform' ? portal.advancedForms : portal.forms)?.find(
      (item) => item.name === name || canonicalId(item.id) === canonicalId(name),
    );
  let schema = schemas[name] ?? schemas[definition?.id];
  // A step's reference read-only form uses the systemform its table and form name select, as
  // an exported basic form would (the Main form, not a same-named card form).
  // Its subgrids resolve through the basic form that uses the same systemform, when one exists.
  let schemaSourceId = null;
  if (!schema && options.referenceForm && definition) {
    const formName = definition.metadata?.adx_formname;
    const resolved = formName ? systemFormSchemaFor({ ...definition, formName }, metadata) : null;
    if (resolved) {
      schema = { ...resolved, metadata: undefined, mode: undefined };
      schemaSourceId =
        (portal.forms ?? []).find((form) => schemas[form.id]?.formId && schemas[form.id].formId === resolved.formId)
          ?.id ?? null;
    }
  }
  if (!schema && kind === 'entityform' && definition)
    schema = approximateFormSchema({ definition, portal, metadata, diagnostic: options.diagnostic });
  if (kind === 'webform' && definition)
    schema = approximateAdvancedFormSchema({ definition, portal, metadata, schema, diagnostic: options.diagnostic });
  if (!schema && !definition) {
    missingLiquidComponent(kind, options, name);
    // The platform's entityform/webform tags render nothing for a name that resolves to no
    // active form record (legacy Liquid EntityForm tag), and a page whose attached form is
    // missing renders without it (legacy EntityForm control): an empty region, reported.
    options.diagnostic?.({
      code: 'COMPONENT_NOT_EXPORTED',
      severity: 'warning',
      component: kind,
      form: name,
      message: `${kind === 'webform' ? 'Advanced' : 'Basic'} form '${name}' is not in the export; the platform renders nothing for a form that does not resolve to an active form record.`,
    });
    return '';
  }
  if (!schema)
    throw componentError(
      `Component ${kind} '${name}' requires a form/view schema. PAC portal exports do not contain Dataverse systemform layouts. Configure componentSchemas in the admin settings.`,
      501,
      'COMPONENT_SCHEMA_REQUIRED',
    );
  if (schema.formXml)
    schema = {
      ...schema,
      ...schemaFromFormXml(schema.formXml, { ...schema, entity: schema.entity ?? definition?.entityName }),
    };
  // A basic form, not a step of a multistep form, is recorded without a sign-in below an inactive parent permission.
  const identity =
    kind === 'entityform'
      ? throughGridOrBasicForm(componentIdentity(context), schema.entity ?? definition?.entityName)
      : componentIdentity(context);
  const params = context.request?.params ?? {};
  let postback =
    options.nativePostbackState?.kind === kind && options.nativePostbackState?.formId === definition?.id
      ? options.nativePostbackState
      : null;
  let progress = '';
  let stepIndex = 0;
  const stepList = [];
  let advancedSteps = null;
  let session = null;
  let completedSuccessGet = false;
  // The form's start step, loaded before its session has saved a step (not reached by Next).
  let directStart = false;
  if (kind === 'webform' && schema.steps) {
    await activeSessionRead({ portal, store, readProvider, definition, identity, context, options });
    const startNew = truthy(fieldOf(definition?.metadata ?? {}, 'startnewsessiononload'));
    // The runtime's sessions and the request's owner: the signed-in contact or browser visitor.
    const sessions = options.webFormSessions;
    const owner = options.webFormOwner ? options.webFormOwner() : webFormSessionOwner(identity);
    // Completion makes a session inactive. The successful server-owned postback
    // still renders that submission, before ordinary reload/resume rules apply.
    // Keep both owner/form identity and the submitted step's saved record pinned.
    const completed =
      postback?.outcome?.type === 'message' && postback.sessionId && postback.stepId && postback.savedId
        ? sessions?.get(postback.sessionId)
        : null;
    const completedPostbackSession =
      owner &&
      completed?.completed === true &&
      completed.owner === owner &&
      completed.webformId === canonicalId(definition?.id ?? name) &&
      Array.isArray(completed.history) &&
      completed.history.some(
        (entry) =>
          canonicalId(entry.stepId) === canonicalId(postback.stepId) &&
          canonicalId(entry.recordId) === canonicalId(postback.savedId),
      )
        ? completed
        : null;
    // Native terminal saves redirect to msg=success. The query alone never
    // manufactures success: require this owner's completed form and final
    // saved step, including the explicit session on start-new forms.
    const completedGetSession =
      params.msg === 'success' && owner && typeof params.stepid === 'string'
        ? (sessions?.list(definition?.id ?? name, owner).find((candidate) => {
            const last = Array.isArray(candidate.history) ? candidate.history.at(-1) : null;
            return (
              candidate.completed === true &&
              candidate.active === false &&
              candidate.owner === owner &&
              candidate.webformId === canonicalId(definition?.id ?? name) &&
              (!startNew || params.sessionid === candidate.id) &&
              (!params.sessionid || params.sessionid === candidate.id) &&
              typeof last?.recordId === 'string' &&
              Boolean(canonicalId(last.recordId)) &&
              typeof last.entity === 'string' &&
              Boolean(canonicalId(last.entity)) &&
              canonicalId(last.stepId) === canonicalId(params.stepid) &&
              schema.steps.some(
                (step) =>
                  canonicalId(step.stepId) === canonicalId(last.stepId) &&
                  canonicalId(step.entity) === canonicalId(last.entity),
              )
            );
          }) ?? null)
        : null;
    const access =
      completedPostbackSession || completedGetSession
        ? null
        : await advancedFormAccess({
            definition: definition ?? { id: name, metadata: {} },
            identity,
            owner,
            sessions,
            initialStepId: schema.initialStepId,
            readRecord: (entity, id) => readProvider.get(entity, id, identity),
            language: formLanguage,
          });
    if (access?.signIn) {
      // Authentication Required: the page sends an anonymous visitor to sign in and back.
      const route = deniedPageRoute(portal, new URL(context.request?.url ?? 'http://localhost/'), identity, {
        code: access.code,
      });
      context.__diagnostics?.push({
        code: 'ADVANCEDFORM_SIGN_IN_REQUIRED',
        severity: 'info',
        form: definition?.name ?? name,
        redirect: route.location,
        message: `Advanced form '${definition?.name ?? name}' requires authentication; an anonymous visitor is sent to sign in.`,
      });
      return `<script>location.replace(${json(route.location)});</script>`;
    }
    if (access?.message)
      return `<div id="MessagePanel" class="message alert alert-info" role="alert"><span id="MessageLabel">${escape(access.message)}</span></div>`;
    session =
      completedPostbackSession ??
      completedGetSession ??
      access?.session ??
      webFormSession({ webformId: definition?.id ?? name, owner, sessionId: params.sessionid, startNew, sessions });
    // Platform step URLs carry stepid (and sessionid); portal code builds links with them, so a
    // stepid parameter opens that step directly. Without one the session's step renders.
    const stepId = params.stepid ?? (!startNew ? session?.current : null) ?? schema.initialStepId;
    let selected = schema.steps.find((step) => canonicalId(step.stepId) === canonicalId(stepId));
    // A condition step has no page of its own: naming one in the URL renders the first step, as an unknown step does.
    const opensCondition = selected?.type === 'condition' && canonicalId(stepId) !== canonicalId(schema.initialStepId);
    if (!selected || opensCondition) {
      if (canonicalId(stepId) === canonicalId(schema.initialStepId))
        throw componentError(
          `Advanced form '${definition?.name ?? name}' has no mapped declared initial step '${stepId}'`,
          501,
          'ADVANCEDFORM_STEP_UNRESOLVED',
        );
      selected =
        schema.steps.find(
          (step) =>
            canonicalId(step.stepId) === canonicalId(schema.initialStepId) &&
            step.type !== 'redirect' &&
            step.type !== 'condition',
        ) ?? schema.steps.find((step) => step.type !== 'redirect' && step.type !== 'condition');
      if (!selected)
        throw componentError(
          `Advanced form '${definition?.name ?? name}' has no renderable step in the selected metadata or export`,
          501,
          'ADVANCEDFORM_STEP_UNRESOLVED',
        );
      options.diagnostic?.({
        code: 'ADVANCEDFORM_STEP_UNRESOLVED',
        severity: 'warning',
        component: 'webform',
        form: definition?.name ?? name,
        step: stepId ?? null,
        rendered: selected.stepId,
        message: `Advanced form step '${stepId}' of '${definition?.name ?? name}' is ${opensCondition ? 'a Condition step' : 'absent from the selected metadata and the export'}; the step '${selected.stepId}' is rendered instead.`,
      });
    }
    if (selected.type === 'condition' && canonicalId(selected.stepId) === canonicalId(schema.initialStepId))
      throw componentError(
        `Advanced form '${definition?.name ?? name}' cannot start with a Condition step`,
        501,
        'ADVANCEDFORM_INITIAL_CONDITION',
      );
    // Every chained step, redirect and condition steps included (the numeric indicator's total).
    const chain = advancedStepChain(schema, selected);
    const chainedSteps = chain.length;
    stepList.push(...chain.filter((step) => step.type !== 'redirect' && step.type !== 'condition'));
    stepIndex = stepList.findIndex((step) => step.stepId === selected.stepId);
    const form = definition?.metadata ?? {};
    if (truthy(fieldOf(form, 'progressindicatorenabled'))) {
      const type = Number(fieldOf(form, 'progressindicatortype') ?? 756150000);
      const position =
        { 756150001: 'bottom', 756150002: 'left', 756150003: 'right' }[
          Number(fieldOf(form, 'progressindicatorposition'))
        ] ?? 'top';
      const ignoreLast = truthy(fieldOf(form, 'progressindicatorignorelaststep'));
      const counted = ignoreLast ? stepList.slice(0, -1) : stepList;
      const prepend = truthy(fieldOf(form, 'progressindicatorprependstepnum'));
      const title = (step, onSelection) =>
        escape(
          formText(
            fieldOf(step.metadata ?? {}, 'title'),
            fieldOf(step.metadata ?? {}, 'name') ?? step.title ?? 'Step',
            formLanguage,
            onSelection,
          ),
        );
      const progressBindings = [];
      let indicator;
      // Bootstrap 5 numeric indicator: the indicator div itself carries the
      // repeated "progress-numeric <position>" class and the total counts every chained step,
      // less the last when IgnoreLastStep is set.
      const numericV5 = bs.v5 && type === 756150001;
      if (numericV5)
        indicator = ` Step <span class='number'>${stepIndex + 1}</span>Of <span class='number total'>${Math.max(chainedSteps - (ignoreLast ? 1 : 0), 0)}</span> `;
      else if (type === 756150001)
        indicator = `<div class="progress-numeric">Step <span class="number">${stepIndex + 1}</span> of <span class="number total">${counted.length}</span></div>`;
      else if (type === 756150002) {
        const percent = counted.length ? Math.round((Math.max(stepIndex, 0) / counted.length) * 100) : 0;
        // Bootstrap 5: the indicator column itself is the .progress box (observed for the left position).
        // The visible percentage label precedes the bar only while it is empty (0% on the start
        // step carries it, 33% on a later or resumed step does not).
        if (bs.v5)
          indicator = `${percent ? '' : '<span>' + percent + '%</span>'}<div aria-valuenow="${percent}" aria-valuemax="100" aria-label="progressbar" class="bar progress-bar${percent ? '' : ' zero'}" aria-valuetext="${percent}%" tabindex="0" style="width: ${percent}%;" aria-valuemin="0" role="progressbar"><span aria-hidden="true">${percent}%</span></div>`;
        else
          indicator = `<div class="progress"><div class="bar progress-bar${percent ? '' : ' zero'}" style="width: ${percent}%;" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">${percent}%</div></div>`;
      } else {
        const prefix = `<ol class="progress list-group ${position}">`;
        let length = prefix.length;
        const items = counted.map((step, index) => {
          const rendered = renderProgressStep(step, index, {
            stepIndex,
            bs,
            title,
            progressBindings,
            length,
            prepend,
          });
          length = rendered.length;
          return rendered.item;
        });
        indicator = prefix + items.join('') + '</ol>';
      }
      // Bootstrap 5 side columns repeat their class list; the top/bottom Bootstrap 5 column markup is not known.
      let v5Side = null;
      if (bs.v5 && (position === 'left' || position === 'right')) {
        v5Side = ' col-md-3 col-lg-2';
        if (type === 756150002) v5Side += ' progress ' + position;
        if (position === 'right') v5Side += ' div-right order-lg-1';
      }
      let column;
      if (numericV5) column = ` class=" progress-numeric ${position} progress-numeric ${position}"`;
      else if (v5Side) column = ` class="${v5Side}${v5Side}"`;
      else if (position === 'left') column = ' class=" col-sm-3 col-md-2"';
      else if (position === 'right') column = ' class=" col-sm-3 col-sm-push-9 col-md-2 col-md-push-10"';
      else column = '';
      const progressPrefix = `<div id="${pageControl ? 'WebFormControl' : 'WebFormControl_' + compactId(definition?.id ?? name)}_ProgressIndicator"${column}>`;
      progress = {
        html: progressPrefix + indicator + '</div>',
        position,
        bindings: progressBindings.map((binding) => ({
          ...binding,
          start: binding.start + progressPrefix.length,
          end: binding.end + progressPrefix.length,
        })),
      };
    }
    advancedSteps = schema.steps;
    directStart = canonicalId(selected.stepId) === canonicalId(schema.initialStepId) && !session?.history?.length;
    schema = selected;
    if (completedGetSession) {
      completedSuccessGet = true;
      postback = {
        kind,
        formId: definition.id,
        sessionId: session.id,
        stepId: schema.stepId,
        savedId: session.history.at(-1).recordId,
        outcome: {
          type: 'message',
          message: formLabel(fieldOf(schema.metadata ?? {}, 'successmessage'), 'Submission completed successfully.'),
          hideForm: fieldOf(schema.metadata ?? {}, 'hideformonsuccess') !== false,
        },
      };
    }
  }
  if (schema.type === 'redirect') {
    const target = new URL(schema.redirectUrl, context.request?.url ?? 'http://localhost/');
    if (schema.appendRecordId) {
      const id = params.id;
      if (!id)
        throw componentError('Redirect step requires the saved record identifier', 400, 'ADVANCEDFORM_RECORD_REQUIRED');
      appendRedirectRecordId(target, schema.recordQueryName, id);
    }
    if (target.origin !== new URL(context.request?.url ?? 'http://localhost/').origin)
      throw componentError('Advanced form redirect requires a local exported target', 501);
    return `<script>location.replace(${json(target.pathname + target.search + target.hash)});</script>`;
  }
  if (!schema.entity) throw componentError(`Component ${name} has no mapped table`, 501, 'COMPONENT_ENTITY_REQUIRED');
  const mapping = store.resolveMapping(schema.entity);
  const componentMetadata = schema.metadata ?? definition?.metadata ?? {};
  const metadataRows = formMetadataRows(portal, kind === 'webform' ? null : definition, schema.stepId);
  const websiteId = canonicalId(portal.website?.id);
  const N = compactId(definition?.id ?? name);
  const ids = options.referenceForm?.ids ?? nativeFormControlIds(kind, definition?.id ?? name, { modal, pageControl });
  // Render provenance (lib/component-provenance.mjs): the form this markup comes from and, filled while the layout
  // renders, the tabs, sections and cells in the order their elements are written. Metadata beside the markup only.
  const renderedLayout = { tabs: [], sections: [], cells: [] };
  let scriptRecord = null;
  if (schema.js != null) scriptRecord = schema.metadata;
  else if (definition?.js != null) scriptRecord = definition.metadata;
  options.onComponentRendered?.({
    type: kind === 'webform' ? 'advanced-form' : 'basic-form',
    id: canonicalId(definition?.id ?? name),
    name: definition?.name ?? name,
    reference: Boolean(options.referenceForm),
    stepId: kind === 'webform' ? canonicalId(schema.stepId) || null : null,
    stepName: kind === 'webform' ? (fieldOf(schema.metadata ?? {}, 'name') ?? null) : null,
    entity: schema.entity,
    formId: schema.formId ? canonicalId(schema.formId) : null,
    ids: { wrapper: ids.wrapper, panel: ids.panel, view: ids.view },
    scriptRecord,
    metadataRows: metadataRows.map((row) => ({
      id: canonicalId(row.id),
      type: Number(fieldOf(row, 'type') ?? 100000000),
      attribute: fieldOf(row, 'attributelogicalname') ?? null,
      subgrid: fieldOf(row, 'subgrid_name') ?? null,
      subgridSettings: fieldOf(row, 'subgrid_settings') ?? null,
      section: fieldOf(row, 'sectionname') ?? null,
      tab: fieldOf(row, 'tabname') ?? null,
    })),
    layout: renderedLayout,
  });

  const startupScript = async () => {
    const source = schema.js ?? definition?.js;
    const rendered = source && (renderLiquid ? await renderLiquid(source, context) : source);
    return rendered
      ? `<span><script type="text/javascript">${debugScript(rendered, exportFieldFile(schema.metadata ?? definition?.metadata, 'custom_javascript.js'))}</script></span>`
      : '';
  };

  // A trusted completed submission can confirm its write without Read access.
  // Success-only output contains source-authored text, never saved row fields.
  // A form that remains visible still follows the normal record-read path.
  if (completedSuccessGet && postback.outcome.hideForm !== false) {
    const message = bs.v5
      ? `<div id="MessagePanel" class="${SUCCESS_PANEL_V5}" role="alert">${messageCloseButton(ids.buttons, bs, fieldOf(componentMetadata, 'validationgroup') ?? '')}<span id="MessageLabel">${postback.outcome.message}</span></div>`
      : `<div id="MessagePanel" class="message alert alert-info success alert alert-success success alert alert-success" role="alert"><span id="MessageLabel">${postback.outcome.message}</span></div>`;
    return `<!--pp-native-form--><div id="${attr(ids.wrapper)}">${await startupScript()}${message}</div>`;
  }

  // Record source.
  const source = options.referenceForm
    ? { mode: FORM_MODE.readOnly, id: options.referenceForm.id }
    : await resolveFormRecord({
        kind,
        definition,
        schema,
        metadata,
        context,
        readProvider,
        store,
        identity,
        modal,
        session,
      });
  let mode = source.mode;
  // A directly loaded start step reads only its own Query String parameter (hosted captures): without it the step has
  // no source record, whatever the page's `id` names. A step reached through the session binds the page's `id`.
  const id = mode === FORM_MODE.insert || (directStart && source.idFallback) ? null : source.id;
  const recordNotFound = () =>
    formLabel(fieldOf(componentMetadata, 'recordnotfoundmessage'), "The record you are looking for couldn't be found.");
  let record = {};
  let notFound = null;
  // The source-invalid redirect of an advanced form step without a source record (below).
  let sourceInvalid = false;
  let accessDenied = false;
  let absentFallback = false;
  if (mode !== FORM_MODE.insert) {
    if (!id) {
      notFound = recordNotFound();
      sourceInvalid = true;
    } else {
      try {
        record = await formRecordReads({
          kind,
          readProvider,
          entity: schema.entity,
          mapping,
          id,
          identity,
          options,
          context,
        });
        // Hosted (one capture): an Edit step bound to the page's `id` because its own Query String parameter is absent
        // renders its form empty with that EntityID when no row of its table has the id, instead of the not-found message,
        // editable and with the step's actions as for an existing row (no row exists for a scope to test).
        if (!record && source.idFallback) {
          record = {};
          absentFallback = true;
        } else if (!record && directStart && source.ownParameter) {
          // Hosted: a directly loaded start step whose own parameter names no row has no source record either.
          notFound = recordNotFound();
          sourceInvalid = true;
        } else if (!record) notFound = `Entity '${schema.entity}' With Id = ${canonicalId(id)} Does Not Exist`;
      } catch (error) {
        // A local table-permission denial is the native in-form message; a live
        // bridge failure stays an explicit page error rather than a form state.
        if (error.status !== 403 || error.code === 'LIVE_BRIDGE') throw error;
        accessDenied = true;
        record = null;
      }
    }
  }
  // The legacy EntityForm and WebForm controls add the form's (or step's) startup script before
  // they read the record, so a form whose record is missing or unreadable still runs it,
  // ahead of the message.

  if (accessDenied) {
    if (kind === 'entityform')
      await askCriteriaOfRefusedForm(nativeFormActions(componentMetadata), {
        entity: schema.entity,
        idColumn: mapping.idColumn,
        recordId: id,
        readProvider,
        identity,
        context: { website: portal.website },
        grants: (operation) => store.rules(mapping.logicalName, operation, identity),
      });
    // crmentityformview: the EntitySecurity/Record/ReadAccessDeniedMessage
    // snippet, by default the Access_Denied_Error resource behind a lock icon.
    const snippet = localizedSnippet(portal, 'EntitySecurity/Record/ReadAccessDeniedMessage', context?.__language?.id);
    let message;
    if (typeof snippet === 'string') {
      if (renderLiquid) message = await renderLiquid(snippet, context);
      else message = snippet;
    } else
      message =
        "<div class='alert alert-block alert-danger'><span class='fa fa-lock' aria-hidden='true'></span>You don't have the appropriate permissions.</div>";
    // The denial renders inside the native form control (anonymous and
    // no-role personas): the panel, a read-only view holding the message in an editable-snippet
    // wrapper, and an empty actions row, within the page's WebForms form.
    const formName =
      kind === 'webform' ? (definition?.name ?? schema.formName ?? name) : (schema.formName ?? schema.title ?? name);
    const dateMarker = (schema.fields ?? []).some((field) => nativeControlKind(field) === 'datetime')
      ? '<!--pp-date-controls-->'
      : '';
    // The layout's multi-select columns keep the hosted controls stylesheet in the head (lib/liquid.mjs).
    const multiSelectMarker = (schema.fields ?? []).some((field) => nativeControlKind(field) === 'multiselect')
      ? '<!--MultiSelectPicklist.UpdMSPicklistControl-->'
      : '';
    return `<!--pp-native-form--><!--pp-native-form-denied-->${dateMarker}${multiSelectMarker}<div id="${attr(ids.wrapper)}">${await startupScript()}<div id="${attr(ids.panel)}" class="crmEntityFormView" data-form-name="${attr(formName)}"><div id="${attr(ids.view)}" class="form-readonly entity-form" readonly="readonly"><div><div class="xrm-editable-html xrm-attribute"><div class="xrm-attribute-value">${message}</div></div></div></div><div class="actions"></div></div></div>`;
  }
  // The control still renders inside the page's WebForms form (native marker); the Bootstrap 5
  // panel carries a close button without a postback handler.
  if (notFound && kind === 'webform') {
    // A multistep step without its source record sends the visitor to ?msg=source-invalid&stepid=<step>
    // (a 302), which renders the step's
    // not-found message alone: no close button, no step script.
    if (sourceInvalid && params.msg !== 'source-invalid') {
      const target = new URL(context.request?.url ?? 'http://localhost/');
      for (const key of ['msg', 'stepid']) target.searchParams.delete(key);
      target.searchParams.set('msg', 'source-invalid');
      target.searchParams.set('stepid', canonicalId(schema.stepId));
      const location = target.pathname + target.search;
      // The page answers with this redirect (server.mjs componentRedirect); the script covers fragment renders.
      context.__diagnostics?.push({
        code: 'ADVANCEDFORM_SOURCE_INVALID',
        severity: 'info',
        form: definition?.name ?? name,
        redirect: location,
        message: `Advanced form step '${schema.stepId}' has no source record; the platform redirects with msg=source-invalid.`,
      });
      return `<script>location.replace(${json(location)});</script>`;
    }
    return `<!--pp-native-form--><div id="${attr(ids.wrapper)}"><div id="MessagePanel" class="message error alert alert-danger" role="alert"><span id="MessageLabel">${escape(notFound)}</span></div></div>`;
  }
  if (notFound)
    return bs.v5
      ? `<!--pp-native-form--><div id="${attr(ids.wrapper)}">${await startupScript()}<div id="MessagePanel" class="message alert error alert alert-danger"><input type="submit" name="${attr(ids.buttons)}btnCloseMessage" value="x" id="btnCloseMessage" class="btn-close" data-bs-dismiss="alert" aria-label="close" type="button" style="border-style: none"><span id="MessageLabel">${escape(notFound)}</span></div></div>`
      : `<!--pp-native-form--><div id="${attr(ids.wrapper)}">${await startupScript()}<div id="MessagePanel" class="message alert error alert alert-danger error alert alert-danger" role="alert"><span id="MessageLabel">${escape(notFound)}</span></div></div>`;
  if (kind === 'entityform' && mode === FORM_MODE.insert && !formCreateAllowed(store, schema.entity, identity))
    // Still a basic form control: the page keeps its WebForms server form.
    return (
      ENTITY_FORM_CLIENT_VALIDATE +
      createAccessDeniedForm({
        ids,
        formName: schema.formName ?? schema.title ?? name,
        snippet: localizedSnippet(portal, 'EntitySecurity/Record/CreateAccessDeniedMessage', context?.__language?.id),
      }).replace(/^<div id="[^"]*"/, '<!--pp-native-form-->$&')
    );
  // Native postbacks render two ways. A form that sets an entity reference rebuilds its
  // controls as on a first load: a single view class, labelled blank list options, and blank
  // choice options unlabelled beside a value. Every other form restores its controls from
  // ViewState: a doubled view class, unlabelled blank list options, labelled blank choices
  // ViewState: a doubled view class, unlabelled blank list options, labelled blank choices.
  // Known exception: one observed item-edit form renders the first kind without setting a reference.
  const rebuiltPostback = Boolean(postback) && truthy(fieldOf(componentMetadata, 'setentityreference'));
  const restoredPostback = Boolean(postback) && !rebuiltPostback;
  // Posted values re-render; an unchanged lookup keeps its record value, which carries the display name, and a changed
  // one takes the name and table posted beside it.
  // The record as read, before posted values re-render (PCF record context names only saved data).
  const readRecord = record;
  if (postback?.values)
    record = {
      ...record,
      ...Object.fromEntries(
        Object.entries(postback.values)
          .filter(
            ([key, value]) =>
              !(
                record?.[key] &&
                typeof record[key] === 'object' &&
                canonicalId(scalarValue(record[key])) === canonicalId(value)
              ),
          )
          .map(([key, value]) => [
            key,
            reshownPcfHidden(value, postback.hiddenJson?.[key]) ??
              reshownRichTextHtml(value, postback.hiddenJson?.[key]) ??
              postedLookup(value, key, postback.lookups, mapping) ??
              value,
          ]),
      ),
    };
  // Edit becomes read-only for inactive records or without write permission.
  if (mode === FORM_MODE.edit) {
    const state = scalarValue(record?.statecode);
    const writable = absentFallback || !store.allowed || store.allowed(mapping.logicalName, 'update', record, identity);
    if ((state != null && Number(state) !== 0) || !writable) mode = FORM_MODE.readOnly;
  }
  const readOnly = mode === FORM_MODE.readOnly;
  const linksEnabled = fieldOf(componentMetadata, 'validationsummarylinksenabled') !== false;
  const forceRequired = truthy(fieldOf(componentMetadata, 'forceallfieldsrequired'));
  const recommendedRequired = truthy(fieldOf(componentMetadata, 'recommendedfieldsrequired'));
  const now = renderNow(store);
  // Labels follow the platform: metadata override, the form cell label, then the
  // column display name; the logical name is used only when the table metadata is absent.
  const tableFields = metadata?.entities?.[canonicalId(schema.entity)]?.fields ?? {};
  const fields = (schema.fields ?? []).map((field) =>
    normalizedFormField(
      formChoiceField(
        field,
        tableFields[canonicalId(field.name)],
        options.globalChoices,
        formLanguage.lcid ?? formLanguage.defaultLcid,
      ),
      {
        metadataRows,
        mode,
        formLabel,
        tableFields,
        componentMetadata,
        formLanguage,
        forceRequired,
        recommendedRequired,
        identity,
        now,
        readOnly,
      },
    ),
  );
  // Geolocation Lookup Validator (adx_controlstyle 100000002) needs the hosted Bing Maps service (form-service.mjs).
  if (fields.some((field) => field.controlStyle === 100000002))
    options.diagnostic?.({
      code: 'FORM_GEOLOCATION_VALIDATOR_HOSTED',
      severity: 'warning',
      component: kind,
      form: definition?.name ?? name,
      message:
        'Geolocation Lookup Validator checks the text with the hosted Bing Maps service; it renders as plain text.',
    });
  // The code component style of a rich text column hosts the platform's RichTextEditorControlV2 (formRichTextField).
  for (const field of fields.filter((candidate) => candidate.richText))
    options.diagnostic?.({
      code: 'RICHTEXT_HOSTED_V2_CONTROL',
      severity: 'warning',
      component: kind,
      form: definition?.name ?? name,
      field: field.name,
      message: `The hosted form renders ${field.label} with MscrmControls.RichTextEditorV2.RichTextEditorControlV2 from /_pcfwebresource; Mirage renders its local rich text editor in its place.`,
    });
  // A column placed on the form more than once renders only its first cell (see layout below).
  const byName = new Map();
  for (const field of fields) if (!byName.has(field.name)) byName.set(field.name, field);
  if (richTextCompatibility) {
    managedControls = { ...managedControls };
    for (const field of fields) if (field.richText?.name) delete managedControls[field.richText.name];
  }
  // Native "reference entity" query parameters prefill the referencing lookup.
  const reference = referenceParameters(params, mode);
  // Set Entity Reference metadata: the referenced record named by the query parameter fills the
  // target lookup of an insert form (lib/form-service.mjs relates it again on save). A multistep
  // step keeps its configured mode for this: an insert start step revisited after the session saved
  // its record (Previous) still shows the reference read-only form.
  const entityReference = await resolveEntityReference({
    componentMetadata,
    mode: kind === 'webform' ? Number(schema.mode ?? definition?.mode ?? FORM_MODE.insert) : mode,
    params,
    store,
    readProvider,
    identity,
  });
  // A posted value wins over a new record's defaults and prepopulated values.
  const value = (field) =>
    mode === FORM_MODE.insert && Object.hasOwn(postback?.values ?? {}, field.name)
      ? record[field.name]
      : resolveFormFieldValue(field, { record, mode, entityReference, reference, mapping, fields, kind });
  // Every stock number box of a Basic Form or multistep form step (insert, edit and read-only forms, modal and
  // page-control forms) shows and parses the page culture's format, and its validators speak the page language. A
  // field whose code component mounts (pcfFields, filled when its cell renders) posts JSON instead; an exported
  // desktop control that does not mount leaves the stock box. Mirage's JSON transport keeps its invariant markup and
  // comma-aware manifest. en-US and de-DE are captured; another page culture is localized only with
  // observed.nativeNumberCultures: locale-data (lib/native-postback.mjs localizedNumberCulture).
  const nativeNumberForm = ['entityform', 'webform'].includes(kind) && transport === 'postback';
  const localizedNumberBoxes = nativeNumberForm && localizedNumberCulture(languageCode, observedSite);
  if (
    nativeNumberForm &&
    !localizedNumberBoxes &&
    fields.some((field) => ['integer', 'decimal', 'double', 'money'].includes(field.control))
  )
    options.diagnostic?.({
      code: 'FORM_NUMBER_CULTURE_UNCAPTURED',
      severity: 'warning',
      component: kind,
      form: definition?.name ?? name,
      language: languageCode,
      message: `Native number boxes of the ${languageCode} page culture are not captured: they show and accept invariant numbers. observed.nativeNumberCultures: locale-data formats and parses them with the culture's marks from the locale data.`,
    });
  const numberCopyLocale = (field) =>
    localizedNumberBoxes &&
    !field.hidden &&
    !pcfFields.has(field.name) &&
    ['integer', 'decimal', 'double', 'money'].includes(field.control)
      ? languageCode
      : undefined;
  // Whole numbers keep their digits as typed (no captured grouping), so only fractional boxes take the culture format.
  const numberBoxLocale = (field) =>
    field.control !== 'integer' && numberBoxPrecision(field) !== null ? numberCopyLocale(field) : undefined;
  // The page culture of every localized number field, including fields of auto-generated step tabs this request does
  // not render: their values travel in __VIEWSTATE and are parsed and validated with the final tab's postback. An
  // unrendered field whose portal-enabled code component may mount keeps its hidden-input decoding.
  const numberLocales = () =>
    Object.fromEntries(
      fields
        .filter(
          (field) =>
            !field.ownerHidden &&
            !field.readOnly &&
            numberCopyLocale(field) &&
            (renderedFields.has(field.name) || !(field.controlStyle === 756150001 && field.codeComponent)),
        )
        .map((field) => [
          field.name,
          { ...(numberBoxLocale(field) ? { parse: numberBoxLocale(field) } : {}), messages: numberCopyLocale(field) },
        ]),
    );
  // Lookup choices for dropdown lookups and bindings for every lookup.
  for (const field of fields.filter((candidate) => candidate.control === 'lookup')) {
    const targets = field.lookupTargets ?? [
      ...new Set(
        Object.values(mapping.relationships ?? {})
          .filter((relation) => relation.many === false && relation.from === field.name)
          .map((relation) => relation.entity),
      ),
    ];
    field.targets = targets;
    field.bindings = {};
    field.choices = [];
    // Read-only lookups display the form record's own value; they neither
    // bind nor query target tables the persona may not read.
    if (field.readOnly) continue;
    for (const entity of targets) {
      const relationship = Object.entries(mapping.relationships ?? {}).find(
        ([, relation]) => relation.many === false && relation.from === field.name && relation.entity === entity,
      );
      if (relationship)
        field.bindings[entity] = { navigation: relationship[0], entitySet: store.resolveMapping(entity).entitySet };
    }
    if (field.lookupStyle === 'dropdown' && !field.hidden)
      for (const entity of targets) {
        const targetMapping = store.resolveMapping(entity);
        // Without a DefaultViewId the choices come from the target's default lookup view (querytype 64;
        // its active-records filter leaves deactivated rows out of the dropdown).
        const view = formLookupView(field, entity, metadata);
        const labelColumn = view?.fields?.[0]?.name;
        const labelField = metadata?.entities?.[entity]?.fields?.[labelColumn] ?? targetMapping.fields?.[labelColumn];
        const labelLcid = formLanguage.lcid ?? formLanguage.defaultLcid;
        const withheld =
          mode === FORM_MODE.insert && view?.fetchXml
            ? dropdownLookupWithheld(view.fetchXml, { store, identity, target: entity, table: mapping.logicalName })
            : null;
        if (withheld) {
          options.diagnostic?.({
            code: 'LOOKUP_CHOICES_DENIED',
            severity: 'warning',
            component: kind,
            form: definition?.name ?? name,
            field: field.name,
            entity,
            message: `Dropdown lookup '${field.name}' renders without choices, as on a hosted site: its view has an inner join to ${withheld}, which the current identity reads in a scope only, and the identity has neither Append on ${entity} nor Append To on ${mapping.logicalName}.`,
          });
          continue;
        }
        let rows;
        try {
          rows = view?.fetchXml
            ? await readLookupView(contextualViewFetchXml(view.fetchXml, context), readProvider, identity, {
                name: metadata?.views?.find(({ id }) => id === view.id)?.name ?? view.id,
                diagnostic: options.diagnostic,
              })
            : (await readProvider.query(entity, { $top: 5000 }, identity)).value;
        } catch (error) {
          if (Number(error?.status ?? error?.statusCode) !== 403) throw error;
          // The platform renders the dropdown without choices for a table the user cannot read.
          rows = [];
          options.diagnostic?.({
            code: 'LOOKUP_CHOICES_DENIED',
            severity: 'warning',
            component: kind,
            form: definition?.name ?? name,
            field: field.name,
            entity,
            message: `Dropdown lookup '${field.name}' renders without choices: the current identity cannot read table ${entity} (${error.message}).`,
          });
        }
        for (const row of rows)
          field.choices.push({
            id: canonicalId(row[targetMapping.idColumn]),
            entity,
            label:
              choiceRowLabel(row[labelColumn], labelField, options.globalChoices, labelLcid) ??
              row[targetMapping.nameColumn ?? 'name'] ??
              row.name ??
              row[targetMapping.idColumn],
          });
      }
  }
  const validators = [];
  const nameAttr = (field, suffix = '') => attr(`${ids.names}${field.name}${suffix}`);
  // The fields of a survey control group (adx_groupname with the same control style), in layout order.
  let layoutFields = null;
  const surveyGroup = (field) => {
    if (layoutFields == null)
      layoutFields = formCells(schema)
        .map((cell) => byName.get(cell.name))
        .filter(Boolean);
    return layoutFields.filter(
      (other) => field.groupName && other.groupName === field.groupName && other.controlStyle === field.controlStyle,
    );
  };
  const optionsFor = (field) => {
    const options = [...(field.options ?? [])];
    // adx_randomizeoptionsetvalues: native shuffles the options on each render.
    if (field.randomize)
      for (let index = options.length - 1; index > 0; index--) {
        const swap = Math.floor(Math.random() * (index + 1)); // NOSONAR: pseudo-random value for simulation, not a secret
        [options[index], options[swap]] = [options[swap], options[index]];
      }
    return options;
  };
  const currencySymbol = async (currency) => {
    const currencyId = canonicalId(scalarValue(currency));
    if (!currencyId) return '';
    try {
      return (await readProvider.get('transactioncurrency', currencyId, identity))?.currencysymbol ?? '';
    } catch {
      return '';
    }
  };
  // Only a signed-in contact was seen to be shown the name of a lookup's row that they may not read.
  const withholdsName = (logical, id) => {
    // Another source, a live portal for example, gave the record as this visitor and decided on the name itself.
    if (!isAnonymous(identity ?? {}) || (readProvider !== store && readProvider.sendsFormReadMessages !== true))
      return false;
    if (!logical || !id) return true;
    const idColumn = lookupIdColumn(store, logical);
    if (!idColumn) return true;
    const row = store.tableRows(logical).find((entry) => canonicalId(entry[idColumn]) === id);
    return !row || !store.rows(logical, identity ?? {}, [row]).length;
  };
  /* NOSONAR: shared state requires one pass. */ const nativeInput = async (field, cell) => {
    const current = value(field);
    const scalar = scalarValue(current);
    const disabled = field.readOnly;
    // CrmEntityFormView.MakeControlsReadonly: a read-only form adds readonly="readonly" to every
    // web control and disables list controls, which ASP.NET renders with the aspNetDisabled
    // class. Field-level read-only generally keeps its own markup (class "readonly", aria-disabled).
    const fieldLevel = field.fieldReadOnly ?? field.readOnly;
    const formLevel = readOnly && !fieldLevel;
    const formReadonly = readOnly ? ' readonly="readonly"' : '';
    const emptyOption = (selected) =>
      `<option${selected ? ' selected="selected"' : ''} value=""${restoredPostback ? '' : ' label="Select" aria-label="Select"'}></option>`;
    const css = field.cssClass ? ` ${attr(field.cssClass)}` : ' ';
    const required = field.required && !disabled ? ' aria-required="true"' : '';
    switch (field.control) {
      case 'lookup': {
        const idValue = canonicalId(scalar);
        let logical = current?.logical_name ?? (idValue && field.targets?.length === 1 ? field.targets[0] : '');
        const name = current?.name && !withholdsName(logical, idValue) ? current.name : '';
        if (field.hidden)
          return `<input name="${nameAttr(field)}" type="hidden" id="${attr(field.id)}"${valueAttr(idValue)}><input name="${nameAttr(field, '_name')}" type="hidden" id="${attr(field.id)}_name"${valueAttr(name)}><input name="${nameAttr(field, '_entityname')}" type="hidden" id="${attr(field.id)}_entityname"${valueAttr(logical)}>`;
        if (field.lookupStyle === 'dropdown' && formLevel && idValue) {
          // A read-only form renders the disabled list with the current record only, plus the
          // ASP.NET value and selected-index fields.
          const item = bs.v5 ? ' class="dropdown-item"' : '';
          return `<select name="${nameAttr(field)}" id="${attr(field.id)}" disabled="disabled" class="aspNetDisabled lookup form-control readonly" onchange="setIsDirty(this.id);" aria-disabled="true"${formReadonly}><option selected="selected" value="${attr(idValue)}"${item}>${escape(name)}</option></select><input name="${nameAttr(field, '_entityname')}" type="hidden" id="${attr(field.id)}_entityname"${valueAttr(logical || (field.targets?.length === 1 ? field.targets[0] : ''))}><input type="hidden" name="${nameAttr(field, '_Value')}" id="${attr(field.id)}_Value" value="${attr(idValue)}"><input type="hidden" name="${nameAttr(field, '_SelectedIndex')}" id="${attr(field.id)}_SelectedIndex" value="0">`;
        }
        if (field.lookupStyle === 'dropdown') {
          const choices =
            field.choices.some((choice) => choice.id === idValue) || !idValue
              ? field.choices
              : [{ id: idValue, entity: logical, label: name }, ...field.choices];
          const polymorphic = field.targets?.length > 1;
          const onChange = polymorphic
            ? "document.getElementById(this.id + '_entityname').value=this.selectedOptions[0]?.dataset.entity || '';setIsDirty(this.id);"
            : 'setIsDirty(this.id);';
          // Bootstrap 5 marks every dropdown lookup option as a dropdown item.
          const item = bs.v5 ? ' class="dropdown-item"' : '';
          return `<select name="${nameAttr(field)}" id="${attr(field.id)}" class="lookup form-control${css}" onchange="${attr(onChange)}"${field.required ? ' required=""' : ''}${disabled ? ' disabled="disabled" aria-disabled="true"' : ''}${formReadonly}><option${item} value="" label="Select" aria-label="Select"></option>${choices.map((choice) => '<option value="' + attr(choice.id) + '"' + item + (polymorphic ? ' data-entity="' + attr(choice.entity) + '"' : '') + (choice.id === idValue ? ' selected="selected"' : '') + '>' + escape(choice.label) + '</option>').join('')}</select><input name="${nameAttr(field, '_entityname')}" type="hidden" id="${attr(field.id)}_entityname"${valueAttr(logical || (field.targets?.length === 1 ? field.targets[0] : ''))}>`;
        }
        if (disabled) {
          const locked = field.ownerLocked && field.required;
          // A stock lookup displayed by an inline Bootstrap 3 edit form keeps its readonly
          // attribute and omits the field-level class when the FormXml disables its control.
          const displayOnly =
            !bs.v5 &&
            kind === 'entityform' &&
            !pageControl &&
            !modal &&
            mode === FORM_MODE.edit &&
            field.formCellReadOnly;
          // A read-only form (MakeControlsReadonly) adds only the attribute on Bootstrap 3 and 5 alike, also for a
          // control its FormXml disables; the class marks field-level read-only in other modes.
          const readonlyClass = readOnly || field.ownerLocked || displayOnly ? '' : ' readonly';
          return `<div><input name="${nameAttr(field, '_name')}" type="text"${valueAttr(name)} id="${attr(field.id)}_name"${field.tooltip ? ' title="' + attr(field.tooltip) + '"' : ''} class="text form-control lookup form-control${css}${readonlyClass}" readonly="${readOnly ? 'readonly' : ''}" aria-readonly="true" aria-labelledby="${locked ? '' : attr(field.id) + '_label'}" aria-label="${attr(locked ? field.requiredMessage || field.label + ' is a required field.' : field.label)}" tabindex="0"><input name="${nameAttr(field)}" type="hidden" id="${attr(field.id)}"${locked ? ' aria-required="true" aria-invalid="true"' : ''}${valueAttr(idValue)}><input name="${nameAttr(field, '_entityname')}" type="hidden" id="${attr(field.id)}_entityname"${valueAttr(logical)}></div>`;
        }
        const createForm = field.createFormId
          ? portal.forms?.find((form) => canonicalId(form.id) === field.createFormId)
          : undefined;
        const lookupBase = {
          kind: 'lookup',
          views: [],
          settings: {},
          pageSize: Number(portal.settings?.['Portal/Lookup/Modal/Grid/PageSize']) || 10,
          search: {
            enabled: true,
            placeholder: 'Search',
            tooltip: 'To search on partial text, use the asterisk (*) wildcard character. ',
          },
        };
        const layouts = buildNativeLookupLayouts(field, lookupBase, {
          portal,
          schemas,
          metadata,
          store,
          kind,
          definition,
          schema,
          identity,
          websiteId,
          formLanguage,
          bs,
          disableSorting: observedSite?.gridDisableSorting,
          createForm,
          modal,
        });
        const insertEnabled = (layout) => layout?.Configuration?.InsertActionLink?.Enabled === true;
        const showCreate = layouts.some(insertEnabled);
        // Bootstrap 5 drops the input-group-btn wrapper, the search-count announcer and the
        // hidden message styles, and nests the grid's error dialog; Bootstrap 3 keeps its markup.
        const buttons = `<button type="button" class="btn btn-default clearlookupfield" title="${attr(field.label)} Clear lookup field" aria-label="${attr(field.label)} Clear lookup field"><span class="${bs.srOnly}">Clear lookup field</span><span class="fa fa-times" aria-hidden="true"></span></button><button type="button" class="btn btn-default launchentitylookup" ${bs.toggle}="tooltip" title="${attr(field.label)} Launch lookup modal" aria-label="${attr(field.label)} Launch lookup modal"><span class="${bs.srOnly}">Launch lookup modal</span><span class="fa fa-search" aria-hidden="true"></span></button>`;
        const authenticated = Boolean(identity?.contactId ?? identity?.id);
        const gridAttributes = bs.v5
          ? `data-mobile-view-enabled="false" data-select-mode="Single" data-selected-view="${attr(layouts[0]?.Configuration?.Id ?? '')}" data-toggle-filter-text="Toggle filter" data-user-isauthenticated="${authenticated}" data-user-parent-account-name="${attr(identity?.parentcustomerid?.name ?? '')}"`
          : `data-mobile-view-enabled="true" data-select-mode="Single" data-selected-view="${attr(layouts[0]?.Id ?? '')}" data-toggle-filter-text="Toggle filter" data-user-isauthenticated="${authenticated}"`;
        const gridChildren = bs.v5
          ? `<div class="view-grid"></div>${gridMessages(bs)}${PAGINATION}${gridErrorModal(bs)}`
          : `<div role="alert" aria-live="assertive" aria-atomic="true" aria-relevant="additions text" id="SearchCountText${attr(field.id)}" class="sr-only"></div><div class="view-grid"></div>${LOOKUP_GRID_MESSAGES}${PAGINATION}`;
        // A required lookup is labelled by its required-field message and its value field is marked
        // invalid, empty or not.
        const referenced = Boolean(field.required);
        // A referenced lookup posts no entity name.
        if (entityReference?.field === field.name) logical = '';
        return `<div class="input-group"${bs.v5 ? '' : ' role="none"'}><input name="${nameAttr(field, '_name')}" type="text"${valueAttr(name)} id="${attr(field.id)}_name"${field.tooltip ? ' title="' + attr(field.tooltip) + '"' : ''} class="text form-control lookup form-control${css}" readonly="" aria-readonly="true" aria-labelledby="${referenced ? '' : attr(field.id) + '_label'}" aria-label="${attr(referenced ? field.requiredMessage || field.label + ' is a required field.' : field.label)}"><input name="${nameAttr(field)}" type="hidden" id="${attr(field.id)}"${valueAttr(idValue)}${required}${referenced ? ' aria-invalid="true"' : ''}><input name="${nameAttr(field, '_entityname')}" type="hidden" id="${attr(field.id)}_entityname"${valueAttr(logical)}>${bs.v5 ? buttons : '<div class="input-group-btn">' + buttons + '</div>'}</div><div id="${attr(field.id)}_lookupmodal" class="lookup-modal"><div class="entity-lookup" data-languagecode="1033" data-lookup-datafieldname="${attr(field.id)}" data-lookup-reference_entityformid="${attr(createForm ? field.createFormId : '')}" data-url="/_services/entity-lookup-grid-data.json/${websiteId}">${nativeModal(
          {
            bs,
            headingLabel: bs.v5,
            className: 'modal-lookup',
            title: 'Lookup records',
            label: 'Lookup records Dialog',
            size: 'modal-lg',
            body: lookupModalBody(bs, websiteId, gridAttributes, layouts, gridChildren, field.lookupRelatedFilter),
            footer: lookupModalFooter(showCreate, insertEnabled(layouts[0]), bs),
          },
        )}${showCreate ? nativeModal({ bs, className: 'modal-form modal-form-insert modal-lookup-create-form', title: "<span class='fa fa-pencil-square-o' aria-hidden='true'></span> Create", body: formModalBody('/_portal/modal-form-template-path/' + websiteId), size: 'modal-lg', label: 'Create' }) : ''}</div></div>`;
      }
      case 'boolean': {
        // A posted-back check box carries the browser's "on" (the postback values overlay the record).
        const bool = scalar === true || scalar === 1 || /^(true|1|on)$/i.test(String(scalar ?? ''));
        const options = field.options?.length
          ? field.options
          : [
              { value: 0, label: 'No' },
              { value: 1, label: 'Yes' },
            ];
        const label = (bit) => options.find((option) => Number(option.value) === bit)?.label ?? (bit ? 'Yes' : 'No');
        const classId = canonicalId(field.controlClassId);
        // Multiple choice (adx_controlstyle 100000007): a check box of the group; the group's first
        // box carries the group validator.
        if (field.controlStyle === 100000007) {
          const group = attr(field.groupName);
          const first = surveyGroup(field)[0]?.name === field.name;
          return `<span class="${formLevel ? 'aspNetDisabled ' : ''}checkbox checkbox${css} ${group}"${formReadonly}><input id="${attr(field.id)}" type="checkbox" name="${nameAttr(field)}"${bool ? ' checked="checked"' : ''} onclick="setIsDirty(this.id);"${disabled ? ' disabled="disabled"' : ''}></span>${multipleChoiceValidator(first, group)}`;
        }
        if (classId === DROPDOWN_CLASS) {
          const blank = field.ignoreDefault && scalar == null;
          let disabledAttribute;
          if (fieldLevel) disabledAttribute = ' disabled="disabled" aria-disabled="true"';
          else if (formLevel) disabledAttribute = ' disabled="disabled"';
          else disabledAttribute = '';
          return `<select name="${nameAttr(field)}" id="${attr(field.id)}" class="${readOnly ? 'aspNetDisabled ' : ''}form-control boolean-dropdown${css}" onchange="setIsDirty(this.id);"${disabledAttribute}${formReadonly}>${booleanBlankOption(field.ignoreDefault, blank)}<option${!blank && !bool ? ' selected="selected"' : ''} value="0">${escape(label(0))}</option><option${!blank && bool ? ' selected="selected"' : ''} value="1">${escape(label(1))}</option></select>`;
        }
        // A read-only form disables the ASP.NET list and box controls: aspNetDisabled wrappers.
        if (classId === RADIO_CLASS)
          return `<span id="${attr(field.id)}" class="${formLevel ? 'aspNetDisabled ' : ''}boolean-radio${css}" onchange="setIsDirty(this.id);"${field.required ? ' data-required="true" aria-invalid="true"' : ''}${formLevel ? ' disabled="disabled"' : ''}${formReadonly}>${[
            0, 1,
          ]
            .map((bit) => {
              const radio = `<input id="${attr(field.id)}_${bit}" type="radio" name="${nameAttr(field)}" value="${bit}"${scalar != null && !field.ignoreDefault && bool === Boolean(bit) ? ' checked="checked"' : ''}${disabled ? ' disabled="disabled"' : ''}><label for="${attr(field.id)}_${bit}"><span class='${bs.srOnly}'>${escape(field.label)} </span>${escape(label(bit))}</label>`;
              return formLevel ? `<span class="aspNetDisabled">${radio}</span>` : radio;
            })
            .join('')}</span>`;
        return `<span class="${formLevel ? 'aspNetDisabled ' : ''}checkbox${css}"${formReadonly}><input id="${attr(field.id)}" type="checkbox" name="${nameAttr(field)}"${bs.v5 ? ' aria-label="' + attr(field.label) + '"' : ''}${bool ? ' checked="checked"' : ''} onclick="setIsDirty(this.id);"${disabled ? ' disabled="disabled"' : ''}></span>`;
      }
      case 'picklist': {
        const options = optionsFor(field);
        const selected = scalar == null || scalar === '' ? null : Number(scalar);
        // Matrix (adx_controlstyle 100000006): one table row of labelled radio buttons, labels on
        // top, the options in reverse order.
        if (field.controlStyle === 100000006)
          return `<table id="${attr(field.id)}" class="picklist horizontal labels-top${css}" role="presentation" onchange="setIsDirty(this.id);"><tr>${[
            ...options,
          ]
            .reverse()
            .map(
              (option, index) =>
                `<td><label for="${attr(field.id)}_${index}"><span class='${bs.srOnly}'>${escape(field.label)} </span>${escape(option.label ?? option.value)}</label><input id="${attr(field.id)}_${index}" type="radio" name="${nameAttr(field)}" value="${attr(option.value)}"${Number(option.value) === selected ? ' checked="checked"' : ''}${disabled ? ' disabled="disabled"' : ''}></td>`,
            )
            .join('')}</tr></table>`;
        // A read-only form disables the radio list: the list and each option carry aspNetDisabled
        // (ASP.NET disabled RadioButtonList).
        if ((field.controlStyle === 100000000 || field.controlStyle === 100000001) && formLevel)
          return `<span id="${attr(field.id)}" disabled="disabled" class="aspNetDisabled picklist ${field.controlStyle === 100000000 ? 'vertical' : 'horizontal'}${css}" role="presentation" onchange="setIsDirty(this.id);"${formReadonly}>${options.map((option, index) => '<span class="aspNetDisabled"><input id="' + attr(field.id) + '_' + index + '" type="radio" name="' + nameAttr(field) + '" value="' + attr(option.value) + '"' + (Number(option.value) === selected ? ' checked="checked"' : '') + ' disabled="disabled"><label for="' + attr(field.id) + '_' + index + '"><span class=\'' + bs.srOnly + "'>" + escape(field.label) + ' </span>' + escape(option.label ?? option.value) + '</label></span>').join(field.controlStyle === 100000000 ? '<br>' : '')}</span>`;
        if (field.controlStyle === 100000000 || field.controlStyle === 100000001)
          return `<span id="${attr(field.id)}" class="picklist ${field.controlStyle === 100000000 ? 'vertical' : 'horizontal'}${css}" role="presentation" onchange="setIsDirty(this.id);"${field.required ? ' data-required="true" aria-invalid="false" title="Please select an item in this list"' : ''}>${options.map((option, index) => '<input id="' + attr(field.id) + '_' + index + '" type="radio" name="' + nameAttr(field) + '" value="' + attr(option.value) + '"' + (Number(option.value) === selected ? ' checked="checked"' : '') + (disabled ? ' disabled="disabled"' : '') + '><label for="' + attr(field.id) + '_' + index + '"><span class=\'' + bs.srOnly + "'>" + escape(field.label) + ' </span>' + escape(option.label ?? option.value) + '</label>').join(field.controlStyle === 100000000 ? '<br>' : '')}</span>`;
        // PicklistControlTemplate: every option follows an empty "Select" option; a required
        // dropdown carries required="" (the platform app bundle removes it on load).
        const picklistOptions = `${emptyOption(selected == null)}${options.map((option) => '<option' + (Number(option.value) === selected ? ' selected="selected"' : '') + ' value="' + attr(option.value) + '">' + escape(option.label ?? option.value) + '</option>').join('')}`;
        // Bootstrap 5 option sets are form-select boxes.
        const selectClass = bs.v5 ? 'form-control form-select picklist' : 'form-control picklist';
        if (fieldLevel)
          return `<select name="${nameAttr(field)}" id="${attr(field.id)}" class="${readOnly ? 'aspNetDisabled ' : ''}readonly ${selectClass}${css}" onchange="setIsDirty(this.id);" disabled="disabled" aria-disabled="true"${formReadonly}>${picklistOptions}</select><input type="hidden" name="${nameAttr(field, '_Value')}" id="${attr(field.id)}_Value" value="${attr(selected ?? '')}">`;
        if (formLevel)
          return `<select name="${nameAttr(field)}" id="${attr(field.id)}" class="aspNetDisabled ${selectClass}${css}" onchange="setIsDirty(this.id);" disabled="disabled"${formReadonly}>${picklistOptions}</select>`;
        return `<select name="${nameAttr(field)}" id="${attr(field.id)}" class="${selectClass}${css}" onchange="setIsDirty(this.id);"${requiredPicklistAttributes(field, bs)}>${picklistOptions}</select>`;
      }
      case 'state':
      case 'status': {
        const option =
          scalar == null || scalar === ''
            ? null
            : (field.options ?? []).find((candidate) => Number(candidate.value) === Number(scalar));
        // The state and status spans carry their values in hidden EntityState/EntityStatus inputs.
        const hiddenValue = stateHiddenValue(bs.v5, field, nameAttr, attr, valueAttr, scalar);
        return `<span id="${attr(field.id)}" class="${field.control}${css}">${escape(current?.label ?? option?.label ?? scalar ?? '')}</span>${hiddenValue}`;
      }
      case 'multiselect':
        return multiSelectControl(field, {
          current,
          options: optionsFor(field),
          off: disabled || readOnly,
          formReadonly,
          nameAttr,
          hostKey: `${field.id}:${N}`,
          lcid: formLanguage?.lcid ?? formLanguage?.defaultLcid ?? 1033,
          baseLcid: formLanguage?.defaultLcid ?? 1033,
        });
      case 'datetime': {
        // Solution columns use Format=DateAndTime while their generic input
        // type is still "date". The exported format determines the picker.
        const dateOnly = nativeDateOnly(field);
        const behavior = field.dateTimeBehavior ?? field.behavior ?? (dateOnly ? 'DateOnly' : 'UserLocal');
        const parsed = scalar ? parseDateValue(scalar) : null;
        const clockDefault =
          behavior === 'DateOnly' &&
          field.prepopulateType === 100000001 &&
          current === field.prepopulate &&
          (mode === FORM_MODE.insert || record?.[field.name] == null);
        // A form that is shown again keeps the posted text (recorded live 2026-12-23, saved or refused, insert and edit).
        const posted = postback?.values?.[field.name];
        let iso;
        if (typeof posted === 'string' && posted === scalar) iso = posted;
        else if (parsed)
          iso = new Date(parsed.ms)
            .toISOString()
            .replace(/\.\d{3}Z$/, '.0000000' + (behavior === 'UserLocal' || clockDefault ? 'Z' : ''));
        else if (scalar) iso = String(scalar);
        else iso = '';
        // crmentityformview-datetime.js: a read-only picker keeps its visible box without the
        // input group, the placeholder or the (hidden) calendar button, whose title and label
        // are the Datetimepicker_Datepicker_Label resource.
        // The server renders the bound text box alone; the platform's
        // crmentityformview-datetime.js builds the picker group, which the local date
        // controls runtime (date-controls.mjs) reproduces from the same attributes.
        return `<input name="${nameAttr(field)}" type="text"${valueAttr(iso)} id="${attr(field.id)}" class="datetime form-control${css}" data-ui="datetimepicker" data-type="${dateOnly ? 'date' : 'datetime'}" data-attribute="${attr(field.id)}" data-behavior="${attr(behavior)}"${disabled ? ' readonly="readonly"' : ''}${field.required && !disabled && bs.v5 ? ' required="" aria-invalid="true" onfocus="validateRequiredField(this.id);"' : ''}>`;
      }
      case 'richtext':
        return richTextInput(field, current, {
          portal,
          managedControls,
          nameAttr,
          emptyValue: observedSite?.richTextEmptyValue,
        });
      case 'file':
      case 'image':
        return fileColumnInput(field, {
          id,
          limit: maxBytes(field.control, store?.fieldDefinition?.(schema.entity, field.name) ?? field),
          preview:
            field.control === 'image' && scalar
              ? await imageColumnPreview(store, schema.entity, id, field.name, String(scalar))
              : null,
          entity: schema.entity,
          record,
          scalar,
          nameAttr,
          readOnly,
          origin: requestOrigin(context),
        });
      case 'textarea': {
        const text = String(scalar ?? '');
        // HTML parsing consumes the first newline immediately after a textarea's opening tag.
        const valueHtml = (/^[\r\n]/.test(text) ? '\n' : '') + escape(text);
        if (field.composite === 'address') {
          // The platform's address composite: the trigger box (its value the composed address) and
          // a hidden container with one box per address part, labelled by the platform's part
          // names, and its Done button.
          const prefix = field.name.replace(/_composite$/, '');
          const parts = [
            ['line1', 'Address line 1'],
            ['line2', 'Address line 2'],
            ['line3', 'Address line 3'],
            ['city', 'City'],
            ['stateorprovince', 'State/Province'],
            ['postalcode', 'ZIP/Postal code'],
            ['country', 'Country/Region'],
          ];
          const contentId = randomUUID();
          const readonlyAttr = disabled ? ' readonly="readonly"' : '';
          const boxes = parts
            .map(
              ([part, label]) =>
                `<input name="${nameAttr(field, '_' + part)}" type="text" id="${attr(field.id)}_${part}" class=" content  text form-control"${valueAttr(scalarValue(record?.[prefix + '_' + part]))} aria-label="${label}" onchange="setIsDirty(this.id);"${readonlyAttr}>`,
            )
            .join('');
          const hidden = bs.v5 ? 'd-none' : 'hidden';
          return `<textarea name="${nameAttr(field)}" rows="4" cols="20" id="${attr(field.id)}" class="trigger text form-control${css} addressCompositeControl${disabled ? ' readonly ' : ' '}" data-composite-control="" data-content-id="${contentId}" data-editable="${disabled ? 'False' : 'True'}" data-content-template="{${prefix}_composite_line1} {${prefix}_composite_line2} {${prefix}_composite_line3}{BREAK}{${prefix}_composite_city} {${prefix}_composite_stateorprovince} {${prefix}_composite_postalcode}{BREAK}{${prefix}_composite_country}" readonly="readonly">${valueHtml}</textarea><div id="${contentId}"${disabled ? ' hidden' : ''} class="content ${hidden} addressCompositeControlContainer">${boxes}<input id="popoverUpdateButton_${randomUUID()}" class="btn btn-primary w-100" role="button" aria-label="Done" readonly="true" value="Done"></div>`;
        }
        // MemoControlTemplate: rows = rowspan * 3 - 2; a maximum length adds the platform's
        // LimitInput/LimitPaste handlers (crmentityformview.js).
        // Bootstrap 3 Basic Forms honor an explicitly authored one-row cell.
        const layoutSpan = cell.rowspan == null ? field : cell;
        const rowspan = Number(field.rowspan) || 2;
        const rows =
          !bs.v5 &&
          kind === 'entityform' &&
          !options.referenceForm &&
          Number(layoutSpan.rowspan) === 1 &&
          !layoutSpan.rowspanDefaulted
            ? 1
            : Math.max(rowspan, 2) * 3 - 2;
        return `<textarea name="${nameAttr(field)}" rows="${rows}" cols="20"${field.maxLength ? ' maxlength="' + Number(field.maxLength) + '"' : ''} id="${attr(field.id)}" class="textarea form-control${css}${fieldLevel ? ' readonly' : ''}" onchange="setIsDirty(this.id);"${field.required && (bs.v5 || !disabled) ? ' aria-required="true" title="' + attr(field.requiredMessage || field.label + ' is a required field.') + '"' : ''} aria-label="${attr(field.label)}"${disabled ? ' readonly="readonly"' : ''}${field.maxLength ? ' onkeydown="javascript:return LimitInput(this, event);" oninput="javascript:return LimitInput(this, event);" onpaste="javascript:return LimitPaste(this, event);"' : ''}>${valueHtml}</textarea>`;
      }
      case 'integer':
      case 'decimal':
      case 'double':
      case 'money': {
        const displayed = numberBoxValue(
          scalar,
          numberBoxPrecision(field),
          numberBoxLocale(field),
          Object.hasOwn(postback?.values ?? {}, field.name),
        );
        // Whole numbers formatted as a duration or a language are option lists (blank first).
        const choices = field.control === 'integer' ? integerFormatChoices(field, portal) : null;
        if (choices) {
          const selected = scalar == null || scalar === '' ? null : String(scalar);
          // The blank choice keeps its label on postback renders too (one observed edit form drops it beside a value).
          return `<select name="${nameAttr(field)}" id="${attr(field.id)}" class="${formLevel ? 'aspNetDisabled ' : ''}integer form-control${css}${fieldLevel ? ' readonly' : ''}" onchange="setIsDirty(this.id);"${field.required && !disabled ? ' required=""' : ''}${disabled ? ' disabled="disabled"' : ''}${formReadonly}><option${selected == null ? ' selected="selected"' : ''} value=""${rebuiltPostback && selected != null ? '' : ' label=" "'}></option>${integerChoiceOptions(choices, selected)}</select>`;
        }
        // Rank order (100000004 no ties, 100000005 allow ties), stack rank (100000008) and constant
        // sum (100000003) whole-number boxes: narrow boxes classed by group.
        if (field.control === 'integer' && [100000003, 100000004, 100000005, 100000008].includes(field.controlStyle)) {
          const group = attr(field.groupName);
          const readonlyAttr = disabled ? ' readonly="readonly"' : '';
          if (field.controlStyle !== 100000003)
            return `<input name="${nameAttr(field)}" type="text"${valueAttr(displayed)} id="${attr(field.id)}" class="form-control text integer${css} ${group}" onchange="setPrecision(this.id);setIsDirty(this.id);" style="width:30px;"${readonlyAttr}>${rankTieValidator(field)}`;
          // The group's last box carries the read-only total (0 until the client sums) and its validator.
          const last = surveyGroup(field).at(-1)?.name === field.name;
          return `<input name="${nameAttr(field)}" type="text"${valueAttr(displayed)} id="${attr(field.id)}" class="text integer ${group}${css}" onchange="setIsDirty(this.id);setPrecision(this.id);updateConstantSum('${attr(jsText(field.groupName))}');" style="width:30px;"${readonlyAttr}>${constantSumMarkup(last, ids.names, group)}`;
        }
        const control = `<input name="${nameAttr(field)}" type="text"${valueAttr(displayed)} id="${attr(field.id)}" class="text ${field.control} form-control${css}${fieldLevel ? ' readonly' : ''}"${numberSeparatorAttribute(field, decimalSeparator, attr)} onchange="setIsDirty(this.id);"${disabled ? ' readonly="readonly"' : ''}${requiredInputAttribute(field, disabled)}>`;
        if (field.control !== 'money') return control;
        // A money box shows the record currency's symbol as an input-group addon; without a
        // currency it is a plain wrapper.
        // Only a money box holding a value shows the symbol (an empty amount keeps the plain wrapper).
        const symbol = displayed !== '' && displayed != null ? await currencySymbol(record?.transactioncurrencyid) : '';
        if (symbol)
          return `<div class="input-group"><span class="${bs.v5 ? 'input-group-text' : 'input-group-addon'}">${escape(symbol)}</span>${control}</div>`;
        return `<div>${control}</div>`;
      }
      default:
        if (field.hidden && field.control !== 'lookup')
          return `<input name="${nameAttr(field)}" type="hidden" id="${attr(field.id)}"${valueAttr(scalar)}>`;
        // The full name composite box: the platform's
        // composite trigger with a per-render content id; the client composes the name parts.
        if (field.composite === 'fullname')
          return `<input name="${nameAttr(field)}" type="text"${valueAttr(scalar)} id="${attr(field.id)}" class="trigger text form-control${css} fullNameCompositeControl${disabled ? ' readonly' : ''}" data-composite-control="" data-content-id="${randomUUID()}" data-editable="${disabled ? 'False' : 'True'}" data-content-template="{fullnamefirstname} {fullnamelastname}" onchange="setIsDirty(this.id);"${disabled ? ' readonly="readonly"' : ''}>`;
        {
          // String text boxes: e-mail format adds type="email" and the launchEmail handler,
          // phone format the platform placeholder, a maximum length the LengthError keypress
          // check, and a required editable box the required-field title and its label.
          const email = field.control === 'email';
          const format = String(field.format ?? '').toLowerCase();
          const phone = format === 'phone';
          // Url and ticker symbol formats are url boxes with their launch and change handlers;
          // e-mail, url and ticker boxes are underlined.
          const url = format === 'url';
          const ticker = format === 'tickersymbol';
          let type = 'text';
          if (email) type = 'email';
          else if (url || ticker) type = 'url';
          let launch = '';
          if (email) launch = 'launchEmail';
          else if (url) launch = 'launchUrl';
          else if (ticker) launch = 'launchTickerSymbolUrl';
          const change = nativeTextChange(url, ticker, field);
          // Bootstrap 5 keeps the required-field attributes of a box a read-only form disables.
          // A multistep step's text box whose description shows below it carries the description as its
          // role description (basic forms render none).
          const roleDescription =
            kind === 'webform' && field.description?.text && field.description.position === 100000001
              ? ` aria-roledescription="${attr(plainText(field.description.text))}"`
              : '';
          // A required URL box (url and ticker formats) is marked by required="" alone and a required
          // e-mail box by required="" with its title and label; other boxes by aria-required.
          // Bootstrap 5 keeps them on read-only boxes too (auto number).
          const requiredOn = field.required && (bs.v5 || !disabled);
          const requiredTitle = ` title="${attr(field.requiredMessage || field.label + ' is a required field.')}" aria-label="${attr(field.label)}"`;
          let requiredText = '';
          if (requiredOn) {
            if (type === 'url') requiredText = ' required=""';
            else if (type === 'email') requiredText = ` required=""${requiredTitle}`;
            else requiredText = ` aria-required="true"${requiredTitle}`;
          }
          return `<input name="${nameAttr(field)}" type="${type}"${valueAttr(scalar)}${field.maxLength ? ' maxlength="' + Number(field.maxLength) + '"' : ''} id="${attr(field.id)}" class="${ticker ? 'tickersymbol ' : ''}text form-control${css}${fieldLevel ? ' readonly' : ''}"${launch ? ' ondblclick="' + launch + '(this.value);"' : ''} onchange="${change}"${phone ? ' placeholder="Provide a telephone number"' : ''}${disabled ? ' readonly="readonly"' : ''}${requiredText}${roleDescription}${field.maxLength ? ' onkeypress="javascript:return LengthError(this, event);"' : ''}${launch ? ' style="text-decoration:underline;"' : ''}>`;
        }
    }
  };

  const renderedFields = new Set();
  // Field components of this form: the columns the Power Pages host refused (its summary) and the columns whose
  // hidden input a mounted component owns (both save transports decode it, lib/pcf-field-host.mjs).
  const pcfRefusals = [];
  const pcfFields = new Set();
  // One page state for the platform-library scripts of this form's field hosts (options.pcfPlatformScripts).
  const pcfPageState = options.pcfPageState ?? {};
  const platformScriptsBefore = () => options.pcfPlatformScripts?.(pcfPageState) ?? '';
  // A hidden field whose component the host would load renders no cell and no input at all, so the form posts no
  // value for it (captured).
  const pcfOmitted = new Set();
  // A mounted field without a dynamic property (a FormXml binding of an input property only) leaves its hidden input
  // empty and posts no value: the live save keeps the column (captured).
  const pcfUnposted = new Set();
  // A skip finding of a field component, once per loaded portal sources (nativeSkipUnreported).
  const reportNativeSkip = (field, skipped) => {
    if (skipped && nativeSkipUnreported(portal, [definition?.id ?? null, field.name, skipped.reason]))
      options.diagnostic?.({
        code: 'PCF_NATIVE_BINDING_UNSUPPORTED',
        form: definition?.id,
        field: field.name,
        sourceFile: field.codeComponent?.sourceFile,
        ...skipped,
      });
  };
  const omittedField = (field) => {
    if (
      !field?.hidden ||
      field.controlStyle !== 756150001 ||
      !field.codeComponent ||
      options.referenceForm ||
      !nativeFieldAdmission(field.control, field.dataverseType).admitted
    )
      return false;
    pcfOmitted.add(field.name);
    reportNativeSkip(field, nativeCodeComponentSkip(field, null, readOnly));
    return true;
  };
  const input = async (field, cell) => {
    if (byName.has(field.name)) renderedFields.add(field.name);
    const original = await nativeInput(field, cell);
    // The portal's attribute metadata explicitly enables the desktop PCF from
    // FormXml. Model-driven defaults alone do not activate a portal component.
    const skipped = nativeCodeComponentSkip(field, options.referenceForm, readOnly);
    if (field.controlStyle !== 756150001 || field.hidden || skipped) {
      reportNativeSkip(field, skipped);
      return original;
    }
    const component = field.codeComponent;
    const unsupported = (message) => {
      options.diagnostic?.({
        code: 'PCF_NATIVE_BINDING_UNSUPPORTED',
        form: definition?.id,
        field: field.name,
        sourceFile: component?.sourceFile,
        message,
      });
      return `<div role="alert" data-mirage-component="codecomponent">${escape(message)}</div>${original}`;
    };
    if (!component) {
      // On a rich text column the style enables the platform's own editor (RICHTEXT_HOSTED_V2_CONTROL), no finding here.
      if (!field.richText)
        options.diagnostic?.({
          code: 'PCF_NATIVE_BINDING_UNSUPPORTED',
          form: definition?.id,
          field: field.name,
          message: `Code component metadata for ${field.label} has no exported desktop FormXml binding; the native control is rendered.`,
        });
      return original;
    }
    // The host refuses a column type it does not support before loading the component: the native control stays
    // and the form's summary names the column (captured).
    const admission = nativeFieldAdmission(field.control, field.dataverseType);
    if (!admission.admitted) {
      const message = nativeFieldRefusal(admission.typeCode ?? 'Unknown', field.label, field.name);
      pcfRefusals.push({ message, link: true });
      options.diagnostic?.({
        code: 'PCF_NATIVE_BINDING_UNSUPPORTED',
        reason: 'PCF_NATIVE_TYPE_UNSUPPORTED',
        form: definition?.id,
        field: field.name,
        sourceFile: component.sourceFile,
        message,
      });
      return original;
    }
    if (!options.codeComponent)
      return unsupported(`The enabled code component for ${field.label} requires its solution control sources.`);
    if (!component.boundAttributes.includes(field.name))
      return unsupported(`Code component ${component.name} must bind to its native form field ${field.name}.`);
    const bindings = nativeCodeComponentBindings(field, component);
    if (bindings.error) return unsupported(bindings.error);
    const { args, properties, propertyTypes, ignored } = bindings;
    if (ignored.length)
      options.diagnostic?.({
        code: 'PCF_NATIVE_BINDING_UNSUPPORTED',
        severity: 'warning',
        reason: 'PCF_NATIVE_OTHER_COLUMN_BINDING',
        form: definition?.id,
        field: field.name,
        sourceFile: component.sourceFile,
        message: nativeOtherColumnBindingMessage(component, field, ignored),
      });
    // The field label and the form record (mode.label and mode.contextInfo for the component). The record name is
    // the saved value, and only when this form shows the name column readably to the visitor.
    const recordName = id ? nativeRecordName(readRecord, mapping, fields, tableFields) : null;
    let mounted = null,
      statics = {},
      refusal = null;
    const host = await options.codeComponent({
      name: component.name,
      args,
      nativeBinding: {
        id: field.id,
        control: field.control,
        properties,
        propertyTypes,
        ...nativeBindingColumnFacts(field, tableFields),
        context: {
          label: field.label,
          entityId: id ? canonicalId(id) : null,
          entityTypeName: schema.entity,
          entityRecordName: recordName,
        },
      },
      // The saved PCF control state is scoped to this form (and step), not only to the field id.
      stateScope: { form: definition?.id ?? name, step: schema?.stepId ?? null },
      // The binding the component mounts with: its dynamic property is the one the hidden input carries.
      onNativeBinding: (binding, converted) => {
        mounted = binding;
        statics = converted;
      },
      onNativeRefused: (detail) => {
        refusal = detail;
      },
    });
    // A static value the host cannot convert refuses the control like the platform: the native control and an
    // "unknown problem" summary entry (captured).
    if (refusal?.reason === 'PCF_NATIVE_STATIC_UNCONVERTIBLE') {
      pcfRefusals.push({ message: nativeFieldUnknownProblem(field.label, field.name), link: false });
      return original;
    }
    // A local refusal (sources, feature declarations, bindings) keeps the native control under its alert.
    if (!mounted || !host.startsWith(`<script src="${PCF_HOST_SCRIPT}"></script>`)) return `${host}${original}`;
    const dynamic = mounted.properties[0] ?? null;
    pcfFields.add(field.name);
    if (!dynamic) pcfUnposted.add(field.name);
    return nativeFieldComponentMarkup({
      field,
      component,
      host,
      nameAttribute: nameAttr(field),
      current: value(field),
      disabled: readOnly || field.readOnly === true || ['status', 'state'].includes(field.control),
      readOnlyForm: readOnly,
      dynamic,
      statics,
      // The platform library scripts (React, ReactDOM, Fluent UI) the page loads once before the first field host's
      // bundle, where the platform loads it: a hook for the integration of the platform-library loader; '' until then.
      platformScripts: platformScriptsBefore(),
    });
  };

  // Subgrids, quick views and notes cells.
  const extraControls = new Map();
  // A create-mode form with a Document Locations subgrid shows the platform's unknown-failure alert (F7 insert-s0).
  let documentsFailure = '';
  const subgridLabel = (label) =>
    options.config?.observed?.subgridLabelMarkup === 'encoded' ? escape(label) : renderFormLabel(label);
  const subgridLabelMarkup = (cell, label) => {
    if (cell.showLabel === false) return '';
    return `<label for="${attr(cell.id)}" class="field-label"${readOnly ? ' readonly="readonly"' : ''}>${subgridLabel(label)}</label>`;
  };
  const subgridReferenceAttributes = (unbound, cell, model) => {
    if (unbound) return '';
    return ` data-ref-entity="${attr(schema.entity)}" data-ref-id="${attr(canonicalId(id))}" data-ref-rel="${attr(model.relationship.schemaName ?? cell.relationship)}"`;
  };
  // A dataset code component subgrid's grid element names its parent also in insert mode (the zero GUID) and the
  // referenced role of a self-referential relationship (captured, paqvilo-developer hosted-f2 summary-F2 "PCF subgrid
  // chain": s0a, s0b, s0c pcfchain.json, pcf1 and pcf2 pcfvariants.json).
  const pcfSubgridReferenceAttributes = (unbound, cell, model) => {
    if (unbound) return '';
    const role = canonicalId(cell.entity) === canonicalId(schema.entity) ? ' data-ref-rel-role="Referenced"' : '';
    return ` data-ref-entity="${attr(schema.entity)}" data-ref-id="${attr(id ? canonicalId(id) : '00000000-0000-0000-0000-000000000000')}" data-ref-rel="${attr(model.relationship.schemaName ?? cell.relationship)}"${role}`;
  };
  const pcfSubgridCells = new Set();
  const subgridParentAccount = () => {
    if (!bs.v5) return '';
    return ` data-user-parent-account-name="${attr(identity?.parentcustomerid?.name ?? '')}"`;
  };
  const cells = formCells(schema);
  for (const cell of cells.filter((candidate) =>
    ['quickform', 'subgrid', 'notes', 'webresource'].includes(candidate.type),
  )) {
    if (
      cell.type === 'webresource' &&
      HTML_WEB_RESOURCE.test(String(cell.url ?? '')) &&
      truthy(fieldOf(componentMetadata, 'renderwebresourcesinline'))
    ) {
      // Inline rendering embeds an HTML web resource's body content in the cell instead of the frame,
      // inside a literal element named by the cell that its label points at.
      const name = String(cell.url ?? '').replace(/^\/+/, '');
      let source = null;
      if (!name.includes('..'))
        for (const root of metadata?.roots ?? []) {
          source = await fs.readFile(`${root}/WebResources/${name}`, 'utf8').catch(() => null);
          if (source != null) break;
        }
      const body = source == null ? '' : (/<body\b[^>]*>([\s\S]*)<\/body>/i.exec(source)?.[1] ?? source);
      const label = formCellLabelMarkup(cell, readOnly);
      extraControls.set(
        cell.id,
        `<div class="${bs.info}">${label}</div><div class="control"><literal id="${attr(cell.id)}">${body}</literal></div>`,
      );
      continue;
    }
    if (cell.type === 'webresource') {
      // WebResourceControl: an iframe on /_webresource/{name}, labelled by the cell.
      const label = formCellLabelMarkup(cell, readOnly);
      extraControls.set(
        cell.id,
        `<div class="${bs.info}">${label}</div><div class="control"><iframe id="${attr(cell.id)}" src="/_webresource/${attr(String(cell.url ?? '').replace(/^\/+/, ''))}" width="100%" height="100%" frameborder="${cell.border ? 1 : 0}" scrolling="${attr(cell.scrolling ?? 'auto')}"></iframe></div>`,
      );
      continue;
    }
    if (cell.type === 'quickform') {
      if (!cell.schema) {
        extraControls.set(
          cell.id,
          `<div class="control"><div role="alert">Quick form ${escape(cell.id)} is absent in the selected solution sources.</div></div>`,
        );
        continue;
      }
      const lookup = record?.[cell.lookup];
      const relatedId = canonicalId(scalarValue(lookup));
      const target = store.resolveMapping(cell.entity);
      const path = `/_portal/quickform-template-path/${websiteId}`;
      const formName = cell.schema.formName ?? cell.schema.title ?? cell.label ?? cell.id;
      let src = 'about:blank';
      if (relatedId) {
        src =
          path +
          `?entityid=${encodeURIComponent(relatedId)}&entityname=${encodeURIComponent(cell.entity)}&entityprimarykeyname=${encodeURIComponent(target.idColumn)}&formname=${encodeURIComponent(formName)}&controlid=${encodeURIComponent(cell.id)}`;
        if (bs.v5) src += '&isprofilepage=false&lang=' + encodeURIComponent(languageCode);
      }
      // The Bootstrap 5 quick view cell is labelled and its frame carries only the platform's data attributes.
      extraControls.set(cell.id, quickFormMarkup(cell, bs, readOnly, src, path, formName, { target, relatedId }));
      continue;
    }
    if (cell.type === 'notes' && !id) {
      // An Insert-mode notes cell is an empty plain cell (no record to annotate).
      extraControls.set(cell.id, '');
      continue;
    }
    if (cell.type === 'notes') {
      const timeline = isTimelineCell(cell);
      const settings = notesCellSettings(metadataRows, cell, timeline);
      const createConfigured = settings.CreateEnabled === true;
      const target = { objectid: { id, logical_name: schema.entity } };
      // A form whose notes allow adding carries its note attachment settings, even when the
      // visitor may not add.
      if (settings.CreateEnabled === true)
        settings.attachmentToken = timeline
          ? // Signed as a grid's configuration is. It names the form, and a basic form's holds the rules of this page: they
            // count until the page is loaded again (recorded 2026-12-24, two runs).
            protectConfiguration({
              t: 'timeline-files',
              w: websiteId,
              kind,
              form: schemaSourceId ?? definition?.id ?? name,
              step: schema.stepId ?? null,
              control: cell.id,
              entity: schema.entity,
              parent: canonicalId(id),
              lcid: formLanguage.lcid,
              ...(kind === 'entityform' &&
                definition && {
                  rules: timelineCommentRules({
                    portal,
                    kind,
                    definition,
                    stepId: null,
                    cell,
                    lcid: formLanguage.lcid,
                  }),
                }),
            })
          : noteAttachmentToken(definition?.id ?? name, settings);
      for (const [flag, operation] of [
        ['CreateEnabled', 'create'],
        ['EditEnabled', 'update'],
        ['DeleteEnabled', 'delete'],
      ]) {
        if (!store.allowed('annotation', operation, target, identity)) settings[flag] = false;
      }
      // Adding a note also appends it to the record: the visitor needs AppendTo on the record
      // (Power Pages note permissions).
      if (
        settings.CreateEnabled === true &&
        record &&
        typeof store.allowed === 'function' &&
        !store.allowed(schema.entity, 'appendTo', record, identity)
      )
        settings.CreateEnabled = false;
      if (timeline) {
        settings.EditEnabled = false;
        settings.DeleteEnabled = false;
        // Adding a comment creates a portal comment regarding the record: the visitor needs Create and Append on the portal
        // comment table and AppendTo on the record (the open-sourced portal's NotesControlTemplate permission check).
        settings.CreateEnabled =
          createConfigured && missingCommentRights(store, schema.entity, id, record, identity).length === 0;
        if (notesMetadata(metadataRows) && !timelineMetadata(metadataRows))
          options.diagnostic?.({
            code: 'PORTAL_TIMELINE_METADATA_MISSING',
            severity: 'warning',
            level: 'contract',
            component: kind,
            form: definition?.id,
            control: cell.id,
            message: `The timeline on ${schema.entity} has form metadata of type Notes only. A timeline reads metadata of type Timeline and has no Add button without it, as on a live site: add form metadata of type Timeline with CreateEnabled.`,
          });
        const custom = customTable(schema.entity);
        options.diagnostic?.({
          code: custom ? 'PORTAL_TIMELINE_CUSTOM_TABLE_NOTES' : 'PORTAL_TIMELINE_ACTIVITIES',
          severity: custom ? 'warning' : 'info',
          level: 'contract',
          component: kind,
          form: definition?.id,
          control: cell.id,
          message: custom
            ? `The timeline on ${schema.entity} shows activities, not notes: showing both notes and activities on one form for a custom table is not supported with configuration (Learn, configure-notes).`
            : `The timeline on ${schema.entity} shows the record's activities instead of its notes.`,
        });
      }
      extraControls.set(
        cell.id,
        renderNotesControl({
          record,
          id,
          entity: schema.entity,
          websiteId,
          settings,
          label: cell.showLabel === false ? null : cell.label,
          language: formLanguage,
          bs,
          rowspan: cell.rowspan,
          timeline,
          rich: !timeline && notesRichTextEnabled(portal),
          richTextCompatibility,
          controlId: cell.id,
        }),
      );
      continue;
    }
    const label = cell.label ?? cell.id;
    // A Document Locations subgrid is the SharePoint document control (Learn, manage-sharepoint-documents), rendered as hosted
    // session F7 recorded it (sharepoint-documents.mjs sharePointControlMarkup): its services answer the recorded failure
    // shapes with the integration off; with it on they serve the local storage route (answers labelled local).
    if (canonicalId(cell.entity) === 'sharepointdocumentlocation') {
      options.diagnostic?.({
        code: 'PORTAL_SHAREPOINT_DOCUMENTS_LOCAL',
        severity: 'info',
        level: 'contract',
        component: kind,
        form: definition?.id,
        grid: cell.id,
        message: `Subgrid ${label} is the SharePoint document control; with SharePoint storage configured its listing, uploads, folders and deletes are served locally.`,
      });
      const info = `<div class="${bs.info}">${subgridLabelMarkup(cell, label)}</div>`;
      if (!id) {
        // Create mode (F7 insert-s0): a multiple file input named like a form field, and the form's unknown-failure alert.
        documentsFailure ||= `<div class="alert alert-block alert-danger">An unknown failure has occurred. Error ID # [${randomUUID()}]</div>`;
        extraControls.set(
          cell.id,
          `${info}<div class="control"><input type="file" multiple="multiple" name="${attr(ids.names + cell.id)}" id="${attr(cell.id)}" class="sharepoint-documents table table-striped"></div>`,
        );
        continue;
      }
      // F7 steps-s0: a multistep step that edits the record named in the query string needs its primary key column.
      if (
        kind === 'webform' &&
        Number(fieldOf(componentMetadata, 'entitysourcetype') ?? 100000001) === 100000001 &&
        !fieldOf(componentMetadata, 'primarykeyattributelogicalname')
      )
        throw componentError(
          `A step of multistep form '${name}' shows the document control but names no primary key column (adx_primarykeyattributelogicalname).`,
          500,
          'FORM_DOCUMENTS_PRIMARY_KEY_MISSING',
        );
      // Add and delete follow the visitor's document permissions; a read-only form offers neither (F7 read-s0).
      const allowed =
        typeof store.allowed === 'function'
          ? portalDocumentAccess(store, { entity: schema.entity, row: record }, identity)
          : { upload: true, delete: true };
      extraControls.set(
        cell.id,
        `${info}<div class="control">${sharePointControlMarkup({
          controlId: cell.id,
          entity: schema.entity,
          id: canonicalId(id),
          websiteId,
          canAdd: !readOnly && allowed.upload,
          canDelete: !readOnly && allowed.delete,
          portal,
        })}</div>`,
      );
      continue;
    }
    const gridMetadata = metadataFor(metadataRows, 100000003, (row) => fieldOf(row, 'subgrid_name') === cell.id);
    const codeComponentGrid = Number(fieldOf(gridMetadata, 'controlstyle')) === 756150001;
    // Native subgrids bind to an existing record: Insert mode renders an empty plain cell. A code component subgrid
    // still mounts there without a parent record: its requests send entityId "" and a related subgrid lists no rows,
    // an unrelated one its view (captured, paqvilo-developer hosted-f2 summary-F2 "PCF-01c / CPCF-040c", pcf1, pcf2).
    if (!id && !codeComponentGrid) {
      extraControls.set(cell.id, '');
      continue;
    }
    // A reference form whose systemform no basic form uses has no exported grid binding: its subgrid
    // cell stays empty rather than failing the page (native behaviour unknown).
    if (options.referenceForm && !schemaSourceId) {
      extraControls.set(cell.id, '');
      continue;
    }
    // A reference read-only form renders its subgrids with the platform defaults (no basic form settings).
    const model = {
      ...subgridModel({
        portal,
        schemas,
        metadata,
        store,
        kind,
        formId: schemaSourceId ?? definition?.id ?? name,
        stepId: schema.stepId,
        gridId: cell.id,
      }),
      ...(options.referenceForm ? { settings: {} } : {}),
    };
    // A subgrid without a relationship (empty RelationshipName) lists its whole view and carries no
    // parent attributes.
    const unbound = !String(cell.relationship ?? '').trim();
    if (!unbound && (!model.relationship?.many || canonicalId(model.relationship.entity) !== canonicalId(cell.entity)))
      throw componentError(
        `Subgrid ${cell.id} requires exported relationship ${cell.relationship}`,
        501,
        'SUBGRID_RELATIONSHIP_REQUIRED',
      );
    let codeComponentNotice = '';
    if (codeComponentGrid) {
      const control = cell.codeComponent;
      const parameters = Object.entries(control?.parameters ?? {});
      const dataset = parameters.filter(([, parameter]) => parameter.kind === 'dataset');
      const supported =
        dataset.length === 1 &&
        // An N:N subgrid mounts too: the grid service scopes its rows through the intersect relationship of the signed
        // configuration, as for the native N:N subgrid.
        parameters.every(([, parameter]) => ['static', 'dataset'].includes(parameter.kind));
      const binding = dataset[0]?.[1];
      const component =
        supported &&
        (!binding.entity || binding.entity === model.entity) &&
        (!binding.viewId || binding.viewId === model.views[0].id) &&
        (await renderNativeDataset(options, model, {
          name: control?.name,
          args: Object.fromEntries(
            parameters
              .filter(([, parameter]) => parameter.kind === 'static')
              .map(([name, parameter]) => [name, parameter.value]),
          ),
          property: dataset[0][0],
          // The native subgrid's own signed scope: the grid service restricts rows to the parent record.
          secure: {
            t: 'subgrid',
            kind,
            form: schemaSourceId ?? definition?.id ?? name,
            step: schema.stepId ?? null,
            grid: cell.id,
            parent: canonicalId(id),
          },
          // The parent form record the subgrid host reports as mode.contextInfo (lists send none).
          context: { entityTypeName: schema.entity, entityId: id ? canonicalId(id) : '' },
          gridElement: (layouts, view) => {
            const settings = model.settings ?? {};
            return `<div class="entity-grid subgrid${settings.CssClass ? ' ' + attr(settings.CssClass) : ''}" data-column-width-style="${Number(settings.GridColumnWidthStyle ?? 1) === 0 ? 'Pixels' : 'Percent'}" data-default-pcf-controlid="${attr(cell.id)}" data-defer-loading="false" data-enable-actions="true" data-get-url="/_services/entity-subgrid-data.json/${websiteId}" data-grid-class="table-striped${settings.GridCssClass ? ' ' + attr(settings.GridCssClass) : ''}" data-mobile-view-enabled="${!bs.v5}"${pcfSubgridReferenceAttributes(unbound, cell, model)} data-select-mode="None" data-selected-view="${attr(view.id)}" data-update-url="/_services/entity-grid-update-entity/${websiteId}" data-user-isauthenticated="${Boolean(identity?.contactId ?? identity?.id)}"${subgridParentAccount()} data-view-layouts="${base64Json(layouts)}" data-pcf-view-host>`;
          },
        }));
      if (component) {
        const heading =
          cell.showLabel === false
            ? ''
            : `<h3 class="${bs.info} form-subgrid-heading"><label class="field-label">${escape(label)}</label></h3>`;
        // div#<name>.subgrid > the grid element > the control, in the subgrid cell also in insert mode (captured).
        pcfSubgridCells.add(cell.id);
        extraControls.set(
          cell.id,
          `${heading}<div class="control"><div id="${attr(cell.id)}" class="subgrid">${component}</div></div>`,
        );
        continue;
      }
      // The native grid fallback binds to an existing record: an insert-mode cell stays empty.
      if (!id) {
        extraControls.set(cell.id, '');
        continue;
      }
      codeComponentNotice = nativeDatasetFallback(options, `Subgrid ${label}`, {
        component: kind,
        form: definition?.id,
        grid: cell.id,
      });
    }
    const actions = actionLinks(model.settings, {
      portal,
      requestUrl: context.request?.url ?? 'http://localhost/',
      website: websiteId,
      lcid: actionLanguage(context, portal),
      workflows: subgridDrawsWorkflowLinks(portal, kind, model) ? 'subgrid' : null,
    });
    for (const action of actions)
      action.Enabled =
        action.Enabled &&
        (action.Type !== 3 ||
          !store.allowed ||
          store.allowed(cell.entity, 'create', unbound ? {} : { [model.relationship.to]: id }, identity));
    // With the view picker on, the layouts carry every picker view: the grid draws its view dropdown and a choice loads
    // that view's rows (captured, paqvilo-developer hosted-f2 summary-F2 "Ordinary subgrid view picker", runs a and c).
    const layouts = gridLayouts(model, {
      secureBase: {
        t: 'subgrid',
        w: websiteId,
        kind,
        form: schemaSourceId ?? definition?.id ?? name,
        step: schema.stepId ?? null,
        grid: cell.id,
        parent: canonicalId(id),
      },
      websiteId,
      metadata,
      actions,
      language: formLanguage,
      masked: gridMasked({ store, identity }),
      disableSorting: observedSite?.gridDisableSorting,
    });
    const associate = actions.some((action) => action.Type === 5);
    let associateHtml = '';
    if (associate) {
      const associateModelValue = associateModel({
        portal,
        schemas,
        metadata,
        store,
        kind,
        formId: schemaSourceId ?? definition?.id ?? name,
        stepId: schema.stepId,
        gridId: cell.id,
      });
      const associateLayouts = gridLayouts(associateModelValue, {
        secureBase: {
          t: 'associate',
          w: websiteId,
          kind,
          form: definition?.id ?? name,
          step: schema.stepId ?? null,
          grid: cell.id,
          parent: canonicalId(id),
        },
        websiteId,
        metadata,
        disableSorting: observedSite?.gridDisableSorting,
        actions: [],
        selectColumn: bs.srOnly,
        language: formLanguage,
        masked: gridMasked({ store, identity }),
      });
      const reverseSchema = model.relationship.schemaName ?? cell.relationship;
      // The associate dialog (LookupDialog metadata): its CssClass joins the wrapper and the
      // candidate grid, its Size picks the dialog width, its DefaultErrorMessage replaces the
      // alert, its SelectRecordsTitle heads the selected-records panel and its button texts and
      // classes extend the footer buttons (defaults are the platform's).
      const dialog = model.settings?.LookupDialog ?? {};
      const dialogCss = formLabel(dialog.CssClass, '');
      const dialogClass = dialogCss ? ' ' + attr(dialogCss) : '';
      const dialogError = formLabel(dialog.DefaultErrorMessage, '');
      const selectTitle = formLabel(dialog.SelectRecordsTitle, 'Selected records');
      const primaryText = formLabel(dialog.PrimaryButtonText, 'Add'),
        closeText = formLabel(dialog.CloseButtonText, 'Cancel');
      const primaryCss = formLabel(dialog.PrimaryButtonCssClass, ''),
        closeCss = formLabel(dialog.CloseButtonCssClass, '');
      const dismissText = formLabel(dialog.DismissButtonSrText, 'Close');
      const size = dialog.Size == null ? 'modal-lg' : (MODAL_SIZES[Number(dialog.Size)] ?? '');
      const authenticated = Boolean(identity?.contactId ?? identity?.id);
      const parentAccount = bs.v5
        ? ` data-user-parent-account-name="${attr(identity?.parentcustomerid?.name ?? '')}"`
        : '';
      const candidateGrid = `<div class="entity-grid associate-lookup${dialogClass}" data-column-width-style="Percent" data-defer-loading="true" data-enable-actions="false" data-get-url="/_services/entity-subgrid-data.json/${websiteId}" data-grid-class="" data-mobile-view-enabled="${!bs.v5}" data-select-mode="Multiple" data-selected-view="${attr(associateLayouts[0]?.Id ?? '')}" data-user-isauthenticated="${authenticated}"${parentAccount} data-view-layouts="${base64Json(associateLayouts)}"><div class="view-grid"></div>${gridMessages(bs)}${PAGINATION}${bs.v5 ? gridErrorModal(bs) : ''}</div>`;
      const selected = bs.v5
        ? `<div class="content-panel card portal-card-default"><div class="card-header"><h2>${escape(selectTitle)}</h2></div><div class="selected-records card-body"></div></div>`
        : `<div class="panel panel-default content-panel"><div class="panel-heading"><h4>${escape(selectTitle)}</h4></div><div class="panel-body selected-records"></div></div>`;
      const button = (label, primary, css) => {
        const base = primary ? 'primary btn btn-primary' : 'cancel btn btn-default';
        const dismiss = primary ? '' : ` ${bs.dismiss}="modal"`;
        if (bs.v5)
          return `<button aria-label="${attr(label)}" class="${base}${css ? ' ' + attr(css) : ''}"${dismiss} tabindex="0" title="${attr(label)}" type="button">${escape(label)}</button>`;
        return `<button class="${base}"${dismiss} type="button">${escape(label)}</button>`;
      };
      const errorMessage = dialogError
        ? escape(dialogError)
        : `<div class="alert alert-block alert-danger">We're sorry, an error has occurred.</div>`;
      associateHtml = `<div class="entity-associate associate-lookup${dialogClass}" data-url="/_services/entity-lookup-associate/${websiteId}" data-associate="${crlfAttr(JSON.stringify({ Target: { LogicalName: schema.entity, Id: canonicalId(id) }, Relationship: { SchemaName: reverseSchema } }, null, 2))}">${nativeModal(
        {
          bs,
          className: 'modal-associate',
          title: escape(formLabel(dialog.Title, 'Associate')),
          size,
          dismissText,
          body: `<div class="modal-error message" aria-hidden="true"${bs.v5 ? '' : ' style="display:none"'}>${errorMessage}</div>${candidateGrid}${selected}`,
          footer: `${button(primaryText, true, primaryCss)}${button(closeText, false, closeCss)}`,
        },
      )}</div>`;
    }
    const settings = model.settings ?? {};
    // The grid class keeps the platform default and appends the configured GridCssClass as is.
    extraControls.set(
      cell.id,
      `<h3 class="${bs.info} form-subgrid-heading">${subgridLabelMarkup(cell, label)}</h3><div class="control">${codeComponentNotice}<div id="${attr(cell.id)}" class="subgrid"><div class="entity-grid subgrid${settings.CssClass ? ' ' + attr(settings.CssClass) : ''}" data-column-width-style="${Number(settings.GridColumnWidthStyle ?? 1) === 0 ? 'Pixels' : 'Percent'}" data-defer-loading="false" data-enable-actions="true" data-get-url="/_services/entity-subgrid-data.json/${websiteId}" data-grid-class="table-striped${settings.GridCssClass ? ' ' + attr(settings.GridCssClass) : ''}" data-mobile-view-enabled="${!bs.v5}"${subgridReferenceAttributes(unbound, cell, model)} data-select-mode="None" data-selected-view="${attr(layouts[0]?.Id ?? '')}" data-update-url="/_services/entity-grid-update-entity/${websiteId}" data-user-isauthenticated="${Boolean(identity?.contactId ?? identity?.id)}"${subgridParentAccount()} data-view-layouts="${base64Json(layouts)}"><div class="view-grid"></div>${gridMessages(bs, settings, formLanguage)}${PAGINATION}${gridModals('/_portal/modal-form-template-path/' + websiteId, settings, formLanguage, bs)}${actions.some((action) => action.Type === 7) ? runWorkflowModal(bs) : ''}${associateHtml}</div></div></div>`,
    );
  }
  const cellControl = async (cell) => {
    if (extraControls.has(cell.id)) return extraControls.get(cell.id);
    const resolved = byName.get(cell.name) ?? cell;
    if (resolved.ownerHidden) return '';
    // The control renders first: whether a code component mounts on the field decides its range copy.
    const control = await input(resolved, cell);
    const fieldValidatorsList = fieldValidators(resolved, {
      linksEnabled,
      numberCopyLocale: numberCopyLocale(resolved),
    });
    // A server-side validation failure (postback) shows the failing validator and starts it
    // invalid (no style, isvalid = "False").
    applyPostbackValidatorErrors(postback, resolved, fieldValidatorsList);
    validators.push(...fieldValidatorsList);
    const labelFor = cellControlLabelFor(resolved);
    const description = resolved.description?.text ? resolved.description : null;
    const descriptionHtml = (position) => {
      if (!description || description.position !== position) return '';
      let positionClass = '';
      if (position === 100000000) positionClass = ' above';
      else if (position === 100000001) positionClass = ' below';
      const cssClass = resolved.cssClass ? ' ' + attr(resolved.cssClass) : '';
      return `<div class="description${positionClass}${cssClass}">${description.text}</div>`;
    };
    const labelHtml = renderCellLabel(resolved, labelFor, readOnly);
    // CellTemplate: a field-level read-only cell has no validator container; a read-only form
    // keeps its validators (marked read-only). The app bundle then makes the containers of
    // read-only lookups and option sets focusable (lib/platform-app-compat.js).
    const fieldLevelReadOnly = resolved.fieldReadOnly ?? resolved.readOnly;
    // Bootstrap 5 marks a required column required even when it is read-only.
    return `${descriptionHtml(100000002)}<div class="${bs.info}${resolved.required && (bs.v5 || !resolved.readOnly) ? ' required' : ''}">${labelHtml}${fieldValidatorsMarkup(fieldLevelReadOnly, resolved, fieldValidatorsList, readOnly)}</div>${descriptionHtml(100000000)}<div class="control" data-logical-name="${attr(resolved.name)}">${control}</div>${descriptionHtml(100000001)}`;
  };
  const cellClass = (cell) => {
    if (cell.type === 'quickform') return 'crmquickform-cell';
    // The document control's cell (F7 view-s0, insert-s0), in create mode too.
    if (cell.type === 'subgrid' && canonicalId(cell.entity) === 'sharepointdocumentlocation')
      return 'sharepoint-documents table table-striped-cell';
    if (cell.type === 'subgrid') return id || pcfSubgridCells.has(cell.id) ? 'subgrid-cell' : '';
    if (cell.type === 'notes') return id ? 'notes-cell' : '';
    if (cell.type === 'webresource') return 'web-resource-cell';
    const field = byName.get(cell.name);
    return field ? formFieldCellClass(field) : '';
  };
  const sectionMetadata = (sectionName) =>
    metadataFor(metadataRows, 100000001, (row) => fieldOf(row, 'sectionname') === sectionName);
  const tabMetadata = (tabName) => metadataFor(metadataRows, 100000002, (row) => fieldOf(row, 'tabname') === tabName);
  // adx_referenceentityshowreadonlyform: the step renders the referenced record's read-only
  // form (its own view, ReadOnlyFormView_<table>) ahead of its form. A control of the step's form
  // whose id the read-only form already rendered fails the platform's control registry ("An entry
  // with the same key already exists."): the platform renders that control's label and validators block
  // with the error and stops the form there (undocumented).
  let referenceHtml = '';
  let referenceControls = null;
  if (
    kind === 'webform' &&
    !options.referenceForm &&
    truthy(fieldOf(componentMetadata, 'referenceentityshowreadonlyform')) &&
    entityReference?.value?.id
  ) {
    const refEntity = entityReference.value.logical_name;
    const view = `ReadOnlyFormView_${refEntity}`;
    const formName = fieldOf(componentMetadata, 'referenceentityreadonlyformname');
    const reference = await renderForm('entityform', view, context, {
      ...options,
      onNativePostbackDescriptor: undefined,
      nativePostbackState: undefined,
      referenceForm: {
        definition: {
          id: view,
          name: view,
          entityName: refEntity,
          mode: FORM_MODE.readOnly,
          metadata: { adx_entityname: refEntity, adx_formname: formName, adx_mode: FORM_MODE.readOnly },
        },
        id: entityReference.value.id,
        ids: { wrapper: view, panel: view, view, names: `${ids.buttons}${view}$`, buttons: ids.buttons },
      },
    });
    referenceHtml = reference.html;
    referenceControls = reference.controls;
  }
  // Auto-generated steps (adx_autogeneratesteps): the platform renders one tab per page; Next and
  // Previous post the page back (the tab index and the earlier tabs' values travel in __VIEWSTATE).
  const autoSteps =
    kind === 'entityform' &&
    !readOnly &&
    truthy(fieldOf(componentMetadata, 'autogeneratesteps')) &&
    schema.layout?.length > 1
      ? { tabs: schema.layout, index: Math.min(Math.max(Number(postback?.autoStep) || 0, 0), schema.layout.length - 1) }
      : null;
  // A control the platform cannot render stops the form at its cell: the cell's markup up to the
  // failure, the error alert, one closing tag, then the form's actions and the closers (e.g.
  // a quick view on a postback-rendered step, an inline web resource, a clashing id).
  const TRUNCATED_ACTIONS = '\u0000actions\u0000';
  let truncated = false;
  const renderFailure = (cell, field) => {
    if (referenceControls?.has(cell.name) && field)
      return { message: 'An entry with the same key already exists.', partial: 'validators' };
    // Inline rendering needs an HTML web resource; any other type (an image) fails the form.
    if (
      cell.type === 'webresource' &&
      !HTML_WEB_RESOURCE.test(String(cell.url ?? '')) &&
      truthy(fieldOf(componentMetadata, 'renderwebresourcesinline'))
    )
      return { message: `Unable to find control with id '${cell.id}' that is associated with the Label ''.` };
    if (cell.type === 'quickform' && autoSteps && postback && mode === FORM_MODE.insert)
      return { message: `Unable to find control with id '${cell.id}' that is associated with the Label ''.` };
    return null;
  };
  let layoutHtml = '';
  const placed = new Set();
  if (schema.layout) {
    // CrmEntityFormView reports columns placed more than once (outside hidden sections and hidden cells).
    const seen = new Set();
    const repeated = [];
    for (const tab of schema.layout)
      for (const column of tab.columns)
        for (const section of column.sections.filter((candidate) => !candidate.hidden))
          for (const cell of section.rows.flat())
            if (cell.name && !cell.hidden && byName.has(cell.name)) {
              if (seen.has(cell.name) && !repeated.includes(cell.name)) repeated.push(cell.name);
              seen.add(cell.name);
            }
    // Listed in the order the columns first appear.
    repeated.sort((a, b) => [...seen].indexOf(a) - [...seen].indexOf(b));
    if (repeated.length)
      layoutHtml += `<div class="alert alert-danger alert-block">${escape(repeated.join(', '))} field is present multiple times on this form. Only first field will be rendered in the UI</div>`;
    // Each written tab, section and cell element, in document order (the form's render provenance).
    const layoutCell = (cell, field) =>
      renderedLayout.cells.push({
        name: cell.name ?? null,
        id: field?.id ?? cell.id ?? null,
        field: field?.name ?? null,
        type: cell.type ?? null,
        entity: cell.entity ?? null,
        viewId: cell.viewId ?? null,
        lookup: cell.lookup ?? null,
        quickFormId: cell.schema?.formId ?? null,
        createFormId: field?.createFormId ?? null,
      });
    let geolocationRendered = false;
    for (const tab of autoSteps ? [autoSteps.tabs[autoSteps.index]] : schema.layout) {
      const tabRow = tabMetadata(tab.name);
      const tabLabel = formLabel(fieldOf(tabRow, 'label'), tab.label ?? '');
      renderedLayout.tabs.push({
        name: tab.name ?? null,
        label: tabLabel,
        metadataId: canonicalId(tabRow?.id) || null,
      });
      let tabHtml = tab.showLabel ? `<h2 class="tab-title">${escape(tabLabel)}</h2>` : '';
      tabHtml += `<div${tabNameAttribute(tab.name)} class="tab clearfix${fieldOf(tabRow, 'cssclass') ? ' ' + attr(fieldOf(tabRow, 'cssclass')) : ''}">`;
      for (const column of tab.columns) {
        tabHtml += `<div class="tab-column"${tabColumnWidthAttribute(column.width)}><div>`;
        for (const section of column.sections) {
          // A hidden section leaves an empty fieldset.
          if (section.hidden) {
            renderedLayout.sections.push({ name: section.name ?? null, hidden: true });
            tabHtml += '<fieldset></fieldset>';
            continue;
          }
          const sectionRow = sectionMetadata(section.name);
          const sectionLabel = formLabel(fieldOf(sectionRow, 'label'), section.label ?? '');
          const widths = section.columnWidths ?? [100];
          const autoLayout = section.rows.some(
            (row) => row.reduce((columns, cell) => columns + (Number(cell.colspan) || 1), 0) > widths.length,
          );
          renderedLayout.sections.push({
            name: section.name ?? null,
            label: sectionLabel,
            metadataId: canonicalId(sectionRow?.id) || null,
          });
          // A visible section always names itself, an unlabelled one with an empty name. The first map section of a
          // geolocation form holds its mapping fields.
          const geolocationSection = (candidate) => {
            if (geolocationRendered || !/section_map$/i.test(String(candidate.name ?? ''))) return false;
            geolocationRendered = true;
            return true;
          };
          tabHtml += `<fieldset aria-label="${attr(plainText(sectionLabel))}">${sectionLegend(section.showLabel, sectionLabel)}${geolocationSection(section) ? geolocationFields(componentMetadata, ids, portal.settings) : ''}<table role="presentation"${sectionNameAttribute(section.name)} class="section${autoLayout ? ' section-auto-layout' : ''}${fieldOf(sectionRow, 'cssclass') ? ' ' + attr(fieldOf(sectionRow, 'cssclass')) : ''}"><colgroup>${sectionColumnWidths(widths)}<col></colgroup><tbody>`;
          for (const row of section.rows) {
            tabHtml += '<tr>';
            for (const cell of row) {
              const field = byName.get(cell.name);
              // A hidden cell and the repeated cells of a column already on the form render
              // nothing; spacers, the hidden owner and unsupported (Int64) columns an empty cell.
              if (omittedField(field)) continue;
              if (cell.hidden) continue;
              if (cell.name && field) {
                if (placed.has(cell.name)) continue;
                placed.add(cell.name);
              }
              if (
                field &&
                !field.ownerHidden &&
                !cell.spacer &&
                UNSUPPORTED_FORM_TYPES.test(String(field.dataverseType ?? '')) &&
                truthy(fieldOf(componentMetadata, 'showunsupportedfields'))
              ) {
                // With ShowUnsupportedFields the cell names the column, its label, type and format.
                const type = String(field.dataverseType ?? '');
                const message = `Unsupported: DataFieldName="${field.name}" Label="${field.label}", AttributeType="${UNSUPPORTED_TYPE_NAMES[type.toLowerCase()] ?? type}", Format="${field.format ?? ''}"`;
                layoutCell(cell, field);
                tabHtml += `<td colspan="${cell.colspan ?? 1}" rowspan="${cell.rowspan ?? 1}" class="clearfix cell unsupported-cell"><div class="info"><label for="${attr(field.id)}" class="field-label">${escape(field.label)}</label><div class="validators"></div></div><div class="control" data-logical-name="${attr(field.name)}"><span id="${attr(field.id)}">${escape(message)}</span></div></td>`;
                continue;
              }
              if (
                cell.spacer ||
                field?.ownerHidden ||
                (field && UNSUPPORTED_FORM_TYPES.test(String(field.dataverseType ?? '')))
              ) {
                layoutCell(cell, field);
                tabHtml += `<td colspan="${cell.colspan ?? 1}" rowspan="${cell.rowspan ?? 1}" class="clearfix cell"></td>`;
                continue;
              }
              const hidden =
                cell.hidden || field?.ownerHidden || (field?.hidden && field?.control !== 'lookup') || field?.hidden;
              const suffix = cellClass(cell);
              const failure = renderFailure(cell, field);
              if (failure) {
                const full = failure.partial === 'validators' ? await cellControl(cell) : '';
                const cut = full.indexOf('<div class="validators">');
                const partial =
                  cut >= 0 ? full.slice(0, cut + '<div class="validators">'.length) : `<div class="${bs.info}">`;
                layoutCell(cell, field);
                tabHtml += `<td colspan="${cell.colspan ?? 1}" rowspan="${cell.rowspan ?? 1}" class="clearfix cell${suffix ? ' ' + suffix : ''}">${partial}<div class="alert alert-block alert-danger"><p class="text-danger"><span class="fa fa-exclamation-triangle" aria-hidden="true"></span> ${escape(failure.message)}</p></div> </div>${TRUNCATED_ACTIONS} </td></tr></tbody></table></fieldset></div>${progress?.position === 'bottom' ? progress.html + '</div>' : ''}</div></div>${TRUNCATED_CLOSE}`;
                truncated = true;
                break;
              }
              layoutCell(cell, field);
              tabHtml += `<td colspan="${cell.colspan ?? 1}" rowspan="${cell.rowspan ?? 1}" class="clearfix cell${suffix ? ' ' + suffix : ''}"${hidden ? ' style="display: none;"' : ''}>${await cellControl(cell)}</td>`;
            }
            if (truncated) break;
            tabHtml += '<td class="cell zero-cell"></td></tr>';
            // A constant sum group's hidden member count follows the row of its first member.
            for (const cell of row) {
              const field = byName.get(cell.name);
              if (field?.control !== 'integer' || field.controlStyle !== 100000003 || !field.groupName) continue;
              const members = surveyGroup(field);
              if (members[0]?.name === field.name)
                tabHtml += `<input type="hidden" name="${attr(ids.names)}ConstantSumIndex${attr(field.groupName)}" id="ConstantSumIndex${attr(field.groupName)}" value="${members.length}">`;
            }
          }
          if (truncated) break;
          tabHtml += '</tbody></table></fieldset>';
        }
        if (truncated) break;
        tabHtml += '</div></div>';
      }
      if (!truncated) tabHtml += '</div>';
      layoutHtml += tabHtml;
      if (truncated) break;
    }
  } else
    for (const field of fields.filter((candidate) => !omittedField(candidate)))
      layoutHtml += `<div class="form-group"${field.hidden ? ' style="display: none;"' : ''}>${await cellControl(field)}</div>`;

  // Attach file (adx_attachfile*): the platform's file upload control. Its files are saved as
  // annotations by the form service (JSON transport: data files; postback: multipart parts).
  let attachHtml = '';
  // Without the rights to add a note to the record the control is not rendered (formAttachmentAllowed).
  if (
    !readOnly &&
    truthy(fieldOf(componentMetadata, 'attachfile')) &&
    formAttachmentAllowed(store, identity, schema.entity, id)
  ) {
    // Advanced form steps name the accepted types, multiple files and file count with their own
    // columns (adx_accept, adx_allowmultiplefiles, adx_maximumnooffiles).
    const extensions = String(fieldOf(componentMetadata, 'attachfileacceptextensions') ?? '').trim();
    // Without accepted types the control has */* (recorded 2026-12-24, two runs); not recorded with extensions alone.
    const mime =
      String(fieldOf(componentMetadata, 'attachfileaccept') ?? fieldOf(componentMetadata, 'accept') ?? '').trim() ||
      (extensions ? '' : '*/*');
    const multiple = truthy(
      fieldOf(componentMetadata, 'attachfileallowmultiple') ?? fieldOf(componentMetadata, 'allowmultiplefiles'),
    );
    const label = formLabel(fieldOf(componentMetadata, 'attachfilelabel'), 'Attach a File');
    const maxKb = Number(fieldOf(componentMetadata, 'attachfilemaxsize')) || 0;
    // The control counts five files when several are allowed (platform default) unless the step sets its count.
    // The record's notes use up the count (a revisited start step whose record already carries one attachment offers 2
    // of 3); the count is the system's (formAttachmentCount). A re-rendered postback keeps the posted MaxFile, as an
    // ASP.NET hidden field does, while the hint states the current count (hosted session F2, attach runs k and l).
    const stagedFiles = postback?.stagedAttachments ?? [];
    const attached = await formAttachmentCount(readProvider, identity, schema.entity, id).catch(() => 0);
    // Hosted session F2 (attach runs b/e, f/g, i/j, k/l): existing notes do not satisfy Required, so the control stays
    // required (aria-required and its validator) whatever the record already carries.
    const requiredFile = truthy(fieldOf(componentMetadata, 'attachfilerequired'));
    const maxFiles = Math.max(0, formAttachmentLimit(componentMetadata) - attached);
    const sizeMb = maxKb ? Math.round((maxKb / 1024) * 10) / 10 : 0;
    const kinds = [mime ? mime.replace(/\/\*$/, '').replace(/^[^/]+\//, '') : '', extensions]
      .filter(Boolean)
      .join(', ');
    // Hosted session F2: with several files allowed the hint states the remaining count as "N files, each up to"
    // ("1 files" included); with one file it always reads "1 file, up to", while MaxFile holds the remaining count (0).
    const allowance = multiple ? `${maxFiles} files, each up to` : '1 file, up to';
    // The hint names no types for */* (recorded 2026-12-24, two runs).
    const supported = kinds && kinds !== '*' ? ` Supported files include ${kinds}.` : '';
    const hint = `You can upload a maximum of ${allowance} ${sizeMb}MB.${supported}`;
    const sizeMessage = formLabel(fieldOf(componentMetadata, 'attachfilesizeerrormessage'), '');
    const typeMessage = formLabel(fieldOf(componentMetadata, 'attachfiletypeerrormessage'), '');
    const name = (suffix) => `${attr(ids.names)}AttachFile${suffix}`;
    const hiddenField = (suffix, fieldValue) =>
      `<input type="hidden" name="${name(suffix)}" id="AttachFile${suffix}"${valueAttr(fieldValue)}>`;
    const stagedFileInfo = stagedFiles
      .map(
        (file) =>
          `<div class="custom-button"><div class="filename" tabindex="0">${escape(file.name)} (${Number(file.size)} bytes)</div></div>`,
      )
      .join('');
    const requiredAttr = requiredFile ? ' aria-required="true"' : '';
    const warning = (span, close) =>
      `<div class="errordiv ${span === 'retrySpanforgeneric' ? 'generic' : 'deletefail'} alert-danger" style="display:none;"><div class="retrygenericdiv"><img alt="retry" class="imagetag" onerror="javascript: var target = event.target; var img = document.createElement('img'); img.src = '/xrm-adx/icons/warning.png'; img.alt = 'retry'; target.insertAdjacentElement('afterend',img); target.remove();" src="/resource/powerappsportal/icons/warning.png" style="padding: 5px 5px 5px 12px"></div><span class="${span}" style="margin-left:27px;"></span><button aria-hidden="true" class="close" data-dismiss="modal" type="button" style="border:none; background:none;float:right;margin-left:auto" onclick="${close}();"><span aria-hidden="true">×</span><span class="sr-only">Close</span></button></div>`;
    const errorModal = (id, title, body, close) =>
      `<div class="modal fade in errors" id="${id}"><div class="modal-dialog error-modal-dialog"><div class="modal-content" id="modal-content-new"><div class="error-modal-header modal-header" id="error-modal-header" style="display:block;"><h1 class="error-modal-title modal-title" id="error-modal-title">${title}<button aria-hidden="true" class="close" data-dismiss="modal" type="button" style="border:none; background:none;float:right" onclick="${close}();"><span aria-hidden="true">×</span><span class="sr-only">Close</span></button></h1></div><div class="modal-body ${body} modal-content-new" id="${body}"></div><div class="error-modal-footer modal-footer"><button type="button" class="btn btn-primary" data-dismiss="modal" onclick="${close}();">OK</button></div></div></div></div>`;
    // The upload instance id (sent as x-ms-form-session-id) is an opaque platform token; a stable local value stands in
    // on advanced form steps. A basic form renders it without a value and sends an empty x-ms-form-session-id (hosted
    // session F2, attach and attachdel runs).
    const instanceId =
      kind === 'webform'
        ? createHash('sha256')
            .update(`attach\u0000${definition?.id ?? name}`)
            .digest('base64')
        : '';
    attachHtml = `${requiredFile ? '<span id="RequiredFieldValidatorAttachFile_HiddenField_AnnotationIds" style="display:none;"></span>' : ''}<div class="tr"><div class="file-cell cell"><div class="${bs.info}${requiredFile ? ' required' : ''}"><label for="AttachFile" id="NewAttachFileLabel">${escape(label)}</label>${escape(hint)}</div><div class="ContainerForFile"><div style="display:none;"><input type="file"${multiple ? ' multiple="multiple"' : ''} name="${name('')}" id="AttachFile" accept="${attr(mime + ',' + extensions)}" onchange="chooseAttachment();"${fileUploadMessageAttribute(sizeMessage, 'data-file-size-error-message')}${fileUploadMessageAttribute(typeMessage, 'data-file-type-error-message')}${requiredAttr}></div>${hiddenField('_HiddenField_Location', 'CrmDocument')}${hiddenField('_HiddenField_FormID', canonicalId((kind === 'webform' ? schema.stepId : null) ?? definition?.id ?? ''))}${hiddenField('_HiddenField_FormType', kind === 'webform' ? 'multistep' : 'basic')}${hiddenField('_HiddenField_InstanceId', instanceId)}${hiddenField('_HiddenField_RegardingId', id ? canonicalId(id) : '')}${hiddenField('_HiddenField_MaxFile', postback?.postedMaxFile ?? String(maxFiles))}${hiddenField('_HiddenField_MaxFileSizeInKB', String(maxKb * 1024))}${hiddenField('_HiddenField_SupportedFileType', extensions)}${hiddenField('_HiddenField_SupportedMimeType', mime)}${hiddenField('_HiddenField_SupportedType', mime + ',' + extensions)}<div class="buttonForFileUpload" aria-label="${attr(label)}"${requiredAttr}><button id="UploadButton" style="width: fit-content; gap: 6px; display:flex" type="button" class="btn btn-default btn-secondary"${requiredAttr} onclick="selectAttachment();"><div class="fa fa-arrow-up"></div> Upload</button><div class="errordiv alert-danger" style="display:none;"><span style="margin-left:27px;">One or More files could not be uploaded. Retry uploading the files.</span></div>${warning('retrySpanforgeneric', 'genericcloseAlert')}${warning('retrySpanfordelete', 'deletecloseAlert')}</div>${hiddenField('_HiddenField_AnnotationIds', stagedFiles.length ? JSON.stringify(stagedFiles.map((file) => file.id)) : '')}<input type="hidden" name="${attr(ids.names)}CdnUrl" id="CdnUrl" value="/resource/powerappsportal"></div><div class="file-info" id="newdivforfileinfo" tabindex="0">${stagedFileInfo}</div></div></div>${errorModal('ModalToShowErrorForFileSize', 'You’re over the file size limit', 'file-size', 'closeModalForFileSize')}${errorModal('ModalToShowErrorForFileLimit', 'File upload limit reached', 'file-limit', 'closeModalForFileLimit')}${errorModal('ModalToShowErrorForFileType', 'Unsupported file formats', 'file-type', 'closeModalForFileType')}`;
    if (requiredFile)
      validators.push({
        id: 'RequiredFieldValidatorAttachFile_HiddenField_AnnotationIds',
        controltovalidate: 'AttachFile_HiddenField_AnnotationIds',
        errormessage: summaryLink(
          'AttachFile',
          formLabel(fieldOf(componentMetadata, 'attachfilerequirederrormessage'), `${label} is a required field.`),
          linksEnabled,
        ),
        display: 'None',
        evaluationfunction: 'RequiredFieldValidatorEvaluateIsValid',
        initialvalue: '',
      });
  }

  // Scripts, rich text and managed controls.
  const originalScript = schema.js ?? definition?.js;
  const script =
    originalScript &&
    debugScript(
      renderLiquid ? await renderLiquid(originalScript, context) : originalScript,
      exportFieldFile(schema.metadata ?? definition?.metadata, 'custom_javascript.js'),
    );
  const richTextReady = await richTextRuntime(fields, {
    portal,
    readyEvent: observedSite?.richTextReadyEvent === 'sent',
    managedControls,
    richTextCompatibility,
    entity: schema.entity,
    recordId: id,
  });
  const nativeDefinitions = Object.fromEntries(
    fields
      .filter((field) => managedControls[field.richText?.name])
      .map((field) => [field.richText.name, managedControls[field.richText.name]]),
  );
  const managedReady = Object.keys(nativeDefinitions).length
    ? `<script>${clientManagedControlsRuntime(nativeDefinitions)}</script>`
    : '';

  // Actions.
  const configuredActions = nativeFormActions(componentMetadata);
  const submitAction = configuredActions.find((action) => action.Type === 'SubmitAction');
  const submitEnabled = !configuredActions.length || Boolean(submitAction);
  const busy =
    formLabel(fieldOf(componentMetadata, 'submitbuttonbusytext'), '') ||
    formLabel(submitAction?.ButtonBusyLabel, '') ||
    'Processing...';
  const hook = kind === 'webform' ? 'webFormClientValidate' : 'entityFormClientValidate';
  const group = fieldOf(componentMetadata, 'validationgroup') ?? '';
  const busyJs = jsText(busy);
  const groupJs = jsText(group);
  const onclick = (buttonName) =>
    `javascript:if(typeof ${hook} === 'function'){if(${hook}()){if(typeof Page_ClientValidate === 'function'){if(Page_ClientValidate('${groupJs}')){clearIsDirty();disableButtons();this.value = '${busyJs}';}}else{clearIsDirty();disableButtons();this.value = '${busyJs}';}}else{return false;}}else{if(typeof Page_ClientValidate === 'function'){if(Page_ClientValidate('${groupJs}')){clearIsDirty();disableButtons();this.value = '${busyJs}';}}else{clearIsDirty();disableButtons();this.value = '${busyJs}';}};WebForm_DoPostBackWithOptions(new WebForm_PostBackOptions("${jsText(buttonName)}", "", true, "${groupJs}", "", false, true))`; // NOSONAR: intentional local script execution or generated handler
  let actionsHtml = '';
  // The configured Create related record action as the layout configuration describes it.
  let createRelatedLink = null;
  // The Delete, Deactivate and Activate actions there: the page script hides the button of one that is not enabled.
  const serviceActionLinks = {};
  let defaultButton = '';
  const renderedActions = [];
  // The step's position in the form configuration: a next step after this one, a previous step before it ($pages reads
  // the rendered Next and Previous buttons instead, as the platform does).
  let clientStep = null;
  if (kind === 'webform') {
    const step = schema.metadata ?? {};
    const nextStep = schema.nextStepId
      ? (advancedSteps ?? schemas[definition?.id]?.steps ?? []).find(
          (candidate) => canonicalId(candidate.stepId) === canonicalId(schema.nextStepId),
        )
      : null;
    const terminal = !nextStep || nextStep.type === 'redirect';
    clientStep = { hasNextStep: !terminal, hasPreviousStep: stepIndex > 0 };
    const nextLabel = terminal
      ? formLabel(fieldOf(step, 'submitbuttontext'), 'Submit')
      : formLabel(fieldOf(step, 'nextbuttontext'), 'Next');
    const previousAllowed = stepIndex > 0 && fieldOf(step, 'movepreviouspermitted') !== false;
    defaultButton = 'NextButton';
    const previous = previousAllowed
      ? `<div role="group" class="btn-group entity-action-button"><input type="button" name="${attr(ids.buttons)}PreviousButton" value="${attr(formLabel(fieldOf(step, 'previousbuttontext'), 'Previous'))}" onclick="javascript:__doPostBack('${attr(jsText(ids.buttons))}PreviousButton','')" id="PreviousButton" class="${attr(fieldOf(step, 'previousbuttoncssclass') || 'btn btn-default button previous previous-btn')}" nonactionlinkbutton="true"></div>`
      : '';
    const next = webFormNextMarkup(readOnly, terminal, ids, nextLabel, onclick, step);
    if (previous) renderedActions.push({ button: 'PreviousButton', action: 'previous' });
    if (next) renderedActions.push({ button: 'NextButton', action: 'submit' });
    actionsHtml = webFormActionsMarkup(previous, next, bs);
  } else if (autoSteps && autoSteps.index < autoSteps.tabs.length - 1) {
    // The Next step button renders inside the view (stepButtons); no default button.
    actionsHtml = '<div class="actions"></div>';
  } else {
    // Record action bar (entityform.js): configured Delete, Activate, Deactivate and Create
    // related record actions render as button.*-link elements beside the submit button, the
    // state pair always present with the inapplicable one hidden; their dialogs follow the
    // containers. Insert mode has no record and no record actions.
    const recordButtons = [];
    const recordDialogs = [];
    const askedCriteria = new Map();
    if (kind === 'entityform' && id) {
      const formSettings = settingsJson(portalField(componentMetadata ?? {}, 'settings') ?? '', 'form settings') ?? {};
      const canUpdate = !store.allowed || store.allowed(mapping.logicalName, 'update', record, identity);
      const canDelete = !store.allowed || store.allowed(mapping.logicalName, 'delete', record, identity);
      const linkCss = (action) => attr(`${action.ButtonCssClass || 'btn btn-default'} btn`);
      // The app bundle hides whichever rendered state button the current record state rules out.
      // A table-specific action always posts to its bound form endpoint, which rechecks the exported action.
      const stateButton = async (action, type, index, bound = false) => {
        const service = type === 'delete' ? 'entity-grid-delete' : `action-${type}`;
        const button = { action, type, css: linkCss(action), formLabel, url: `/_services/${service}/${websiteId}` };
        const linked = (shown) => {
          serviceActionLinks[`${action.Type}Link`] = serviceActionLink(action, shown);
          return renderStateActionButton(button);
        };
        if (!action.FilterCriteria && !bound)
          return isServiceAction(action) ? linked(true) : renderStateActionButton(button);
        const report = (message) =>
          options.diagnostic?.({
            code: 'FORM_ACTION_FILTER_UNRESOLVED',
            severity: 'warning',
            component: 'entityform',
            form: definition?.name ?? name,
            action: action.Type,
            message,
          });
        // Service actions post to their service with or without a criterion; the form endpoint checks the others.
        if (!isServiceAction(action)) {
          button.url = `/__sim/forms/entityform/${encodeURIComponent(definition?.id ?? name)}/submit`;
          button.index = index;
        }
        try {
          const shown = await nativeFormActionShown(action, {
            entity: schema.entity,
            idColumn: mapping.idColumn,
            recordId: id,
            readProvider,
            identity,
            context: { website: portal.website },
            asked: askedCriteria,
            report,
          });
          if (isServiceAction(action)) return linked(shown);
          // A table-specific action whose criterion does not fit the record is not drawn.
          return shown ? renderStateActionButton(button) : '';
        } catch (error) {
          report(error.message);
          return '';
        }
      };
      for (const [actionIndex, action] of configuredActions.entries()) {
        if (action.Type === 'DeleteAction' && canDelete) {
          const button = await stateButton(action, 'delete', actionIndex);
          if (!button) continue;
          const dialog = formSettings.DeleteDialog ?? {};
          const text = (value, fallback) => formText(value, fallback, formLanguage);
          const title = escape(text(dialog.Title, 'Delete'));
          const primary = escape(text(dialog.PrimaryButtonText, 'Delete'));
          const close = escape(text(dialog.CloseButtonText, 'Cancel'));
          recordButtons.push(button);
          recordDialogs.push(
            nativeModal({
              bs,
              className: `modal-delete${dialog.CssClass ? ' ' + attr(text(dialog.CssClass, '')) : ''}`,
              size: MODAL_SIZES[Number(dialog.Size)] ?? '',
              title,
              dismissText: text(dialog.DismissButtonSrText, 'Close'),
              body: escape(formLabel(action.Confirmation, '') || 'Are you sure you want to delete this record?'),
              footer: `<button aria-label="${primary}" class="primary btn btn-primary${dialog.PrimaryButtonCssClass ? ' ' + attr(text(dialog.PrimaryButtonCssClass, '')) : ''}" tabindex="0" title="${primary}" type="button">${primary}</button><button aria-label="${close}" class="cancel btn btn-default${dialog.CloseButtonCssClass ? ' ' + attr(text(dialog.CloseButtonCssClass, '')) : ''}" ${bs.dismiss}="modal" tabindex="0" title="${close}" type="button">${close}</button>`,
            }),
          );
        } else if (action.Type === 'ActivateAction' && canUpdate) {
          const button = await stateButton(action, 'activate', actionIndex);
          if (button) recordButtons.push(button);
        } else if (action.Type === 'DeactivateAction' && canUpdate) {
          const button = await stateButton(action, 'deactivate', actionIndex);
          if (button) recordButtons.push(button);
        } else if (NATIVE_STATE_ACTIONS[nativeStateActionKey(action.Type)]?.table) {
          const key = nativeStateActionKey(action.Type);
          if (canonicalId(schema.entity) !== NATIVE_STATE_ACTIONS[key].table) {
            options.diagnostic?.({
              code: 'FORM_ACTION_TABLE_MISMATCH',
              severity: 'warning',
              component: 'entityform',
              form: definition?.name ?? name,
              action: action.Type,
              message: `Native form action '${action.Type}' applies to the ${NATIVE_STATE_ACTIONS[key].table} table only.`,
            });
            continue;
          }
          if (!canUpdate) continue;
          const button = await stateButton(action, key, actionIndex, true);
          if (!button) continue;
          recordButtons.push(button);
          if (key === 'resolve-case')
            recordDialogs.push(
              resolveCaseDialog({ bs, action, dialog: formSettings.ResolveCaseDialog, actionIndex, formLabel }),
            );
          if (key === 'qualify-lead' && Number(action.ShowModal) === 1)
            recordDialogs.push(
              qualifyLeadDialog({ bs, action, dialog: formSettings.QualifyLeadDialog, actionIndex, formLabel }),
            );
          if (key === 'update-pipeline-phase') {
            const phases = pipelinePhaseOptions(schema.entity, { metadata: options.metadata, store, schema });
            if (!phases.length)
              options.diagnostic?.({
                code: 'FORM_ACTION_PIPELINE_PHASES_ABSENT',
                severity: 'warning',
                component: 'entityform',
                form: definition?.name ?? name,
                action: action.Type,
                message:
                  'Update Pipeline Phase lists the Sales Stage (salesstage) options of the opportunity, which the configured Solutions do not define: its dialog has no phase to choose.',
              });
            recordDialogs.push(
              pipelinePhaseDialog({
                bs,
                action,
                dialog: formSettings.UpdatePipelinePhaseDialog,
                actionIndex,
                formLabel,
                phases,
              }),
            );
          }
        } else if (action.Type === NATIVE_FORM_WORKFLOW) {
          if (!canUpdate) continue;
          const workflow = await renderFormWorkflowAction({
            actionIndex,
            definition,
            schema,
            id,
            mapping,
            readProvider,
            identity,
            portal,
            options,
            bs,
            formLabel,
          });
          if (workflow) {
            recordButtons.push(workflow.button);
            // The recorded buttons share one dialog.
            if (!recordDialogs.includes(workflow.modal)) recordDialogs.push(workflow.modal);
          }
        } else if (action.Type === 'CreateRelatedRecordAction') {
          // The platform stamps a fresh filter criteria id on the button and its dialog; the
          // dialog is the generic confirmation, posted to the button's (empty) URL.
          const criteria = randomUUID();
          createRelatedLink = {
            Modal: {},
            ...(action.EntityFormId
              ? {
                  EntityForm: {
                    Id: canonicalId(action.EntityFormId),
                    LogicalName: 'adx_entityform',
                    KeyAttributes: [],
                  },
                }
              : {}),
            Target: Number(action.TargetType ?? 0),
            Type: 29,
            Label: formLabel(action.ButtonLabel, ''),
            Tooltip: formLabel(action.ButtonTooltip, ''),
            Enabled: true,
            ButtonCssClass: action.ButtonCssClass ?? '',
            SuccessMessage: formLabel(action.SuccessMessage, ''),
            Confirmation: formLabel(action.Confirmation, ''),
            ShowModal: Number(action.ShowModal ?? 0),
            FilterCriteriaId: criteria,
          };
          recordButtons.push(
            `<button class="create-related-record-link ${linkCss(action)}" data-filtercriteriaid="${criteria}" data-url="" href="" type="button">${escape(formLabel(action.ButtonLabel, 'Create related record'))}</button>`,
          );
          const title = "<span class='fa fa-plus-circle' aria-hidden='true'></span> Create related record";
          // An action that opens its target form in a modal (EntityFormId, ShowModal) gets the form dialog
          // with an empty frame the client points at the target form.
          if (action.EntityFormId && Number(action.ShowModal) === 1)
            recordDialogs.push(
              nativeModal({
                bs,
                className: 'modal-form modal-form-createrecord',
                title,
                rawTitle: true,
                size: 'modal-lg',
                body: formModalBody(`/_portal/modal-form-template-path/${websiteId}`),
              }).replace(' role="dialog"', ` data-filtercriteriaid="${criteria}" role="dialog"`),
            );
          else
            recordDialogs.push(
              nativeModal({
                bs,
                className: 'modal-form-createrecord',
                title,
                rawTitle: true,
                body: 'Create related record',
                footer: `<button aria-label="Ok" class="primary btn btn-primary btn-danger" tabindex="0" title="Ok" type="button">Ok</button><button aria-label="Cancel" class="cancel btn btn-default" ${bs.dismiss}="modal" tabindex="0" title="Cancel" type="button">Cancel</button>`,
              }).replace(' role="dialog"', ` data-filtercriteriaid="${criteria}" role="dialog"`),
            );
        } else if (
          ![
            'SubmitAction',
            'DeleteAction',
            'ActivateAction',
            'DeactivateAction',
            'NextAction',
            'PreviousAction',
          ].includes(action.Type)
        )
          options.diagnostic?.({
            code: 'FORM_ACTION_UNSUPPORTED',
            severity: 'warning',
            component: 'entityform',
            form: definition?.name ?? name,
            action: action.Type,
            message: `Native form action '${action.Type}' is unsupported.`,
          });
      }
    }
    let submitButton = '';
    if (!readOnly && submitEnabled) {
      const button = mode === FORM_MODE.insert ? 'InsertButton' : 'UpdateButton';
      renderedActions.push({ button, action: 'submit' });
      defaultButton = button;
      const label =
        formLabel(fieldOf(componentMetadata, 'submitbuttontext'), '') ||
        formLabel(submitAction?.ButtonLabel, '') ||
        'Submit';
      // Without form actions a configured class sits between the platform's own classes.
      const custom = fieldOf(componentMetadata, 'submitbuttoncssclass');
      let css;
      if (submitAction) {
        if (custom) css = custom;
        else if (submitAction.ButtonCssClass) css = `${submitAction.ButtonCssClass} submit-btn`;
        else css = 'btn btn-primary button submit-btn';
      } else css = `submit-btn ${custom || 'btn btn-primary'} form-action-container-left`;
      submitButton = `<input type="button" name="${attr(ids.buttons)}${button}" value="${attr(label)}" onclick="${attr(onclick(ids.buttons + button))}" id="${button}"${submitAction ? ' title="' + attr(formLabel(submitAction.ButtonTooltip, label)) + '"' : ''} class="${attr(css)}">`;
    }
    const column = bs.v5 ? 'col-md-6' : 'col-sm-6';
    if (submitAction || recordButtons.length)
      actionsHtml = `<div class="row form-custom-actions"><div class="${column} clearfix"><div class="form-action-container-left">${submitButton}${recordButtons.join('')}</div></div><div class="${column} clearfix"><div class="form-action-container-right"></div></div>${recordDialogs.join('')}</div>`;
    // A read-only basic form keeps its (empty) actions container and has no default button.
    else actionsHtml = `<div class="actions">${submitButton}</div>`;
  }

  // Hidden configuration consumed by the local postback runtime (scripts are
  // excluded from semantic DOM comparison).
  const queryName = source.queryName ?? 'id';
  const submitConfig = {
    kind,
    formId: definition?.id ?? name,
    stepId: schema.stepId ?? null,
    ...(clientStep ? { clientStep } : {}),
    submitUrl: `/__sim/forms/${kind}/${encodeURIComponent(definition?.id ?? name)}/submit`,
    operation: mode === FORM_MODE.insert ? 'create' : 'update',
    recordQueryName: queryName,
    summaryHeader: 'The form could not be submitted for the following reasons:',
    // Bootstrap 5 success panels carry the platform's close button (named like the form buttons).
    ...(bs.v5
      ? { messagePanel: { className: SUCCESS_PANEL_V5, closeButton: { name: `${ids.buttons}btnCloseMessage` } } }
      : {}),
    // The panel of a refused save has the close button with both versions.
    errorCloseButton: {
      name: `${ids.buttons}btnCloseMessage`,
      className: closeButtonClass(bs),
      dismiss: bs.dismiss,
    },
    // A Power Pages export is a WebForms portal: native forms post the page back unless the
    // project selects the JSON transport (observed.nativeFormTransport: json).
    ...(transport === 'postback' ? { transport } : {}),
    // A page rendered by a postback (hosted controls render their postback markup: multiselect-compat.js).
    ...(postback ? { postback: true } : {}),
    fields: fields
      .filter(
        (field) =>
          !field.ownerHidden &&
          !field.readOnly &&
          !pcfOmitted.has(field.name) &&
          !pcfUnposted.has(field.name) &&
          !['state', 'status', 'file', 'image'].includes(field.control),
      )
      .map((field) => ({
        name: field.name,
        id: field.id,
        // A mounted field component posts its hidden input (lib/pcf-field-host.mjs nativeFieldPostedValue).
        control: pcfFields.has(field.name) ? 'pcf' : controlForSubmit(field),
        decimalSeparator:
          transport === 'json' && decimalSeparator === ',' && ['decimal', 'money'].includes(field.control)
            ? decimalSeparator
            : undefined,
        readOnly: false,
        bindings: field.bindings,
      })),
  };
  const summaryId = `ValidationSummary${ids.view}`;
  // The form's summary header text (adx_validationsummaryheadertext) replaces the platform default.
  const summaryHeaderText = escape(
    formLabel(fieldOf(componentMetadata, 'validationsummaryheadertext'), '') ||
      'The form could not be submitted for the following reasons:',
  );
  // The client validators' header text; the answer to a refused post has it with double quotes. The form's script makes
  // that summary focusable and changes its roles once the page has loaded (setValidationSummaryFocus).
  const summaryHeader = `<h2 class='validation-header'><span role='presentation' class='fa fa-info-circle'></span> ${summaryHeaderText}</h2>`;
  const postbackSummaryHeader = `<h2 class="validation-header"><span role="presentation" class="fa fa-info-circle"></span> ${summaryHeaderText}</h2>`;
  const layoutConfig = {
    EntityName: schema.entity,
    // The Bootstrap 5 platform renders the empty GUID as the layout id.
    Id: bs.v5 ? EMPTY_GUID : (definition?.id ?? null),
    SubmitActionLink: {
      Modal: {},
      Type: 0,
      Enabled: false,
      ShowModal: 0,
      FilterCriteriaId: '00000000-0000-0000-0000-000000000000',
    },
    PreviousActionLink: {
      Type: 0,
      Enabled: false,
      ShowModal: 0,
      FilterCriteriaId: '00000000-0000-0000-0000-000000000000',
    },
    NextActionLink: { Type: 0, Enabled: false, ShowModal: 0, FilterCriteriaId: '00000000-0000-0000-0000-000000000000' },
    CreateRelatedRecordActionLink: createRelatedLink ?? {
      Modal: {},
      Type: 0,
      Enabled: false,
      ShowModal: 0,
      FilterCriteriaId: '00000000-0000-0000-0000-000000000000',
    },
    ...serviceActionLinks,
    // The multistep control reports false whatever the step's setting.
    EnableEntityPermissions: kind !== 'webform' && fieldOf(componentMetadata, 'entitypermissionsenabled') !== false,
    LanguageCode: 0,
    EnableActions: false,
    ShowActionButtonContainer: 0,
    AutoGenerateSteps: truthy(fieldOf(componentMetadata, 'autogeneratesteps')),
  };
  // ASP.NET HiddenField: an empty value renders no value attribute (an insert form's EntityID).
  const hidden = (suffix, valueText) =>
    `<input type="hidden" name="${attr(ids.names.replace(/\$$/, ''))}$${attr(ids.view)}_${suffix}" id="${attr(ids.view)}_${suffix}"${valueAttr(valueText)}>`;
  const instructions = formLabel(fieldOf(componentMetadata, 'instructions'), '');
  // Bootstrap 5 names the panel after the side it takes: right of a left indicator.
  let panelClass = 'crmEntityFormView';
  if (kind === 'webform' && bs.v5)
    panelClass =
      { left: 'crmEntityFormView right col-lg-10 order-1', right: 'crmEntityFormView left col-lg-10' }[
        progress?.position
      ] ?? 'crmEntityFormView';
  else if (kind === 'webform' && progress?.position === 'left') panelClass = 'crmEntityFormView left';
  else if (kind === 'webform' && progress?.position === 'right') panelClass = 'crmEntityFormView right';
  // A postback render (saved, failed or invalid) repeats the view's class, except on a form that
  // sets an entity reference (one observed item-edit form is an
  // unexplained exception).
  let entityFormClass = 'entity-form';
  if (readOnly) entityFormClass = 'form-readonly entity-form';
  else if (restoredPostback) entityFormClass = 'entity-form entity-form';
  // Auto-generated steps: WebForms submit buttons after the tab (an empty __EVENTTARGET and
  // the button's own name=value pair); Previous skips validation. The Previous button markup is a guess.
  let stepButtons = '';
  // A configured NextAction or PreviousAction (legacy FormConfiguration.SetFormActions with auto-generated steps) gives its
  // step button its label and class; without one the form's next/previous button fields apply.
  const stepAction = (type) => configuredActions.find((action) => action.Type === type);
  const stepText = (type, field, fallback) =>
    formLabel(stepAction(type)?.ButtonLabel, '') || formLabel(fieldOf(componentMetadata, field), fallback);
  const stepCss = (type, field, fallback) =>
    stepAction(type)?.ButtonCssClass || fieldOf(componentMetadata, field) || fallback;
  if (autoSteps) {
    const stepButton = (button, text, css, validate) =>
      `<input type="submit" name="${attr(ids.names)}${button}" value="${attr(text)}" onclick="javascript:WebForm_DoPostBackWithOptions(new WebForm_PostBackOptions(&quot;${attr(jsText(ids.names))}${attr(jsText(button))}&quot;, &quot;&quot;, ${validate}, &quot;&quot;, &quot;&quot;, false, false))" id="${button}" class="${attr(css)} form-action-container-left">`;
    if (autoSteps.index > 0) {
      renderedActions.push({ button: 'PreviousButton', action: 'tab', actionIndex: autoSteps.index - 1, view: true });
      stepButtons += stepButton(
        'PreviousButton',
        stepText('PreviousAction', 'previousbuttontext', 'Previous'),
        stepCss('PreviousAction', 'previousbuttoncssclass', 'btn btn-default'),
        false,
      );
    }
    if (autoSteps.index < autoSteps.tabs.length - 1) {
      renderedActions.push({ button: 'NextButton', action: 'tab', actionIndex: autoSteps.index + 1, view: true });
      stepButtons += stepButton(
        'NextButton',
        stepText('NextAction', 'nextbuttontext', 'Next'),
        stepCss('NextAction', 'nextbuttoncssclass', 'btn btn-primary'),
        true,
      );
    }
  }
  // An editable basic or multistep form carries the platform's off-screen honeypot box. The platform names it with a
  // per-render token; the local token is derived from the form and record so renders stay repeatable.
  const trap = createHash('sha256')
    .update(`${definition?.id ?? name}:${id ?? ''}`)
    .digest('hex')
    .slice(0, 8);
  // A captcha shown to this visitor (adx_captcharequired, and adx_showcaptchaforauthenticatedusers
  // for a signed-in one) registers the RadCaptcha script resources with the page's ScriptManager,
  // even when the form stops before the captcha renders (including the
  // captcha-for-everyone basic form); the control follows the honeypot box with its validator.
  const signedIn = Boolean(identity?.contactId ?? identity?.id);
  const captchaShown =
    truthy(fieldOf(componentMetadata, 'captcharequired')) &&
    (!signedIn || truthy(fieldOf(componentMetadata, 'showcaptchaforauthenticatedusers')));
  const captchaInvalid = Boolean(postback?.validationErrors?.some((item) => item.field === 'captcha'));
  const captchaVisible = captchaShown && !readOnly && !autoSteps;
  const captchaUnique = `${ids.names}captcha`;
  const issueOnResponse =
    context.request?.method !== 'POST' || postback?.validationErrors?.length || postback?.outcome?.type === 'error';
  const fixtureCaptcha =
    captchaVisible && issueOnResponse
      ? options.issueCaptcha?.({ kind, formId: definition?.id ?? name, stepId: schema.stepId })
      : null;
  let captchaHtml = '';
  if (fixtureCaptcha) captchaHtml = renderFixtureCaptcha(captchaUnique, fixtureCaptcha);
  else if (captchaVisible)
    captchaHtml = captchaControl(
      captchaUnique,
      new URL(context.request?.url ?? 'http://localhost/').pathname,
      captchaInvalid,
    );
  if (captchaHtml)
    validators.push({
      id: `${ids.names.replaceAll('$', '_')}captcha_ctl00`,
      errormessage: CAPTCHA_ERROR,
      display: 'None',
      ...(captchaInvalid ? { isvalid: 'False' } : {}),
      evaluationfunction: 'CustomValidatorEvaluateIsValid',
    });
  const honeypot =
    !readOnly && !autoSteps
      ? `<div class="frm-g-${trap}" style="position:absolute;left:-9999px;top:-9999px;opacity:0;height:0;overflow:hidden;" aria-hidden="true"><label for="frm_pref_${trap}">Leave this field blank</label><input name="${attr(ids.names)}frm_pref_${trap}" type="text" id="frm_pref_${trap}" tabindex="-1" autocomplete="off"></div>${captchaHtml}`
      : '';
  // The entity form view; a reference entity read-only view (options.referenceForm) renders the
  // the "read-only" class and an empty layout configuration, and is returned on its own.
  const viewHtml = `<div id="${attr(ids.view)}" class="${entityFormClass}${options.referenceForm ? (options.referenceForm.className ?? ' read-only') : ''}"${readOnly ? ' readonly="readonly"' : ''}>${hidden('EntityName', schema.entity)}${hidden('EntityID', id ? canonicalId(id) : '')}${hidden('EntityState', scalarValue(record?.statecode) ?? '')}${hidden('EntityStatus', scalarValue(record?.statuscode) ?? '')}<span id="${attr(ids.view)}_EntityLayoutConfig"${formLayoutAttribute(options.referenceForm, layoutConfig)}></span><div id="${attr(summaryId)}" class="${attr(fieldOf(componentMetadata, 'validationsummarycssclass') || 'validation-summary alert alert-error alert-danger alert-block')}" role="alert"${postback?.validationErrors ? '' : ' style="display:none;"'}${readOnly ? ' readonly="readonly"' : ''}>${validationSummaryMarkup(postback, postbackSummaryHeader, linksEnabled)}</div>${nativeFieldRefusalSummary(ids.view, pcfRefusals)}${layoutHtml}${truncated ? '' : attachHtml + stepButtons + honeypot + '</div>'}`;
  if (options.referenceForm) return { html: viewHtml, controls: placed };
  // ActionButtonPlacement 0 puts a basic form's action row above the form view.
  // Actions above the view leave the empty action container below it.
  const EMPTY_ACTIONS = '<div class="actions"></div>';
  const actionsAbove =
    kind === 'entityform' &&
    !truncated &&
    actionsHtml.startsWith('<div class="row form-custom-actions">') &&
    Number(
      settingsJson(portalField(componentMetadata ?? {}, 'settings') ?? '', 'form settings')?.ActionButtonPlacement,
    ) === 0;
  let formHtml = `<div id="${attr(ids.panel)}" class="${panelClass}" data-form-name="${attr(kind === 'webform' ? (definition?.name ?? schema.formName ?? name) : (schema.formName ?? schema.title ?? name))}"${defaultButtonAttribute(defaultButton)}>${formActionsAtTop(actionsAbove, actionsHtml)}${referenceHtml}${viewHtml}${formTrailingActions(truncated, actionsAbove, EMPTY_ACTIONS, actionsHtml)}`;
  if (truncated) formHtml = formHtml.replace(TRUNCATED_ACTIONS, () => actionsHtml);
  if (postback?.outcome?.type === 'message') {
    const message = bs.v5
      ? `<div id="MessagePanel" class="${SUCCESS_PANEL_V5}" role="alert">${messageCloseButton(ids.buttons, bs, group)}<span id="MessageLabel">${postback.outcome.message}</span></div>`
      : `<div id="MessagePanel" class="message alert alert-info success alert alert-success success alert alert-success" role="alert"><span id="MessageLabel">${postback.outcome.message}</span></div>`;
    formHtml = message + (postback.outcome.hideForm !== false ? '' : formHtml);
  }
  if (postback?.outcome?.type === 'error')
    formHtml =
      formErrorPanel(postback.outcome, {
        // The panel of a multistep form has no close button (recorded 2026-12-24, two runs).
        closeButton: kind === 'webform' ? '' : messageCloseButton(ids.buttons, bs, group),
      }) + formHtml;
  const progressTop = progress && progress.position !== 'bottom' ? progress.html : '';
  const progressBottom = progress?.position === 'bottom' ? progress.html : '';
  // Native order: validation runtime and default hook before the control, custom
  // JavaScript first inside the control, validator expandos after the markup.
  const runtime = kind === 'webform' ? '' : ENTITY_FORM_CLIENT_VALIDATE;
  if (options.onNativePostbackDescriptor) {
    const editable = fields.filter(
      (field) =>
        renderedFields.has(field.name) &&
        !pcfUnposted.has(field.name) &&
        !field.readOnly &&
        !field.ownerHidden &&
        !field.disabled,
    );
    const writable = editable.filter((field) => !['file', 'image'].includes(field.control));
    const descriptor = nativeFormPostbackDescriptor({
      kind,
      formId: definition?.id ?? name,
      fields: writable.map((field) => {
        if (pcfFields.has(field.name)) return { ...field, control: 'pcf' };
        return { ...field, control: controlForSubmit(field), numberLocale: numberBoxLocale(field) };
      }),
      // Their files are parts of the post, not values; a record that is not created yet takes none.
      fileColumns: id ? editable.filter((field) => ['file', 'image'].includes(field.control)) : [],
      actions: renderedActions,
      modal,
      pageControl,
      numberLocales: numberLocales(),
    });
    Object.freeze(descriptor.ids);
    Object.freeze(descriptor.numberLocales);
    for (const field of descriptor.fields) Object.freeze(field);
    for (const action of descriptor.actions) Object.freeze(action);
    Object.freeze(descriptor.fields);
    Object.freeze(descriptor.actions);
    Object.freeze(descriptor);
    const resolved = nativeFormSubmissionContext({
      kind,
      formId: definition?.id ?? name,
      entity: schema.entity,
      mode,
      recordId: id ? canonicalId(id) : null,
      stepId: schema.stepId ?? null,
      sessionId: session?.id ?? null,
      recordQueryName: queryName,
    });
    // The callback is an internal request collector. Its return value cannot change HTML,
    // and only the service-resolved context accompanies the successful-control names.
    await options.onNativePostbackDescriptor(Object.freeze({ descriptor, context: resolved }));
  }
  // The auto-generated step state travels in __VIEWSTATE (lib/platform-manifest.mjs webFormsForm
  // moves the attribute into the hidden field): the tab index and the earlier tabs' posted values.
  const viewState = autoSteps
    ? ` data-pp-viewstate="${attr(encodeNativeViewState({ form: definition?.id ?? name, autoStep: autoSteps.index, values: Object.fromEntries(Object.entries(postback?.values ?? {}).filter(([, value]) => typeof value === 'string')), lookups: postback?.lookups }))}"`
    : '';
  // adx_savechangeswarningonclose: the multistep control's confirm-on-exit fields after the
  // instructions; webform.js prompts with the message on unload.
  const confirmOnExit =
    kind === 'webform' && truthy(fieldOf(definition?.metadata ?? {}, 'savechangeswarningonclose'))
      ? `<input type="hidden" name="${attr(ids.buttons)}confirmOnExit" id="confirmOnExit" value="true"><input type="hidden" name="${attr(ids.buttons)}confirmOnExitMessage" id="confirmOnExitMessage" value="${attr(formLabel(fieldOf(definition?.metadata ?? {}, 'savechangeswarningmessage'), ''))}">`
      : '';
  // An inline Bootstrap 3 form with stacked content sits directly in the author's container.
  // Keep the grid row for attached forms and for layouts with side-by-side progress columns.
  const progressAtSide = progress?.position === 'left' || progress?.position === 'right';
  const formRow = kind === 'webform' && (bs.v5 || pageControl || progressAtSide);
  const beforeProgress = `${runtime}<!--pp-native-form-->${captchaShown && !fixtureCaptcha ? CAPTCHA_MARKER : ''}<div id="${attr(ids.wrapper)}"${viewState}>${formStartupMarkup(script)}<script type="application/json" data-paqvilo-mirage-form-config>${json(submitConfig)}</script>${formRow ? '<div class="row">' : ''}`;
  // F7 recorded the documents alert outside the page's forms without its exact place; it leads the form content here.
  const formContent = `${documentsFailure}${formInstructionsMarkup(instructions)}${confirmOnExit}${formHtml}`;
  if (progress && (progressTop || (!truncated && progressBottom))) {
    const offset = beforeProgress.length + (progressTop ? 0 : formContent.length);
    for (const binding of progress.bindings ?? [])
      options.onProgressRendered?.({ ...binding, start: offset + binding.start, end: offset + binding.end });
  }
  return (
    beforeProgress +
    progressTop +
    formContent +
    (truncated ? '' : progressBottom) +
    `${formRow && !truncated ? '</div>' : ''}${validatorStartupScript(validators, summaryId, summaryHeader, group)}${richTextReady}${managedReady}${truncated ? RENDER_ABORT_MARKER : '</div>'}`
  );
}

function quickFormMarkup(cell, bs, readOnly, src, path, formName, { target, relatedId }) {
  if (bs.v5) {
    let label = '';
    if (cell.label) {
      const readonlyAttribute = readOnly ? ' readonly="readonly"' : '';
      label = `<label for="${attr(cell.id)}" class="field-label"${readonlyAttribute}>${renderFormLabel(cell.label)}</label>`;
    }
    return `<div class="${bs.info}">${label}</div><div class="control"><iframe src="${attr(src)}" id="${attr(cell.id)}" tabindex="${relatedId ? 0 : -1}" class="quickform" data-path="${attr(path)}" data-controlid="${attr(cell.id)}" data-formname="${attr(formName)}" data-lookup-element="${attr(cell.lookup)}" role="presentation"></iframe></div>`;
  }
  return `<div class="info"></div><div class="control"><iframe src="${attr(src)}" id="${attr(cell.id)}" tabindex="0" class="quickform" data-path="${attr(path)}" data-controlid="${attr(cell.id)}" data-formname="${attr(formName)}" data-lookup-element="${attr(cell.lookup)}" data-entityname="${attr(cell.entity)}" data-entityprimarykeyname="${attr(target.idColumn)}" role="presentation" scrolling="no" title="${attr(cell.label ?? cell.id)}"></iframe></div>`;
}

/**
 * A signed-in contact's multistep page reads the contact's latest active adx_webformsession of the form
 * (form-read-messages.mjs; enhanced data model, where the session names the form by mspp_webformid). Mirage routes from
 * its own session bookkeeping; the read is the platform's, so read steps on the table observe it. It runs once the
 * table is in the data (the first session row adds it) and not on the first render of a postback.
 */
async function activeSessionRead({ portal, store, readProvider, definition, identity, context, options }) {
  const contactId = canonicalId(identity?.contactId ?? identity?.id);
  if (!contactId || !definition?.id || readProvider?.sendsFormReadMessages !== true) return;
  if (portal.dataModel === 'standard' || portal.format === 'standard') return;
  if (context.request?.method === 'POST' && !options.nativePostbackState) return;
  if (!store?.state?.mappings?.adx_webformsession) return;
  await readProvider.fetchXml(activeSessionFetch(canonicalId(definition.id), contactId), identity);
}

/**
 * The record reads of a form page, as the hosted form sends them (form-read-messages.mjs). The first render of a
 * postback only collects the page's forms: the hosted page reads nothing then, so that read runs no read steps. The
 * form renders the record Mirage reads for it; its absence and its permission refusal stay that read's.
 */
async function formRecordReads({ kind, readProvider, entity, mapping, id, identity, options, context }) {
  const postback = context.request?.method === 'POST';
  await readProvider.assertRecordCheck?.(entity, id, identity);
  // A provider that does not run the portal read pipeline (a library caller's own reader) reads the record once.
  if (readProvider.sendsFormReadMessages !== true) return (await readProvider.get(entity, id, identity)) ?? null;
  if (postback && !options.nativePostbackState)
    return (await readProvider.get(entity, id, identity, { skipPluginRead: true })) ?? null;
  if (kind === 'webform') {
    const record = (await readProvider.get(entity, id, identity, { skipPluginRead: true })) ?? null;
    if (!record) return record;
    for (const fetch of stepRecordFetches(entity, mapping.idColumn, id)) await readProvider.fetchXml(fetch, identity);
    return record;
  }
  const record = (await readProvider.get(entity, id, identity)) ?? null;
  if (!record) return record;
  await readProvider.fetchXml(formDataFetch(entity, mapping.idColumn, id), identity);
  // The edit page's one-row read; the postback re-render does not send it.
  if (!postback)
    await readProvider.query(entity, { $filter: recordIdFilter(mapping.idColumn, canonicalId(id)), $top: 1 }, identity);
  return record;
}

function formLayoutAttribute(referenceForm, layoutConfig) {
  if (referenceForm) return '';
  return ` data-form-layout="${attr(JSON.stringify(layoutConfig))}"`;
}

export function validationSummaryMarkup(errors, summaryHeader, linksEnabled) {
  if (!errors?.validationErrors) return '';
  return (
    summaryHeader +
    '<ul>' +
    errors.validationErrors.map((item) => validationSummaryItem(item, linksEnabled)).join('') +
    '</ul>'
  );
}

function validationSummaryItem(item, linksEnabled) {
  if (item.field === 'captcha')
    return `<li><a href='#captcha' onclick='javascript:scrollToAndFocusCapatch();return false;'>${escape(item.message)}</a></li>`;
  // An entry of the save itself, not of a field, has no link (recorded 2026-12-22: a lookup's unreadable record).
  if (!item.field) return `<li>${item.message}</li>`;
  return `<li>${summaryLink(item.field, item.message, linksEnabled)}</li>`;
}

function defaultButtonAttribute(defaultButton) {
  if (!defaultButton) return '';
  return ` onkeypress="javascript:return WebForm_FireDefaultButton(event, '${defaultButton}')"`;
}

function formActionsAtTop(actionsAbove, actionsHtml) {
  if (!actionsAbove) return '';
  return actionsHtml;
}

function formTrailingActions(truncated, actionsAbove, emptyActions, actionsHtml) {
  if (truncated) return '';
  return (actionsAbove ? emptyActions : actionsHtml) + '</div>';
}

function formInstructionsMarkup(instructions) {
  if (!instructions) return '';
  return `<div class="instructions">${instructions}</div>`;
}

function formStartupMarkup(script) {
  if (!script) return '';
  return `<span><script type="text/javascript">${script}</script></span>`;
}

function tabNameAttribute(name) {
  if (!name) return '';
  return ` data-name="${attr(name)}"`;
}

function tabColumnWidthAttribute(width) {
  if (!width) return '';
  return ` style="width:${attr(width)};"`;
}

// The geolocation mapping fields a basic form with geolocation draws in its section_map section, in the platform's
// order, with the neighbourhood field's platform default (captured, paqvilo-developer hosted-f2 summary-F2 LIST-02c,
// runs a and b). The page also loads the Bing Maps control and /xrm-adx/js/bingmap.js (platform-manifest.mjs); the
// platform's Content Security Policy blocks the control, so a post saves the address without latitude and longitude.
const GEOLOCATION_FIELDS = [
  ['geolocation_latitudefieldname', 'geolocation_latitudefieldname'],
  ['geolocation_longitudefieldname', 'geolocation_longitudefieldname'],
  ['geolocation_addresslinefieldname', 'geolocation_addresslinefieldname'],
  ['geolocation_neighbourhoodfieldname', 'geolocation_neighborhoodfieldname', 'adx_location_neighorhood'],
  ['geolocation_cityfieldname', 'geolocation_cityfieldname'],
  ['geolocation_countyfieldname', 'geolocation_countyfieldname'],
  ['geolocation_statefieldname', 'geolocation_statefieldname'],
  ['geolocation_countryfieldname', 'geolocation_countryfieldname'],
  ['geolocation_portalcodefieldname', 'geolocation_postalcodefieldname'],
  ['geolocation_formattedlocationfieldname', 'geolocation_formattedaddressfieldname'],
];
// The map section is the one named section_map or ending with section_map, the name the form engine looks for (Learn,
// add-geolocation "Form customization"); its fields need not be in it (the captured form's map section was empty). The
// Bing Maps REST URL and key are the Bingmaps/restURL and Bingmaps/credentials site settings (Learn, same page; the
// captured default ends with a slash).
function geolocationFields(metadata, ids, settings = {}) {
  if (!truthy(fieldOf(metadata, 'geolocation_enabled'))) return '';
  const hidden = (id, value) => {
    const valueAttribute = value == null || value === '' ? '' : ` value="${attr(value)}"`;
    return `<input type="hidden" name="${attr(ids.names + id)}" id="${id}"${valueAttribute}>`;
  };
  const fields = GEOLOCATION_FIELDS.map(([id, setting, fallback]) =>
    hidden(id, fieldOf(metadata, setting) || fallback),
  );
  return `<!--pp-geolocation-form--><div>${fields.join('')}${hidden('bingmapsresturl', portalField(settings ?? {}, 'Bingmaps/restURL', '') || 'https://dev.virtualearth.net/REST/v1/Locations/')}${hidden('bingmapscredentials', portalField(settings ?? {}, 'Bingmaps/credentials', ''))}</div>`;
}

function sectionLegend(showLabel, label) {
  if (!showLabel) return '';
  return `<legend class="section-title"><h3>${renderFormLabel(label)}</h3></legend>`;
}

function sectionNameAttribute(name) {
  if (!name) return '';
  return ` data-name="${attr(name)}"`;
}

function sectionColumnWidths(widths) {
  return widths.map((width) => `<col style="width:${width}%;">`).join('');
}

function fileUploadMessageAttribute(message, name) {
  if (!message) return '';
  return ` ${name}="${attr(message)}"`;
}

function controlForSubmit(field) {
  switch (field.control) {
    case 'lookup':
      return 'lookup';
    case 'boolean': {
      const classId = canonicalId(field.controlClassId);
      if (field.controlStyle === 100000007) return 'checkbox';
      if (classId === DROPDOWN_CLASS) return 'boolean-dropdown';
      if (classId === RADIO_CLASS) return 'boolean-radio';
      return 'checkbox';
    }
    case 'picklist':
      return [100000000, 100000001].includes(field.controlStyle) ? 'picklist-radio' : 'picklist';
    case 'integer':
    case 'decimal':
    case 'double':
    case 'money':
      return 'number';
    case 'multiselect':
      return 'multiselect';
    case 'datetime':
      return 'datetime';
    case 'richtext':
      return 'richtext';
    default:
      return 'text';
  }
}

// The platform posts the form's note attachment settings back with an added note as a
// server-encrypted blob (data-attachmentsettings, different on every render). Mirage sends a
// stable, readable token of the same settings instead: base64 JSON marked as local.
const NOTE_ATTACHMENT_KEYS = [
  'DisplayAttachFile',
  'AcceptMimeTypes',
  'RestrictMimeTypes',
  'MaximumFileSize',
  'FileAttachmentLocation',
];
function noteAttachmentToken(formId, settings) {
  return base64Json({
    paqvilo: 'mirage-note-attachment-settings',
    form: canonicalId(formId) || String(formId ?? ''),
    ...Object.fromEntries(
      NOTE_ATTACHMENT_KEYS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]]),
    ),
  });
}

const timelineMetadata = (rows) => metadataFor(rows, TIMELINE_METADATA_TYPE, () => true);
const notesMetadata = (rows) => metadataFor(rows, 100000005, () => true);

/** The settings of a notes control. A timeline reads its own metadata only, never the Notes metadata (recorded, two runs). */
function notesControlSettings(rows, timeline) {
  return timeline
    ? settingsJson(fieldOf(timelineMetadata(rows), 'timeline_settings'))
    : settingsJson(fieldOf(notesMetadata(rows), 'notes_settings'));
}

const notesCellSettings = (rows, cell, timeline) => ({ ...cell.settings, ...notesControlSettings(rows, timeline) });
/** Whether a notes control is the activity timeline: it lists the record's activities and adds portal comments, not notes. */
export const isTimelineCell = (cell) =>
  cell.type === 'notes' && String(cell.defaultTab ?? '').toLowerCase() === 'activitiestab';

/**
 * The rules for the files of a timeline comment from the form's metadata as it is now, or null for a timeline that offers
 * no Add. The files of a timeline that only its local cell settings describe stay unchecked.
 */
export function timelineCommentRules({ portal, kind, definition, stepId, cell, lcid }) {
  const rows = formMetadataRows(portal, kind === 'webform' ? null : definition, stepId);
  const settings = notesCellSettings(rows, cell, true);
  if (settings.CreateEnabled !== true) return null;
  const language = requestLanguage({ __language: { lcid } }, portal);
  const rules = timelineFileRules(settings, (value, fallback) => formText(value, fallback, language));
  return timelineMetadata(rows) ? rules : { ...rules, restrict: false, maximumSize: 0 };
}

/** Whether a basic form still has Timeline metadata, also when it offers no Add any more. */
export const hasTimelineMetadata = (portal, definition) =>
  Boolean(timelineMetadata(formMetadataRows(portal, definition, null)));

const TIMELINE_ADD_LABEL = 'Add a Comment';
/** The texts and the file field of the add dialog; a timeline's come from CreateDialog (recorded 2026-12-24, two runs). */
function noteAddDialog(settings, timeline, language) {
  if (!timeline) return null;
  const dialog = settings.CreateDialog ?? {};
  const text = (name, fallback) => formText(dialog[name], fallback, language);
  return {
    title: text('Title', TIMELINE_ADD_LABEL),
    field: text('NoteFieldLabel', 'Comment'),
    file: dialog.DisplayAttachFile === false ? null : text('AttachFileLabel', 'Attach a file'),
    submit: text('PrimaryButtonText', 'Submit'),
    close: text('CloseButtonText', 'Cancel'),
  };
}
function renderNotesControl({
  record,
  id,
  entity,
  websiteId,
  settings,
  label,
  language = {},
  bs = BOOTSTRAP_MARKUP.BootstrapV3,
  rowspan,
  timeline = false,
  rich = false,
  richTextCompatibility = false,
  controlId = 'notescontrol',
}) {
  const info = notesInfoMarkup(bs, label);
  if (!id) return `${info}<div class="control"><div id="notescontrol"></div></div>`;
  const page = (name, fallback) => formText(settings?.[name], fallback, language);
  // Notes are read-only without a Notes metadata record.
  const addEnabled = settings.CreateEnabled === true;
  const urls = notesServiceUrls(websiteId, timeline);
  const editor = rich ? noteRichTextEditors(controlId, richTextCompatibility) : null;
  const addDialog = noteAddDialog(settings, timeline, language);
  if (bs.v5)
    return `${info}<div class="control"><div id="notescontrol">${notesControlV5({ record, id, entity, websiteId, settings, page, addEnabled, bs, rowspan, urls, editor, timeline, addDialog })}</div></div>`;
  return `${info}<div class="control"><div id="notescontrol"><div class="col-md-8 entity-notes" data-url-get="${urls.get}" data-url-add="${urls.add}" data-url-edit="${urls.edit}" data-url-delete="${urls.delete}" data-url-get-attachments=""${timeline ? ' data-is-timeline="True"' + attachmentAttribute(settings) : ''}${editor ? ' data-rte-enabled="True"' : ''} data-add-enabled="${addEnabled ? 'True' : 'False'}" data-edit-enabled="${settings.EditEnabled === true ? 'True' : 'False'}" data-delete-enabled="${settings.DeleteEnabled === true ? 'True' : 'False'}" data-use-scrolling-pagination="False" data-hide-field-label="False" data-orders='[{"Attribute":"createdon","Alias":null,"Direction":null}]' data-target="${attr(JSON.stringify({ Id: canonicalId(id), LogicalName: entity, Name: record?.name ?? null }))}" data-pagesize="${Number(settings.PageSize) || 10}"><div class="notes-empty message"><div class="alert alert-block alert-info">${escape(page('EmptyMessage', 'There are no notes to display.'))}</div></div><div class="notes-access-denied message"><div class="alert alert-block alert-danger">You don't have permissions to view these notes.</div></div><div class="notes-error message"><div class="alert alert-block alert-danger">An error occurred while loading notes.<span class="details"></span></div></div><div class="notes-loading message text-center"><span class="fa fa-spinner fa-spin" aria-hidden="true"></span> Loading...</div><div class="notes" tabindex="0"></div><div class="note-actions row"><div class="col-sm-3">${legacyNotesAddLink(addEnabled, page('AddNoteButtonLabel', timeline ? TIMELINE_ADD_LABEL : 'Add a note'))}</div><div class="notes-pagination col-sm-9" data-pages="1" data-pagesize="${Number(settings.PageSize) || 10}" data-current-page="1"></div></div>${legacyAddDialog(bs, editor?.add, addDialog ?? undefined)}${legacyNoteDialog(bs, 'edit', editor?.edit)}${legacyNoteDialog(bs, 'delete')}${editor?.script ?? ''}</div></div></div>`;
}

// The notes services, or the activity timeline's (the platform's default portal route, EntityActivity/GetActivities),
// which neither adds notes nor edits them here.
const COMMENT_RIGHTS = ['create', 'append', 'appendTo'];

/** The rights that the visitor lacks to comment on the record: Create and Append on the comment, AppendTo on the record. */
export function missingCommentRights(store, entity, id, record, identity) {
  if (typeof store?.allowed !== 'function' || !record) return COMMENT_RIGHTS;
  try {
    store.resolveMapping(PORTAL_COMMENT_TABLE);
  } catch {
    return COMMENT_RIGHTS;
  }
  const comment = { regardingobjectid: { id: canonicalId(id), logical_name: entity } };
  return COMMENT_RIGHTS.filter((right) =>
    right === 'appendTo'
      ? !store.allowed(entity, right, record, identity)
      : !store.allowed(PORTAL_COMMENT_TABLE, right, comment, identity),
  );
}

function notesServiceUrls(websiteId, timeline) {
  // The timeline adds portal comments through EntityActivity/AddPortalComment (recorded 2026-12-24, two runs) and neither
  // edits nor deletes (the open-sourced portal's NotesControlTemplate).
  if (timeline)
    return {
      get: `/_portal/${websiteId}/EntityActivity/GetActivities`,
      add: `/_portal/${websiteId}/EntityActivity/AddPortalComment`,
      edit: '',
      delete: '',
    };
  return {
    get: `/_services/entity-notes/${websiteId}`,
    add: `/_services/entity-form-addnote/${websiteId}`,
    edit: `/_services/entity-form-updatenote/${websiteId}`,
    delete: `/_services/entity-form-deletenote/${websiteId}`,
  };
}

/**
 * Timeline/RTEEnabled: the add and edit dialogs edit the note with the rich text editor the form's rich text columns
 * use (native CKEditor, or the compatibility editor), mounted by the same runtime. The hidden textarea named text
 * keeps the editor's HTML for the notes client.
 */
function noteRichTextEditors(controlId, compatibility) {
  const field = (kind) => {
    const fieldId = `${controlId}_${kind}note_text`;
    return {
      fieldId,
      markup: `<input type="hidden" id="${attr(fieldId)}" value="&quot;&quot;" data-sim-richtext-value><div id="PcfControl_${attr(fieldId)}" data-sim-richtext-editor data-sim-note-editor data-field="${attr(fieldId)}"><textarea id="${attr(fieldId)}_editor" name="text" aria-label="Note"></textarea><p role="alert" data-sim-richtext-error hidden></p></div>`,
    };
  };
  const add = field('add'),
    edit = field('edit');
  const settings = Object.fromEntries(
    [add, edit].map(({ fieldId }) => [fieldId, { configuration: {}, configUrl: null, compatibility }]),
  );
  return { add: add.markup, edit: edit.markup, script: `<script>${clientRichTextRuntime(settings)}</script>` };
}

function notesInfoMarkup(bs, label) {
  const infoClass = bs.info;
  if (label === null) return `<div class="${infoClass}"></div>`;
  return `<div class="${infoClass}"><label for="notescontrol">${escape(label ?? 'Notes')}</label></div>`;
}

function legacyNotesAddLink(addEnabled, label) {
  if (!addEnabled) return '';
  return `<a class="btn btn-default addnote" href="#">${escape(label)}</a>`;
}

const attachmentAttribute = (settings) =>
  settings.attachmentToken ? ` data-attachmentsettings="${attr(settings.attachmentToken)}"` : '';

const LEGACY_ADD_NOTE = {
  title: 'Add a note',
  field: 'Note',
  file: 'Attach a file',
  submit: 'Add Note',
  close: 'Cancel',
};
function legacyAddDialog(bs, richField, dialog = LEGACY_ADD_NOTE) {
  const { title, field, file, submit, close } = dialog;
  const multiple = dialog === LEGACY_ADD_NOTE ? '' : ' multiple="multiple"';
  const fileRow = file
    ? `<div class="form-group"><label class="col-sm-3 control-label" for="note-file">${escape(file)}</label><div class="col-sm-9 form-control-static"><input id="note-file"${multiple} name="file" type="file"></div></div>`
    : '';
  return nativeModal({
    bs,
    className: 'modal-addnote',
    title: escape(title),
    body: `<div class="addnote form-horizontal"><div class="form-group"><label id="note_label" class="col-sm-3 control-label required" for="note-text">${escape(field)}</label><div class="col-sm-9">${richField ?? '<textarea id="note-text" name="text" class="form-control" cols="20" rows="6"></textarea>'}</div></div>${fileRow}</div>`,
    footer: `<button class="primary btn btn-primary" type="button">${escape(submit)}</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">${escape(close)}</button>`,
  });
}

function legacyNoteDialog(bs, kind, richField = null) {
  if (kind === 'edit')
    return nativeModal({
      bs,
      className: 'modal-editnote',
      title: 'Edit note',
      body: `<div class="editnote form-horizontal"><div class="form-group"><label class="col-sm-3 control-label required" for="note-edit-text">Note</label><div class="col-sm-9">${richField ?? '<textarea id="note-edit-text" name="text" class="form-control" cols="20" rows="6"></textarea>'}</div></div><div class="form-group"><label class="col-sm-3 control-label" for="note-edit-file">Attach a file</label><div class="col-sm-9 form-control-static"><input id="note-edit-file" name="file" type="file"></div></div></div>`,
      footer: `<button class="primary btn btn-primary" type="button">Update Note</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">Cancel</button>`,
    });
  return nativeModal({
    bs,
    className: 'modal-delete modal-deletenote',
    title: 'Delete note',
    body: 'Are you sure you want to delete this note?',
    footer: `<button class="primary btn btn-primary" type="button">Delete</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">Cancel</button>`,
  });
}

// The platform's notes list template (Handlebars), rendered into the control as a script element.
const notesTemplateV5 = ({ toolbar, privacyLabel }) =>
  `<script id="notes-template" type="text/x-handlebars-template">{{#each Records}}<div class="note" data-attachmentfilename="{{AttachmentFileName}}" data-attachmentfilesize="{{AttachmentSizeDisplay}}" data-attachmentisimage="{{AttachmentIsImage}}" data-attachmenturl="{{AttachmentUrlWithTimeStamp}}" data-candelete="{{CanDelete}}" data-canedit="{{CanWrite}}" data-hasattachment="{{HasAttachment}}" data-id="{{Id}}" data-isprivate="{{IsPrivate}}" data-subject="{{Subject}}" data-unformattedtext="{{UnformattedText}}"><div class="row"><div class="col-md-3&#32;metadata"><div class="postedon" tabindex="0"><abbr class="timeago" data-datetime="{{CreatedOnDisplay}}" title="{{CreatedOnDisplay}}">{{CreatedOnDisplay}}</abbr></div>{{#if PostedByName}}<div class="createdby&#32;text-muted">{{PostedByName}}</div>{{/if}}{{#if IsPrivate}}<div class="label&#32;label-warning">${privacyLabel}</div>{{/if}}</div><div class="col-md-9&#32;content">${notesToolbarMarkup(toolbar)}<div class="text" tabindex="1">{{{UnformattedText}}}</div>{{#if HasAttachment}}<div class="attachment&#32;alert&#32;alert-block&#32;clearfix">{{#if AttachmentIsImage}}<div class="img&#32;float-start"><a class="thumbnail" href="{{AttachmentUrlWithTimeStamp}}" target="_blank"><img alt="{{AttachmentFileName}}" class="img-thumbnail" src="{{AttachmentUrlWithTimeStamp}}"></img></a></div>{{/if}}<div class="link&#32;float-start"><span class='fa fa-file' aria-hidden='true'></span> <a href="{{AttachmentUrlWithTimeStamp}}" target="_blank">{{AttachmentFileName}} ({{AttachmentSizeDisplay}})</a></div></div>{{/if}}</div></div></div>{{/each}}</script>`;

function notesToolbarMarkup(toolbar) {
  if (!toolbar) return '';
  return `{{#if DisplayToolbar}}<div class="toolbar&#32;dropdown&#32;float-end" style="z-index:&#32;1;&#32;position:&#32;relative;"><button aria-expanded="false" aria-label="action&#32;menu" class="btn&#32;btn-default&#32;btn-sm" data-bs-toggle="dropdown" href="#"><span class='fa fa-caret-down fa-fw' aria-hidden='true'></span></button><ul class="dropdown-menu" role="menu">{{#if CanWrite}}<li role="presentation"><a class="edit-link&#32;dropdown-item" href="#" role="menuitem" tabindex="-1"><span class='fa fa-edit fa-fw' aria-hidden='true'></span> Edit</a></li>{{/if}}{{#if CanDelete}}<li role="presentation"><a class="delete-link&#32;dropdown-item" href="#" role="menuitem" tabindex="-1"><span class='fa-solid fa-trash-can' aria-hidden='true'></span>Delete</a></li>{{/if}}</ul></div>{{/if}}`;
}
// The Bootstrap 5 notes control pages as many notes as its form cell spans rows, whatever
// PageSize the metadata declares. Six when the cell carries no row span.
const NOTES_PAGE_SIZE_V5 = 6;
/** A configured notes message as escaped text, or the platform default markup when none is configured. */
function configuredText(page, name, fallback) {
  const text = page(name, '');
  return text ? escape(text) : fallback;
}
/** The notes control's list orders: configured orders carry a direction; the default order has none. */
function notesListOrders(settings) {
  if (!settings.ListOrders?.length) return [{ Attribute: 'createdon', Alias: null, Direction: null }];
  return settings.ListOrders.map((order) => ({
    Attribute: order.Attribute,
    Alias: order.Alias ?? null,
    Direction: /^desc/i.test(String(order.Direction)) || Number(order.Direction) === 1 ? 1 : 0,
  }));
}
const noteButtonV5 = (bs, label, primary = false) =>
  `<button aria-label="${attr(label)}" class="${primary ? 'primary btn btn-primary' : 'cancel btn btn-default'}"${primary ? '' : ' ' + bs.dismiss + '="modal"'} tabindex="0" title="${attr(label)}" type="button">${escape(label)}</button>`;
function noteRowV5(labelHtml, textarea, richField, name = 'Note') {
  const field =
    richField ??
    `<textarea aria-label="${attr(name)}" class="form-control" cols="20"${textarea} name="text" rows="9" tabindex="0"></textarea>`;
  return `<div class="row mb-3">${labelHtml}<div class="col-md-9">${field}</div></div>`;
}
const noteFileRowV5 = (wrapper, accept, label = 'Attach a file', multiple = '') =>
  `<div class="row mb-3"><label aria-label="${attr(label)}" class="col-form-label fw-bold col-md-3">${escape(label)}</label><div class="col-md-9"${wrapper}><div class="form-control-plaintext"><input${accept} aria-label="Choose File"${multiple} name="file" tabindex="0" type="file"></div></div></div>`;
/** The add dialog of the notes control; `dialog` holds the texts of a timeline, which takes several files. */
function noteAddDialogV5({ bs, target, websiteId, urls, editor, dialog }) {
  const { title, field, file, submit, close } = dialog ?? {
    title: 'Add note',
    field: 'Note',
    file: 'Attach a file',
    submit: ' Add note',
    close: 'Cancel',
  };
  const url = dialog ? urls.add : `/_services/entity-form-addnote/${websiteId}`;
  const label = `<label class="col-form-label fw-bold col-md-3" id="note_label_add">${escape(field)}</label>`;
  const multiple = dialog ? ' multiple="multiple"' : '';
  const fileRow = file ? noteFileRowV5('', ' accept="*"', file, multiple) : '';
  return nativeModal({
    bs,
    className: 'modal-addnote',
    title: escape(title),
    body: `<div class="  addnote" data-bs-target="${target}" data-url="${url}">${noteRowV5(label, ' maxlength="100000"', editor?.add, field)}${fileRow}</div>`,
    footer: `${noteButtonV5(bs, submit, true)}${noteButtonV5(bs, close)}`,
  });
}
/** What a timeline and the notes control write differently on the same element. */
const NOTES_ELEMENT_V5 = { className: 'col-lg-8 entity-notes', is: 'False', addLabel: 'Add a note' };
const TIMELINE_ELEMENT_V5 = { className: 'col-md-12 entity-timeline', is: 'True', addLabel: TIMELINE_ADD_LABEL };
/**
 * Bootstrap 5 notes control (the platform's timeline-less notes list): plain status messages,
 * the list title, and add/edit/delete dialogs with the platform's fixed labels. The platform's
 * data-attachmentsettings is an encrypted value and is not reproduced.
 */
function notesControlV5({
  id,
  entity,
  websiteId,
  settings,
  page,
  addEnabled,
  bs,
  rowspan,
  urls,
  editor,
  timeline,
  addDialog,
}) {
  const pageSize = Number(rowspan) > 0 ? Number(rowspan) : NOTES_PAGE_SIZE_V5;
  const orders = notesListOrders(settings);
  const regarding = { Id: canonicalId(id), LogicalName: entity, Name: null, KeyAttributes: [], RowVersion: null };
  // The dialogs carry the regarding record as indented JSON with CRLF line breaks.
  const dialogTarget = JSON.stringify({ LogicalName: entity, Id: canonicalId(id) }, null, 2);
  // A configured message renders as plain text; the platform defaults keep their alert markup.
  const message = (className, name, fallback) =>
    `<div class="${className}" role="presentation" tabindex="0">${configuredText(page, name, fallback)}</div>`;
  const loading = configuredText(
    page,
    'LoadingMessage',
    '<span class="fa fa-spinner fa-spin" aria-hidden="true"></span> Loading...',
  );
  // The platform's notes template; the timeline's activity template is not reproduced (the client renders activities).
  const template = timeline
    ? ''
    : notesTemplateV5({
        toolbar: settings.EditEnabled === true || settings.DeleteEnabled === true,
        privacyLabel: configuredText(
          page,
          'NotePrivacyLabel',
          "<span class='fa fa-eye-slash' aria-hidden='true'></span> Private",
        ),
      });
  const button = (label, primary) => noteButtonV5(bs, label, primary);
  const deleteTitle = "<span class='fa fa-trash-o' aria-hidden='true'></span> Delete note";
  // Each dialog renders only when its operation is enabled (none without metadata).
  const dialogs = [
    addEnabled
      ? noteAddDialogV5({ bs, target: crlfAttr(dialogTarget), websiteId, urls, editor, dialog: addDialog })
      : '',
    settings.EditEnabled === true
      ? nativeModal({
          bs,
          className: 'modal-editnote',
          title: 'Edit note',
          body: `<div class="  editnote" data-bs-target="${crlfAttr(dialogTarget)}" data-url="/_services/entity-form-updatenote/${websiteId}">${noteRowV5('<label class="required col-form-label fw-bold col-md-3" id="note_label_edit">Note</label>', '', editor?.edit)}${noteFileRowV5(' tabindex="0"', '')}</div>`,
          footer: `${button('Update note', true)}${button('Cancel')}`,
        })
      : '',
    settings.DeleteEnabled === true
      ? nativeModal({
          bs,
          className: 'modal-delete modal-deletenote',
          title: deleteTitle,
          rawTitle: true,
          body: '<p>Are you sure you want to delete this note?</p>',
          footer: `${button('Delete', true)}${button('Cancel')}`,
        })
      : '',
  ].join('');
  // The accepted attachment types come with the configured add, even when this visitor may not add.
  const element = timeline ? TIMELINE_ELEMENT_V5 : NOTES_ELEMENT_V5;
  return `<div class="${element.className}"${settings.attachmentToken ? ' data-add-accept-types="*"' : ''} data-add-enabled="${addEnabled ? 'True' : 'False'}"${attachmentAttribute(settings)} data-bs-target="${attr(JSON.stringify(regarding))}" data-delete-enabled="${settings.DeleteEnabled === true ? 'True' : 'False'}" data-edit-enabled="${settings.EditEnabled === true ? 'True' : 'False'}" data-hide-field-label="${element.is}" data-is-timeline="${element.is}" data-orders="${attr(JSON.stringify(orders))}" data-pagesize="${pageSize}" data-rte-enabled="${editor ? 'True' : 'False'}" data-url-add="${urls.add}" data-url-delete="${urls.delete}" data-url-edit="${urls.edit}" data-url-get="${urls.get}" data-url-get-attachments="" data-url-get-attachments-count="" data-use-scrolling-pagination="${element.is}" disable-validation="false">${page('ListTitle', '') ? '<div class="col-md-12 page-header mr-0"><h3>' + escape(page('ListTitle', '')) + '</h3></div>' : ''}${template}${message('notes-empty message', 'EmptyMessage', '<div class="alert alert-block alert-warning">There are no notes to display.</div>')}${message('notes-access-denied message', 'AccessDeniedMessage', '<div class="alert alert-block alert-danger">You don\'t have permissions to view notes.</div>')}${message('notes-error message', 'ErrorMessage', '<div class="alert alert-block alert-danger">Error completing request. <span class="details"></span></div>')}<div class="notes-loading message text-center" role="presentation" tabindex="0">${loading}</div><div class="notes"></div><div class="notes-loading-more message text-center">${loading}</div><div class="note-actions row">${addEnabled ? '<div class="col-md-3"><a class="addnote btn btn-default" href="#" role="button">' + escape(page('AddNoteButtonLabel', element.addLabel)) + '</a></div>' : ''}<div class="notes-pagination col-md-9" data-current-page="1" data-pages="1" data-pagesize="${pageSize}"></div></div>${dialogs}${editor?.script ?? ''}</div>`;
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

/**
 * MultiSelectPicklist column (MscrmControls.MultiSelectPicklist.UpdMSPicklistControl): the
 * PCF host markup and the control's own DOM as the hosted bundle leaves them on first load
 * (empty insert, populated edit, read-only). The host id is a 32-hex token
 * (the platform's is a per-request GUID); the hosted bundle's instance counter is 1.
 * The hidden value is the platform's JSON array of the selected option metadata; label
 * MetadataIds are not exported, so they are null.
 */
function multiSelectControl(field, { current, options, off, formReadonly = '', nameAttr, hostKey, lcid, baseLcid }) {
  const id = field.id;
  const values = multiSelectValues(current);
  const label = field.label ?? field.name;
  const localized = (value, code = Number(lcid) || 1033) => ({
    Label: value,
    LanguageCode: code,
    IsManaged: false,
    MetadataId: null,
    HasChanged: null,
  });
  // An option exported in several languages lists each label, the base language first (hosted F2: 1033, then 1031).
  const localizedLabels = (option) => {
    if (!option.labels) return [localized(option.label)];
    const base = String(Number(baseLcid) || 1033);
    const codes = Object.keys(option.labels).sort((a, b) => Number(a) - Number(b));
    return [...codes.filter((code) => code === base), ...codes.filter((code) => code !== base)].map((code) =>
      localized(option.labels[code], Number(code)),
    );
  };
  const optionMetadata = (option) => ({
    Value: Number(option.value),
    Label: { LocalizedLabels: localizedLabels(option), UserLocalizedLabel: localized(option.label) },
    Description: { LocalizedLabels: [], UserLocalizedLabel: null },
    Color: null,
    IsManaged: false,
    ExternalValue: '',
    Tag: null,
    MetadataId: null,
    HasChanged: null,
    ParentValues: null,
  });
  const selected = options.filter((option) => values.includes(String(option.value)));
  const controlName = 'MscrmControls.MultiSelectPicklist.UpdMSPicklistControl';
  const manifest = {
    SubscribedFunctionalities: {},
    DataConnectors: [],
    AuthConfigPropertiesGroups: [],
    Resources: [
      {
        Type: 3,
        Path: JSON.stringify({
          Id: 'ManifestTemplate',
          Data: {
            ConstructorName: controlName,
            CustomControlId: controlName,
            IsVirtual: false,
            Properties: {
              Resources: [],
              GroupDefinitions: null,
              DataSetDefinitions: {},
              Properties: { value: { Required: true, Usage: 0, DefaultValue: '' } },
              FeatureUsage: null,
            },
            Events: null,
            CommonEvents: null,
            DesignMap: null,
            PropertyDependencies: [],
          },
        }),
        ModifiedPath: '',
        LoadingOrder: 1,
        IsControlSpecific: false,
      },
      {
        Type: 3,
        Path: JSON.stringify({
          Id: 'ManifestPropertyTypes',
          Data: {
            Properties: [
              { Name: 'value', Type: 'MultiSelectOptionSet', ComplexType: '', IsPrimary: false, IsIncluded: false },
              ...['X', 'Y', 'Width', 'Height'].map((Name) => ({
                Name,
                Type: 'Number',
                ComplexType: '',
                IsPrimary: false,
                IsIncluded: true,
              })),
              { Name: 'Visible', Type: 'Boolean', ComplexType: '', IsPrimary: false, IsIncluded: true },
              { Name: 'DisplayMode', Type: 'DisplayMode', ComplexType: '', IsPrimary: false, IsIncluded: true },
              { Name: 'TabIndex', Type: 'Number', ComplexType: '', IsPrimary: false, IsIncluded: true },
              { Name: 'Tooltip', Type: 'String', ComplexType: '', IsPrimary: false, IsIncluded: true },
            ],
          },
        }),
        ModifiedPath: '',
        LoadingOrder: 2,
        IsControlSpecific: false,
      },
    ],
  };
  const controlContext = {
    UniqueId: `${id}_ControlView`,
    ControlId: id,
    GridDataControlId: null,
    ControlName: controlName,
    ControlProperties: {
      value_Options: options.map(optionMetadata),
      value_DefaultValue: null,
      value_DisplayName: field.columnLabel || label,
    },
    IsDisabled: off,
    PcfControlHiddenValueId: id,
    PcfDynamicProperyName: 'value',
  };
  const host = `PcfControl_${createHash('sha256')
    .update('pcf\u0000' + hostKey)
    .digest('hex')
    .slice(0, 32)}`;
  // The view is empty and the value carries the selected Values only in the server response; the
  // app bundle equivalent (multiselect-compat.js) builds the control's DOM, expands the value to
  // the option metadata and marks an editing host with a value dirty, as the hosted host does.
  // MakeControlsReadonly marks the container span of a read-only form.
  return `<div id="${attr(host)}"${off ? '' : ' onchange="setIsDirty(this.id);"'}><span id="${attr(id)}_Container" class="flexbox"${formReadonly}><span id="PcfControlConfig_${attr(id)}" data-pcf-control="${attr(JSON.stringify(manifest))}" pcf-controlcontext="${attr(JSON.stringify(controlContext))}"></span><div id="${attr(id)}_ControlView" class="flexbox"></div></span></div><input type="hidden" name="${nameAttr(field)}" id="${attr(id)}"${valueAttr(selected.length ? JSON.stringify(selected.map((option) => ({ Value: Number(option.value) }))) : '')}>`;
}

/** The origin of the rendered request (absolute platform links such as file downloads), else "". */
function requestOrigin(context) {
  try {
    return new URL(context?.request?.url ?? '').origin;
  } catch {
    return '';
  }
}

function requiredPicklistAttributes(field, bs) {
  if (!field.required) return '';
  return (
    ' required=""' +
    (bs.v5 ? ' aria-required="true" aria-invalid="false" title="Please select an item in this list"' : '')
  );
}

function booleanBlankOption(ignoreDefault, blank) {
  if (!ignoreDefault) return '';
  return '<option value=""' + (blank ? ' selected="selected"' : '') + '></option>';
}

function multipleChoiceValidator(first, group) {
  if (!first) return '';
  return `<span id="multipleChoiceValidator${group}" class="validator-text" style="display:none;"></span>`;
}

// A lookup control with related records filtering (solution-metadata.mjs lookupRelatedRecordFilter) names its
// relationship, dependent table and column on the grid, as the platform renders them.
function lookupModalBody(bs, websiteId, gridAttributes, layouts, gridChildren, related = null) {
  return `<div aria-hidden="true" class="modal-error message"${bs.v5 ? '' : ' style="display:none"'}><div class="alert alert-block alert-danger"><p>We're sorry, an error has occurred.</p></div></div><div class="entity-grid" data-allow-filter-off="${related?.allowFilterOff ? 'true' : 'false'}" data-apply-related-record-filter="${related ? 'true' : 'false'}" data-column-width-style="Percent" data-defer-loading="true" data-enable-actions="false" data-filter-attribute-name="${attr(related?.attribute ?? '')}" data-filter-entity-name="${attr(related?.entity ?? '')}" data-filter-relationship-name="${attr(related?.relationship ?? '')}" data-get-url="/_services/entity-lookup-grid-data.json/${websiteId}" data-grid-class="" ${gridAttributes} data-view-layouts="${base64Json(layouts)}">${gridChildren}</div>`;
}

function lookupModalFooter(hasInsertView, activeInsertView, bs) {
  const visibility = activeInsertView ? '' : ' hidden style="display:none"';
  const create = hasInsertView
    ? `<button type="button" class="btn btn-default ${bs.left} new-value" title="New"${visibility}>New</button>`
    : '';
  return `${create}<button aria-label="Select" class="primary btn btn-primary" tabindex="0" title="Select" type="button">Select</button><button aria-label="Cancel" class="cancel btn btn-default" ${bs.dismiss}="modal" tabindex="0" title="Cancel" type="button">Cancel</button><button class="btn btn-default ${bs.right} remove-value" title="Remove value" type="button">Remove value</button>`;
}

function webFormActionsMarkup(previous, next, bs) {
  if (!previous && !next) return '';
  const column = bs.v5 ? 'col-md-6' : 'col-sm-6';
  return `<div class="actions"><div class="${column} clearfix">${previous}${next}</div></div>`;
}

function webFormNextMarkup(readOnly, terminal, ids, nextLabel, onclick, step) {
  if (readOnly && terminal) return '';
  return `<div role="group" class="btn-group entity-action-button"><input type="button" name="${attr(ids.buttons)}NextButton" value="${attr(nextLabel)}" onclick="${attr(onclick(ids.buttons + 'NextButton'))}" id="NextButton" class="${attr(terminal ? fieldOf(step, 'submitbuttoncssclass') || 'btn btn-primary button next submit-btn' : fieldOf(step, 'nextbuttoncssclass') || 'btn btn-primary button next submit-btn')}" nonactionlinkbutton="true"></div>`;
}

function stateHiddenValue(isV5, field, nameAttr, attr, valueAttr, scalar) {
  if (!isV5) return '';
  return `<input name="${nameAttr(field, field.control === 'state' ? '_EntityState' : '_EntityStatus')}" type="hidden" id="${attr(field.id)}${field.control === 'state' ? '_EntityState' : '_EntityStatus'}"${valueAttr(scalar)}>`;
}

function integerChoiceOptions(choices, selected) {
  return choices
    .map(
      (choice) =>
        `<option${String(choice.value) === selected ? ' selected="selected"' : ''} value="${attr(choice.value)}">${escape(choice.label)}</option>`,
    )
    .join('');
}

function rankTieValidator(field) {
  if (field.controlStyle !== 100000004) return '';
  return `<span id="RankOrderTieValidator${attr(field.id)}" class="validator-text" style="visibility:hidden;">*</span>`;
}

function constantSumMarkup(last, names, group) {
  if (!last) return '';
  return `<input name="${attr(names)}ConstantSumTotalValue${group}" type="text" value="0" id="ConstantSumTotalValue${group}" class="total" readonly="readonly" style="width:30px;"><span id="ConstantSumTotalValidator${group}" class="validator-text" style="visibility:hidden;">*</span>`;
}

// The served page holds each Delete, Deactivate and Activate button without `hidden`, and the answer of its criterion in the
// layout configuration of the form (recorded 2026-12-24, two runs; the Type of the Activate link is not recorded).
// platform-app-compat.js hides the button.
const SERVICE_ACTION_CODES = { DeleteAction: 4, DeactivateAction: 17, ActivateAction: 18 };
const serviceActionLink = (action, shown) => ({
  Type: SERVICE_ACTION_CODES[action.Type],
  Enabled: shown,
  ...(action.FilterCriteria ? { FilterCriteria: action.FilterCriteria } : {}),
  FilterCriteriaId: action.FilterCriteria ? randomUUID() : EMPTY_GUID,
});

// The other actions are not recorded: a button that its criterion hides is served with the class and the style that the
// page script gives the button of a service action.
function renderStateActionButton({ action, type, css, url, formLabel, index, hidden = false }) {
  let bound = index === undefined ? '' : ` data-pp-form-action="${type}" data-pp-action-index="${index}"`;
  if (hidden) bound += ' style="display: none;"';
  const label = type === 'delete' ? 'Delete' : (NATIVE_STATE_ACTIONS[type]?.label ?? type);
  return `<button class="${type}-link ${css}${hidden ? ' hidden' : ''}" data-url="${escape(url)}" href="${escape(url)}" type="button"${bound}>${escape(formLabel(action.ButtonLabel, label))}</button>`;
}

/** The Resolve Case dialog of a Basic Form action: the resolution subject and description the action posts. */
function resolveCaseDialog({ bs, action, dialog, actionIndex, formLabel }) {
  const settings = dialog && typeof dialog === 'object' ? dialog : {};
  const subject = escape(formLabel(action.SubjectLabel, 'Resolution'));
  const description = escape(formLabel(action.DescriptionLabel, 'Description of resolution'));
  const primary = escape(formLabel(settings.PrimaryButtonText, 'Resolve'));
  const close = escape(formLabel(settings.CloseButtonText, 'Cancel'));
  const field = `pp-resolve-${actionIndex}`;
  return nativeModal({
    bs,
    className: 'modal-resolvecase',
    title: escape(formLabel(settings.Title, 'Resolve case')),
    size: MODAL_SIZES[Number(settings.Size)] ?? '',
    body: `<div class="form-group"><label class="required" for="${field}-subject">${subject}</label><input id="${field}-subject" aria-required="true" class="resolution-input required form-control" type="text"></div><div class="form-group"><label class="required" for="${field}-description">${description}</label><textarea id="${field}-description" aria-required="true" class="resolution-description-input required form-control" cols="20" rows="6"></textarea></div>`,
    footer: `<button class="primary btn btn-primary" type="button">${primary}</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">${close}</button>`,
  }).replace(' role="dialog"', ` data-pp-action-index="${actionIndex}" role="dialog"`);
}

// The legacy QualifyLeadModal (ModalExtensions.QualifyLeadModal), drawn for an action with ShowModal 1: title "Qualify
// Lead", the action's Confirmation (else the confirmation resource), Qualify and Cancel, texts from QualifyLeadDialog.
function qualifyLeadDialog({ bs, action, dialog, actionIndex, formLabel }) {
  const settings = dialog && typeof dialog === 'object' ? dialog : {};
  const confirmation = formLabel(action.Confirmation, '');
  const primary = escape(formLabel(settings.PrimaryButtonText, 'Qualify'));
  const close = escape(formLabel(settings.CloseButtonText, 'Cancel'));
  return nativeModal({
    bs,
    className: `modal-qualify${settings.CssClass ? ' ' + attr(settings.CssClass) : ''}`,
    title: escape(formLabel(settings.Title, 'Qualify Lead')),
    size: MODAL_SIZES[Number(settings.Size)] ?? '',
    dismissText: formLabel(settings.DismissButtonSrText, 'Close'),
    body: confirmation ? escape(confirmation) : '<p>Are you sure you want to qualify this lead as an opportunity?</p>',
    footer: `<button class="primary btn btn-primary" type="button">${primary}</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">${close}</button>`,
  }).replace(' role="dialog"', ` data-pp-action-index="${actionIndex}" role="dialog"`);
}

// A grid's qualify dialog: the legacy grid draws it for a Qualify item action with ShowModal 1 (EntityGridExtensions).
function qualifyGridModal(bs, settings, language) {
  const action = gridItemActions(settings).find(
    (item) => /^(?:CrmEntityFormView-)?QualifyLeadAction$/.test(item?.Type ?? '') && Number(item.ShowModal) === 1,
  );
  return action
    ? qualifyLeadDialog({
        bs,
        action,
        dialog: settings?.QualifyLeadDialog,
        actionIndex: 'grid',
        formLabel: (value, fallback) => formText(value, fallback, language),
      })
    : '';
}

// The legacy UpdatePipelinePhaseModal: a required Sales Stage select (option values, labels as text) and a description.
function pipelinePhaseDialog({ bs, action, dialog, actionIndex, formLabel, phases }) {
  const settings = dialog && typeof dialog === 'object' ? dialog : {};
  const phaseLabel = escape(formLabel(action.StepNameLabel, 'Pipeline Phase'));
  const description = escape(formLabel(action.DescriptionLabel, 'Description of Update'));
  const primary = escape(formLabel(settings.PrimaryButtonText, 'Update'));
  const close = escape(formLabel(settings.CloseButtonText, 'Cancel'));
  const field = `pp-pipeline-${actionIndex}`;
  const options = phases.map(({ value, label }) => `<option value="${value}">${escape(label)}</option>`).join('');
  return nativeModal({
    bs,
    className: 'modal-updatepipelinephase',
    title: escape(formLabel(settings.Title, 'Update Pipeline Phase')),
    size: MODAL_SIZES[Number(settings.Size)] ?? '',
    body: `<div class="form-group"><label class="required" for="${field}-phase">${phaseLabel}</label><select id="${field}-phase" aria-required="true" class="form-control required pipelinephase-input">${options}</select></div><div class="form-group"><label class="required" for="${field}-description">${description}</label><textarea id="${field}-description" aria-required="true" class="form-control required resolution-description-input" cols="20" rows="6" maxlength="100000"></textarea></div>`,
    footer: `<button class="primary btn btn-primary" type="button">${primary}</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">${close}</button>`,
  }).replace(' role="dialog"', ` data-pp-action-index="${actionIndex}" role="dialog"`);
}

/**
 * The workflow button of a basic edit form (recorded 2026-12-24, two runs). An action with a question has empty attributes
 * for its title and button texts and no data-modal, and the form holds the dialog of a subgrid.
 */
function formWorkflowButton({ action, workflowId, websiteId, bs, formLabel }) {
  const url = attr(`/_services/execute-workflow/${websiteId}`);
  const question = formLabel(action.Confirmation, '');
  const texts = question
    ? ` data-modal-cancel-action="" data-modal-confirmation="${attr(question)}" data-modal-primary-action="" data-modal-title=""`
    : '';
  const button = `<button class="workflow-link ${attr(action.ButtonCssClass || 'btn btn-default')} btn" data-filtercriteriaid="${randomUUID()}"${texts} data-url="${url}" data-workflowid="${workflowId}" href="${url}" type="button">${escape(formLabel(action.ButtonLabel, 'Run workflow'))}</button>`;
  return { button, modal: question ? runWorkflowModal(bs) : '' };
}

async function renderFormWorkflowAction({
  actionIndex,
  definition,
  schema,
  id,
  mapping,
  readProvider,
  identity,
  portal,
  options,
  bs,
  formLabel,
}) {
  const action = nativeFormActions(definition?.metadata)[actionIndex];
  const workflowId = nativeFormWorkflowId(action);
  const unavailable = (message) =>
    options.diagnostic?.({
      code: 'FORM_WORKFLOW_UNRESOLVED',
      severity: 'warning',
      component: 'entityform',
      form: definition?.name,
      action: NATIVE_FORM_WORKFLOW,
      message,
    });
  if (
    !workflowId ||
    schema.approximated ||
    mapping.logicalName !== canonicalId(definition?.entityName) ||
    !options.canRunFormWorkflow?.(workflowId, mapping.logicalName)
  ) {
    unavailable(
      'The form workflow requires an exported, published, on-demand real-time workflow and a trusted local handler.',
    );
    return null;
  }
  try {
    const applies = await nativeFormActionApplies(action, {
      entity: mapping.logicalName,
      idColumn: mapping.idColumn,
      recordId: id,
      readProvider,
      identity,
      context: { website: portal.website },
    });
    if (!applies) return null;
  } catch (error) {
    unavailable(error.message);
    return null;
  }
  const settings = settingsJson(portalField(definition.metadata, 'settings') ?? '', 'form settings') ?? {};
  const dialog = settings.WorkflowDialog ?? {};
  if (formDrawsWorkflowButton(portal, action, settings))
    return formWorkflowButton({ action, workflowId, websiteId: canonicalId(portal.website?.id), bs, formLabel });
  const label = formLabel(action.ButtonLabel, 'Run workflow');
  const primary = escape(formLabel(action.WorkflowDialogPrimaryButtonText, formLabel(dialog.PrimaryButtonText, 'Run')));
  const close = escape(formLabel(action.WorkflowDialogCloseButtonText, formLabel(dialog.CloseButtonText, 'Cancel')));
  const url = `/__sim/forms/entityform/${encodeURIComponent(definition.id)}/submit`;
  const button = `<button class="form-workflow-link ${escape(action.ButtonCssClass || 'btn btn-default')}" data-url="${escape(url)}" type="button" title="${escape(formLabel(action.ButtonTooltip, label))}" data-pp-form-action="workflow" data-pp-action-index="${actionIndex}" data-pp-workflow-id="${workflowId}">${escape(label)}</button>`;
  const modal = nativeModal({
    bs,
    className: `modal-form-workflow${dialog.CssClass ? ' ' + escape(dialog.CssClass) : ''}`,
    size: MODAL_SIZES[Number(dialog.Size)] ?? '',
    title: escape(formLabel(action.WorkflowDialogTitle, formLabel(dialog.Title, label))),
    dismissText: formLabel(dialog.DismissButtonSrText, 'Close'),
    body: escape(formLabel(action.Confirmation, 'Are you sure you want to run this workflow?')),
    footer: `<button class="primary btn btn-primary" type="button">${primary}</button><button class="cancel btn btn-default" ${bs.dismiss}="modal" type="button">${close}</button>`,
  }).replace(' role="dialog"', ` data-pp-action-index="${actionIndex}" role="dialog"`);
  return { button, modal };
}

function numberBoxPrecision(field) {
  const precision = Number(field.precision);
  return field.control !== 'integer' &&
    field.precision != null &&
    Number.isInteger(precision) &&
    precision >= 0 &&
    precision <= 10
    ? precision
    : null;
}

function numberBoxValue(value, precision, locale, posted) {
  if (value == null || value === '') return '';
  if (precision === null || !Number.isFinite(Number(value))) return value;
  if (!locale) return Number(value).toFixed(precision);
  // The response retains the text submitted by the native textbox.
  if (posted) return value;
  return numberBoxFormatter(locale, precision).format(String(value));
}

function numberBoxFormatter(locale, precision) {
  return new Intl.NumberFormat(locale, {
    numberingSystem: 'latn',
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
  });
}

function numberSeparatorAttribute(field, separator, attr) {
  if (field.control !== 'double') return '';
  return ` data-numberdecimalseparator="${attr(separator)}"`;
}

function requiredInputAttribute(field, disabled) {
  if (!field.required || disabled) return '';
  return ` required="" aria-invalid="${field.control === 'integer' ? 'false' : 'true'}"`;
}

function nativeTextChange(url, ticker, field) {
  if (url) return `setIsDirty(this.id);validateUrlInput(this,${Number(field.maxLength) || 0});`;
  if (ticker) return 'setIsDirty(this.id);uppercaseTickerSymbol(this);';
  return 'setIsDirty(this.id);';
}

function renderCellLabel(resolved, labelFor, readOnly) {
  if (resolved.showLabel === false) return '';
  const tooltip = resolved.tooltip ? ` title="${attr(resolved.tooltip)}"` : '';
  return `<label${labelFor} id="${attr(resolved.id)}_label"${tooltip} class="field-label"${readOnly ? ' readonly="readonly"' : ''}>${renderFormLabel(resolved.label)}</label>`;
}

function formCellLabelMarkup(cell, readOnly) {
  if (cell.showLabel === false) return '';
  return `<label for="${attr(cell.id)}" class="field-label"${readOnly ? ' readonly="readonly"' : ''}>${renderFormLabel(cell.label ?? cell.id)}</label>`;
}

function fieldValidatorsMarkup(fieldLevelReadOnly, resolved, validators, readOnly) {
  if (fieldLevelReadOnly && !/^(?:file|image)$/.test(resolved.control)) return '';
  return `<div class="validators">${validatorMarkup(validators, { readonly: readOnly })}</div>`;
}

function imageDeleteMarkup(readOnly, fieldId, trash, stored) {
  if (readOnly) return '';
  return `<div><button type="button" class="buttonfordeleteimage btn btn-default btnforimage" onclick="deleteImage(this, '${attr(jsText(fieldId))}');"${stored ? '' : ' style="display:none"'}>${trash}</button></div>`;
}

// The stored image of a column the visitor's own read returned, as the thumbnail's data URI: a local column value is the
// file id, a live answer's the thumbnail itself. An empty text is an image whose bytes are not at hand.
async function imageColumnPreview(store, entity, id, column, value) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(canonicalId(value)))
    return /^[a-z0-9+/]+=*$/i.test(value) ? `data:image/jpeg;base64,${value}` : '';
  try {
    const answer = await store.recordPipeline.fileContentInternal({
      principal: {
        userId: EMPTY_GUID,
        evidence: 'the form read of the record (platform.mjs)',
        grants: [{ entity, operations: ['read'] }],
      },
      operation: 'download',
      entity,
      id: canonicalId(id),
      column,
    });
    return answer.statusCode === 200 ? `data:${answer.body['$content-type']};base64,${answer.body.$content}` : '';
  } catch {
    return '';
  }
}

function fileColumnValidator(image, fieldId, readOnly) {
  if (image) return '';
  return `<span id="FileValidator${attr(fieldId)}hidden_filename"${readOnly ? ' readonly="readonly"' : ''} style="display:none;"></span>`;
}

function fileNameMarkup(fileName, download, fieldId, none) {
  if (fileName)
    return `<a href="${attr(download)}"><span id="${attr(fieldId)}_file_name">${escape(fileName)}</span></a><div style="display:none">${none}</div>`;
  return `<div>${none}</div>`;
}

function fileDeleteMarkup(fileName, fieldId, hide, trash) {
  if (!fileName) return '';
  return `<div><button id="${attr(fieldId)}_delete_button" type="button" class="btn btn-default btn-for-delete btn-without-border" onclick="deleteFile(this, '${attr(jsText(fieldId))}');"${hide}>${trash}</button></div>`;
}

const sizeInMb = (bytes) => {
  const megabytes = bytes / 1048576;
  return megabytes >= 1 ? Math.round(megabytes * 10) / 10 : Number(megabytes.toPrecision(2));
};

// The image column's control: the hidden file input, the choose and delete buttons and the stored image.
function imageColumnMarkup(field, { limit, limitMb, preview, nameAttr, readOnly, hide, none, trash, hidden }) {
  const fieldId = field.id;
  const stored = preview !== null;
  return `<div><input name="${nameAttr(field, '_input_file')}" type="file" accept="image/*" id="${attr(fieldId)}" aria-label="${attr(field.name)}" style="display:none" onchange="imageLoad(this, '${limitMb}', '${limit}');"><div><button id="${attr(fieldId)}_input_image" type="button" class="btn btn-default btn-for-image-input btn-for-inputofimage" onclick="chooseImage(this, '${attr(jsText(fieldId))}');"${hide}>Choose File</button><div class="gap-between-vertical-element break-image-name">${none}</div></div></div><div><div class="image-inline"${stored ? '' : ' style="display:none"'}><a target="_blank"><img src="${attr(preview ?? '')}" height="144px" width="144px" class="image-render" alt="${attr(field.label)}"></a></div>${imageDeleteMarkup(readOnly, fieldId, trash, stored)}</div>${hidden}`;
}

/**
 * File and image column controls: before the record exists a notice; afterwards the platform's
 * hidden file input, choose/delete buttons and the hidden state inputs the upload script fills.
 * The platform names the file input after a generated control index; the column id is used here.
 */
function fileColumnInput(
  field,
  { id, entity, record, scalar, limit, preview, nameAttr, readOnly = false, origin = '' },
) {
  const fieldId = field.id;
  const image = field.control === 'image';
  const hiddenNames = image
    ? ['', '_image_size', '_image_change', '_record_id']
    : ['_filename', '_filetype', '_record_id', '_file_id', '_file_change', '_file_size'];
  const fileName = record?.[`${field.name}_name`] ?? '';
  const values = {
    _record_id: id ? canonicalId(id) : '',
    _filename: fileName,
    _file_id: !image && scalar ? canonicalId(scalar) : '',
  };
  const hidden = hiddenNames
    .map(
      (suffix) =>
        `<input type="hidden" name="${nameAttr(field, 'hidden' + suffix)}" id="${attr(fieldId)}hidden${suffix}"${valueAttr(values[suffix])}>`,
    )
    .join('');
  const validator = fileColumnValidator(image, fieldId, readOnly);
  // Read-only form: the choose/delete buttons are hidden, the empty text is "---", the file box is disabled.
  const none = readOnly ? '---' : 'No file selected';
  const hide = readOnly ? ' style="display:none"' : '';
  if (!id)
    return `<div><div>${escape(image ? "This record hasn't been created yet. To enable image upload, create this record" : "This record hasn't been created yet. To enable file upload, create this record.")}</div></div>${hidden}${validator}`;
  const trash = "<span class='fa fa-trash iconforimage'></span>Delete";
  // The upload script checks the chosen file against the column's Maximum file size, in bytes and as shown in MB.
  const limitMb = sizeInMb(limit);
  if (image)
    return imageColumnMarkup(field, { limit, limitMb, preview, nameAttr, readOnly, hide, none, trash, hidden });
  // The download link is absolute on the request origin.
  const download = fileName
    ? `${origin}/File/download.aspx?Entity=${encodeURIComponent(entity ?? '')}&Attribute=${encodeURIComponent(field.name)}&Id=${canonicalId(id)}`
    : '';
  return `${validator}<div class="file-control-container"><div${readOnly ? '' : ' class="container-file-input"'}><div><input type="file" name="${nameAttr(field, '_input_file')}"${readOnly ? ' disabled="disabled" class="aspNetDisabled"' : ''} id="${attr(fieldId)}_input_file" aria-label="${attr(field.label)}" onchange="fileLoad(this, '${attr(jsText(fieldId))}', '${limit}', '${limitMb}');"${readOnly ? ' value=" " readonly="readonly"' : ''} style="display:none"><button id="${attr(fieldId)}" type="button" class="btn btn-default btn-for-file-input " onclick="chooseFile(this, '${attr(jsText(fieldId))}');" aria-labelledby="Choose File" aria-label="Choose File for ${attr(field.label)}"${hide}>${fileName ? 'Change File' : 'Choose File'}</button></div></div><div class="container-filelink-delete file-link-and-delete"><div class="break-file-name file-name-container">${fileNameMarkup(fileName, download, fieldId, none)}</div>${fileDeleteMarkup(fileName, fieldId, hide, trash)}</div></div>${hidden}`;
}

// The hidden value is the editor's HTML as a JSON string. An empty column leaves it without a value, as hosted
// RichTextEditorControls rendered it (test/richtext-empty-hidden-value-observation.test.mjs); the marker tells the local
// editor to leave it so until the author changes it. observed.richTextEmptyValue: json-string writes the empty JSON
// string instead.
const richTextHiddenValue = (valueText, emptyValue) => {
  const valueAttribute = ` value="${attr(JSON.stringify(valueText))}"`;
  if (emptyValue === 'json-string') return valueAttribute;
  return `${valueText === '' ? '' : valueAttribute} data-sim-richtext-empty="absent"`;
};

function richTextInput(field, current, { portal, managedControls, nameAttr, emptyValue }) {
  const fieldId = field.id ?? field.name;
  const valueText = current == null ? '' : String(current);
  const attrs = `id="${attr(fieldId)}" name="${nameAttr(field)}"${field.required ? ' required' : ''}${field.readOnly ? ' readonly' : ''}`;
  // As a hosted code component: PcfControl_ and the hex of the FormXml control uniqueid, else the column.
  const hostId = nativeFieldHostId(field.richText.controlId, fieldId);
  const definition = managedControls[field.richText.name];
  if (definition) {
    validateManagedControlDefinition(definition, field.richText.name);
    const basename = field.richText.configUrl?.split('/').at(-1)?.toLowerCase();
    const resource = portal.webFiles?.find(
      (file) =>
        file.name?.toLowerCase() === basename ||
        portalField(file.metadata ?? {}, 'filename', '').toLowerCase() === basename ||
        file.url?.split('/').at(-1)?.toLowerCase() === basename,
    );
    const controlContext = {
      UniqueId: fieldId + '_ControlView',
      ControlId: fieldId,
      GridDataControlId: null,
      ControlName: field.richText.name,
      ControlProperties: { configUrl: resource?.url ?? field.richText.configUrl ?? '', value: valueText },
      IsDisabled: !!field.readOnly,
      PcfControlHiddenValueId: fieldId,
      PcfDynamicProperyName: 'value',
    };
    return `<div id="${attr(hostId)}" data-sim-managed-control data-control-view="${attr(controlContext.UniqueId)}" data-field="${attr(fieldId)}"><span id="${attr(fieldId)}_Container" class="flexbox"><div id="${attr(controlContext.UniqueId)}" class="flexbox"></div></span><span id="PcfControlConfig_${attr(fieldId)}" data-pcf-control="${attr(JSON.stringify(definition.manifest))}" pcf-controlcontext="${attr(JSON.stringify(controlContext))}" hidden></span><input type="hidden" ${attrs}${richTextHiddenValue(valueText, emptyValue)} data-sim-richtext-value></div>`;
  }
  return `<div id="${attr(hostId)}" data-sim-richtext-editor data-field="${attr(fieldId)}"${field.readOnly ? ' data-read-only="true"' : ''}><textarea id="${attr(fieldId)}_editor" aria-label="${attr(field.label ?? field.name)}">${escape(valueText)}</textarea><p role="alert" data-sim-richtext-error hidden></p></div><input type="hidden" ${attrs}${richTextHiddenValue(valueText, emptyValue)} data-sim-richtext-value>`;
}

// The rich text file table and image column of a field's configuration (Learn, rich-text-editor-control: imageEntity,
// disableImages; the default stores images in msdyn_richtextfiles.msdyn_imageblob). Null when images are disabled; with a
// table or column of its own the editor refuses images (RICHTEXT_IMAGE_ENTITY_UNSUPPORTED, richtext-images.mjs). The
// site's settings and permissions do not matter here: the hosted editor keeps its commands and the upload is refused
// (recorded 2026-12-24).
function richTextImages(configuration, { entity, recordId }) {
  if (truthy(configuration?.disableImages)) return null;
  const own = ownImageEntity(configuration);
  if (own)
    return {
      unsupported: `This column stores its images in ${own}, which Mirage does not serve. The image was not stored.`,
    };
  const parentIdField = String(configuration?.imageEntity?.parentEntityIdField ?? 'msdyn_parentid');
  return {
    ...RICH_TEXT_IMAGE_ENTITY,
    fileColumn: RICH_TEXT_FILE_COLUMN,
    parentIdField,
    parentEntity: entity ?? null,
    parentId: recordId ? canonicalId(recordId) : null,
  };
}

async function richTextRuntime(
  fields,
  { portal, managedControls, richTextCompatibility, readyEvent, entity, recordId },
) {
  const settings = {};
  for (const field of fields.filter((candidate) => candidate.richText && !managedControls[candidate.richText.name])) {
    const configUrl = field.richText.configUrl;
    const basename = configUrl?.split('/').at(-1)?.toLowerCase();
    const resource = portal.webFiles?.find(
      (file) =>
        file.name?.toLowerCase() === basename ||
        portalField(file.metadata ?? {}, 'filename', '').toLowerCase() === basename ||
        file.url?.split('/').at(-1)?.toLowerCase() === basename,
    );
    let configuration = {};
    if (resource) {
      try {
        configuration = JSON.parse(savedText((await webFileBytes(resource)).toString('utf8'), basename));
      } catch (error) {
        throw componentError(`Rich text configuration ${configUrl}: ${error.message}`, 501, 'RICHTEXT_CONFIG_INVALID');
      }
    }
    // Fetch through the source URL so an explicitly captured, unchanged-source
    // JSON baseline applies consistently to native and adapter controls.
    settings[field.id ?? field.name] = {
      configuration: resource?.url ? {} : configuration,
      configUrl: resource?.url ?? (resource ? null : configUrl),
      compatibility: richTextCompatibility,
      // A column's value is written as the hosted editor writes it; the note dialogs' post was not recorded.
      wrapper: true,
      entity: entity ?? null,
      readyEvent,
      images: richTextCompatibility && !field.readOnly ? richTextImages(configuration, { entity, recordId }) : null,
    };
  }
  return Object.keys(settings).length ? `<script>${clientRichTextRuntime(settings)}</script>` : '';
}

function formFieldCellClass(field) {
  switch (field.control) {
    case 'file':
    case 'image':
      return '';
    case 'lookup':
      return 'lookup form-control-cell';
    case 'picklist':
      return field.controlStyle === 100000006 ? 'picklist-matrix-cell' : 'picklist-cell';
    case 'multiselect':
      return 'form-control-cell';
    case 'boolean':
      return booleanCellClass(field);
    case 'datetime':
      return 'datetime form-control-cell';
    case 'textarea':
      return field.composite === 'address' ? 'text form-control-cell' : 'textarea form-control-cell';
    case 'integer':
    case 'decimal':
    case 'double':
    case 'money':
      return numericCellClass(field);
    case 'state':
    case 'status':
      return `${field.control}-cell`;
    case 'richtext':
      return 'form-control-cell';
    default:
      return 'text form-control-cell';
  }
}

function applyPostbackValidatorErrors(postback, field, validators) {
  for (const failure of postback?.validationErrors ?? []) {
    if (failure.field !== field.name) continue;
    const prefix = {
      FormFieldOutOfRange: 'RangeValidator',
      FormFieldRequired: 'RequiredFieldValidator',
      FormFieldTooLong: 'MaximumLengthValidator',
    }[failure.code];
    const failed = prefix
      ? validators.find((validator) => validator.id.startsWith(prefix))
      : validators.find(
          (validator) => !/^(?:RangeValidator|RequiredFieldValidator|MaximumLengthValidator)/.test(validator.id),
        );
    if (failed) failed.isvalid = 'False';
  }
}

function cellControlLabelFor(field) {
  const noLabelFor =
    (field.control === 'lookup' && field.lookupStyle !== 'dropdown') ||
    ['file', 'image'].includes(field.control) ||
    (field.control === 'boolean' && canonicalId(field.controlClassId) === RADIO_CLASS) ||
    (field.control === 'picklist' && [100000000, 100000001, 100000006].includes(field.controlStyle)) ||
    /^(state|status)$/.test(field.control);
  return noLabelFor ? '' : ` for="${attr(field.id)}"`;
}

function normalizedFormField(bound, context) {
  const {
    metadataRows,
    mode,
    formLabel,
    tableFields,
    componentMetadata,
    formLanguage,
    forceRequired,
    recommendedRequired,
    identity,
    now,
  } = context;
  const row = metadataFor(
    metadataRows,
    100000000,
    (candidate) => fieldOf(candidate, 'attributelogicalname') === bound.name,
  );
  const field = formRichTextField(bound, row);
  // Column create/update validity applies to the mode rendered; a read-only rendering (a
  // read-only form or an inactive record) marks no column read-only by it.
  const immutable = fieldImmutable(field, mode);
  const control = nativeControlKind(field);
  const label = formLabel(fieldOf(row, 'label'), field.label || tableFields[field.name]?.label || field.name);
  const ownerHidden = field.name === 'ownerid' && fieldOf(componentMetadata, 'showownerfields') !== true;
  const style = Number(fieldOf(row, 'controlstyle'));
  const description = formFieldDescription(field, row, formLabel);
  return {
    ...field,
    id: field.name,
    control,
    label,
    // The column display name (hosted controls name the column, not the form cell).
    columnLabel: tableFields[field.name]?.label ?? null,
    ownerHidden,
    // With tooltips enabled the column description titles the label and a lookup's name box.
    tooltip: formFieldTooltip(field, componentMetadata, formLanguage),
    // The owner column is read-only by the platform rather than by its cell: it keeps the
    // required markers and has no readonly class.
    ownerLocked: formFieldOwnerLocked(field, immutable, context.readOnly),
    hidden: field.hidden || ownerHidden,
    // Field-level read-only (the EntityForm cell Metadata.ReadOnly). A read-only form also
    // marks every control (MakeControlsReadonly) without this field-level markup.
    formCellReadOnly: field.readOnly === true,
    fieldReadOnly: formFieldReadOnly(field, immutable, control, false),
    readOnly: formFieldReadOnly(field, immutable, control, context.readOnly),
    required: formFieldRequired(field, row, forceRequired, recommendedRequired),
    requiredMessage: formLabel(fieldOf(row, 'requiredfieldvalidationerrormessage'), ''),
    pattern: fieldOf(row, 'validationregularexpression') || field.pattern || null,
    patternMessage: formLabel(fieldOf(row, 'validationregularexpressionerrormessage'), ''),
    validationMessage: formLabel(fieldOf(row, 'validationerrormessage'), ''),
    rangeMessage: formLabel(fieldOf(row, 'rangevalidationerrormessage'), ''),
    cssClass: fieldOf(row, 'cssclass') ?? '',
    controlStyle: Number.isFinite(style) ? style : null,
    // Survey control styles (constant sum, rank order, matrix, multiple choice, stack rank) group cells by name.
    groupName: String(fieldOf(row, 'groupname') ?? ''),
    lookupStyle: style === 756150000 ? 'dropdown' : field.lookupStyle,
    ignoreDefault: truthy(fieldOf(row, 'ignoredefaultvalue')),
    randomize: truthy(fieldOf(row, 'randomizeoptionsetvalues')),
    prepopulateType: row ? Number(fieldOf(row, 'prepopulatetype')) : null,
    prepopulate: formFieldPrepopulate(row, identity, now),
    description,
    createFormId: canonicalId(
      fieldOf(row, 'entityformforcreate') ?? fieldOf(row, 'entityformforcreateinwebformmetadata'),
    ),
    minimum: field.minimum ?? field.minValue,
    maximum: field.maximum ?? field.maxValue,
    // The Dataverse composite full name (the computed fullname column, valid for neither create
    // nor update): the platform's full name composite box, required and without a maximum
    // length; the platform composes it from the name parts.
    ...(isFullNameComposite(field) ? { composite: 'fullname', required: true, maxLength: undefined } : {}),
    // A computed composite address (<prefix>_composite, valid for neither create nor update): the
    // platform's address composite box and its parts container.
    ...(isAddressComposite(field) ? { composite: 'address', maxLength: undefined } : {}),
  };
}

function formFieldTooltip(field, componentMetadata, formLanguage) {
  return truthy(fieldOf(componentMetadata, 'tooltipenabled')) ? columnDescription(field, formLanguage) : '';
}

function formFieldOwnerLocked(field, immutable, readOnly) {
  return field.name === 'ownerid' && !field.readOnly && !immutable && !readOnly;
}

function formFieldReadOnly(field, immutable, control, readOnly) {
  return Boolean(
    field.readOnly || immutable || readOnly || /^(state|status)$/.test(control) || field.name === 'ownerid',
  );
}

function formFieldRequired(field, row, forceRequired, recommendedRequired) {
  return Boolean(
    truthy(fieldOf(row, 'fieldisrequired')) ||
    forceRequired ||
    field.required ||
    (recommendedRequired && /recommended/i.test(field.requiredLevel ?? '')),
  );
}

function formFieldPrepopulate(row, identity, now) {
  return row && fieldOf(row, 'prepopulatetype') != null ? prepopulateValue(row, identity, now) : undefined;
}

function fieldImmutable(field, mode) {
  // The calculated address value is immutable, while its source-defined editor
  // writes the component columns. Form/control read-only state still applies.
  if (isAddressComposite(field)) return false;
  if (mode === FORM_MODE.insert) return field.validForCreate === false;
  if (mode === FORM_MODE.edit) return field.validForUpdate === false;
  return false;
}

function formFieldDescription(field, row, formLabel) {
  if (!row || !truthy(fieldOf(row, 'adddescription'))) return null;
  const text =
    truthy(fieldOf(row, 'useattributedescriptionproperty')) && !fieldOf(row, 'description')
      ? (field.description ?? '')
      : formLabel(fieldOf(row, 'description'), '');
  return { text, position: Number(fieldOf(row, 'descriptionposition')) };
}

function isFullNameComposite(field) {
  return field.name === 'fullname' && field.validForCreate === false && field.validForUpdate === false;
}

function isAddressComposite(field) {
  return /^[a-z]+\d*_composite$/.test(field.name) && field.validForCreate === false && field.validForUpdate === false;
}

function resolveFormFieldValue(field, context) {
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
function referenceParameters(params, mode) {
  return mode === FORM_MODE.insert && params.refentity && params.refid && params.refrel
    ? { entity: params.refentity, id: params.refid, rel: params.refrel }
    : null;
}

/** A posted lookup value with its display name and table (native-form-submission.mjs postedLookups), or null. */
// A posted hidden JSON input shown again: a code component's text stays its posted hidden value (pcf-field-host.mjs
// re-shows it as posted); a rich text editor's JSON string is its HTML (as lib/native-form-submission.mjs decodes it).
function reshownPcfHidden(value, binding) {
  return typeof value === 'string' && binding === 'pcf' ? pcfHiddenValue(value) : null;
}

function reshownRichTextHtml(value, binding) {
  if (typeof value !== 'string' || binding !== 'richtext' || !value.startsWith('"')) return null;
  try {
    const text = JSON.parse(value);
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

function postedLookup(value, column, lookups, mapping) {
  const posted = value && Object.hasOwn(lookups ?? {}, column) ? lookups[column] : null;
  if (!posted) return null;
  const relation = Object.values(mapping.relationships ?? {}).find(
    (candidate) => candidate.many === false && candidate.from === column && candidate.entity === posted.entity,
  );
  return { id: value, logical_name: relation?.entity, name: posted.name };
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

function booleanCellClass(field) {
  const classId = canonicalId(field.controlClassId);
  if (field.controlStyle === 100000007) return 'checkbox-cell';
  if (classId === DROPDOWN_CLASS) return 'boolean-dropdown-cell';
  if (classId === RADIO_CLASS) return 'boolean-radio-cell';
  return 'checkbox-cell';
}

function numericCellClass(field) {
  if (field.control === 'integer' && (field.controlStyle === 100000004 || field.controlStyle === 100000005))
    return 'rank-order-cell';
  if (field.control === 'integer' && field.controlStyle === 100000008) return 'stack-rank-cell';
  if (field.control === 'integer' && field.controlStyle === 100000003) return 'constant-sum form-control-cell';
  return `${field.control} form-control-cell`;
}

function findQuickForm(schemas, entity, controlId, params, onHost = null) {
  let quick = null;
  for (const [hostId, schema] of Object.entries(schemas ?? {})) {
    quick = findHostedQuickForm(hostId, schema, entity, controlId, params, onHost);
    if (quick) break;
  }
  return quick;
}

/** The last quick view cell of one host form (or of its steps) that matches, reporting each match's host. */
function findHostedQuickForm(hostId, schema, entity, controlId, params, onHost) {
  let quick = null;
  for (const candidate of [schema, ...(schema?.steps ?? [])]) {
    for (const cell of formCells(candidate)) {
      if (isQuickFormCell(cell, entity, controlId, params)) {
        quick = cell;
        // Render provenance: the form (and its basic form or advanced form step) that hosts the quick view.
        onHost?.({
          hostId,
          stepId: candidate === schema ? null : (candidate.stepId ?? null),
          formId: candidate.formId ?? null,
        });
      }
    }
  }
  return quick;
}

function isQuickFormCell(cell, entity, controlId, params) {
  return (
    cell.type === 'quickform' &&
    cell.schema &&
    canonicalId(cell.entity) === entity &&
    (!controlId || cell.id === controlId) &&
    (!params.formname || [cell.schema.formName, cell.schema.title, cell.label].includes(params.formname))
  );
}

function renderProgressStep(step, index, context) {
  const { stepIndex, bs, title, progressBindings, length, prepend } = context;
  const completed = index < stepIndex;
  const opening = progressStepOpening(completed, index, stepIndex, bs);
  let selection;
  const label = title(step, (value) => {
    selection = value;
  });
  appendProgressBinding(progressBindings, step, selection, length, opening.length);
  const icon = progressStepIcon(completed, bs);
  const item = opening + (prepend ? `<span class="number">${index + 1}</span>` : '') + label + icon + '</li>';
  return { item, length: length + item.length };
}

function progressStepOpening(completed, index, stepIndex, bs) {
  if (completed) {
    if (bs.v5) return '<li class="list-group-item text-muted list-group-item-success">';
    return '<li class="list-group-item text-muted list-group-item-success complete">';
  }
  return `<li class="list-group-item ${index === stepIndex ? 'active' : 'incomplete'}">`;
}

function appendProgressBinding(progressBindings, step, selection, length, openingLength) {
  const id = canonicalId(step.stepId);
  const record = step.metadata;
  if (!id || canonicalId(record?.id) !== id) return;
  const sourceSelectors = [{ recordId: id, field: '$record' }];
  if (!selection?.fallback)
    sourceSelectors.push({
      recordId: id,
      field: 'title',
      ...(Number.isSafeInteger(selection?.lcid) ? { lcid: selection.lcid } : {}),
    });
  else if (typeof fieldOf(record, 'name') === 'string') sourceSelectors.push({ recordId: id, field: 'name' });
  progressBindings.push({
    start: length,
    end: length + openingLength,
    tag: 'li',
    attributes: [],
    component: { kind: 'advanced-form-step', key: 'advanced-form-step:' + id, id, name: record.name },
    sourceSelectors,
  });
}

/**
 * The steps from the start step to the form's end that lead through the rendered step: each step's next step, or the
 * step a condition leads to otherwise where the rendered step is only reached that way.
 */
function advancedStepChain(schema, selected) {
  const steps = new Map();
  for (const step of schema.steps) if (!steps.has(canonicalId(step.stepId))) steps.set(canonicalId(step.stepId), step);
  const follow = (first, chain) => {
    const seen = new Set(chain);
    for (let step = first; step && !seen.has(step); step = steps.get(canonicalId(step.nextStepId))) {
      seen.add(step);
      chain.push(step);
    }
    return chain;
  };
  const start = steps.get(canonicalId(schema.initialStepId));
  const chain = follow(start, []);
  if (!start || chain.includes(selected)) return chain;
  // Breadth first from the start step, so each step is visited once.
  const previous = new Map([[start, null]]);
  for (const step of previous.keys())
    for (const id of [step.nextStepId, step.type === 'condition' ? step.conditionDefaultNextStepId : null]) {
      const next = steps.get(canonicalId(id));
      if (next && !previous.has(next)) previous.set(next, step);
    }
  if (!previous.has(selected)) return chain;
  const path = [];
  for (let step = previous.get(selected); step; step = previous.get(step)) path.unshift(step);
  return follow(selected, path);
}

function progressStepIcon(completed, bs) {
  if (!completed) return '';
  if (bs.v5) return '<span class="fa-solid fa-check" role="img" aria-label="Completed"></span>';
  return '<span class="glyphicon glyphicon-ok"></span>';
}

/** Native quick view form document (/_portal/quickform-template-path/{websiteId}). */
export async function renderQuickForm({
  portal,
  schemas,
  store,
  readProvider,
  identity,
  params,
  metadata,
  globalChoices = null,
  language = null,
  onComponentRendered = null,
  diagnostic = null,
}) {
  const entity = canonicalId(params.entityname);
  const controlId = params.controlid;
  let host = null;
  const quick = findQuickForm(schemas, entity, controlId, params, (found) => {
    host = found;
  });
  if (!quick)
    throw componentError('The quick view form is not part of an exported form layout.', 404, 'QUICKFORM_NOT_FOUND');
  const record = params.entityid ? await readProvider.get(entity, params.entityid, identity) : null;
  if (!record)
    throw componentError(
      `Entity '${entity}' With Id = ${canonicalId(params.entityid)} Does Not Exist`,
      404,
      'QUICKFORM_RECORD_NOT_FOUND',
    );
  // The platform renders the quick view as a read-only entity form view named by the control id
  // (ContentContainer_FormPanel > #<controlid>.form-readonly.entity-form.crmEntityFormView).
  const view = String(quick.id);
  // Render provenance (lib/component-provenance.mjs): the quick view, its form and the host form control.
  onComponentRendered?.({
    type: 'quick-view',
    id: view,
    entity,
    formId: quick.schema.formId ? canonicalId(quick.schema.formId) : null,
    lookup: quick.lookup ?? null,
    host: host
      ? {
          id: canonicalId(host.hostId),
          stepId: canonicalId(host.stepId) || null,
          formId: canonicalId(host.formId) || null,
        }
      : null,
  });
  const { html } = await renderForm(
    'entityform',
    view,
    { user: identity, identity, request: { params: {} }, __language: language },
    {
      portal,
      store,
      readProvider,
      metadata,
      globalChoices,
      schemas: { [view]: { entity, mode: FORM_MODE.readOnly, ...quick.schema } },
      referenceForm: {
        definition: {
          id: view,
          name: view,
          entityName: entity,
          mode: FORM_MODE.readOnly,
          metadata: { adx_entityname: entity, adx_mode: FORM_MODE.readOnly },
        },
        id: canonicalId(params.entityid),
        ids: {
          wrapper: view,
          panel: view,
          view,
          names: `ctl00$ContentContainer$${view}$`,
          buttons: 'ctl00$ContentContainer$',
        },
        className: ' crmEntityFormView',
      },
      onComponentRendered,
      diagnostic,
    },
  );
  return `<div id="ContentContainer_FormPanel">${html}</div>`;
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
