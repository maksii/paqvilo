/**
 * Fixed platform answers of a hosted Power Pages site (hosted Power Pages capture, 2026-12-05, one site with
 * Authentication/Registration/Enabled false, anonymous curl and a signed-in browser). Only GET was captured.
 */

/** /_services/about: the platform status page, byte for byte (CRLF line endings, no line break after the comment). */
export const SERVICES_ABOUT_DOCUMENT = [
  '<!DOCTYPE html >',
  '<html>',
  '  <head>',
  '    <title>Portals</title>',
  '    <link href="/css/bootstrap.min.css" rel="stylesheet" />',
  '  </head>',
  '  <body>',
  '    <div class="container">',
  '      <div>',
  '        <h2>Portals</h2>',
  '      </div>',
  '    </div>',
  '  </body>',
  '</html>',
  '<!-- Page OK -->',
].join('\r\n');

export const isServicesAbout = (pathname) => /^\/_services\/about$/i.test(String(pathname ?? ''));

/**
 * The answer of a registration route while registration is disabled, or null: /register is an empty text/html 404 and
 * /Account/Login/Register a plain-text "Not found." 404. `exportedPage` is true when the export has a page at the path.
 */
export function registrationDisabledAnswer(pathname, { exportedPage = false } = {}) {
  const text = String(pathname ?? '');
  if (/^\/register\/?$/i.test(text) && !exportedPage)
    return { status: 404, headers: { 'content-type': 'text/html', 'content-length': 0 }, body: Buffer.alloc(0) };
  if (/^\/account\/login\/register\/?$/i.test(text)) {
    const body = Buffer.from('Not found.', 'utf8');
    return {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': body.byteLength },
      body,
    };
  }
  return null;
}
