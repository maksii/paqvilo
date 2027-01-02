/* Local date picker adapter. It provides the jQuery API surface used by exported source and draws the calendar with the
 * markup, classes and placement of the platform's picker (Bootstrap 3 recorded 2027-01-01 on a hosted site), so the
 * styles of a site apply to it. Toolkit-authored; the styles are in platform-chrome.css. */
(() => {
  // One adapter per document: a repeated include only re-attaches the plugin to
  // the current jQuery (a later jQuery include replaces $.fn).
  const compat = (globalThis.__ppSimCompat ||= {});
  if (compat.dateTimePicker) {
    compat.dateTimePicker(globalThis.jQuery);
    return;
  }
  const moment = globalThis.moment;
  if (!globalThis.jQuery || !moment) {
    console.error('Local date picker compatibility requires jQuery and Moment.');
    return;
  }
  const jq = () => globalThis.jQuery;
  const instances = new WeakMap();
  const fieldsMade = new WeakSet();
  /** How to take the keys of a form field away, by its element. */
  const fieldKeys = new WeakMap();
  const element = (tag, attributes, ...children) => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes ?? {})) if (value != null) node.setAttribute(name, value);
    node.append(...children);
    return node;
  };
  /** A text of the platform's ResourceManager script, in English where the page has no such script. */
  const TEXTS = {
    Selected_Date: 'Selected Date',
    Today_Date: 'Today Date',
  };
  const text = (name) => globalThis.ResourceManager?.[name] ?? TEXTS[name] ?? '';
  const names = (...values) => values.filter(Boolean).join(' ');
  /** The platform has a picker of its own for Bootstrap 5, with other classes and symbols. */
  const onBootstrap5 = () => Boolean(document.querySelector('link[href*=".BootstrapV5."]'));
  // The views of the calendar in the order of its heading button, with the step of its arrows and their titles.
  const VIEWS = [
    { name: 'days', step: [1, 'month'], titles: ['prevMonth', 'selectMonth', 'nextMonth'] },
    { name: 'months', step: [1, 'year'], titles: ['prevYear', 'selectYear', 'nextYear'] },
    { name: 'years', step: [10, 'year'], titles: ['prevDecade', 'selectDecade', 'nextDecade'] },
    { name: 'decades', step: [100, 'year'], titles: ['prevCentury', null, 'nextCentury'] },
  ];
  const VIEW_NAMES = VIEWS.map(({ name }) => name);
  // The entries of a part of the time lie within a larger one.
  const TIME_PARTS = {
    hours: { unit: 'hour', label: 'Hour', css: 'hour', within: 'day' },
    minutes: { unit: 'minute', label: 'Minute', css: 'minute', within: 'hour', after: 'hours' },
    seconds: { unit: 'second', label: 'Second', css: 'second', within: 'minute', after: 'minutes' },
  };

  /** What a Moment format shows. As in the platform's picker, quoted text counts, except for the hours of a 24-hour clock. */
  function formatParts(format) {
    const lower = format.toLowerCase();
    const clock = [
      lower.includes('h') && 'hours',
      format.includes('m') && 'minutes',
      format.includes('s') && 'seconds',
    ];
    const date = { year: format.includes('Y'), month: format.includes('M'), day: lower.includes('d') };
    const unquoted = format.replace(/\[[^\]]*\]/g, ''); // NOSONAR: a date format of the page's own script, a few characters long
    return {
      date: date.year || date.month || date.day,
      time: clock.some(Boolean),
      clock: clock.filter(Boolean),
      twelveHours: lower.indexOf('a') > 0 || unquoted.indexOf('h') > 0,
      smallest: [date.day, date.month, date.year].indexOf(true),
    };
  }

  /**
   * The open calendar of one field. `field` holds the value and the month shown, which outlive the calendar:
   * { root, options, parts, current, empty, shown, view, allows(date, unit), set(date), now(), close(), raise(name, detail) }.
   * `current` is a date also while the field is empty, as in the platform's picker: the clock starts from it.
   */
  function createCalendar(field) {
    const { options, parts } = field;
    // A picker opened while its options are still applied has no format yet, and fails with the platform's text.
    if (field.pattern() === undefined)
      throw new TypeError("Cannot read properties of undefined (reading 'toLowerCase')");
    const { inline, calendarWeeks } = options;
    const deafHeadings = new Set();
    const bootstrap5 = onBootstrap5();
    /** The class of the open part when days and clock share the calendar. */
    const OPEN = bootstrap5 ? 'show' : 'in';

    const symbol = (name) => element('span', { class: options.icons[name], 'aria-hidden': 'true' });
    const button = (attributes, ...content) => element('button', { type: 'button', ...attributes }, ...content);
    const table = (attributes, ...rows) =>
      element('table', { class: bootstrap5 ? 'table-sm' : 'table-condensed', ...attributes }, ...rows);
    const link = (action, title, css, content) =>
      element('a', { href: '#', role: 'button', tabindex: -1, title, class: css, 'data-action': action }, content);
    const chosen = (date, unit) => !field.empty && date.isSame(field.current, unit);

    const views = VIEWS.map(({ name }) => {
      const heading = element(
        'tr',
        null,
        element('th', { class: 'prev', 'data-action': 'previous' }, button(null, symbol('previous'))),
        element(
          'th',
          {
            class: 'picker-switch',
            'data-action': 'pickerSwitch',
            'aria-live': 'polite',
            colspan: calendarWeeks ? 6 : 5,
          },
          button(),
        ),
        element('th', { class: 'next', 'data-action': 'next' }, button(null, symbol('next'))),
      );
      const head = element('thead', null, heading);
      const body = element('tbody');
      const view = { heading, head, body };
      // The months, years and decades are spans in one cell.
      if (name !== 'days') {
        view.cell = element('td', { colspan: calendarWeeks ? 8 : 7 });
        body.append(element('tr', null, view.cell));
      }
      view.node = element('div', { class: `datepicker-${name}` }, table({ role: 'application' }, head, body));
      return view;
    });

    const firstYear = () => (options.minDate ? options.minDate.year() : -Infinity);
    const lastYear = () => (options.maxDate ? options.maxDate.year() : Infinity);
    const centuryOf = (date) => date.year() - (date.year() % 100);
    /** Whether an arrow leads on. In the views of years it does while a limit lies beyond the years shown. */
    const leadsOn = (index, direction) => {
      const [amount, unit] = VIEWS[index].step;
      if (index < 2) return field.allows(field.shown.clone().add(direction * amount, unit), unit);
      const first = index === 2 ? field.shown.year() - 5 : centuryOf(field.shown) - 1;
      const last = index === 2 ? first + 11 : first + 100;
      return direction < 0 ? firstYear() <= first : lastYear() >= last;
    };
    const drawHeading = (index, text) => {
      const cells = [...views[index].heading.children];
      for (const [at, title] of VIEWS[index].titles.entries())
        if (title && options.tooltips[title] !== undefined)
          cells[at].firstChild.setAttribute('title', options.tooltips[title]);
      cells[1].firstChild.textContent = text;
      for (const [at, direction] of [
        [0, -1],
        [2, 1],
      ]) {
        const open = leadsOn(index, direction);
        cells[at].classList.toggle('disabled', !open);
        // The platform sets this on the arrows of the days and never takes it back.
        if (!open && index === 0) cells[at].firstChild.setAttribute('aria-disabled', 'true');
      }
    };

    const dayCell = (day, row, column) => {
      const today = day.isSame(field.now(), 'day');
      const active = chosen(day, 'day');
      const classNames = [
        'day',
        day.isBefore(field.shown, 'month') && 'old',
        day.isAfter(field.shown, 'month') && 'new',
        active && 'active',
        !field.allows(day, 'day') && 'disabled',
        today && 'today',
        (day.day() === 0 || day.day() === 6) && 'weekend',
      ].filter(Boolean);
      // A page adds classes of its own to the list.
      field.raise('classify', { date: day, classNames });
      const marks = [active ? text('Selected_Date') : '', today ? text('Today_Date') : ''];
      const cell = element(
        'td',
        { 'data-action': 'selectDay', 'data-day': day.format('L'), class: classNames.join(' '), role: 'application' },
        button(
          {
            'aria-label': `column ${column} row ${row} ${marks[0]} ${day.format('dddd')} ${day.format('LL')} ${marks[1]}`,
          },
          String(day.date()),
        ),
      );
      cell.value = day;
      return cell;
    };
    const drawDays = () => {
      const first = field.shown.clone().startOf('month').startOf('week').startOf('day');
      const japanese = options.locale === 'ja-JP';
      drawHeading(0, field.shown.format(japanese ? 'YYYY MMMM' : options.dayViewHeaderFormat));
      const rows = Array.from({ length: 6 }, (_, row) => {
        const days = Array.from({ length: 7 }, (_, column) => first.clone().add(row * 7 + column, 'day'));
        const week = options.calendarWeeks ? [element('td', { class: 'cw' }, String(days[0].week()))] : [];
        return element('tr', null, ...week, ...days.map((day, column) => dayCell(day, row + 1, column + 1)));
      });
      views[0].body.replaceChildren(...rows);
    };
    const weekdays = () => {
      const first = field.shown.clone().startOf('week').startOf('day');
      return element(
        'tr',
        null,
        ...(calendarWeeks ? [element('th', { class: 'cw' }, '#')] : []),
        ...Array.from({ length: 7 }, (_, index) =>
          element('th', { class: 'dow' }, first.clone().add(index, 'day').format('dd')),
        ),
      );
    };
    const choice = ({ action, css, value, text, label = text, selection }) => {
      const span = element(
        'span',
        { 'data-action': action, class: css, 'data-selection': selection },
        button({ role: 'button', 'aria-label': label }, text),
      );
      span.value = value;
      return span;
    };
    const months = Array.from({ length: 12 }, (_, value) => {
      const month = field.shown.clone().startOf('year').month(value);
      const label = month.format('MMMM');
      return choice({ action: 'selectMonth', css: 'month', value, text: month.format('MMM'), label });
    });
    const drawMonths = () => {
      drawHeading(1, String(field.shown.year()));
      for (const [index, span] of months.entries()) {
        const month = field.shown.clone().month(index);
        span.classList.toggle('active', chosen(month, 'month'));
        span.classList.toggle('disabled', !field.allows(month, 'month'));
      }
    };
    const drawYears = () => {
      const first = field.shown.year() - 5;
      drawHeading(2, `${first}-${first + 11}`);
      const entries = Array.from({ length: 12 }, (_, index) => {
        const year = field.shown.clone().year(first + index);
        const css = names('year', chosen(year, 'year') && 'active', !field.allows(year, 'year') && 'disabled');
        return choice({ action: 'selectYear', css, value: first + index, text: String(first + index) });
      });
      views[2].cell.replaceChildren(...entries);
    };
    // A block of twelve years each, nine from the start of the century, and three empty places.
    const drawDecades = () => {
      const century = centuryOf(field.shown);
      drawHeading(3, `${century}-${century + 107}`);
      const year = field.current.year();
      const entries = Array.from({ length: 9 }, (_, index) => {
        const first = century + index * 12;
        // The platform marks the block of the year before a block too, and marks one in an empty field. A block is open
        // while the limits overlap it, or the year before it.
        const active = year >= first - 1 && year <= first + 11;
        const open = firstYear() <= first + 11 && lastYear() >= first - 1;
        return choice({
          action: 'selectDecade',
          css: names('decade', active && 'active', !open && 'disabled'),
          value: first + 5,
          selection: first + 5,
          text: `${first} - ${first + 11}`,
        });
      });
      views[3].cell.replaceChildren(...entries, element('span'), element('span'), element('span'));
    };

    const timeText = (part, date) => {
      if (part === 'hours') return date.format(field.parts.twelveHours ? 'hh' : 'HH');
      return date.format(part === 'minutes' ? 'mm' : 'ss');
    };
    const otherPeriod = () => field.current.clone().add(field.current.hour() >= 12 ? -12 : 12, 'hour');
    const values = Object.fromEntries(
      parts.clock.map((part) => [
        part,
        element('span', {
          class: `timepicker-${TIME_PARTS[part].css}`,
          'data-time-component': part,
          'aria-live': 'polite',
        }),
      ]),
    );
    const period = parts.twelveHours
      ? button({
          class: 'btn btn-primary',
          'data-action': 'togglePeriod',
          tabindex: -1,
          title: options.tooltips.togglePeriod,
        })
      : null;
    const clock = () => {
      const row = (make, separator, last) =>
        element(
          'tr',
          null,
          ...parts.clock.flatMap((part) => [
            ...(parts.clock.includes(TIME_PARTS[part].after) ? [element('td', { class: 'separator' }, separator)] : []),
            make(TIME_PARTS[part], part),
          ]),
          ...(period ? [last] : []),
        );
      const arrows = (verb, name, role) =>
        row(
          ({ label }) =>
            element('td', { role }, link(`${verb}${label}s`, options.tooltips[`${verb}${label}`], null, symbol(name))),
          '',
          element('td', { class: 'separator' }),
        );
      // The picker for Bootstrap 3 announces a new period, in Google Chrome alone.
      const announced = !bootstrap5 && navigator.userAgentData?.brands?.some(({ brand }) => brand === 'Google Chrome');
      return element(
        'div',
        { class: 'timepicker-picker' },
        table(
          { role: bootstrap5 ? 'application' : 'alert' },
          arrows('increment', 'up', 'application'),
          row(
            ({ label }, part) =>
              element('td', null, link(`show${label}s`, options.tooltips[`pick${label}`], null, values[part])),
            ':',
            period && element('td', { 'aria-live': announced ? 'polite' : null }, period),
          ),
          arrows('decrement', 'down', null),
        ),
      );
    };
    const clockFace = clock();
    const grids = Object.fromEntries(
      parts.clock.map((part) => [
        part,
        element('div', { class: `timepicker-${part}`, style: 'display: none;' }, table({ role: 'application' })),
      ]),
    );
    const drawGrid = (part, grid) => {
      const { label, css, unit, within } = TIME_PARTS[part];
      const hours = part === 'hours';
      const { twelveHours } = field.parts;
      const afternoon = field.shown.hour() > 11;
      const date = field.shown.clone().startOf(within);
      if (hours && afternoon && twelveHours) date.hour(12);
      let amount = hours ? 1 : 5;
      if (part === 'minutes' && options.stepping !== 1) amount = options.stepping;
      const marked = hours ? field.shown.hour() : 0;
      const rows = [];
      // Where a day starts at 01:00, the hours before the first full row are in none: the platform does not show them.
      let row = element('tr');
      // In this order, as on the platform: it matters in an hour that a change of the clock cuts short.
      const inside = () => {
        if (!hours) return field.shown.isSame(date, within);
        return date.isSame(field.shown, within) && !(twelveHours && !afternoon && date.hour() > 11);
      };
      while (inside()) {
        const value = date.get(unit);
        if (value % (amount * 4) === 0) {
          row = element('tr');
          rows.push(row);
        }
        const style = names(css, value === marked && 'active', !field.allows(date, unit) && 'disabled');
        const entry = link(`select${label}`, null, style, element('span', null, timeText(part, date)));
        entry.value = value;
        row.append(element('td', null, entry));
        date.add(amount, unit);
      }
      grid.firstChild.replaceChildren(...rows);
    };
    const drawClock = () => {
      if (period) {
        period.textContent = field.current.format('A');
        period.classList.toggle('disabled', !field.allows(otherPeriod(), 'hour'));
      }
      for (const [part, span] of Object.entries(values)) span.textContent = timeText(part, field.current);
      for (const [part, grid] of Object.entries(grids)) drawGrid(part, grid);
    };
    const drawDate = () => {
      if (!field.parts.date) return;
      drawDays();
      drawMonths();
      drawYears();
      drawDecades();
    };
    const draw = () => {
      drawDate();
      drawClock();
    };

    const widget = element('div', {
      class: names(
        'bootstrap-datetimepicker-widget',
        !inline && 'dropdown-menu',
        !parts.twelveHours && 'usetwentyfour',
        parts.clock.includes('seconds') && parts.twelveHours && 'wider',
      ),
    });
    const toolbar = () => {
      const { sideBySide, showTodayButton, showClear, showClose, tooltips } = options;
      const plain = (name) =>
        element('a', { 'data-action': name, title: tooltips[name] }, element('span', { class: options.icons[name] }));
      const cells = [
        showTodayButton && plain('today'),
        !sideBySide && parts.date && parts.time && link('togglePicker', tooltips.selectTime, null, symbol('time')),
        showClear && plain('clear'),
        showClose && plain('close'),
      ].filter(Boolean);
      return element(
        'li',
        { class: names('picker-switch', options.collapse && 'accordion-toggle') },
        table(
          { role: 'application' },
          element('tbody', null, element('tr', null, ...cells.map((cell) => element('td', null, cell)))),
        ),
      );
    };
    const arrange = () => {
      const { toolbarPlacement, collapse } = options;
      const dates = element('div', { class: 'datepicker' }, ...views.map(({ node }) => node));
      const times = element('div', { class: 'timepicker' }, clockFace, ...Object.values(grids));
      const bar = (placement) => (toolbarPlacement === placement ? [toolbar()] : []);
      if (options.sideBySide && parts.date && parts.time) {
        // The platform has no toolbar here unless the page places it.
        widget.classList.add('timepicker-sbs');
        for (const side of [dates, times]) side.classList.add('col-md-6');
        widget.append(...bar('top'), element('div', { class: 'row' }, dates, times), ...bar('bottom'));
        return;
      }
      const both = collapse && parts.date && parts.time;
      const list = element('ul', { role: 'list', class: 'list-unstyled' }, ...bar('top'));
      if (parts.date) list.append(element('li', { class: both ? `collapse ${OPEN}` : null }, dates));
      list.append(...bar('default'));
      if (parts.time) list.append(element('li', { class: both ? 'collapse' : null }, times));
      list.append(...bar('bottom'));
      widget.append(list);
    };

    const find = (selector) => [...widget.querySelectorAll(selector)].find((node) => node.getClientRects().length);
    const focusOn = (selector) => {
      const target = find(selector);
      (target?.matches('th, td, td > span') ? target.querySelector('button') : target)?.focus();
    };
    const showView = (index) => {
      for (const [at, { node }] of views.entries()) {
        // The view shown first has an empty style attribute too (recorded 2027-01-01).
        if (!node.hasAttribute('style')) node.style.display = 'none';
        node.style.display = at === index ? '' : 'none';
      }
    };
    /**
     * Focuses the heading of a view. As with the platform's jQuery, a heading that could not take the focus once, because
     * it was not on the page yet, takes none from a script until a visitor gives it the focus.
     */
    const focusHeading = (index = field.view) => {
      if (deafHeadings.has(index)) return;
      const target = views[index].heading.children[1].firstChild;
      target.focus();
      if (document.activeElement !== target) deafHeadings.add(index);
    };
    const openView = (index) => {
      field.view = Math.max(field.parts.smallest, Math.min(index, VIEWS.length - 1));
      showView(field.view);
      focusHeading();
    };
    const moved = (unit) =>
      field.raise('update', { change: unit === 'month' ? 'M' : 'YYYY', viewDate: field.shown.clone() });
    const page = (direction) => {
      const [amount, unit] = VIEWS[field.view].step;
      field.shown.add(direction * amount, unit);
      drawDate();
      moved(unit);
    };
    /**
     * As the platform's picker, an action that goes on in a closed calendar fails, and its click reaches the page. The
     * text is that of its script, where the calendar is then `false`.
     */
    const stillOpen = () => {
      if (!field.calendar()) throw new TypeError('m.find is not a function');
    };
    /** A month, a year or a block of years: the value of a format without anything smaller, else the way down. */
    const chooseView = (unit, value) => {
      field.shown.set(unit, value);
      if (field.view === field.parts.smallest) {
        const next = field.current.clone().year(field.shown.year());
        field.set(unit === 'month' ? next.month(field.shown.month()) : next);
        if (!inline) field.close();
        moved(unit);
        stillOpen();
        focusHeading(field.view - 1);
        return;
      }
      openView(field.view - 1);
      // The focus leaves a lone box, which closes its calendar.
      stillOpen();
      drawDate();
      moved(unit);
    };
    const showTime = (part) => {
      clockFace.style.display = part ? 'none' : '';
      for (const [name, grid] of Object.entries(grids)) grid.style.display = name === part ? '' : 'none';
    };
    const chooseTime = (part, value) => {
      field.set(field.current.clone().set(TIME_PARTS[part].unit, value));
      showTime(null);
      focusOn(`[data-action="show${TIME_PARTS[part].label}s"]`);
    };
    const moveTime = (part, direction) => {
      const { unit } = TIME_PARTS[part];
      const next = field.current.clone().add(direction * (part === 'minutes' ? options.stepping : 1), unit);
      if (field.allows(next, unit)) field.set(next);
    };
    const togglePicker = (target) => {
      const $list = field.$root.constructor(target).closest('ul');
      const $open = $list.find(`.${OPEN}`);
      if (!$open.length || $open.data('collapse')?.transitioning) return;
      const $closed = $list.find(`.collapse:not(.${OPEN})`);
      // With Bootstrap on the page its collapse changes the parts, with its events.
      if ($open.collapse) {
        $open.collapse('hide');
        $closed.collapse('show');
      } else {
        $open.removeClass(OPEN);
        $closed.addClass(OPEN);
      }
      const image = target.querySelector('span');
      // The title follows the symbol of the platform's own fields; with other symbols it stays.
      const { selectDate, selectTime } = options.tooltips;
      target.setAttribute('title', image.classList.contains('icon-time') ? selectDate : selectTime);
      for (const name of new Set(`${options.icons.time} ${options.icons.date}`.split(/\s+/)))
        if (!(hasClass(options.icons.time, name) && hasClass(options.icons.date, name))) image.classList.toggle(name);
    };
    const actions = {
      previous: () => page(-1),
      next: () => page(1),
      pickerSwitch: () => openView(field.view + 1),
      selectDay: (day) => {
        // An empty field gives the day the time at which the picker was made, past a last day that ends at midnight.
        field.set(field.shown.clone().date(1).year(day.year()).month(day.month()).date(day.date()));
        if (!options.keepOpen && !inline) field.close();
      },
      selectMonth: (value) => chooseView('month', value),
      selectYear: (value) => chooseView('year', value),
      selectDecade: (value) => chooseView('year', value),
      togglePicker: (_, target) => togglePicker(target),
      togglePeriod: () => field.set(otherPeriod()),
      today: () => {
        const now = field.now();
        if (field.allows(now, 'day')) field.set(now);
      },
      clear: () => field.set(null),
      close: () => field.close(),
    };
    for (const [part, { label }] of Object.entries(TIME_PARTS)) {
      actions[`increment${label}s`] = () => moveTime(part, 1);
      actions[`decrement${label}s`] = () => moveTime(part, -1);
      actions[`select${label}`] = (value) => chooseTime(part, value);
      actions[`show${label}s`] = () => {
        showTime(part);
        focusOn(part === 'hours' ? 'a.hour.active' : `a.${TIME_PARTS[part].css}`);
      };
    }
    widget.addEventListener('click', (event) => {
      const target = event.target.closest('[data-action]');
      if (!target) return;
      // The page does not get the click, unless the action fails.
      if (!target.classList.contains('disabled')) actions[target.dataset.action]?.(target.value, target);
      event.preventDefault();
      event.stopPropagation();
    });
    widget.addEventListener('focusin', (event) => {
      const heading = event.target.closest('.datepicker .picker-switch');
      if (heading) deafHeadings.delete(views.findIndex(({ node }) => node.contains(heading)));
    });
    // A click leaves the focus where it is.
    widget.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    arrange();
    views[0].head.append(weekdays());
    views[1].cell.append(...months);
    draw();
    showView(field.view);
    focusHeading();
    return { widget, draw, find, focusOn, focusHeading, showView };
  }
  const hasClass = (list, name) => list.split(/\s+/).includes(name);

  /**
   * Puts an open calendar into the page and answers how to place it: below the field at its left edge, above it or at its
   * right edge when the window has no room there, or where `widgetPositioning` wants it.
   */
  function placeCalendar({ $, $root, $anchor, options, widget }) {
    const $widget = $(widget);
    if (options.inline && !options.widgetParent && !$root.is('input')) {
      $root.append(widget);
      return () => {};
    }
    const insert = () => {
      if (options.widgetParent) return options.widgetParent.append(widget);
      if ($root.is('input')) return $root.after(widget).parent();
      // The platform puts it behind the second child, the button, and nowhere in a group with one child.
      $root.children().eq(1).after(widget);
      return $root;
    };
    let $holder;
    return () => {
      // Inserting the calendar can move the button when the page styles the last child.
      const at = $anchor.position();
      const page = $anchor.offset();
      $holder ??= insert();
      const $window = $(globalThis);
      const height = $widget.height();
      const width = $widget.outerWidth();
      let { vertical, horizontal } = options.widgetPositioning;
      if (vertical === 'auto') {
        const below = page.top + height * 1.5 < $window.height() + $window.scrollTop();
        vertical = below || height + $root.outerHeight() >= page.top ? 'bottom' : 'top';
      }
      if (horizontal === 'auto') {
        const fits = $holder.width() >= page.left + width / 2 || page.left + width <= $window.width();
        horizontal = fits ? 'left' : 'right';
      }
      $widget.toggleClass('top', vertical === 'top').toggleClass('bottom', vertical !== 'top');
      $widget.toggleClass('pull-right', horizontal === 'right');
      const positioned = (node) => $(node).css('position') !== 'static';
      const $frame = positioned($holder)
        ? $holder
        : $holder
            .parents()
            .filter((_, node) => positioned(node))
            .first();
      if (!$frame.length)
        throw new Error('datetimepicker component should be placed within a non-static positioned container');
      const inRoot = $frame === $root;
      const { top, left } = inRoot ? { top: 0, left: 0 } : at;
      $widget.css({
        top: vertical === 'top' ? 'auto' : at.top + $root.outerHeight(),
        bottom: vertical === 'top' ? $frame.outerHeight() - top : 'auto',
        left: horizontal === 'left' ? left : 'auto',
        right: horizontal === 'left' ? 'auto' : $frame.outerWidth() - $root.outerWidth() - left,
      });
    };
  }

  /** The keys of the box, by the names that the platform's picker gives them. */
  const KEYS = {
    9: 'tab',
    13: 'enter',
    16: 'shift',
    17: 'control',
    27: 'escape',
    32: 'space',
    33: 'pageUp',
    34: 'pageDown',
    37: 'left',
    38: 'up',
    39: 'right',
    40: 'down',
    46: 'delete',
    84: 't',
  };
  // What a key adds to the value while the days show, and while the clock does (its minutes in steps of `stepping`).
  const DAY_KEYS = {
    up: [-7, 'day'],
    down: [7, 'day'],
    'control up': [-1, 'year'],
    'control down': [1, 'year'],
    left: [-1, 'day'],
    right: [1, 'day'],
    pageUp: [-1, 'month'],
    pageDown: [1, 'month'],
  };
  const CLOCK_KEYS = {
    up: [1, 'minute'],
    down: [-1, 'minute'],
    'control up': [1, 'hour'],
    'control down': [-1, 'hour'],
  };
  /** Called on a picker. */
  function hideCalendar() {
    this.hide();
  }
  /** The key bindings of the picker: each is called on the picker with its open calendar, a jQuery object, or false. */
  function defaultKeyBinds() {
    const visible = ($widget, selector) => ($widget ? $widget.find(selector).is(':visible') : false);
    const binds = {};
    for (const name of Object.keys(DAY_KEYS))
      binds[name] = function ($widget) {
        if (!$widget) {
          if (name === 'down') this.show();
          return;
        }
        const added = (visible($widget, '.datepicker') ? DAY_KEYS : CLOCK_KEYS)[name];
        if (!added) return;
        const [amount, unit] = added;
        const date = (this.date() ?? this.getMoment()).clone();
        this.date(date.add(unit === 'minute' ? amount * this.stepping() : amount, unit));
      };
    return {
      ...binds,
      enter: hideCalendar,
      escape: hideCalendar,
      'control space'($widget) {
        if (visible($widget, '.timepicker')) $widget.find('.btn[data-action="togglePeriod"]').click();
      },
      t() {
        this.date(this.getMoment(this.viewDate()));
      },
      delete() {
        this.clear();
      },
    };
  }

  /** The options of a picker and their values without a setting, in the order in which the platform applies them. */
  function defaultOptions() {
    // Bootstrap 5 has no Glyphicons: its pages have the symbols of Font Awesome.
    const bootstrap5 = onBootstrap5();
    const icon = (glyph, awesome = glyph) => (bootstrap5 ? `fa fa-${awesome}` : `glyphicon glyphicon-${glyph}`);
    const tooltip = (key, english) => globalThis.ResourceManager?.[key] ?? english;
    return {
      timeZone: '',
      format: false,
      dayViewHeaderFormat: 'MMMM YYYY',
      extraFormats: false,
      stepping: 1,
      minDate: false,
      maxDate: false,
      useCurrent: true,
      collapse: true,
      locale: moment.locale(),
      defaultDate: false,
      disabledDates: false,
      enabledDates: false,
      icons: {
        time: icon('time', 'clock'),
        date: icon('calendar'),
        up: icon('chevron-up'),
        down: icon('chevron-down'),
        previous: icon('chevron-left'),
        next: icon('chevron-right'),
        today: icon('screenshot', 'crosshairs'),
        clear: icon('trash'),
        close: icon('remove'),
      },
      tooltips: {
        today: tooltip('Go_To_Today', 'Go to today'),
        clear: tooltip('Clear_Selection', 'Clear selection'),
        close: tooltip('Close_The_Picker', 'Close the picker'),
        selectMonth: tooltip('Select_Month', 'Select month'),
        prevMonth: tooltip('Previous_Month', 'Previous month'),
        nextMonth: tooltip('Next_Month', 'Next month'),
        selectYear: tooltip('Select_Year', 'Select year'),
        prevYear: tooltip('Previous_Year', 'Previous year'),
        nextYear: tooltip('Next_Year', 'Next year'),
        selectDecade: tooltip('Select_Decade', 'Select decade'),
        prevDecade: tooltip('Previous_Decade', 'Previous decade'),
        nextDecade: tooltip('Next_Decade', 'Next decade'),
        prevCentury: tooltip('Previous_Century', 'Previous century'),
        nextCentury: tooltip('Next_Century', 'Next century'),
        pickHour: tooltip('Pick_Hour', 'Pick hour'),
        incrementHour: tooltip('Increment_Hour', 'Increment hour'),
        decrementHour: tooltip('Decrement_Hour', 'Decrement hour'),
        pickMinute: tooltip('Pick_Minute', 'Pick minute'),
        incrementMinute: tooltip('Increment_Minute', 'Increment minute'),
        decrementMinute: tooltip('Decrement_Minute', 'Decrement minute'),
        pickSecond: tooltip('Pick_Second', 'Pick second'),
        incrementSecond: tooltip('Increment_Second', 'Increment second'),
        decrementSecond: tooltip('Decrement_Second', 'Decrement second'),
        togglePeriod: tooltip('Toggle_Period_AM_PM', 'Toggle period AM/PM'),
        selectTime: tooltip('Select_Time', 'Select time'),
        selectDate: tooltip('Select_Date', 'Select date'),
      },
      useStrict: false,
      sideBySide: false,
      daysOfWeekDisabled: false,
      calendarWeeks: false,
      viewMode: 'days',
      toolbarPlacement: 'default',
      showTodayButton: false,
      showClear: false,
      showClose: false,
      widgetPositioning: { horizontal: 'auto', vertical: 'auto' },
      widgetParent: null,
      ignoreReadonly: false,
      keepOpen: false,
      focusOnShow: true,
      inline: false,
      keepInvalid: false,
      datepickerInput: '.datepickerinput',
      keyBinds: defaultKeyBinds(),
      debug: false,
      allowInputToggle: false,
      disabledTimeIntervals: false,
      disabledHours: false,
      enabledHours: false,
      viewDate: false,
    };
  }

  /** Control counts for the next key of any date field, as on the platform. */
  let controlHeld = false;
  /**
   * The keys in the calendar of a form field, from the platform's own field script: the arrows move through the days and
   * the entries, Tab goes around the calendar, and a click elsewhere closes it.
   */
  function bindFieldKeys({ root, opener, on, press, release, show, hide, calendar }) {
    const ENTRIES = { '.datepicker-months': 'span', '.datepicker-years': 'span', '.datepicker-decades': 'span' };
    for (const part of Object.keys(TIME_PARTS)) ENTRIES[`.timepicker-${part}`] = 'a';
    const STEPS = { up: -4, down: 4, left: -1, right: 1 };
    // The browser clicks the page after some keys; the platform ignores the first click after an arrow up or down.
    let vertical = false;
    // The platform's field script looks for days and hours in the whole page: with two open calendars a key moves both.
    const inPage = (selector) => [...document.querySelectorAll(selector)];
    const ACTIVE_DAYS = '.datepicker-days .active';
    const find = (selector) => calendar().find(selector);
    const focus = (selector) => calendar().focusOn(selector);
    const focused = (selector) => Boolean(document.activeElement?.closest(selector));
    const focusActiveDay = () => inPage(`${ACTIVE_DAYS} button`)[0]?.focus();
    const activeDay = () => {
      if (!inPage(ACTIVE_DAYS).length) press('t');
      focusActiveDay();
    };
    /** The focused day is the one with a tabindex. */
    const markDays = (selector) => {
      for (const cell of inPage(selector)) cell.setAttribute('tabindex', '-1');
    };
    const unmarkDays = () => {
      for (const cell of inPage('.datepicker-days td')) cell.removeAttribute('tabindex');
    };
    const moveDay = (name) => {
      unmarkDays();
      // With the clock beside the days, up and down do nothing.
      if (find('.timepicker') && (name === 'up' || name === 'down')) return;
      if (inPage(ACTIVE_DAYS).length) {
        press(name);
        markDays(ACTIVE_DAYS);
        focusActiveDay();
      } else {
        const today = '.datepicker-days .today';
        markDays(today);
        inPage(`${today} button`)[0]?.focus();
        for (const cell of inPage(today)) cell.classList.add('active');
      }
      if (name !== 'delete') return;
      activeDay();
      root.querySelector('input').value = '';
    };
    const activate = (entry) => {
      entry?.classList.add('active');
      (entry?.querySelector('button') ?? entry)?.focus();
    };
    const ownEntries = (view) => [
      ...calendar().widget.querySelectorAll(`${view} ${ENTRIES[view]}[data-action^="select"]`),
    ];
    const entriesOf = (view) => (ENTRIES[view] === 'a' ? inPage(`${view} a[data-action^="select"]`) : ownEntries(view));
    /** The entry on the other side of the view, after a step to the years before or after for the spans. */
    const wrapped = (view, name, entries, at) => {
      const spans = ENTRIES[view] === 'span';
      const step = STEPS[name];
      if (spans) {
        find(`${view} [data-action="${step < 0 ? 'previous' : 'next'}"]`).click();
        for (const entry of entriesOf(view)) entry.classList.remove('active');
      }
      if (step < 0) return entriesOf(view)[entries.length + at + step];
      // The platform counts one entry too many on the way down from the last years.
      const extra = view === '.datepicker-decades' && name === 'down' ? 1 : 0;
      return entriesOf(view)[at + step - entries.length + extra];
    };
    const moveEntry = (view, name) => {
      const step = STEPS[name];
      if (!step) return;
      const entries = entriesOf(view);
      const at = entries.findIndex((entry) => entry.classList.contains('active'));
      const sideways = Math.abs(step) === 1;
      if (ENTRIES[view] === 'a') {
        if (focused('[data-action="togglePicker"]')) return activate(ownEntries(view)[0]);
        // With steps of minutes that leave few entries the platform can lose the marked one.
        if (at < 0 && name === 'left') return;
        // The platform's field script fails here: the entry stays, and the page's later key handlers do not run.
        if (at === entries.length - 1 && name === 'right')
          throw new TypeError('Object.defineProperty called on non-object');
      } else if (sideways && !entries[at]?.contains(document.activeElement)) {
        // Left and right need the focus on the marked month, year or block.
        return;
      }
      const next = entries[at + step] ?? wrapped(view, name, entries, at);
      entries[at]?.classList.remove('active');
      entries[at]?.blur();
      activate(next);
    };
    // The way of Tab through the clock.
    const clockStops = () =>
      ['incrementHours', 'showHours', 'decrementHours', 'incrementMinutes', 'showMinutes', 'decrementMinutes']
        .concat(find('[data-action="togglePeriod"]') ? ['togglePeriod'] : [])
        .concat(find('[data-action="incrementSeconds"]') ? ['incrementSeconds', 'showSeconds', 'decrementSeconds'] : [])
        .concat('togglePicker');
    const tabStops = (view) => {
      if (find('.timepicker-picker')) return clockStops();
      if (view?.startsWith('.timepicker')) return ['togglePicker', null];
      const withTime = !view && find('[data-action="togglePicker"]');
      return ['previous', 'pickerSwitch', 'next', null, ...(withTime ? ['togglePicker'] : [])];
    };
    /** The focus goes to the hour, minute or second of this calendar, by what any calendar of the page shows. */
    const focusTime = () => {
      const part = Object.keys(TIME_PARTS).find((name) =>
        inPage(`.timepicker-${name}`).some((node) => node.getClientRects().length),
      );
      document.activeElement.blur();
      calendar()
        .widget.querySelector(part === 'hours' ? '.hour.active' : `.${TIME_PARTS[part].css}`)
        ?.focus();
    };
    const focusEntry = (view) => {
      if (!view) activeDay();
      else if (view.startsWith('.timepicker')) focusTime();
      else activate(find(`${view} .active`) ?? find(`${view} [data-action^="select"]`));
    };
    /** From the arrow to the heading. While the heading takes no focus, none is left in the days, and "previous" has it elsewhere. */
    const backToHeading = (view) => {
      document.activeElement.blur();
      calendar().focusHeading(Object.keys(ENTRIES).indexOf(view) + 1);
      if (view && !focused('.picker-switch')) focus('[data-action="previous"]');
    };
    const shownEntries = () => (find('.datepicker-days') ? undefined : Object.keys(ENTRIES).find(find));
    const tab = (event) => {
      const view = shownEntries();
      const stops = tabStops(view);
      const current = event.target.closest('[data-action]')?.dataset.action;
      // Every entry is one stop, null.
      const at = stops.includes(current) ? stops.indexOf(current) : stops.indexOf(null);
      const stop = stops.at((at + (event.shiftKey ? -1 : 1)) % stops.length);
      event.preventDefault();
      if (stop === 'pickerSwitch' && event.shiftKey) backToHeading(view);
      else if (stop) focus(`[data-action="${stop}"]`);
      else focusEntry(view);
    };
    const move = (event, name) => {
      const view = shownEntries();
      if (!view && !find('.datepicker-days')) return;
      event.preventDefault();
      const upOrDown = name === 'up' || name === 'down';
      vertical = upOrDown || (Boolean(view) && vertical);
      if (view) moveEntry(view, name);
      else moveDay(name);
    };
    const moveYear = (event, name) => {
      event.preventDefault();
      vertical = true;
      unmarkDays();
      press(`control ${name}`);
      markDays(ACTIVE_DAYS);
      focusActiveDay();
    };
    const KEY_ACTIONS = { enter: show, escape: hide, tab: (event) => calendar() && tab(event) };
    on(root, 'keydown', (event) => {
      const name = KEYS[event.which] ?? '';
      const withControl = controlHeld;
      controlHeld = name === 'control' || (controlHeld && Object.hasOwn(KEY_ACTIONS, name));
      if (Object.hasOwn(KEY_ACTIONS, name)) KEY_ACTIONS[name](event);
      else if (withControl) {
        if (name === 'up' || name === 'down') moveYear(event, name);
      } else if (calendar() && (Object.hasOwn(DAY_KEYS, name) || name === 'delete')) move(event, name);
    });
    on(opener, 'keyup', (event) => {
      if (KEYS[event.which] === 'escape' || (KEYS[event.which] === 'tab' && !calendar())) release(event.which);
    });
    on(opener, 'mouseover', () => opener.focus());
    on(document, 'click', (event) => {
      // By the class of the clicked element itself, as on the platform: the button of any field keeps the calendar.
      const clicked = event.target.className?.toString();
      const keeps = (name) => clicked.includes(name);
      const outside =
        clicked !== undefined &&
        clicked.indexOf('input-text-box') < 1 &&
        !keeps('input-group-addon') &&
        !keeps('icon-calendar');
      if (calendar() && outside && !vertical) hide();
      else vertical = false;
    });
  }

  /** The box of a picker: the element itself, else what `datepickerInput` finds in it, else its inputs. */
  function boxOf($root, options) {
    if ($root.is('input')) return $root;
    const $marked = $root.find(options.datepickerInput);
    if (!$marked.length) return $root.find('input');
    if (!$marked.is('input'))
      throw new Error(`CSS class "${options.datepickerInput}" cannot be applied to non input element`);
    return $marked;
  }
  /** The options in data-date-* attributes: `data-date-min-date` is `minDate`, `data-date-options` holds several. */
  function optionsInMarkup($, $root, options) {
    const data = ($root.is('input') || options.inline ? $root : $root.find('input')).data();
    const found = data.dateOptions instanceof Object ? $.extend(true, {}, data.dateOptions) : {};
    for (const name of Object.keys(options)) {
      const value = data[`date${name[0].toUpperCase()}${name.slice(1)}`];
      if (value !== undefined) found[name] = value;
    }
    return found;
  }
  /** The validators of the form field that a box belongs to. Fails, as on the platform, on a page without the list. */
  function validatorsOf(box) {
    const id = box.id.split('_datepicker_description')[0];
    return ['DateFormatValidator', 'RequiredFieldValidator'].map((kind) =>
      // eslint-disable-next-line no-undef -- a page without the list fails here with a ReferenceError, as on a site
      Page_Validators.find((entry) => entry.id === kind + id),
    );
  }

  /** The periods of `useCurrent`, each with a function that takes a date to its start; a part below a second stays. */
  const PERIODS = Object.fromEntries(
    ['year', 'month', 'day', 'hour', 'minute'].map((period, at) => [
      period,
      (date) => {
        const zeros = [
          ['month', 0],
          ['date', 1],
          ['hour', 0],
          ['minute', 0],
          ['second', 0],
        ];
        for (const [name, value] of zeros.slice(at)) date.set(name, value);
        return date;
      },
    ]),
  );
  const UNITS = Object.keys(PERIODS);

  /** Whether the options allow a date: the days only for the unit "day", the hours only for an hour or less. */
  function allows(options, date, unit) {
    if (!date.isValid()) return false;
    const { minDate, maxDate } = options;
    if ((minDate && date.isBefore(minDate, unit)) || (maxDate && date.isAfter(maxDate, unit))) return false;
    if (unit === 'day') return allowsDay(options, date);
    return !['hour', 'minute', 'second'].includes(unit) || allowsHour(options, date);
  }
  function allowsDay({ disabledDates, enabledDates, daysOfWeekDisabled }, date) {
    const key = date.format('YYYY-MM-DD');
    if (disabledDates?.[key] === true) return false;
    if (enabledDates && enabledDates[key] !== true) return false;
    return !(daysOfWeekDisabled || []).includes(date.day());
  }
  function allowsHour({ disabledHours, enabledHours, disabledTimeIntervals }, date) {
    const key = date.format('H');
    if (disabledHours?.[key] === true) return false;
    if (enabledHours && enabledHours[key] !== true) return false;
    return !(disabledTimeIntervals || []).some(([from, to]) => date.isBetween(from, to));
  }

  /** The value, the box and the calendar of one picker, without its public methods. */
  function createField($, root, options) {
    const $root = $(root);
    const $box = boxOf($root, options);
    if (!options.inline && !$box.is('input'))
      throw new Error('Could not initialize DateTimePicker without an input element');
    const classes = $root.hasClass('input-group');
    const marked = $root.find('.datepickerbutton');
    const $opener = marked.length ? marked : $root.find('.input-group-addon');
    const buttons = classes ? $opener : $();
    let calendar = null,
      pattern,
      formats;
    const zone = () => (moment.tz && options.timeZone ? options.timeZone : null);
    /** A date from what a page or a visitor gave. Before the first format is set, text is an ISO date. */
    const parse = (value) => {
      let date;
      if (value == null) date = moment();
      else if (moment.isDate(value) || moment.isMoment(value)) date = moment(value);
      else if (zone()) date = moment.tz(value, formats, options.useStrict, zone());
      else date = moment(value, formats, options.useStrict);
      return zone() ? date.tz(zone()) : date;
    };
    const read = (value) => {
      if (options.parseInputDate !== undefined) return options.parseInputDate(value);
      return moment.isMoment(value) ? value : parse(value);
    };
    const raise = (name, detail) => {
      if (name === 'change') {
        const { date, oldDate } = detail;
        if (date ? date.isSame(oldDate) : !oldDate) return;
      }
      if (name === 'error' && detail.oldDate) $box.parent().parent().find('.date-error').remove();
      $root.trigger({ type: `dp.${name}`, ...detail });
      // A jQuery that a page loaded later has handlers of its own.
      const later = jq();
      if (later?.fn && later.fn !== $.fn) later(root).trigger({ type: `dp.${name}`, ...detail });
    };
    const stepped = (date) => {
      const { stepping, minDate } = options;
      if (stepping === 1) return date;
      date.minutes(Math.round(date.minutes() / stepping) * stepping).seconds(0);
      while (minDate && date.isBefore(minDate)) date.add(stepping, 'minutes'); // NOSONAR: add() moves the date
      return date;
    };
    const write = (value) => {
      $box.val(value);
      $root.data('date', value);
    };
    const field = {
      root,
      $root,
      $box,
      options,
      // The platform's own date fields get the behaviour of its field script too (date-controls.mjs), once they are made.
      native: fieldsMade.has(root),
      parts: { smallest: 0 },
      current: parse(),
      empty: true,
      view: 0,
      now: () => parse(),
      parse,
      read,
      raise,
      pattern: () => pattern,
      allows: (date, unit) => allows(options, date, unit),
      draw: () => calendar?.draw(),
      calendar: () => calendar,
      /** Sets the value, or refuses a date outside the limits: the box keeps its value and dp.error is raised. */
      set(value) {
        const oldDate = field.empty ? null : field.current;
        if (!value) {
          if ($box.prop('readonly')) return;
          field.empty = true;
          write('');
          raise('change', { date: false, oldDate });
          field.draw();
          return;
        }
        const local = value.clone().locale(options.locale);
        const date = stepped(zone() ? local.tz(zone()) : local);
        if (field.allows(date)) {
          field.current = date;
          field.shown = date.clone();
          field.empty = false;
          write(date.format(pattern));
          field.draw();
          raise('change', { date: date.clone(), oldDate });
          return;
        }
        if (options.keepInvalid) raise('change', { date, oldDate });
        else $box.val(field.empty ? '' : field.current.format(pattern));
        raise('error', { date, oldDate });
      },
      /** Takes a new format: what it shows, what typed text may look like and the text of the box. */
      reshape() {
        const given = options.format || 'L LT';
        const expand = (format) =>
          format.replace(
            /\[[^[]*\]|\\?(?:LTS|LT|L{1,4}|l{1,4})/g,
            (token) => field.current.localeData().longDateFormat(token) || token,
          );
        pattern = expand(expand(given));
        formats = options.extraFormats ? [...options.extraFormats] : [];
        if (!formats.includes(given) && !formats.includes(pattern)) formats.push(pattern);
        const parts = formatParts(pattern);
        if (parts.smallest < 0) parts.smallest = field.parts.smallest;
        field.parts = parts;
        field.view = Math.max(parts.smallest, field.view);
        if (!field.empty) field.set(field.current);
      },
      close() {
        if (!calendar) return;
        // While Bootstrap moves days and clock the calendar stays.
        const moving = (node) => $(node).data('collapse')?.transitioning;
        if ([...calendar.widget.querySelectorAll('.collapse')].some(moving)) return;
        mark();
        calendar.remove();
        calendar = null;
        if (field.native) fieldClosed();
        raise('hide', { date: field.current.clone() });
        field.shown = field.current.clone();
        field.view = 0;
      },
      open() {
        if (calendar || $box.prop('disabled') || ($box.prop('readonly') && !options.ignoreReadonly)) return;
        readBox();
        const made = createCalendar(field);
        const $anchor = classes ? buttons : $root;
        const place = placeCalendar({ $, $root, $anchor, options, widget: made.widget });
        calendar = {
          ...made,
          remove() {
            $(globalThis).off('resize', place);
            $(made.widget).remove();
          },
        };
        $(globalThis).on('resize', place);
        mark();
        place();
        $(made.widget).show();
        if (field.native) fieldOpened();
        raise('show');
      },
      toggle: () => (calendar ? field.close() : field.open()),
      reopen() {
        if (!calendar) return;
        field.close();
        field.open();
      },
    };
    const mark = () => {
      if (buttons.hasClass('btn')) buttons.toggleClass('active');
    };
    /** Opening reads the box again, so a date without a time starts at midnight. */
    const readBox = () => {
      const typed = ($box.val() ?? '').trim();
      const { useCurrent, inline } = options;
      if (typed) field.set(read(typed));
      else if (field.empty && useCurrent && (inline || $box.is('input')))
        field.set(typeof useCurrent === 'string' ? PERIODS[options.useCurrent](field.now()) : field.now());
    };
    const fieldOpened = () => {
      buttons.attr('aria-expanded', 'true');
      if (!root.contains(calendar.widget)) return;
      // The field script shows the days first, whatever `viewMode` says.
      calendar.showView(0);
      const first = calendar.widget.querySelector('.prev button');
      first?.setAttribute('tabindex', '0');
      setTimeout(() => first?.focus());
    };
    const fieldClosed = () => {
      // The platform's own field reports a change with each closing and moves the focus to its button.
      $box[0].setSelectionRange(0, 0);
      if (typeof globalThis.setIsDirty === 'function') $box[0].onchange?.(new Event('change'));
      buttons.trigger('focus').attr('aria-expanded', 'false');
    };
    field.shown = field.current.clone();
    return { field, buttons };
  }

  /** The public methods of a picker: an option's method answers its value without an argument and sets it with one. */
  function createMethods($, field) {
    const { options, $box, $root } = field;
    const api = {};
    const method = (name, get, set) => {
      api[name] = (...given) => {
        if (!given.length) return get();
        set(given[0]);
        return api;
      };
    };
    /** An option that takes what `valid` allows; `after` shows the change. */
    const option = (name, valid, complaint, after) =>
      method(
        name,
        () => options[name],
        (value) => {
          if (!valid(value)) throw new TypeError(complaint);
          options[name] = value;
          after?.();
        },
      );
    /** A value in a message: a Moment date is its number there. */
    const plain = (value) => (moment.isMoment(value) ? value.valueOf() : value);
    const boolean = (value) => typeof value === 'boolean';
    const string = (value) => typeof value === 'string';
    const reshape = () => field.pattern() && field.reshape();
    for (const name of [
      'useStrict',
      'keepOpen',
      'focusOnShow',
      'inline',
      'allowInputToggle',
      'showClose',
      'keepInvalid',
    ])
      option(name, boolean, `${name}() expects a boolean parameter`);
    for (const name of ['sideBySide', 'showTodayButton', 'showClear'])
      option(name, boolean, `${name}() expects a boolean parameter`, field.reopen);
    option('ignoreReadonly', boolean, 'ignoreReadonly () expects a boolean parameter');
    option('calendarWeeks', boolean, 'calendarWeeks() expects parameter to be a boolean value', field.draw);
    option('timeZone', string, 'newZone() expects a string parameter');
    for (const name of ['dayViewHeaderFormat', 'datepickerInput'])
      option(name, string, `${name}() expects a string parameter`);
    // The platform's own words.
    option('parseInputDate', (value) => typeof value === 'function', 'parseInputDate() sholud be as function');
    option('keyBinds', () => true);
    api.format = (...given) => {
      if (!given.length) return options.format;
      const [value] = given;
      if (!string(value) && value !== false)
        throw new TypeError(`format() expects a string or boolean:false parameter ${plain(value)}`);
      options.format = value;
      reshape();
      return api;
    };
    option(
      'extraFormats',
      (value) => value === false || Array.isArray(value),
      'extraFormats() expects an array or false parameter',
      reshape,
    );
    method(
      'stepping',
      () => options.stepping,
      (value) => {
        options.stepping = Math.max(Number.parseInt(value, 10) || 1, 1);
      },
    );
    api.debug = (value) => {
      if (!boolean(value)) throw new TypeError('debug() expects a boolean parameter');
      options.debug = value;
      return api;
    };
    method(
      'collapse',
      () => options.collapse,
      (value) => {
        if (!boolean(value)) throw new TypeError('collapse() expects a boolean parameter');
        if (options.collapse === value) return;
        options.collapse = value;
        field.reopen();
      },
    );
    method(
      'useCurrent',
      () => options.useCurrent,
      (value) => {
        if (!boolean(value) && !string(value))
          throw new TypeError('useCurrent() expects a boolean or string parameter');
        if (string(value) && !UNITS.includes(value.toLowerCase()))
          throw new TypeError(`useCurrent() expects a string parameter of ${UNITS.join(', ')}`);
        options.useCurrent = value;
      },
    );
    /** An option with one of some names. */
    const oneOf = (name, allowed, after) =>
      method(
        name,
        () => options[name],
        (value) => {
          if (!string(value)) throw new TypeError(`${name}() expects a string parameter`);
          if (!allowed.includes(value))
            throw new TypeError(`${name}() parameter must be one of (${allowed.join(', ')}) value`);
          options[name] = value;
          after(value);
        },
      );
    oneOf('viewMode', VIEW_NAMES, (value) => {
      field.view = Math.max(VIEW_NAMES.indexOf(value), field.parts.smallest);
      const calendar = field.calendar();
      calendar?.showView(field.view);
      calendar?.focusHeading();
    });
    oneOf('toolbarPlacement', ['default', 'top', 'bottom'], field.reopen);
    for (const name of ['icons', 'tooltips'])
      method(
        name,
        () => ({ ...options[name] }),
        (value) => {
          if (!(value instanceof Object)) throw new TypeError(`${name}() expects parameter to be an Object`);
          $.extend(options[name], value);
          field.reopen();
        },
      );
    method(
      'widgetPositioning',
      () => ({ ...options.widgetPositioning }),
      (value) => {
        if (Object.prototype.toString.call(value) !== '[object Object]')
          throw new TypeError('widgetPositioning() expects an object variable');
        for (const [side, allowed] of [
          ['horizontal', ['left', 'right', 'auto']],
          ['vertical', ['top', 'bottom', 'auto']],
        ]) {
          if (!value[side]) continue;
          if (!string(value[side])) throw new TypeError(`widgetPositioning() ${side} variable must be a string`);
          value[side] = value[side].toLowerCase();
          if (!allowed.includes(value[side]))
            throw new TypeError(`widgetPositioning() expects ${side} parameter to be one of (${allowed.join(', ')})`);
          options.widgetPositioning[side] = value[side];
        }
        field.draw();
      },
    );
    method(
      'widgetParent',
      () => options.widgetParent,
      (value) => {
        const parent = string(value) ? $(value) : value;
        if (parent !== null && !(parent instanceof $))
          throw new TypeError('widgetParent() expects a string or a jQuery object parameter');
        options.widgetParent = parent;
        field.reopen();
      },
    );
    method(
      'locale',
      () => options.locale,
      (value) => {
        if (!moment.localeData(value))
          throw new TypeError(`locale() locale ${value} is not loaded from moment locales!`);
        options.locale = value;
        field.current.locale(value);
        field.shown.locale(value);
        reshape();
        field.reopen();
      },
    );

    /** Moves the date of a picker that takes the current one to the next day or hour that the options allow. */
    const moveToAllowed = (unit, most) => {
      if (!options.useCurrent || options.keepInvalid) return;
      let tries = 0;
      while (!field.allows(field.current, unit)) {
        field.current.add(1, unit);
        tries += 1;
        // The platform's picker throws the text alone.
        if (tries > most) throw `Tried ${most} times to find a valid date`; // NOSONAR
      }
      field.set(field.current);
    };
    const copy = (value) => (value ? { ...value } : value);
    /** An option with a list of values; `take` stores a list. */
    const list = (name, get, take) =>
      method(name, get, (value) => {
        if (!value) options[name] = false;
        else if (!Array.isArray(value)) throw new TypeError(`${name}() expects an array parameter`);
        else take(value);
        field.draw();
      });
    const keyed = (keys) => (keys.length ? Object.fromEntries(keys.map((key) => [key, true])) : false);
    const days = (values) =>
      keyed(
        values
          .map((value) => field.read(value))
          .filter((date) => date.isValid())
          .map((date) => date.format('YYYY-MM-DD')),
      );
    for (const [name, other] of [
      ['disabledDates', 'enabledDates'],
      ['enabledDates', 'disabledDates'],
    ])
      list(
        name,
        () => copy(options[name]),
        (value) => {
          options[name] = days(value);
          options[other] = false;
        },
      );
    for (const [name, other] of [
      ['disabledHours', 'enabledHours'],
      ['enabledHours', 'disabledHours'],
    ])
      list(
        name,
        () => copy(options[name]),
        (value) => {
          options[name] = keyed(value);
          options[other] = false;
          moveToAllowed('hour', 24);
        },
      );
    list(
      'disabledTimeIntervals',
      () => copy(options.disabledTimeIntervals),
      (value) => {
        options.disabledTimeIntervals = value;
      },
    );
    api.daysOfWeekDisabled = (...given) => {
      // Reading the days also takes them away, and fails without any, as in the platform's picker.
      if (!given.length) return options.daysOfWeekDisabled.splice(0);
      const [value] = given;
      if (value === false) options.daysOfWeekDisabled = false;
      else if (!Array.isArray(value)) throw new TypeError('daysOfWeekDisabled() expects an array parameter');
      else {
        const numbers = value.map((day) => Number.parseInt(day, 10)).filter((day) => day >= 0 && day <= 6);
        options.daysOfWeekDisabled = [...new Set(numbers)].sort((one, two) => one - two);
        moveToAllowed('day', 31);
      }
      field.draw();
      return api;
    };

    const setLimit = (name, given) => {
      const value = given === 'now' || given === 'moment' ? field.now() : given;
      const date = field.read(value);
      if (!date.isValid()) throw new TypeError(`${name}() Could not parse date parameter: ${plain(value)}`);
      const min = name === 'minDate';
      const beyond = (limited, end) => (min ? limited.isBefore(end) : limited.isAfter(end));
      const other = min ? 'maxDate' : 'minDate';
      // The other limit must lie on its own side. While the picker is made it can still be text.
      if (options[other] && (min ? date.isAfter(options[other]) : date.isBefore(options[other])))
        throw new TypeError(
          `${name}() date parameter is ${min ? 'after' : 'before'} options.${other}: ${date.format(field.pattern())}`,
        );
      options[name] = date;
      // A picker that takes the current date moves a value beyond the new limit, or the date of an empty box, to it.
      if (options.useCurrent && !options.keepInvalid && beyond(field.current, value)) field.set(date);
      // The month shown moves inside the limit, and its time with it: a step past the first, before the last.
      if (beyond(field.shown, date))
        field.shown = date.clone().add(min ? options.stepping : -options.stepping, 'minute');
    };
    for (const name of ['minDate', 'maxDate'])
      method(
        name,
        () => (options[name] ? options[name].clone() : options[name]),
        (value) => {
          if (value === false) options[name] = false;
          else setLimit(name, value);
          field.draw();
        },
      );
    method(
      'defaultDate',
      () => (options.defaultDate ? options.defaultDate.clone() : options.defaultDate),
      (value) => {
        if (!value) {
          options.defaultDate = false;
          return;
        }
        let given = value;
        if (value === 'now' || value === 'moment') given = field.now();
        else if (string(value)) given = field.parse(value);
        const date = field.read(given);
        if (!date.isValid()) throw new TypeError(`defaultDate() Could not parse date parameter: ${plain(given)}`);
        if (!field.allows(date))
          throw new TypeError('defaultDate() date passed is invalid according to component setup validations');
        options.defaultDate = date;
        if (options.inline || $box.val().trim() === '') field.set(date);
      },
    );
    const isDate = (value) => string(value) || moment.isMoment(value) || value instanceof Date;
    method(
      'viewDate',
      () => field.shown.clone(),
      (value) => {
        if (!value) {
          field.shown = field.current.clone();
          return;
        }
        if (!isDate(value)) throw new TypeError('viewDate() parameter must be one of [string, moment or Date]');
        field.shown = field.read(value);
        field.raise('update', { change: undefined, viewDate: field.shown.clone() });
      },
    );
    method(
      'date',
      () => (field.empty ? null : field.current.clone()),
      (value) => {
        if (value !== null && !isDate(value))
          throw new TypeError('date() parameter must be one of [null, string, moment or Date]');
        field.set(value === null ? null : field.read(value));
      },
    );
    method(
      'options',
      () => $.extend(true, {}, options),
      (value) => {
        if (!(value instanceof Object)) throw new TypeError('options() options parameter should be an object');
        $.extend(true, options, value);
        // The platform applies every option again, also those that the page did not give.
        for (const name of Object.keys(options)) {
          if (api[name] === undefined) throw new TypeError(`option ${name} is not recognized!`);
          api[name](options[name]);
        }
      },
    );
    const buttonState = (disabled) => {
      const $button = field.buttons;
      if ($button.hasClass('btn')) $button.toggleClass('disabled', disabled);
      $box.prop('disabled', disabled);
    };
    const chained = (act) => () => {
      act();
      return api;
    };
    return Object.assign(api, {
      getMoment: (value) => field.parse(value),
      show: chained(() => field.open()),
      hide: chained(() => field.close()),
      toggle: chained(() => field.toggle()),
      clear: chained(() => field.set(null)),
      enable: chained(() => buttonState(false)),
      disable() {
        field.close();
        buttonState(true);
        return api;
      },
      destroy() {
        field.close();
        field.unbind();
        $root.removeData('DateTimePicker');
        $root.removeData('date');
        instances.delete(field.root);
      },
    });
  }

  /** Listens to the box and the button; answers how to stop. */
  function bindField($, field, api) {
    const { options, $box, buttons, root } = field;
    const isBox = field.$root.is('input');
    const held = new Set();
    const bound = [];
    const on = (target, name, handler) => {
      $(target).on(name, handler);
      bound.push(() => $(target).off(name, handler));
    };
    const widget = () => (field.calendar() ? $(field.calendar().widget) : false);
    const change = (event) => {
      const typed = $(event.target).val().trim();
      const date = typed ? field.read(typed) : null;
      const fieldName = event.target.id.split('_datepicker_description')[0];
      if (!globalThis.Page_Validators?.some?.((entry) => entry?.id === `DateFormatValidator${fieldName}`))
        console.warn(
          `The typed date waits until the calendar opens, and the error that follows stops the page's other change handlers, as on a site: no DateFormatValidator for ${event.target.id || 'the box'}.`,
        );
      const [dateFormat, required] = validatorsOf(event.target);
      const shown = () => event.target.value.trim();
      dateFormat.evaluationfunction = () => !shown() || field.read(shown()).isValid();
      dateFormat.errormessage = dateFormat.errormessage.replace('{1}', () =>
        moment(new Date()).format(event.target.placeholder),
      );
      if (required) required.evaluationfunction = () => shown() !== '';
      if (!date) field.empty = false;
      // From the first typed date on, a refused one stays in the box.
      options.keepInvalid = true;
      field.set(date);
      event.stopImmediatePropagation();
      return false;
    };
    const consume = (event) => {
      event.stopPropagation();
      event.preventDefault();
    };
    const keydown = (event) => {
      held.add(event.which);
      const name = KEYS[event.which];
      const others = new Set([...held].filter((code) => code !== event.which).map((code) => KEYS[code]));
      const keys = Object.keys(options.keyBinds ?? {}).find((binding) => {
        const words = binding.split(' ');
        return (
          typeof options.keyBinds[binding] === 'function' &&
          words.length === held.size &&
          words.at(-1) === name &&
          words.slice(0, -1).every((word) => others.has(word))
        );
      });
      if (!keys) return;
      options.keyBinds[keys].call(api, widget());
      consume(event);
    };
    // The platform's field script asks for a binding by its name.
    const customKeydown = (event) => {
      options.keyBinds[event.which].call(api, widget());
      consume(event);
    };
    const keyup = (event) => {
      held.delete(event.which);
      consume(event);
    };
    const focus = () => field.open();
    const toggle = () => field.toggle();
    // As in the platform's picker, a page's own `off('change')` takes these away too.
    for (const [name, handler] of Object.entries({ change, keydown, customKeydown, keyup })) on($box, name, handler);
    if (!options.debug) $box.on('blur', () => field.close());
    if (options.allowInputToggle) $box.on('focus', focus);
    if (isBox) on($box, 'focus', focus);
    else {
      on(buttons, 'click', toggle);
      on(buttons, 'mousedown', false);
    }
    if (root.__simDateTarget && buttons.length) {
      // These belong to the platform's field script: they outlive `destroy()`, and then Enter and Escape find no picker.
      fieldKeys.get(root)?.();
      const ofField = [];
      fieldKeys.set(root, () => ofField.forEach((stop) => stop()));
      bindFieldKeys({
        root,
        opener: buttons[0],
        on(target, name, handler) {
          $(target).on(name, handler);
          ofField.push(() => $(target).off(name, handler));
        },
        press: (name) => $box.trigger($.Event('customKeydown', { which: name })),
        release: (which) => $box.trigger($.Event('keyup', { which })),
        show: () => field.$root.data('DateTimePicker').show(),
        hide: () => field.$root.data('DateTimePicker').hide(),
        // The field script does not find a calendar that `widgetParent` puts elsewhere.
        calendar: () => (root.contains(field.calendar()?.widget ?? null) ? field.calendar() : null),
      });
    }
    return () => {
      for (const stop of bound) stop();
      // The platform takes every focus handler off the box here, or leaves its own when `allowInputToggle` is set.
      if (!options.allowInputToggle) $box.off('focus');
    };
  }

  function createPicker($, root, options) {
    const { field, buttons } = createField($, root, options);
    field.buttons = buttons;
    const api = createMethods($, field);
    const { $box, $root } = field;
    $.extend(true, options, optionsInMarkup($, $root, options));
    api.options(options);
    field.reshape();
    field.unbind = bindField($, field, api);
    if ($box.prop('disabled')) api.disable();
    if ($box.is('input') && $box.val().trim()) field.set(field.read($box.val().trim()));
    else if (options.defaultDate && $box.attr('placeholder') === undefined) field.set(options.defaultDate);
    if (options.inline) field.open();
    if (root.__simDateTarget) {
      fieldsMade.add(root);
      field.native = true;
    }
    return api;
  }

  /** The picker of an element. One that another copy of jQuery made counts too. */
  const pickerOf = ($, node) => {
    const own = $(node).data('DateTimePicker');
    const known = instances.get(node);
    return own || (known && known.fn !== $.fn ? known.api : undefined);
  };
  const RETURNS_ELEMENTS = new Set(['destroy', 'hide', 'show', 'toggle']);
  const plugin = function (argument, ...args) {
    const $ = this.constructor;
    const given = argument || {};
    if (typeof given === 'object')
      // As on a site, a call on an element that has a picker changes nothing: its options() or its setters do.
      return this.each(function () {
        if (pickerOf($, this)) return;
        const api = createPicker($, this, $.extend(true, {}, plugin.defaults, given));
        $(this).data('DateTimePicker', api);
        instances.set(this, { api, fn: $.fn });
      });
    if (typeof given !== 'string') throw new TypeError(`Invalid arguments for DateTimePicker: ${given}`);
    let result,
      itself = true;
    this.each(function () {
      const api = pickerOf($, this);
      if (!api)
        throw new Error(
          `bootstrap-datetimepicker("${given}") method was called on an element that is not using DateTimePicker`,
        );
      result = api[given](...args);
      itself = result === api;
    });
    return itself || RETURNS_ELEMENTS.has(given) ? this : result;
  };
  plugin.defaults = defaultOptions();
  plugin.__ppSimCompat = true;
  const attach = ($) => {
    if (typeof $?.fn?.jquery === 'string' && !$.fn.datetimepicker) $.fn.datetimepicker = plugin;
  };
  compat.dateTimePicker = attach;
  attach(globalThis.jQuery);
  watchJQuery(compat, attach);
  globalThis.__portalSimulation ||= {};
  globalThis.__portalSimulation.compatibility ||= {};
  globalThis.__portalSimulation.compatibility.datePickerMode = 'calendar-compatibility';
  console.info('Local date picker compatibility adapter active.');
  /** Re-attach this adapter whenever a later script replaces window.jQuery. */
  // BEGIN generated jQuery watcher
  function watchJQuery(registry, attach) {
    let watchers = registry.jqueryWatchers;
    if (!watchers) {
      watchers = new Set();
      registry.jqueryWatchers = watchers;
    }
    watchers.add(attach);
    if (registry.jqueryWatched) return;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'jQuery');
    if (descriptor && (descriptor.get || descriptor.set || descriptor.configurable === false)) return;
    let current = globalThis.jQuery;
    try {
      Object.defineProperty(globalThis, 'jQuery', {
        configurable: true,
        enumerable: true,
        get: () => current,
        set: (value) => {
          current = value;
          for (const watcher of registry.jqueryWatchers) {
            try {
              watcher(value);
            } catch (error) {
              console.error(error);
            }
          }
        },
      });
      registry.jqueryWatched = true;
    } catch {
      // A non-configurable global stays a plain property; repeated includes still re-attach.
    }
  }
  // END generated jQuery watcher
})();
