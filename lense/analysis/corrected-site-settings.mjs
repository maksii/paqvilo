// The site settings of a local run: those of the export and its profile after the project's corrections, which can change
// the value of a setting, switch its record off or on, and add one. It follows mirage/lib/corrections-apply.mjs.
import { isRecordId } from '../../mirage/lib/corrections.mjs';
import { correctedText } from './corrected-value.mjs';
import { textValue } from './record-rules.mjs';

const bareId = (value) => value.replaceAll(/[{}]/g, '').toLowerCase();

/** The one setting that an entry names, as a run finds it: an active one goes before inactive ones of its name. */
function targetOf({ target, change }, settings) {
  const key = target.record;
  const found = isRecordId(key)
    ? settings.filter(({ id }) => id === bareId(key))
    : settings.filter(({ name }) => name === key);
  const active = found.filter((setting) => setting.active);
  const named = change !== 'active' && active.length === 1 ? active : found;
  return named.length === 1 ? named[0] : null;
}

/** The text of a field that `create` states; undefined when it states none. */
const statedField = ({ create }, field) => {
  const stated = create.fields[field];
  return stated && textValue(stated.content ? stated.content.toString('utf8') : stated.literal);
};

function create(entry, settings) {
  const { record: name } = entry.target;
  const id = entry.create.id ?? '';
  if (settings.some((setting) => setting.name === name || (id && setting.id === id))) return;
  settings.push({
    name,
    id,
    value: statedField(entry, 'value'),
    active: true,
    unresolved: statedField(entry, 'source') === '1',
    fromProfile: false,
    record: null,
    changedBy: [entry],
  });
}

function change(entry, setting, lookup) {
  const applied = (changes) => Object.assign(setting, changes, { changedBy: [...setting.changedBy, entry] });
  if (entry.change === 'active') {
    if (setting.active !== entry.active) applied({ active: entry.active });
    return;
  }
  // A setting that takes its value from an environment variable is corrected there.
  if (setting.unresolved) return;
  const { text, statuses } = correctedText(setting.value, [entry], lookup(setting));
  if (statuses.get(entry) === 'applied') applied({ value: text });
  // What the setting holds then cannot be told; of a field list its own message says so.
  if (statuses.get(entry) === 'not-read' && !/\/fields$/i.test(setting.name)) applied({ unresolved: true });
}

/**
 * The `settings` of a site, `{ name, id, value, active, unresolved, … }`, after the `entries` that a run applies, each with
 * `changedBy`, the entries that changed it. `lookup(setting)` answers what an entry takes from the export or a profile.
 */
export function correctedSiteSettings(settings, entries, lookup) {
  const run = settings.map((setting) => ({ ...setting, changedBy: [] }));
  for (const entry of entries) {
    if (entry.change === 'create') {
      create(entry, run);
      continue;
    }
    const setting = targetOf(entry, run);
    if (setting) change(entry, setting, lookup);
  }
  return run;
}
