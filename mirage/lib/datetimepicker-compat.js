/* Local-only date picker adapter. This provides the small jQuery API surface
 * used by exported source while editing dates with the browser's native UI. */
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
  const trigger = (root, name, detail) => {
    // Native bindings survive later source includes replacing window.jQuery.
    if (name === 'change' && root.__simDateTarget) root.dispatchEvent(new CustomEvent('sim:datechange', { detail }));
    jq()(root).trigger(jq().Event(`dp.${name}`, detail));
  };
  const parse = (value, format) => {
    if (moment.isMoment(value)) return value.clone();
    if (value instanceof Date) return moment(value);
    if (typeof value === 'string')
      return moment(value, [format, 'YYYY-MM-DD', 'YYYY-MM-DDTHH:mm:ss', 'YYYY-MM-DDTHH:mm'], true);
    return moment(value);
  };
  function install(root, options) {
    const display = root.matches('input') ? root : root.querySelector('input:not([type="hidden"])'),
      logicalId = display?.id?.replace(/_datepicker_description$/, ''),
      linked = logicalId && document.getElementById(logicalId),
      canonical = linked && linked !== display ? linked : display,
      nativeBinding = Boolean(root.__simDateTarget),
      chooser = document.createElement('input');
    if (!display) return;
    let format = options.format || display.dataset.dateFormat || 'DD/MM/YYYY',
      hasTime = /[Hhms]/.test(format);
    chooser.type = hasTime ? 'datetime-local' : 'date';
    chooser.className = 'paqvilo-mirage-date-chooser';
    // Local-only controls are marked so parity comparisons can tell them from platform markup.
    chooser.dataset.paqviloLocal = '';
    chooser.setAttribute('aria-label', display.getAttribute('aria-label') || 'Choose date');
    chooser.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;left:0;bottom:0';
    // The platform's picker group holds only the box and the calendar button until it opens:
    // the native chooser joins the DOM while a choice is pending, the action buttons only
    // while a source script shows one (DOM parity with the live group).
    const detachChooser = () => {
      if (chooser.isConnected) chooser.remove();
    };
    chooser.addEventListener('blur', detachChooser);
    const buttons = document.createElement('span');
    buttons.className = 'paqvilo-mirage-date-actions';
    buttons.dataset.paqviloLocal = '';
    buttons.setAttribute('role', 'group');
    buttons.setAttribute('aria-label', 'Date actions');
    const makeButton = (label, action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-default paqvilo-mirage-date-action';
      button.textContent = label;
      button.setAttribute('aria-label', label);
      button.hidden = true;
      button.addEventListener('click', action);
      buttons.append(button);
      return button;
    };
    const todayButton = makeButton('Today', () => setDate(moment(), true)),
      clearButton = makeButton('Clear date', () => setDate(null, true)),
      syncButtons = () => {
        if (todayButton.hidden && clearButton.hidden) buttons.remove();
        else if (!buttons.isConnected) root.append(buttons);
      };
    let lastGoodValue = '',
      chooserChange;
    const parseCurrent = () =>
        canonical !== display && canonical.value
          ? moment(canonical.value, moment.ISO_8601, true)
          : parse(display.value, format),
      isoValue = (value) => value.format(hasTime ? 'YYYY-MM-DDTHH:mm' : 'YYYY-MM-DD'),
      notify = (oldDate, date, typed = false) => {
        const current = date === undefined ? parseCurrent() : date;
        trigger(root, 'update', { date: current?.isValid() ? current : null });
        trigger(root, 'change', {
          date: current?.isValid() ? current : null,
          oldDate: oldDate?.isValid?.() ? oldDate : null,
          typed,
        });
      },
      // userInput: only the user's own choice dispatches the visible box's DOM change (the
      // plugin's date()/clear() fire dp.* events without touching the box's change handlers).
      announceChange = (oldDate, next, userInput) => {
        // A separate hidden field learns the value through its change event; a box that is its
        // own field gets none from a programmatic set (native date() raises only dp.change).
        if (!nativeBinding && (userInput || canonical !== display))
          canonical.dispatchEvent(new Event('change', { bubbles: true }));
        if (userInput && canonical !== display) {
          chooserChange = new Event('change', { bubbles: true });
          display.dispatchEvent(chooserChange);
        }
        notify(oldDate, next);
      },
      setDate = (value, announce = false, userInput = announce) => {
        const oldDate = parseCurrent(),
          next = value == null ? null : parse(value, format);
        if (next && !next.isValid()) return;
        const formatted = next ? next.format(format) : '';
        if (canonical !== display && !nativeBinding) canonical.value = next ? isoValue(next) : '';
        display.value = formatted;
        if (nativeBinding) lastGoodValue = formatted;
        chooser.value = next ? isoValue(next) : '';
        if (announce) announceChange(oldDate, next, userInput);
      },
      show = () => {
        trigger(root, 'show', { date: parseCurrent() });
        if (!chooser.isConnected) root.append(chooser);
        try {
          if (typeof chooser.showPicker === 'function') chooser.showPicker();
          else chooser.focus();
        } catch {
          chooser.focus();
        }
      };
    chooser.addEventListener('change', () => {
      const chooserFormat = hasTime ? 'YYYY-MM-DDTHH:mm' : 'YYYY-MM-DD';
      setDate(chooser.value ? moment(chooser.value, chooserFormat, true) : null, true);
      detachChooser();
    });
    const handleDisplayChange = (event) => {
      // The chooser has already committed the value and will send its own dp.change.
      if (event === chooserChange) return;
      const value = parse(display.value, format);
      if (value?.isValid()) return handleValidDisplayValue(value);
      if (nativeBinding) restoreInvalidNativeValue();
    };
    const handleValidDisplayValue = (value) => {
      if (nativeBinding) lastGoodValue = display.value;
      const oldDate = parseCurrent();
      if (canonical !== display && !nativeBinding) canonical.value = isoValue(value);
      chooser.value = isoValue(value);
      notify(oldDate, value, true);
    };
    const restoreInvalidNativeValue = () => {
      const previous = parseCurrent();
      if (!display.value.trim()) lastGoodValue = '';
      const restored = lastGoodValue ? parse(lastGoodValue, format) : null;
      display.value = restored?.isValid() ? lastGoodValue : '';
      chooser.value = restored?.isValid() ? isoValue(restored) : '';
      notify(previous, restored?.isValid() ? restored : null, true);
    };
    display.addEventListener('change', handleDisplayChange);
    root.addEventListener('click', (event) => {
      if (event.target.closest('.input-group-addon,[data-date-icon],.customCalender')) {
        event.preventDefault();
        show();
      }
    });
    const initial = parseCurrent();
    if (initial?.isValid()) chooser.value = isoValue(initial);
    const api = {
      format(value) {
        if (!arguments.length) return format;
        if (typeof value !== 'string' || !value) throw new TypeError('Expected a date format string.');
        if (format === value) return api;
        const current = parseCurrent();
        const minimum = api.minDate();
        if (display.placeholder === format) display.placeholder = value;
        format = value;
        display.dataset.dateFormat = format;
        hasTime = /[Hhms]/.test(format);
        chooser.type = hasTime ? 'datetime-local' : 'date';
        if (minimum) api.minDate(minimum);
        if (current.isValid()) setDate(current);
        return api;
      },
      options(value) {
        if (!arguments.length)
          return {
            ...options,
            format,
            minDate: api.minDate(),
            showTodayButton: api.showTodayButton(),
            showClear: api.showClear(),
          };
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new TypeError('Expected picker options.');
        for (const key of ['format', 'minDate', 'showTodayButton', 'showClear'])
          if (Object.hasOwn(value, key)) api[key](value[key]);
        options = { ...options, ...value };
        return api;
      },
      date(value) {
        if (!arguments.length) {
          const current = parseCurrent();
          return current?.isValid() ? current : null;
        }
        setDate(value, true, false);
        return api;
      },
      getMoment() {
        return api.date() || moment();
      },
      minDate(value) {
        if (!arguments.length) return chooser.min ? moment(chooser.min) : false;
        if (value === false || value == null) {
          chooser.min = '';
          return api;
        }
        const date = parse(value, format);
        if (date?.isValid()) chooser.min = isoValue(date);
        return api;
      },
      /* NOSONAR: mixed return values are part of the contract */ showTodayButton(value) {
        if (!arguments.length) return !todayButton.hidden;
        todayButton.hidden = !value;
        syncButtons();
        return api;
      },
      /* NOSONAR: mixed return values are part of the contract */ showClear(value) {
        if (!arguments.length) return !clearButton.hidden;
        clearButton.hidden = !value;
        syncButtons();
        return api;
      },
      show,
      hide() {
        chooser.blur();
        detachChooser();
        return api;
      },
      clear() {
        setDate(null, true, false);
        return api;
      },
      enable() {
        display.disabled = false;
        chooser.disabled = false;
        return api;
      },
      disable() {
        display.disabled = true;
        chooser.disabled = true;
        return api;
      },
      destroy() {
        chooser.remove();
        buttons.remove();
        instances.delete(root);
        return api;
      },
    };
    api.options(options);
    instances.set(root, api);
    jq()(root).data('DateTimePicker', api);
  }
  const plugin = function (argument, ...args) {
    if (typeof argument === 'string') {
      this.map(function () {
        const api = instances.get(this);
        if (!api || typeof api[argument] !== 'function')
          throw new Error(`Unsupported local DateTimePicker method: ${argument}`);
        return api[argument](...args);
      });
      return this;
    }
    const options = argument && typeof argument === 'object' ? argument : {};
    return this.each(function () {
      if (instances.has(this)) instances.get(this).options(options);
      else install(this, options);
    });
  };
  plugin.__ppSimCompat = true;
  const attach = ($) => {
    if (typeof $?.fn?.jquery === 'string' && !$.fn.datetimepicker) $.fn.datetimepicker = plugin;
  };
  compat.dateTimePicker = attach;
  attach(globalThis.jQuery);
  watchJQuery(compat, attach);
  globalThis.__portalSimulation ||= {};
  globalThis.__portalSimulation.compatibility ||= {};
  globalThis.__portalSimulation.compatibility.datePickerMode = 'native-compatibility';
  console.info('Local date picker compatibility adapter active; browser-native controls are used.');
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
