// The files of the setting mirage.acceptedFindings: known findings of doctor, analyze, preflight and inspect, each with a
// reason. A check asks which of its findings an entry accepts, and what is wrong with the entries themselves.
import path from 'node:path';
import { nameChoices } from './close-matches.mjs';
import { checkKeys, listDocument, readFileBelow, selectsProfile } from './corrections.mjs';

/** The commands whose findings an entry can accept. */
const COMMANDS = ['analyze', 'doctor', 'preflight', 'inspect'];
const ENTRY_KEYS = [
  'id',
  'code',
  'commands',
  'file',
  'resource',
  'message',
  'requests',
  'count',
  'sites',
  'environments',
  'profiles',
  'reason',
  'defect',
  'expires',
];
/** What an entry says about the place of its finding: at least one of them, so that it never accepts a whole rule. */
const PLACES = ['file', 'resource', 'message'];
/** The members in which findings carry the identity of a record, requirement, operation or module. */
const RESOURCE_KEYS = ['resource', 'id', 'recordId', 'field', 'operationKey', 'module', 'portal', 'profile', 'key'];

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTextList = (value) =>
  Array.isArray(value) && value.length > 0 && value.every(isText) && new Set(value).size === value.length;

const refuseFindings = (message, details, cause) => {
  throw Object.assign(new Error(message, { cause }), { status: 400, code: 'InvalidAcceptedFindings', details });
};

/** Whether `value` is a calendar date written as YYYY-MM-DD. */
const isDate = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().startsWith(value);

function checkEntry(raw, refuse) {
  checkKeys(raw, ENTRY_KEYS, 'the entry', refuse);
  if (!isText(raw.code)) refuse('needs code: the rule or the code of the finding, as the report shows it.');
  if (!isText(raw.reason)) refuse('needs a reason.');
  checkPlace(raw, refuse);
  checkValues(raw, refuse);
  checkLists(raw, refuse);
}

function checkPlace(raw, refuse) {
  for (const key of PLACES) if (raw[key] !== undefined && !isText(raw[key])) refuse(`${key} must be a text.`);
  if (!PLACES.some((key) => raw[key] !== undefined))
    refuse(`needs one of ${PLACES.join(', ')}, so that it accepts one finding and not every one with this code.`);
  if (raw.file?.includes('*')) refuse('file must name one file; a wildcard is not supported.');
}

function checkValues(raw, refuse) {
  if (raw.count !== undefined && !(Number.isInteger(raw.count) && raw.count > 0))
    refuse('count must be a whole number from 1.');
  if (raw.defect !== undefined && !isText(raw.defect) && !Number.isInteger(raw.defect))
    refuse('defect must be a text, a link or a number.');
  if (raw.expires !== undefined && !isDate(raw.expires)) refuse('expires must be a date such as 2030-01-31.');
}

function checkLists(raw, refuse) {
  for (const key of ['commands', 'sites', 'environments', 'profiles'])
    if (raw[key] !== undefined && !isTextList(raw[key])) refuse(`${key} must be a list of distinct names.`);
  for (const command of raw.commands ?? [])
    if (!COMMANDS.includes(command))
      refuse(`commands names '${command}'. ${nameChoices(command, COMMANDS, 'commands')}`);
}

/** The commands of an entry: those it names, else the two that run the static analysis for one of its rules. */
async function commandsOf({ code, commands }, refuse) {
  if (commands) return commands;
  const { analysisRules } = await import('../../lense/analysis/index.mjs');
  if (analysisRules.some((rule) => rule.id === code)) return ['analyze', 'doctor'];
  return refuse(`needs commands: which of ${COMMANDS.join(', ')} report ${code}.`);
}

