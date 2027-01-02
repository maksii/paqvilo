// The $batch requests of a test, and the statuses of their parts.

/** The arguments of a JSON request for a batch: each part is [method, path, body], and with its own
 * headers, whose body is sent as it is, [method, path, text, headers]; `changeSet` puts all in one change set. */
export function batchParts(parts, { changeSet = false } = {}) {
  const boundary = changeSet ? 'c' : 'b';
  const lines = changeSet ? ['--b', 'Content-Type: multipart/mixed; boundary=c', ''] : [];
  for (const [index, [method, path, body = {}, headers]] of parts.entries())
    lines.push(
      `--${boundary}`,
      'Content-Type: application/http',
      'Content-Transfer-Encoding: binary',
      `Content-ID: ${index + 1}`,
      '',
      `${method} /api/data/v9.2/${path} HTTP/1.1`,
      ...Object.entries(headers ?? { 'Content-Type': 'application/json' }).map(([name, value]) => `${name}: ${value}`),
      '',
      headers ? body : JSON.stringify(body),
    );
  lines.push(`--${boundary}--`, ...(changeSet ? ['--b--'] : []), '');
  return ['POST', '$batch', lines.join('\r\n'), { 'content-type': 'multipart/mixed; boundary=b' }];
}

/** The status of each part that a batch answered. */
export const partStatuses = (text) => [...text.matchAll(/^HTTP\/1\.1 (\d+)/gm)].map(([, status]) => Number(status));
