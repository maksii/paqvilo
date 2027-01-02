/* Local equivalents of the jQuery plugins in the platform's postpreform bundle that have no file of their own: cookie,
 * pagination and the form plugin (ajaxSubmit, ajaxForm and the field helpers). Toolkit code that follows the public
 * behaviour of jquery.cookie, jQuery Bootstrap Pagination and jQuery Form 3.51: calls, options, events and results. */
(() => {
  const $ = globalThis.jQuery;
  if (!$?.fn?.jquery) return;

  // The name under which blockUI keeps jQuery's own fade.
  $.fn._fadeIn ??= $.fn.fadeIn;

  const cookieAttributes = ({ expires, path, domain, secure }) => {
    let until = expires;
    if (typeof expires === 'number') {
      until = new Date();
      until.setDate(until.getDate() + expires);
    }
    return [
      until ? `expires=${until.toUTCString()}` : '',
      path ? `path=${path}` : '',
      domain ? `domain=${domain}` : '',
      secure ? 'secure' : '',
    ].filter(Boolean);
  };
  /** Reads a cookie (null when there is none), or writes one; the value null removes it. */
  $.cookie ??= function (name, value, options) {
    const key = encodeURIComponent(name);
    if (arguments.length > 1 && (value === null || typeof value !== 'object')) {
      const settings = { ...options, ...(value === null ? { expires: -1 } : {}) };
      const text = settings.raw ? String(value) : encodeURIComponent(String(value));
      document.cookie = [`${key}=${text}`, ...cookieAttributes(settings)].join('; ');
      return document.cookie;
    }
    const entry = document.cookie.split('; ').find((cookie) => cookie.startsWith(key + '='));
    if (!entry) return null;
    const text = entry.slice(key.length + 1);
    return value?.raw ? text : decodeURIComponent(text);
  };

  const PAGINATION = {
    current_page: 1,
    total_pages: 1,
    next: '&gt;',
    prev: '&lt;',
    first: false,
    last: false,
    display_max: 8,
    ignore_single_page: true,
    no_turbolink: false,
  };
  const GAP = '..';
  const range = (from, to) => Array.from({ length: Math.floor(to - from) + 1 }, (_, index) => from + index);
  /** The entries of a pager: every page up to ten; above that the first, the last and those around the current one. */
  function pagerEntries({ current_page: current, total_pages: total, display_max: max }) {
    if (total <= 10) return range(1, total);
    const nearEnd = total - current < max - 1;
    const nearStart = current <= max - 1;
    let middle = range(current - max / 2, current + max / 2);
    if (nearEnd) middle = range(total - max, total);
    else if (nearStart) middle = range(2, max);
    const entries = [...new Set([1, ...(nearStart ? [] : [GAP]), ...middle])];
    if (!entries.includes(total)) entries.push(GAP, total);
    return entries;
  }
  class PaginationView {
    constructor(element, options) {
      this.el = element;
      this.settings = { ...PAGINATION, ...options };
      this.el.on('click', 'a', (click) => this.clicked(click));
      this.el.data('paginationView', this);
    }
    entry(page, text) {
      const v5 = Boolean(document.querySelector('script[src*=".BootstrapV5."]'));
      const numbered = page !== 0 && String(page) === String(text);
      const name = [globalThis.ResourceManager?.Pagination_Shortname, page].filter(Boolean).join(' ');
      const $link = $('<a href="#" role="button"></a>').attr('data-page', page).html(String(text));
      if (numbered) $link.attr('aria-label', name);
      if (this.settings.no_turbolink) $link.attr('data-no-turbolink', '1');
      const $item = $('<li></li>').append($link);
      if (v5) {
        $item.addClass('page-item');
        $link.addClass('page-link');
      }
      return $item;
    }
    render() {
      const { current_page: current, total_pages: total, first, prev, next, last } = this.settings;
      this.el.empty();
      if (total === 1 && this.settings.ignore_single_page) return;
      const entries = [
        [1, first],
        [current - 1, prev],
        ...pagerEntries(this.settings).map((page) => [page, page]),
        [current + 1, next],
        [total, last],
      ].filter(([, text]) => text);
      const $items = $(entries.map(([page, text]) => this.entry(page, text)[0]));
      for (const item of $items) {
        const page = item.firstChild.getAttribute('data-page'); // NOSONAR: the attribute is the contract
        $(item)
          .toggleClass('active', page === String(current))
          .toggleClass('disabled', [GAP, '0', String(total + 1)].includes(page));
      }
      if (current === 1 && first) $items.first().removeClass('active').addClass('disabled');
      if (current === total && last) $items.last().removeClass('active').addClass('disabled');
      const $list = $('<ul class="pagination"></ul>').append($items);
      this.el.append($('<div class="jquery-bootstrap-pagination"></div>').append($list));
    }
    isValidPage(page) {
      return page > 0 && page !== this.settings.current_page && page <= this.settings.total_pages;
    }
    clicked(click) {
      click.stopPropagation();
      const page = Number.parseInt($(click.target).attr('data-page'), 10);
      if (!this.isValidPage(page)) return;
      this.settings.callback?.(click, page);
      this.change(page);
    }
    change(value) {
      const page = Number.parseInt(value, 10);
      if (!this.isValidPage(page)) return;
      this.settings.current_page = page;
      this.render();
    }
  }
  $.fn.pagination ??= function (options) {
    return this.each(function () {
      new PaginationView($(this), options).render();
    });
  };

  if ($.fn.ajaxSubmit) return;
  const isButton = (field) => ['submit', 'image', 'reset', 'button'].includes(field.type);
  const isChoice = (field) => field.type === 'checkbox' || field.type === 'radio';
  const sends = (field) => {
    if (!field.name || field.disabled) return false;
    if (isChoice(field)) return field.checked;
    // A form sends the button that was clicked, and no other.
    return !isButton(field) || ((field.type === 'submit' || field.type === 'image') && field.form?.clk === field);
  };
  /** The value of a field: null for one that a form does not send, a list for a multiple choice. */
  $.fieldValue = function (field, successful = true) {
    if (successful && !sends(field)) return null;
    if (field.tagName !== 'SELECT') return $(field).val();
    if (field.selectedIndex < 0) return null;
    return field.type === 'select-one' ? field.value : Array.from(field.selectedOptions, (option) => option.value);
  };
  const clickPoint = ({ name }, form) => [
    { name: name + '.x', value: form.clk_x },
    { name: name + '.y', value: form.clk_y },
  ];
  function fieldEntries(field, elements) {
    const { name, type } = field;
    if (!name || field.disabled) return [];
    if (type === 'file') {
      elements?.push(field);
      return (field.files.length ? [...field.files] : ['']).map((value) => ({ name, value, type }));
    }
    const value = $.fieldValue(field, true);
    if (value === null || value === undefined) return [];
    elements?.push(field);
    if (Array.isArray(value)) return value.map((item) => ({ name, value: item }));
    return [{ name, value, type, required: field.required }];
  }
  const fieldTypes =
    /^(?:color|date|datetime|email|month|number|password|range|search|tel|text|time|url|week|textarea|file)$/i;
  const clearsHidden = (field, hidden) =>
    (hidden === true && field.type === 'hidden') || (typeof hidden === 'string' && $(field).is(hidden));
  function clearField(field, hidden) {
    if (isChoice(field)) field.checked = false;
    else if (field.tagName === 'SELECT') field.selectedIndex = -1;
    else if (fieldTypes.test(field.type) || clearsHidden(field, hidden)) field.value = '';
  }
  const clearFields = function (hidden) {
    return this.each(function () {
      clearField(this, hidden);
    });
  };
  $.fn.extend({
    attr2(...args) {
      const value = this.prop(...args);
      return value?.jquery || typeof value === 'string' ? value : this.attr(...args);
    },
    formToArray(semantic, elements) {
      const [form] = this;
      if (!form) return [];
      const entries = [];
      for (const field of form.elements) {
        if (field.type !== 'image') entries.push(...fieldEntries(field, elements));
        else if (semantic && form.clk === field && field.name && !field.disabled)
          entries.push({ name: field.name, value: field.value, type: field.type }, ...clickPoint(field, form));
      }
      const { clk } = form;
      if (!semantic && clk?.type === 'image' && clk.name && !clk.disabled)
        entries.push({ name: clk.name, value: $(clk).val() }, ...clickPoint(clk, form));
      return entries;
    },
    formSerialize(semantic) {
      return $.param(this.formToArray(semantic));
    },
    fieldSerialize(successful) {
      const entries = [];
      for (const field of this) {
        const value = field.name ? $.fieldValue(field, successful) : null;
        if (value !== null && value !== undefined)
          entries.push(...[value].flat().map((item) => ({ name: field.name, value: item })));
      }
      return $.param(entries);
    },
    fieldValue(successful) {
      return this.get().flatMap((field) => $.fieldValue(field, successful) ?? []);
    },
    clearForm(hidden) {
      return this.each(function () {
        $('input,select,textarea', this).clearFields(hidden);
      });
    },
    clearFields,
    clearInputs: clearFields,
    resetForm() {
      return this.each(function () {
        HTMLFormElement.prototype.reset.call(this);
      });
    },
    enable(enabled = true) {
      return this.each(function () {
        this.disabled = !enabled;
      });
    },
    selected(select = true) {
      return this.each(function () {
        if (isChoice(this)) this.checked = select;
        else if (this.tagName === 'OPTION') this.selected = select;
      });
    },
  });

  const formData = (entries, data) => {
    const body = new FormData();
    for (const { name, value } of entries) body.append(name, value);
    if (data)
      for (const pair of $.param(data).split('&').filter(Boolean)) {
        const [name, value = ''] = pair.replaceAll('+', ' ').split('=').map(decodeURIComponent);
        body.append(name, value);
      }
    return body;
  };
  /** The callbacks of a submit, each called with the form as its last argument. */
  function withForm($form, options) {
    const { success, error, complete, target, dataType, replaceTarget, context } = options;
    const done = [];
    if (options.resetForm) done.push(() => $form.resetForm());
    if (options.clearForm) done.push(() => $form.clearForm(options.includeHidden));
    if (!dataType && target)
      done.push(function (data, ...rest) {
        const $target = $(document).find(target)[replaceTarget ? 'replaceWith' : 'html'](data);
        if (success) $target.each((_, element) => success.call(element, data, ...rest));
      });
    else if (success) done.push(success);
    const passOn = (callback) =>
      callback &&
      function (...args) {
        return callback.call(context || this, ...args, $form);
      };
    return {
      ...options,
      success(data, status, request) {
        for (const callback of done) callback.call(context || this, data, status, request || $form, $form);
      },
      error: passOn(error),
      complete: passOn(complete),
    };
  }
  /** What an upload needs: the fields as multipart content, and the progress of the request. */
  function asUpload(options, entries, data) {
    const settings = { ...options, contentType: false, processData: false, cache: false, data: null };
    if (options.uploadProgress)
      settings.xhr = () => {
        const request = $.ajaxSettings.xhr();
        request.upload?.addEventListener('progress', (event) => {
          const { loaded, position, total, lengthComputable } = event;
          const done = loaded || position;
          options.uploadProgress(event, done, total, lengthComputable ? Math.ceil((done / total) * 100) : 0);
        });
        return request;
      };
    const { beforeSend } = options;
    settings.beforeSend = function (request, sent) {
      sent.data = options.formData ?? formData(entries, data);
      beforeSend?.call(this, request, sent);
    };
    return settings;
  }
  /** Sends the form without leaving the page. Every step can stop it: events with `veto`, callbacks with false. */
  $.fn.ajaxSubmit = function (argument = {}) {
    if (!this.length) return this;
    const given = typeof argument === 'function' ? { success: argument } : argument;
    const address = String(given.url || this.attr2('action') || '').trim() || location.href;
    const options = {
      success: $.ajaxSettings.success,
      ...given,
      url: address.split('#')[0],
      type: given.type || this.attr2('method') || $.ajaxSettings.type,
    };
    const veto = {};
    this.trigger('form-pre-serialize', [this, options, veto]);
    if (veto.veto || options.beforeSerialize?.(this, options) === false) return this;
    const entries = this.formToArray(options.semantic, []);
    const { data } = options;
    if (data) options.extraData = data;
    if (options.beforeSubmit?.(entries, this, options) === false) return this;
    this.trigger('form-submit-validate', [entries, this, options, veto]);
    if (veto.veto) return this;
    const files = this.find('input[type=file]:enabled')
      .get()
      .some((field) => field.value);
    const multipart = files || this.attr('enctype') === 'multipart/form-data';
    const traditional = options.traditional ?? $.ajaxSettings.traditional;
    const query = [$.param(entries, traditional), data ? $.param(data, traditional) : ''].filter(Boolean).join('&');
    const reads = options.type.toUpperCase() === 'GET';
    if (reads) options.url += (options.url.includes('?') ? '&' : '?') + query;
    options.data = reads ? null : query;
    const settings = withForm(this, options);
    this.data('jqxhr', $.ajax(multipart ? asUpload(settings, entries, data) : settings));
    this.trigger('form-submit-notify', [this, options]);
    return this;
  };
  const submitted = (event) => {
    if (event.isDefaultPrevented()) return;
    event.preventDefault();
    $(event.target).ajaxSubmit(event.data);
  };
  // The clicked button and the point of the click belong to what the form sends.
  const clicked = (event) => {
    const button = $(event.target).closest('[type=submit],[type=image]')[0];
    const form = event.currentTarget;
    if (!button) return;
    form.clk = button;
    if (button.type === 'image') {
      form.clk_x = event.offsetX ?? event.pageX - button.offsetLeft;
      form.clk_y = event.offsetY ?? event.pageY - button.offsetTop;
    }
    setTimeout(() => {
      form.clk = form.clk_x = form.clk_y = null;
    }, 100);
  };
  $.fn.ajaxForm = function (options = {}) {
    return this.ajaxFormUnbind().on('submit.form-plugin', options, submitted).on('click.form-plugin', options, clicked);
  };
  $.fn.ajaxFormUnbind = function () {
    return this.off('submit.form-plugin click.form-plugin');
  };
})();
