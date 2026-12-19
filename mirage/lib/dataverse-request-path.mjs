// What the servers in front of the Web API do with a request path, and how the service reads the segments of one.

const CONTROL = /%(?:[01][0-9a-f]|7f)/i;
// Percent codes that are no UTF-8 decode byte by byte, so none of them is left to look encoded twice.
const decoded = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/%([0-9a-f]{2})/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));
  }
};
const refusal = (status, headers, body) => ({
  status,
  bare: true,
  unmetered: true,
  headers: {
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'x-ms-service-request-id': '',
    ...headers,
  },
  body,
});

/** The hosting web server's standard error page (CRLF line ends). */
export function webServerPage(title, text) {
  return [
    '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">',
    '<html xmlns="http://www.w3.org/1999/xhtml">',
    '<head>',
    '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"/>',
    `<title>${title}</title>`,
    '<style type="text/css">',
    '<!--',
    'body{margin:0;font-size:.7em;font-family:Verdana, Arial, Helvetica, sans-serif;background:#EEEEEE;}',
    'fieldset{padding:0 15px 10px 15px;} ',
    'h1{font-size:2.4em;margin:0;color:#FFF;}',
    'h2{font-size:1.7em;margin:0;color:#CC0000;} ',
    'h3{font-size:1.2em;margin:10px 0 0 0;color:#000000;} ',
    '#header{width:96%;margin:0 0 0 0;padding:6px 2% 6px 2%;font-family:"trebuchet MS", Verdana, sans-serif;color:#FFF;',
    'background-color:#555555;}',
    '#content{margin:0 0 0 2%;position:relative;}',
    '.content-container{background:#FFF;width:96%;margin-top:8px;padding:10px;position:relative;}',
    '-->',
    '</style>',
    '</head>',
    '<body>',
    '<div id="header"><h1>Server Error</h1></div>',
    '<div id="content">',
    ' <div class="content-container"><fieldset>',
    `  <h2>${title}</h2>`,
    `  <h3>${text}</h3>`,
    ' </fieldset></div>',
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\r\n');
}

// The page of the application framework for an error it does not describe.
// prettier-ignore
const RUNTIME_ERROR_PAGE = [
  '<!DOCTYPE html>',
  '<html>',
  '    <head>',
  '        <title>Runtime Error</title>',
  '        <meta name="viewport" content="width=device-width" />',
  '        <style>',
  '         body {font-family:"Verdana";font-weight:normal;font-size: .7em;color:black;} ',
  '         p {font-family:"Verdana";font-weight:normal;color:black;margin-top: -5px}',
  '         b {font-family:"Verdana";font-weight:bold;color:black;margin-top: -5px}',
  '         H1 { font-family:"Verdana";font-weight:normal;font-size:18pt;color:red }',
  '         H2 { font-family:"Verdana";font-weight:normal;font-size:14pt;color:maroon }',
  '         pre {font-family:"Consolas","Lucida Console",Monospace;font-size:11pt;margin:0;padding:0.5em;line-height:14pt}',
  '         .marker {font-weight: bold; color: black;text-decoration: none;}',
  '         .version {color: gray;}',
  '         .error {margin-bottom: 10px;}',
  '         .expandable { text-decoration:underline; font-weight:bold; color:navy; cursor:pointer; }',
  '         @media screen and (max-width: 639px) {',
  '          pre { width: 440px; overflow: auto; white-space: pre-wrap; word-wrap: break-word; }',
  '         }',
  '         @media screen and (max-width: 479px) {',
  '          pre { width: 280px; }',
  '         }',
  '        </style>',
  '    </head>',
  '',
  '    <body bgcolor="white">',
  '',
  '            <span><H1>Server Error in \'/\' Application.<hr width=100% size=1 color=silver></H1>',
  '',
  '            <h2> <i>Runtime Error</i> </h2></span>',
  '',
  '            <font face="Arial, Helvetica, Geneva, SunSans-Regular, sans-serif ">',
  '',
  '            <b> Description: </b>An application error occurred on the server. The current custom error settings for this application prevent the details of the application error from being viewed remotely (for security reasons). It could, however, be viewed by browsers running on the local server machine.',
  '            <br><br>',
  '',
  '            <b>Details:</b> To enable the details of this specific error message to be viewable on remote machines, please create a &lt;customErrors&gt; tag within a &quot;web.config&quot; configuration file located in the root directory of the current web application. This &lt;customErrors&gt; tag should then have its &quot;mode&quot; attribute set to &quot;Off&quot;.<br><br>',
  '',
  '            <table width=100% bgcolor="#ffffcc">',
  '               <tr>',
  '                  <td>',
  '                      <code><pre>',
  '',
  '&lt;!-- Web.Config Configuration File --&gt;',
  '',
  '&lt;configuration&gt;',
  '    &lt;system.web&gt;',
  '        &lt;customErrors mode=&quot;Off&quot;/&gt;',
  '    &lt;/system.web&gt;',
  '&lt;/configuration&gt;</pre>                      </code>',
  '',
  '                  </td>',
  '               </tr>',
  '            </table>',
  '',
  '            <br>',
  '',
  '            <b>Notes:</b> The current error page you are seeing can be replaced by a custom error page by modifying the &quot;defaultRedirect&quot; attribute of the application&#39;s &lt;customErrors&gt; configuration tag to point to a custom error page URL.<br><br>',
  '',
  '            <table width=100% bgcolor="#ffffcc">',
  '               <tr>',
  '                  <td>',
  '                      <code><pre>',
  '',
  '&lt;!-- Web.Config Configuration File --&gt;',
  '',
  '&lt;configuration&gt;',
  '    &lt;system.web&gt;',
  '        &lt;customErrors mode=&quot;RemoteOnly&quot; defaultRedirect=&quot;mycustompage.htm&quot;/&gt;',
  '    &lt;/system.web&gt;',
  '&lt;/configuration&gt;</pre>                      </code>',
  '',
  '                  </td>',
  '               </tr>',
  '            </table>',
  '',
  '            <br>',
  '',
  '            </font>',
  '',
  '    </body>',
  '</html>',
  '',
].join('\r\n');

/**
 * The answer of a server that refuses a path before the service sees it, or null (live open38 char.*, open39). The listener
 * takes no control character, the web server no plus sign and nothing that decodes a second time, the framework no & or ?.
 * No caller is known there, so each is answered without a sign-in.
 */
export function refusedPath(pathname, invalidUrl) {
  const path = String(pathname);
  if (CONTROL.test(path)) return invalidUrl();
  const once = decoded(path);
  if (once.includes('+') || /%[0-9a-f]{2}/i.test(once))
    return refusal(
      404,
      { 'Content-Type': 'text/html' },
      webServerPage(
        '404 - File or directory not found.',
        'The resource you are looking for might have been removed, had its name changed, or is temporarily unavailable.',
      ),
    );
  if (/[&?]/.test(once))
    return refusal(400, { 'Cache-Control': 'private', 'Content-Type': 'text/html; charset=utf-8' }, RUNTIME_ERROR_PAGE);
  return null;
}

/**
 * The path as the service reads it: an escaped slash and a backslash part segments like a slash, empty segments count for
 * nothing, and spaces at the end are dropped (live open39 after.*, open40 path.*). The root keeps its slash, and its
 * /api/data part is read in any letter case (live cov2-cross path-prefix-case).
 */
export function servicePath(pathname) {
  const match = /^(\/api\/data\/v[\d.]+\/)(.*)$/i.exec(pathname);
  if (!match) return pathname;
  const [, root, rest] = match;
  const path = rest.replace(/%2f|%5c|\\/gi, '/').replace(/(?:%20)+$/, '');
  return '/api/data/' + root.slice('/api/data/'.length) + path.split('/').filter(Boolean).join('/');
}

// A name, and the text within the parentheses after it; open when the segment does not end where they close.
function segmentOf(text) {
  const at = text.indexOf('(');
  if (at < 0) return { name: text };
  return text.endsWith(')') ? { name: text.slice(0, at), args: text.slice(at + 1, -1) } : { name: text, open: true };
}
const SYNTAX = { status: 400, message: 'Bad Request - Error in query syntax.' };
const BRACED_KEY = /(?:^|[=,])\s*\{/;
const NOT_IMPLEMENTED = { notImplemented: true };
const last = (name, status) => ({
  status,
  message: `The request URI is not valid. The segment '${name}' must be the last segment in the URI because it is one of the following: $ref, $batch, $count, $value, $metadata, a named media resource, an action, a noncomposable function, an action import, a noncomposable function import, an operation with void return type, or an operation import with void return type.`,
});

/** The segments of a service path, each with its key or parameters. */
export const pathSegments = (pathname) =>
  (/^\/api\/data\/v[\d.]+\/(.*)$/i.exec(pathname)?.[1] ?? '').split('/').filter(Boolean).map(decoded).map(segmentOf);

// A first segment that names no set: an operation, which must be the last one when it takes no composition, or nothing.
// A JSON object written in an operation's parentheses: its first annotation is read where none is expected (live
// cov-operations ref-inline-json-in-parens).
function inlineAnnotation(args) {
  const annotation = /=\s*\{\s*"@([\w.]+)"\s*:/.exec(args ?? '')?.[1];
  return annotation
    ? {
        status: 400,
        message: `The annotation '${annotation}' was found. This annotation is either not recognized or not expected at the current position.`,
      }
    : null;
}

function notSetProblem(head, second, isOperation) {
  if (isOperation(head.name)) return second ? last(head.name, 400) : inlineAnnotation(head.args);
  return { status: 404, message: `Resource not found for the segment '${head.name}'.` };
}

// A segment after a set named without a key.
function collectionProblem(head, second, third) {
  if (second.name === '$count') return third ? last('$count', 404) : null;
  if (second.name === '$ref') return NOT_IMPLEMENTED;
  if (second.name === '$value') return { status: 400, message: '$value cannot be applied to a collection.' };
  return second.name.startsWith('$') ? lastSegment(head.name) : SYNTAX;
}
const lastSegment = (name) => ({
  status: 400,
  message: `The request URI is not valid. Since the segment '${name}' refers to a collection, this must be the last segment in the request URI or it must be followed by an function or action that can be bound to it otherwise all intermediate segments must refer to a single resource.`,
});

/**
 * Why the service cannot read a path, or null when the segments say nothing of it: { status, message }, a repeated request id
 * for a segment below a row, notImplemented or notAllowed (live open39, open40 path.*, *.get.ref, *.get.rowValue).
 * isSet and isOperation tell what the first segment names.
 */
export function pathProblem(segments, { isSet, isOperation, isMetadataSet }) {
  const [head, second, third] = segments;
  if (!head) return null;
  if (head.open) return SYNTAX;
  if (['$metadata', '$batch'].includes(head.name)) return second ? last(head.name, 404) : null;
  if (isMetadataSet(head.name)) return metadataProblem(head, second, segments);
  if (!isSet(head.name)) return notSetProblem(head, second, isOperation);
  if (!second) return SYNTAX;
  if (second.open) return SYNTAX;
  if (second.name.startsWith('Microsoft.Dynamics.CRM.')) return null;
  if (!head.args?.trim()) return collectionProblem(head, second, third);
  // A key in braces is the URI parser's syntax error, whatever follows it (live cov9-odata-query
  // filter.uppercaseGuidLiteral.keyed.property.braced).
  if (BRACED_KEY.test(head.args)) return SYNTAX;
  // Empty parentheses after a row name an operation without its namespace, which the service does not find (live
  // cov-operations unqualified-bound-function).
  if (second.args === '') return { status: 404, message: `Resource not found for the segment '${second.name}()'` };
  if (second.args !== undefined) return null;
  return rowSegmentProblem(head, second, third);
}

// A definition set: a part of an item needs the item's key (live 2026-12-17 EntityDefinitions/Attributes, /Nope, /nope(1),
// /$nope).
function metadataProblem(head, second, segments) {
  if (segments.some((segment) => segment.open)) return SYNTAX;
  if (!second || head.args?.trim() || /^(?:\$(?:ref|value|count)$|Microsoft\.Dynamics\.CRM\.)/.test(second.name))
    return null;
  return second.name.startsWith('$') ? lastSegment(head.name) : SYNTAX;
}

// A segment without parentheses after a row.
function rowSegmentProblem(head, second, third) {
  if (third)
    return { status: 400, message: `The URI segment '${third.name}' is invalid after the segment '${second.name}'.` };
  if (second.name === '$ref') return NOT_IMPLEMENTED;
  if (second.name === '$value') return { notAllowed: true };
  // A row is no collection to count (live cov-odata-query path.entityCount).
  if (second.name === '$count')
    return {
      status: 404,
      message: `The request URI is not valid. $count cannot be applied to the segment '${head.name}' since $count can only follow an entity set, a collection navigation property, a structural property of collection type, an operation returning collection type or an operation import returning collection type.`,
    };
  return { status: 404, message: `Resource not found for the segment '${second.name}'`, repeated: true };
}
