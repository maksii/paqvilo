import { parse } from 'parse5';

export const managedRichTextPreviewPath = '/webresources/msdyn_/RichTextEditorControl/Preview/browserPreviewFrame.html';
export const managedRichTextPreviewMaxBytes = 32 * 1024;

const contentNodes = (node) =>
  (node?.childNodes ?? []).filter((child) => child.nodeName !== '#text' || child.value.trim() !== '');

const previewMessages = [
  'message',
  'getHeight',
  'setHeight',
  'setContent',
  'contentLoaded',
  'openAttachmentPreviewDialog',
];
const receiverOperations = ['postMessage', 'addEventListener', 'document.body', 'innerHTML'];
const unrelatedPageCode =
  /document\.cookie|(?:local|session)Storage|XMLHttpRequest|sendBeacon|\b(?:fetch|eval|import)\s*\(|__VIEWSTATE|__RequestVerificationToken|\bBearer\s+/i;

/** Admit only the platform's inert document shell and its inline preview message receiver. */
export function isManagedRichTextPreviewDocument(bytes) {
  if (!bytes.length || bytes.length > managedRichTextPreviewMaxBytes) return false;
  let html;
  try {
    html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  const [doctype, document, ...documentRest] = contentNodes(parse(html));
  const [head, body, ...htmlRest] = contentNodes(document);
  const [script, ...headRest] = contentNodes(head);
  const [code, ...scriptRest] = contentNodes(script);
  if (
    doctype?.nodeName !== '#documentType' ||
    doctype.name !== 'html' ||
    doctype.publicId ||
    doctype.systemId ||
    documentRest.length ||
    htmlRest.length ||
    headRest.length ||
    scriptRest.length ||
    contentNodes(body).length
  )
    return false;
  if (
    ![
      [document, 'html'],
      [head, 'head'],
      [body, 'body'],
      [script, 'script'],
    ].every(([node, tag]) => node?.tagName === tag && node.attrs.length === 0) ||
    code?.nodeName !== '#text'
  )
    return false;
  return (
    receiverOperations.every((operation) => code.value.includes(operation)) &&
    previewMessages.every((message) => code.value.includes(`"${message}"`) || code.value.includes(`'${message}'`)) &&
    !unrelatedPageCode.test(code.value)
  );
}
