/* Local equivalents of the parts of Bootstrap 5.2.2 that bootstrap-plugins-compat.js does not hold: the global
 * `bootstrap` with its classes, and the carousel, offcanvas, scrollspy and toast components with their data API. Served
 * in the platform's Bootstrap 5 bundle only. Toolkit code that follows the public behaviour of the components: options,
 * methods, classes, attributes and events. The classes of the other components act through the adapter's plugins. */
(() => {
  const $ = globalThis.jQuery;
  const adapter = globalThis.__ppSimCompat?.bootstrap;
  if (!$?.fn?.jquery || !adapter || globalThis.bootstrap) return;

  const VERSION = '5.2.2';
  const ADOPTED = Symbol('adopted');
  const resolve = (element) => {
    if (typeof element === 'string') return element ? document.querySelector(element) : null;
    return element?.jquery ? element[0] : (element ?? null);
  };
  const trigger = (element, name, properties) => !adapter.event(element, name, properties).isDefaultPrevented();
  const disabled = (element) => element.classList.contains('disabled') || element.matches(':disabled, [disabled]');
  const visible = (element) =>
    element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  const rightToLeft = () => document.documentElement.dir === 'rtl';
  const ATTRIBUTE_VALUES = new Map([
    ['true', true],
    ['false', false],
    ['', null],
    ['null', null],
  ]);
  function attributeValue(text) {
    if (ATTRIBUTE_VALUES.has(text)) return ATTRIBUTE_VALUES.get(text);
    if (text === String(Number(text))) return Number(text);
    try {
      return JSON.parse(decodeURIComponent(text));
    } catch {
      return text;
    }
  }
  /** The options that the data-bs-* attributes of an element give. */
  function attributeOptions(element) {
    const options = {};
    for (const [key, text] of Object.entries(element.dataset)) {
      if (!/^bs[A-Z]/.test(key) || key === 'bsConfig') continue;
      options[key[2].toLowerCase() + key.slice(3)] = attributeValue(text);
    }
    const shared = element.dataset.bsConfig === undefined ? null : attributeValue(element.dataset.bsConfig);
    return { ...(typeof shared === 'object' ? shared : null), ...options };
  }
  /** The element that data-bs-target, or else the fragment or class in href, names. */
  function targetOf(trigger) {
    let selector = trigger.getAttribute('data-bs-target'); // NOSONAR: actual attributes exclude inherited dataset values
    if (!selector || selector === '#') {
      const href = trigger.getAttribute('href') ?? '';
      selector = href.startsWith('.') ? href : href.slice(href.indexOf('#'));
      if (!/^[.#]./.test(selector)) return null;
    }
    return document.querySelector(selector.trim());
  }
  /** Calls back after the transition of an element, or at once without one. */
  function afterTransition(element, animated, done) {
    const style = getComputedStyle(element);
    const seconds = (value) => Number.parseFloat(value) || 0;
    const duration = animated ? (seconds(style.transitionDuration) + seconds(style.transitionDelay)) * 1000 : 0;
    if (!duration) return void done();
    let timer = null;
    const end = (event) => {
      if (event && event.target !== element) return;
      clearTimeout(timer);
      element.removeEventListener('transitionend', end);
      done();
    };
    element.addEventListener('transitionend', end);
    timer = setTimeout(end, duration + 5);
  }

  const components = new Map();
  // A jQuery dispose ends the same instance that getInstance returns.
  adapter.discard = (element, name) => components.get(name)?.delete(element);
  class Component {
    static NAME = '';
    static Default = {};
    static VERSION = VERSION;
    static get DATA_KEY() {
      return `bs.${this.NAME}`;
    }
    static get EVENT_KEY() {
      return `.${this.DATA_KEY}`;
    }
    static eventName(name) {
      return name + this.EVENT_KEY;
    }
    static getInstance(element) {
      return components.get(this.NAME)?.get(resolve(element)) ?? null;
    }
    static getOrCreateInstance(element, config = {}) {
      return this.getInstance(element) ?? new this(element, typeof config === 'object' ? config : null);
    }
    constructor(element, config) {
      this._element = resolve(element);
      if (!this._element) return;
      this._listeners = new AbortController();
      if (!components.has(this.constructor.NAME)) components.set(this.constructor.NAME, new WeakMap());
      components.get(this.constructor.NAME).set(this._element, this);
      this._start(config);
    }
    _start(config) {
      this._config = {
        ...this.constructor.Default,
        ...attributeOptions(this._element),
        ...(typeof config === 'object' ? config : null),
      };
    }
    _on(target, types, listener) {
      for (const type of types.split(' ')) target.addEventListener(type, listener, { signal: this._listeners.signal });
    }
    _trigger(name, properties) {
      return trigger(this._element, this.constructor.eventName(name), properties);
    }
    dispose() {
      components.get(this.constructor.NAME).delete(this._element);
      this._listeners.abort();
      for (const name of Object.keys(this)) this[name] = null;
    }
  }

  /** The class of a component that the adapter holds: every instance acts through the plugin of the adapter. */
  function adapted(NAME, methods, Default) {
    const run = (element, ...args) => $.fn[NAME].apply($(element), args);
    class Adapted extends Component {
      static NAME = NAME;
      static Default = Default;
      static getInstance(element) {
        const node = resolve(element);
        const known = super.getInstance(node);
        // The data API or a jQuery call may have made it.
        return known ?? (node && $(node).data(this.DATA_KEY) ? new this(node, ADOPTED) : null);
      }
      _start(config) {
        if (config !== ADOPTED) run(this._element, config ?? {});
      }
      get _config() {
        return $(this._element).data(this.constructor.DATA_KEY)?.options;
      }
      get _isShown() {
        return Boolean($(this._element).data(this.constructor.DATA_KEY)?.shown);
      }
      dispose() {
        run(this._element, 'dispose');
        super.dispose();
      }
    }
    for (const method of methods)
      Object.defineProperty(Adapted.prototype, method, {
        configurable: true,
        writable: true,
        value(...args) {
          run(this._element, method, ...args);
        },
      });
    return Adapted;
  }
  const HINT_METHODS = ['enable', 'disable', 'toggleEnabled', 'toggle', 'show', 'hide', 'update', 'setContent'];
  const HINT_DEFAULT = { animation: true, delay: 0, html: false, sanitize: true, selector: false, title: '' };
  const Alert = adapted('alert', ['close'], {});
  const Button = adapted('button', ['toggle'], {});
  const Collapse = adapted('collapse', ['toggle', 'show', 'hide'], { parent: null, toggle: true });
  const Dropdown = adapted('dropdown', ['toggle', 'show', 'hide', 'update'], { autoClose: true, display: 'dynamic' });
  const Modal = adapted('modal', ['toggle', 'show', 'hide', 'handleUpdate'], {
    backdrop: true,
    focus: true,
    keyboard: true,
  });
  const Tab = adapted('tab', ['show'], {});
  const Tooltip = adapted('tooltip', HINT_METHODS, { ...HINT_DEFAULT, placement: 'top', trigger: 'hover focus' });
  const Popover = adapted('popover', HINT_METHODS, {
    ...HINT_DEFAULT,
    content: '',
    placement: 'right',
    trigger: 'click',
  });

  const SWIPE = 40;
  class Carousel extends Component {
    static NAME = 'carousel';
    static Default = { interval: 5000, keyboard: true, pause: 'hover', ride: false, touch: true, wrap: true };
    _start(config) {
      super._start(config);
      this._interval = null;
      this._activeElement = null;
      this._isSliding = false;
      this._config.defaultInterval = this._config.interval;
      const element = this._element;
      if (this._config.keyboard) this._on(element, 'keydown', (key) => this._keydown(key));
      if (this._config.pause === 'hover') {
        this._on(element, 'mouseenter', () => this.pause());
        this._on(element, 'mouseleave', () => this._maybeEnableCycle());
      }
      if (this._config.touch && navigator.maxTouchPoints > 0) this._listenForSwipes();
      if (this._config.ride === 'carousel') this.cycle();
    }
    _listenForSwipes() {
      const element = this._element;
      const byTouch = (event) => event.pointerType === 'touch' || event.pointerType === 'pen';
      let start = 0;
      for (const image of element.querySelectorAll('.carousel-item img'))
        this._on(image, 'dragstart', (event) => event.preventDefault());
      element.classList.add('pointer-event');
      this._on(element, 'pointerdown', (event) => {
        if (byTouch(event)) start = event.clientX;
      });
      this._on(element, 'pointerup', (event) => {
        if (!byTouch(event)) return;
        const distance = event.clientX - start;
        if (Math.abs(distance) > SWIPE) this._slide(distance < 0 !== rightToLeft());
      });
    }
    next() {
      this._slide(true);
    }
    nextWhenVisible() {
      if (!document.hidden && visible(this._element)) this.next();
    }
    prev() {
      this._slide(false);
    }
    pause() {
      clearInterval(this._interval);
      this._interval = null;
    }
    cycle() {
      this.pause();
      const active = this._activeElement ?? this._active();
      this._config.interval = Number(active?.dataset.bsInterval) || this._config.defaultInterval;
      if (this._config.interval) this._interval = setInterval(() => this.nextWhenVisible(), this._config.interval);
    }
    to(index) {
      const items = this._items();
      if (index < 0 || index > items.length - 1) return;
      if (this._isSliding) {
        this._afterSlide(() => this.to(index));
        return;
      }
      const current = items.indexOf(this._active());
      if (current !== index) this._slide(index > current, items[index]);
    }
    dispose() {
      this.pause();
      super.dispose();
    }
    _afterSlide(done) {
      this._element.addEventListener('slid.bs.carousel', done, { once: true, signal: this._listeners.signal });
    }
    _maybeEnableCycle() {
      if (!this._config.ride) return;
      if (this._isSliding) this._afterSlide(() => this.cycle());
      else this.cycle();
    }
    _keydown(key) {
      if (/input|textarea/i.test(key.target.tagName) || !/^Arrow(?:Left|Right)$/.test(key.key)) return;
      key.preventDefault();
      this._slide((key.key === 'ArrowRight') !== rightToLeft());
    }
    _items() {
      return [...this._element.querySelectorAll('.carousel-item')];
    }
    _active() {
      return this._element.querySelector('.active.carousel-item');
    }
    _neighbour(items, active, forward) {
      const index = items.indexOf(active) + (forward ? 1 : -1);
      if (this._config.wrap) return items[(index + items.length) % items.length];
      return items[Math.max(0, Math.min(index, items.length - 1))];
    }
    _markIndicator(index) {
      const indicators = this._element.querySelector('.carousel-indicators');
      if (!indicators) return;
      const active = indicators.querySelector('.active');
      active?.classList.remove('active');
      active?.removeAttribute('aria-current');
      const next = indicators.querySelector(`[data-bs-slide-to="${index}"]`);
      next?.classList.add('active');
      next?.setAttribute('aria-current', 'true');
    }
    _slide(forward, asked) {
      const items = this._items();
      const active = this._active();
      const next = asked ?? this._neighbour(items, active, forward);
      if (this._isSliding || !active || !next || next === active) return;
      const facts = {
        relatedTarget: next,
        direction: forward === rightToLeft() ? 'right' : 'left',
        from: items.indexOf(active),
        to: items.indexOf(next),
      };
      if (!this._trigger('slide', facts)) return;
      const cycling = Boolean(this._interval);
      this.pause();
      this._isSliding = true;
      this._markIndicator(facts.to);
      this._activeElement = next;
      const [movement, order] = forward
        ? ['carousel-item-start', 'carousel-item-next']
        : ['carousel-item-end', 'carousel-item-prev'];
      next.classList.add(order);
      next.getBoundingClientRect(); // The browser applies the start position before the movement begins.
      active.classList.add(movement);
      next.classList.add(movement);
      afterTransition(active, this._element.classList.contains('slide'), () => {
        next.classList.remove(movement, order);
        next.classList.add('active');
        active.classList.remove('active', order, movement);
        if (!this._element) return;
        this._isSliding = false;
        this._trigger('slid', facts);
      });
      if (cycling) this.cycle();
    }
  }

  const FOCUSABLE = ['a', 'button', 'input', 'textarea', 'select', 'details', '[tabindex]', '[contenteditable="true"]']
    .map((selector) => `${selector}:not([tabindex^="-"])`)
    .join();
  const keptStyles = new Map();
  /** Stops the page from scrolling under a panel and keeps its width, or gives both back. */
  function lockPage(locked) {
    const { body } = document;
    if (!locked) {
      for (const [name, value] of keptStyles) body.style[name] = value;
      keptStyles.clear();
      return;
    }
    if (keptStyles.size) return;
    for (const name of ['overflow', 'paddingRight']) keptStyles.set(name, body.style[name]);
    const scrollbar = Math.abs(window.innerWidth - document.documentElement.clientWidth);
    const padding = Number.parseFloat(getComputedStyle(body).paddingRight) || 0;
    body.style.overflow = 'hidden';
    body.style.paddingRight = `${padding + scrollbar}px`;
  }
  class Offcanvas extends Component {
    static NAME = 'offcanvas';
    static Default = { backdrop: true, keyboard: true, scroll: false };
    _start(config) {
      super._start(config);
      this._isShown = false;
      this._on(this._element, 'keydown', (key) => {
        if (key.key !== 'Escape') return;
        if (this._config.keyboard) this.hide();
        else this._trigger('hidePrevented');
      });
      let backwards = false;
      this._on(document, 'keydown', (key) => {
        if (key.key === 'Tab') backwards = key.shiftKey;
      });
      this._on(document, 'focusin', ({ target }) => {
        if (!this._holdsFocus || target === document || this._element.contains(target)) return;
        const inside = [...this._element.querySelectorAll(FOCUSABLE)].filter(
          (node) => !disabled(node) && visible(node),
        );
        (inside.at(backwards ? -1 : 0) ?? this._element).focus();
      });
    }
    toggle(relatedTarget) {
      if (this._isShown) this.hide();
      else this.show(relatedTarget);
    }
    show(relatedTarget) {
      if (this._isShown || !this._trigger('show', { relatedTarget })) return;
      const element = this._element;
      const { backdrop, scroll } = this._config;
      this._isShown = true;
      if (backdrop) this._showBackdrop();
      if (!scroll) lockPage(true);
      element.setAttribute('aria-modal', 'true');
      element.setAttribute('role', 'dialog');
      element.classList.add('showing');
      afterTransition(element, true, () => {
        if (!scroll || backdrop) {
          this._holdsFocus = true;
          element.focus();
        }
        element.classList.add('show');
        element.classList.remove('showing');
        this._trigger('shown', { relatedTarget });
      });
    }
    hide() {
      if (!this._isShown || !this._trigger('hide')) return;
      const element = this._element;
      this._holdsFocus = false;
      element.blur();
      this._isShown = false;
      element.classList.add('hiding');
      this._hideBackdrop();
      afterTransition(element, true, () => {
        element.classList.remove('show', 'hiding');
        element.removeAttribute('aria-modal');
        element.removeAttribute('role');
        if (!this._config?.scroll) lockPage(false);
        if (this._element) this._trigger('hidden');
      });
    }
    dispose() {
      this._backdrop?.remove();
      super.dispose();
    }
    _showBackdrop() {
      const backdrop = document.createElement('div');
      backdrop.className = 'offcanvas-backdrop fade';
      backdrop.addEventListener('mousedown', () => {
        if (this._config.backdrop === 'static') this._trigger('hidePrevented');
        else this.hide();
      });
      this._element.parentNode.append(backdrop);
      backdrop.getBoundingClientRect(); // The browser applies the start state before the fade begins.
      backdrop.classList.add('show');
      this._backdrop = backdrop;
    }
    _hideBackdrop() {
      const backdrop = this._backdrop;
      if (!backdrop) return;
      this._backdrop = null;
      backdrop.classList.remove('show');
      afterTransition(backdrop, true, () => backdrop.remove());
    }
  }

  class ScrollSpy extends Component {
    static NAME = 'scrollspy';
    static Default = {
      offset: null,
      rootMargin: '0px 0px -25%',
      smoothScroll: false,
      target: null,
      threshold: [0.1, 0.5, 1],
    };
    _start(config) {
      super._start(config);
      const options = this._config;
      options.target = resolve(options.target) ?? document.body;
      if (options.offset) options.rootMargin = `${options.offset}px 0px -30%`;
      if (typeof options.threshold === 'string')
        options.threshold = options.threshold.split(',').map(Number.parseFloat);
      this._root = getComputedStyle(this._element).overflowY === 'visible' ? null : this._element;
      this._activeTarget = null;
      this._previous = { entryTop: 0, scrollTop: 0 };
      if (options.smoothScroll) this._on(options.target, 'click', (click) => this._scrollTo(click));
      this.refresh();
    }
    refresh() {
      this._links = new Map();
      this._sections = new Map();
      for (const link of this._config.target.querySelectorAll('[href]')) {
        if (!link.hash || disabled(link)) continue;
        const section = this._element.querySelector(link.hash);
        if (!section || !visible(section)) continue;
        this._links.set(link.hash, link);
        this._sections.set(link.hash, section);
      }
      this._observer?.disconnect();
      const { rootMargin, threshold } = this._config;
      this._observer ??= new IntersectionObserver((entries) => this._observed(entries), {
        root: this._root,
        rootMargin,
        threshold,
      });
      for (const section of this._sections.values()) this._observer.observe(section);
    }
    dispose() {
      this._observer.disconnect();
      super.dispose();
    }
    _scrollTo(click) {
      const section = this._sections.get(click.target.closest('[href]')?.hash);
      if (!section) return;
      click.preventDefault();
      const top = section.offsetTop - this._element.offsetTop;
      (this._root ?? globalThis).scrollTo({ top, behavior: 'smooth' });
    }
    _observed(entries) {
      const { scrollTop } = this._root ?? document.documentElement;
      const down = scrollTop >= this._previous.scrollTop;
      this._previous.scrollTop = scrollTop;
      for (const { target, isIntersecting } of entries) {
        const link = this._links.get(`#${target.id}`);
        if (!isIntersecting) {
          this._activeTarget = null;
          this._clear(link);
          continue;
        }
        const lower = target.offsetTop >= this._previous.entryTop;
        if (down !== lower) continue;
        this._previous.entryTop = target.offsetTop;
        this._activate(link);
        if (down && !scrollTop) return;
      }
    }
    _activate(link) {
      if (this._activeTarget === link) return;
      this._clear(this._config.target);
      this._activeTarget = link;
      link.classList.add('active');
      if (link.classList.contains('dropdown-item'))
        link.closest('.dropdown')?.querySelector('.dropdown-toggle')?.classList.add('active');
      else this._activateParents(link);
      this._trigger('activate', { relatedTarget: link });
    }
    _activateParents(link) {
      const list = '.nav, .list-group';
      for (let group = link.parentElement?.closest(list); group; group = group.parentElement?.closest(list)) {
        let item = group.previousElementSibling;
        while (item && !item.matches('.nav-link, .list-group-item, .nav-item')) item = item.previousElementSibling;
        const entry = item?.matches('.nav-item') ? item.querySelector(':scope > .nav-link') : item;
        entry?.classList.add('active');
      }
    }
    _clear(parent) {
      parent.classList.remove('active');
      for (const active of parent.querySelectorAll('[href].active')) active.classList.remove('active');
    }
  }

  class Toast extends Component {
    static NAME = 'toast';
    static Default = { animation: true, autohide: true, delay: 5000 };
    _start(config) {
      super._start(config);
      this._timeout = null;
      this._held = { mouse: false, keyboard: false };
      const hold = (way, held) => (event) => this._interact(way, held, event.relatedTarget);
      this._on(this._element, 'mouseover', hold('mouse', true));
      this._on(this._element, 'mouseout', hold('mouse', false));
      this._on(this._element, 'focusin', hold('keyboard', true));
      this._on(this._element, 'focusout', hold('keyboard', false));
    }
    show() {
      if (!this._trigger('show')) return;
      const element = this._element;
      clearTimeout(this._timeout);
      if (this._config.animation) element.classList.add('fade');
      element.classList.remove('hide');
      element.getBoundingClientRect(); // The browser applies the start state before the fade begins.
      element.classList.add('show', 'showing');
      afterTransition(element, this._config.animation, () => {
        element.classList.remove('showing');
        if (!this._element) return;
        this._trigger('shown');
        this._schedule();
      });
    }
    hide() {
      if (!this.isShown() || !this._trigger('hide')) return;
      const element = this._element;
      element.classList.add('showing');
      afterTransition(element, this._config.animation, () => {
        element.classList.add('hide');
        element.classList.remove('showing', 'show');
        if (this._element) this._trigger('hidden');
      });
    }
    isShown() {
      return this._element.classList.contains('show');
    }
    dispose() {
      clearTimeout(this._timeout);
      this._element.classList.remove('show');
      super.dispose();
    }
    _schedule() {
      if (!this._config.autohide || this._held.mouse || this._held.keyboard) return;
      this._timeout = setTimeout(() => this.hide(), this._config.delay);
    }
    _interact(way, held, next) {
      this._held[way] = held;
      if (held) clearTimeout(this._timeout);
      else if (!this._element.contains(next)) this._schedule();
    }
  }

  // The jQuery calls of the components that the adapter does not hold.
  for (const Part of [Carousel, Offcanvas, ScrollSpy, Toast]) {
    const { NAME } = Part;
    if ($.fn[NAME]) continue;
    const plugin = function (argument) {
      return this.each(function () {
        const part = Part.getOrCreateInstance(this, argument);
        if (typeof argument === 'number' && Part === Carousel) part.to(argument);
        if (typeof argument !== 'string') return;
        if (part[argument] === undefined || argument.startsWith('_') || argument === 'constructor')
          throw new TypeError(`No method named "${argument}"`);
        part[argument](this);
      });
    };
    plugin.Constructor = Part;
    plugin.noConflict = () => {
      delete $.fn[NAME];
      return plugin;
    };
    $.fn[NAME] = plugin;
  }

  // The markup of the same components. Bootstrap 5 listens on the document while the click is on its way down.
  const onClick = (selector, act) =>
    document.addEventListener(
      'click',
      (click) => {
        const source = click.target instanceof Element ? click.target.closest(selector) : null;
        if (source) act(source, click);
      },
      true,
    );
  const isLink = (element) => element.tagName === 'A' || element.tagName === 'AREA';
  onClick('[data-bs-slide], [data-bs-slide-to]', (source, click) => {
    const element = targetOf(source);
    if (!element?.classList.contains('carousel')) return;
    click.preventDefault();
    const carousel = Carousel.getOrCreateInstance(element);
    const { bsSlideTo, bsSlide } = source.dataset;
    if (bsSlideTo) carousel.to(Number(bsSlideTo));
    else if (bsSlide === 'next') carousel.next();
    else carousel.prev();
    carousel._maybeEnableCycle();
  });
  onClick('[data-bs-toggle="offcanvas"]', (source, click) => {
    if (isLink(source)) click.preventDefault();
    const element = targetOf(source);
    if (disabled(source) || !element) return;
    const back = () => {
      if (visible(source)) source.focus();
    };
    element.addEventListener('hidden.bs.offcanvas', back, { once: true });
    const open = document.querySelector('.offcanvas.show');
    if (open && open !== element) Offcanvas.getInstance(open)?.hide();
    Offcanvas.getOrCreateInstance(element).toggle(source);
  });
  for (const Part of [Offcanvas, Toast])
    onClick(`[data-bs-dismiss="${Part.NAME}"]`, (source, click) => {
      if (isLink(source)) click.preventDefault();
      const element = targetOf(source) ?? source.closest(`.${Part.NAME}`);
      if (element && !disabled(source)) Part.getOrCreateInstance(element).hide();
    });
  globalThis.addEventListener('load', () => {
    for (const element of document.querySelectorAll('[data-bs-ride="carousel"]')) Carousel.getOrCreateInstance(element);
    for (const element of document.querySelectorAll('.offcanvas.show')) Offcanvas.getOrCreateInstance(element).show();
    for (const element of document.querySelectorAll('[data-bs-spy="scroll"]')) ScrollSpy.getOrCreateInstance(element);
  });
  globalThis.addEventListener('resize', () => {
    for (const element of document.querySelectorAll('[aria-modal][class*=show][class*=offcanvas-]'))
      if (getComputedStyle(element).position !== 'fixed') Offcanvas.getOrCreateInstance(element).hide();
  });

  globalThis.bootstrap = {
    Alert,
    Button,
    Carousel,
    Collapse,
    Dropdown,
    Modal,
    Offcanvas,
    Popover,
    ScrollSpy,
    Tab,
    Toast,
    Tooltip,
  };
})();
