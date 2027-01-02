// What the owner of a deployment profile would change so that it matches the hosted site, one item for each difference. The
// report is meant to be handed over: it names records, files and values, and no value that could be a secret.
import path from 'node:path';
import { plural } from '../../lense/findings.mjs';
import { UNCLASSIFIED } from './harmless-values.mjs';
import { hostedRowName, isDifference, isNotShown, localName } from './hosted-comparison.mjs';

const VARIABLE_KIND = 'environmentvariable';
const MAX_SHOWN = 2000;

/** A value as the report shows it: the text, `secret` for a hidden one, or null for a missing one. */
function shown(text, { secret, unclassified }, exists) {
  if (unclassified) return exists ? { secret: true, unclassified: true } : null;
  if (secret) return exists ? { secret: true } : null;
  if (text === null) return null;
  return text.length > MAX_SHOWN ? { characters: text.length } : { text };
}

/** The file that states the local value: of the profile, else of the export. */
function fileOf(row, { profile, profileConfig, roots }) {
  if (row.kind !== VARIABLE_KIND) return relative(row.file, roots);
  if (row.from !== 'profile') return null;
  const files = [profileConfig.profiles[profile]?.environmentVariables ?? []].flat();
  return files.map((file) => relative(file, roots)).join(', ') || null;
}

function relative(file, roots) {
  if (typeof file !== 'string') return null;
  const root = roots.find((folder) => file.startsWith(folder + path.sep));
  return (root ? path.relative(root, file) : path.basename(file)).replaceAll('\\', '/');
}

function changeText(row, local) {
  const name = hostedRowName(row);
  const place =
    row.from === 'profile' ? `the profile ${local}` : `the profile ${local}, which now takes the exported value,`;
  if (row.twice)
    return `The hosted site has ${name} twice: ${row.twice.join(' and ')}. Decide which one stays and remove the other there.`;
  if (isNotShown(row))
    return `No visible effect: the content page of this page decides what shows. Nothing has to change for ${name}.`;
  if (row.hasName) return `Check ${name}: the export has this name on a record with another ID.`;
  if (row.binding) return `Give ${name} the same source as on the hosted site: a value of its own, or the variable.`;
  if (row.roles?.change === 'include')
    return `Assign ${row.roles.names} to ${row.kind} ${row.label ?? row.key} in ${place}.`;
  if (row.roles) return `Remove ${row.roles.names} from ${row.kind} ${row.label ?? row.key} in ${place}.`;
  if (row.field === null && row.result === 'local-only')
    return `Deactivate ${name} in the profile ${local}, or create it on the hosted site.`;
  if (row.field === null) return `Add ${name} to the export, or remove it from the hosted site.`;
  if (row.field === 'statecode') return `Make ${row.kind} ${row.key} ${row.hostedText} in the profile ${local}.`;
  if (row.result === 'local-only') return `Remove the value of ${name} from ${place} or set it on the hosted site.`;
  if (row.unclassified) return `Check ${name} on the hosted site: its value is another one, and is not shown.`;
  if (row.secret) return `Check ${name} against your vault: the hosted secret is another one.`;
  return `Set ${name} in ${place} to the hosted value.`;
}

/** The items of the report for the compared profiles; differences that are only white space are left out. */
export function ownerReport(results, { profileConfig, roots, site }) {
  return {
    site,
    profiles: results.map(({ profile, environment, capture, rows }) => ({
      profile,
      environment,
      capturedAt: capture.capturedAt,
      stale: capture.stale,
      items: rows
        .filter((row) => isDifference(row) && !row.whitespace)
        .map((row) => ({
          name: hostedRowName(row),
          kind: row.kind,
          ...(row.recordId ? { recordId: row.recordId } : {}),
          change: changeText(row, localName(profile)),
          ...(row.access ? { changesAccess: true } : {}),
          ...(row.field === null && row.result === 'hosted-only' ? { onlyHosted: true } : {}),
          ...(row.grants ? { grants: row.grants } : {}),
          ...(row.twice ? { twice: row.twice } : {}),
          ...(isNotShown(row) ? { noVisibleEffect: true } : {}),
          file: fileOf(row, { profile, profileConfig, roots }),
          now: shown(row.localText, row, row.result !== 'hosted-only'),
          hosted: shown(row.hostedText, row, row.result !== 'local-only'),
          ...(row.difference ? { difference: row.difference } : {}),
        })),
    })),
  };
}

function valueLines(label, value) {
  if (value === null) return [`- ${label}: none`];
  if (value.unclassified) return [`- ${label}: not shown, ${UNCLASSIFIED}`];
  if (value.secret) return [`- ${label}: a secret, not shown`];
  if (value.characters) return [`- ${label}: ${value.characters} characters, not shown`];
  return fencedLines(label, value.text.split('\n'));
}

function fencedLines(label, lines) {
  const longest = Math.max(2, ...[...lines.join('\n').matchAll(/`+/g)].map(([ticks]) => ticks.length));
  const fence = '`'.repeat(longest + 1);
  // Indented, so that the text belongs to its list item.
  return [`- ${label}:`, '', ...[fence, ...lines, fence].map((line) => `  ${line}`.trimEnd()), ''];
}

/** The changed lines, which stand for both texts when they are all there. */
function differenceLines({ removed, added, lines, omitted }) {
  const more = omitted ? `; ${plural(omitted, 'more line')} not shown` : '';
  return fencedLines(`Difference (${plural(removed, 'line')} only here, ${added} only hosted${more})`, lines);
}

/** The records that only the hosted site has by kind, with what each one gives to a visitor. */
function onlyHostedLines(items) {
  const groups = Map.groupBy(
    items.filter(({ onlyHosted }) => onlyHosted),
    ({ kind }) => kind,
  );
  if (!groups.size) return [];
  const line = ({ name, kind, grants }) => {
    const given = grants ? `: gives ${grants}` : '';
    return `- ${name.slice(kind.length + 1)}${given}`;
  };
  return [
    '',
    '### Only on the hosted site',
    ...[...groups].flatMap(([kind, own]) => ['', `${kind} (${own.length}):`, '', ...own.map(line)]),
  ];
}

const itemLines = ({ name, change, changesAccess: access, file, recordId, grants, now, hosted, difference, twice }) => [
  '',
  `### ${name}`,
  '',
  change,
  '',
  ...(access ? ['- Changes who may read or write.'] : []),
  ...(file ? [`- File: ${file}`] : []),
  ...(recordId ? [`- Record: ${recordId}`] : []),
  ...(grants ? [`- Gives ${grants}.`] : []),
  ...(difference ? differenceLines(difference) : []),
  ...(twice || difference?.isWhole ? [] : [...valueLines('Now', now), ...valueLines('Hosted', hosted)]),
];

function profileLines({ profile, environment, capturedAt, stale, items }) {
  const age = stale ? ' (too old to rely on: capture again)' : '';
  return [
    '',
    `## ${localName(profile)} and ${environment}`,
    '',
    `Hosted values captured ${capturedAt}${age}.`,
    ...onlyHostedLines(items),
    ...(items.length ? items.flatMap(itemLines) : ['', 'No difference.']),
  ];
}

/** The report as Markdown. */
export const ownerReportText = (
  { site, profiles },
  { title = `Deployment profiles of ${site} that differ from the hosted site`, owner = 'the profiles' } = {},
) =>
  [
    `# ${title}`,
    '',
    `For the owner of ${owner}. Decide for each item which side is right; the hosted value can be the wrong one.`,
    ...profiles.flatMap(profileLines),
  ]
    .join('\n')
    .trimEnd() + '\n';