async function readFileEntries(file, root) {
  const name = path.basename(file);
  const refuseFile = (message, cause) =>
    refuseFindings(`Accepted findings file ${name} ${message}`, { file: name }, cause);
  const label = `Accepted findings file ${name}`;
  const refuseRead = (message, cause) => refuseFindings(message, { file: name }, cause);
  const { bytes } = await readFileBelow(root, file, refuseRead, label);
  const entries = [];
  const listed = listDocument(bytes.toString('utf8'), file, 'acceptedFindings', refuseFile);
  for (const [index, raw] of listed.entries()) {
    const id = raw?.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(id))
      refuseFile(`entry ${index + 1} needs an id of letters, digits, dots, hyphens and underscores.`);
    const refuse = (message) => refuseFindings(`Accepted finding '${id}' (${name}): ${message}`, { id, file: name });
    checkEntry(raw, refuse);
    if (raw.requests !== undefined) {
      const { checkRequests } = await import('../../lense/analysis/accepted-requests.mjs');
      checkRequests(raw, refuse);
    }
    entries.push({
      ...raw,
      reason: raw.reason.trim(),
      ...(raw.defect === undefined ? {} : { defect: String(raw.defect) }),
      commands: await commandsOf(raw, refuse),
      count: raw.count ?? 1,
      source: name,
    });
  }
  return entries;
}

/** The entries of a resolved `acceptedFindings` setting; throws `InvalidAcceptedFindings` for the first one refused. */
export async function readAcceptedFindings(configured) {
  if (!configured) return null;
  const entries = [];
  for (const file of configured.files) entries.push(...(await readFileEntries(file, configured.root)));
  const twice = entries.find((entry, index) => entries.findIndex(({ id }) => id === entry.id) < index);
  if (twice)
    refuseFindings(`Accepted finding '${twice.id}' (${twice.source}): the id is used twice.`, { id: twice.id });
  return entries;
}

/** The resolved setting that applies: the site's, else the portal's of its project, else the project's. */
export const configuredAcceptedFindings = ({ catalogue, portal, project } = {}) =>
  catalogue?.acceptedFindings ?? portal?.acceptedFindings ?? project?.acceptedFindings ?? null;

