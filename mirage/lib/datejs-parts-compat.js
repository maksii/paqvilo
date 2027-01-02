/* Local equivalents of the Datejs parts that date-format-compat.js does not hold: Date.CultureInfo, the calculations and
 * the fluent calls on Date and Number, the exact parser, and the words that Date.parse reads. Toolkit code that follows
 * the public behaviour of Datejs for the culture en-US, the one the platform's bundle carries. */
(() => {
  if (Date.CultureInfo || !Date.parse.__ppSimDatejs) return;

  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const cut = (names, length) => names.map((name) => name.slice(0, length));
  const zone = (name, offset) => ({ name, offset });
  const culture = {
    name: 'en-US',
    englishName: 'English (United States)',
    nativeName: 'English (United States)',
    dayNames: DAYS,
    abbreviatedDayNames: cut(DAYS, 3),
    shortestDayNames: cut(DAYS, 2),
    firstLetterDayNames: cut(DAYS, 1),
    monthNames: MONTHS,
    abbreviatedMonthNames: cut(MONTHS, 3),
    amDesignator: 'AM',
    pmDesignator: 'PM',
    firstDayOfWeek: 0,
    twoDigitYearMax: 2029,
    dateElementOrder: 'mdy',
    formatPatterns: {
      shortDate: 'M/d/yyyy',
      longDate: 'dddd, MMMM dd, yyyy',
      shortTime: 'h:mm tt',
      longTime: 'h:mm:ss tt',
      fullDateTime: 'dddd, MMMM dd, yyyy h:mm:ss tt',
      sortableDateTime: 'yyyy-MM-ddTHH:mm:ss',
      universalSortableDateTime: 'yyyy-MM-dd HH:mm:ssZ',
      rfc1123: 'ddd, dd MMM yyyy HH:mm:ss GMT',
      monthDay: 'MMMM dd',
      yearMonth: 'MMMM, yyyy',
    },
    timezones: [
      zone('UTC', '-000'),
      zone('GMT', '-000'),
      zone('EST', '-0500'),
      zone('EDT', '-0400'),
      zone('CST', '-0600'),
      zone('CDT', '-0500'),
      zone('MST', '-0700'),
      zone('MDT', '-0600'),
      zone('PST', '-0800'),
      zone('PDT', '-0700'),
    ],
  };
  Date.CultureInfo = culture;
  const { formatPatterns } = culture;

  const pad = (value, length = 2) => String(value).padStart(length, '0').slice(-length);
  const indexOfName = (lists, name) => {
    const wanted = String(name).toLowerCase();
    return lists[0].findIndex((_, index) => lists.some((names) => names[index].toLowerCase() === wanted));
  };
  function checked(value, lowest, highest, name) {
    if (value === undefined) return false;
    if (typeof value !== 'number') throw new TypeError(`${value} is not a Number.`);
    if (value < lowest || value > highest) throw new RangeError(`${value} is not a valid value for ${name}.`);
    return true;
  }
  const daysInMonth = (year, month) => new Date(2000 + (year % 400), month + 1, 0).getDate();
  Object.assign(Date, {
    today: () => new Date().clearTime(),
    compare(first, second) {
      if (Number.isNaN(Number(first)) || Number.isNaN(Number(second))) throw new Error(`${first} - ${second}`);
      if (!(first instanceof Date) || !(second instanceof Date)) throw new TypeError(`${first} - ${second}`);
      return Math.sign(first - second);
    },
    equals: (first, second) => first.compareTo(second) === 0,
    getDayNumberFromName: (name) =>
      indexOfName([culture.dayNames, culture.abbreviatedDayNames, culture.shortestDayNames], name),
    getMonthNumberFromName: (name) => indexOfName([culture.monthNames, culture.abbreviatedMonthNames], name),
    isLeapYear: (year) => daysInMonth(year, 1) === 29,
    getDaysInMonth: daysInMonth,
    getTimezoneAbbreviation: (offset) => culture.timezones.find((entry) => entry.offset === offset)?.name ?? null,
    getTimezoneOffset: (name) =>
      culture.timezones.find((entry) => entry.name === String(name).toUpperCase())?.offset ?? null,
    validateMillisecond: (value) => checked(value, 0, 999, 'millisecond'),
    validateSecond: (value) => checked(value, 0, 59, 'second'),
    validateMinute: (value) => checked(value, 0, 59, 'minute'),
    validateHour: (value) => checked(value, 0, 23, 'hour'),
    validateDay: (value, year, month) => checked(value, 1, daysInMonth(year, month), 'day'),
    validateMonth: (value) => checked(value, 0, 11, 'month'),
    validateYear: (value) => checked(value, 0, 9999, 'year'),
    fromObject: (parts) => Date.today().set({ ...parts, week: null }),
  });

  const ordinal = (day) => {
    if (day > 10 && day < 14) return 'th';
    return { 1: 'st', 2: 'nd', 3: 'rd' }[day % 10] ?? 'th';
  };
  const DAY = 86_400_000;
  const nativeText = Date.prototype.toString;
  const PATTERN = /\\?(?:([dMy])\1{0,3}|([hHmst])\2?|S)/g;
  const NAMED_PATTERNS = {
    d: 'shortDate',
    D: 'longDate',
    F: 'fullDateTime',
    m: 'monthDay',
    r: 'rfc1123',
    s: 'sortableDateTime',
    t: 'shortTime',
    T: 'longTime',
    u: 'universalSortableDateTime',
    y: 'yearMonth',
  };
  function texts(date) {
    const [hours, day, month, year] = [date.getHours(), date.getDate(), date.getMonth(), date.getFullYear()];
    const half = hours < 12 ? culture.amDesignator : culture.pmDesignator;
    return {
      hh: pad(hours % 12 || 12),
      h: hours % 12 || 12,
      HH: pad(hours),
      H: hours,
      mm: pad(date.getMinutes()),
      m: date.getMinutes(),
      ss: pad(date.getSeconds()),
      s: date.getSeconds(),
      yyyy: pad(year, 4),
      yy: pad(year),
      dddd: culture.dayNames[date.getDay()],
      ddd: culture.abbreviatedDayNames[date.getDay()],
      dd: pad(day),
      d: day,
      MMMM: culture.monthNames[month],
      MMM: culture.abbreviatedMonthNames[month],
      MM: pad(month + 1),
      M: month + 1,
      t: half.slice(0, 1),
      tt: half,
      S: ordinal(day),
    };
  }
  // The parts that set() takes, each with its check, in the order in which they count.
  const SETTERS = [
    ['millisecond', 'validateMillisecond', 'addMilliseconds', 'getMilliseconds'],
    ['second', 'validateSecond', 'addSeconds', 'getSeconds'],
    ['minute', 'validateMinute', 'addMinutes', 'getMinutes'],
    ['hour', 'validateHour', 'addHours', 'getHours'],
    ['month', 'validateMonth', 'addMonths', 'getMonth'],
    ['year', 'validateYear', 'addYears', 'getFullYear'],
  ];
  const ADDED = ['milliseconds', 'seconds', 'minutes', 'hours', 'weeks', 'months', 'years', 'days'];
  const capital = (name) => name[0].toUpperCase() + name.slice(1);
  const movement = (from, to, size, direction) => (to - from + size * direction) % size || size * direction;
  Object.assign(Date.prototype, {
    clearTime() {
      this.setHours(0, 0, 0, 0);
      return this;
    },
    setTimeToNow() {
      const now = new Date();
      this.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
      return this;
    },
    clone() {
      return new Date(this);
    },
    compareTo(date) {
      return Date.compare(this, date);
    },
    equals(date) {
      return Date.equals(this, date || new Date());
    },
    between(start, end) {
      return this >= start && this <= end;
    },
    isAfter(date) {
      return this.compareTo(date || new Date()) === 1;
    },
    isBefore(date) {
      return this.compareTo(date || new Date()) === -1;
    },
    isToday() {
      return this.isSameDay(new Date());
    },
    isSameDay(date) {
      return this.clone().clearTime().equals(date.clone().clearTime());
    },
    addMilliseconds(value) {
      this.setMilliseconds(this.getMilliseconds() + value);
      return this;
    },
    addSeconds(value) {
      return this.addMilliseconds(value * 1000);
    },
    addMinutes(value) {
      return this.addMilliseconds(value * 60_000);
    },
    addHours(value) {
      return this.addMilliseconds(value * 3_600_000);
    },
    addDays(value) {
      this.setDate(this.getDate() + value);
      return this;
    },
    addWeeks(value) {
      return this.addDays(value * 7);
    },
    /** The day stays, or becomes the last one of a shorter month. */
    addMonths(value) {
      const day = this.getDate();
      this.setDate(1);
      this.setMonth(this.getMonth() + value);
      this.setDate(Math.min(day, daysInMonth(this.getFullYear(), this.getMonth())));
      return this;
    },
    addYears(value) {
      return this.addMonths(value * 12);
    },
    add(parts) {
      if (typeof parts === 'number') this._orient = parts;
      else for (const name of ADDED) if (parts[name]) this['add' + capital(name)](Number(parts[name]));
      return this;
    },
    /** The week of the year by ISO 8601. */
    getWeek() {
      const thursday = Date.UTC(this.getFullYear(), this.getMonth(), this.getDate() + 4 - (this.getDay() || 7));
      const start = Date.UTC(new Date(thursday).getUTCFullYear(), 0, 1);
      return Math.floor((thursday - start) / DAY / 7) + 1;
    },
    getISOWeek() {
      return pad(new Date(this.getUTCFullYear(), this.getUTCMonth(), this.getUTCDate()).getWeek());
    },
    setWeek(week) {
      return this.moveToDayOfWeek(1).addWeeks(week - this.getWeek());
    },
    set(parts) {
      for (const [name, check, add, get] of SETTERS) if (Date[check](parts[name])) this[add](parts[name] - this[get]());
      if (Date.validateDay(parts.day, this.getFullYear(), this.getMonth())) this.addDays(parts.day - this.getDate());
      if (parts.timezone) this.setTimezone(parts.timezone);
      if (parts.timezoneOffset) this.setTimezoneOffset(parts.timezoneOffset);
      if (parts.week && checked(parts.week, 0, 53, 'week')) this.setWeek(parts.week);
      return this;
    },
    moveToFirstDayOfMonth() {
      return this.set({ day: 1 });
    },
    moveToLastDayOfMonth() {
      return this.set({ day: daysInMonth(this.getFullYear(), this.getMonth()) });
    },
    /** The first, second … day of that name in the month; -1 names the last one. */
    moveToNthOccurrence(day, occurrence) {
      if (occurrence === -1) {
        this.moveToLastDayOfMonth();
        return this.getDay() === day ? this : this.moveToDayOfWeek(day, -1);
      }
      const weeks = occurrence > 0 ? occurrence - 1 : 0;
      return this.moveToFirstDayOfMonth().addDays(-1).moveToDayOfWeek(day, 1).addWeeks(weeks);
    },
    moveToDayOfWeek(day, direction = 1) {
      return this.addDays(movement(this.getDay(), day, 7, direction || 1));
    },
    moveToMonth(month, direction = 1) {
      return this.addMonths(movement(this.getMonth(), month, 12, direction || 1));
    },
    getOrdinalNumber() {
      return Math.ceil((this.clone().clearTime() - new Date(this.getFullYear(), 0, 1)) / DAY) + 1;
    },
    getTimezone() {
      return Date.getTimezoneAbbreviation(this.getUTCOffset());
    },
    setTimezoneOffset(offset) {
      return this.addMinutes((Number(offset) * -6) / 10 - this.getTimezoneOffset());
    },
    setTimezone(name) {
      return this.setTimezoneOffset(Date.getTimezoneOffset(name));
    },
    hasDaylightSavingTime() {
      const offset = (month) => Date.today().set({ month, day: 1 }).getTimezoneOffset();
      return offset(0) !== offset(6);
    },
    isDaylightSavingTime() {
      const summer = Date.today().set({ month: 6, day: 1 }).getTimezoneOffset();
      return this.hasDaylightSavingTime() && new Date().getTimezoneOffset() === summer;
    },
    /** The distance to UTC as Datejs writes it: hours and hundredths, "+0200" or "-0350". */
    getUTCOffset() {
      const offset = (this.getTimezoneOffset() * -10) / 6;
      return (offset < 0 ? '-' : '+') + String(Math.abs(offset) + 10_000).slice(1);
    },
    getElapsed(date) {
      return (date || new Date()) - this;
    },
    toObject() {
      return {
        millisecond: this.getMilliseconds(),
        second: this.getSeconds(),
        minute: this.getMinutes(),
        hour: this.getHours(),
        day: this.getDate(),
        week: this.getWeek(),
        month: this.getMonth(),
        year: this.getFullYear(),
      };
    },
    _toString: nativeText,
    /** Without a format the browser's own text; one letter names a pattern of the culture. */
    toString(format) {
      if (!format) return nativeText.call(this);
      const pattern = Object.hasOwn(NAMED_PATTERNS, format) ? formatPatterns[NAMED_PATTERNS[format]] : format;
      const values = texts(this);
      return pattern.replace(PATTERN, (match) => (match[0] === '\\' ? match.slice(1) : (values[match] ?? match)));
    },
    at(time) {
      return typeof time === 'string' ? Date.parse(`${this.toString('d')} ${time}`) : this.set(time);
    },
  });

  // The fluent calls: a word sets what the next one does, as in Date.today().next().friday() or date.is().monday().
  Object.assign(Date.prototype, { _orient: 1, _nth: null, _is: false, _same: false, _isSecond: false });
  const last = function () {
    this._orient = -1;
    return this;
  };
  Object.assign(Date.prototype, {
    next() {
      this._orient = 1;
      return this;
    },
    last,
    prev: last,
    previous: last,
    is() {
      this._is = true;
      return this;
    },
    same() {
      this._same = true;
      this._isSecond = false;
      return this;
    },
    today() {
      return this.same().day();
    },
    weekday() {
      if (!this._is) return false;
      this._is = false;
      return this.getDay() % 6 !== 0;
    },
  });
  Date.next = () => Date.today().next();
  Date.last = Date.prev = Date.previous = () => Date.today().last();

  /** Adds a word and its three-letter form. */
  const addWord = (target, word, value) => {
    target[word] = value;
    target[word.slice(0, 3)] = value;
  };
  function nthDay(date, day) {
    if (date._isSecond) date.addSeconds(-date._orient);
    date._isSecond = false;
    const occurrence = date._nth;
    date._nth = null;
    const end = date.clone().moveToLastDayOfMonth();
    date.moveToNthOccurrence(day, occurrence);
    if (date > end)
      throw new RangeError(
        `${DAYS[day]} does not occur ${occurrence} times in the month of ${MONTHS[end.getMonth()]} ${end.getFullYear()}.`,
      );
    return date;
  }
  for (const [day, name] of DAYS.entries()) {
    addWord(Date, name.toLowerCase(), () => Date.today().addDays(day - new Date().getDay()));
    addWord(Date, name.toUpperCase(), day);
    addWord(Date.prototype, name.toLowerCase(), function () {
      if (this._is) {
        this._is = false;
        return this.getDay() === day;
      }
      return this._nth === null ? this.moveToDayOfWeek(day, this._orient) : nthDay(this, day);
    });
  }
  for (const [month, name] of MONTHS.entries()) {
    addWord(Date, name.toLowerCase(), () => Date.today().set({ month, day: 1 }));
    addWord(Date, name.toUpperCase(), month);
    addWord(Date.prototype, name.toLowerCase(), function () {
      if (!this._is) return this.moveToMonth(month, this._orient);
      this._is = false;
      return this.getMonth() === month;
    });
  }
  const UNITS = ['millisecond', 'second', 'minute', 'hour', 'day', 'week', 'month', 'year'];
  const unitCall = (unit) =>
    function (date) {
      if (this._isSecond) {
        this._isSecond = false;
        return this;
      }
      if (!this._same) return this[`add${capital(unit)}s`](this._orient);
      this._same = this._is = false;
      const [own, other] = [this.toObject(), (date || new Date()).toObject()];
      return UNITS.slice(UNITS.indexOf(unit)).every((name) => own[name] === other[name]);
    };
  for (const unit of UNITS) {
    Date.prototype[unit] = Date.prototype[unit + 's'] = unitCall(unit); // NOSONAR: Datejs puts its calls on this prototype
    Number.prototype[unit] = Number.prototype[unit + 's'] = /* NOSONAR: as Datejs does */ function () {
      // A number is boxed for the call, so the unit stays with the object that is handed on.
      this._dateElement = unit;
      return this;
    };
  }
  const sameSecond = unitCall('second');
  for (const [index, word] of ['final', 'first', 'second', 'third', 'fourth', 'fifth'].entries()) {
    const occurrence = index || -1;
    Date.prototype[word] = /* NOSONAR: as Datejs does */ function (day) {
      if (this._same) return sameSecond.call(this, day);
      if (day || day === 0) return this.moveToNthOccurrence(day, occurrence);
      this._nth = occurrence;
      if (word !== 'second') return this;
      // "second" is a unit as well: the time moves until the name of a day follows.
      this._isSecond = true;
      return this.addSeconds(this._orient);
    };
  }
  // The unit is handed on in the singular, which add() does not read: as in the platform's bundle, the date does not move.
  const shifted = (direction) =>
    function (date) {
      return (date ? date.clone() : new Date()).add({ [this._dateElement]: Number(this) * direction });
    };
  Number.prototype._dateElement = 'day'; // NOSONAR: Datejs puts its calls on this prototype
  Number.prototype.fromNow = Number.prototype.after = shifted(1); // NOSONAR: Datejs puts its calls on this prototype
  Number.prototype.ago = Number.prototype.before = shifted(-1); // NOSONAR: Datejs puts its calls on this prototype

  // The exact parser: every token of the format reads its own text, and nothing may be left over.
  const names = (list) => `(${list.join('|')})`;
  const yearOf = (text) => {
    const year = Number(text);
    if (text.length > 2) return year;
    return year + (year + 2000 < culture.twoDigitYearMax ? 2000 : 1900);
  };
  const number = (source, name, value = Number) => [source, (parts, text) => (parts[name] = value(text))];
  const monthName = (list) => [
    names(list),
    (parts, text) => (parts.month = Date.getMonthNumberFromName(text.slice(0, 3))),
  ];
  const hour = {
    two: String.raw`([01]\d|2[0-3])`,
    one: String.raw`([01]\d|2[0-3]|\d)`,
    halfTwo: String.raw`(0\d|1[0-2])`,
    halfOne: String.raw`(0\d|1[0-2]|[1-9])`,
  };
  const setZone = (parts, text) => {
    const digits = text.replace(/[^\d+-]/g, '');
    if (digits) parts.timezoneOffset = Number(digits);
    else parts.timezone = text;
  };
  const meridiem = (parts, text) => (parts.meridiem = text[0].toLowerCase());
  const ZONE = String.raw`([+-]\s*\d{4}|[+-]\d{2}:?\d{2})`;
  const TOKENS = {
    yyyy: number(String.raw`(\d{4})`, 'year'),
    yyy: number(String.raw`(\d{1,4})`, 'year', yearOf),
    yy: number(String.raw`(\d{2})`, 'year', yearOf),
    y: number(String.raw`(\d{1,2})`, 'year', yearOf),
    MMMM: monthName([...MONTHS, ...cut(MONTHS, 3)]),
    MMM: monthName([...MONTHS, ...cut(MONTHS, 3)]),
    MM: number(String.raw`(0\d|1[0-2])`, 'month', (text) => text - 1),
    M: number(String.raw`(1[0-2]|0\d|\d)`, 'month', (text) => text - 1),
    dddd: [names([...DAYS, ...cut(DAYS, 3), ...cut(DAYS, 2)]), () => {}],
    ddd: [names([...DAYS, ...cut(DAYS, 3), ...cut(DAYS, 2)]), () => {}],
    dd: number(String.raw`([0-2]\d|3[01])(?:st|nd|rd|th)?`, 'day'),
    d: number(String.raw`([0-2]\d|3[01]|\d)(?:st|nd|rd|th)?`, 'day'),
    HH: number(hour.two, 'hour'),
    H: number(hour.one, 'hour'),
    hh: number(hour.halfTwo, 'hour'),
    h: number(hour.halfOne, 'hour'),
    mm: number(String.raw`([0-5]\d)`, 'minute'),
    m: number(String.raw`([0-5]\d|\d)`, 'minute'),
    ss: number(String.raw`([0-5]\d)`, 'second'),
    s: number(String.raw`([0-5]\d|\d)`, 'second'),
    tt: [String.raw`(a\.?m?\.?|p\.?m?\.?)`, meridiem],
    t: ['(a|p)', meridiem],
    zzz: [`(${ZONE.slice(1, -1)}|[ecmp][sd]t|gmt|utc)`, setZone],
    zz: [ZONE, setZone],
    z: [ZONE, setZone],
  };
  const TOKEN = new RegExp(`(${Object.keys(TOKENS).join('|')})`);
  function exactReader(format) {
    const setters = [];
    const source = format.split(TOKEN).map((piece) => {
      if (!Object.hasOwn(TOKENS, piece)) return piece.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
      const [pattern, set] = TOKENS[piece];
      setters.push(set);
      return pattern;
    });
    const expression = new RegExp(`^${source.join('')}$`, 'i');
    return (text) => {
      const match = expression.exec(text);
      if (!match) return null;
      const parts = {};
      for (const [index, set] of setters.entries()) set(parts, match[index + 1]);
      return dateOf(parts);
    };
  }
  function hourOf({ hour: value = 0, meridiem: half }) {
    if (half === 'p' && value && value < 12) return value + 12;
    return half === 'a' && value === 12 ? 0 : value;
  }
  function dateOf(parts) {
    const now = new Date();
    const timeOnly = (parts.hour || parts.minute) && !parts.month && !parts.year && !parts.day;
    const year = parts.year || now.getFullYear();
    const month = parts.month ?? now.getMonth();
    const day = parts.day || (timeOnly ? now.getDate() : 1);
    if (day > daysInMonth(year, month)) return null;
    const date = new Date(year, month, day, hourOf(parts), parts.minute ?? 0, parts.second ?? 0);
    if (parts.timezone) date.setTimezone(parts.timezone);
    else if (parts.timezoneOffset) date.setTimezoneOffset(parts.timezoneOffset);
    return date;
  }
  Date.getParseFunction = (formats) => {
    const readers = [formats].flat().map(exactReader);
    return (text) => {
      for (const read of readers) {
        const date = read(String(text));
        if (date) return date;
      }
      return null;
    };
  };
  Date.parseExact = (text, formats) => Date.getParseFunction(formats)(text);

  // Date.parse also reads the words for a day, and a time alone, which means today.
  const DAY_WORDS = { yesterday: -1, yes: -1, today: 0, tod: 0, t: 0, tomorrow: 1, tom: 1 };
  const readTime = Date.getParseFunction([
    'H:mm:ss tt',
    'H:mm:sstt',
    'H:mm:ss',
    'H:mm tt',
    'H:mmtt',
    'H:mm',
    'h tt',
    'htt',
  ]);
  function readWord(text) {
    const word = text.toLowerCase();
    if (word === 'now' || word === 'n') return new Date();
    if (Object.hasOwn(DAY_WORDS, word)) return Date.today().addDays(DAY_WORDS[word]);
    const day = Date.getDayNumberFromName(word);
    return day < 0 ? null : Date[DAYS[day].toLowerCase()]();
  }
  const readDate = Date.parse;
  const parse = (value) => {
    const date = readDate(value);
    if (date || !value) return date;
    const text = String(value).trim();
    const time = readTime(text);
    return time
      ? Date.today().set({ hour: time.getHours(), minute: time.getMinutes(), second: time.getSeconds() })
      : readWord(text);
  };
  parse.__ppSimDatejs = true;
  Date.parse = parse;
})();
