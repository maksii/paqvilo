// Whether the defaultPersona of a startup profile is a persona, as far as the sources tell without starting a runtime.
// A start looks the key up in the persona catalogues of the loaded data packs and of the state it starts with: the saved
// state, the startup preset that it applies and the datasets of the profile. A persona also needs its contact row, which
// only a start decides.
import { existsSync } from 'node:fs';
import { personaChoices } from './close-matches.mjs';
import { personaContactId } from './persona-catalog.mjs';
import { resolvePreset } from './presets.mjs';
import { recordSources } from './record-sources.mjs';
import { simulationSettings } from './simulation-settings.mjs';
import { datasetApplied, startupDataset } from './startup-dataset.mjs';

/** The refusal of a persona key that no persona of `personas` has, the same at inspect and at a start. */
export const unknownPersona = (key, personas) => `Unknown persona "${key}". ${personaChoices(key, personas)}`;

// The definition of `key` a runtime would use, with where it is from: the state wins over the first pack.
function declaration(key, catalogs) {
  let found = null;
  for (const { source, catalog, state } of catalogs) {
    const entry = catalog.personas.find((persona) => persona.key === key);
    if (entry && (state || !found)) found = { source, entry };
  }
  return found;
}

/**
 * The refusal of `key` at a runtime that has no persona of that key. A persona that a catalogue declares lacks only an
 * active contact row, so it is not called unknown. `catalogs` are those of resolvePersonaCatalog, `contacts` the
 * contacts of the state and `personas` the personas the runtime has.
 */
export function refusedPersona(key, { catalogs, contacts, personas }) {
  const declared = declaration(key, catalogs);
  if (!declared) return unknownPersona(key, personas);
  const contactId = personaContactId(declared.entry.contactId);
  const source = declared.source.startsWith('pack:')
    ? `the data pack ${declared.source.slice('pack:'.length)}`
    : 'the persona catalogue of the state';
  const inactive = contacts.some((contact) => personaContactId(contact.contactId) === contactId);
  return (
    `Persona "${key}" is declared by ${source}, but its contact ${contactId} is ` +
    (inactive
      ? 'inactive. Activate the contact, or select a startup preset or a dataset of the profile in which it is active.'
      : 'not in the state. Add the contact with a startup preset or a dataset of the profile.')
  );
}

const keysOf = (catalog) => (catalog?.personas ?? []).map((persona) => persona.key);

/** The persona sections of the state a start restores, or null: it starts from a new state. */
async function savedState({ stateFile, simulation }) {
  if (!stateFile || simulationSettings(simulation)?.level === 'dry-run' || !existsSync(stateFile)) return null;
  const { readStateFile } = await import('./state-storage.mjs');
  return readStateFile(stateFile, { sections: ['personaCatalog', 'presets', 'mappings', 'provenance'] });
}

function presetBody(name, saved, presets) {
  const state = { presets: saved?.presets ?? {}, mappings: saved?.mappings ?? {} };
  const body = resolvePreset(state, name, presets(), { records: recordSources() });
  if (!body) throw new Error('it is not available');
  return body;
}

/** The keys a dataset adds to the state: none when the saved state holds it already. */
async function datasetKeys(item, saved, { packs, portal, metadata, presets }) {
  if (datasetApplied(saved ?? {}, item, portal)) return [];
  const { fragment } = await startupDataset(packs, item, { portal, metadata });
  const base = fragment?.base ? presetBody(fragment.base, saved, presets) : null;
  return [...keysOf(fragment?.personaCatalog), ...keysOf(base?.personaCatalog)];
}

/**
 * Looks `key` up in the persona catalogues a start would use: null when one declares it, else the `personas` they declare
 * and the sources that could not be read (`unread`). `sources` holds the loaded `packs`, `presets()` (the preset
 * library), `portal`, `metadata`, the startup `preset` with its `presetMode`, the profile's `datasets` and the
 * `stateFile` of the `simulation`.
 */
export async function missingPersona(key, sources) {
  const { packs, preset, presetMode, datasets, presets } = sources;
  const declared = new Set();
  const unread = [];
  const declares = async (source, read) => {
    try {
      for (const found of await read()) declared.add(found);
    } catch (error) {
      unread.push(`${source} could not be read (${error.message})`);
    }
    return declared.has(key);
  };
  if (await declares('a data pack', () => packs.flatMap((pack) => keysOf(pack.personaCatalog)))) return null;
  let saved = null;
  const restored = async () => {
    saved = await savedState(sources);
    return keysOf(saved?.personaCatalog);
  };
  if (await declares('the saved state', restored)) return null;
  const applied = preset && (presetMode === 'always' || !saved);
  const presetKeys = () => keysOf(presetBody(preset, saved, presets).personaCatalog);
  if (applied && (await declares(`the startup preset ${preset}`, presetKeys))) return null;
  for (const item of datasets)
    if (await declares(`the dataset ${item.id}`, () => datasetKeys(item, saved, sources))) return null;
  return { personas: [...declared].map((found) => ({ key: found })), unread };
}