const segments = (file) => file.replaceAll('\\', '/').replace(/^\.\//, '');
/** Whether `file` is `wanted` or ends with it at a folder boundary: a report may name a file from another folder. */
export function isFile(file, wanted) {
  if (typeof file !== 'string') return false;
  const [given, name] = [segments(file), segments(wanted)];
  return given === name || given.endsWith(`/${name}`);
}

const codeOf = (finding) => finding.ruleId ?? finding.code;

/** Whether an entry is about a finding: its code, and every place that it names. */
export function describes(entry, finding) {
  if (codeOf(finding) !== entry.code) return false;
  if (entry.file !== undefined && !isFile(finding.file ?? finding.source, entry.file)) return false;
  if (entry.message !== undefined && !String(finding.message ?? '').includes(entry.message)) return false;
  // A finding about several requests names the site setting that they share.
  if (finding.requests && finding.setting === entry.resource) return true;
  return entry.resource === undefined || RESOURCE_KEYS.some((key) => finding[key] === entry.resource);
}

/** One finding that several parts of a report repeat counts once; two about different things that read the same do not. */
const identity = (finding) =>
  JSON.stringify([
    finding.file ?? finding.source,
    finding.line,
    finding.column,
    finding.flow,
    finding.message,
    ...RESOURCE_KEYS.map((key) => finding[key]),
  ]);

const PROBLEMS = {
  stale: ['ACCEPTED_FINDING_STALE', () => 'matches no finding any more. Remove it.'],
  expired: [
    'ACCEPTED_FINDING_EXPIRED',
    ({ expires }) => `expired after ${expires}. Repair the finding or set a new date.`,
  ],
  exceeded: [
    'ACCEPTED_FINDING_EXCEEDED',
    ({ count }, found) => `matches ${found} findings, and its count is ${count}. It accepts none of them.`,
  ],
  broad: [
    'ACCEPTED_FINDING_BROAD',
    (_entry, _found, detail) =>
      `accepts all requests of a table, also those that are added later. It accepts nothing until it names them: ${detail}.`,
  ],
  changed: [
    'ACCEPTED_FINDING_CHANGED',
    (_entry, _found, detail) => `does not list what its finding has now: ${detail}. The finding is open again.`,
  ],
  repaired: [
    'ACCEPTED_FINDING_STALE',
    (_entry, _found, detail) => `lists requests that its finding does not have any more: ${detail}. Remove them.`,
  ],
  refused: [
    'ACCEPTED_FINDING_REFUSED',
    () => 'names a finding that means the check itself could not be done. Such a finding cannot be accepted.',
  ],
};

/** What a report shows beside an accepted finding. */
const acceptance = ({ id, reason, defect, expires }) => ({
  id,
  reason,
  ...(defect === undefined ? {} : { defect }),
  ...(expires === undefined ? {} : { expires }),
});

/**
 * The accepted findings of one run of a command: `entries` as read, with what the run is about. `accept(findings)` answers
 * the entry of every finding that one accepts, as a Map; a finding with `cannotAccept: true` never is. `result()` answers the
 * status of every entry that belongs to the run, with `problems`: findings about the entries themselves. `isChecked(entry)`
 * is false for an entry about a check that this run left out; such an entry is never stale. `judge(entry, findings, matching)`
 * decides for the rules whose one finding is about several things; null leaves an entry to the general comparison.
 * `nearMiss(entry, open)` says why an entry that matches nothing is not stale, or null.
 */
export function acceptedFindingsOf(
  entries,
  {
    command,
    site,
    environment,
    profile,
    profileConfig,
    judge = () => null,
    nearMiss = () => null,
    today = new Date().toISOString().slice(0, 10),
  },
) {
  const inScope = (names, name) => names === undefined || names.includes(name);
  const own = (entries ?? []).filter(
    (entry) =>
      entry.commands.includes(command) &&
      inScope(entry.sites, site) &&
      inScope(entry.environments, environment) &&
      selectsProfile(entry, profileConfig, profile),
  );
  const isExpired = (entry) => entry.expires !== undefined && entry.expires < today;
  const statuses = new Map(
    own.map((entry) => [entry, { status: isExpired(entry) ? 'expired' : 'stale', findings: 0 }]),
  );
  const statusOf = (entry, matching) => {
    if (isExpired(entry)) return 'expired';
    if (matching.some((finding) => finding.cannotAccept)) return 'refused';
    return new Set(matching.map(identity)).size > entry.count ? 'exceeded' : 'accepted';
  };
  const judged = (entry, findings) => {
    const matching = findings.filter((finding) => describes(entry, finding));
    const special = isExpired(entry) ? null : judge(entry, findings, matching);
    if (special) return special;
    const status = statusOf(entry, matching);
    return {
      status,
      findings: new Set(matching.map(identity)).size,
      accepted: status === 'accepted' ? matching : [],
    };
  };
  return {
    accept(findings) {
      const accepted = new Map();
      for (const entry of own) {
        const { accepted: known, ...state } = judged(entry, findings);
        if (!state.findings) continue;
        statuses.set(entry, state);
        for (const finding of known) if (!accepted.has(finding)) accepted.set(finding, acceptance(entry));
      }
      const open = findings.filter((finding) => !accepted.has(finding));
      for (const entry of own) {
        const near = statuses.get(entry).status === 'stale' && nearMiss(entry, open);
        if (near) statuses.set(entry, near);
      }
      return accepted;
    },
    result({ isChecked = () => true } = {}) {
      const listed = own.map((entry) => {
        const { status, findings } = statuses.get(entry);
        const shown = status === 'stale' && !isChecked(entry) ? 'not-checked' : status;
        return { ...acceptance(entry), code: entry.code, file: entry.source, status: shown, findings };
      });
      const problems = own.flatMap((entry, index) => {
        const { status, findings } = listed[index];
        if (!Object.hasOwn(PROBLEMS, status)) return [];
        const [code, text] = PROBLEMS[status];
        return [
          {
            code,
            severity: 'warning',
            file: entry.source,
            resource: entry.id,
            message: `Accepted finding '${entry.id}' (${entry.code}) ${text(entry, findings, statuses.get(entry).detail)}`,
          },
        ];
      });
      return { entries: listed, problems };
    },
  };
}

/** The end of the text line of an accepted finding. */
export const acceptedText = ({ id, reason, defect }) =>
  ` (accepted: ${id}: ${[reason, ...(defect === undefined ? [] : [defect])].join('; ')})`;
