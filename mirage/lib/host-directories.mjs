/**
 * Physical folders of the hosted runtime that IIS answers before any portal page, even a published page at the same
 * URL (hosted Power Pages capture, 2026-12-05, one site, anonymous curl and a signed-in browser):
 * - without the trailing slash: 301 to the same-case path with "/" ("Document Moved");
 * - with it: an anonymous visitor gets the site's sign-in redirect (as any page that requires sign-in); a signed-in
 *   visitor gets 403, with the IIS directory message for the folders listed with `message: true`, else an empty body
 *   and no content type.
 * Folder names match case-insensitively; the Location keeps the requested case.
 */
const HOST_DIRECTORIES = Object.freeze({
  scripts: { message: true },
  css: { message: true },
  content: { message: true },
  'xrm-adx': { message: true },
  js: { message: false },
  areas: { message: false },
});

/** The IIS request-filtering hidden segment: 404 with an empty body (anonymous capture, same site and date). */
const HIDDEN_DIRECTORY = 'bin';

const HOST_DIRECTORY_FORBIDDEN_MESSAGE = 'You do not have permission to view this directory or page.';

/**
 * The host folder a request path names, or null: `{ name, slash }` for /<folder> or /<folder>/,
 * `{ hidden: true }` for the hidden bin folder.
 */
export function hostDirectoryOf(pathname) {
  const match = /^\/([^/]+)(\/?)$/.exec(String(pathname ?? ''));
  if (!match) return null;
  const folder = match[1].toLowerCase();
  if (folder === HIDDEN_DIRECTORY) return { hidden: true };
  const entry = Object.hasOwn(HOST_DIRECTORIES, folder) ? HOST_DIRECTORIES[folder] : null;
  return entry ? { name: match[1], slash: match[2] === '/', message: entry.message } : null;
}

/**
 * The host's answer at a folder (hostDirectoryOf), or null when the site answers instead: an anonymous visitor at
 * /<folder>/ gets the site's sign-in redirect for a page that requires sign-in.
 */
export function hostDirectoryResponse(directory, { origin = '', search = '', signedIn = false } = {}) {
  if (!directory) return null;
  if (directory.hidden) return { status: 404, headers: { 'content-length': 0 }, body: Buffer.alloc(0) };
  if (!directory.slash) return hostDirectoryMoved(origin, directory.name, search);
  return signedIn ? hostDirectoryForbidden(directory.message) : null;
}

/** The IIS "Document Moved" answer of a folder requested without its slash; the query is kept. */
function hostDirectoryMoved(origin, name, search = '') {
  const location = `${origin}/${name}/${search}`;
  const body = Buffer.from(
    `<head><title>Document Moved</title></head>\n<body><h1>Object Moved</h1>This document may be found <a HREF="${location.replaceAll('"', '%22')}">here</a></body>`,
    'utf8',
  );
  return {
    status: 301,
    headers: { location, 'content-type': 'text/html; charset=UTF-8', 'content-length': body.byteLength },
    body,
  };
}

/** The IIS 403 a signed-in visitor gets at a folder. */
function hostDirectoryForbidden(message) {
  if (!message) return { status: 403, headers: { 'content-length': 0 }, body: Buffer.alloc(0) };
  const body = Buffer.from(HOST_DIRECTORY_FORBIDDEN_MESSAGE, 'utf8');
  return { status: 403, headers: { 'content-type': 'text/html', 'content-length': body.byteLength }, body };
}
