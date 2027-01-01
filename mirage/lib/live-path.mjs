export const liveBridgeError = (message, status = 502) =>
  Object.assign(new Error(message), { status, code: 'LIVE_BRIDGE' });

/** Validate before URL normalization can hide traversal or encoded separators. */
export function validateLivePath(pathname) {
  if (arguments.length === 0) throw new TypeError('validateLivePath(pathname) requires an origin-relative path.');
  if (
    typeof pathname !== 'string' ||
    !pathname.startsWith('/') ||
    pathname.startsWith('//') ||
    // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
    /[\\\u0000-\u001f\u007f#]/.test(pathname)
  )
    throw liveBridgeError(
      'Live paths must be relative to the configured origin without fragments or control characters.',
      400,
    );
  let decoded = pathname.split('?')[0];
  for (let i = 0; i < 3; i++) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      throw liveBridgeError('Live path has invalid percent encoding.', 400);
    }
    if (
      decoded.includes('\\') ||
      decoded.startsWith('//') ||
      decoded.split('/').some((s) => s === '..' || s === '.') ||
      // eslint-disable-next-line no-control-regex -- This parser intentionally recognizes control bytes in untrusted text.
      /[\u0000-\u001f\u007f?#]/.test(decoded)
    )
      throw liveBridgeError('Live path traversal or encoded path delimiters are not allowed.', 400);
    if (!/%[\da-f]{2}/i.test(decoded)) break;
  }
  return pathname;
}
