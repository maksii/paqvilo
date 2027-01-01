import { validateDerivedColumns } from './derived-columns.mjs';
import { packCheck, registerPackExport } from './pack-exports.mjs';

/** Validates a pack's rollups export: '<table>.<column>' keys mapping to synchronous (row, ctx) => value functions. Returns the map. */
export function validateRollups(map) {
  return validateDerivedColumns(map, 'rollups');
}

registerPackExport('rollups', { key: (key) => key.toLowerCase(), check: packCheck(validateRollups) });
