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
    if (platformBootstrap5()) dispatch(element, name, value, properties);
    return value;
  };
  // Bootstrap 5 tells the handlers of jQuery first and then the page itself: addEventListener hears the same event.
  const dispatch = (element, name, value, properties) => {
    if (value.isImmediatePropagationStopped()) return;
    const native = new Event(name, { bubbles: !value.isPropagationStopped(), cancelable: true });
    Object.assign(native, properties);
    if (value.isDefaultPrevented()) native.preventDefault();
    element.dispatchEvent(native);
    if (native.defaultPrevented) value.preventDefault();
  };
  // Options from data-* (Bootstrap 3) or data-bs-* (Bootstrap 5) attributes, converted as jQuery .data() does. A
  // Bootstrap 5 site reads data-bs-* only.
  const dataOptions = (element, names, $ = globalThis.jQuery) => {
    const values = $(element).data();
    const result = {};
    for (const name of names) {
      const own = values['bs' + name[0].toUpperCase() + name.slice(1)];
      const value = platformBootstrap5() ? own : (values[name] ?? own);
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
  // A trigger's targets: data-target/data-bs-target (the second alone on a Bootstrap 5 site), else the #fragment of href.
  const targetsOf = (trigger) => {
    let selector =
      (!platformBootstrap5() && trigger.getAttribute('data-target')) || trigger.getAttribute('data-bs-target'); // NOSONAR: actual attributes exclude inherited dataset values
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
  // Markup that carries the attributes of both versions belongs to the version of the site.
  const BOTH_VERSIONS =
    '[data-toggle][data-bs-toggle],[data-dismiss][data-bs-dismiss],[data-backdrop][data-bs-backdrop]';
  // The markup of Bootstrap 5, or any element of a Bootstrap 5 site.
  const usesV5 = (element) =>
    platformBootstrap5() ||
    (element.matches('[data-bs-backdrop],[data-bs-toggle],[data-bs-dismiss]') &&
      !(platformBootstrap3() && element.matches(BOTH_VERSIONS)));
  const setShown = (element, shown) => {
    // Bootstrap 5 carries "show" only, no hidden attribute and no aria-hidden while shown.
    const bs5 = usesV5(element);
    if (!bs5) element.hidden = !shown;
    element.classList.toggle('in', shown && !bs5);
    element.classList.toggle('show', shown);
    if (shown && bs5) element.removeAttribute('aria-hidden');
    else element.setAttribute('aria-hidden', String(!shown));
  };
  // Tooltips and popovers follow Bootstrap 3.4.1's Tooltip and Popover classes: the same template, classes, placement,
  // options and methods, so that the stylesheet of the site paints them and scripts can patch the constructor.
  const HINT_TRANSITION = 150;
  const HINT_TAGS = new Map(
    Object.entries({
      a: ['target', 'href', 'title', 'rel'],
      img: ['src', 'alt', 'title', 'width', 'height'],
    }),
  );
  for (const tag of 'area b br col code div em hr h1 h2 h3 h4 h5 h6 i li ol p pre s small span sub sup strong u ul'.split(
    ' ',
  ))
    HINT_TAGS.set(tag, []);
  const HINT_ATTRIBUTES = new Set(['class', 'dir', 'id', 'lang', 'role']);
  const HINT_ADDRESSES = new Set('background cite href itemtype longdesc poster src xlink:href'.split(' '));
  const HINT_ADDRESS = /^(?:(?:https?|mailto|ftp|tel|file):|[^&:/?#]*(?:[/?#]|$))/i;
  const HINT_DATA =
    /^data:(?:image\/(?:bmp|gif|jpeg|jpg|png|tiff|webp)|video\/(?:mpeg|mp4|ogg|webm)|audio\/(?:mp3|oga|ogg|opus));base64,[a-z\d+/]+=*$/i;
  const SANITIZER_OPTIONS = new Set(['sanitize', 'whiteList', 'sanitizeFn']);
  /** Bootstrap 3.4.1's sanitizer: elements and attributes that its default list does not name are removed. */
  function sanitizeHint(html, { whiteList, sanitizeFn }) {
    if (!html) return html;
    if (typeof sanitizeFn === 'function') return sanitizeFn(html);
    const own = (key) => (whiteList && Object.hasOwn(whiteList, key) ? whiteList[key] : undefined);
    const tags = (name) => (whiteList ? own(name) : HINT_TAGS.get(name));
    const shared = whiteList ? (own('*') ?? []) : [...HINT_ATTRIBUTES, /^aria-[\w-]*$/i];
    const { body } = document.implementation.createHTMLDocument('sanitization');
    body.innerHTML = html;
    for (const element of body.querySelectorAll('*')) {
      const allowed = tags(element.nodeName.toLowerCase());
      if (!allowed) {
        element.remove();
        continue;
      }
      const rules = [...shared, ...allowed];
      for (const { name, value } of Array.from(element.attributes)) {
        const listed =
          rules.includes(name) && (!HINT_ADDRESSES.has(name) || HINT_ADDRESS.test(value) || HINT_DATA.test(value));
        if (!listed && (rules.includes(name) || !rules.some((rule) => rule instanceof RegExp && rule.test(name))))
          element.removeAttribute(name);
      }
    }
    return body.innerHTML;
  }
  const HINT_DEFAULTS = {
    animation: true,
    placement: 'top',
    selector: false,
    trigger: 'hover focus',
    title: '',
    delay: 0,
    html: false,
    container: false,
    viewport: { selector: 'body', padding: 0 },
    sanitize: true,
    sanitizeFn: null,
    whiteList: null,
  };
  const HINT_KINDS = {
    tooltip: {
      defaults: {
        ...HINT_DEFAULTS,
        template:
          '<div class="tooltip" role="tooltip"><div class="tooltip-arrow"></div><div class="tooltip-inner"></div></div>',
      },
      arrow: '.tooltip-arrow',
      shown: 'in',
      side: (placement) => placement,
    },
    popover: {
      defaults: {
        ...HINT_DEFAULTS,
        placement: 'right',
        trigger: 'click',
        content: '',
        template:
          '<div class="popover" role="tooltip"><div class="arrow"></div><h3 class="popover-title"></h3><div class="popover-content"></div></div>',
      },
      arrow: '.arrow',
      title: '.popover-title',
      content: '.popover-content',
      shown: 'in',
      side: (placement) => placement,
    },
  };
  // Bootstrap 5 names the parts differently. Its class is the same on every side; the side is an attribute, and a
  // transform moves the box from a corner of the page (recorded 2027-01-01 on an enhanced site).
  const sideV5 = (kind) => () => `bs-${kind}-auto`;
  const INSETS_V5 = { top: 'auto auto 0px 0px', left: '0px 0px auto auto' };
  const HINT_KINDS_V5 = {
    tooltip: { ...HINT_KINDS.tooltip, shown: 'show', side: sideV5('tooltip') },
    popover: {
      ...HINT_KINDS.popover,
      defaults: {
        ...HINT_KINDS.popover.defaults,
        template:
          '<div class="popover" role="tooltip"><div class="popover-arrow"></div><h3 class="popover-header"></h3><div class="popover-body"></div></div>',
      },
      arrow: '.popover-arrow',
      title: '.popover-header',
      content: '.popover-body',
      shown: 'show',
      side: sideV5('popover'),
      gap: 8,
    },
  };
  // A page without a Bootstrap stylesheet still gets a readable box.
  const HINT_FALLBACK =
    'position:absolute;z-index:1080;max-width:24rem;padding:.5rem;color:#222;background:#fff;border:1px solid #777;border-radius:.25rem;box-shadow:0 2px 6px #0003;';
  const SIDES = ['top', 'bottom', 'left', 'right'];
  const called = (value, element) => (typeof value === 'function' ? value.call(element) : value);
  function createHint(type, $) {
    const v5 = platformBootstrap5();
    const parts = (v5 ? HINT_KINDS_V5 : HINT_KINDS)[type];
    const titleAttribute = v5 ? 'data-bs-original-title' : 'data-original-title';
    class Hint {
      static VERSION = v5 ? '5.2.2' : '3.4.1';
      static TRANSITION_DURATION = HINT_TRANSITION;
      static DEFAULTS = parts.defaults;
      constructor(element, options) {
        this.init(type, element, options);
      }
      init(name, element, options) {
        this.enabled = true;
        this.type = name;
        this.timeout = null;
        this.hoverState = null;
        this.$element = $(element);
        this.options = this.getOptions(options);
        const { viewport, trigger, selector } = this.options;
        const area =
          typeof viewport === 'function' ? viewport.call(this, this.$element) : (viewport?.selector ?? viewport);
        this.$viewport = viewport && $(document).find(area);
        this.inState = { click: false, hover: false, focus: false };
        for (const way of trigger.split(' ')) {
          if (way === 'click') this.$element.on('click.' + name, selector, (event) => this.toggle(event));
          else if (way !== 'manual') {
            const [enter, leave] = way === 'hover' ? ['mouseenter', 'mouseleave'] : ['focusin', 'focusout'];
            this.$element.on(enter + '.' + name, selector, (event) => this.enter(event));
            this.$element.on(leave + '.' + name, selector, (event) => this.leave(event));
          }
        }
        if (selector) this.delegated = { ...options, trigger: 'manual', selector: '' };
        else this.fixTitle();
      }
      getDefaults() {
        return this.constructor.DEFAULTS;
      }
      getOptions(options) {
        const attributes = {};
        for (const [key, value] of Object.entries(this.$element.data())) {
          const name = /^bs[A-Z]/.test(key) ? key[2].toLowerCase() + key.slice(3) : key;
          // Markup cannot switch the sanitizer off.
          if (!SANITIZER_OPTIONS.has(name)) attributes[name] = value;
        }
        const result = { ...this.getDefaults(), ...attributes, ...options };
        if (typeof result.delay === 'number') result.delay = { show: result.delay, hide: result.delay };
        if (result.sanitize) result.template = sanitizeHint(result.template, result);
        return result;
      }
      /** The instance of the element that an event names; a delegated one is created on its first event. */
      self(event) {
        if (!event?.currentTarget) return this;
        const $target = $(event.currentTarget);
        const existing = $target.data('bs.' + this.type);
        if (existing) return existing;
        const hint = new this.constructor(event.currentTarget, this.delegated);
        $target.data('bs.' + this.type, hint);
        return hint;
      }
      enter(event) {
        const self = this.self(event);
        if (event?.type) self.inState[event.type === 'focusin' ? 'focus' : 'hover'] = true;
        if (self.tip().hasClass(parts.shown) || self.hoverState === 'in') {
          self.hoverState = 'in';
          return;
        }
        self.change('in', 'show');
      }
      leave(event) {
        const self = this.self(event);
        if (event?.type) self.inState[event.type === 'focusout' ? 'focus' : 'hover'] = false;
        if (!self.isInStateTrue()) self.change('out', 'hide');
      }
      change(state, action) {
        clearTimeout(this.timeout);
        this.hoverState = state;
        const delay = this.options.delay?.[action];
        if (!delay) return void this[action]();
        this.timeout = setTimeout(() => {
          if (this.hoverState === state) this[action]();
        }, delay);
      }
      isInStateTrue() {
        return Object.values(this.inState).includes(true);
      }
      show() {
        const [element] = this.$element;
        if (!this.hasContent() || !this.enabled) return;
        const showing = event(element, 'show.bs.' + this.type, undefined, $);
        if (showing.isDefaultPrevented() || !element.isConnected) return;
        const $tip = this.tip();
        const [tip] = $tip;
        this.setContent();
        tip.id = this.getUID(this.type);
        element.setAttribute('aria-describedby', tip.id);
        if (v5) this.placeV5($tip);
        else {
          if (this.options.animation) $tip.addClass('fade');
          const placement = this.place($tip);
          this.applyPlacement(
            this.getCalculatedOffset(placement, this.getPosition(), tip.offsetWidth, tip.offsetHeight),
            placement,
          );
        }
        this.afterTransition($tip, () => {
          const state = this.hoverState;
          if (this.$element) event(this.$element[0], 'shown.bs.' + this.type, undefined, $);
          this.hoverState = null;
          if (state === 'out') this.leave();
        });
      }
      /** The side that the options ask for, and whether another one may take its place. */
      askedSide(tip) {
        const { placement } = this.options;
        const asked = typeof placement === 'function' ? placement.call(this, tip, this.$element[0]) : String(placement);
        const auto = /\s?auto?\s?/i;
        const free = auto.test(asked);
        return { side: free ? asked.replace(auto, '') || 'top' : asked, free, any: asked === 'auto' };
      }
      /** Puts the tip into the page and returns the side on which it is shown. */
      place($tip) {
        const { container } = this.options;
        const { side: given, free } = this.askedSide($tip[0]);
        let side = given;
        $tip
          .detach()
          .css({ top: 0, left: 0, display: 'block' })
          .addClass(parts.side(side))
          .data('bs.' + this.type, this);
        if (container) $tip.appendTo($(document).find(container));
        else $tip.insertAfter(this.$element);
        if (getComputedStyle($tip[0]).position === 'static') $tip[0].style.cssText += HINT_FALLBACK;
        event(this.$element[0], 'inserted.bs.' + this.type, undefined, $);
        if (!free) return side;
        side = this.freeSide(side, $tip[0]);
        $tip.removeClass(parts.side(given)).addClass(parts.side(side));
        return side;
      }
      /** Puts the tip into the page as Bootstrap 5 does: at the end of the body, unless a container is given. */
      placeV5($tip) {
        const [tip] = $tip;
        const { container, animation } = this.options;
        const asked = this.askedSide(tip);
        tip.removeAttribute('style');
        $tip
          .detach()
          .addClass([parts.side(), called(this.options.customClass, this.$element[0])].filter(Boolean).join(' '))
          .toggleClass('fade', Boolean(animation))
          .data('bs.' + this.type, this)
          .appendTo($(document).find(container || 'body'));
        // The stylesheet of Bootstrap 5 gives the tip its layer and leaves the position to the script.
        if (getComputedStyle(tip).zIndex === 'auto') tip.style.cssText = HINT_FALLBACK;
        // The arrow takes no room in the tip.
        const [arrow] = this.arrow();
        if (arrow) arrow.style.cssText = 'position: absolute;';
        event(this.$element[0], 'inserted.bs.' + this.type, undefined, $);
        let { side } = asked;
        if (asked.any && this.roomiestOnRight(tip)) side = 'right';
        else if (asked.free) side = this.freeSide(side, tip);
        tip.dataset.popperPlacement = side;
        Object.assign(tip.style, {
          position: 'absolute',
          inset: INSETS_V5[side] ?? '0px auto auto 0px',
          margin: '0px',
          transform: 'none',
        });
        const { width, height } = tip.getBoundingClientRect();
        const offset = this.getCalculatedOffset(side, this.getPosition(), width, height);
        const delta = this.getViewportAdjustedDelta(side, offset, width, height);
        const corner = $tip.offset();
        const left = Math.round(offset.left + delta.left - corner.left);
        const top = Math.round(offset.top + delta.top - corner.top);
        tip.style.transform = `translate(${left}px, ${top}px)`;
        if (arrow) this.placeArrowV5(arrow, tip, side, delta);
        $tip.addClass(parts.shown);
      }
      /** Recorded for "auto": the right side, where it had the most room. Elsewhere "auto" stays as on Bootstrap 3. */
      roomiestOnRight({ offsetWidth, offsetHeight }) {
        const { top, right, bottom, left } = this.$element[0].getBoundingClientRect();
        const { clientWidth, clientHeight } = document.documentElement;
        const others = [top - offsetHeight, clientHeight - bottom - offsetHeight, left - offsetWidth];
        return clientWidth - right - offsetWidth > Math.max(...others);
      }
      /** The arrow stands in the middle of its edge; where the tip was moved inside the page, it stays at the element. */
      placeArrowV5(arrow, tip, side, delta) {
        const vertical = /top|bottom/.test(side);
        arrow.style[vertical ? 'left' : 'top'] = '0px';
        const room = vertical ? tip.clientWidth - arrow.offsetWidth : tip.clientHeight - arrow.offsetHeight;
        const moved = Math.round(Math.max(0, Math.min(room / 2 - (vertical ? delta.left : delta.top), room)));
        arrow.style.transform = vertical ? `translate(${moved}px, 0px)` : `translate(0px, ${moved}px)`;
      }
      freeSide(side, { offsetWidth, offsetHeight }) {
        const position = this.getPosition();
        const area = this.getPosition(this.$viewport);
        if (side === 'bottom' && position.bottom + offsetHeight > area.bottom) return 'top';
        if (side === 'top' && position.top - offsetHeight < area.top) return 'bottom';
        if (side === 'right' && position.right + offsetWidth > area.width) return 'left';
        if (side === 'left' && position.left - offsetWidth < area.left) return 'right';
        return side;
      }
      getPosition($element = this.$element) {
        const [element] = $element;
        const body = element.tagName === 'BODY';
        // As Bootstrap 3.4.1: an SVG element keeps its place in the window, without the scroll position of the page.
        const svg = element instanceof SVGElement;
        return {
          ...element.getBoundingClientRect().toJSON(),
          scroll: body ? document.documentElement.scrollTop || document.body.scrollTop : $element.scrollTop(),
          ...(body ? { width: $(globalThis).width(), height: $(globalThis).height(), top: 0, left: 0 } : {}),
          ...(body || svg ? {} : $element.offset()),
        };
      }
      getCalculatedOffset(side, { top, left, width, height }, tipWidth, tipHeight) {
        const gap = parts.gap ?? 0;
        const centre = left + width / 2 - tipWidth / 2;
        const middle = top + height / 2 - tipHeight / 2;
        if (side === 'bottom') return { top: top + height + gap, left: centre };
        if (side === 'top') return { top: top - tipHeight - gap, left: centre };
        if (side === 'left') return { top: middle, left: left - tipWidth - gap };
        return { top: middle, left: left + width + gap };
      }
      applyPlacement(offset, side) {
        const $tip = this.tip();
        const [tip] = $tip;
        const { offsetWidth: width, offsetHeight: height } = tip;
        const { marginTop, marginLeft } = getComputedStyle(tip);
        // The margins of the stylesheet hold the distance to the element.
        offset.top += Number.parseInt(marginTop, 10) || 0;
        offset.left += Number.parseInt(marginLeft, 10) || 0;
        const using = ({ top, left }) => $tip.css({ top: Math.round(top), left: Math.round(left) });
        $.offset.setOffset(tip, { using, ...offset }, 0);
        $tip.addClass(parts.shown);
        const { offsetWidth: shownWidth, offsetHeight: shownHeight } = tip;
        if (side === 'top' && shownHeight !== height) offset.top += height - shownHeight;
        const delta = this.getViewportAdjustedDelta(side, offset, shownWidth, shownHeight);
        if (delta.left) offset.left += delta.left;
        else offset.top += delta.top;
        const vertical = /top|bottom/.test(side);
        const moved = vertical ? delta.left * 2 - width + shownWidth : delta.top * 2 - height + shownHeight;
        $tip.offset(offset);
        this.replaceArrow(moved, vertical ? tip.offsetWidth : tip.offsetHeight, vertical);
      }
      replaceArrow(delta, dimension, isVertical) {
        this.arrow()
          .css(isVertical ? 'left' : 'top', 50 * (1 - delta / dimension) + '%')
          .css(isVertical ? 'top' : 'left', '');
      }
      getViewportAdjustedDelta(side, offset, width, height) {
        const delta = { top: 0, left: 0 };
        if (!this.$viewport) return delta;
        const padding = this.options.viewport?.padding ?? 0;
        const area = this.getPosition(this.$viewport);
        if (/right|left/.test(side)) {
          const top = offset.top - padding - area.scroll;
          const bottom = offset.top + padding - area.scroll + height;
          if (top < area.top) delta.top = area.top - top;
          else if (bottom > area.top + area.height) delta.top = area.top + area.height - bottom;
        } else {
          const left = offset.left - padding;
          const right = offset.left + padding + width;
          if (left < area.left) delta.left = area.left - left;
          else if (right > area.right) delta.left = area.left + area.width - right;
        }
        return delta;
      }
      fill($part, value) {
        if (!this.options.html) return void $part.text(value);
        if (typeof value !== 'string') return void $part.empty().append(value);
        $part.html(this.options.sanitize ? this.sanitizeHtml(value) : value);
      }
      setContent() {
        const $tip = this.tip();
        if (parts.content) {
          const $title = $tip.find(parts.title);
          this.fill($title, this.getTitle());
          // Content that is an element of the page is taken out, not destroyed: it can be shown again.
          const $content = $tip.find(parts.content);
          $content.children().detach();
          this.fill($content, this.getContent());
          if (!$title.html()) $title.hide();
        } else this.fill($tip.find('.tooltip-inner'), this.getTitle());
        $tip.removeClass(['fade', parts.shown, ...SIDES.map((side) => parts.side(side))].join(' '));
      }
      hide(callback) {
        const hiding = event(this.$element[0], 'hide.bs.' + this.type, undefined, $);
        if (hiding.isDefaultPrevented()) return undefined;
        const $tip = $(this.$tip);
        $tip.removeClass(parts.shown);
        this.afterTransition($tip, () => {
          if (this.hoverState !== 'in') $tip.detach();
          const owner = this.$element?.removeAttr('aria-describedby')[0];
          if (owner) event(owner, 'hidden.bs.' + this.type, undefined, $);
          callback?.();
        });
        this.hoverState = null;
        return this;
      }
      afterTransition($tip, done) {
        if ($tip.hasClass('fade')) setTimeout(done, HINT_TRANSITION);
        else done();
      }
      fixTitle() {
        const { $element } = this;
        const title = $element.attr('title');
        if (v5) {
          // Bootstrap 5 takes the title away (recorded 2027-01-01); an element without a text is named by it, as the
          // filter boxes of a list are.
          if (!title) return;
          if (!$element.attr('aria-label') && !$element.text().trim()) $element.attr('aria-label', title);
          $element.attr(titleAttribute, title).removeAttr('title');
          return;
        }
        if (title || typeof $element.attr('data-original-title') !== 'string')
          $element.attr('data-original-title', title || '').attr('title', '');
      }
      hasContent() {
        return this.getTitle() || (parts.content && this.getContent());
      }
      getTitle() {
        return this.$element.attr(titleAttribute) || called(this.options.title, this.$element[0]);
      }
      getContent() {
        return this.$element.attr('data-content') || called(this.options.content, this.$element[0]);
      }
      getUID(prefix) {
        let id;
        do
          id = prefix + Math.floor(Math.random() * 1e6); // NOSONAR: pseudo-random value for simulation, not a secret
        while (document.getElementById(id));
        return id;
      }
      tip() {
        this.$tip ??= $(this.options.template);
        if (this.$tip.length !== 1)
          throw new Error(this.type + ' `template` option must consist of exactly 1 top-level element!');
        return this.$tip;
      }
      arrow() {
        this.$arrow ??= this.tip().find(parts.arrow);
        return this.$arrow;
      }
      enable() {
        this.enabled = true;
      }
      disable() {
        this.enabled = false;
      }
      toggleEnabled() {
        this.enabled = !this.enabled;
      }
      toggle(event) {
        const self = this.self(event);
        let open = !self.tip().hasClass(parts.shown);
        if (event) {
          self.inState.click = !self.inState.click;
          open = self.isInStateTrue();
        }
        if (open) self.enter();
        else self.leave();
      }
      destroy() {
        clearTimeout(this.timeout);
        this.hide(() => {
          this.$element.off('.' + this.type).removeData('bs.' + this.type);
          this.$tip?.detach();
          this.$tip = this.$arrow = this.$viewport = this.$element = null;
        });
      }
      sanitizeHtml(html) {
        return sanitizeHint(html, this.options);
      }
    }
    if (v5) {
      const { setContent } = Hint.prototype;
      Object.assign(Hint.prototype, {
        // Disposal releases the element at once, even while a tip is fading. A later call can reuse it immediately.
        dispose() {
          clearTimeout(this.timeout);
          this.hoverState = null;
          forget(this.$element[0], this.type, $);
          this.$element.off('.' + this.type).removeAttr('aria-describedby');
          this.$tip?.remove();
          this.$tip = this.$arrow = this.$viewport = this.$element = null;
        },
        update() {},
        /** Texts by selector replace those of the options, also in a tip that is shown. */
        setContent(texts) {
          if (texts && typeof texts === 'object') {
            this.texts = texts;
            if (!this.tip().hasClass(parts.shown)) return;
          }
          const shown = this.tip().hasClass(parts.shown);
          setContent.call(this);
          for (const [selector, text] of Object.entries(this.texts ?? {})) this.fill(this.tip().find(selector), text);
          if (shown) this.tip().addClass(parts.shown);
        },
      });
    }
    // Plugins that extend Bootstrap's popover copy the methods of its prototype.
    for (const name of Object.getOwnPropertyNames(Hint.prototype))
      Object.defineProperty(Hint.prototype, name, { enumerable: name !== 'constructor' });
    const plugin = function (argument, ...rest) {
      return this.each(function () {
        const $this = $(this);
        let hint = $this.data('bs.' + type);
        if (!hint && /destroy|hide|dispose/.test(argument)) return;
        if (!hint) {
          hint = new Hint(this, typeof argument === 'object' ? argument : {});
          $this.data('bs.' + type, hint);
        }
        requireMethod(hint, argument);
        if (typeof argument === 'string') hint[argument](...rest);
      });
    };
    plugin.Constructor = Hint;
    return plugin;
  }
  const MODAL_DEFAULTS = { backdrop: true, keyboard: true, show: true };
  const MODAL_DISMISS_V3 = '[data-dismiss="modal"]';
  // The first modal that opens takes the page scrollbar away.
  const hidePageScrollbar = (width) => {
    if (document.body.classList.contains('modal-open')) return;
    document.body.style.overflow = 'hidden';
    if (width > 0) document.body.style.paddingRight = width + 'px';
  };
  const modal = {
    show(element, relatedTarget) {
      const state = instance(element, 'modal');
      const $ = state.$element.constructor;
      if (event(element, 'show.bs.modal', { relatedTarget }, $).isDefaultPrevented() || state.shown) return;
      state.shown = true;
      // Shown again during its fade-out: the pending hidden announcement is dropped and the modal stays shown.
      clearTimeout(state.hiddenTimer);
      const bs5 = usesV5(element);
      // Bootstrap 5 hides the page scrollbar and pads the body by its width (overflow: hidden; padding-right: 15px).
      const scrollbar = window.innerWidth - document.documentElement.clientWidth;
      if (bs5) hidePageScrollbar(scrollbar);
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
      if (!bs5 && platformBootstrap3()) {
        // Recorded 2027-01-01 on a standard site: "modal fade … in", display: block; padding-right: 15px, no aria-modal.
        element.classList.remove('show');
        if (scrollbar > 0 && element.scrollHeight <= document.documentElement.clientHeight)
          element.style.paddingRight = scrollbar + 'px';
      } else element.setAttribute('aria-modal', 'true');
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
      if (!platformBootstrap5()) state.$element.on('click.dismiss.bs.modal', MODAL_DISMISS_V3, state.dismiss);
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
      if (platformBootstrap3()) element.style.paddingRight = '';
      element.removeAttribute('aria-modal');
      // Bootstrap 5 drops the dialog role it set on show.
      if (usesV5(element)) element.removeAttribute('role');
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
  // Recorded 2027-01-01 on the two parts of a date and time picker: "collapse in" with aria-expanded, and a height of 0
  // while closed, on a standard site; "collapse show" and no such attribute on an enhanced one. Both leave an empty style.
  const markCollapsed = (element, shown) => {
    const bs5 = platformBootstrap5();
    if (!bs5 && !platformBootstrap3()) {
      setShown(element, shown);
      element.setAttribute('aria-expanded', String(shown));
      return;
    }
    element.hidden = false;
    element.classList.toggle(bs5 ? 'show' : 'in', shown);
    const bare = !element.hasAttribute('style');
    if (!bs5 || bare) element.style.height = '0px';
    if (bs5 ? bare : shown) element.style.height = '';
    if (!bs5) element.setAttribute('aria-expanded', String(shown));
    // The stylesheet of the site hides a closed part; without one the part is hidden here.
    if (!shown && getComputedStyle(element).display !== 'none') element.hidden = true;
  };
  // The open parts that the opening of one part closes: those of the same accordion (data-parent or data-bs-parent).
  const openSiblings = (element) => {
    const parent = globalThis.jQuery(document).find(instance(element, 'collapse')?.options?.parent ?? [])[0];
    if (!parent) return [];
    const panels = [...parent.children].filter((child) => child.classList.contains('panel'));
    const parts =
      panels.length || platformBootstrap3() ? panels.flatMap((panel) => [...panel.children]) : ownParts(parent);
    return parts.filter((part) => part !== element && collapseOpen(part));
  };
  const ownParts = (parent) => {
    const nested = new Set(parent.querySelectorAll(':scope .collapse .collapse'));
    return [...parent.querySelectorAll('.collapse')].filter((part) => !nested.has(part));
  };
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
      if (shown) for (const sibling of openSiblings(element)) collapse.set(sibling, false);
      markCollapsed(element, shown);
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
  const dropdownTarget = (toggle) => (usesV5(toggle) ? toggle : (toggle.parentElement ?? toggle));
  const dropdownOpen = (toggle) =>
    usesV5(toggle) ? toggle.classList.contains('show') : Boolean(toggle.parentElement?.classList.contains('open'));
  const dropdown = {
    show(element) {
      const bs5 = usesV5(element),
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
      const bs5 = usesV5(element),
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
  const tabItem = (tab) => (!usesV5(tab) && tab.parentElement?.tagName === 'LI' ? tab.parentElement : tab);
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
        if (!usesV5(candidate)) candidate.setAttribute('aria-expanded', String(active));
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
    modal(element, argument, relatedTarget, $) {
      const command = typeof argument === 'string' ? argument : null;
      const options = {
        ...MODAL_DEFAULTS,
        ...dataOptions(element, ['backdrop', 'keyboard', 'show'], $),
        ...(argument && typeof argument === 'object' ? argument : {}),
      };
      if (!instance(element, 'modal')) create(element, 'modal', { options }, $);
      if (command) modal[command]?.(element, relatedTarget);
      // Bootstrap 5 has no option "show": a call without a command only prepares the modal.
      else if (options.show && !platformBootstrap5()) modal.show(element, relatedTarget);
    },
    collapse(element, argument) {
      const command = typeof argument === 'string' ? argument : null;
      if (!instance(element, 'collapse')) {
        const options = {
          toggle: true,
          ...dataOptions(element, ['toggle', 'parent']),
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
        // Bootstrap 5 binds no click to the element of a call.
        if (!element.matches(DROPDOWN_TOGGLES) && !platformBootstrap5())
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
      } else if (typeof argument === 'string' && !platformBootstrap5()) {
        updateButtonText(element, argument, state, $);
      }
    },
  };
  // The commands that Bootstrap 5 has beside those of Bootstrap 3.
  const METHODS_V5 = { modal: ['handleUpdate'], dropdown: ['show', 'hide', 'update'] };
  // Bootstrap 5 refuses a command that it does not have.
  const requireMethod = (prototype, command) => {
    if (typeof command === 'string' && platformBootstrap5() && typeof prototype[command] !== 'function')
      throw new TypeError(`No method named "${command}"`);
  };
  /** Ends the instance of an element; the next call makes a new one. */
  function forget(element, name, $ = globalThis.jQuery) {
    const all = instances.get(element);
    if (all) delete all[name];
    $(element).removeData('bs.' + name);
    compat.bootstrap.discard?.(element, name);
  }
  const attach = ($) => {
    if (typeof $?.fn?.jquery !== 'string') return;
    for (const [name, run] of Object.entries(plugins)) {
      if ($.fn[name]) continue;
      /* NOSONAR: captures variables of the enclosing function */ function Constructor(element, options) {
        this.$element = $(element);
        this.options = options ?? {};
      }
      Constructor.VERSION = platformBootstrap5() ? '5.2.2' : '3.4.1';
      const methods = {
        modal: ['show', 'hide', 'toggle'],
        collapse: ['show', 'hide', 'toggle'],
        dropdown: ['toggle'],
        tab: ['show'],
        alert: ['close'],
        button: ['toggle'],
      }[name];
      if (platformBootstrap5()) methods.push(...(METHODS_V5[name] ?? []));
      for (const method of methods)
        Constructor.prototype[method] = function (relatedTarget) {
          run(this.$element[0], method, relatedTarget, $);
        };
      const plugin = function (argument, relatedTarget) {
        return this.each(function () {
          if (argument === 'dispose' && platformBootstrap5()) {
            forget(this, name, $);
            return;
          }
          // The button of Bootstrap 5 passes over a command other than "toggle".
          if (name !== 'button') requireMethod(Constructor.prototype, argument);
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
      plugin.Constructor = Constructor;
      register($, name, plugin);
    }
    for (const name of Object.keys(HINT_KINDS)) if (!$.fn[name]) register($, name, createHint(name, $));
  };
  function register($, name, plugin) {
    const previous = $.fn[name];
    plugin.__ppSimCompat = true;
    plugin.noConflict = () => {
      $.fn[name] = previous;
      return plugin;
    };
    $.fn[name] = plugin;
    if (!ownPlugins.has($)) ownPlugins.set($, {});
    ownPlugins.get($)[name] = plugin;
  }
  // Every jQuery copy the page installs gets the plugins and the data API handler.
  const attachAll = ($) => {
    attach($);
    bindDataApi($);
  };
  compat.bootstrapPlugins = attachAll;
  // The classes of bootstrap5-parts-compat.js act through this adapter.
  compat.bootstrap = { event };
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
    const buttonToggle = closestMarkup(source, '[data-toggle^="button"]', '[data-bs-toggle="button"]');
    if (!buttonToggle || !local('button', buttonToggle)) return false;
    const button = source.closest('.btn') ?? buttonToggle;
    own($, 'button', button, 'toggle');
    if (!source.matches('input[type="radio"],input[type="checkbox"]')) click.preventDefault();
    return true;
  }
  function handleDropdownCompatibilityClick(click, source, $) {
    const menuToggle = closestMarkup(source, '[data-toggle="dropdown"]', '[data-bs-toggle="dropdown"]');
    if (!menuToggle || !local('dropdown', menuToggle)) return false;
    click.preventDefault();
    own($, 'dropdown', menuToggle, 'toggle');
    return true;
  }
  function handleDismissCompatibilityClick(click, source, $) {
    // Elsewhere than on a Bootstrap 5 site the open modal itself listens for data-dismiss (see modal.show).
    const dismiss = source.closest('[data-bs-dismiss="modal"]');
    if (dismiss && (platformBootstrap5() || !dismiss.matches(MODAL_DISMISS_V3))) {
      if (!local('modal', dismiss)) return true;
      click.preventDefault();
      if (dismiss.matches('.disabled, :disabled, [disabled]:not([disabled="false"])')) return true;
      // Bootstrap 5's document handler accepts an explicit target, with the nearest modal as its fallback.
      const element = bootstrap5DismissTarget(dismiss);
      if (element) own($, 'modal', element, 'hide');
      return true;
    }
    const close = closestMarkup(source, '[data-dismiss="alert"]', '[data-bs-dismiss="alert"]');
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
      if (!instance(element, 'collapse')) {
        // Bootstrap 3 takes the accordion from the trigger, Bootstrap 5 from the part itself.
        const source = platformBootstrap5() || !dataOptions(toggle, ['parent']).parent ? element : toggle;
        create(element, 'collapse', { options: { toggle: false, ...dataOptions(source, ['parent']) } });
      }
      collapse.toggle(element);
    }
  }
  function handleModalCompatibilityClick(click, toggle, $) {
    if (toggle.tagName === 'A' || toggle.tagName === 'AREA') click.preventDefault();
    const element = targetsOf(toggle)[0];
    if (!element) return;
    // A first open takes the target's and the trigger's options; later clicks toggle. Bootstrap 5 always toggles.
    if (platformBootstrap5() || instance(element, 'modal')) own($, 'modal', element, 'toggle', toggle);
    else own($, 'modal', element, dataOptions(toggle, ['backdrop', 'keyboard', 'show']), toggle);
  }
  // A page of a Bootstrap 5 site loads the platform's BootstrapV5 bundles and no Bootstrap 3 data API: data-toggle and
  // data-dismiss are inert there for native and jQuery-triggered clicks alike (hosted capture, Bootstrap 5.2.2).
  // A Bootstrap 3 site page keeps the Bootstrap 3 data API, also when its own template loads a Bootstrap 5 bundle.
  function closestMarkup(source, v3, v5) {
    return source.closest(platformBootstrap5() ? v5 : `${v3},${v5}`);
  }
  function platformBootstrap5() {
    return Boolean(document.querySelector('script[src*=".BootstrapV5."]'));
  }
  // The platform's own Bootstrap 3 script; a page without either script keeps the classes of both versions.
  function platformBootstrap3() {
    return Boolean(document.querySelector('script[src*="/bootstrap.bundle-"]'));
  }
  function handleToggleCompatibilityClick(click, source, $) {
    const toggle = closestMarkup(source, '[data-toggle]', '[data-bs-toggle]');
    if (!toggle) return;
    const kind = (!platformBootstrap5() && toggle.getAttribute('data-toggle')) || toggle.getAttribute('data-bs-toggle'); // NOSONAR: actual attributes exclude inherited dataset values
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
      if (api && usesV5(api) && element.nodeName === 'A') return;
      triggeredTarget = target;
      queueMicrotask(() => {
        if (triggeredTarget === target) triggeredTarget = null;
      });
    }
    handleCompatibilityClick(click);
  };
  // Bootstrap 5 listens for its menu buttons while the click is on its way down (addEventListener with capture), so a
  // page handler that stops the click does not keep the menu shut. Bootstrap 3 hears only what reaches the document.
  document.addEventListener(
    'click',
    (click) => {
      const $ = globalThis.jQuery;
      const toggle = click.target instanceof Element && click.target.closest('[data-bs-toggle="dropdown"]');
      if (!$ || !toggle || !usesV5(toggle) || handledClicks.has(click) || click.target === triggeredTarget) return;
      if (handleDropdownCompatibilityClick(click, toggle, $)) handledClicks.add(click);
    },
    true,
  );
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
