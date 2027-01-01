import { portalField } from './portal-field.mjs';
import { DataError } from './data-error.mjs';

// PAC component settings and labels are shared by the renderer and native form and grid handlers.
export function settingsJson(value, label = 'settings') {
  if (value == null || value === '') return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new DataError(`Grid ${label} JSON is malformed`, 501, 'GRID_SETTINGS_INVALID');
  }
}

/** Localised PAC values are either plain text or [{LCID, Value}] JSON. */
export function localizedText(value, fallback = '', lcid = 1033) {
  if (value == null || value === '') return fallback;
  if (Array.isArray(value)) return (value.find((v) => Number(v?.LCID) === Number(lcid)) ?? value[0])?.Value || fallback;
  if (typeof value === 'string' && /^\s*\[\s*\{/.test(value)) {
    try {
      return localizedText(JSON.parse(value), fallback, lcid);
    } catch {
      return value;
    }
  }
  return typeof value === 'string' ? value : fallback;
}

/**
 * A localized form label or message: plain text, or [{LCID, Value}] (PAC exports) in the
 * request's selected website language, else the website's default language, else the first
 * value. `language` is { lcid, defaultLcid }.
 */
export function formText(value, fallback = '', language = {}, onSelection = null) {
  if (value == null || value === '') {
    onSelection?.({ fallback: true });
    return fallback;
  }
  let rows = value;
  if (typeof value === 'string') {
    if (!/^\s*\[\s*\{/.test(value)) {
      onSelection?.({ fallback: false });
      return value;
    }
    try {
      rows = JSON.parse(value);
    } catch {
      onSelection?.({ fallback: false });
      return value;
    }
  }
  if (!Array.isArray(rows)) {
    onSelection?.({ fallback: false });
    return String(value);
  }
  const byLcid = (lcid) => (lcid ? rows.find((row) => Number(row?.LCID) === Number(lcid)) : undefined);
  const selected = byLcid(language?.lcid) ?? byLcid(language?.defaultLcid) ?? rows[0];
  onSelection?.({ lcid: Number(selected?.LCID), ordinal: rows.indexOf(selected), fallback: !selected?.Value });
  return selected?.Value || fallback;
}

export const canonicalId = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

export const scalarValue = (value) => (value && typeof value === 'object' ? (value.id ?? value.value) : value);

export const fieldOf = (record, name) => portalField(record ?? {}, name);

export const truthy = (value) => value === true || /^(true|1)$/i.test(String(value ?? ''));

export const metadataFor = (rows, type, predicate) =>
  rows.find((row) => Number(fieldOf(row, 'type') ?? 100000000) === type && predicate(row));

export function componentError(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

export function requestLanguage(context, portal) {
  return {
    lcid: context?.__language?.lcid ?? null,
    defaultLcid: (portal?.websiteLanguages ?? []).find((language) => language.isDefault)?.lcid ?? null,
  };
}
