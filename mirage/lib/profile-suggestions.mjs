// The differences between two deployment profiles as entries of a corrections file. Every entry leaves `reason` and
// `defect` empty, so the file is refused until a person has decided about each one.
import { createHash } from 'node:crypto';
import YAML from '../../lense/yaml-lazy.mjs';
import { printable } from '../../lense/printable.mjs';
import { decidesAccess } from './access-facts.mjs';
import { auditText } from './audit-log.mjs';
import { looksSecret } from './companion-redaction.mjs';
import { correctedText, isSecretRow, rowName, rowTitle } from './profile-comparison.mjs';

// The field a correction changes when it names none.
export const DEFAULT_FIELDS = new Map([
  ['contentsnippet', 'value'],
  ['sitesetting', 'value'],
  ['webtemplate', 'source'],
  ['webfile', 'filecontent'],
  ['webpage', 'copy'],
  ['environmentvariable', 'value'],
]);
export const changesAccess = ({ kind, key, field, accessSetting }) =>
  Boolean(accessSetting) || decidesAccess(kind, key, [field]);

// The file is meant to be committed, and the text behind the hash of a short value is found by trying them all: 20 digits
// are the fewest that are out of reach.
const MIN_HASHED_LENGTH = 20;
const ADDRESS_PARAMETER = /[?&#;]([^=&#;?]+)=([^&#;]*)/g;
/** Whether one word of a text is an address with a user name, a signature, a code, a key or a generated value. */
const isCredentialAddress = (word) =>
  /:\/\/|[?&]/.test(word) &&
  (auditText(word, word.length) !== word ||
    [...word.matchAll(ADDRESS_PARAMETER)].some(([, name, value]) => looksSecret(name, value)));
export const holdsCredentialAddress = (value) => Boolean(value) && value.split(/[\s"'<>]+/).some(isCredentialAddress);

/** What the entry expects to find now: a value that reports print, else its hash (of a text with \n line ends). */
function expected(row, id) {
  const value = row.values.profiles.get(id);
  // A variable without a value differs from one with an empty value.
  if (value === null) return row.kind === 'environmentvariable' ? null : '';
  if (value === '' || row.profiles[id].state === 'shown') return value;
  return { sha256: row.field === 'filecontent' ? value : createHash('sha256').update(value).digest('hex') };
}

export const slug = (text) =>
  text
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean)
    .join('-');

function uniqueId(text, used) {
  const base = slug(text) || 'correction';
  let id = base;
  let count = 1;
  while (used.has(id)) id = `${base}-${++count}`;
  used.add(id);
  return id;
}

function changeOf(row, from, to) {
  const { profiles } = row.values;
  if (row.field === 'statecode') return { active: profiles.get(to) === 'active' };
  return { expect: expected(row, from), set: { profile: to } };
}

/** Why no entry can stand for the difference, or null. */
function unsuitable(row, from, to) {
  const { profiles } = row.values;
  if (row.meantToDiffer)
    return `deploymentProfiles.differs lists it, so ${row.lacking.join(' and ')} needs a value of its own`;
  const absent = [from, to].filter((id) => row.absentFrom.has(id));
  if (absent.length) return `${absent.join(' and ')} has no such record`;
  if (row.kind === 'environmentvariable' && !row.defined) return 'no Solution defines the variable';
  const values = [from, to].map((id) => profiles.get(id));
  if (values.some((value) => isSecretRow(row, value))) return 'the value looks like a secret';
  if (values.some(holdsCredentialAddress)) return 'an address in the value carries a credential';
  const isHashed = row.profiles[from].state === 'hidden';
  return isHashed && values[0].length < MIN_HASHED_LENGTH ? 'the value is too short for a safe hash' : null;
}

/** The corrections file that gives the profile `from` the values of the profile `to`, as YAML text. It starts with `schemaComment`. */
export function suggestedCorrections({ rows }, from, to, { schemaComment = null } = {}) {
  const differing = rows.filter(({ result }) => result === 'differs');
  const intended = differing.filter((row) => row.intended).length;
  const corrected = differing.filter((row) => row.handled);
  const used = new Set();
  const entries = [];
  const notes = [
    `Differences between the deployment profiles ${from} and ${to}. Each entry gives ${from} the value of ${to}.`,
    'Decide about each one: state its purpose and reason, with the defect or evidence that the purpose needs, or delete it.',
    'The file is refused until all are filled in.',
    ...(intended ? [`Left out, because deploymentProfiles.differs lists them: ${intended}.`] : []),
    ...corrected.map((row) => `Left out: ${rowTitle(row)} (${correctedText(row)}).`),
  ];
  for (const row of differing.filter((item) => !item.intended && !item.handled)) {
    const reason = unsuitable(row, from, to);
    if (reason) {
      notes.push(`Left out: ${rowTitle(row)} (${reason}).`);
      continue;
    }
    const isDefault = ['statecode', DEFAULT_FIELDS.get(row.kind)].includes(row.field);
    entries.push({
      access: changesAccess(row),
      entry: {
        id: uniqueId(`${from}-${rowName(row)}`, used),
        // Whether a difference between two environments is a defect, only a person can tell.
        purpose: '',
        profiles: [from],
        reason: '',
        target: row.target,
        ...(isDefault ? {} : { field: row.field }),
        ...changeOf(row, from, to),
      },
    });
  }
  const document = new YAML.Document({ corrections: entries.map(({ entry }) => entry) });
  document.commentBefore = [
    ...(schemaComment ? [schemaComment] : []),
    ...notes.map((note) => ` ${printable(note)}`),
  ].join('\n');
  for (const [index, { access }] of entries.entries())
    if (access)
      document.getIn(['corrections', index]).commentBefore =
        ' Changes who may read or write: add changesAccess: true when that is meant.';
  return document.toString({ lineWidth: 0 });
}
