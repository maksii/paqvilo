// What a .NET build prints, for the command and for the build before a start.
const STATUS_TEXT = { built: 'built', current: 'up to date', stale: 'missing or out of date', failed: 'FAILED' };

export function buildLines({ builds, diagnostics }) {
  if (!builds.length) return ['No dotnetBuilds are configured.'];
  return [
    ...diagnostics.map(({ message }) => message),
    ...builds.flatMap(({ name, status, reason, output, durationMs }) => [
      `${name}: ${STATUS_TEXT[status]}` +
        (status === 'stale' ? ` (${reason})` : '') +
        (durationMs === undefined ? '' : ` in ${(durationMs / 1000).toFixed(1)} s`),
      ...(output ? output.split(/\r?\n/).map((line) => `  ${line}`) : []),
    ]),
  ];
}

export function buildProgress({ name, status, reason, pid }) {
  if (status !== 'waiting') return `Building ${name}: ${reason}`;
  return 'Waiting for another build' + (pid ? ` (process ${pid})` : '');
}
