// What SET changes for the rest of a batch in the TDS evaluator. A connection keeps none of it: the next batch starts with
// the defaults again (recorded). DATEFIRST, DATEFORMAT, LANGUAGE, ROWCOUNT, FMTONLY, NOEXEC and PARSEONLY have an effect;
// the other accepted options change nothing here.
import { fail } from './dataverse-tds-sql-sources.mjs';

// Languages SET LANGUAGE takes, by the name @@LANGUAGE answers: each is recorded with its first day of the week, its date
// order and the names of March and Monday. Spanish writes these names with a capital. ponytail: not SQL Server's whole list.
const LANGUAGES = [
  { name: 'us_english', alias: 'English', locale: 'en-US', dateFirst: 7, dateOrder: 'mdy' },
  { name: 'British', alias: 'British English', locale: 'en-GB', dateFirst: 1, dateOrder: 'dmy' },
  { name: 'Deutsch', alias: 'German', locale: 'de', dateFirst: 1, dateOrder: 'dmy' },
  { name: 'Français', alias: 'French', locale: 'fr', dateFirst: 1, dateOrder: 'dmy' },
  { name: 'Español', alias: 'Spanish', locale: 'es', dateFirst: 1, dateOrder: 'dmy', capital: true },
  { name: 'Italiano', alias: 'Italian', locale: 'it', dateFirst: 1, dateOrder: 'dmy' },
  { name: 'Nederlands', alias: 'Dutch', locale: 'nl', dateFirst: 1, dateOrder: 'dmy' },
  { name: 'Português', alias: 'Portuguese', locale: 'pt-PT', dateFirst: 7, dateOrder: 'dmy' },
  { name: 'polski', alias: 'Polish', locale: 'pl', dateFirst: 1, dateOrder: 'dmy' },
];
export const DEFAULT_LANGUAGE = LANGUAGES[0];
const DATE_ORDERS = new Set(['mdy', 'dmy', 'ymd', 'ydm', 'myd', 'dym']);

// The date formats made last, kept because making one is slow. FORMAT takes the culture from the query, so their number and
// the length of a kept culture name have a limit; the one unused the longest goes first.
const MOST_FORMATS = 64;
const LONGEST_LOCALE = 64;
const formats = new Map();
/** The format of a date in UTC with these options of Intl.DateTimeFormat. */
export function dateFormatOf(locale, options) {
  const key = `${locale} ${JSON.stringify(options)}`;
  const format = formats.get(key) ?? new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options });
  if (locale.length > LONGEST_LOCALE) return format;
  formats.delete(key);
  formats.set(key, format);
  if (formats.size > MOST_FORMATS) formats.delete(formats.keys().next().value);
  return format;
}
const nameIn = (date, language, part) => {
  const { locale, capital } = LANGUAGES.find(({ name }) => name === language) ?? DEFAULT_LANGUAGE;
  const text = dateFormatOf(locale, { [part]: 'long' }).format(date);
  return capital ? text[0].toUpperCase() + text.slice(1) : text;
};
/** The names DATENAME gives a date in the language of the batch. */
export const monthName = (date, language) => nameIn(date, language, 'month');
export const dayName = (date, language) => nameIn(date, language, 'weekday');

/** The settings a batch starts with. rowLimit 0 is no limit; skips: whether statements are read and not run. */
export const defaultSettings = () => ({
  dateFirst: DEFAULT_LANGUAGE.dateFirst,
  dateOrder: DEFAULT_LANGUAGE.dateOrder,
  language: DEFAULT_LANGUAGE.name,
  rowLimit: 0,
  columnsOnly: false,
  skips: new Set(),
});

function wholeNumber(value, name, { least = 0, most = 2147483647 } = {}) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < least || number > most)
    fail(40000, `SET ${name} does not take the value ${value}.`);
  return number;
}

function setLanguage(settings, value) {
  const wanted = String(value).toLowerCase();
  const language = LANGUAGES.find(({ name, alias }) => [name, alias].some((item) => item.toLowerCase() === wanted));
  if (!language)
    fail(
      2740,
      `SET LANGUAGE failed because '${value}' is not an official language name or a language alias on this SQL Server.`,
    );
  const { name, dateFirst, dateOrder } = language;
  Object.assign(settings, { language: name, dateFirst, dateOrder });
}

function setDateOrder(settings, value) {
  const order = String(value).toLowerCase();
  if (!DATE_ORDERS.has(order)) fail(2741, `SET DATEFORMAT date order '${value}' is invalid.`);
  settings.dateOrder = order;
}

const skip = (name) => (settings, on) => {
  if (on) settings.skips.add(name);
  else settings.skips.delete(name);
};
const EFFECTS = {
  DATEFIRST: (settings, value) => {
    settings.dateFirst = wholeNumber(value, 'DATEFIRST', { least: 1, most: 7 });
  },
  DATEFORMAT: setDateOrder,
  LANGUAGE: setLanguage,
  ROWCOUNT: (settings, value) => {
    settings.rowLimit = wholeNumber(value, 'ROWCOUNT');
  },
  FMTONLY: (settings, on) => {
    settings.columnsOnly = on;
  },
  NOEXEC: skip('NOEXEC'),
  PARSEONLY: skip('PARSEONLY'),
};

/** Applies one SET to the settings of the batch. */
export const applySetting = (settings, name, value) => EFFECTS[name]?.(settings, value);
