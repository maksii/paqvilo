/*
 * Local compatibility runtime for the managed Power Pages entity grid, lookup
 * modal, subgrid, associate dialog, notes and SharePoint document controls. It binds the
 * server-rendered native markup (div.entity-grid[data-view-layouts], .entity-lookup,
 * .entity-associate, .entity-notes, .entity-timeline, .sharepoint-grid) and uses the native JSON services under
 * /_services/... with the __RequestVerificationToken header. Requests are sent
 * through jQuery.ajax/XMLHttpRequest because authored scripts observe them there.
 * Events: "loaded" (bubbling, after rows render), "refresh" and "metafilter".
 */
(() => {
  'use strict';
  if (globalThis.__ppNativeGridRuntime) return;
  globalThis.__ppNativeGridRuntime = true;

  // Only a real jQuery (jQuery.fn.jquery is its version) carries the native grid events.
  const jq = () => (typeof globalThis.jQuery?.fn?.jquery === 'string' ? globalThis.jQuery : null);
  const esc = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const plain = (html) => {
    const div = document.createElement('div');
    div.innerHTML = String(html ?? '');
    return div.textContent.trim();
  };
  const ResourceManager = () => globalThis.ResourceManager || {};
  const resource = (key, fallback) => ResourceManager()[key] || fallback;
  // Browser-local date formatting with the site's .NET date patterns (body data-dateformat,
  // data-datetimeformat), as the platform grid renders <time> cells.
  const pad = (value, length = 2) => String(value).padStart(length, '0');
  const LANGUAGE_TAG = /^[a-z]{2,3}(-[a-z0-9]{1,8})*$/i;
  const NAME_OPTIONS = {
    MMMM: { month: 'long' },
    MMM: { month: 'short' },
    dddd: { weekday: 'long' },
    ddd: { weekday: 'short' },
  };
  // One formatter per language and name token, so the cell loop does not rebuild it. The page has one language.
  const nameFormatters = new Map();
  // A tag the pattern accepts but Intl refuses (for example en-a) falls back to en-US.
  function createNameFormatter(language, options) {
    try {
      return new Intl.DateTimeFormat(language, options);
    } catch {
      return new Intl.DateTimeFormat('en-US', options);
    }
  }
  function nameFormatter(language, token) {
    const key = `${language}|${token}`;
    if (!nameFormatters.has(key)) nameFormatters.set(key, createNameFormatter(language, NAME_OPTIONS[token]));
    return nameFormatters.get(key);
  }
  // Month and weekday names come from the page language; a missing or malformed tag falls back to en-US.
  function localName(date, token) {
    const language = globalThis.document?.documentElement?.lang ?? '';
    return nameFormatter(LANGUAGE_TAG.test(language) ? language : 'en-US', token).format(date);
  }
  // Literal text first (quoted or escaped), then the format letters; each letter run takes as many of its letter as the format allows.
  const FORMAT_TOKEN = new RegExp(
    [
      `'[^']*'`,
      '"[^"]*"',
      String.raw`\\.`,
      'y{1,4}',
      'M{1,4}',
      'd{1,4}',
      'H{1,2}',
      'h{1,2}',
      'm{1,2}',
      's{1,2}',
      'f{1,3}',
      't{1,2}',
    ].join('|'),
    'g',
  );
  function formatLocal(date, pattern) {
    const h = date.getHours();
    const year = date.getFullYear();
    const ms = date.getMilliseconds();
    const tokens = {
      yyyy: year,
      yyy: pad(year, 3),
      yy: pad(year % 100),
      y: year % 100,
      MM: pad(date.getMonth() + 1),
      M: date.getMonth() + 1,
      dd: pad(date.getDate()),
      d: date.getDate(),
      HH: pad(h),
      H: h,
      hh: pad(h % 12 || 12),
      h: h % 12 || 12,
      mm: pad(date.getMinutes()),
      m: date.getMinutes(),
      ss: pad(date.getSeconds()),
      s: date.getSeconds(),
      fff: pad(ms, 3),
      ff: pad(Math.floor(ms / 10)),
      f: Math.floor(ms / 100),
      tt: h < 12 ? 'AM' : 'PM',
      t: h < 12 ? 'A' : 'P',
    };
    return String(pattern).replaceAll(FORMAT_TOKEN, (token) => formatToken(token, date, tokens));
  }
  // Quoted text and backslash escapes are literal; name tokens are looked up only when used.
  function formatToken(token, date, tokens) {
    if (token.startsWith('\\')) return token.slice(1);
    if (token.startsWith("'") || token.startsWith('"')) return token.slice(1, -1);
    return NAME_OPTIONS[token] ? localName(date, token) : String(tokens[token]);
  }
  function isoLocal(date) {
    const offset = -date.getTimezoneOffset();
    const sign = offset < 0 ? '-' : '+';
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  }
  /** The site-formatted local text and ISO datetime of a DateTime grid value, or null without site formats. */
  function siteDate(attribute) {
    const body = document.body;
    const pattern =
      attribute.DateTimeFormat === 'DateOnly'
        ? (body?.getAttribute('data-dateformat') ?? null) // NOSONAR: actual attributes exclude inherited dataset values
        : (body?.getAttribute('data-datetimeformat') ?? null); // NOSONAR: actual attributes exclude inherited dataset values
    const match = /\/Date\((-?\d+)\)\//.exec(String(attribute.Value ?? ''));
    if (!pattern || !match) return null;
    if (attribute.DateTimeFormat === 'DateOnly') {
      const [year, month, day] = String(attribute.DisplayValue ?? '')
        .split('-')
        .map(Number);
      if (!year) return null;
      const date = new Date(year, month - 1, day);
      return { text: formatLocal(date, pattern), iso: String(attribute.DisplayValue) };
    }
    const date = new Date(Number(match[1]));
    return { text: formatLocal(date, pattern), iso: isoLocal(date) };
  }

  // ---- events
  function trigger(element, name, extra) {
    const $ = jq();
    if ($) $(element).trigger(name, extra === undefined ? [] : [extra]);
    else element.dispatchEvent(new CustomEvent(name, { bubbles: true, detail: extra }));
  }
  // The platform bundle binds grid controls with jQuery: a page's jQuery .trigger("click"),
  // which dispatches no native click on links, reaches them as well as a user's click.
  function onClick(element, handler) {
    const $ = jq();
    if ($) $(element).on('click', handler);
    else element.addEventListener('click', handler);
  }
  function on(element, name, handler) {
    const $ = jq();
    if ($) $(element).on(name, handler);
    // Without jQuery, trigger() dispatches the full Bootstrap-style name (show.bs.modal).
    else element.addEventListener(name, (event) => handler(event, event.detail));
  }
  // Native row action menus use position: fixed. This local adapter places them
  // when the dropdown opens, including when authored page layouts constrain the viewport:
  // - below its button when it fits, otherwise above or bounded to the visible viewport;
  // - left-to-right: left-aligned unless it would overflow the window;
  // - right-to-left: right-aligned;
  // - the toggle's aria-expanded follows the menu;
  // - Tab closes it, Up and Down move between its items, and scrolling the window closes it.
  function bindActionMenu(container) {
    if (!container) return;
    const menu = container.querySelector('.dropdown-menu');
    const sizing =
      menu &&
      Object.fromEntries(
        ['maxHeight', 'maxWidth', 'minWidth', 'overflowY', 'overflowX', 'boxSizing'].map((key) => [
          key,
          menu.style[key],
        ]),
      );
    on(container, 'show.bs.dropdown', () => {
      container.querySelector('.aria-exp')?.setAttribute('aria-expanded', 'true');
      if (!menu) return;
      const rect = container.getBoundingClientRect();
      // Measure the menu as displayed: it opens right after this event.
      const previous = menu.style.display;
      Object.assign(menu.style, sizing);
      menu.style.display = 'block';
      const viewport = window.visualViewport;
      const edge = document.documentElement.clientWidth || window.innerWidth;
      const gap = 4;
      const leftEdge = (viewport?.offsetLeft || 0) + gap;
      const topEdge = (viewport?.offsetTop || 0) + gap;
      const rightEdge = leftEdge + (viewport?.width || edge) - gap * 2;
      const bottomEdge = topEdge + (viewport?.height || window.innerHeight) - gap * 2;
      const style = getComputedStyle(menu);
      const marginTop = Number.parseFloat(style.marginTop) || 0;
      const marginBottom = Number.parseFloat(style.marginBottom) || 0;
      const marginLeft = Number.parseFloat(style.marginLeft) || 0;
      const marginRight = Number.parseFloat(style.marginRight) || 0;
      const maxHeight = Math.max(1, bottomEdge - topEdge);
      const maxWidth = Math.max(1, rightEdge - leftEdge);
      if (menu.offsetHeight > maxHeight) {
        menu.style.boxSizing = 'border-box';
        menu.style.maxHeight = `${maxHeight}px`;
        menu.style.overflowY = 'auto';
      }
      if (menu.offsetWidth > maxWidth) {
        menu.style.boxSizing = 'border-box';
        menu.style.minWidth = '0';
        menu.style.maxWidth = `${maxWidth}px`;
        menu.style.overflowX = 'auto';
      }
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;
      const below = rect.bottom + marginTop;
      const above = rect.top - height - marginBottom;
      const top = below + height > bottomEdge && rect.top - topEdge > bottomEdge - rect.bottom ? above : below;
      menu.style.top = `${Math.max(topEdge, Math.min(top, bottomEdge - height)) - marginTop}px`;
      const rtl = document.documentElement.getAttribute('dir') === 'rtl';
      let left = rtl ? rect.right - width - marginRight : rect.left + marginLeft;
      if (!rtl && left + width > rightEdge) left = rect.right - width - marginRight;
      if (rtl && left < leftEdge) left = rect.left + marginLeft;
      left = Math.max(leftEdge, Math.min(left, rightEdge - width));
      menu.style.left = rtl ? 'auto' : `${left - marginLeft}px`;
      menu.style.right = rtl ? `${edge - left - width - marginRight}px` : 'auto';
      menu.style.display = previous;
      container.__ppMenuScrollPosition = { x: window.scrollX, y: window.scrollY };
    });
    on(container, 'hide.bs.dropdown', () =>
      container.querySelector('.aria-exp')?.setAttribute('aria-expanded', 'false'),
    );
    container.addEventListener('keydown', (event) => {
      const key = event.key;
      if (key === 'Tab') {
        trigger(container, 'hide.bs.dropdown');
        container.classList.remove('open', 'show');
      }
      if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const items = [...container.querySelectorAll('.dropdown-menu li:not(.disabled) a')].filter(
        (item) => item.getClientRects().length,
      );
      if (!items.length) return;
      let index = items.indexOf(event.target);
      if (key === 'ArrowUp' && index > 0) index--;
      if (key === 'ArrowDown' && index < items.length - 1) index++;
      items[Math.max(index, 0)].focus();
    });
  }
  function closeActionMenus(event) {
    for (const open of document.querySelectorAll('.entity-grid .dropdown.action.open')) {
      // A browser can dispatch an already-queued scroll after the click that
      // opens a menu. Smooth scrolling can also finish one CSS pixel away from
      // the measured position. Keep that rounding drift without resetting the
      // baseline, so cumulative movement still closes it. Resize always closes.
      const position = open.__ppMenuScrollPosition;
      if (
        event?.type === 'scroll' &&
        position &&
        Math.abs(position.x - window.scrollX) <= 1 &&
        Math.abs(position.y - window.scrollY) <= 1
      )
        continue;
      trigger(open, 'hide.bs.dropdown');
      open.classList.remove('open');
    }
  }
  window.addEventListener('scroll', closeActionMenus, { passive: true });
  window.addEventListener('resize', closeActionMenus, { passive: true });

  // ---- token and transport
  // The token reaches the grid one task after the shell resolves it, so a quick view frame that an
  // earlier token callback replaces navigates before the notes and grid loads.
  function token() {
    return new Promise((ready, reject) => {
      const resolve = (value) => setTimeout(() => ready(value), 0);
      const shell = globalThis.shell;
      if (shell && typeof shell.getTokenDeferred === 'function') {
        const deferred = shell.getTokenDeferred();
        if (deferred && typeof deferred.done === 'function') {
          deferred.done(resolve);
          if (typeof deferred.fail === 'function') deferred.fail(reject);
          return;
        }
        if (deferred && typeof deferred.then === 'function') return deferred.then(resolve, reject);
      }
      const input = document.querySelector('#antiforgerytoken input[name="__RequestVerificationToken"]');
      if (input) return resolve(input.value);
      reject(new Error('The anti-forgery token is unavailable.'));
    });
  }
  function errorOf(xhr, thrown) {
    let message = thrown || 'Error completing request.'; // NOSONAR: falsy inputs must also be defaulted
    try {
      if (/json/i.test(xhr?.getResponseHeader?.('content-type') || '')) {
        const body = JSON.parse(xhr.responseText);
        message = body?.InnerError?.Message || body?.Message || body?.error?.message || message;
      } else if (xhr?.statusText) message = xhr.statusText;
    } catch {
      /* keep the transport message */
    }
    const error = new Error(message);
    error.status = xhr?.status;
    return error;
  }
  // A visitor who is not signed in gets a refusal as 200, with the real status and the sign-in address in
  // X-Responded-JSON. The page leaves for that address and shows no message (recorded 2026-12-24, two runs), so the
  // promise of the request stays open.
  function leavesForSignIn(xhr) {
    let responded;
    try {
      responded = JSON.parse(xhr.getResponseHeader('x-responded-json') || '{}');
    } catch {
      return false;
    }
    if (![401, 403].includes(responded.status)) return false;
    location.assign(responded.headers?.location || '/SignIn');
    return true;
  }
  function sendJQueryPost($, url, body, value, { json, form, jsonType, multipart, global }) {
    return new Promise((resolve, reject) => {
      if (form) body.append('__RequestVerificationToken', value);
      const headers = form ? {} : { __RequestVerificationToken: value };
      let payload;
      if (!form) payload = JSON.stringify(body);
      else payload = multipart ? body : body.toString();
      let contentType = jsonType;
      if (multipart) contentType = false;
      else if (form) contentType = 'application/x-www-form-urlencoded; charset=UTF-8';
      $.ajax({
        type: 'POST',
        url,
        data: payload,
        contentType,
        processData: !form,
        dataType: json ? 'json' : undefined,
        headers,
        cache: false,
        global,
      })
        .done((data, _status, xhr) => {
          if (!leavesForSignIn(xhr)) resolve(data);
        })
        .fail((xhr, _status, thrown) => reject(errorOf(xhr, thrown)));
    });
  }
  function configureXhrPost(xhr, value, { form, jsonType }) {
    if (!form) xhr.setRequestHeader('Content-Type', jsonType);
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    if (!form) xhr.setRequestHeader('__RequestVerificationToken', value);
  }
  function completeXhrPost(xhr, resolve, reject, json) {
    if (leavesForSignIn(xhr)) return;
    if (xhr.status >= 200 && xhr.status < 300) {
      if (!json || !xhr.responseText) return resolve(null);
      try {
        resolve(JSON.parse(xhr.responseText));
      } catch (error) {
        reject(error);
      }
    } else reject(errorOf(xhr, xhr.statusText));
  }
  function sendXhrPost(url, body, value, { json, form, jsonType }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      configureXhrPost(xhr, value, { form, jsonType });
      xhr.onload = () => completeXhrPost(xhr, resolve, reject, json);
      xhr.onerror = () => reject(errorOf(xhr, 'Network error'));
      xhr.send(form ? body : JSON.stringify(body));
    });
  }
  function confirmFormWorkflow(row, button, body) {
    confirmFormDialog(row, button, body, '.modal-form-workflow', () => ({ workflowId: button.dataset.ppWorkflowId }));
  }
  /**
   * The workflow button of a basic form posts the request of a list's link and loads the page again (recorded 2026-12-24,
   * two runs). A button with a question asks it first. The question is HTML: it comes from the metadata of the site and
   * never from a visitor.
   */
  function runFormWorkflow(row, button, reference) {
    const run = async () => {
      try {
        await post(
          button.dataset.url,
          { workflow: { LogicalName: 'workflow', Id: button.dataset.workflowid }, entity: reference },
          { json: false },
        );
        location.reload();
      } catch (error) {
        notify(row, error.message);
      }
    };
    const question = button.dataset.modalConfirmation;
    const modal = question ? row.querySelector('.modal-run-workflow') : null;
    if (!modal) return run();
    modal.querySelector('.modal-body').innerHTML = richNoteHtml(question);
    const primary = modal.querySelector('.modal-footer button.primary');
    primary.onclick = async () => {
      if (primary.disabled) return;
      primary.disabled = true;
      await run();
      hideModal(modal);
      primary.disabled = false;
    };
    return showModal(modal);
  }
  // Resolve Case asks for the resolution subject and description in its dialog, then posts them with the action.
  function confirmResolveCase(row, button, body) {
    confirmFormDialog(row, button, body, '.modal-resolvecase', (modal) => ({
      resolution: {
        subject: modal.querySelector('.resolution-input')?.value ?? '',
        description: modal.querySelector('.resolution-description-input')?.value ?? '',
      },
    }));
  }
  // A bound form action confirmed in its own dialog (selector, matched by action index) posts the body that extra(modal) adds to.
  function confirmFormDialog(row, button, body, selector, extra) {
    if (!Number.isSafeInteger(body.actionIndex)) return;
    const modal = row.querySelector(`${selector}[data-pp-action-index="${body.actionIndex}"]`);
    const primary = modal?.querySelector('.modal-footer button.primary');
    const url = button.dataset.url;
    if (!primary || !url) return;
    primary.onclick = async () => {
      if (primary.disabled) return;
      primary.disabled = true;
      try {
        const result = await post(url, { ...body, ...extra(modal) });
        hideModal(modal);
        if (result.outcome?.type === 'redirect' && result.outcome.url) location.assign(result.outcome.url);
        else location.reload();
      } catch (error) {
        hideModal(modal);
        notify(row, error.message);
      } finally {
        primary.disabled = false;
      }
    };
    showModal(modal);
  }
  /**
   * entityform.js record actions (button.*-link in .form-custom-actions): Delete opens the
   * form's delete dialog whose primary button posts the record reference to the button URL;
   * Activate/Deactivate post it directly; Create related record posts to the button's (empty)
   * URL. Every success reloads the page.
   */
  function formActionClick(event) {
    const button = event.target.closest('button');
    event.preventDefault();
    const row = button.closest('.form-custom-actions');
    const control = row.closest('[id^="EntityFormControl_"]') || document;
    const reference = {
      LogicalName: control.querySelector('input[id$="_EntityFormView_EntityName"]')?.value ?? '',
      Id: (control.querySelector('input[id$="_EntityFormView_EntityID"]')?.value ?? '').replace(/[{}]/g, ''),
    };
    const formAction = button.dataset.ppFormAction;
    if (!formAction && button.classList.contains('workflow-link')) return runFormWorkflow(row, button, reference);
    const body = formAction
      ? {
          action: formAction,
          actionIndex: Number(button.dataset.ppActionIndex),
          recordId: reference.Id,
          values: {},
          query: Object.fromEntries(new URLSearchParams(location.search)),
          pageUrl: location.pathname + location.search,
        }
      : { entityReference: reference };
    if (formAction === 'workflow') return confirmFormWorkflow(row, button, body);
    if (formAction === 'resolve-case') return confirmResolveCase(row, button, body);
    // Qualify confirms first only when its dialog is drawn (an action with ShowModal 1, legacy entity-form.js).
    if (
      formAction === 'qualify-lead' &&
      row.querySelector(`.modal-qualify[data-pp-action-index="${body.actionIndex}"]`)
    )
      return confirmFormDialog(row, button, body, '.modal-qualify', () => ({}));
    if (formAction === 'update-pipeline-phase')
      return confirmFormDialog(row, button, body, '.modal-updatepipelinephase', (modal) => {
        const phase = modal.querySelector('.pipelinephase-input');
        return {
          pipeline: {
            salesStage: phase?.value ?? '',
            stepName: phase?.selectedOptions?.[0]?.textContent ?? '',
            description: modal.querySelector('.resolution-description-input')?.value ?? '',
          },
        };
      });
    const submit = () =>
      post(/* NOSONAR */ button.getAttribute('data-url') || location.href, body, { json: false }).then(
        // NOSONAR: read actual attributes, not inherited dataset properties
        // NOSONAR: actual attributes exclude inherited dataset values
        () => location.reload(),
        // A refusal closes the dialog and shows the message; the page stays (recorded 2026-12-24, two runs).
        (error) => {
          const dialog = row.querySelector('.modal-delete.in, .modal-delete.show');
          if (dialog) hideModal(dialog);
          notify(row, error.message);
        },
      );
    if (!button.classList.contains('delete-link')) return submit();
    const modal = row.querySelector('section.modal-delete, div.modal-delete');
    if (!modal) return submit();
    const primary = modal.querySelector('.modal-footer button.primary');
    if (primary) {
      primary.disabled = false;
      primary.onclick = () => {
        primary.disabled = true;
        void submit();
      };
    }
    showModal(modal);
  }
  document.addEventListener('click', (event) => {
    if (
      event.target.closest(
        '.form-custom-actions button.delete-link, .form-custom-actions button.activate-link, .form-custom-actions button.deactivate-link, .form-custom-actions button.create-related-record-link, .form-custom-actions button.form-workflow-link, .form-custom-actions button.workflow-link, .form-custom-actions button[data-pp-form-action]',
      )
    )
      void formActionClick(event);
  });
  /** POST JSON with the native headers; json=true parses the reply. */
  // jsonType: the JSON request's content type (the Bootstrap 5 notes control posts a bare application/json).
  // global: false raises no jQuery global ajax events (ajaxStart, ajaxComplete, ...), as the Bootstrap 5 grid load.
  function post(
    url,
    body,
    { json = true, form = false, jsonType = 'application/json; charset=utf-8', global = true } = {},
  ) {
    // form: the body is a URLSearchParams (urlencoded) or FormData (multipart) payload.
    const multipart = form && typeof FormData !== 'undefined' && body instanceof FormData;
    return token().then((value) => {
      const $ = jq();
      // A form post carries the token as a field (the platform's ajaxSafePost form path).
      if ($?.ajax) return sendJQueryPost($, url, body, value, { json, form, jsonType, multipart, global });
      if (form) body.append('__RequestVerificationToken', value);
      return sendXhrPost(url, body, value, { json, form, jsonType });
    });
  }
  // The platform's timeago phrases (jquery.timeago defaults) for a past instant.
  function timeAgo(date, now = Date.now()) {
    const seconds = Math.max(0, (now - date.getTime()) / 1000),
      minutes = seconds / 60,
      hours = minutes / 60,
      days = hours / 24,
      years = days / 365;
    if (seconds < 45) return 'less than a minute ago';
    if (seconds < 90) return 'about a minute ago';
    if (minutes < 45) return `${Math.round(minutes)} minutes ago`;
    if (minutes < 90) return 'about an hour ago';
    if (hours < 24) return `about ${Math.round(hours)} hours ago`;
    if (hours < 42) return 'a day ago';
    if (days < 30) return `${Math.round(days)} days ago`;
    if (days < 45) return 'about a month ago';
    if (days < 365) return `${Math.round(days / 30)} months ago`;
    if (years < 1.5) return 'about a year ago';
    return `${Math.round(years)} years ago`;
  }

  // ---- bootstrap modal (native Bootstrap when present)
  function showModal(modal) {
    const $ = jq();
    if ($?.fn.modal) {
      // Bootstrap 3 leaves aria-hidden alone; the platform's grids, lookups and notes mark
      // their dialog exposed on show.bs.modal and hidden again once it is hidden.
      $(modal)
        .off('.simModalAria')
        .on('show.bs.modal.simModalAria', () =>
          modal.hasAttribute('data-bs-backdrop') // NOSONAR: actual attributes exclude inherited dataset values
            ? modal.removeAttribute('aria-hidden')
            : modal.setAttribute('aria-hidden', 'false'),
        )
        .on('hidden.bs.modal.simModalAria', () => modal.setAttribute('aria-hidden', 'true'));
      $(modal).modal('show');
      return announceDialog(modal);
    }
    trigger(modal, 'show.bs.modal');
    modal.hidden = false;
    modal.style.display = 'block';
    modal.classList.add('in', 'show');
    modal.setAttribute('aria-hidden', 'false');
    modal.setAttribute('aria-modal', 'true');
    document.body.classList.add('modal-open');
    announceDialog(modal);
    trigger(modal, 'shown.bs.modal');
  }
  // The Bootstrap 5 bundle appends a status announcer to the body, after the backdrop, when a dialog
  // other than a lookup opens.
  function announceDialog(modal) {
    if (!document.querySelector('link[href*=".BootstrapV5."]') || modal.classList.contains('modal-lookup')) return;
    let announcer = document.getElementById('modal-status-announcer');
    if (!announcer) {
      announcer = document.createElement('div');
      for (const [name, value] of [
        ['id', 'modal-status-announcer'],
        ['role', 'status'],
        ['aria-live', 'polite'],
        ['aria-atomic', 'true'],
        ['class', 'sr-only'],
      ])
        announcer.setAttribute(name, value);
      document.body.append(announcer);
    }
    announcer.textContent = 'Dialog opened';
    // It leaves the page when the dialog closes.
    const drop = () => document.getElementById('modal-status-announcer')?.remove();
    const $ = jq();
    if ($) $(modal).one('hidden.bs.modal', drop);
    else modal.addEventListener('hidden.bs.modal', drop, { once: true });
  }
  function hideModal(modal) {
    const $ = jq();
    if ($?.fn.modal) return void $(modal).modal('hide');
    if (!modal.classList.contains('in')) return;
    trigger(modal, 'hide.bs.modal');
    modal.style.display = 'none';
    modal.classList.remove('in', 'show');
    modal.setAttribute('aria-hidden', 'true');
    modal.removeAttribute('aria-modal');
    if (!document.querySelector('.modal.in, .modal.show')) document.body.classList.remove('modal-open');
    trigger(modal, 'hidden.bs.modal');
  }
  document.addEventListener('click', (event) => {
    const $ = jq();
    if ($?.fn.modal) return;
    const dismiss = event.target.closest('[data-dismiss="modal"]');
    if (dismiss) {
      const modal = dismiss.closest('.modal');
      if (modal) hideModal(modal);
    }
  });

  // ---- notifications
  function notify(grid, message, kind = 'error') {
    const host = document.querySelector('#content-container, .page-heading') || grid.parentElement || document.body;
    let box = host.querySelector(':scope > .notifications');
    if (!box) {
      box = document.createElement('div');
      box.className = 'notifications';
      host.prepend(box);
    }
    // The platform stylesheet hides the box until a message shows it.
    box.style.display = 'block';
    const alert = document.createElement('div');
    alert.className =
      kind === 'error'
        ? 'notification alert alert-danger error alert-dismissible'
        : 'notification alert alert-success success alert-dismissible';
    alert.setAttribute('role', 'alert');
    alert.innerHTML = `<button type="button" class="close" data-dismiss="alert" aria-label="Close"><span aria-hidden="true">&times;</span></button>${kind === 'error' ? "<span class='fa fa-exclamation-triangle' aria-hidden='true'></span> " : ''}${esc(message)}`;
    alert.querySelector('.close').addEventListener('click', () => alert.remove());
    box.append(alert);
    if (kind !== 'error') setTimeout(() => alert.remove(), 5000);
  }

  // ---- layouts
  function parseLayouts(value) {
    if (!value) return [];
    try {
      return JSON.parse(value);
    } catch {
      try {
        return JSON.parse(decodeURIComponent(escape(atob(value)))); // NOSONAR: deprecated API kept for compatibility
      } catch {
        return [];
      }
    }
  }
  const withQuery = (url, params) => {
    const target = new URL(url, location.href);
    for (const [key, value] of Object.entries(params))
      if (value !== undefined && value !== null && value !== '') target.searchParams.append(key, value);
    return target.origin === location.origin ? target.pathname + target.search : target.href;
  };

  // ---- grid
  const ACTION = {
    Details: 1,
    Edit: 2,
    Insert: 3,
    Delete: 4,
    Associate: 5,
    Disassociate: 6,
    Workflow: 7,
    Download: 8,
    Deactivate: 17,
    Activate: 18,
  };
  // The table-specific record actions (legacy entity-grid.js): their row link class and when the record shows it
  // (StateCode, StatusCode), beside the Write privilege.
  const RECORD_ACTIONS = {
    9: { link: 'close-case-link', shows: (record) => record.StateCode === 0 },
    // Qualify confirms in the grid's qualify dialog, which the grid draws only for an action with ShowModal 1.
    10: { link: 'qualify-lead-link', shows: (record) => record.StateCode === 0, modal: '.modal-qualify' },
    11: { link: 'convert-quote-link', shows: (record) => record.StateCode === 1 },
    12: { link: 'convert-order-link', shows: (record) => record.StateCode !== 2 },
    13: { link: 'calculate-opportunity-link', shows: () => true },
    14: { link: 'resolve-case-link', shows: (record) => record.StateCode === 0, modal: '.modal-resolvecase' },
    15: { link: 'reopen-case-link', shows: (record) => record.StateCode !== 0 },
    16: { link: 'cancel-case-link', shows: (record) => record.StateCode === 0 },
    19: { link: 'activate-quote-link', shows: (record) => record.StateCode === 0 },
    20: {
      link: 'set-opportunity-on-hold-link',
      shows: (record) => record.StateCode === 0 && record.StatusCode !== 2,
    },
    21: { link: 'win-opportunity-link', shows: (record) => record.StateCode === 0 },
    22: { link: 'lose-opportunity-link', shows: (record) => record.StateCode === 0 },
    23: { link: 'generate-quote-from-opportunity-link', shows: (record) => record.StateCode === 0 },
    25: { link: 'reopen-opportunity-link', shows: (record) => record.StateCode !== 0 },
  };
  const RECORD_ACTION_LINKS = Object.values(RECORD_ACTIONS)
    .map(({ link }) => `, a.${link}`)
    .join('');

  class EntityGrid {
    constructor(element, { prepare = false } = {}) {
      this.element = element;
      element.__ppEntityGrid = this;
      // A lookup dialog grid announces its count under the lookup field's name.
      const lookup = element.closest('.entity-lookup');
      this.isLookup = Boolean(lookup);
      this.lookupField = lookup?.getAttribute('data-lookup-datafieldname') ?? null; // NOSONAR: actual attributes exclude inherited dataset values
      const $ = jq();
      const data = (name) => element.getAttribute(`data-${name}`);
      this.layouts = parseLayouts(data('view-layouts'));
      this.getUrl = data('get-url');
      this.updateUrl = data('update-url');
      this.deferLoading = data('defer-loading') === 'true';
      this.enableActions = data('enable-actions') === 'true';
      this.selectMode = data('select-mode') || 'None';
      this.gridClass = data('grid-class') || '';
      this.widthStyle = data('column-width-style') || 'Percent';
      this.selectedView = data('selected-view');
      // A dataset code component's list or subgrid: the grid draws its toolbar and the control reads the rows.
      this.pcfHost = element.dataset.pcfViewHost !== undefined;
      // Grids inside a Bootstrap 5 dialog (lookup, associate) and grids of a page that loads the
      // Bootstrap 5 platform bundles render the Bootstrap 5 toolbar, table and pagination.
      this.dialog = Boolean(element.closest('.modal[data-bs-backdrop]'));
      this.bs5 = this.dialog || Boolean(document.querySelector('script[src*=".BootstrapV5."]'));
      this.reference = {
        entity: data('ref-entity'),
        id: data('ref-id'),
        rel: data('ref-rel'),
        role: data('ref-rel-role'),
      };
      this.state = {
        page: 1,
        pages: 1,
        pageSize: null,
        sort: null,
        filter: null,
        metaFilter: null,
        selected: null,
        loading: null,
      };
      if ($) {
        $(element).data('entityGrid', this);
        $(element).data('totalRecordCount', 0);
      }
      on(element, 'refresh', (event) => {
        if (event.target !== element) return;
        void this.load(this.state.page || 1);
      });
      on(element, 'metafilter', (event, metaFilter) => {
        if (event.target !== element) return;
        this.state.metaFilter = typeof metaFilter === 'string' ? metaFilter : null;
        this.state.page = 1;
        void this.load(1);
      });
      const initialFilter = new URLSearchParams(location.search).get(
        this.layout?.Configuration?.FilterSettings?.FilterQueryStringParameterName || 'mf',
      );
      if (initialFilter) this.state.metaFilter = initialFilter;
      this.initialLoadPending = prepare && !this.deferLoading && !this.pcfHost;
      this.render(!prepare && !this.deferLoading);
    }

    get layout() {
      return (
        this.layouts.find(
          (layout) =>
            this.selectedView && String(layout.Id).toLowerCase().includes(String(this.selectedView).toLowerCase()),
        ) ?? this.layouts[0]
      );
    }
    // The list's own record filter: "user" when the view filters by the portal user's column,
    // "account" when it filters by the user's account column, else none.
    userFilter() {
      const config = this.config;
      if (config.FilterPortalUserAttributeName) return 'user';
      return config.FilterAccountAttributeName ? 'account' : null;
    }
    get config() {
      return this.layout?.Configuration ?? {};
    }
    lookupCreateFormId() {
      if (this.config.InsertActionLink?.Enabled !== true) return null;
      const lookup = this.element.closest('.entity-lookup');
      return lookup?.getAttribute('data-lookup-reference_entityformid')?.trim(); // NOSONAR: actual attributes exclude inherited dataset values
    }
    child(selector) {
      return [...this.element.children].find((node) => node.matches(selector));
    }

    render(load) {
      const layout = this.layout;
      if (this.isLookup) {
        const create = this.element.closest('.modal-lookup, section.modal')?.querySelector('.modal-footer .new-value');
        if (create) {
          create.hidden = !this.lookupCreateFormId();
          // Bootstrap 3's .btn display rule can override [hidden].
          create.style.display = create.hidden ? 'none' : '';
        }
      }
      if (!layout) {
        this.showMessage('.view-error');
        return;
      }
      if (this.pcfHost) {
        this.renderViewToolbar();
        return;
      }
      this.renderToolbar();
      this.renderTable();
      if (load) void this.load(1);
    }

    // The toolbar of a code component's list or subgrid: the view dropdown, drawn for two or more views whatever the
    // control declares, and an empty actions group (captured, paqvilo-developer pcf-parity summary-F section 4, runs
    // fa and fb).
    renderViewToolbar() {
      this.child('.view-toolbar')?.remove();
      const select = this.renderViewSelect();
      if (!select) return;
      const toolbar = document.createElement('div');
      toolbar.className = 'view-toolbar grid-actions clearfix';
      const actions = document.createElement('div');
      actions.className = `${this.bs5 ? 'float-end' : 'pull-right'} toolbar-actions`;
      toolbar.append(select, actions);
      this.element.prepend(toolbar);
    }

    renderToolbar() {
      this.child('.view-toolbar')?.remove();
      const config = this.config;
      const toolbar = document.createElement('div');
      toolbar.className = 'view-toolbar grid-actions clearfix';
      const select = this.renderViewSelect();
      if (select) toolbar.append(select);
      // A Bootstrap 5 page grid shows the list's create page (InsertActionLink) as its own toolbar button.
      const insert = config.InsertActionLink;
      if (this.bs5 && !this.dialog && this.enableActions && insert?.Enabled && insert.URL?.PathWithQueryString) {
        const link = document.createElement('a');
        link.href = this.withReference(insert.URL.PathWithQueryString);
        link.className = 'btn insert-Action-link btn-primary float-end action';
        link.title = insert.Tooltip || plain(insert.Label);
        link.innerHTML = insert.Label;
        toolbar.append(link);
      }
      const actions = this.renderToolbarActions(config);
      if (actions.children.length) toolbar.append(actions);
      if (toolbar.children.length) this.element.prepend(toolbar);
      // A Bootstrap 5 page grid announces the record count after its toolbar (or first, without one).
      if (this.bs5 && !this.dialog) this.ensureAnnouncer();
    }

    renderViewSelect() {
      if (this.layouts.length <= 1) return null;
      const select = document.createElement('ul');
      select.className = `view-select nav nav-pills ${this.bs5 ? 'float-start' : 'pull-left'}`;
      const current = this.layout;
      const name = current.Configuration?.ViewDisplayName || current.ViewName;
      const count = this.layouts.length;
      select.innerHTML = this.bs5
        ? `<li class="dropdown" id="filterDropdownId"><a class="selected-view dropdown-toggle" data-bs-toggle="dropdown" href="#" role="button" title="${esc(name)}" aria-label="${esc(name)}" aria-expanded="false" tabindex="0"><span class="fa fa-list" aria-hidden="true"></span><span class="title"> ${esc(name)}</span></a><ul class="dropdown-menu" role="menu">${this.layouts
            .map(
              (layout, index) =>
                `<li role="none"${layout === current ? ' class="active"' : ''}><a href="#" role="menuitem" class="dropdown-item" tabindex="0" aria-posinset="${index + 1}" aria-setsize="${count}" aria-label="${esc(layout.Configuration?.ViewDisplayName || layout.ViewName)}">${esc(layout.Configuration?.ViewDisplayName || layout.ViewName)}</a></li>`,
            )
            .join('')}</ul></li>`
        : `<li class="dropdown"><a class="selected-view dropdown-toggle" data-toggle="dropdown" href="#" role="button" title="${esc(name)}" aria-label="${esc(name)}"><span class="fa fa-list" aria-hidden="true"></span><span class="title"> ${esc(name)}</span><span class="caret" aria-hidden="true"></span></a><ul class="dropdown-menu" role="menu">${this.layouts
            .map(
              (layout) =>
                `<li role="none"${layout === current ? ' class="active"' : ''}><a href="#" role="menuitem" data-view-id="${esc(layout.Id)}" aria-label="${esc(layout.Configuration?.ViewDisplayName || layout.ViewName)}">${esc(layout.Configuration?.ViewDisplayName || layout.ViewName)}</a></li>`,
            )
            .join('')}</ul></li>`;
      onClick(select, (event) => this.handleViewSelectClick(event, select));
      return select;
    }

    handleViewSelectClick(event, select) {
      const item = event.target.closest('[role="menuitem"]');
      if (item) {
        event.preventDefault();
        // Bootstrap 5 menu items carry no view id: their position names the layout.
        const index = [...select.querySelectorAll('[role="menuitem"]')].indexOf(item);
        this.changeView(item.getAttribute('data-view-id') ?? this.layouts[index]?.Id); // NOSONAR: actual attributes exclude inherited dataset values
        return;
      }
      const toggle = event.target.closest('.dropdown-toggle');
      /* NOSONAR */ if (toggle && !(jq() && jq().fn.dropdown)) {
        event.preventDefault();
        toggle.parentElement.classList.toggle('open');
      }
    }

    renderToolbarActions(config) {
      const actions = document.createElement('div');
      actions.className = `${this.bs5 ? 'float-end' : 'pull-right'} toolbar-actions`;
      const search = config.Search;
      if (search?.Enabled) actions.append(this.renderSearch(search));
      if (!this.enableActions) return actions;
      for (const action of config.ViewActionLinks ?? []) this.appendToolbarAction(actions, action);
      return actions;
    }

    appendToolbarAction(actions, action) {
      if (!action.Enabled) return;
      // A subgrid of an inactive record renders no create or associate action at all; search and
      // download stay.
      if ((action.Type === ACTION.Insert || action.Type === ACTION.Associate) && this.parentInactive()) return;
      if (action.Type === ACTION.Insert) actions.append(this.createActionElement(action));
      else if (action.Type === ACTION.Associate) actions.append(this.renderAssociateAction(action));
      else if (action.Type === ACTION.Download) actions.append(this.renderDownloadAction(action));
    }

    renderSearch(search) {
      const group = document.createElement('div');
      group.className = `input-group ${this.bs5 ? 'float-start' : 'pull-left'} view-search entitylist-search`;
      group.setAttribute('role', 'none');
      // The button's text is fixed: the label of the view's search action is not used.
      const results = resource('Search_Results', 'Search Results');
      group.innerHTML = this.bs5
        ? `<input placeholder="${esc(search.PlaceholderText || 'Search')}" title="${esc(search.TooltipText || '')}" aria-label="${esc(search.TooltipText || search.PlaceholderText || 'Search')}" class="query form-control" style="display: table-cell; width: 100%; font-size: 14px;"><div class="input-group-btn align-top" role="presentation" style="display: table-cell;"><button type="button" aria-label="${esc(results)}" title="${esc(results)}" class="btn btn-default" style="border-radius: 0px;"><span class="visually-hidden">${esc(results)}</span><span class="fa fa-search"></span></button></div>`
        : `<input placeholder="${esc(search.PlaceholderText || 'Search')}" title="${esc(search.TooltipText || '')}" aria-label="${esc(search.TooltipText || search.PlaceholderText || 'Search')}" class="query form-control"><div class="input-group-btn" role="presentation"><button type="button" aria-label="${esc(results)}" title="${esc(results)}" class="btn btn-default btn-hg"><span class="sr-only">${esc(results)}</span><span class="fa fa-search"></span></button></div>`;
      if (this.bs5) group.style.display = 'table';
      const input = group.querySelector('input');
      const searchValue = new URLSearchParams(location.search).get(search.SearchQueryStringParameterName || 'query');
      if (searchValue && !this.isLookup) input.value = searchValue;
      group.querySelector('button').addEventListener('click', () => this.load(1));
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void this.load(1);
        }
      });
      return group;
    }

    renderAssociateAction(action) {
      const link = document.createElement('a');
      link.href = '#';
      link.className = `btn btn-info ${this.bs5 ? 'float-end' : 'pull-right'} action`;
      if (!this.bs5) {
        link.setAttribute('role', 'button');
        link.setAttribute('tabindex', '0');
      }
      link.title = action.Tooltip || plain(action.Label);
      link.innerHTML = action.Label;
      onClick(link, (event) => {
        event.preventDefault();
        const modal = this.element.querySelector('.associate-lookup .modal-associate');
        if (modal) showModal(modal);
      });
      return this.toolbarActionGroup(link);
    }

    renderDownloadAction(action) {
      // Bootstrap 5 grids render a button with a left margin, Bootstrap 3 a link.
      const group = this.createToolbarActionGroup();
      const link = document.createElement(this.bs5 ? 'button' : 'a');
      if (this.bs5) link.type = 'button';
      else link.href = '#';
      link.className = `entitylist-download btn btn-info ${this.bs5 ? 'float-end' : 'pull-right'} action`;
      link.title = action.Tooltip || plain(action.Label);
      if (this.bs5) link.style.marginLeft = '8px';
      link.innerHTML = action.Label;
      onClick(link, (event) => {
        event.preventDefault();
        this.download(action, link);
      });
      group.append(link);
      return group;
    }

    toolbarActionGroup(link) {
      const group = this.createToolbarActionGroup();
      group.append(link);
      return group;
    }

    createToolbarActionGroup() {
      const group = document.createElement('div');
      group.className = `input-group ${this.bs5 ? 'float-start' : 'pull-left'}`;
      if (this.bs5) group.setAttribute('style', 'display: table; width: auto;');
      return group;
    }

    /**
     * The Bootstrap 5 record-count announcer after the toolbar: ...null for the entity_list template's grid
     * (it carries data-nl-search-filter), ...undefined for subgrids and the ASPX page's EntityListControl,
     * ...<field> for lookups. The page holds one announcer per id: a grid loading later (an associate
     * dialog's grid) takes it over from the grid that had it.
     */
    ensureAnnouncer() {
      if (this.child("[id^='SearchCountText']")) return;
      let suffix = 'undefined';
      if (this.isLookup) suffix = this.lookupField ?? '';
      else if (this.element.hasAttribute('data-nl-search-filter')) suffix = 'null'; // NOSONAR: actual attributes exclude inherited dataset values
      let announcer = document.getElementById(`SearchCountText${suffix}`);
      if (!announcer) {
        announcer = document.createElement('div');
        for (const [name, value] of [
          ['role', 'alert'],
          ['aria-live', 'assertive'],
          ['aria-atomic', 'true'],
          ['aria-relevant', 'additions text'],
          ['id', `SearchCountText${suffix}`],
          ['class', this.bs5 ? 'visually-hidden' : 'sr-only'],
        ])
          announcer.setAttribute(name, value);
      }
      const toolbar = this.child('.view-toolbar');
      if (toolbar) toolbar.after(announcer);
      else this.element.prepend(announcer);
    }

    createActionElement(action) {
      const group = document.createElement('div');
      group.className = `input-group ${this.bs5 ? 'float-start' : 'pull-left'}`;
      if (this.bs5 && !this.dialog) group.setAttribute('style', 'display: table; width: auto;');
      const link = document.createElement('a');
      let href = '#';
      if ((action.Target === 1 || action.Target === 2) && action.URL?.PathWithQueryString)
        href = this.withReference(action.URL.PathWithQueryString);
      link.href = href;
      link.className = `btn btn-primary ${this.bs5 ? 'float-end' : 'pull-right'} action create-action`;
      link.title = action.Tooltip || plain(action.Label) || 'Create';
      link.setAttribute('tabindex', '0');
      link.setAttribute(
        'role',
        this.bs5 && !this.dialog && !(action.Target === 0 && action.EntityForm) ? 'link' : 'button',
      );
      link.innerHTML = action.Label;
      if (href !== '#' && window.parent !== globalThis) link.target = '_top'; // NOSONAR: window and globalThis are compared deliberately
      if (action.Target === 0 && action.EntityForm) {
        const modal = this.child('.modal-form-insert');
        if (modal) this.bindFormModal(modal, link, { empties: true });
        onClick(link, (event) => {
          event.preventDefault();
          if (!modal) return;
          const source = this.formModalSource(modal, {
            entityformid: action.EntityForm.Id,
            languagecode: this.config.LanguageCode || 1033,
          });
          if (!source) return;
          // Keep the native loading markup while the form is being fetched; clear it
          // on completion, failure or cancellation instead of announcing work forever.
          if (!link.parentElement.querySelector('#notificationDiv')) {
            const notification = document.createElement('div');
            for (const [name, value] of [
              ['aria-relevant', 'all'],
              ['aria-live', 'assertive'],
              ['id', 'notificationDiv'],
              ['class', 'loading-text'],
            ])
              notification.setAttribute(name, value);
            notification.textContent = resource('Loading_Message', 'Loading');
            link.after(notification);
          }
          if (!this.openFormModal(modal, this.withReference(source)))
            link.parentElement.querySelector('#notificationDiv')?.remove();
        });
      }
      group.append(link);
      return group;
    }

    parentInactive() {
      const state = this.element
        .closest('.entity-form')
        ?.querySelector(":scope > input[type=hidden][id$='_EntityState']");
      return Boolean(state && state.value !== '' && state.value !== '0');
    }

    withReference(url) {
      const { entity, id, rel, role } = this.reference;
      if (!entity || !id || !rel) return url;
      return withQuery(url, { refentity: entity, refid: id, refrel: rel, refrelrole: role || undefined });
    }

    // Only the create dialog empties the address of its frame when it is hidden; details and edit keep theirs, and their
    // title (recorded 2026-12-24, two runs, on a list).
    bindFormModal(modal, focusTarget, { empties = false } = {}) {
      const $ = jq();
      const reset = () => {
        focusTarget?.parentElement?.querySelector('#notificationDiv')?.remove();
        modal.setAttribute('aria-hidden', 'true');
        if (empties) modal.querySelector('iframe')?.setAttribute('src', '');
        // A fading form may finish closing after the next interaction. Focusing its launcher then can
        // scroll a newly opened row menu closed or redirect typing from the next dialog's iframe.
        const active = document.activeElement;
        if (focusTarget?.isConnected && (!active || active === document.body || modal.contains(active)))
          focusTarget.focus();
      };
      if ($) $(modal).off('hidden.bs.modal.entitygrid').on('hidden.bs.modal.entitygrid', reset);
      else modal.addEventListener('hidden.bs.modal', reset);
    }

    formModalSource(modal, params) {
      const page = modal?.querySelector('iframe')?.getAttribute('data-page'); // NOSONAR: actual attributes exclude inherited dataset values
      if (!page) return null;
      try {
        const source = withQuery(page, params),
          address = new URL(source, location.href);
        return address.origin === location.origin && ['http:', 'https:'].includes(address.protocol) ? source : null;
      } catch {
        return null;
      }
    }

    /** Opens a form dialog with the page's own path as its frame's address. `title` is the link's text of a row's dialog. */
    openFormModal(modal, src, title = null) {
      const frame = modal?.querySelector('iframe');
      if (!frame || typeof src !== 'string' || !src) return false;
      let address;
      try {
        address = new URL(src, location.href);
      } catch {
        return false;
      }
      if (address.origin !== location.origin || !['http:', 'https:'].includes(address.protocol)) return false;
      // The frame's address is written without the origin, so a path that names another host is refused.
      const local = address.href.slice(address.origin.length);
      if (!local.startsWith('/') || local.startsWith('//')) return false;
      const loading = modal.querySelector('.form-loading');
      const complete = () => {
        if (loading) loading.style.display = 'none';
        this.element?.querySelector('.view-toolbar #notificationDiv')?.remove();
      };
      if (loading) loading.style.display = '';
      frame.onerror = complete;
      frame.onload = () => {
        complete();
        // Only the details frame has aria-hidden. The load of its form turns it to "false", and nothing turns it back.
        if (frame.hasAttribute('aria-hidden')) frame.setAttribute('aria-hidden', 'false');
        try {
          const form = frame.contentDocument?.getElementById('EntityFormControl');
          if (form) form.style.display = '';
        } catch {
          /* cross-origin frames are not inspected */
        }
      };
      if (title != null) frame.setAttribute('title', title);
      frame.setAttribute('src', local);
      modal.setAttribute('aria-hidden', 'false');
      showModal(modal);
      return true;
    }

    renderTable() {
      const container = this.child('.view-grid');
      if (!container) return;
      const layout = this.layout;
      const table = document.createElement('table');
      table.setAttribute('aria-relevant', 'additions');
      table.className = 'table';
      // The grid's flag decides which of the two fits a narrow window, on both versions.
      const fluid = this.element.dataset.mobileViewEnabled === 'true';
      for (const token of `${this.gridClass}${fluid ? ' table-fluid' : ''}${this.selectMode !== 'None' ? ' table-hover' : ''}`.split(
        /\s+/,
      ))
        if (token) table.classList.add(token);
      // Bootstrap 5 grids with pixel column widths fix the table to the view's total width.
      if (this.bs5 && this.widthStyle === 'Pixels') {
        const total =
          layout.ColumnsTotalWidth ??
          (layout.Columns ?? []).reduce((sum, column) => sum + (Number(column.Width) || 0), 0);
        table.setAttribute('style', `width:${total}px !important; max-width:${total}px !important;`);
      }
      const head = document.createElement('thead');
      const row = document.createElement('tr');
      const sortParts = String(this.state.sort ?? layout.SortExpression ?? '')
        .split(',')
        .map((part) => part.trim().split(/\s+/));
      for (const column of layout.Columns ?? []) row.append(this.renderColumnHeader(column, row, sortParts, layout));
      head.append(row);
      table.append(head, document.createElement('tbody'));
      if (!fluid) container.classList.add('table-responsive');
      const hint =
        this.selectMode === 'Single'
          ? resource('Lookup_Modal_Single_Select_Hint', 'Choose one record and click Select to continue')
          : '';
      if (hint) {
        const label = document.createElement('span');
        label.setAttribute('aria-label', hint);
        label.setAttribute('tabindex', '0');
        label.textContent = hint;
        container.replaceChildren(label, table);
        return;
      }
      container.replaceChildren(table);
    }

    renderColumnHeader(column, row, sortParts, layout) {
      const th = document.createElement('th');
      th.setAttribute('scope', 'col');
      if (column.LogicalName?.includes('.')) th.dataset.logicalname = column.LogicalName;
      // The platform writes the unrounded width (style="width:15.686274509803921%;").
      th.setAttribute(
        'style',
        this.widthStyle === 'Pixels' ? `width:${column.Width}px;` : `width:${column.WidthAsPercent}%;`,
      );
      const name = column.Name ?? column.LogicalName;
      if (column.Type === 1 || column.Type === 2 || column.SortDisabled) this.renderDisabledHeader(th, column, name);
      else this.renderSortableHeader(th, column, name, row, sortParts, layout);
      return th;
    }

    renderDisabledHeader(th, column, name) {
      th.className = 'sort-disabled';
      if (column.Type === 1) {
        th.setAttribute('aria-label', 'Select');
        th.dataset.th = String(name);
      } else if (column.Type === 2) {
        th.setAttribute('aria-label', 'Actions');
        th.dataset.th = String(name);
      } else if (this.bs5) {
        th.setAttribute('aria-label', plain(name));
        th.dataset.th = String(name);
      }
      th.innerHTML = name;
    }

    /* NOSONAR */ renderSortableHeader(th, column, name, row, sortParts, layout) {
      const sorted = sortParts.find((part) => part[0] === column.LogicalName);
      th.className = 'sort-enabled';
      const ascending = sorted && !/desc/i.test(sorted[1] ?? '');
      if (sorted) {
        th.classList.add('sort', ascending ? 'sort-asc' : 'sort-desc');
        th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
      }
      const userSorted = this.state.sort != null;
      // A column the view sorts names its own direction (a descending view column reads ". sort descending").
      let hint = 'Sort_Descending_Order';
      if (sorted) {
        if (userSorted) hint = ascending ? 'Sort_Descending_Order' : 'Sort_Ascending_Order';
        else hint = ascending ? 'Sort_Ascending_Order' : 'Sort_Descending_Order';
      }
      const arrowClass = ascending ? 'fa-arrow-up' : 'fa-arrow-down';
      const arrow = sorted ? ` <span class="fa ${arrowClass}" aria-hidden="true"></span>` : '';
      th.innerHTML = `<a href="#" role="button" aria-label="${esc(plain(name))}" tabindex="0">${name}${arrow}<span class="${this.bs5 ? 'visually-hidden' : 'sr-only'} sort-hint">. ${esc(resource(hint, hint === 'Sort_Descending_Order' ? 'sort descending' : 'sort ascending'))}</span></a>`;
      onClick(th.querySelector('a'), (event) => this.handleSortClick(event, th, row, column, layout));
    }

    handleSortClick(event, th, row, column, layout) {
      event.preventDefault();
      // As on the platform, a click while a load is in flight still sorts: the newer request supersedes it.
      const current = String(this.state.sort ?? layout.SortExpression ?? '')
        .split(',')
        .map((part) => part.trim().split(/\s+/))
        .find((part) => part[0] === column.LogicalName);
      const direction = current && !/desc/i.test(current[1] ?? '') ? 'DESC' : 'ASC';
      this.state.sort = `${column.LogicalName} ${direction}`;
      if (!this.bs5 || this.dialog) {
        this.renderTable();
        this.disableSortLinks();
        void this.load(1);
        return;
      }
      this.updateBs5SortHeader(th, row, direction);
      this.disableSortLinks();
      void this.load(1).then(() => {
        for (const link of row.querySelectorAll('th a')) link.setAttribute('style', '');
      });
    }

    // Only the platform's sort click disables the header links, until the next load of the grid completes.
    disableSortLinks() {
      for (const link of this.element.querySelectorAll('.view-grid th a')) link.style.pointerEvents = 'none';
      this.state.sortLinksDisabled = true;
    }

    updateBs5SortHeader(th, row, direction) {
      // The Bootstrap 5 page grid re-marks its header in place: the previous column loses its
      // classes and arrow (its text keeps the trailing space), the clicked column gets
      // "sort-asc sort" and a bare arrow, the hints stay, and the header links keep style="".
      for (const other of row.querySelectorAll('th.sort')) {
        other.classList.remove('sort', 'sort-asc', 'sort-desc');
        other.removeAttribute('aria-sort');
        other.querySelector('a > .fa')?.remove();
      }
      th.classList.add(direction === 'ASC' ? 'sort-asc' : 'sort-desc', 'sort');
      th.setAttribute('aria-sort', direction === 'ASC' ? 'ascending' : 'descending');
      const hintNode = th.querySelector('.sort-hint');
      const arrow = document.createElement('span');
      arrow.className = `fa ${direction === 'ASC' ? 'fa-arrow-up' : 'fa-arrow-down'}`;
      if (!(hintNode.previousSibling?.textContent ?? '').endsWith('s')) hintNode.before(' ');
      hintNode.before(arrow);
    }

    showMessage(selector) {
      for (const name of ['.view-empty', '.view-empty-maker', '.view-access-denied', '.view-error', '.view-loading']) {
        const node = this.child(name);
        if (node) node.style.display = name === selector ? 'block' : 'none';
      }
    }

    requestBody(page) {
      const layout = this.layout;
      const search = this.child('.view-toolbar')?.querySelector('.view-search input.query');
      const pageSize = this.state.pageSize ?? layout.Configuration?.PageSize ?? 10;
      const body = {
        base64SecureConfiguration: layout.Base64SecureConfiguration,
        sortExpression: this.state.sort ?? layout.SortExpression ?? '',
        search: search ? search.value : null,
        page,
        pageSize,
        pagingCookie: '',
        filter: this.state.filter ?? this.userFilter(),
        metaFilter: this.state.metaFilter,
        // The entity_list template's grid posts its data-nl-search-filter; other grids post null.
        nlSearchFilter: this.element.getAttribute('data-nl-search-filter') ?? null, // NOSONAR: actual attributes exclude inherited dataset values
        timezoneOffset: new Date().getTimezoneOffset(),
      };
      // A lookup grid with related records filtering posts its relationship and the dependent column's current value
      // (the form's hidden lookup input), between timezoneOffset and customParameters as the platform orders them.
      const relatedFilter = this.element.getAttribute('data-apply-related-record-filter'); // NOSONAR: actual attributes exclude inherited dataset values
      if (relatedFilter === 'true') {
        const attribute = this.element.getAttribute('data-filter-attribute-name') ?? ''; // NOSONAR: actual attributes exclude inherited dataset values
        const dependent = attribute ? document.getElementById(attribute) : null;
        Object.assign(body, {
          applyRelatedRecordFilter: true,
          filterRelationshipName: this.element.getAttribute('data-filter-relationship-name') ?? '', // NOSONAR: actual attributes exclude inherited dataset values
          filterEntityName: this.element.getAttribute('data-filter-entity-name') ?? '', // NOSONAR: actual attributes exclude inherited dataset values
          filterAttributeName: attribute,
          filterValue: dependent?.value ?? '',
        });
      }
      body.customParameters = [];
      const form = this.element.closest('.entity-form');
      if (form) {
        body.entityName = form.querySelector(":scope > input[type=hidden][id$='_EntityName']")?.value;
        body.entityId = form.querySelector(":scope > input[type=hidden][id$='_EntityID']")?.value;
      }
      return body;
    }

    load(page = 1) {
      this.initialLoadPending = false;
      if (!this.layout || this.pcfHost) return Promise.resolve();
      if (!this.layout.Base64SecureConfiguration) {
        this.showMessage('.view-error');
        return Promise.resolve();
      }
      const body = this.requestBody(page);
      this.state.page = page;
      this.showMessage('.view-loading');
      // The Bootstrap 5 bundle's EntityGrid getData, shared by list, subgrid and lookup grids, posts with global: false,
      // so it raises no jQuery global ajax events. Without a Bootstrap 3 bundle to compare, other grids keep the default.
      const request = (this.state.loading = post(this.getUrl, body, { global: !this.bs5 }));
      return request
        .then((data) => this.handleLoadData(request, data))
        .catch((error) => this.handleLoadError(request, error))
        .finally(() => this.finishLoad(request));
    }

    handleLoadData(request, data) {
      // Deliberate deviation: the platform renders whichever response arrives last, so an older answer arriving after
      // a newer one overwrites it (a platform race). Mirage keeps the newest request's rows and ignores a superseded
      // answer here and in handleLoadError.
      if (request !== this.state.loading) return;
      this.showMessage(null);
      if (!data || data.AccessDenied) {
        this.handleDeniedLoad(data);
        return;
      }
      this.bindDisabledCreateActions(data);
      this.data = data;
      const $ = jq();
      if ($) $(this.element).data('totalRecordCount', data.ItemCount);
      this.renderRows(data);
      if (!data.Records?.length) this.showEmptyLoadMessage();
      this.renderPagination(data);
      trigger(this.element, 'loaded');
    }

    handleDeniedLoad(data) {
      this.child('.view-access-denied').style.display = data?.AccessDenied ? 'block' : 'none';
      // A denied grid announces no record count and hides its pager.
      if (data?.AccessDenied) {
        this.child("[id^='SearchCountText']")?.remove();
        this.hidePager();
      }
      if (!data?.AccessDenied) this.child('.view-empty').style.display = 'block';
      this.renderRows({ Records: [] });
      trigger(this.element, 'loaded');
    }

    hidePager() {
      const pager = this.child('.view-pagination');
      if (pager) pager.style.display = 'none';
    }

    bindDisabledCreateActions(data) {
      if (!data.CreateActionMetadata?.Disabled) return;
      for (const link of this.element.querySelectorAll('.create-action')) {
        link.title = data.CreateActionMetadata.DisabledMessage || link.title;
        onClick(link, (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          alert(data.CreateActionMetadata.DisabledMessage || '');
        });
      }
    }

    showEmptyLoadMessage() {
      const empty = this.child('.view-empty');
      empty.style.display = 'block';
      // The Bootstrap 5 page grid announces its empty message.
      if (this.bs5 && !this.dialog)
        for (const [name, value] of [
          ['role', 'status'],
          ['aria-live', 'polite'],
          ['aria-atomic', 'true'],
          ['tabindex', '0'],
        ])
          empty.setAttribute(name, value);
    }

    handleLoadError(request, error) {
      if (request !== this.state.loading) return;
      this.showMessage('.view-error');
      const details = this.child('.view-error')?.querySelector('.details');
      if (details) details.textContent = error.message;
      // Recorded 2026-12-24, two runs, a list whose chosen filter was refused: the message shows, the head stays without
      // rows, and the pager is hidden with its old pages inside.
      this.renderRows({ Records: [] });
      this.hidePager();
      console.error(error);
    }

    finishLoad(request) {
      if (request === this.state.loading) this.state.loading = null;
      // As the platform's completion handler does for every request, superseded ones included: hide the loading
      // message and re-enable the header links a sort click disabled.
      const loading = this.child('.view-loading');
      if (loading) loading.style.display = 'none';
      if (!this.state.sortLinksDisabled) return;
      this.state.sortLinksDisabled = false;
      for (const link of this.element.querySelectorAll('.view-grid th a')) {
        link.style.pointerEvents = '';
        if (!link.getAttribute('style')) link.removeAttribute('style');
      }
    }

    primaryName(record) {
      const primary = record.Attributes?.find(
        (attribute) =>
          attribute.AttributeMetadata?.IsPrimaryName &&
          attribute.AttributeMetadata?.EntityLogicalName === record.EntityName,
      );
      if (primary) return primary.DisplayValue ?? primary.FormattedValue ?? '';
      const first = this.layout.Columns.find((column) => column.Type === 0);
      const attribute = record.Attributes?.find((candidate) => candidate.Name === first?.LogicalName);
      return attribute?.DisplayValue ?? attribute?.FormattedValue ?? '';
    }

    cellValue(attribute) {
      if (!attribute) return '';
      return attribute.Value !== null && typeof attribute.Value === 'object'
        ? JSON.stringify(attribute.Value)
        : (attribute.Value ?? '');
    }

    cellContent(attribute) {
      if (!attribute) return '';
      const display = attribute.DisplayValue ?? attribute.FormattedValue ?? '';
      const local = this.bs5 && attribute.Type === 'System.DateTime' ? siteDate(attribute) : null;
      if (local) return `<time datetime="${esc(local.iso)}">${esc(local.text)}</time>`;
      if (attribute.Type === 'System.DateTime' && attribute.Value) return this.dateCellContent(attribute);
      const format = attribute.AttributeMetadata?.Format;
      if (attribute.Type === 'System.String' && display) return this.stringCellContent(display, format);
      return esc(display);
    }

    dateCellContent(attribute) {
      const iso = typeof attribute.DisplayValue === 'string' ? attribute.DisplayValue : '';
      return `<time datetime="${esc(iso)}">${esc(attribute.FormattedValue ?? iso)}</time>`;
    }

    stringCellContent(display, format) {
      if (format === 0) return `<a href="mailto:${esc(display)}">${esc(display)}</a>`;
      if (format === 3)
        return `<a href="${esc(/^https?:/i.test(display) ? display : 'http://' + display)}" target="_blank">${esc(display)}</a>`; // NOSONAR: reserved or loopback placeholder host, not a real transport
      return esc(display);
    }

    actionUrl(action, record) {
      if (!action.URL?.PathWithQueryString) return null;
      return withQuery(action.URL.PathWithQueryString, { [action.QueryStringIdParameterName || 'id']: record.Id });
    }

    renderRows(data) {
      const table = this.child('.view-grid')?.querySelector('table');
      if (!table) return;
      const tbody = table.tBodies[0] ?? (this.__ppBody ??= document.createElement('tbody'));
      this.__ppBody = tbody;
      tbody.replaceChildren();
      // A Bootstrap 5 page grid without records has no table body.
      if (this.bs5 && !this.dialog) {
        if (!(data.Records ?? []).length) tbody.remove();
        else if (!tbody.isConnected) table.append(tbody);
      }
      tbody.setAttribute('style', '');
      const { details, edit, disabled } = this.rowActionData(data);
      for (const record of data.Records ?? []) {
        this.renderRecord(record, tbody, disabled, details, edit);
      }
      this.finishRows(data, tbody);
    }

    rowActionData(data) {
      const config = this.config;
      let details = null;
      if (this.enableActions) {
        details =
          (config.ItemActionLinks ?? []).find((action) => action.Type === ACTION.Details && action.Enabled) ?? null;
        if (details === null && config.DetailsActionLink?.Enabled) details = config.DetailsActionLink;
      }
      const edit = this.enableActions
        ? ((config.ItemActionLinks ?? []).find(
            (action) => action.Type === ACTION.Edit && action.Enabled && action.Target !== 0,
          ) ?? null)
        : null;
      const disabled = new Set(
        (data.DisabledItemActionLinks ?? []).map(
          (item) => `${String(item.EntityId).toLowerCase()}|${String(item.LinkUniqueId).toLowerCase()}`,
        ),
      );
      return { details, edit, disabled };
    }

    finishRows(data, tbody) {
      this.bindRowActions(tbody);
      if (this.selectMode === 'Single') {
        const selected = String(this.state.selected ?? '').toLowerCase();
        const match = [...tbody.rows].find((tr) => (tr.getAttribute('data-id') ?? null) === selected); // NOSONAR: actual attributes exclude inherited dataset values
        if (match) this.toggleRow(match, true);
      }
      // Dialog grids (lookup, associate) announce once loaded.
      if ((this.isLookup || (this.bs5 && this.dialog)) && this.config.Search?.Enabled) this.ensureAnnouncer();
      const announcer = this.element.querySelector(
        ":scope > .sr-only[id^='SearchCountText'], :scope > .visually-hidden[id^='SearchCountText']",
      );
      if (announcer)
        announcer.textContent = `${data.ItemCount ?? (data.Records ?? []).length} ${resource('SearchCountText', 'records found')}`;
    }

    renderRecord(record, tbody, disabled, details, edit) {
      const tr = document.createElement('tr');
      const name = this.primaryName(record);
      tr.dataset.id = String(record.Id);
      tr.dataset.entity = String(record.EntityName);
      tr.dataset.name = String(name);
      const firstData = { value: true };
      for (const column of this.layout.Columns ?? [])
        tr.append(this.renderRecordCell(record, name, column, disabled, details, edit, firstData));
      if (this.selectMode !== 'None') this.bindSelection(tr);
      tbody.append(tr);
    }

    renderRecordCell(record, name, column, disabled, details, edit, firstData) {
      const td = document.createElement('td');
      if (column.Type === 1) return this.renderSelectCell(td, name);
      if (column.Type === 2) return this.renderActionCell(td, record, disabled);
      return this.renderDataCell(td, record, column, details, edit, firstData);
    }

    renderSelectCell(td, name) {
      td.dataset.th = 'Select';
      td.setAttribute('aria-label', '');
      td.innerHTML = `<span class="fa fa-fw" role="checkbox" aria-label="Select or deselect the row ${esc(name)}" title="Checkbox" tabindex="0" aria-checked="false"></span>`;
      return td;
    }

    renderActionCell(td, record, disabled) {
      td.setAttribute('aria-label', 'action menu');
      const items = this.itemActions(record, disabled);
      if (!items.length) return td;
      td.innerHTML = this.bs5
        ? `<div class="dropdown action"><button class="btn btn-default btn-md aria-exp" data-bs-toggle="dropdown" aria-expanded="false" aria-label="action menu"><span class="fa fa-chevron-down fa-fw" aria-hidden="true"></span></button><ul class="dropdown-menu" role="menu" style="position: fixed;"></ul></div>`
        : `<div class="dropdown action"><button class="btn btn-default btn-xs aria-exp" data-toggle="dropdown" aria-expanded="false" aria-label="action menu" title="action menu" type="button"><span class="fa fa-chevron-circle-down fa-fw" aria-hidden="true"></span></button><ul class="dropdown-menu" role="menu" style="position: fixed;"></ul></div>`;
      const menu = td.querySelector('ul');
      bindActionMenu(td.querySelector('.dropdown.action'));
      items.forEach((item, index) => {
        item.setAttribute('aria-setsize', String(items.length));
        item.setAttribute('aria-posinset', String(index + 1));
        const li = document.createElement('li');
        li.setAttribute('role', 'none');
        li.append(item);
        menu.append(li);
      });
      return td;
    }

    renderDataCell(td, record, column, details, edit, firstData) {
      const attribute = record.Attributes?.find((candidate) => candidate.Name === column.LogicalName);
      // Bootstrap 5 cells of absent values carry only the column header and an empty label.
      if (attribute || !this.bs5) {
        td.dataset.type = String(attribute?.Type ?? '');
        td.dataset.attribute = String(column.LogicalName);
        td.dataset.value = String(this.cellValue(attribute));
      }
      td.dataset.th = String(plain(column.Name));
      const local = this.bs5 && attribute?.Type === 'System.DateTime' ? siteDate(attribute) : null;
      let cellLabel;
      if (local) cellLabel = local.text;
      else if (this.bs5) cellLabel = attribute?.DisplayValue ?? '';
      else cellLabel = attribute?.FormattedValue ?? attribute?.DisplayValue ?? '';
      td.setAttribute('aria-label', cellLabel);
      let content = this.cellContent(attribute);
      if (firstData.value && details) content = this.detailsCellContent(record, attribute, content, details, edit);
      td.innerHTML = content;
      firstData.value = false;
      return td;
    }

    detailsCellContent(record, attribute, content, details, edit) {
      // The Bootstrap 5 primary column opens the edit page when the list has an edit action.
      const target = this.bs5 && !this.dialog && details.Target !== 0 ? (edit ?? details) : details;
      const url = target.Target === 0 ? '#' : (this.actionUrl(target, record) ?? '#');
      const entityFormAttr =
        details.Target === 0 && details.EntityForm ? ` data-entityformid="${esc(details.EntityForm.Id)}"` : '';
      return `<a href="${esc(url)}" class="details-link has-tooltip${details.Target === 0 ? ' launch-modal' : ''}" ${this.bs5 ? 'data-bs-toggle' : 'data-toggle'}="tooltip" title="${esc(details.Tooltip || plain(details.Label))}"${entityFormAttr}${url !== '#' && window.parent !== globalThis ? ' target="_top"' : ''}>${attribute?.DisplayValue != null ? esc(attribute.DisplayValue) : content}</a>`; // NOSONAR: window and globalThis are compared deliberately
    }

    itemActions(record, disabled) {
      if (!this.enableActions) return [];
      const items = [];
      for (const action of this.config.ItemActionLinks ?? []) {
        if (!action.Enabled) continue;
        if (disabled.has(`${String(record.Id).toLowerCase()}|${String(action.FilterCriteriaId).toLowerCase()}`))
          continue;
        const item = this.itemAction(action, record);
        if (item) items.push(item);
      }
      return items;
    }

    itemAction(action, record) {
      const link = document.createElement('a');
      link.setAttribute('role', 'menuitem');
      link.setAttribute('tabindex', '-1');
      link.innerHTML = action.Label;
      link.title = action.Tooltip || plain(action.Label);
      link.href = '#';
      const formTarget = action.Target === 0 && action.EntityForm;
      const linkClass = this.itemActionClass(action, record, formTarget);
      if (!linkClass) return null;
      link.className = linkClass;
      if (this.bs5)
        link.className = link.classList.contains('launch-modal')
          ? link.className.replace(/\blaunch-modal\b/, 'dropdown-item launch-modal')
          : `${link.className} dropdown-item`;
      if (formTarget && (action.Type === ACTION.Details || action.Type === ACTION.Edit))
        link.dataset.entityformid = String(action.EntityForm.Id);
      else if (action.Type === ACTION.Details || action.Type === ACTION.Edit) {
        const url = this.actionUrl(action, record);
        if (url) {
          link.href = url;
          if (window.parent !== globalThis) link.target = '_top'; // NOSONAR: window and globalThis are compared deliberately
        }
      }
      if (action.Type === ACTION.Workflow) this.describeWorkflowLink(link, action);
      link.__ppAction = action;
      return link;
    }

    describeWorkflowLink(link, action) {
      link.dataset.workflowid = String(action.Workflow.Id);
      link.dataset.url = String(action.URL?.Path ?? '');
      if (action.CustomizeModal) {
        const shown = shownDialogTexts(action);
        link.dataset.modal = String(action.ShowModal);
        if (shown) link.dataset.modalTitle = shown.Title;
        link.dataset.modalConfirmation = action.Confirmation;
        if (shown) {
          link.dataset.modalPrimaryAction = shown.PrimaryButtonText;
          link.dataset.modalCancelAction = shown.CloseButtonText;
        }
      }
    }

    itemActionClass(action, record, formTarget) {
      switch (action.Type) {
        case ACTION.Details:
          if (!record.CanRead) return null;
          return `details-link${formTarget ? ' launch-modal' : ''}`;
        case ACTION.Edit:
          if (!record.CanWrite) return null;
          return `edit-link${formTarget ? ' launch-modal' : ''}`;
        case ACTION.Delete:
          return record.CanDelete ? 'delete-link' : null;
        case ACTION.Workflow:
          return this.workflowActionClass(action, record);
        case ACTION.Disassociate:
          return this.disassociateActionClass(record);
        case ACTION.Deactivate:
          return this.deactivateActionClass(record);
        case ACTION.Activate:
          return this.activateActionClass(record);
        default:
          return this.recordActionClass(action, record);
      }
    }

    // The link of a list needs no Write (recorded 2026-12-24 for a Global read permission, two runs); on a subgrid Read
    // alone is not recorded.
    workflowActionClass(action, record) {
      const allowed = record.CanWrite || !this.element.classList.contains('subgrid');
      return allowed && action.Workflow?.Id ? 'workflow-link' : null;
    }

    recordActionClass(action, record) {
      const known = RECORD_ACTIONS[action.Type];
      return known && record.CanWrite && known.shows(record) ? known.link : null;
    }

    disassociateActionClass(record) {
      if (!record.CanAppend && !record.CanWrite) return null;
      return 'disassociate-link';
    }

    deactivateActionClass(record) {
      if (!record.CanWrite || record.StateCode !== 0) return null;
      return 'deactivate-link';
    }

    activateActionClass(record) {
      if (!record.CanWrite || record.StateCode !== 1) return null;
      return 'activate-link';
    }

    bindRowActions(tbody) {
      // Refresh replaces rows but retains the tbody. Bind the delegated handler
      // once so a saved modal cannot make the next toggle open and immediately close.
      if (tbody.__ppRowActionsBound) return;
      tbody.__ppRowActionsBound = true;
      onClick(tbody, (event) => this.handleRowActionClick(event, tbody));
    }

    handleRowActionClick(event, tbody) {
      const link = event.target.closest(
        'a.details-link, a.edit-link, a.delete-link, a.disassociate-link, a.workflow-link, a.deactivate-link, a.activate-link' +
          RECORD_ACTION_LINKS,
      );
      if (!link || !tbody.contains(link)) {
        this.toggleRowDropdown(event, tbody);
        return;
      }
      this.dispatchRowAction(event, link);
    }

    toggleRowDropdown(event, tbody) {
      const toggle = event.target.closest('[data-toggle="dropdown"], [data-bs-toggle="dropdown"]');
      if (!toggle || !tbody.contains(toggle) || (jq() && jq().fn.dropdown)) return; // NOSONAR: optional chaining would change the false/null result
      event.preventDefault();
      const container = toggle.parentElement;
      const opening = !container.classList.contains('open');
      trigger(container, opening ? 'show.bs.dropdown' : 'hide.bs.dropdown');
      container.classList.toggle('open', opening);
      toggle.setAttribute('aria-expanded', opening ? 'true' : 'false');
    }

    dispatchRowAction(event, link) {
      const tr = link.closest('tr');
      const record = this.data?.Records?.find(
        (candidate) => candidate.Id === (tr ? (tr.getAttribute('data-id') ?? null) : undefined), // NOSONAR: actual attributes exclude inherited dataset values
      );
      if (!record) return;
      let action = link.__ppAction;
      if (!action && link.classList.contains('details-link'))
        action =
          (this.config.ItemActionLinks ?? []).find((candidate) => candidate.Type === ACTION.Details) ??
          this.config.DetailsActionLink;
      if (!action) return;
      if ((action.Type === ACTION.Details || action.Type === ACTION.Edit) && !link.classList.contains('launch-modal'))
        return;
      if (event.defaultPrevented || event.isDefaultPrevented?.()) return;
      event.preventDefault();
      this.runAction(action, record, link);
    }

    runAction(action, record, link) {
      const config = this.config;
      switch (action.Type) {
        case ACTION.Details:
        case ACTION.Edit: {
          const modal = this.child(action.Type === ACTION.Edit ? '.modal-form-edit' : '.modal-form-details');
          if (!modal || !action.EntityForm) return;
          const source = this.formModalSource(modal, {
            id: record.Id,
            entityformid: action.EntityForm.Id,
            languagecode: config.LanguageCode || 1033,
          });
          if (!source) return;
          this.bindFormModal(modal, link);
          this.openFormModal(modal, this.withReference(source), link.textContent.trim());
          return;
        }
        case ACTION.Delete:
          return this.confirmAndRun(
            '.modal-delete',
            action,
            () =>
              post(
                `/_services/entity-grid-delete/${this.websiteId()}`,
                {
                  LogicalName: record.EntityName,
                  Id: record.Id,
                  base64SecureConfiguration: this.layout.Base64SecureConfiguration,
                },
                { json: false },
              ),
            { lastRow: true },
          );
        case ACTION.Disassociate:
          return this.confirmAndRun(
            '.modal-disassociate',
            action,
            () =>
              post(
                `/_services/entity-grid-disassociate/${this.websiteId()}`,
                {
                  target: { LogicalName: this.reference.entity, Id: this.reference.id },
                  RelatedEntities: [{ LogicalName: record.EntityName, Id: record.Id }],
                  Relationship: {
                    SchemaName: this.reference.rel,
                    ...(this.reference.role ? { PrimaryEntityRole: this.reference.role === 'Referenced' ? 1 : 0 } : {}),
                  },
                },
                { json: false },
              ),
            { force: action.ShowModal === 1 },
          );
        case ACTION.Deactivate:
        case ACTION.Activate:
          return this.confirmAndRun(
            action.Type === ACTION.Deactivate ? '.modal-deactivate' : '.modal-activate',
            action,
            () =>
              post(
                `/_services/${action.Type === ACTION.Deactivate ? 'action-deactivate' : 'action-activate'}/${this.websiteId()}`,
                { LogicalName: record.EntityName, Id: record.Id },
                { json: false },
              ),
            { force: action.ShowModal === 1 },
          );
        case ACTION.Workflow:
          return this.confirmAndRun(
            '.modal-run-workflow',
            action,
            () =>
              post(
                `/_services/execute-workflow/${this.websiteId()}`,
                {
                  workflow: { LogicalName: 'workflow', Id: action.Workflow?.Id },
                  entity: { LogicalName: record.EntityName, Id: record.Id },
                },
                { json: false },
              ),
            // ShowModal 1 opens the dialog only with an own title or button text (recorded 2026-12-24, two runs).
            { force: Boolean((action.ShowModal === 1 && action.CustomizeModal) || action.LocalDialog) },
          );
        default:
          if (RECORD_ACTIONS[action.Type]) return this.runRecordAction(action, record);
      }
    }

    // A table-specific record action posts the record reference to its action service; Resolve Case first asks for
    // the resolution in the grid's resolve dialog, Close Case sends the link's default resolution (legacy entity-grid.js).
    runRecordAction(action, record) {
      const known = RECORD_ACTIONS[action.Type];
      const path = action.URL?.PathWithQueryString;
      if (!path) return;
      const modal = known.modal ? this.child(known.modal) : null;
      const resolution = () =>
        modal
          ? {
              resolutionSubject: modal.querySelector('.resolution-input')?.value ?? '',
              resolutionDescription: modal.querySelector('.resolution-description-input')?.value ?? '',
            }
          : { resolutionSubject: action.DefaultResolution, resolutionDescription: action.DefaultResolutionDescription };
      return this.confirmAndRun(
        known.modal ?? '.modal-pp-none',
        action,
        () =>
          post(
            path,
            { entityReference: { LogicalName: record.EntityName, Id: record.Id }, ...resolution() },
            { json: false },
          ),
        { force: Boolean(modal) },
      );
    }

    websiteId() {
      // The portal scope segment of the grid data URL (the website id).
      const match = /\/_services\/[^/]+\/([^/?#]+)/i.exec(this.getUrl || '');
      return match ? match[1] : '';
    }

    confirmAndRun(selector, action, request, { lastRow = false, force = true } = {}) {
      const modal = this.child(selector);
      const run = () => {
        const primary = modal?.querySelector('.modal-footer button.primary');
        if (primary) {
          primary.disabled = true;
          primary.insertAdjacentHTML('afterbegin', "<span class='fa fa-spinner fa-spin' aria-hidden='true'></span> ");
        }
        return request()
          .then(() => {
            if (modal) hideModal(modal);
            if (lastRow && this.child('.view-grid')?.querySelectorAll('tbody tr').length === 1 && this.state.page > 1)
              this.state.page -= 1;
            if (action.SuccessMessage) notify(this.element, action.SuccessMessage, 'success');
            this.complete(action);
          })
          .catch((error) => {
            if (modal) hideModal(modal);
            notify(this.element, error.message);
          })
          .finally(() => {
            if (primary) {
              primary.disabled = false;
              primary.querySelector('.fa-spinner')?.remove();
            }
          });
      };
      if (!modal || !force) return run();
      const body = modal.querySelector('.modal-body');
      // Markup in the Confirmation of a workflow is markup in the dialog (recorded 2026-12-24, two runs). A script in it
      // is not recorded and never runs. Without a Confirmation the body stays as the last action left it (recorded for a
      // list with a WorkflowDialog, two runs).
      // The Delete dialog of a list whose settings give no question has an empty body, also when it opens (recorded
      // 2027-01-01 and 02, two runs on each of two hosted sites).
      const noQuestion = action.Type === ACTION.Delete && !body?.textContent.trim();
      if (body && action.Confirmation && !noQuestion)
        body.innerHTML = action.Type === ACTION.Workflow ? richNoteHtml(action.Confirmation) : action.Confirmation;
      const shown = shownDialogTexts(action);
      if (shown) drawDialogTexts(modal, shown);
      const primary = modal.querySelector('.modal-footer button.primary');
      if (primary) {
        const replacement = primary.cloneNode(true);
        primary.replaceWith(replacement);
        replacement.addEventListener('click', run);
      }
      showModal(modal);
    }

    complete(action) {
      if ((action.OnComplete === 1 || action.OnComplete === 2) && action.RedirectUrl) {
        (window.parent !== globalThis ? window.parent : globalThis).location.replace(action.RedirectUrl); // NOSONAR: window and globalThis are compared deliberately
        return;
      }
      trigger(this.element, 'refresh');
    }

    bindSelection(tr) {
      // The row itself has no role or state: its check box carries them (Bootstrap 3 recorded 2027-01-01).
      const toggle = (event) => {
        if (event.target.closest('a, button, input')) return;
        this.toggleRow(tr);
      };
      tr.addEventListener('click', toggle);
      tr.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          this.toggleRow(tr);
        }
      });
    }

    toggleRow(tr, force) {
      const select = force ?? !tr.classList.contains('selected');
      if (this.selectMode === 'Single' && select)
        for (const other of tr.parentElement.rows) if (other !== tr) this.setRowSelected(other, false);
      this.setRowSelected(tr, select);
      trigger(this.element, 'selected', { id: tr.getAttribute('data-id') ?? null, selected: select }); // NOSONAR: actual attributes exclude inherited dataset values
    }

    setRowSelected(tr, selected) {
      tr.classList.toggle('selected', selected);
      tr.classList.toggle('info', selected);
      const box = tr.querySelector('td[data-th="Select"] span[role="checkbox"]');
      if (box) {
        box.classList.toggle('fa-check', selected);
        box.setAttribute('aria-checked', selected ? 'true' : 'false');
      }
    }

    selectedRows() {
      return [...(this.child('.view-grid')?.querySelectorAll('tbody tr.selected') ?? [])];
    }

    renderPagination(data) {
      const pagination = this.child('.view-pagination');
      const grid = this.child('.view-grid');
      if (!pagination) return;
      const $ = jq();
      const pageSize = data.PageSize;
      const pages = data.PageCount;
      const current = data.PageNumber;
      this.state.pages = pages;
      this.state.pageSize = pageSize;
      if ($) $(pagination).data({ pagesize: pageSize, pages, 'current-page': current, count: data.ItemCount });
      if (data.ItemCount === -1) {
        if (this.renderUnknownPagination(data, pagination, grid)) return;
      } else {
        /* NOSONAR: operand can be NaN or undefined, the negated test differs */ if (!(pages > 1)) {
          pagination.style.display = 'none';
          // Bootstrap 5 hides the pager and keeps its last pages.
          if (!this.bs5) pagination.replaceChildren();
          grid?.classList.remove('has-pagination');
          return;
        }
        this.renderNumberedPagination(data, pagination);
      }
      pagination.style.display = '';
      if (this.bs5 && !pagination.hasAttribute('style')) pagination.setAttribute('style', '');
      grid?.classList.add('has-pagination');
      pagination.onclick = (event) => this.handlePaginationClick(event, pagination);
    }

    renderUnknownPagination(data, pagination, grid) {
      const current = data.PageNumber;
      if (current === 1 && !data.MoreRecords) {
        pagination.style.display = 'none';
        grid?.classList.remove('has-pagination');
        return true;
      }
      pagination.innerHTML = `<ul class="pagination"><li${current > 1 ? '' : ' class="disabled"'}><a href="#" data-page="${current - 1}" aria-label="Previous page" role="button"${current > 1 ? '' : ' aria-disabled="true"'}>&lt;</a></li><li class="active"><span>${current}</span></li><li${data.MoreRecords ? '' : ' class="disabled"'}><a href="#" data-page="${current + 1}" aria-label="Next page" role="button"${data.MoreRecords ? '' : ' aria-disabled="true"'}>&gt;</a></li></ul>`;
      return false;
    }

    renderNumberedPagination(data, pagination) {
      const { PageCount: pages, PageNumber: current } = data;
      const span = 8;
      let start = Math.max(1, current - Math.floor(span / 2));
      const end = Math.min(pages, start + span - 1);
      start = Math.max(1, end - span + 1);
      const bs5 = this.bs5;
      const parts = [
        this.paginationItem(
          current > 1 ? current - 1 : 0,
          '<',
          {
            disabled: current <= 1,
            aria: resource('Pagination_Previous_Page', 'Previous page'),
            className: 'entity-pager-prev-link',
            tooltip: true,
          },
          bs5,
        ),
      ];
      if (start > 1) {
        parts.push(this.paginationItem(1, '1', { aria: 'page 1' }, bs5));
        if (start > 2) parts.push(this.paginationItem('..', '..', { disabled: true, aria: 'Load more pages' }, bs5));
      }
      for (let page = start; page <= end; page++)
        parts.push(
          this.paginationItem(
            page,
            String(page),
            {
              active: page === current,
              aria: page === current ? null : `page ${page}`,
            },
            bs5,
          ),
        );
      if (end < pages) {
        if (end < pages - 1)
          parts.push(this.paginationItem('..', '..', { disabled: true, aria: 'Load more pages' }, bs5));
        parts.push(this.paginationItem(pages, String(pages), { aria: `page ${pages}` }, bs5));
      }
      parts.push(
        this.paginationItem(
          current < pages ? current + 1 : 0,
          '>',
          {
            disabled: current >= pages,
            aria: resource('Pagination_Next_Page', 'Next page'),
            className: 'entity-pager-next-link',
            tooltip: true,
          },
          bs5,
        ),
      );
      // Both Bootstrap versions label the previous/next links < and > (a hosted Bootstrap 3 dialog grid shows them
      // with its English resources loaded); Bootstrap 3 page items are separated by whitespace (captured spacing).
      pagination.innerHTML = `<div class="jquery-bootstrap-pagination"><ul class="pagination">${parts.join(bs5 ? '' : ' ')}</ul></div>`;
    }

    paginationItem(page, label, { active = false, disabled = false, aria, className, tooltip = false } = {}, bs5) {
      let state = '';
      if (active) state = 'active';
      else if (disabled) state = 'disabled';
      const liClasses = [bs5 ? 'page-item' : '', state].filter(Boolean).join(' ');
      const linkClasses = [bs5 ? 'page-link' : '', className ?? ''].filter(Boolean).join(' ');
      const linkClass = bs5 || className ? ` class="${linkClasses}"` : '';
      const ariaLabel = aria && !(bs5 && tooltip) ? ` aria-label="${esc(aria)}"` : '';
      const tooltipAttrs = bs5 && tooltip ? ` data-bs-toggle="tooltip" aria-label="${esc(aria)}"` : '';
      const originalTitle = bs5 && tooltip ? ` data-bs-original-title="${esc(aria)}"` : '';
      return `<li class="${liClasses}"><a${linkClass}${disabled ? '' : ' href="#"'}${ariaLabel} data-page="${page}" role="button"${tooltipAttrs}${active ? ' aria-current="page"' : ''}${disabled ? ' aria-disabled="true"' : ''}${originalTitle}>${esc(label)}</a></li>`.replace(
        ' class=""',
        '',
      );
    }

    handlePaginationClick(event, pagination) {
      const link = event.target.closest('a[data-page]');
      if (!link || !pagination.contains(link)) return;
      event.preventDefault();
      const li = link.parentElement;
      if (li.classList.contains('disabled') || li.classList.contains('active')) return;
      const page = Number(link.getAttribute('data-page') ?? null); // NOSONAR: actual attributes exclude inherited dataset values
      if (!Number.isFinite(page) || page < 1) return;
      void this.load(page);
    }

    changeView(id) {
      this.selectedView = id;
      this.element.dataset.selectedView = String(id);
      this.state.sort = null;
      this.state.page = 1;
      this.render(true);
      // The code component host destroys the control and initialises a new one on the chosen view, also when it is
      // the current one (captured, summary-F section 4).
      if (this.pcfHost)
        this.element.dispatchEvent(
          new CustomEvent('paqvilo:pcf-view', { bubbles: true, detail: { viewId: String(id) } }),
        );
    }

    download(action, link) {
      link.classList.add('disabled');
      post(action.URL?.Path || `/_services/download-as-excel/${this.websiteId()}`, {
        viewName: this.layout.ViewName,
        columns: this.layout.Columns,
        base64SecureConfiguration: this.layout.Base64SecureConfiguration,
        sortExpression: this.state.sort ?? this.layout.SortExpression,
        search: this.child('.view-toolbar')?.querySelector('.view-search input.query')?.value ?? null,
        filter: this.state.filter ?? this.userFilter(),
        metaFilter: this.state.metaFilter,
        page: this.state.page,
        pageSize: this.state.pageSize,
        timezoneOffset: new Date().getTimezoneOffset(),
      })
        .then((result) => {
          if (result?.sessionKey) {
            const path = action.URL?.Path || `/_services/download-as-excel/${this.websiteId()}`;
            globalThis.location = `${path}?key=${encodeURIComponent(result.sessionKey)}`;
          }
        })
        .catch((error) => notify(this.element, error.message))
        .finally(() => link.classList.remove('disabled'));
    }
  }

  // ---- lookup modal
  const lookupButtons = new Set();
  function initLookup(container) {
    if (container.__ppLookup) return;
    container.__ppLookup = true;
    const field = container.getAttribute('data-lookup-datafieldname'); // NOSONAR: actual attributes exclude inherited dataset values
    const modal = container.querySelector(':scope > .modal-lookup, :scope > section.modal');
    const gridElement = modal?.querySelector('.entity-grid');
    if (!field || !modal || !gridElement) return;
    const grid = gridElement.__ppEntityGrid ?? new EntityGrid(gridElement);
    grid.isLookup = true;
    grid.lookupField = field;
    const id = () => document.getElementById(field);
    const nameInput = () => document.getElementById(`${field}_name`);
    const entityInput = () => document.getElementById(`${field}_entityname`);
    const control = container.closest('.control') || id()?.closest('.control') || document;
    const clearButton = () => control.querySelector('.clearlookupfield');
    const primary = modal.querySelector('.modal-footer button.primary');
    const remove = modal.querySelector('.modal-footer .remove-value');
    // An existing returned lookup row is selected on the first successful draw.
    let restoreCurrentSelection = false;
    const sync = () => {
      const hasValue = Boolean(id()?.value);
      const clear = clearButton();
      if (clear) clear.style.display = hasValue ? '' : 'none';
    };
    // The response markup renders the clear button visible; the client hides it for an empty value.
    sync();
    const setValue = (value, name, entity) => {
      const input = id();
      if (!input) return;
      if (nameInput()) nameInput().value = name;
      if (entityInput()) entityInput().value = entity;
      input.value = value;
      const $ = jq();
      if ($) $(input).trigger('change');
      else input.dispatchEvent(new Event('change', { bubbles: true }));
      if (typeof globalThis.setIsDirty === 'function') globalThis.setIsDirty(field);
      sync();
    };
    const clear = () => {
      setValue('', '', '');
      hideModal(modal);
    };
    control.querySelector('.launchentitylookup')?.addEventListener('click', (event) => {
      event.preventDefault();
      grid.state.page = 1;
      showModal(modal);
    });
    clearButton()?.addEventListener('click', (event) => {
      event.preventDefault();
      setValue('', '', '');
    });
    nameInput()?.addEventListener('keydown', (event) => {
      if ((event.key === 'Backspace' || event.key === 'Delete') && id()?.value && !nameInput().disabled) {
        event.preventDefault();
        setValue('', '', '');
      }
    });
    for (const button of [primary, remove]) if (button) lookupButtons.add(button);
    on(modal, 'show.bs.modal', (event) => {
      if (event.target !== modal) return;
      grid.state.selected = null;
      restoreCurrentSelection = true;
      // Opening any lookup dialog disables Select and Remove value in every lookup dialog of the page.
      for (const button of lookupButtons) button.disabled = true;
      trigger(gridElement, 'refresh');
    });
    on(modal, 'hidden.bs.modal', (event) => {
      if (event.target !== modal) return;
      const query = gridElement.querySelector('.view-search input.query');
      if (query) query.value = '';
      for (const tr of grid.selectedRows()) {
        grid.setRowSelected(tr, false);
        if (grid.bs5) {
          tr.className = '';
          const cell = tr.querySelector('td[data-th="Select"]');
          if (cell) cell.innerHTML = '';
        }
      }
    });
    // Choosing a row enables Select and Remove value (recorded 2027-01-01); giving it up disables both, as the
    // platform's script does.
    on(gridElement, 'selected', () => {
      for (const button of [primary, remove]) if (button) button.disabled = !grid.selectedRows().length;
    });
    on(gridElement, 'loaded', (event) => {
      if (event.target !== gridElement) return;
      if (restoreCurrentSelection) {
        restoreCurrentSelection = false;
        const currentId = id()?.value.trim().toLowerCase();
        const currentEntity = entityInput()?.value.trim().toLowerCase();
        // Only use a row already returned by the authorized lookup query. Equal
        // IDs in another target table do not identify the current lookup value.
        const current =
          currentId && currentEntity
            ? [...gridElement.querySelectorAll('.view-grid tbody tr[data-id]')].find(
                (row) =>
                  row.getAttribute('data-id')?.toLowerCase() === currentId && // NOSONAR: read actual attributes, not inherited dataset properties
                  row.getAttribute('data-entity')?.toLowerCase() === currentEntity, // NOSONAR: actual attributes exclude inherited dataset values
              )
            : null;
        if (current) {
          grid.setRowSelected(current, true);
          if (remove) remove.disabled = false;
        }
      }
      if (primary) primary.disabled = !grid.selectedRows().length;
    });
    primary?.addEventListener('click', (event) => {
      event.preventDefault();
      const row = grid.selectedRows()[0];
      if (!row) return;
      setValue(
        row.getAttribute('data-id') ?? null, // NOSONAR: read actual attributes, not inherited dataset properties
        row.getAttribute('data-name') ?? null, // NOSONAR: read actual attributes, not inherited dataset properties
        row.getAttribute('data-entity') ?? null, // NOSONAR: read actual attributes, not inherited dataset properties
      ); // NOSONAR: actual attributes exclude inherited dataset values
      hideModal(modal);
      nameInput()?.focus();
    });
    remove?.addEventListener('click', (event) => {
      event.preventDefault();
      clear();
    });
    const createButton = modal.querySelector('.modal-footer .new-value');
    const createModal = container.querySelector('.modal-lookup-create-form');
    if (createButton && createModal) {
      // At most one success listener: the current create dialog's, removed on success, on a failed
      // open and when the dialog is hidden without a save.
      let createListener = null;
      const detachCreateListener = () => {
        if (createListener) window.removeEventListener('message', createListener);
        createListener = null;
      };
      on(createModal, 'hidden.bs.modal', detachCreateListener);
      createButton.addEventListener('click', (event) => {
        event.preventDefault();
        const entityformid = grid.lookupCreateFormId();
        if (!entityformid) return;
        const source = grid.formModalSource(createModal, {
          lookup: 'true',
          entityformid,
          languagecode: container.getAttribute('data-languagecode') || 1033, // NOSONAR: actual attributes exclude inherited dataset values
        });
        if (!source) return;
        detachCreateListener();
        createListener = (message) => {
          if (message.origin !== location.origin) return;
          let data = message.data;
          try {
            data = typeof data === 'string' ? JSON.parse(data) : data;
          } catch {
            return;
          }
          if (data?.type !== 'Success') return;
          detachCreateListener();
          hideModal(createModal);
          grid.state.selected = data.id;
          trigger(gridElement, 'refresh');
        };
        window.addEventListener('message', createListener);
        if (!grid.openFormModal(createModal, source)) detachCreateListener();
      });
    }
    sync();
  }

  // ---- associate dialog
  function initAssociate(container) {
    if (container.__ppAssociate) return;
    container.__ppAssociate = true;
    const modal = container.querySelector('.modal-associate');
    const gridElement = modal?.querySelector('.entity-grid');
    if (!modal || !gridElement) return;
    const grid = gridElement.__ppEntityGrid ?? new EntityGrid(gridElement);
    const selected = modal.querySelector('.selected-records');
    const parent = container.closest('.entity-grid.subgrid') || container.parentElement.closest('.entity-grid');
    let succeeded = false;
    const syncSelection = () => {
      selected.replaceChildren(
        ...grid.selectedRows().map((tr) => {
          const item = document.createElement('div');
          item.className = 'item pull-left btn btn-default';
          item.dataset.entity = String(tr.getAttribute('data-entity') ?? null); // NOSONAR: actual attributes exclude inherited dataset values
          item.dataset.id = String(tr.getAttribute('data-id') ?? null); // NOSONAR: actual attributes exclude inherited dataset values
          item.dataset.name = String(tr.getAttribute('data-name') ?? null); // NOSONAR: actual attributes exclude inherited dataset values
          item.innerHTML = `<span class="name">${esc(tr.getAttribute('data-name'))}</span><span class="remove"><span class="fa fa-times" aria-hidden="true"></span></span>`; // NOSONAR: actual attributes exclude inherited dataset values
          item.querySelector('.remove').addEventListener('click', () => {
            grid.setRowSelected(tr, false);
            syncSelection();
            syncOk();
          });
          return item;
        }),
      );
    };
    // OK stays disabled (disabled="disabled") until a record is chosen.
    const ok = modal.querySelector('.modal-footer .btn-primary');
    const syncOk = () => {
      if (!ok) return;
      if (grid.selectedRows().length) ok.removeAttribute('disabled');
      else ok.setAttribute('disabled', 'disabled');
    };
    on(gridElement, 'selected', () => {
      syncSelection();
      syncOk();
    });
    on(modal, 'show.bs.modal', (event) => {
      if (event.target !== modal) return;
      succeeded = false;
      selected.replaceChildren();
      syncOk();
      modal.querySelector('.modal-body > .alert')?.remove();
      // Once the dialog's grid has loaded, the subgrid it belongs to reloads too (request order:
      // subgrid, associate grid, subgrid again).
      if (parent) {
        const reload = (loaded) => {
          if (loaded.target !== gridElement) return;
          off();
          trigger(parent, 'refresh');
        };
        const $ = jq();
        const off = () =>
          $ ? $(gridElement).off('loaded', reload) : gridElement.removeEventListener('loaded', reload);
        if ($) $(gridElement).on('loaded', reload);
        else gridElement.addEventListener('loaded', reload);
      }
      trigger(gridElement, 'refresh');
    });
    on(modal, 'hidden.bs.modal', (event) => {
      if (event.target !== modal || !succeeded) return;
      if (parent) trigger(parent, 'refresh');
    });
    ok?.addEventListener('click', (event) => {
      event.preventDefault();
      let payload;
      try {
        payload = JSON.parse(container.getAttribute('data-associate') || '{}'); // NOSONAR: actual attributes exclude inherited dataset values
      } catch {
        payload = {};
      }
      payload.RelatedEntities = grid.selectedRows().map((tr) => ({
        LogicalName: tr.getAttribute('data-entity') ?? null, // NOSONAR: actual attributes exclude inherited dataset values
        Id: tr.getAttribute('data-id') ?? null, // NOSONAR: actual attributes exclude inherited dataset values
        Name: tr.getAttribute('data-name') ?? null, // NOSONAR: actual attributes exclude inherited dataset values
      }));
      if (!payload.RelatedEntities.length) return;
      post(container.getAttribute('data-url') ?? null, payload, { json: false }) // NOSONAR: actual attributes exclude inherited dataset values
        .then(() => {
          succeeded = true;
          hideModal(modal);
        })
        .catch((error) => {
          modal.querySelector('.modal-body > .alert')?.remove();
          modal
            .querySelector('.modal-body')
            .insertAdjacentHTML(
              'afterbegin',
              `<div class="alert alert-block alert-danger error clearfix"><p><span class='fa fa-exclamation-triangle' aria-hidden='true'></span> ${esc(error.message)}</p></div>`,
            );
        });
    });
  }

  // ---- notes
  // Rich note and activity HTML (Timeline/RTEEnabled; activity descriptions) as fresh elements of an allowlist, built
  // from an inert parse: no attribute survives except link targets and, in notes, image sources. The server sanitizes
  // the same text before it answers; this keeps a page from rendering unsanitized markup whatever the service returns.
  const RICH_NOTE_TAGS = new Set(
    'a,b,blockquote,br,code,dd,div,dl,dt,em,h1,h2,h3,h4,h5,h6,hr,i,li,ol,p,pre,s,span,strike,strong,sub,sup,table,tbody,td,tfoot,th,thead,tr,u,ul'.split(
      ',',
    ),
  );
  const RICH_NOTE_DROPPED = new Set(
    'base,button,embed,form,frame,frameset,iframe,input,link,math,meta,noscript,object,script,select,style,svg,template,textarea,title'.split(
      ',',
    ),
  );
  const RICH_LINK = /^(?:https?:|mailto:|tel:|\/(?!\/)|#)/i;
  const RICH_IMAGE = /^(?:https?:|\/(?!\/)|data:image\/(?:png|gif|jpe?g|webp);)/i;
  // The copy of a note image whose source is permitted, with its alt text; null otherwise.
  function richNoteImage(node) {
    const src = String(node.getAttribute('src') ?? '').trim(); // NOSONAR: reads attributes of the inert parse
    if (!RICH_IMAGE.test(src)) return null;
    const image = document.createElement('img');
    image.setAttribute('src', src);
    image.setAttribute('alt', node.getAttribute('alt') ?? ''); // NOSONAR: reads attributes of the inert parse
    return image;
  }
  // An empty copy of a permitted note element with its permitted attributes: safe links and table cell spans.
  function richNoteElement(node, tag) {
    const element = document.createElement(tag);
    const href = String(node.getAttribute('href') ?? '').trim(); // NOSONAR: reads attributes of the inert parse
    if (tag === 'a' && RICH_LINK.test(href)) {
      element.setAttribute('href', href);
      element.setAttribute('rel', 'noopener noreferrer');
      element.setAttribute('target', '_blank');
    }
    for (const name of ['colspan', 'rowspan']) {
      const span = node.getAttribute(name) ?? ''; // NOSONAR: reads attributes of the inert parse
      if ((tag === 'td' || tag === 'th') && /^\d{1,3}$/.test(span)) element.setAttribute(name, span);
    }
    return element;
  }
  // The title and button texts that the dialog of a workflow action shows. The server puts them into Modal for a list with a
  // WorkflowDialog, whose texts fill the gaps of the action (recorded 2026-12-24, two runs).
  function shownDialogTexts(action) {
    if (action.Type !== ACTION.Workflow || !action.CustomizeModal) return null;
    const { Title, PrimaryButtonText, CloseButtonText } = action.Modal ?? {};
    if (!Title && !PrimaryButtonText && !CloseButtonText) return null;
    return {
      Title: Title ?? '',
      PrimaryButtonText: PrimaryButtonText ?? '',
      CloseButtonText: CloseButtonText ?? '',
    };
  }
  // Their markup is markup in the dialog. The size, classes and dismiss text of the list's dialog are not drawn.
  function drawDialogTexts(modal, { Title, PrimaryButtonText, CloseButtonText }) {
    const primary = modal.querySelector('.modal-footer button.primary');
    if (Title) modal.querySelector('.modal-title').innerHTML = richNoteHtml(Title);
    if (PrimaryButtonText) {
      primary.innerHTML = richNoteHtml(PrimaryButtonText);
      primary.title = PrimaryButtonText;
      primary.setAttribute('aria-label', PrimaryButtonText);
    }
    if (CloseButtonText) modal.querySelector('.modal-footer button.cancel').innerHTML = richNoteHtml(CloseButtonText);
  }
  function richNoteHtml(html, images = true) {
    const source = new DOMParser().parseFromString(String(html ?? ''), 'text/html').body;
    const out = document.createElement('div');
    const copy = (from, to) => {
      for (const node of from.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) to.append(document.createTextNode(node.data));
        if (node.nodeType !== Node.ELEMENT_NODE || RICH_NOTE_DROPPED.has(node.localName)) continue;
        const tag = node.localName;
        if (tag === 'img') {
          const image = images ? richNoteImage(node) : null;
          if (image) to.append(image);
          continue;
        }
        if (!RICH_NOTE_TAGS.has(tag)) {
          copy(node, to);
          continue;
        }
        const element = richNoteElement(node, tag);
        copy(node, element);
        to.append(element);
      }
    };
    copy(source, out);
    return out.innerHTML;
  }

  // The note field of a dialog: the rich text editor mounted on its textarea (Timeline/RTEEnabled), else the textarea.
  function noteField(modal) {
    const area = modal?.querySelector('textarea[name="text"]');
    const editor = () => (area?.id ? globalThis.CKEDITOR?.instances?.[area.id] : null);
    return {
      get: () => (editor() ? editor().getData() : (area?.value ?? '')),
      set(value) {
        if (editor()) editor().setData(value ?? '');
        else if (area) area.value = value ?? '';
      },
    };
  }

  // A timeline activity (EntityActivity/GetActivities): when, who, its type, subject and sanitized description.
  function activityCard(activity, pattern, bs5) {
    const created = activity.CreatedOnDisplay ? new Date(activity.CreatedOnDisplay) : null;
    const stamp = created && !Number.isNaN(created.getTime()) ? created : null;
    const [left, right] = bs5 ? ['col-md-3', 'col-md-9'] : ['col-sm-3', 'col-sm-9'];
    const postedBy = activity.PostedByName
      ? `<div class="createdby text-muted">${esc(activity.PostedByName)}</div>`
      : '';
    return `<div class="note activity" data-id="${esc(activity.Id)}" data-entityname="${esc(activity.EntityName ?? '')}"><div class="row"><div class="${left} metadata"><div class="postedon"><abbr class="timeago" data-datetime="${esc(activity.CreatedOnDisplay ?? '')}" title="${esc(stamp && pattern ? formatLocal(stamp, pattern) : (activity.CreatedOnDisplay ?? ''))}">${esc(stamp ? timeAgo(stamp) : (activity.CreatedOnDisplay ?? ''))}</abbr></div>${postedBy}<div class="activitytype text-muted">${esc(activity.ActivityTypeDisplay ?? activity.EntityName ?? '')}</div></div><div class="${right} content"><div class="subject"><strong>${esc(activity.Subject ?? '')}</strong></div><div class="text">${richNoteHtml(activity.Description, false)}</div></div></div></div>`;
  }

  function bs5NoteToolbar(note) {
    if (!note.DisplayToolbar) return '';
    const editItem = note.CanWrite
      ? '<li role="presentation"><a class="edit-link dropdown-item" href="#" role="menuitem" tabindex="-1"><span class="fa fa-edit fa-fw" aria-hidden="true"></span> Edit</a></li>'
      : '';
    const deleteItem = note.CanDelete
      ? '<li role="presentation"><a class="delete-link dropdown-item" href="#" role="menuitem" tabindex="-1"><span class="fa-solid fa-trash-can" aria-hidden="true"></span>Delete</a></li>'
      : '';
    return `<div class="toolbar dropdown float-end" style="z-index: 1; position: relative;"><button aria-expanded="false" aria-label="action menu" class="btn btn-default btn-sm" data-bs-toggle="dropdown" href="#"><span class="fa fa-caret-down fa-fw" aria-hidden="true"></span></button><ul class="dropdown-menu" role="menu">${editItem}${deleteItem}</ul></div>`;
  }

  function bs5NoteAttachment(note, url) {
    if (!note.HasAttachment) return '';
    const thumbnail = note.AttachmentIsImage
      ? `<div class="img float-start"><a class="thumbnail" href="${esc(url)}" target="_blank"><img alt="${esc(note.AttachmentFileName)}" class="img-thumbnail" src="${esc(url)}"></a></div>`
      : '';
    return `<div class="attachment alert alert-block clearfix">${thumbnail}<div class="link float-start"><span class="fa fa-file" aria-hidden="true"></span> <a href="${esc(url)}" target="_blank">${esc(note.AttachmentFileName)} (${esc(note.AttachmentSizeDisplay)})</a></div></div>`;
  }

  function bs5NoteCard(note, pattern, rich = false) {
    const created = note.CreatedOnDisplay ? new Date(note.CreatedOnDisplay) : null;
    const stamp = created && !Number.isNaN(created.getTime()) ? created : null;
    const url = `${note.AttachmentUrl}?t=${Date.now()}`;
    const toolbar = bs5NoteToolbar(note);
    const attachment = bs5NoteAttachment(note, url);
    const text = rich
      ? richNoteHtml(note.UnformattedText)
      : esc(note.UnformattedText).replaceAll(/\r\n?|\n/g, '<br />');
    const postedBy = note.PostedByName ? `<div class="createdby text-muted">${esc(note.PostedByName)}</div>` : '';
    return `<div class="note" data-attachmentfilename="${esc(note.AttachmentFileName ?? '')}" data-attachmentfilesize="${esc(note.AttachmentSizeDisplay ?? '')}" data-attachmentisimage="${note.AttachmentIsImage}" data-attachmenturl="${esc(url)}" data-candelete="${note.CanDelete}" data-canedit="${note.CanWrite}" data-hasattachment="${note.HasAttachment}" data-id="${esc(note.Id)}" data-isprivate="${note.IsPrivate}" data-subject="${esc(note.Subject ?? '')}" data-unformattedtext="${esc(note.UnformattedText)}"><div class="row"><div class="col-md-3 metadata"><div class="postedon" tabindex="0"><abbr class="timeago" data-datetime="${esc(note.CreatedOnDisplay ?? '')}" title="${esc(stamp && pattern ? formatLocal(stamp, pattern) : (note.CreatedOnDisplay ?? ''))}">${esc(stamp ? timeAgo(stamp) : (note.CreatedOnDisplay ?? ''))}</abbr></div>${postedBy}${note.IsPrivate ? '<div class="label label-warning">Private</div>' : ''}</div><div class="col-md-9 content">${toolbar}<div class="text" tabindex="1">${text}</div>${attachment}</div></div></div>`;
  }

  function initNotes(container) {
    if (container.__ppNotes) return;
    container.__ppNotes = true;
    const regarding = (() => {
      try {
        return JSON.parse(container.getAttribute('data-target') || container.getAttribute('data-bs-target') || '{}'); // NOSONAR: actual attributes exclude inherited dataset values
      } catch {
        return {};
      }
    })();
    const list = container.querySelector('.notes');
    const pager = container.querySelector('.notes-pagination');
    const state = { page: 1, request: 0 };
    // The Bootstrap 5 control (data-bs-target) moves its dialogs to the document body and shows
    // its list only when it has notes.
    const bs5 = container.hasAttribute('data-bs-target'); // NOSONAR: actual attributes exclude inherited dataset values
    const rich = container.getAttribute('data-rte-enabled') === 'True'; // NOSONAR: actual attributes exclude inherited dataset values
    const timeline = container.getAttribute('data-is-timeline') === 'True'; // NOSONAR: actual attributes exclude inherited dataset values
    if (bs5)
      for (const name of ['.modal-editnote', '.modal-deletenote', '.modal-addnote']) {
        const modal = container.querySelector(`:scope > ${name}`);
        if (modal) document.body.append(modal);
      }
    const show = (selector) => {
      for (const name of ['.notes-empty', '.notes-access-denied', '.notes-error', '.notes-loading']) {
        const node = container.querySelector(name);
        if (node) node.style.display = name === selector ? 'block' : 'none';
      }
      if (bs5) {
        // A shown list keeps an empty style attribute (style="").
        if (list) list.style.display = selector ? 'none' : '';
        const more = container.querySelector('.notes-loading-more');
        if (more) more.style.display = 'none';
      }
    };
    const load = (page = 1) => {
      const request = ++state.request;
      state.page = page;
      show('.notes-loading');
      return post(
        container.getAttribute('data-url-get') ?? null, // NOSONAR: actual attributes exclude inherited dataset values
        {
          regarding: bs5 ? regarding : { LogicalName: regarding.LogicalName, Id: regarding.Id },
          orders: JSON.parse(container.getAttribute('data-orders') || '[]'), // NOSONAR: actual attributes exclude inherited dataset values
          page,
          pageSize: Number(container.getAttribute('data-pagesize')) || 10, // NOSONAR: actual attributes exclude inherited dataset values
        },
        // The Bootstrap 5 bundle's notes getData posts with global: false (add, edit and delete keep jQuery's default).
        bs5 ? { jsonType: 'application/json', global: false } : {},
      )
        .then((data) => {
          if (request !== state.request) return;
          const pages = Number(data.PageCount);
          if (Number.isSafeInteger(pages) && pages >= 0 && page > Math.max(1, pages)) return load(Math.max(1, pages));
          show(data.Records?.length ? null : '.notes-empty');
          renderNotesPagination(pager, pages, page, data.Records?.length, bs5);
          const pattern = document.body?.getAttribute('data-datetimeformat'); // NOSONAR: actual attributes exclude inherited dataset values
          const legacyNoteCard = (note) => {
            const toolbar = note.DisplayToolbar
              ? `<div class="toolbar dropdown pull-right"><a href="#" class="edit-link" title="Edit">Edit</a> <a href="#" class="delete-link" title="Delete">Delete</a></div>`
              : '';
            const attachment = note.HasAttachment
              ? `<div class="attachment alert alert-block alert-info clearfix"><div class="link pull-left"><a href="${esc(note.AttachmentUrl)}?t=${Date.now()}"><span class="fa fa-file" aria-hidden="true"></span> ${esc(note.AttachmentFileName)} (${esc(note.AttachmentSizeDisplay)})</a></div></div>`
              : '';
            return `<div class="note" data-id="${esc(note.Id)}" data-canedit="${note.CanWrite}" data-candelete="${note.CanDelete}" data-unformattedtext="${esc(note.UnformattedText)}" data-isprivate="${note.IsPrivate}" data-hasattachment="${note.HasAttachment}" data-attachmentfilename="${esc(note.AttachmentFileName ?? '')}" data-attachmentfilesize="${esc(note.AttachmentSizeDisplay ?? '')}" data-attachmenturl="${esc(note.AttachmentUrl ?? '')}"><div class="row"><div class="col-sm-3 metadata"><div class="postedon"><abbr class="timeago" title="${esc(note.CreatedOnDisplay ?? '')}">${esc(note.CreatedOnDisplay ?? '')}</abbr></div><div class="createdby text-muted">${esc(note.PostedByName ?? '')}</div>${note.IsPrivate ? '<div class="label label-warning">Private</div>' : ''}</div><div class="col-sm-9 content">${toolbar}<div class="text">${rich ? richNoteHtml(note.Text) : (note.Text ?? '')}</div>${attachment}</div></div></div>`;
          };
          const card = (note) => {
            if (timeline) return activityCard(note, pattern, bs5);
            return bs5 ? bs5NoteCard(note, pattern, rich) : legacyNoteCard(note);
          };
          list.innerHTML = (data.Records ?? []).map(card).join('');
          trigger(container, 'loaded');
        })
        .catch((error) => {
          if (request !== state.request) return;
          show('.notes-error');
          const details = container.querySelector('.notes-error .details');
          if (details) details.textContent = error.message;
        });
    };
    pager?.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-page]');
      if (button && !button.disabled) void load(Number(button.dataset.page));
    });
    const readFile = (input) =>
      new Promise((resolve, reject) => {
        const file = input?.files?.[0];
        if (!file) return resolve(null);
        const reader = new FileReader();
        reader.onload = () =>
          resolve({ name: file.name, type: file.type, content: String(reader.result).replace(/^data:[^,]*,/, '') }); // NOSONAR: stringification is intentional here
        reader.onerror = () => reject(reader.error); // NOSONAR: forward the native FileReader rejection value
        reader.readAsDataURL(file);
      });
    const dialog = (selector) => container.querySelector(selector) || document.querySelector(selector);
    // The Bootstrap 5 control posts the dialog form's fields (urlencoded, or multipart with a
    // chosen file) with the control's attachment settings; the Bootstrap 3 runtime posts JSON.
    const formBody = (modal, extra) => {
      const input = modal.querySelector('input[type="file"]');
      const fields = {
        ...extra,
        text: noteField(modal).get(),
        isRequired: '',
        isPrivate: String(modal.querySelector('input[name="isPrivate"]')?.checked ?? false),
        attachmentSettings: container.getAttribute('data-attachmentsettings') ?? '', // NOSONAR: actual attributes exclude inherited dataset values
      };
      const files = [...(input?.files ?? [])];
      const body = files.length ? new FormData() : new URLSearchParams();
      for (const [name, value] of Object.entries(fields)) body.append(name, value);
      // A comment takes several files, and its request names no file field without one (recorded 2026-12-24, two runs).
      if (timeline) for (const file of files) body.append('file', file);
      else body.append('file', files[0] ?? '');
      return body;
    };
    // The timeline disables the button that was pressed while its request runs (recorded 2026-12-24, two runs).
    const busy = (modal, disabled) => {
      const primary = timeline && modal.querySelector('.modal-footer .primary');
      if (primary) primary.disabled = disabled;
    };
    const submit = (modal, url, extra) => {
      busy(modal, true);
      return (
        bs5 || timeline
          ? post(url, formBody(modal, extra), { json: false, form: true })
          : readFile(modal.querySelector('input[type="file"]')).then((file) =>
              post(
                url,
                {
                  ...extra,
                  text: noteField(modal).get(),
                  isPrivate: modal.querySelector('input[name="isPrivate"]')?.checked ?? false,
                  file,
                },
                { json: true },
              ),
            )
      )
        .finally(() => busy(modal, false))
        .then(() => {
          hideModal(modal);
          // The Bootstrap 5 add dialog is reset: an empty note and a fresh file input without
          // the label and tab stop the dialog markup gave the first one.
          if ((bs5 || timeline) && modal.matches('.modal-addnote')) {
            noteField(modal).set('');
            const input = modal.querySelector('input[type="file"]');
            if (input) {
              const fresh = document.createElement('input');
              fresh.type = 'file';
              fresh.name = input.name;
              fresh.multiple = input.multiple;
              if (input.hasAttribute('accept')) fresh.setAttribute('accept', input.getAttribute('accept'));
              input.replaceWith(fresh);
            }
          }
          void load(state.page);
        })
        .catch((error) => {
          modal.querySelector('.modal-body > .alert')?.remove();
          modal
            .querySelector('.modal-body')
            .insertAdjacentHTML(
              'afterbegin',
              `<div class="alert alert-block alert-danger error${timeline ? ' clearfix' : ''}">${esc(error.message)}</div>`,
            );
        });
    };
    container.querySelector('.addnote')?.addEventListener('click', (event) => {
      event.preventDefault();
      const modal = dialog('.modal-addnote');
      if (!modal) return;
      if (noteField(modal).get()) noteField(modal).set('');
      const primary = modal.querySelector('.modal-footer .primary');
      const replacement = primary.cloneNode(true);
      primary.replaceWith(replacement);
      replacement.addEventListener('click', () =>
        submit(modal, /* NOSONAR */ container.getAttribute('data-url-add') ?? null, {
          // NOSONAR: read actual attributes, not inherited dataset properties
          // NOSONAR: actual attributes exclude inherited dataset values
          regardingEntityLogicalName: regarding.LogicalName,
          regardingEntityId: regarding.Id,
        }),
      );
      showModal(modal);
    });
    list?.addEventListener('click', (event) => {
      const link = event.target.closest('.edit-link, .delete-link');
      if (!link) return;
      event.preventDefault();
      const note = link.closest('.note');
      const id = note.getAttribute('data-id'); // NOSONAR: reads attributes of observed DOM, dataset would differ
      if (link.classList.contains('delete-link')) {
        const modal = dialog('.modal-deletenote');
        const run = () =>
          post(container.getAttribute('data-url-delete') ?? null, { id }, { json: true }) // NOSONAR: actual attributes exclude inherited dataset values
            .then(() => {
              if (modal) hideModal(modal);
              void load(state.page);
            })
            .catch((error) => notify(container, error.message));
        if (!modal) return run();
        const primary = modal.querySelector('.modal-footer .primary');
        const replacement = primary.cloneNode(true);
        primary.replaceWith(replacement);
        replacement.addEventListener('click', run);
        showModal(modal);
        return;
      }
      const modal = dialog('.modal-editnote');
      if (!modal) return;
      noteField(modal).set(note.getAttribute('data-unformattedtext') ?? ''); // NOSONAR: actual attributes exclude inherited dataset values
      const primary = modal.querySelector('.modal-footer .primary');
      const replacement = primary.cloneNode(true);
      primary.replaceWith(replacement);
      replacement.addEventListener('click', () => submit(modal, container.getAttribute('data-url-edit'), { id })); // NOSONAR: reads attributes of observed DOM, dataset would differ
      showModal(modal);
    });
    on(container, 'refresh', (event, page) => {
      if (event.target === container) void load(Number(page) || state.page);
    });
    void load(1);
  }

  function notesPageButton(page, label, disabled, bs5) {
    const item = bs5 ? ' class="page-item"' : '';
    const css = bs5 ? 'page-link' : 'btn btn-default btn-sm';
    return `<li${item}><button type="button" class="${css}" data-page="${page}"${disabled ? ' disabled' : ''}>${label}</button></li>`;
  }

  function renderNotesPagination(pager, pages, page, records, bs5) {
    if (!pager) return;
    // The Bootstrap 5 control hides its pager for one populated page and leaves the initial empty one alone.
    if (Number.isSafeInteger(pages) && pages > 1 && records) {
      pager.dataset.pages = String(pages);
      pager.dataset.currentPage = String(page);
      pager.style.removeProperty('display');
      pager.innerHTML = `<ul class="pagination">${notesPageButton(page - 1, 'Previous page', page <= 1, bs5)}<li aria-current="page"><span class="${bs5 ? 'page-link' : ''}">Page ${page} of ${pages}</span></li>${notesPageButton(page + 1, 'Next page', page >= pages, bs5)}</ul>`;
      return;
    }
    pager.replaceChildren();
    pager.dataset.pages = '1';
    pager.dataset.currentPage = '1';
    if (records && bs5) pager.style.display = 'none';
    else if (pager.style.display) pager.style.removeProperty('display');
  }

  // ---- metadata filter apply (serialized-query)
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-serialized-query]');
    // The modern list handles its own Apply click and refreshes in place.
    if (!button || button.closest('[data-pp-modern-list-filter]')) return;
    const list = button.closest('.entitylist');
    const target = document.querySelector(button.getAttribute('data-target') ?? null); // NOSONAR: actual attributes exclude inherited dataset values
    if (!target) return;
    event.preventDefault();
    const parameters = new URLSearchParams();
    for (const input of target.querySelectorAll('input, select')) {
      if (!input.name || input.disabled) continue;
      if ((input.type === 'checkbox' || input.type === 'radio') && !input.checked) continue;
      // Every successful control posts, empty text boxes and selects included (metaFilter "0=&1=1&8=").
      parameters.append(input.name, input.value);
    }
    // A space goes out as %20, as recorded; a typed plus sign is %2B already.
    const serialized = parameters.toString().replaceAll('+', '%20');
    const grid = list?.querySelector('.entity-grid');
    if (grid) {
      trigger(grid, 'metafilter', serialized);
      return;
    }
    const url = new URL(location.href);
    url.searchParams.set(button.getAttribute('data-serialized-query') ?? null, serialized); // NOSONAR: actual attributes exclude inherited dataset values
    location.assign(url.href);
  });

  // ---- SharePoint document control (sharepoint-documents.mjs sharePointControlMarkup and its services)
  // The list posts { regarding, sortExpression, page, pageSize, folderPath } and shows the access-denied, config-error,
  // error or empty panel from the answer (hosted session F7); a failed Add files or New folder puts the answer's Message
  // into the dialog. Folder navigation, the breadcrumbs, the size refusal text and the destination line are local: F7 could
  // not record them with SharePoint on.
  const SHAREPOINT_PANELS = [
    '.sharepoint-empty',
    '.sharepoint-access-denied',
    '.sharepoint-config-error',
    '.sharepoint-error',
    '.sharepoint-loading',
  ];
  function initSharePoint(container) {
    if (container.__ppSharePoint) return;
    container.__ppSharePoint = true;
    const read = (name) => container.getAttribute(name); // NOSONAR: actual attributes exclude inherited dataset values
    let regarding = {};
    try {
      regarding = JSON.parse(read('data-bs-target') || '{}');
    } catch {
      regarding = {};
    }
    const canDelete = read('data-delete-enabled') === 'True';
    const pageSize = Number(read('data-pagesize')) || 10;
    const maxFile = Number(read('data-maxfileuploadsize')) || 10;
    const maxTotal = Number(read('data-maxtotaluploadsize')) || 50;
    const output = container.querySelector('.sharepoint-data');
    const crumbs = container.querySelector('.sharepoint-breadcrumbs');
    const pager = container.querySelector('.sharepoint-pagination');
    const label = container.closest('td')?.querySelector('label.field-label')?.textContent?.trim() || 'Documents';
    const state = { folderPath: '', page: 1, sort: 'FileLeafRef ASC', request: 0 };
    const show = (selector) => {
      for (const name of SHAREPOINT_PANELS) {
        const node = container.querySelector(`:scope > ${name}`);
        if (node) node.style.display = name === selector ? '' : 'none';
      }
    };
    // A listed file's link stays on this portal (the local download route); any other address is dropped.
    const sameOrigin = (value) => {
      try {
        const address = new URL(String(value ?? ''), location.href);
        const local = address.pathname + address.search;
        // A path that starts like a protocol-relative URL (/.//host normalises to //host) would leave the portal.
        return address.origin === location.origin &&
          ['http:', 'https:'].includes(address.protocol) &&
          !/^\/[/\\]/.test(local)
          ? local
          : '#';
      } catch {
        return '#';
      }
    };
    // A service URL outside this portal is refused before any request (the token never leaves the portal).
    const service = (name) => {
      const url = sameOrigin(read(name));
      return url === '#' ? Promise.reject(new Error('Error completing request.')) : url;
    };
    const send = (name, body, options) => Promise.resolve(service(name)).then((url) => post(url, body, options));
    const actionMenu = (last) => {
      if (!canDelete) return '';
      const menuClass = last ? ' dropup ' : ' dropdown ';
      return `<td aria-label="action menu"><div class="${menuClass}"><button aria-expanded="false" aria-label="action menu" class="btn btn-default btn-sm" data-bs-toggle="dropdown" href="#" role="button"><span class='fa fa-chevron-circle-down fa-fw' aria-hidden='true'></span></button><ul class="dropdown-menu" role="menu"><li role="presentation"><a class="dropdown-item delete-link" href="#" role="menuitem" tabindex="-1"><span class='fa-solid fa-trash-can' aria-hidden='true'></span>Delete</a></li></ul></div></td>`;
    };
    const modified = (item) => {
      const stamp = item.ModifiedOnDisplay ? new Date(item.ModifiedOnDisplay) : null;
      const text = stamp && !Number.isNaN(stamp.getTime()) ? timeAgo(stamp) : (item.ModifiedOnDisplay ?? '');
      return `<td class="postedon"><abbr class="timeago" data-datetime="${esc(item.ModifiedOnDisplay)}" title="${esc(item.ModifiedOnDisplay)}">${esc(text)}</abbr></td>`;
    };
    // The rows of the platform's list template (#sharepoint-template) for the answer's items.
    const row = (item, index, items) => {
      const last = index === items.length - 1;
      if (item.IsFolder)
        return `<tr class="sp-item" data-foldername="${esc(item.Name)}" data-folderpath="${esc(item.FolderPath)}" data-id="${esc(item.Id)}"><td data-type="System.String" data-value="${esc(item.Name)}"><a class="sharepoint-custom-icon folder-link" data-folderpath="${esc(item.FolderPath)}" href="#"><span class='fa fa-folder text-primary' aria-hidden='true'></span><span class='sharepoint-custom-underline' title='${esc(item.Name)}'><span> ${esc(item.Name)} </span></span></a></td>${modified(item)}${actionMenu(last)}</tr>`;
      const url = sameOrigin(item.Url);
      return `<tr class="sp-item" data-filename="${esc(item.Name)}" data-id="${esc(item.Id)}" data-url="${esc(url)}"><td data-type="System.String" data-value="${esc(item.Name)}"><a class="sharepoint-custom-icon" href="${esc(url)}" target="_blank"><span class='fa fa-file-o' aria-hidden='true'></span><span class='sharepoint-custom-underline' title='${esc(item.Name)} (${esc(item.FileSizeDisplay)})'><span>${esc(item.Name)} <small>(${esc(item.FileSizeDisplay)})</small></span></span></a></td>${modified(item)}${actionMenu(last)}</tr>`;
    };
    const head = () => {
      const template = container.querySelector('#sharepoint-template')?.innerHTML ?? '';
      return /<thead>[\s\S]*?<\/thead>/.exec(template)?.[0] ?? '';
    };
    function renderCrumbs() {
      if (!crumbs) return;
      if (!state.folderPath) {
        crumbs.replaceChildren();
        crumbs.style.display = 'none';
        return;
      }
      const names = state.folderPath.split('/');
      crumbs.innerHTML = [
        `<li class="breadcrumb-item"><a href="#" data-folderpath="">${esc(label)}</a></li>`,
        ...names.map((name, index) =>
          index === names.length - 1
            ? `<li class="breadcrumb-item active" aria-current="page">${esc(name)}</li>`
            : `<li class="breadcrumb-item"><a href="#" data-folderpath="${esc(names.slice(0, index + 1).join('/'))}">${esc(name)}</a></li>`,
        ),
      ].join('');
      crumbs.style.display = '';
    }
    function load(page = state.page) {
      const request = ++state.request;
      state.page = page;
      output.replaceChildren();
      show('.sharepoint-loading');
      return send(
        'data-url-get',
        { regarding, sortExpression: state.sort, page, pageSize, folderPath: state.folderPath },
        { jsonType: 'application/json', global: false },
      )
        .then((data) => {
          if (request !== state.request) return;
          if (!data || typeof data !== 'object') throw new Error('Error completing request.');
          renderCrumbs();
          if (data.AccessDenied) return show('.sharepoint-access-denied');
          if (data.ConfigError) return show('.sharepoint-config-error');
          const items = data.SharePointItems ?? [];
          // A page past the last one (its last item was deleted) steps back to the last page that has items.
          const last = Math.max(1, Math.ceil((Number(data.TotalCount) || 0) / pageSize));
          if (!items.length && Number(data.TotalCount) > 0 && page > last) return load(last);
          if (!items.length) {
            renderNotesPagination(pager, 1, 1, 0, true);
            if (pager) pager.style.display = 'none';
            return show('.sharepoint-empty');
          }
          show(null);
          output.innerHTML = `<div class="view-grid"><table aria-label="Document list" aria-live="polite" aria-relevant="additions" class="table-striped table">${head()}${items.map(row).join('')}</table></div>`;
          renderNotesPagination(pager, Math.ceil((Number(data.TotalCount) || 0) / pageSize), page, items.length, true);
          trigger(container, 'loaded');
        })
        .catch(() => {
          if (request !== state.request) return;
          if (pager) pager.style.display = 'none';
          show('.sharepoint-error');
        });
    }
    const open = (folderPath) => {
      state.folderPath = folderPath;
      void load(1);
    };
    const alertIn = (modal, text) => {
      modal.querySelector('.modal-body > .alert')?.remove();
      modal
        .querySelector('.modal-body')
        .insertAdjacentHTML(
          'afterbegin',
          `<div class="alert alert-block alert-danger error clearfix">${esc(text)}</div>`,
        );
    };
    // Each dialog opens with a fresh primary handler, no earlier error and the current folder as its destination.
    const prepare = (modal, run) => {
      modal.querySelector('.modal-body > .alert')?.remove();
      for (const group of modal.querySelectorAll('.destination-group')) {
        group.style.display = state.folderPath ? '' : 'none';
        const line = group.querySelector('.destination-folder');
        if (line) line.textContent = state.folderPath ? `${label}/${state.folderPath}` : '';
      }
      const primary = modal.querySelector('.modal-footer .primary');
      const replacement = primary.cloneNode(true);
      primary.replaceWith(replacement);
      replacement.addEventListener('click', () => run(replacement));
      return replacement;
    };
    const finish = (modal, request) =>
      request
        .then(() => {
          hideModal(modal);
          void load(state.page);
        })
        .catch((error) => alertIn(modal, error.message));
    container.querySelector('a.add-file')?.addEventListener('click', (event) => {
      event.preventDefault();
      const modal = container.querySelector('.modal-add-file');
      if (!modal) return;
      const input = modal.querySelector('input[name="file"]');
      if (input) input.value = '';
      prepare(modal, () => {
        const files = [...(input?.files ?? [])];
        if (!files.length) return;
        const large = files.find((file) => file.size > maxFile * 1048576);
        if (large) return alertIn(modal, `The file ${large.name} exceeds the maximum upload size of ${maxFile} MB.`);
        if (files.reduce((sum, file) => sum + file.size, 0) > maxTotal * 1048576)
          return alertIn(modal, `The files exceed the maximum total upload size of ${maxTotal} MB.`);
        const body = new FormData();
        body.append('regardingEntityLogicalName', regarding.LogicalName ?? '');
        body.append('regardingEntityId', regarding.Id ?? '');
        for (const file of files) body.append('files', file);
        body.append('overwrite', String(Boolean(modal.querySelector('input[name="overwrite"]')?.checked)));
        if (state.folderPath) body.append('folderPath', state.folderPath);
        void finish(modal, send('data-url-add-files', body, { json: false, form: true }));
      });
      showModal(modal);
    });
    container.querySelector('a.add-folder')?.addEventListener('click', (event) => {
      event.preventDefault();
      const modal = container.querySelector('.modal-add-folder');
      if (!modal) return;
      const name = modal.querySelector('#FolderName');
      if (name) name.value = '';
      const primary = prepare(modal, () =>
        finish(
          modal,
          send(
            'data-url-add-folder',
            { regarding, name: name?.value ?? '', folderPath: state.folderPath },
            { json: false, jsonType: 'application/json' },
          ),
        ),
      );
      // Create folder stays disabled until the name has text.
      primary.disabled = true;
      if (name) name.onkeyup = () => (primary.disabled = !name.value.trim());
      showModal(modal);
    });
    container.addEventListener('click', (event) => {
      const crumb = event.target.closest('.sharepoint-breadcrumbs a[data-folderpath]');
      const folder = event.target.closest('.sharepoint-data a.folder-link');
      const sort = event.target.closest('.sharepoint-data th.sort-enabled');
      const remove = event.target.closest('.sharepoint-data .delete-link');
      const page = event.target.closest('.sharepoint-pagination button[data-page]');
      if (!crumb && !folder && !sort && !remove && !page) return;
      event.preventDefault();
      if (crumb || folder) return open((crumb ?? folder).getAttribute('data-folderpath') ?? ''); // NOSONAR: actual attributes exclude inherited dataset values
      if (page) return page.disabled ? undefined : void load(Number(page.getAttribute('data-page'))); // NOSONAR: actual attributes exclude inherited dataset values
      if (sort) {
        const name = sort.getAttribute('data-sort-name'); // NOSONAR: actual attributes exclude inherited dataset values
        const ascending = `${name} ASC`;
        state.sort = `${name} ${state.sort === ascending ? 'DESC' : 'ASC'}`;
        return void load(1);
      }
      const item = remove.closest('tr.sp-item');
      const modal = container.querySelector(
        item.dataset.foldername === undefined ? '.modal-delete-file' : '.modal-delete-folder',
      );
      if (!modal) return;
      prepare(modal, () =>
        finish(
          modal,
          send(
            'data-url-delete',
            { regarding, id: item.getAttribute('data-id'), folderPath: state.folderPath }, // NOSONAR: actual attributes exclude inherited dataset values
            { json: false, jsonType: 'application/json' },
          ),
        ),
      );
      showModal(modal);
    });
    on(container, 'refresh', (event) => {
      if (event.target === container) void load(state.page);
    });
    void load(1);
  }

  // ---- modal form completion
  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin || event.data !== 'Success') return;
    for (const element of document.querySelectorAll('.entity-grid')) {
      const grid = element.__ppEntityGrid;
      if (!grid?.enableActions) continue;
      // Only the sending frame's dialog closes. A late save can still refresh the grid after another dialog opens.
      const frames = [...element.querySelectorAll(':scope > .modal-form iframe')];
      const sender = frames.find((frame) => frame.contentWindow === event.source);
      if (!sender) continue;
      const modal = sender.closest('.modal-form');
      if (modal.matches('.in, .show')) hideModal(modal);
      trigger(element, 'refresh');
    }
  });

  // ---- initialisation
  function initialisePageGrids(root, { prepare = false } = {}) {
    for (const element of root.querySelectorAll('.entity-grid')) {
      if (element.closest('.entity-lookup, .entity-associate')) continue;
      const grid = element.__ppEntityGrid;
      if (grid) {
        if (!prepare && grid.initialLoadPending) void grid.load(1);
      } else if (!prepare || element.dataset.deferLoading !== 'true') {
        new EntityGrid(element, { prepare });
      }
    }
  }

  function initialise(root = document) {
    // Notes load before the grids: the notes POST precedes the subgrid POST.
    for (const notes of root.querySelectorAll('.entity-notes, .entity-timeline')) initNotes(notes);
    for (const documents of root.querySelectorAll('.sharepoint-grid')) initSharePoint(documents);
    initialisePageGrids(root);
    for (const lookup of root.querySelectorAll('.entity-lookup')) initLookup(lookup);
    for (const associate of root.querySelectorAll('.entity-associate')) initAssociate(associate);
  }
  globalThis.__portalSimulation = globalThis.__portalSimulation || {};
  globalThis.__portalSimulation.nativeGrid = { initialise, EntityGrid };
  const start = () => {
    const $ = jq();
    if (!$) return initialise();
    // Authored ready handlers can tag the grid's table and subscribe before the first row request.
    initialisePageGrids(document, { prepare: true });
    $(() => initialise());
  };
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', start, { capture: true, once: true });
  else start();
})();
