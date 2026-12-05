/* Local Bootstrap 3-compatible interaction adapters for source-only portals.
 * These implement common controls as accessible DOM behavior, not Bootstrap's
 * full visual/theme system. jQuery plugin calls follow Bootstrap 3.4.1 (the platform's
 * BootstrapV3 bundle): a call without a command applies the plugin's default options
 * (a modal shows, a new collapse toggles; dropdowns, tabs, tooltips, popovers and alerts
 * only initialise). The data API accepts Bootstrap 3 data-* and Bootstrap 5 data-bs-*. */
(() => {
  // One adapter per document: a repeated include only re-attaches the plugins to
  // the current jQuery; the delegated click handler is bound once.
  const compat = (globalThis.__ppSimCompat ||= {});
  if (compat.bootstrapPlugins) {
    compat.bootstrapPlugins(globalThis.jQuery);
    return;
  }
  if (!globalThis.jQuery) {
    console.error('Local Bootstrap compatibility requires jQuery.');
    return;
  }
  const data = new WeakMap();
  // Per-element plugin state, as Bootstrap's $(element).data("bs.<plugin>") instances.
  const instances = new WeakMap();
  const instance = (element, name) => instances.get(element)?.[name];
  // The plugins this adapter installed, per jQuery copy: its data API keeps calling them after a later script
  // replaces $.fn.<plugin>, as Bootstrap 3.4.1 data API handlers call their own closure-captured Plugin.
  const ownPlugins = new WeakMap();
  const create = (element, name, value, $ = globalThis.jQuery) => {
    let all = instances.get(element);
    if (!all) {
      all = {};
      instances.set(element, all);
    }
    const Constructor = (ownPlugins.get($)?.[name] ?? $.fn[name])?.Constructor;
    if (Constructor) Object.setPrototypeOf(value, Constructor.prototype);
    value.$element = $(element);
    $(element).data('bs.' + name, value);
    all[name] = value;
    return value;
  };
  const event = (element, name, properties, $ = globalThis.jQuery) => {
    const value = $.Event(name, properties);
    $(element).trigger(value);
    return value;
  };
  // Options from data-* (Bootstrap 3) or data-bs-* (Bootstrap 5) attributes, converted as jQuery .data() does.
  const dataOptions = (element, names, $ = globalThis.jQuery) => {
    const values = $(element).data();
    const result = {};
    for (const name of names) {
      const value = values[name] ?? values['bs' + name[0].toUpperCase() + name.slice(1)];
      if (value !== undefined) result[name] = value;
    }
    return result;
  };
  function fragmentSelector(href) {
    const hash = href.lastIndexOf('#', href.length - 2);
    if (hash < 0 || hash >= href.length - 1) return href;
    for (let i = hash + 1; i < href.length; i++) if (/\s/.test(href[i])) return href;
    let start = hash;
    while (start > 0 && !/[\r\n\u2028\u2029]/.test(href[start - 1])) start--;
    return href.slice(0, start) + href.slice(hash);
  }
  // A trigger's targets: data-target/data-bs-target, else the #fragment of href.
  const targetsOf = (trigger) => {
    let selector = trigger.getAttribute('data-target') || trigger.getAttribute('data-bs-target'); // NOSONAR: actual attributes exclude inherited dataset values
    if (!selector) {
      const href = trigger.getAttribute('href');
      selector = href == null ? undefined : fragmentSelector(href);
    }
    return selectTargets(selector);
  };
  function selectTargets(selector) {
    if (!selector || selector === '#') return [];
    try {
      return [...document.querySelectorAll(selector)];
    } catch {
      return [];
    }
  }
  function bootstrap5DismissTarget(trigger) {
    const { dataset } = trigger;
    let selector = dataset && Object.hasOwn(dataset, 'bsTarget') ? dataset.bsTarget : undefined;
    if (!selector || selector === '#') {
      const href = trigger.getAttribute('href');
      selector = href?.includes('#') || href?.startsWith('.') ? fragmentSelector(href) : null;
    }
    return selectTargets(selector)[0] ?? trigger.closest('.modal');
  }
  const dropdownMenu = (toggle) =>
    [...(toggle.parentElement?.children ?? [])].find((element) => element.classList.contains('dropdown-menu'));
  const setShown = (element, shown) => {
    // Bootstrap 5 markup (data-bs-*) carries "show" only, no hidden attribute and no aria-hidden while shown.
    const bs5 = element.hasAttribute('data-bs-backdrop') || element.hasAttribute('data-bs-toggle'); // NOSONAR: actual attributes exclude inherited dataset values
    if (!bs5) element.hidden = !shown;
    element.classList.toggle('in', shown && !bs5);
    element.classList.toggle('show', shown);
    if (shown && bs5) element.removeAttribute('aria-hidden');
    else element.setAttribute('aria-hidden', String(!shown));
  };
  const hideHint = (element, state) => {
    state.tip?.remove();
    state.tip = null;
    element.removeAttribute('aria-describedby');
  };
  function positionHint(element, kind, state, tip, $) {
    if (kind === 'popover') {
      const Constructor = $.fn.popover?.Constructor;
      const instance = Object.create(Constructor?.prototype ?? Object.prototype);
      instance.$element = $(element);
      instance.$tip = $(tip);
      instance.tip = function () {
        return this.$tip;
      };
      instance.arrow = function () {
        return this.$tip.find('.arrow');
      };
      const position = instance.getPosition(instance.$element);
      const placement = state.options?.placement ?? 'bottom';
      const vertical = placement === 'bottom' || placement === 'top' || placement === 'auto';
      const tipHeight = tip.offsetHeight,
        tipWidth = tip.offsetWidth;
      tip.style.left = `${Math.max(0, position.left + (vertical ? (position.width - tipWidth) / 2 : position.width + 4))}px`;
      const topInset = vertical ? position.height + 4 : (position.height - tipHeight) / 2;
      tip.style.top = `${Math.max(0, placement === 'top' ? position.top - tipHeight - 4 : position.top + topInset)}px`;
      instance.replaceArrow(
        vertical ? (tipWidth - position.width) / 2 : (tipHeight - position.height) / 2,
        vertical ? tipWidth : tipHeight,
        vertical,
      );
      state.instance = instance;
    } else {
      const rect = element.getBoundingClientRect();
      tip.style.left = `${Math.max(0, rect.left + scrollX)}px`;
      tip.style.top = `${rect.bottom + scrollY + 4}px`;
    }
  }
  function showHint(element, kind, state, $) {
    if (state.tip?.isConnected) return;
    const tip = document.createElement('div');
    tip.className = kind === 'popover' ? 'popover paqvilo-mirage-popover' : 'tooltip paqvilo-mirage-tooltip';
    tip.setAttribute('role', kind === 'popover' ? 'dialog' : 'tooltip');
    tip.id = `paqvilo-mirage-${kind}-${Math.random().toString(36).slice(2)}`; // NOSONAR: pseudo-random value for simulation, not a secret
    if (kind === 'popover') {
      const arrow = document.createElement('div');
      arrow.className = 'arrow';
      tip.append(arrow);
    }
    const value = (key) => {
      const result = state.options?.[key] ?? element.getAttribute(key === 'content' ? 'data-content' : 'title') ?? '';
      return typeof result === 'function' ? result.call(element) : result;
    };
    const title = value('title'),
      content = value('content');
    if (kind === 'popover' && title) {
      const heading = document.createElement('h3');
      heading.className = 'popover-title';
      heading.textContent = String(title);
      tip.append(heading);
    }
    if (content || kind === 'tooltip') {
      const body = document.createElement('div');
      body.className = kind === 'popover' ? 'popover-content' : 'tooltip-inner';
      if (kind === 'popover' && state.options?.html) body.innerHTML = String(content);
      else body.textContent = String(content || title);
      tip.append(body);
    }
    (state.options?.container === 'body' ? document.body : (element.parentElement ?? document.body)).append(tip);
    tip.style.cssText =
      'position:absolute;z-index:1080;max-width:24rem;padding:.5rem;background:#fff;border:1px solid #777;border-radius:.25rem;box-shadow:0 2px 6px #0003';
    element.setAttribute('aria-describedby', tip.id);
    state.tip = tip;
    data.set(element, state);
    positionHint(element, kind, state, tip, $);
  }
  function bindHint(element, kind, state, options, show, hide) {
    if (state.bound) return;
    state.bound = true;
    state.options = options;
    data.set(element, state);
    const trigger = options.trigger ?? (kind === 'tooltip' ? 'hover focus' : 'click');
    if (trigger.includes('hover')) {
      element.addEventListener('mouseenter', show);
      element.addEventListener('mouseleave', hide);
    }
    if (trigger.includes('focus')) {
      element.addEventListener('focus', show);
      element.addEventListener('blur', hide);
    }
    if (trigger.includes('click')) element.addEventListener('click', () => (state.tip?.isConnected ? hide() : show()));
    if (trigger === 'manual') element.setAttribute('aria-haspopup', kind === 'popover' ? 'dialog' : 'true');
  }
  function hint(element, kind, options = {}) {
    const $ = globalThis.jQuery;
    const state = data.get(element) ?? {};
    const command = typeof options === 'string' ? options : null;
    const hide = () => hideHint(element, state);
    const show = () => showHint(element, kind, state, $);
    if (command === 'hide' || command === 'destroy' || command === 'dispose') hide();
    else if (command === 'show') show();
    else if (command === 'toggle') state.tip?.isConnected ? hide() : show();
    else if (!command) bindHint(element, kind, state, options, show, hide);
  }
  const MODAL_DEFAULTS = { backdrop: true, keyboard: true, show: true };
  const MODAL_DISMISS_V3 = '[data-dismiss="modal"]';
  const modal = {
    show(element, relatedTarget) {
      const state = instance(element, 'modal');
      const $ = state.$element.constructor;
      if (event(element, 'show.bs.modal', { relatedTarget }, $).isDefaultPrevented() || state.shown) return;
      state.shown = true;
      // Shown again during its fade-out: the pending hidden announcement is dropped and the modal stays shown.
      clearTimeout(state.hiddenTimer);
      const bs5 = element.hasAttribute('data-bs-backdrop') || element.hasAttribute('data-bs-toggle'); // NOSONAR: actual attributes exclude inherited dataset values
      // Bootstrap 5 hides the page scrollbar and pads the body by its width (overflow: hidden; padding-right: 15px).
      const scrollbar = window.innerWidth - document.documentElement.clientWidth;
      if (bs5 && !document.body.classList.contains('modal-open')) {
        document.body.style.overflow = 'hidden';
        if (scrollbar > 0) document.body.style.paddingRight = scrollbar + 'px';
      }
      document.body.classList.add('modal-open');
      if (state.options.backdrop) {
        state.backdrop = document.createElement('div');
        // Bootstrap 5 backdrops carry "fade show" only.
        state.backdrop.className = bs5 ? 'modal-backdrop fade show' : 'modal-backdrop fade in show';
        document.body.append(state.backdrop);
      }
      setShown(element, true);
      element.style.display = 'block';
      element.scrollTop = 0;
      element.setAttribute('role', 'dialog');
      element.setAttribute('aria-modal', 'true');
      // A click beside the dialog hides it unless the backdrop is static; Escape hides it when keyboard is on.
      state.click = (click) => {
        if (click.target === element && state.options.backdrop === true) modal.hide(element);
      };
      state.keydown = (key) => {
        if (key.key === 'Escape' && state.options.keyboard) modal.hide(element);
      };
      // Bootstrap 3 delegates dismiss on the shown modal, including through nested dialog markup.
      state.dismiss = (click) => {
        click.preventDefault();
        if (typeof state.hide === 'function') state.hide();
        else modal.hide(element);
      };
      state.$element.on('click.dismiss.bs.modal', MODAL_DISMISS_V3, state.dismiss);
      element.addEventListener('click', state.click);
      element.addEventListener('keydown', state.keydown);
      element.focus?.();
      // A fading modal announces shown after its transition (Bootstrap emulates 300 ms), so a handler bound
      // right after the show call still receives it; a modal without .fade announces it at once.
      if (!element.classList.contains('fade')) return void event(element, 'shown.bs.modal', { relatedTarget }, $);
      clearTimeout(state.shownTimer);
      state.shownTimer = setTimeout(() => {
        if (state.shown) event(element, 'shown.bs.modal', { relatedTarget }, $);
      }, 300);
    },
    hide(element) {
      const state = instance(element, 'modal');
      if (!state) return;
      const $ = state.$element.constructor;
      if (event(element, 'hide.bs.modal', undefined, $).isDefaultPrevented() || !state.shown) return;
      state.shown = false;
      setShown(element, false);
      element.style.display = 'none';
      element.removeAttribute('aria-modal');
      // Bootstrap 5 drops the dialog role it set on show.
      if (element.hasAttribute('data-bs-backdrop')) element.removeAttribute('role'); // NOSONAR: actual attributes exclude inherited dataset values
      element.removeEventListener('click', state.click);
      element.removeEventListener('keydown', state.keydown);
      state.$element.off('click.dismiss.bs.modal', MODAL_DISMISS_V3, state.dismiss);
      state.backdrop?.remove();
      state.backdrop = null;
      if (!document.querySelector('.modal.in, .modal.show')) {
        document.body.classList.remove('modal-open');
        document.body.style.removeProperty('overflow');
        document.body.style.removeProperty('padding-right');
        if (!document.body.getAttribute('style')) document.body.removeAttribute('style');
      }
      // As shown above: a fading modal announces hidden after its transition (Bootstrap 3.4.1 hideModal runs from
      // bsTransitionEnd), so code right after the hide call still sees the state a hidden handler resets; a modal
      // without .fade announces it at once. The local adapter removes the dialog, backdrop and modal-open at once.
      if (!element.classList.contains('fade')) return void event(element, 'hidden.bs.modal', undefined, $);
      clearTimeout(state.hiddenTimer);
      state.hiddenTimer = setTimeout(() => {
        if (!state.shown) event(element, 'hidden.bs.modal', undefined, $);
      }, 300);
    },
    toggle(element, relatedTarget) {
      if (instance(element, 'modal')?.shown) modal.hide(element);
      else modal.show(element, relatedTarget);
    },
    handleUpdate() {},
  };
  const collapseOpen = (element) => element.classList.contains('in') || element.classList.contains('show');
  const collapseTriggers = (element) =>
    [...document.querySelectorAll('[data-toggle="collapse"],[data-bs-toggle="collapse"]')].filter((trigger) =>
      targetsOf(trigger).includes(element),
    );
  const collapse = {
    show(element) {
      if (!collapseOpen(element)) collapse.set(element, true);
    },
    hide(element) {
      if (collapseOpen(element)) collapse.set(element, false);
    },
    toggle(element) {
      collapse.set(element, !collapseOpen(element));
    },
    set(element, shown) {
      if (event(element, shown ? 'show.bs.collapse' : 'hide.bs.collapse').isDefaultPrevented()) return;
      setShown(element, shown);
      element.setAttribute('aria-expanded', String(shown));
      for (const trigger of collapseTriggers(element)) {
        trigger.classList.toggle('collapsed', !shown);
        trigger.setAttribute('aria-expanded', String(shown));
      }
      event(element, shown ? 'shown.bs.collapse' : 'hidden.bs.collapse');
    },
  };
  // Bootstrap 3 opens the toggle's parent (.open) and signals on it; Bootstrap 5 (data-bs-toggle) shows the
  // toggle and its menu (.show) and signals on the toggle. Both fire show/shown/hide/hidden.bs.dropdown.
  const DROPDOWN_TOGGLES = '[data-toggle="dropdown"],[data-bs-toggle="dropdown"]';
  const dropdownTarget = (toggle) =>
    toggle.hasAttribute('data-bs-toggle') ? toggle : (toggle.parentElement ?? toggle); // NOSONAR: actual attributes exclude inherited dataset values
  const dropdownOpen = (toggle) =>
    toggle.hasAttribute('data-bs-toggle') // NOSONAR: actual attributes exclude inherited dataset values
      ? toggle.classList.contains('show')
      : Boolean(toggle.parentElement?.classList.contains('open'));
  const dropdown = {
    show(element) {
      const bs5 = element.hasAttribute('data-bs-toggle'), // NOSONAR: actual attributes exclude inherited dataset values
        target = dropdownTarget(element);
      if (dropdownOpen(element) || event(target, 'show.bs.dropdown', { relatedTarget: element }).isDefaultPrevented())
        return;
      if (bs5) {
        element.classList.add('show');
        dropdownMenu(element)?.classList.add('show');
      } else target.classList.add('open');
      element.setAttribute('aria-expanded', 'true');
      event(target, 'shown.bs.dropdown', { relatedTarget: element });
    },
    hide(element) {
      const bs5 = element.hasAttribute('data-bs-toggle'), // NOSONAR: actual attributes exclude inherited dataset values
        target = dropdownTarget(element);
      if (!dropdownOpen(element) || event(target, 'hide.bs.dropdown', { relatedTarget: element }).isDefaultPrevented())
        return;
      if (bs5) {
        element.classList.remove('show');
        dropdownMenu(element)?.classList.remove('show');
      } else target.classList.remove('open');
      element.setAttribute('aria-expanded', 'false');
      event(target, 'hidden.bs.dropdown', { relatedTarget: element });
    },
    // Opening one menu closes the others (Bootstrap's clearMenus).
    toggle(element) {
      if (element.matches('.disabled, :disabled')) return;
      const open = dropdownOpen(element);
      clearMenus();
      if (!open) dropdown.show(element);
    },
  };
  // Any other click closes open menus, except a click in a form field or form inside the open dropdown.
  function clearMenus(click) {
    for (const toggle of document.querySelectorAll(DROPDOWN_TOGGLES)) {
      if (!dropdownOpen(toggle)) continue;
      const container = toggle.parentElement ?? toggle;
      if (
        click &&
        container.contains(click.target) &&
        (/^(input|textarea)$/i.test(click.target.tagName) || click.target.closest('form'))
      )
        continue;
      dropdown.hide(toggle);
    }
  }
  // Bootstrap 3 marks the tab's <li> active; Bootstrap 5 marks the tab itself.
  const TAB_TOGGLES =
    '[data-toggle="tab"],[data-toggle="pill"],[data-bs-toggle="tab"],[data-bs-toggle="pill"],[data-bs-toggle="list"]';
  const tabItem = (tab) =>
    !tab.hasAttribute('data-bs-toggle') && tab.parentElement?.tagName === 'LI' ? tab.parentElement : tab; // NOSONAR: actual attributes exclude inherited dataset values
  const tab = {
    show(element) {
      if (tabItem(element).classList.contains('active')) return;
      const list = element.closest('ul:not(.dropdown-menu)') ?? element.closest('[role=tablist],.nav,.list-group');
      const tabs = list ? [...list.querySelectorAll(TAB_TOGGLES)] : [];
      if (!tabs.includes(element)) tabs.push(element);
      const previous =
        tabs.find((candidate) => candidate !== element && tabItem(candidate).classList.contains('active')) ?? null;
      const hiding = previous && event(previous, 'hide.bs.tab', { relatedTarget: element });
      const showing = event(element, 'show.bs.tab', { relatedTarget: previous ?? undefined });
      if (showing.isDefaultPrevented() || hiding?.isDefaultPrevented()) return;
      for (const candidate of tabs) {
        const active = candidate === element;
        tabItem(candidate).classList.toggle('active', active);
        candidate.setAttribute('aria-selected', String(active));
        if (!candidate.hasAttribute('data-bs-toggle')) candidate.setAttribute('aria-expanded', String(active)); // NOSONAR: actual attributes exclude inherited dataset values
        const pane = targetsOf(candidate)[0];
        if (pane) {
          pane.classList.toggle('active', active);
          setShown(pane, active);
        }
      }
      if (previous) event(previous, 'hidden.bs.tab', { relatedTarget: element });
      event(element, 'shown.bs.tab', { relatedTarget: previous ?? undefined });
    },
  };
  const alertBox = {
    close(element) {
      const target = element.closest('.alert') ?? element;
      if (event(target, 'close.bs.alert').isDefaultPrevented()) return;
      target.classList.remove('in', 'show');
      target.remove();
      event(target, 'closed.bs.alert');
      globalThis.jQuery(target).remove();
    },
  };
  function toggleButton(element, $) {
    const group = element.closest('[data-toggle="buttons"]');
    const input = element.querySelector('input[type="radio"],input[type="checkbox"]');
    if (group && input) {
      if (input.type === 'radio') {
        if (input.checked && element.classList.contains('active')) return;
        for (const active of group.querySelectorAll('.btn.active')) active.classList.remove('active');
      }
      input.checked = !element.classList.contains('active');
      $(input).trigger('change');
    } else element.setAttribute('aria-pressed', String(!element.classList.contains('active')));
    element.classList.toggle('active');
  }
  function updateButtonText(element, argument, state, $) {
    const input = element.tagName === 'INPUT';
    state.resetText ??= input ? element.value : element.innerHTML;
    setTimeout(() => {
      const text =
        argument === 'reset'
          ? state.resetText
          : ($(element).data(argument + 'Text') ?? state.options[argument + 'Text']);
      if (text != null) {
        if (input) element.value = text;
        else element.innerHTML = text;
      }
      if (argument === 'loading') {
        state.loading = true;
        element.classList.add('disabled');
        element.setAttribute('disabled', 'disabled');
      } else if (state.loading) {
        state.loading = false;
        element.classList.remove('disabled');
        element.removeAttribute('disabled');
      }
    }, 0);
  }
  // $(element).<plugin>(argument, relatedTarget), as Bootstrap 3.4.1's Plugin functions.
  const plugins = {
    tooltip: (element, argument) => hint(element, 'tooltip', argument ?? {}),
    popover: (element, argument) => hint(element, 'popover', argument ?? {}),
    modal(element, argument, relatedTarget, $) {
      const command = typeof argument === 'string' ? argument : null;
      const options = {
        ...MODAL_DEFAULTS,
        ...dataOptions(element, ['backdrop', 'keyboard', 'show'], $),
        ...(argument && typeof argument === 'object' ? argument : {}),
      };
      if (!instance(element, 'modal')) create(element, 'modal', { options }, $);
      if (command) modal[command]?.(element, relatedTarget);
      else if (options.show) modal.show(element, relatedTarget);
    },
    collapse(element, argument) {
      const command = typeof argument === 'string' ? argument : null;
      if (!instance(element, 'collapse')) {
        const options = {
          toggle: true,
          ...dataOptions(element, ['toggle']),
          ...(argument && typeof argument === 'object' ? argument : {}),
        };
        create(element, 'collapse', { options });
        // A new collapse toggles unless asked to show/hide or created with toggle: false.
        if (options.toggle && !/show|hide/.test(command ?? '')) {
          collapse.toggle(element);
          if (command === 'toggle') return;
        }
      }
      if (command) collapse[command]?.(element);
    },
    dropdown(element, argument) {
      if (!instance(element, 'dropdown')) {
        create(element, 'dropdown', {});
        // Data API toggles are handled by the delegated listener; other elements toggle on their own click.
        if (!element.matches(DROPDOWN_TOGGLES))
          element.addEventListener('click', (click) => {
            click.preventDefault();
            click.stopPropagation();
            dropdown.toggle(element);
          });
      }
      if (typeof argument === 'string') dropdown[argument]?.(element);
    },
    tab(element, argument) {
      if (typeof argument === 'string') tab[argument]?.(element);
    },
    alert(element, argument) {
      if (typeof argument === 'string') alertBox[argument]?.(element);
    },
    button(element, argument) {
      const $ = globalThis.jQuery;
      const state =
        instance(element, 'button') ?? create(element, 'button', { options: { loadingText: 'loading...' } });
      if (argument === 'toggle') {
        toggleButton(element, $);
      } else if (typeof argument === 'string') {
        updateButtonText(element, argument, state, $);
      }
    },
  };
  const attach = ($) => {
    if (typeof $?.fn?.jquery !== 'string') return;
    for (const [name, run] of Object.entries(plugins)) {
      if ($.fn[name]) continue;
      const previous = $.fn[name];
      /* NOSONAR: captures variables of the enclosing function */ function Constructor(element, options) {
        this.$element = $(element);
        this.options = options ?? {};
      }
      Constructor.VERSION = '3.4.1';
      const methods = {
        modal: ['show', 'hide', 'toggle'],
        collapse: ['show', 'hide', 'toggle'],
        dropdown: ['toggle'],
        tab: ['show'],
        alert: ['close'],
        tooltip: ['show', 'hide', 'toggle', 'destroy', 'dispose'],
        popover: ['show', 'hide', 'toggle', 'destroy', 'dispose'],
        button: ['toggle'],
      }[name];
      for (const method of methods)
        Constructor.prototype[method] = function (relatedTarget) {
          run(this.$element[0], method, relatedTarget, $);
        };
      const plugin = function (argument, relatedTarget) {
        return this.each(function () {
          if (typeof argument === 'string' && Constructor.prototype[argument]) {
            if (!instance(this, name)) {
              run(this, { show: false, toggle: false }, undefined, $);
              if (!instance(this, name)) create(this, name, new Constructor(this));
            }
            // noConflict permits registering this same plugin under another name.
            if (!(instance(this, name) instanceof Constructor))
              Object.setPrototypeOf(instance(this, name), Constructor.prototype);
            instance(this, name)[argument](relatedTarget);
          } else {
            run(this, argument, relatedTarget, $);
            if (!instance(this, name)) create(this, name, new Constructor(this, argument));
          }
        });
      };
      plugin.__ppSimCompat = true;
      plugin.Constructor = Constructor;
      plugin.noConflict = () => {
        $.fn[name] = previous;
        return plugin;
      };
      $.fn[name] = plugin;
      if (!ownPlugins.has($)) ownPlugins.set($, {});
      ownPlugins.get($)[name] = plugin;
    }
    if ($.fn.popover?.__ppSimCompat) {
      $.fn.popover.Constructor.prototype.getPosition ??= function ($element) {
        const element = ($element ?? this.$element)?.[0];
        if (!element) return { width: 0, height: 0, top: 0, left: 0, scroll: 0 };
        const rect = element.getBoundingClientRect();
        return {
          width: rect.width || element.offsetWidth,
          height: rect.height || element.offsetHeight,
          top: rect.top + window.pageYOffset,
          left: rect.left + window.pageXOffset,
          scroll: 0,
        };
      };
      $.fn.popover.Constructor.prototype.replaceArrow ??= function (delta, dimension, isVertical) {
        const arrow = this.arrow();
        if (isVertical) arrow.css('left', '50%').css('top', '');
        else arrow.css('top', '50%').css('left', '');
      };
    }
  };
  // Every jQuery copy the page installs gets the plugins and the data API handler.
  const attachAll = ($) => {
    attach($);
    bindDataApi($);
  };
  compat.bootstrapPlugins = attachAll;
  watchJQuery(compat, attachAll);
  // The data API acts for the plugins this adapter installed. A real Bootstrap that replaced one later owns the markup
  // of its own major version (Bootstrap 3 data-*, Bootstrap 5 data-bs-*), whose handlers it binds itself; the other
  // markup stays with this adapter (Bootstrap 5 ignores data-toggle).
  const BS5_MARKUP = '[data-bs-toggle],[data-bs-dismiss]';
  const local = (name, element) => {
    const $ = globalThis.jQuery;
    const current = $?.fn?.[name];
    if (current?.__ppSimCompat) return true;
    if (!ownPlugins.get($)?.[name]) return false;
    const major = String(current?.Constructor?.VERSION ?? '').split('.')[0];
    return major !== (element?.matches(BS5_MARKUP) ? '5' : '3');
  };
  // Calls this adapter's own plugin on an element, whatever $.fn.<name> is now.
  const own = ($, name, element, ...args) => (ownPlugins.get($)?.[name] ?? $.fn[name]).apply($(element), args);
  function handleButtonCompatibilityClick(click, source, $) {
    const buttonToggle = source.closest('[data-toggle^="button"],[data-bs-toggle="button"]');
    if (!buttonToggle || !local('button', buttonToggle)) return false;
    const button = source.closest('.btn') ?? buttonToggle;
    own($, 'button', button, 'toggle');
    if (!source.matches('input[type="radio"],input[type="checkbox"]')) click.preventDefault();
    return true;
  }
  function handleDropdownCompatibilityClick(click, source, $) {
    const menuToggle = source.closest(DROPDOWN_TOGGLES);
    if (!menuToggle || !local('dropdown', menuToggle)) return false;
    click.preventDefault();
    own($, 'dropdown', menuToggle, 'toggle');
    return true;
  }
  function handleDismissCompatibilityClick(click, source, $) {
    const dismiss = source.closest(`[data-bs-dismiss="modal"]:not(${MODAL_DISMISS_V3})`);
    if (dismiss) {
      if (!local('modal', dismiss)) return true;
      click.preventDefault();
      if (dismiss.matches('.disabled, :disabled, [disabled]:not([disabled="false"])')) return true;
      // Bootstrap 5's document handler accepts an explicit target, with the nearest modal as its fallback.
      const element = bootstrap5DismissTarget(dismiss);
      if (element) own($, 'modal', element, 'hide');
      return true;
    }
    const close = source.closest('[data-dismiss="alert"],[data-bs-dismiss="alert"]');
    if (!close) return false;
    if (!local('alert', close)) return true;
    click.preventDefault();
    const targets = targetsOf(close);
    for (const element of targets.length ? targets : [close.closest('.alert')].filter(Boolean))
      own($, 'alert', element, 'close');
    return true;
  }
  function handleTabCompatibilityClick(click, toggle, $) {
    click.preventDefault();
    own($, 'tab', toggle, 'show');
  }
  function handleCollapseCompatibilityClick(click, toggle) {
    if (
      toggle.tagName === 'A' ||
      !(/* NOSONAR */ toggle.getAttribute('data-target') || /* NOSONAR */ toggle.getAttribute('data-bs-target'))
    )
      // NOSONAR: read actual attributes, not inherited dataset properties
      click.preventDefault(); // NOSONAR: actual attributes exclude inherited dataset values
    for (const element of targetsOf(toggle)) {
      if (!instance(element, 'collapse')) create(element, 'collapse', { options: { toggle: false } });
      collapse.toggle(element);
    }
  }
  function handleModalCompatibilityClick(click, toggle, $) {
    if (toggle.tagName === 'A' || toggle.tagName === 'AREA') click.preventDefault();
    const element = targetsOf(toggle)[0];
    if (!element) return;
    // A first open takes the target's and the trigger's options; later clicks toggle.
    if (instance(element, 'modal')) own($, 'modal', element, 'toggle', toggle);
    else own($, 'modal', element, dataOptions(toggle, ['backdrop', 'keyboard', 'show']), toggle);
  }
  // A page of a Bootstrap 5 site loads the platform's BootstrapV5 bundles and no Bootstrap 3 data API: data-toggle tabs,
  // pills and collapses are inert there for native and jQuery-triggered clicks alike (hosted capture, Bootstrap 5.2.2).
  // A Bootstrap 3 site page keeps the Bootstrap 3 data API, also when its own template loads a Bootstrap 5 bundle.
  const V5_INERT_TOGGLES = new Set(['tab', 'pill', 'collapse']);
  const platformBootstrap5 = () => Boolean(document.querySelector('script[src*=".BootstrapV5."]'));
  function handleToggleCompatibilityClick(click, source, $) {
    const toggle = source.closest('[data-toggle],[data-bs-toggle]');
    if (!toggle) return;
    const kind = toggle.getAttribute('data-toggle') || toggle.getAttribute('data-bs-toggle'); // NOSONAR: actual attributes exclude inherited dataset values
    if (toggle.hasAttribute('data-toggle') && V5_INERT_TOGGLES.has(kind) && platformBootstrap5()) return; // NOSONAR: actual attributes exclude inherited dataset values
    if (!local({ tab: 'tab', pill: 'tab', list: 'tab', collapse: 'collapse', modal: 'modal' }[kind], toggle)) return;
    if (['tab', 'pill', 'list'].includes(kind)) {
      handleTabCompatibilityClick(click, toggle, $);
      return;
    }
    if (kind === 'collapse') {
      handleCollapseCompatibilityClick(click, toggle);
      return;
    }
    if (kind === 'modal') handleModalCompatibilityClick(click, toggle, $);
  }
  const handleCompatibilityClick = (click) => {
    const $ = globalThis.jQuery;
    const source = click.target instanceof Element ? click.target : click.target?.parentElement;
    if (!$ || !source) return;
    if (handleButtonCompatibilityClick(click, source, $)) return;
    // Bootstrap 3 (data-*) and Bootstrap 5 (data-bs-*) data API: the platform bundle's local
    // equivalent serves both builds (lib/platform-manifest.mjs).
    if (handleDropdownCompatibilityClick(click, source, $)) return;
    if (local('dropdown')) clearMenus(click);
    if (handleDismissCompatibilityClick(click, source, $)) return;
    handleToggleCompatibilityClick(click, source, $);
  };
  // Bootstrap 3.4.1 binds its data API through jQuery on the document ($(document).on('click.bs.<plugin>.data-api',
  // ...)), so a jQuery-triggered click reaches it too: $(link).click() runs only jQuery handlers and skips the native
  // click of a link. One native click is handled once however many jQuery copies see it, and the native click jQuery
  // dispatches after triggering a non-link element is not handled a second time.
  const handledClicks = new WeakSet();
  const boundCopies = new WeakSet();
  let triggeredTarget = null;
  const dataApiClick = (click) => {
    const native = click.originalEvent;
    if (native) {
      if (handledClicks.has(native)) return;
      handledClicks.add(native);
      if (native.target === triggeredTarget) return;
    } else {
      const target = click.target;
      // Bootstrap 5 binds data-bs-* natively: a triggered click reaches it only as the native click jQuery follows it
      // with, which jQuery skips for a link (that native click is not dispatched to jQuery handlers, so it is handled
      // here for other elements).
      const element = target instanceof Element ? target : target?.parentElement;
      const api = element?.closest('[data-toggle],[data-dismiss],[data-bs-toggle],[data-bs-dismiss]');
      const bs5 = api && !api.hasAttribute('data-toggle') && !api.hasAttribute('data-dismiss'); // NOSONAR: actual attributes exclude inherited dataset values
      if (bs5 && element.nodeName === 'A') return;
      triggeredTarget = target;
      queueMicrotask(() => {
        if (triggeredTarget === target) triggeredTarget = null;
      });
    }
    handleCompatibilityClick(click);
  };
  function bindDataApi($) {
    if (typeof $?.fn?.jquery !== 'string' || boundCopies.has($)) return;
    boundCopies.add($);
    $(document).on('click.bs.data-api.paqvilo', dataApiClick);
  }
  attachAll(globalThis.jQuery);
  globalThis.__portalSimulation ||= {};
  globalThis.__portalSimulation.compatibility ||= {};
  globalThis.__portalSimulation.compatibility.bootstrapPluginsMode = 'local-compatibility';
  console.info(
    'Local Bootstrap 3.4.1 interaction compatibility active for tooltip, popover, modal, dropdown, tab, collapse, alert, and button controls.',
  );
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
