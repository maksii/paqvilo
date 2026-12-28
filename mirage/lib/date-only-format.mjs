// A column's exported Format names a Date Only column as `date` or `dateonly`, in any case.
const DATE_ONLY_FORMAT = /^date(?:only)?$/i;

export function isDateOnlyFormat(format) {
  return DATE_ONLY_FORMAT.test(String(format ?? ''));
}

// How browser code reads and writes a date column by its behaviour, which decides the storage; the Format only decides
// what is shown. A Date Only column (also one with a date format and no behaviour metadata) holds a calendar day and a
// Time-Zone Independent column a wall clock: both are the same day and clock in every browser time zone. A User Local
// column holds an instant.
const DATE_PART = /^(\d{4})-(\d{2})-(\d{2})/;
const TIME_PART = /^[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const pad = (value, length = 2) => String(value).padStart(length, '0');

/** Whether a column stores a calendar day without a time. */
export const isCalendarDate = (field) =>
  field?.dateTimeBehavior === 'DateOnly' || (!field?.dateTimeBehavior && isDateOnlyFormat(field?.format));

/** Whether a stored value is a day: a calendar date, or a day without a time in a column shown as a date. */
export const isDayValue = (value, field) =>
  isCalendarDate(field) || (isDateOnlyFormat(field?.format) && DAY.test(String(value)));

/** The Date a client script or component gets for a stored value; its local parts are the day and clock of the column. */
export function clientDate(value, field) {
  if (value instanceof Date) return value;
  const text = String(value),
    match = DATE_PART.exec(text),
    calendar = isDayValue(text, field);
  if (!match || !(calendar || field?.dateTimeBehavior === 'TimeZoneIndependent')) return new Date(value);
  const [year, month, day] = match.slice(1).map(Number);
  const [hour, minute, second, fraction = ''] = TIME_PART.exec(text.slice(10))?.slice(1) ?? [];
  const date = new Date(0);
  date.setHours(0, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  if (!calendar)
    date.setHours(Number(hour ?? 0), Number(minute ?? 0), Number(second ?? 0), Number(fraction.padEnd(3, '0')));
  return date;
}

/** The calendar day of a Date's local parts as `YYYY-MM-DD`. */
const dayText = (date) => `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** The value to store for a Date a client script or component gives: the reverse of clientDate. An invalid Date throws. */
export function storedDate(date, field) {
  if (Number.isNaN(date.getTime())) throw new RangeError('The date is not valid.');
  if (isCalendarDate(field)) return dayText(date);
  if (field?.dateTimeBehavior !== 'TimeZoneIndependent') return date.toISOString();
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => pad(part)).join(':');
  return `${dayText(date)}T${clock}.${pad(date.getMilliseconds(), 3)}Z`;
}
