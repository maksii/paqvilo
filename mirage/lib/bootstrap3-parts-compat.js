/* Local equivalents of the parts of Bootstrap 3.4.1 that bootstrap-plugins-compat.js does not hold: the carousel,
 * scrollspy and affix plugins with their data API, and the transition helper. Served in the platform's Bootstrap 3 bundle
 * only. Toolkit code that follows the public behaviour of the plugins: options, methods, classes, events and states. */
(() => {
  const $ = globalThis.jQuery;
  // Without the adapter (mirage.compat.bootstrapPlugins: false) the page brings a Bootstrap of its own. An object of the
  // site that only looks like jQuery gets no plugins.
  if (!$?.fn?.jquery || !globalThis.__ppSimCompat?.bootstrap) return;

  const TRANSITION = 'transitionend';
  $.fn.emulateTransitionEnd ??= function (duration) {
    let ended = false;
    this.one('bsTransitionEnd', () => {
      ended = true;
    });
    setTimeout(() => {
      if (!ended) this.trigger(TRANSITION);
    }, duration);
    return this;
  };
  // Bootstrap states the support, and its own event, once the document is ready.
  $(() => {
    $.support.transition ??= { end: TRANSITION };
    $.event.special.bsTransitionEnd ??= {
      bindType: TRANSITION,
      delegateType: TRANSITION,
      handle(event) {
        return $(event.target).is(this) ? event.handleObj.handler.apply(this, arguments) : undefined;
      },
    };
  });

  /** Registers a plugin whose instance is the element's data "bs.<name>"; `run` applies the argument of a call. */
  function register(name, Constructor, run) {
    if ($.fn[name]) return;
    const plugin = function (argument) {
      return this.each(function () {
        const $this = $(this);
        const options = typeof argument === 'object' ? argument : undefined;
        let instance = $this.data('bs.' + name);
        if (!instance) {
          instance = new Constructor(this, { ...Constructor.DEFAULTS, ...$this.data(), ...options });
          $this.data('bs.' + name, instance);
        }
        run(instance, argument);
      });
    };
    plugin.Constructor = Constructor;
    Constructor.VERSION = '3.4.1';
    plugin.noConflict = () => {
      delete $.fn[name];
      return plugin;
    };
    $.fn[name] = plugin;
  }
  const command = (instance, argument) => {
    if (typeof argument === 'string') instance[argument]();
  };

  class Carousel {
    static DEFAULTS = { interval: 5000, pause: 'hover', wrap: true, keyboard: true };
    static TRANSITION_DURATION = 600;
    constructor(element, options) {
      this.$element = $(element);
      this.$indicators = this.$element.find('.carousel-indicators');
      this.options = options;
      this.paused = this.sliding = this.interval = this.$active = this.$items = null;
      if (options.keyboard) this.$element.on('keydown.bs.carousel', (key) => this.keydown(key));
      if (options.pause === 'hover' && !('ontouchstart' in document.documentElement))
        this.$element
          .on('mouseenter.bs.carousel', (event) => this.pause(event))
          .on('mouseleave.bs.carousel', (event) => this.cycle(event));
    }
    keydown(key) {
      if (/input|textarea/i.test(key.target.tagName)) return;
      if (key.which === 37) this.prev();
      else if (key.which === 39) this.next();
      else return;
      key.preventDefault();
    }
    cycle(event) {
      if (!event) this.paused = false;
      clearInterval(this.interval);
      if (this.options.interval && !this.paused) this.interval = setInterval(() => this.next(), this.options.interval);
      return this;
    }
    pause(event) {
      if (!event) this.paused = true;
      if (this.$element.find('.next, .prev').length && $.support.transition) {
        this.$element.trigger($.support.transition.end);
        this.cycle(true);
      }
      this.interval = clearInterval(this.interval);
      return this;
    }
    getItemIndex(item) {
      this.$items = item.parent().children('.item');
      return this.$items.index(item || this.$active);
    }
    getItemForDirection(direction, active) {
      const index = this.getItemIndex(active);
      const last = this.$items.length - 1;
      if (!this.options.wrap && index === (direction === 'prev' ? 0 : last)) return active;
      return this.$items.eq((index + (direction === 'prev' ? -1 : 1)) % this.$items.length);
    }
    to(position) {
      this.$active = this.$element.find('.item.active');
      const index = this.getItemIndex(this.$active);
      if (position < 0 || position > this.$items.length - 1) return undefined;
      if (this.sliding) return this.$element.one('slid.bs.carousel', () => this.to(position));
      if (index === position) return this.pause().cycle();
      return this.slide(position > index ? 'next' : 'prev', this.$items.eq(position));
    }
    next() {
      return this.sliding ? undefined : this.slide('next');
    }
    prev() {
      return this.sliding ? undefined : this.slide('prev');
    }
    slide(type, next) {
      const $active = this.$element.find('.item.active');
      const $next = next ?? this.getItemForDirection(type, $active);
      if ($next.hasClass('active')) {
        this.sliding = false;
        return false;
      }
      const properties = { relatedTarget: $next[0], direction: type === 'next' ? 'left' : 'right' };
      const sliding = $.Event('slide.bs.carousel', properties);
      this.$element.trigger(sliding);
      if (sliding.isDefaultPrevented()) return undefined;
      this.sliding = true;
      const cycling = this.interval;
      if (cycling) this.pause();
      this.$indicators.find('.active').removeClass('active');
      this.$indicators.children().eq(this.getItemIndex($next)).addClass('active');
      this.change($active, $next, type, properties);
      if (cycling) this.cycle();
      return this;
    }
    change($active, $next, type, properties) {
      const slid = $.Event('slid.bs.carousel', properties);
      if (!$.support.transition || !this.$element.hasClass('slide')) {
        $active.removeClass('active');
        $next.addClass('active');
        this.sliding = false;
        this.$element.trigger(slid);
        return;
      }
      const { direction } = properties;
      $next.addClass(type);
      $next[0].getBoundingClientRect(); // The browser applies the start position before the movement begins.
      $active.addClass(direction);
      $next.addClass(direction);
      $active
        .one('bsTransitionEnd', () => {
          $next.removeClass([type, direction].join(' ')).addClass('active');
          $active.removeClass(['active', direction].join(' '));
          this.sliding = false;
          setTimeout(() => this.$element.trigger(slid), 0);
        })
        .emulateTransitionEnd(Carousel.TRANSITION_DURATION);
    }
  }
  register('carousel', Carousel, (carousel, argument) => {
    const given = typeof argument === 'object' ? argument : undefined;
    const { slide, interval } = { ...Carousel.DEFAULTS, ...carousel.$element.data(), ...given };
    const action = typeof argument === 'string' ? argument : slide;
    if (typeof argument === 'number') carousel.to(argument);
    else if (action) carousel[action]();
    else if (interval) carousel.pause().cycle();
  });
  // An href without what its line holds before the last "#" that a name follows to the end.
  function fragmentOf(href) {
    const at = href?.lastIndexOf('#', href.length - 2) ?? -1;
    if (at < 0 || /\s/.test(href.slice(at + 1))) return href;
    const before = href.slice(0, at);
    const line = Math.max(...['\n', '\r', '\u2028', '\u2029'].map((end) => before.lastIndexOf(end))) + 1;
    return href.slice(0, line) + href.slice(at);
  }
  $(document).on('click.bs.carousel.data-api', '[data-slide],[data-slide-to]', function (click) {
    const $this = $(this);
    const href = fragmentOf($this.attr('href'));
    const $target = $(document).find($this.attr('data-target') || href);
    if (!$target.hasClass('carousel')) return;
    const position = $this.attr('data-slide-to');
    const options = { ...$target.data(), ...$this.data() };
    if (position) options.interval = false;
    $.fn.carousel.call($target, options);
    if (position) $target.data('bs.carousel').to(Number(position));
    click.preventDefault();
  });

  class ScrollSpy {
    static DEFAULTS = { offset: 10 };
    constructor(element, options) {
      this.$body = $(document.body);
      this.$scrollElement = element === document.body ? $(globalThis) : $(element);
      this.options = options;
      this.selector = (options.target || '') + ' .nav li > a';
      this.offsets = [];
      this.targets = [];
      this.activeTarget = null;
      this.scrollHeight = 0;
      this.$scrollElement.on('scroll.bs.scrollspy', () => this.process());
      this.refresh();
      this.process();
    }
    getScrollHeight() {
      return (
        this.$scrollElement[0].scrollHeight ||
        Math.max(this.$body[0].scrollHeight, document.documentElement.scrollHeight)
      );
    }
    refresh() {
      const own = this.$scrollElement[0] !== globalThis;
      const base = own ? this.$scrollElement.scrollTop() : 0;
      this.scrollHeight = this.getScrollHeight();
      const sections = [];
      for (const link of this.$body.find(this.selector)) {
        const target = $(link).data('target') || $(link).attr('href');
        const $section = /^#./.test(target) ? $(target) : $();
        if ($section.is(':visible')) sections.push([$section[own ? 'position' : 'offset']().top + base, target]);
      }
      sections.sort((a, b) => a[0] - b[0]);
      this.offsets = sections.map(([top]) => top);
      this.targets = sections.map(([, target]) => target);
    }
    process() {
      const top = this.$scrollElement.scrollTop() + this.options.offset;
      const height = this.getScrollHeight();
      if (this.scrollHeight !== height) this.refresh();
      if (top >= this.options.offset + height - this.$scrollElement.height()) {
        const last = this.targets.at(-1);
        if (last !== this.activeTarget) this.activate(last);
        return;
      }
      if (this.activeTarget && top < this.offsets[0]) {
        this.activeTarget = null;
        this.clear();
        return;
      }
      const current = this.targets[this.offsets.findLastIndex((offset) => top >= offset)];
      if (current && current !== this.activeTarget) this.activate(current);
    }
    activate(target) {
      this.activeTarget = target;
      this.clear();
      const links = `${this.selector}[data-target="${target}"],${this.selector}[href="${target}"]`;
      let $active = $(links).parents('li').addClass('active');
      if ($active.parent('.dropdown-menu').length) $active = $active.closest('li.dropdown').addClass('active');
      $active.trigger('activate.bs.scrollspy');
    }
    clear() {
      $(this.selector).parentsUntil(this.options.target, '.active').removeClass('active');
    }
  }
  register('scrollspy', ScrollSpy, command);

  const AFFIX_CLASSES = 'affix affix-top affix-bottom';
  class Affix {
    static DEFAULTS = { offset: 0, target: globalThis };
    static RESET = AFFIX_CLASSES;
    constructor(element, options) {
      this.options = options;
      this.$target = $(options.target === globalThis ? globalThis : document.querySelector(options.target))
        .on('scroll.bs.affix.data-api', () => this.checkPosition())
        .on('click.bs.affix.data-api', () => this.checkPositionWithEventLoop());
      this.$element = $(element);
      this.affixed = this.unpin = this.pinnedOffset = null;
      this.checkPosition();
    }
    getState(scrollHeight, height, offsetTop, offsetBottom) {
      const scrollTop = this.$target.scrollTop();
      const { top } = this.$element.offset();
      const targetHeight = this.$target.height();
      if (offsetTop != null && this.affixed === 'top') return scrollTop < offsetTop ? 'top' : false;
      if (this.affixed === 'bottom') {
        const stays =
          offsetTop == null ? scrollTop + targetHeight <= scrollHeight - offsetBottom : scrollTop + this.unpin <= top;
        return stays ? false : 'bottom';
      }
      const first = this.affixed == null;
      const lower = (first ? scrollTop : top) + (first ? targetHeight : height);
      if (offsetTop != null && scrollTop <= offsetTop) return 'top';
      return offsetBottom != null && lower >= scrollHeight - offsetBottom ? 'bottom' : false;
    }
    getPinnedOffset() {
      if (this.pinnedOffset) return this.pinnedOffset;
      this.$element.removeClass(AFFIX_CLASSES).addClass('affix');
      this.pinnedOffset = this.$element.offset().top - this.$target.scrollTop();
      return this.pinnedOffset;
    }
    checkPositionWithEventLoop() {
      setTimeout(() => this.checkPosition(), 1);
    }
    /** The two distances that the option gives: one number for both, or a number or function for each. */
    distances() {
      const { offset } = this.options;
      if (typeof offset !== 'object') return [offset, offset];
      return [offset.top, offset.bottom].map((value) => (typeof value === 'function' ? value(this.$element) : value));
    }
    checkPosition() {
      if (!this.$element.is(':visible')) return;
      const height = this.$element.height();
      const [top, bottom] = this.distances();
      const scrollHeight = Math.max($(document).height(), $(document.body).height());
      const state = this.getState(scrollHeight, height, top, bottom);
      if (this.affixed !== state) {
        if (this.unpin != null) this.$element.css('top', '');
        const name = state ? 'affix-' + state : 'affix';
        const affixing = $.Event(name + '.bs.affix');
        this.$element.trigger(affixing);
        if (affixing.isDefaultPrevented()) return;
        this.affixed = state;
        this.unpin = state === 'bottom' ? this.getPinnedOffset() : null;
        this.$element
          .removeClass(AFFIX_CLASSES)
          .addClass(name)
          .trigger(name.replace('affix', 'affixed') + '.bs.affix');
      }
      if (state === 'bottom') this.$element.offset({ top: scrollHeight - height - bottom });
    }
  }
  register('affix', Affix, command);

  // The markup starts the plugins when the page has loaded.
  $(globalThis).on('load', () => {
    for (const element of document.querySelectorAll('[data-ride="carousel"]')) {
      const $carousel = $(element);
      $.fn.carousel.call($carousel, $carousel.data());
    }
    for (const element of document.querySelectorAll('[data-spy="scroll"]')) {
      const $spy = $(element);
      $.fn.scrollspy.call($spy, $spy.data());
    }
    for (const element of document.querySelectorAll('[data-spy="affix"]')) {
      const $spy = $(element);
      const data = $spy.data();
      const offset = { ...data.offset };
      if (data.offsetTop != null) offset.top = data.offsetTop;
      if (data.offsetBottom != null) offset.bottom = data.offsetBottom;
      $.fn.affix.call($spy, { ...data, offset });
    }
  });
})();
