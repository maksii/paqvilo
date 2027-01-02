// The settings mirage.corrections and mirage.acceptedFindings: which files hold the corrections and the accepted findings of
// a site, and which corrections a run applies. Also mirage.plainValues, which is a list of names. Reading a configuration loads this module alone; lib/corrections.mjs and
// lib/accepted-findings.mjs read the files.
import path from 'node:path';

/** What a run applies: every entry, all but those that repair a defect of the hosted site too, or none. */
export const CORRECTION_SWITCH = Object.freeze(['all', 'faithful', 'none']);

export function correctionSwitch(value, label = 'corrections') {
  if (!CORRECTION_SWITCH.includes(value))
    throw new Error(`${label} must be ${CORRECTION_SWITCH.join(', ')}, not ${JSON.stringify(value)}`);
  return value;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isResolved = (value) => isObject(value) && Array.isArray(value.files);
// What this module made of a configuration. A configuration can state an object of the same form, with a `root` of its own
// choice, and that would lift the rule that every file lies in the folder of the configuration.
const resolvedHere = new WeakSet();

function listFile(file, base, label) {
  if (typeof file !== 'string' || /\p{Cc}/u.test(file) || !/[^/\\]\.(?:ya?ml|json)$/i.test(file))
    throw new Error(`${label} must name one YAML or JSON file, or a list of them`);
  return path.resolve(base, file);
}

/** `{ files, root }` of a setting that names one YAML or JSON file, or a list of them, in the configuration in `base`. */
function listFiles(value, base, label) {
  const files = [value].flat().map((file) => listFile(file, base, label));
  if (!files.length) throw new Error(`${label} must name one YAML or JSON file, or a list of them`);
  if (new Set(files).size !== files.length) throw new Error(`${label} lists a file twice`);
  const resolved = { files, root: path.resolve(base) };
  resolvedHere.add(resolved);
  return resolved;
}

/**
 * The files of the setting `acceptedFindings` of a configuration in `base`: `{ files, root }`, as for corrections. A value
 * that this module resolved before stays as it is, and any other object is refused. lib/accepted-findings.mjs reads the files.
 */
export function resolveAcceptedFindings(value, base = process.cwd(), label = 'acceptedFindings') {
  if (value == null) return undefined;
  return resolvedHere.has(value) ? value : listFiles(value, base, label);
}

/** The names of a `plainValues` setting. A pattern would mark values that nobody reviewed, so each name is written out. */
export function plainValueNames(value, label = 'plainValues') {
  if (value == null) return undefined;
  const isName = (name) => typeof name === 'string' && name !== '' && name.trim() === name && !name.includes('*');
  if (!Array.isArray(value) || !value.every(isName))
    throw new Error(`${label} must be a list of names of environment variables and site settings, without patterns`);
  return value;
}

/** The files of `{ replace: … }`, which stands for them alone (merge-settings.mjs mergedCorrections). */
function replacingFiles(value, label) {
  if (Object.keys(value).join() !== 'replace' || value.replace == null)
    throw new Error(
      `${label} must name one YAML or JSON file, or a list of them; { replace: … } leaves out the files of the levels above`,
    );
  return value.replace;
}

/**
 * The corrections of a configuration in `base`: `{ files, root, apply }`. `files` are absolute and `root` is the folder
 * they and the files they name must stay in. `apply` is present only when something chose it. A value that was resolved
 * before stays as it is, `{ replace: files }` means those files, and one of the words of the switch selects without
 * naming a file.
 */
export function resolveCorrections(value, base = process.cwd(), label = 'corrections') {
  if (value == null) return undefined;
  if (isResolved(value)) return value;
  if (CORRECTION_SWITCH.includes(value)) return { files: [], root: path.resolve(base), apply: value };
  return isObject(value)
    ? listFiles(replacingFiles(value, label), base, `${label}.replace`)
    : listFiles(value, base, label);
}

/**
 * `resolveCorrections` of a catalogue or a project file. A switch word is refused there: the setting names files, and a
 * word in it would leave the configured files out. So is an object that this module did not resolve, except
 * `{ replace: files }`, which means those files alone.
 */
export function resolveCorrectionFiles(value, base = process.cwd(), label = 'corrections') {
  if (CORRECTION_SWITCH.includes(value))
    throw new Error(
      `${label} names the corrections files, not ${JSON.stringify(value)}: ` +
        `choose what a run applies with --corrections ${value}, with corrections: ${value} in a startup profile, or in /_sim/`,
    );
  if (value == null) return undefined;
  if (resolvedHere.has(value)) return value;
  return isObject(value)
    ? listFiles(replacingFiles(value, label), base, `${label}.replace`)
    : listFiles(value, base, label);
}

/** What a run applies: chosen at its start, else kept with the local pin, else by the startup profile, else everything. */
export const appliedSwitch = (corrections, pin) =>
  corrections?.apply ?? pin?.corrections ?? corrections?.default ?? 'all';

/** `corrections` with another switch value; the files stay. */
export const withCorrectionSwitch = (corrections, apply) =>
  apply === undefined ? corrections : { files: [], root: process.cwd(), ...corrections, apply };
