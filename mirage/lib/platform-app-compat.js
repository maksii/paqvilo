/*
 * Local equivalent of the document-ready behaviour of the Power Pages app bundle
 * (/resource/powerappsportal/dist/app.bundle-<hash>.js) that page scripts and the DOM rely on.
 * The bundle's entity grid, subgrid, lookup and notes runtime is lib/entity-grid-compat.js.
 * Local adapter contracts covered by synthetic DOM regressions:
 * - the heading announcer appended to every .page-header that contains an h1;
 * - dropdown, label, radio, checkbox and option accessibility attributes;
 * - .crmEntityFormView role/aria-label, picklist option attributes, readonly control focus;
 * - portal.* helpers and the moment locale taken from <html lang>;
 * - the page parts that the bundle starts itself: search filter, sitemap states, notification, composite boxes, keyboard.
 * Left out: the HTML editor, Power BI, syntax colouring, and the libraries inside the bundles.
 * Loaded after the footer like the bundle; idempotent.
 */
(() => {
  'use strict';
  if (globalThis.__ppPlatformApp) return;
  globalThis.__ppPlatformApp = true;
  const jq = () => (typeof globalThis.jQuery?.fn?.jquery === 'string' ? globalThis.jQuery : null);
  // jQuery ready callbacks run after DOMContentLoaded listeners and after the ready
  // handlers that page scripts registered earlier, as the bundle's do.
  const ready = (fn) => {
    const $ = jq();
    if ($) $(fn);
    else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else setTimeout(fn);
  };
  const all = (selector, root = document) => [...root.querySelectorAll(selector)];
  const text = (element) => (element ? element.textContent : '');
  const resource = (key, fallback) => {
    const value = globalThis.ResourceManager?.[key];
    return typeof value === 'string' ? value : fallback;
  };
  const setAttributeFromTitle = (element) => {
    const title = element.getAttribute('title');
    if (title != null) element.setAttribute('aria-label', title);
  };
  const nextElement = (element) => element.nextElementSibling;
  const shown = (element) => element.getClientRects().length > 0;
  const bootstrap5 = () => Boolean(document.querySelector('script[src*=".BootstrapV5."]'));

  const portal = (globalThis.portal = globalThis.portal || {});
  portal.IsRequestedFromMaker ||= function ($element) {
    return Boolean($element ? $element.attr('data-gjs-type') : document.querySelector('div[data-gjs-type]'));
  };
  portal.setValidationSummaryFocus ||= function () {
    for (const summary of all('.validation-summary')) {
      if (!summary.getClientRects().length) continue;
      summary.removeAttribute('role');
      for (const header of all('.validation-header')) header.setAttribute('role', 'none');
      summary.setAttribute('tabindex', '0');
      summary.focus();
      for (const list of summary.querySelectorAll('ul')) list.setAttribute('role', 'presentation');
    }
  };
  // The errors of an account page: read out at once, and each a link to the box that it names.
  const focusLater = (element) =>
    setTimeout(() => {
      element.setAttribute('tabindex', '0');
      element.focus();
    }, 100);
  const summaryWithErrors = (id) => {
    const summary = id ? document.getElementById(id) : null;
    return summary?.querySelector('li') ? summary : null;
  };
  const linkError = (item, id) => {
    const link = document.createElement('a');
    link.setAttribute('href', `#${id}`);
    link.append(...item.childNodes);
    item.append(link);
  };
  const namedBox = (boxes, message) =>
    boxes.findIndex((box) => {
      const required = [...(box.labels ?? [])].filter((label) => label.classList.contains('required'));
      const name = required.map(text).join('').trim().toLowerCase();
      return name && (message.includes(name) || message.includes(box.id.trim().toLowerCase()));
    });
  portal.SetValidationSummary ||= function (id) {
    const summary = summaryWithErrors(id);
    if (!summary) return;
    for (const item of summary.querySelectorAll('li')) item.setAttribute('aria-label', item.innerHTML);
    if (![...summary.querySelectorAll('li')].at(-1).innerHTML) return;
    summary.setAttribute('role', 'alert');
    focusLater(summary);
  };
  globalThis.ConvertErrorstrtoLink ||= function (id) {
    const summary = document.getElementById(id);
    if (!summary) return;
    const form = bootstrap5() ? '.portal-form' : '.form-horizontal';
    const boxes = all(`${form} input`);
    const items = all('li', summary);
    for (const item of items) {
      const index = namedBox(boxes, item.innerHTML.toLowerCase());
      if (index >= 0) linkError(item, boxes.splice(index, 1)[0].id.trim());
    }
    if (summary.querySelector('a')) return;
    const first = all(`${form} :is(input, select, textarea, button):enabled:not([readonly])`).find(shown);
    for (const item of items) linkError(item, first?.id);
  };
  portal.UpdateValidationSummary ||= function (id) {
    const summary = summaryWithErrors(id);
    if (!summary) return;
    for (const list of summary.querySelectorAll('ul')) list.setAttribute('role', 'presentation');
    for (const tab of all('.nav.nav-tabs.nav-account > li.active > a')) {
      tab.removeAttribute('tabindex');
      tab.removeAttribute('aria-selected');
      tab.blur();
    }
    globalThis.ConvertErrorstrtoLink(id);
    focusLater(summary);
  };
  portal.addRoleOnCheckboxLabel ||= function (elements) {
    for (const element of jq() ? jq()(elements).toArray() : /* NOSONAR */ [].concat(elements ?? []))
      // NOSONAR: concat preserves spreadability and sparse input behavior
      // NOSONAR: concat preserves caller Symbol.isConcatSpreadable semantics
      element?.setAttribute?.('role', 'none');
  };
  const TOKENS = {
    yyyy: 'YYYY',
    yy: 'YY',
    MMMM: 'MMMM',
    MMM: 'MMM',
    MM: 'MM',
    M: 'M',
    dddd: 'dddd',
    ddd: 'ddd',
    dd: 'DD',
    d: 'D',
    HH: 'HH',
    H: 'H',
    hh: 'hh',
    h: 'h',
    mm: 'mm',
    m: 'm',
    ss: 'ss',
    s: 's',
    fff: 'SSS',
    tt: 'A',
    t: 'A',
  };
  const dotNetToMoment = (format) =>
    String(format ?? '').replace(
      /'([^']*)'|"([^"]*)"|yyyy|yy|M{1,4}|d{1,4}|H{1,2}|h{1,2}|m{1,2}|s{1,2}|fff|t{1,2}/g, // NOSONAR: regex kept: a rewrite would change matches or captures
      (token, single, double) => (single != null || double != null ? `[${single ?? double}]` : TOKENS[token]),
    );
  // The moment formats of the site's date and time at an element.
  const siteFormats = (element) => {
    const of = (name, fallback) =>
      dotNetToMoment(element.closest(`[data-${name}]`)?.getAttribute(`data-${name}`) || fallback);
    return { date: of('dateformat', 'MMMM d, yyyy'), time: of('timeformat', 'h:mm tt') };
  };
  const elementFormat = (element) => {
    const own = element.getAttribute('data-format'); // NOSONAR: read actual attributes, not inherited dataset properties
    const { date, time } = siteFormats(element);
    return own ? dotNetToMoment(own) : `${date} ${time}`;
  };
  // Liquid date output (<abbr class="timeago|posttime">) is reformatted with the site formats.
  portal.convertAbbrDateTimesToTimeAgo ||= function () {
    if (typeof globalThis.moment !== 'function') return;
    for (const selector of ['abbr.timeago', 'abbr.posttime'])
      for (const element of all(selector)) {
        const parsed = Date.parse(element.textContent);
        if (!parsed) continue;
        const value = globalThis.moment(parsed);
        const format = elementFormat(element);
        element.setAttribute(
          'title',
          selector === 'abbr.timeago' ? value.format('YYYY-MM-DDTHH:mm:ss') : value.format(format),
        );
        element.textContent = value.format(format);
      }
  };
  const setupTimes = () => {
    if (typeof globalThis.moment !== 'function') return;
    for (const element of all('time')) {
      const { date, time } = siteFormats(element);
      const value = globalThis.moment(element.getAttribute('datetime') ?? undefined);
      element.textContent = value.format(element.classList.contains('date-only') ? date : `${date} ${time}`);
    }
    for (const event of all('.vevent')) {
      const [start, end] = ['.dtstart', '.dtend'].map((selector) => event.querySelector(selector));
      const starts = Date.parse(text(start));
      const ends = Date.parse(text(end));
      if (starts) {
        start.textContent = globalThis.moment(starts).format(elementFormat(start));
        start.setAttribute('title', start.textContent);
      }
      if (!ends) continue;
      const value = globalThis.moment(ends);
      const sameDay = starts && value.isSame(globalThis.moment(starts), 'day');
      end.setAttribute('title', value.format(elementFormat(end)));
      end.textContent = value.format(sameDay ? siteFormats(end).time : elementFormat(end));
    }
  };

  const setupMenuSelection = () => {
    // Dropdowns and menus.
    for (const scope of ['.page_section .btn-select .dropdown-menu li a', '.navbar .btn-select .dropdown-menu li a'])
      all(scope)[0]?.setAttribute('aria-selected', 'true');
    for (const link of all('.dropdown-menu li a')) {
      link.addEventListener('focus', () => link.parentElement?.classList.add('active'));
      link.addEventListener('focusout', () => link.parentElement?.classList.remove('active'));
    }
    for (const lookup of all('tr td.clearfix.cell.lookup.form-control-cell .control .input-group'))
      lookup.setAttribute('role', 'none');
    for (const link of all('#profile-dropdown a')) link.setAttribute('role', 'button');
    for (const link of all('li.weblink>a[title="Home"]'))
      link.setAttribute('aria-label', resource('Home_DefaultText', 'Home'));
    for (const link of all('li.dropdown>a.navbar-icon'))
      link.setAttribute('title', resource('Search_DefaultText', 'Search'));
  };

  const setupRequiredLabels = () => {
    for (const label of all('label.required')) {
      const next = nextElement(label);
      if (!next) continue;
      for (const control of next.querySelectorAll('input,select,textarea')) {
        setAttributeFromTitle(control);
        control.setAttribute('aria-required', 'true');
      }
    }
  };

  const setupMenuAttributes = () => {
    for (const toggle of all('li.dropdown>a.dropdown-toggle')) {
      setAttributeFromTitle(toggle);
      toggle.setAttribute('aria-expanded', 'false');
      toggle.removeAttribute('aria-haspopup');
    }
    for (const toggle of all('li.dropdown>a.dropdown-toggle[role="menuitem"]'))
      toggle.setAttribute('aria-haspopup', 'true');
    for (const link of all('li.weblink.dropdown>a')) setAttributeFromTitle(link);
    for (const link of all('div.list-group>a')) setAttributeFromTitle(link);
  };

  const setupMenuLinks = () => {
    setupMenuSelection();
    setupRequiredLabels();
    setupMenuAttributes();
  };

  const setupRequiredControls = () => {
    for (const required of all('div.required'))
      for (const box of nextElement(required)?.querySelectorAll('input[type="checkbox"]') ?? [])
        box.setAttribute('aria-required', 'true');
    for (const radio of all('input[type="radio"]')) {
      radio.closest('tr')?.setAttribute('role', 'group');
      radio.closest('td')?.setAttribute('role', 'radiogroup');
    }
  };

  const setupNavigationState = () => {
    document.getElementById('_yuiResizeMonitor')?.removeAttribute('tabindex');
    for (const link of all('.nav.weblinks a'))
      if (link.getAttribute('href') === location.pathname) link.setAttribute('aria-current', 'page');
    for (const option of all('select>option'))
      if (option.text === '' && option.hasAttribute('label')) option.text = option.getAttribute('label');
  };

  const setupForms = (heading) => {
    // Forms.
    for (const form of all('.crmEntityFormView')) {
      form.setAttribute('role', 'form');
      form.setAttribute('aria-label', heading || resource('Entity_Form_Label', 'Basic Form'));
    }
    for (const input of all("input[type='file']"))
      input.addEventListener('keydown', (event) => {
        if ((event.keyCode || event.which) !== 13) return;
        event.stopPropagation();
        event.preventDefault();
        input.click();
      });
    const picklists = all('.control select.form-control.picklist');
    setupPicklists(picklists);
    setupReadOnlyFormFields();
  };

  const setupPicklists = (picklists) => {
    if (picklists[0]?.hasAttribute('required')) for (const picklist of picklists) picklist.removeAttribute('required');
    // Bootstrap 5 option sets (form-select) keep their options unannotated.
    for (const picklist of picklists.filter((candidate) => !candidate.classList.contains('form-select'))) {
      const options = [...picklist.options];
      options.forEach((option, index) => {
        const label = option.text.replace(/\s+/g, ' ').trim();
        option.dataset.originalText = label;
        option.text = label;
        option.setAttribute('aria-posinset', String(index + 1));
        option.setAttribute('aria-setsize', String(options.length));
      });
    }
  };

  const setupReadOnlyFormFields = () => {
    for (const form of all('.entity-form[readonly]'))
      for (const control of form.querySelectorAll(
        '.lookup[readonly], .picklist[readonly], .MultiSelectPicklist[readonly]',
      ))
        control.closest('.control')?.setAttribute('tabindex', '0');
    if (document.querySelector('div .info.required, div .table-info.required'))
      for (const input of all('input.form-control.input-text-box')) input.setAttribute('aria-required', 'true');
    // An empty read-only form box shows a muted dash, hidden from assistive technology.
    // A read-only file column's (hidden) file box gets none.
    // Composite boxes (full name, address) get the tooltip toggle on their control and no dash.
    for (const box of all('.crmEntityFormView [data-composite-control]'))
      box.closest('.control')?.setAttribute('data-bs-toggle', 'tooltip');
    addEmptyReadOnlyBoxDashes();
    addEmptyReadOnlySelectDashes();
    document.addEventListener(
      'change',
      (event) => {
        const dash = event.target?.nextElementSibling;
        if (dash?.__ppEmptyDash) dash.style.display = event.target.value ? 'none' : '';
      },
      true,
    );
  };

  const addEmptyReadOnlyBoxDashes = () => {
    const left = bootstrap5() ? ' left: 1px;' : '';
    for (const box of all(
      ".crmEntityFormView input[readonly]:not([type='hidden']):not([type='file']):not([data-composite-control]), .crmEntityFormView textarea[readonly]:not([data-composite-control])",
    )) {
      // A box with a placeholder shows its placeholder instead.
      if (box.value || box.placeholder || box.nextElementSibling?.__ppEmptyDash) continue;
      const dash = document.createElement('div');
      dash.__ppEmptyDash = true;
      dash.className = 'text-muted';
      dash.setAttribute('aria-hidden', 'true');
      // The Bootstrap 5 platform bundle writes an inline left; on a Bootstrap 3 site (whatever its page loads
      // itself) there is none and a site stylesheet's left rule places the dash (hosted read-only form captures).
      dash.setAttribute('style', `position: absolute; top: 4px;${left}`);
      dash.textContent = '—';
      box.parentElement.style.position = 'relative';
      box.after(dash);
    }
  };

  const addEmptyReadOnlySelectDashes = () => {
    // An empty read-only option set is hidden behind the dash.
    for (const select of all('.crmEntityFormView select[readonly]')) {
      if (select.value || select.nextElementSibling?.__ppEmptyDash) continue;
      const dash = document.createElement('div');
      dash.__ppEmptyDash = true;
      dash.className = 'text-muted';
      dash.setAttribute('aria-hidden', 'true');
      dash.setAttribute('style', 'top: 4px; left: 1px;');
      dash.textContent = '—';
      select.parentElement.style.position = 'relative';
      select.style.display = 'none';
      select.after(dash);
    }
  };

  const addHeadingAnnouncers = (heading) => {
    // Heading announcer.
    if (heading || document.querySelector('.page-header h1')) {
      for (const header of all('.page-header')) {
        const announcer = document.createElement('div');
        announcer.setAttribute('role', 'alert');
        announcer.setAttribute('aria-roledescription', 'heading');
        announcer.setAttribute('aria-label', heading);
        announcer.setAttribute('class', 'sr-only');
        header.appendChild(announcer);
      }
    }
  };

  ready(() => {
    if (typeof globalThis.moment?.locale === 'function')
      globalThis.moment.locale(document.documentElement.getAttribute('lang') || 'en');
    portal.convertAbbrDateTimesToTimeAgo();
    setupTimes();
    setupMenuLinks();
    setupRequiredControls();
    setupNavigationState();
    const heading = all('.page-header h1').map(text).join('');
    setupForms(heading);
    addHeadingAnnouncers(heading);
  });

  // Ads and polls (the bundle's adx.Ad, adx.AdPlacement, adx.Poll and adx.PollPlacement):
  // each .ad/.adplacement/.poll/.pollplacement element loads its data-url (GET) and shows
  // the returned markup; a poll submits the checked option to data-submit-url through
  // shell.ajaxSafePost and shows the returned results.
  const adx = (globalThis.adx = globalThis.adx || {});
  const load = (url) => {
    const $ = jq();
    if ($) return new Promise((resolve, reject) => $.ajax({ url, type: 'GET' }).then(resolve, reject));
    return fetch(url, { credentials: 'same-origin' }).then(
      (response) => (response.ok ? response.text() : Promise.reject(response)), // NOSONAR: rejection value is part of the contract
    );
  };
  const show = (element, html) => {
    element.innerHTML = String(html ?? '').trim();
    element.style.display = '';
  };
  const logPollPostFailure = (...details) => console.log({ m: 'Post Failed', d: details });
  const placement = (element, after) => {
    const url = element.getAttribute('data-url'); // NOSONAR: actual attributes exclude inherited dataset values
    element.style.display = 'none';
    const source = url ? load(url) : Promise.resolve(element.innerHTML);
    return source.then(
      (html) => {
        show(element, html);
        after?.();
      },
      (error) => console.error({ error, ad: element }),
    );
  };
  adx.Ad ||= function Ad(element) {
    this.init = () => placement(element);
  };
  adx.AdPlacement ||= function AdPlacement(element) {
    this.init = () => placement(element);
  };
  adx.Poll ||= function Poll(element) {
    const content = element.querySelector('.poll-content') ?? element;
    const toggle = (question) => {
      for (const panel of element.querySelectorAll('.poll-questionpanel')) panel.style.display = question ? '' : 'none';
      for (const panel of element.querySelectorAll('.poll-resultspanel')) panel.style.display = question ? 'none' : '';
    };
    const render = (html) => {
      show(content, html);
      const question = element.querySelector('.poll-questionpanel');
      this.id = question?.getAttribute('data-id') ?? null; // NOSONAR: actual attributes exclude inherited dataset values
      this.name = question?.getAttribute('data-name') ?? null; // NOSONAR: actual attributes exclude inherited dataset values
      this.submitted = !question;
      toggle(!this.submitted);
    };
    this.viewPoll = () => toggle(true);
    this.viewResults = () => {
      toggle(false);
      if (this.submitted) for (const back of element.querySelectorAll('.poll-return')) back.remove();
    };
    this.init = () => {
      const url = element.getAttribute('data-url'); // NOSONAR: actual attributes exclude inherited dataset values
      return (url ? load(url) : Promise.resolve(content.innerHTML)).then(
        (html) => {
          render(html);
          element.addEventListener('click', (event) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest('.poll-viewresults')) this.viewResults();
            else if (target?.closest('.poll-return')) this.viewPoll();
            else if (target?.closest('.poll-submit')) {
              const option = element.querySelector("input[id^='poll_option_']:checked")?.value;
              const submitUrl = element.getAttribute('data-submit-url'); // NOSONAR: actual attributes exclude inherited dataset values
              if (!option || !submitUrl || typeof globalThis.shell?.ajaxSafePost !== 'function') return;
              globalThis.shell
                .ajaxSafePost({
                  url: submitUrl,
                  async: false,
                  type: 'POST',
                  data: JSON.stringify({ pollId: this.id, optionId: option }),
                  contentType: 'application/json; charset=utf-8',
                })
                .then(render, logPollPostFailure);
            }
          });
        },
        (error) => console.error({ error, poll: element }),
      );
    };
  };
  adx.PollPlacement ||= function PollPlacement(element) {
    this.init = () => placement(element, () => all('.poll', element).forEach((poll) => new adx.Poll(poll).init()));
  };
  // File and image columns: the bundle's file control initialises the image value and the size
  // boxes with an empty value attribute (the server response omits it).
  ready(() => {
    for (const box of all(
      'input[type="hidden"][id$="hidden_image_size"], input[type="hidden"][id$="hidden_file_size"]',
    )) {
      const field = box.id.replace(/hidden_(?:image|file)_size$/, '');
      const file = document.getElementById(field) ?? document.getElementById(field + '_input_file');
      if (file?.type === 'file' && !box.hasAttribute('value')) box.setAttribute('value', '');
    }
    for (const image of all('input[type="file"][accept="image/*"]')) {
      const box = document.getElementById(image.id + 'hidden');
      if (box && !box.hasAttribute('value')) box.setAttribute('value', '');
    }
  });
  // The bundle starts the tooltips of the page, rows added later included, to the right of their elements (recorded
  // 2027-01-01 on a standard and an enhanced site). Popovers stay with the page.
  ready(() => {
    const $ = jq();
    const attribute = bootstrap5() ? 'data-bs-toggle' : 'data-toggle';
    const placement = document.querySelector('[dir=rtl]') ? 'left' : 'right';
    if ($?.fn.tooltip) $('body').tooltip({ selector: `[${attribute}=tooltip]`, container: 'body', placement });
  });
  // Elements with .has-tooltip, such as the text boxes of a list filter, have their own tooltip. The plugin moves the title
  // into its data attribute; that of Bootstrap 5 also names a box without a name, that of Bootstrap 3 leaves an empty title.
  ready(() => {
    const $ = jq();
    if ($?.fn.tooltip) $('.has-tooltip').tooltip({ container: 'body' });
  });
  ready(() => {
    for (const element of all('.poll')) if (!element.closest('.pollplacement')) new adx.Poll(element).init();
    for (const element of all('.pollplacement')) new adx.PollPlacement(element).init();
    for (const element of all('.ad')) new adx.Ad(element).init();
    for (const element of all('.adplacement')) new adx.AdPlacement(element).init();
  });
  const formLayout = (control) => {
    try {
      return JSON.parse(control.querySelector('[data-form-layout]')?.getAttribute('data-form-layout') || '{}'); // NOSONAR: reads attributes of observed DOM, dataset would differ
    } catch {
      return {}; // the form keeps its default actions
    }
  };
  const hideAction = (button) => {
    if (!button) return;
    // String append like jQuery addClass: the classList API would drop the repeated "btn".
    if (!button.classList.contains('hidden')) button.className = `${button.className} hidden`;
    button.style.display = 'none';
  };
  // entityform.js: the record's state hides the state action it rules out (the server
  // renders both buttons; the inapplicable one gains "hidden" and display: none). So does a criterion without a row.
  ready(() => {
    for (const row of all('.form-custom-actions')) {
      const layout = formLayout(row.closest('[id^="EntityFormControl"]') || document);
      for (const kind of ['Delete', 'Deactivate', 'Activate'])
        if (layout[`${kind}ActionLink`]?.Enabled === false)
          hideAction(row.querySelector(`button.${kind.toLowerCase()}-link`));
      const control = row.closest('[id^="EntityFormControl"]') || document;
      const state = control.querySelector('input[id$="_EntityFormView_EntityState"]')?.value;
      if (state == null || state === '') continue;
      hideAction(row.querySelector(Number(state) === 1 ? 'button.deactivate-link' : 'button.activate-link'));
    }
  });
  // Create related record action with a modal target form (entityform.js): the button opens the
  // form dialog of its filter criteria and points the dialog frame at the target form with the
  // current record and the page language (?id=<record>&entityformid=<form>&languagecode=<lcid>).
  document.addEventListener(
    'click',
    (event) => {
      const button = event.target?.closest?.('.form-custom-actions button.create-related-record-link');
      if (!button) return;
      const criteria = button.getAttribute('data-filtercriteriaid') ?? null; // NOSONAR: actual attributes exclude inherited dataset values
      const modal = [...document.querySelectorAll('section.modal-form-createrecord')].find(
        (candidate) => (candidate.getAttribute('data-filtercriteriaid') ?? null) === criteria, // NOSONAR: actual attributes exclude inherited dataset values
      );
      const frame = modal?.querySelector('iframe[data-page]');
      const control = button.closest('[id^="EntityFormControl"]') || document;
      const layout = formLayout(control);
      const formId = layout.CreateRelatedRecordActionLink?.EntityForm?.Id;
      if (!frame || !formId) return;
      const pagePath = frame.getAttribute('data-page'); // NOSONAR: actual attributes exclude inherited dataset values
      if (!pagePath?.trim()) return;
      let address;
      // URL parsing accepts malformed percent escapes; validate them before deriving a frame path.
      try {
        address = new URL(pagePath, location.href);
        decodeURI(address.href);
      } catch {
        return;
      }
      if (
        address.origin !== location.origin ||
        !['http:', 'https:'].includes(address.protocol) ||
        address.pathname.startsWith('//')
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const record = (control.querySelector('input[id$="_EntityFormView_EntityID"]')?.value || '').replace(/[{}]/g, '');
      const lcid = layout.LanguageCode || document.documentElement.getAttribute('crm-lcid') || '';
      const queryValue = (value) => encodeURIComponent(String(value ?? '')).replaceAll('%20', ' ');
      // Target-page options cannot override the action's record, form or language.
      for (const key of ['id', 'entityformid', 'languagecode']) address.searchParams.delete(key);
      const options = address.searchParams.toString();
      let src;
      try {
        src = `${address.pathname}?${options ? options + '&' : ''}id=${queryValue(record)}&entityformid=${queryValue(formId)}&languagecode=${queryValue(lcid)}${address.hash}`;
      } catch {
        return;
      }
      const loading = modal.querySelector('.form-loading');
      frame.addEventListener(
        'load',
        () => {
          if (loading) loading.style.display = 'none';
        },
        { once: true },
      );
      frame.setAttribute('src', src);
      const $ = jq();
      if ($?.fn?.modal) $(modal).modal('show');
      else if (globalThis.bootstrap?.Modal) globalThis.bootstrap.Modal.getOrCreateInstance(modal).show();
      // The shown dialog is labelled by its heading text.
      modal.setAttribute('aria-label', modal.querySelector('.modal-title')?.textContent ?? '');
    },
    true,
  );

  // ---- Page parts that the bundle starts itself. Each does what the recorded app bundles do (read 2027-01-02).

  // A drop-down that stands for a list box (.btn-select, as the search form has): the choice goes to the box that
  // data-target names. The element of data-focus is focused, then the button again (setupSubmenus).
  const setupSelectMenus = ($) => {
    $('.btn-select').each(function () {
      const $menu = $(this);
      const $list = $(document).find($menu.attr('data-target') || $menu.attr('data-bs-target') || []);
      const $selected = $menu.find('.btn .selected');
      const clear = () =>
        $menu.find('.dropdown-menu li').removeClass('active').find('a').attr('aria-selected', 'false');
      $list.on('change', () => {
        clear();
        $selected.text($list.find('option:selected').text());
      });
      $menu.find('.dropdown-menu li > a').on('click', function () {
        clear();
        $(this).attr('aria-selected', 'true').parent('li').addClass('active');
        $list.val($(this).data('value'));
        $selected.text($(this).text());
        $(document)
          .find($menu.attr('data-focus') || [])
          .trigger('focus');
      });
    });
  };
  // A box with data-query takes the value of that parameter of the page's address.
  const setupQueryBoxes = ($) => {
    const query = new URLSearchParams(location.search);
    $('[data-query]').each(function () {
      const values = query.getAll(this.getAttribute('data-query')); // NOSONAR: actual attributes exclude inherited dataset values
      if (values.length)
        $(this)
          .val(values.length > 1 ? values : values[0])
          .trigger('change');
    });
  };
  // The menu of the search filter: its parent opens and closes it and says so on its button.
  const FILTER_BUTTONS = '#search-filter, #search-filter-blogs';
  const setupSubmenus = ($) => {
    $('.dropdown-submenu').on('click', function (event) {
      const $buttons = $(this).toggleClass('open').find(FILTER_BUTTONS);
      let opened = false;
      $buttons.each(function () {
        const open = this.getAttribute('aria-expanded') !== 'true';
        this.setAttribute('aria-expanded', String(open));
        opened ||= open;
      });
      if (opened) $(this).find('.dropdown-menu li:first-child a').trigger('focus');
      event.stopPropagation();
      event.preventDefault();
    });
    $('.dropdown-submenu > :is(#search-filter, #search-filter-blogs)').on('focusout', function () {
      if (this.getAttribute('aria-expanded') !== 'true') $(this).parent().removeClass('open');
    });
    $('.dropdown-menu li a').on('click', function () {
      $(this).parent().parent().prev().first().trigger('focus');
    });
    $(document).on('click.bs.dropdown.data-api', '.dropdown form', (event) => {
      $(event.target)
        .closest('form')
        .find('.dropdown-submenu')
        .removeClass('open')
        .find('#search-filter')
        .attr('aria-expanded', 'false');
    });
    // Tab on the last entry returns to the first one; arrow down on a closed menu enters it.
    $('body').on('keydown', '.dropdown', function (event) {
      const list = event.target.parentElement?.parentElement;
      if (event.key === 'Tab' && !event.shiftKey && list?.className.includes('dropdown')) {
        if (list.lastElementChild?.className === 'active') {
          $(list.firstElementChild).children().first().trigger('focus');
          event.preventDefault();
        }
      }
      if (event.key !== 'ArrowDown' || $('.dropdown').hasClass('open')) return;
      const $first = $(this).find('.dropdown-menu li:first-child a');
      if (!$first.length) return;
      setTimeout(() => $first.trigger('focus'));
      event.preventDefault();
    });
  };
  // Only the Bootstrap 5 bundle does this.
  const setupSearchButtons = () => {
    if (!bootstrap5()) return;
    for (const group of all('.form-search>.input-group>.input-group-btn'))
      if (!group.className.includes('align-top')) group.className += ' align-top';
  };

  // The entries of a menu whose page is the open page or one above it get the classes that the menu names.
  const setupSitemapStates = () => {
    for (const menu of all('[data-state="sitemap"]')) {
      const [current, ancestor] = ['current', 'ancestor'].map((name) => menu.getAttribute(`data-sitemap-${name}`));
      const state = menu.closest('[data-sitemap-state]')?.getAttribute('data-sitemap-state'); // NOSONAR: actual attributes exclude inherited dataset values
      if (!state || !(current || ancestor)) continue;
      const [open, ...above] = state.split(':');
      const root = above.at(-1) ?? open;
      const mark = (entry, names) => names && entry.classList.add(...names.split(/\s+/).filter(Boolean));
      for (const entry of all('[data-sitemap-node]', menu)) {
        const node = entry.getAttribute('data-sitemap-node'); // NOSONAR: actual attributes exclude inherited dataset values
        if (!node) continue;
        if (node === open) mark(entry, current);
        if (node !== root && above.includes(node)) mark(entry, ancestor);
      }
    }
  };

  // The message that a page leaves in a cookie for the next one.
  const cookieValue = (name) => {
    const pair = document.cookie.split('; ').find((candidate) => candidate.startsWith(`${name}=`));
    return pair ? decodeURIComponent(pair.slice(name.length + 1).replaceAll('+', ' ')) : null;
  };
  const notificationArea = () => {
    const present = document.querySelector('.notifications');
    if (present) return present;
    const area = document.createElement('div');
    area.className = 'notifications';
    const heading = document.querySelector('.page-heading');
    if (heading) heading.append(area);
    else document.getElementById('content-container')?.prepend(area);
    return area;
  };
  const showCookieNotification = ($) => {
    const message = cookieValue('adx-notification');
    if (message == null) return;
    document.cookie = 'adx-notification=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
    const area = notificationArea();
    for (const old of area.querySelectorAll('.notification')) old.remove();
    if (!message) return;
    const alert = document.createElement('div');
    alert.className = 'notification alert alert-success success alert-dismissible';
    alert.setAttribute('role', 'alert');
    const [closeClass, dismiss] = bootstrap5() ? ['btn-close', 'data-bs-dismiss'] : ['close', 'data-dismiss'];
    alert.innerHTML = `<button type="button" class="${closeClass}" ${dismiss}="alert" aria-label="Close"><span aria-hidden="true">&times;</span></button>`;
    alert.append(message);
    $(alert).on('closed.bs.alert', () => {
      if (!area.querySelector('.notification')) area.style.display = 'none';
    });
    area.prepend(alert);
    area.style.display = '';
    scrollTo(0, 0);
  };

  // Elements that load what they show; those with one address share its answer.
  const byAddress = (selector, attribute) => {
    const groups = new Map();
    for (const element of all(selector)) {
      const address = element.getAttribute(attribute);
      if (address) groups.set(address, [...(groups.get(address) ?? []), element]);
    }
    return groups;
  };
  const setupBadges = ($) => {
    for (const [url, elements] of byAddress('[data-badge]', 'data-uri'))
      $.ajax({ type: 'GET', url, contentType: 'application/json; charset=utf-8', dataType: 'html' }).done((html) => {
        $(elements).empty().append(html);
        const toggle = bootstrap5() ? 'data-bs-toggle' : 'data-toggle';
        $(elements).find(`[${toggle}="popover"]`).popover({ html: true });
      });
  };
  const setupCartCounts = ($) => {
    for (const [url, elements] of byAddress('.shopping-cart-status', 'data-href'))
      $.getJSON(url, (data) => {
        if (data?.Count > 0)
          $(elements).addClass('visible').find('.count').addClass('visible').find('.value').text(data.Count);
      });
  };

  // A panel whose head shows and hides its body.
  const swapClass = (element, from, to) => {
    element.classList.remove(from);
    element.classList.add(to);
  };
  globalThis.expandCollapse ||= function (event) {
    const head = event.currentTarget;
    const panel = head.classList.contains('collapsible_panel_head') ? head.parentElement : null;
    if (!panel?.classList.contains('collapsible_panel')) return;
    const body = panel.querySelector('.collapsible_panel_body');
    const icon = panel.querySelector('.collapsible_panel_icon');
    if (!body || !icon) return;
    const [show, hide] = ['collapsible_panel_body_show', 'collapsible_panel_body_hide'];
    const [down, side] = ['collapsible_panel_icon_downArrow', 'collapsible_panel_icon_sideArrow'];
    const open = body.classList.contains(show);
    swapClass(body, open ? show : hide, open ? hide : show);
    swapClass(icon, open ? down : side, open ? side : down);
  };
  const setupPanels = () => {
    for (const head of all('.collapsible_panel_head')) {
      head.addEventListener('click', globalThis.expandCollapse);
      head.addEventListener('keydown', (event) => {
        if (event.key === ' ' || event.key === 'Enter') globalThis.expandCollapse(event);
      });
    }
  };

  // A box made of several values (address): a popover under it holds one box for each, and Done writes them together.
  portal.CompositeControl ||= function CompositeControl(trigger) {
    const $ = jq();
    const popoverClass = bootstrap5() ? 'popover-body' : 'popover-content';
    const control = Object.assign(this, {
      controlTrigger: trigger,
      $popverTriger: null,
      contentid: '',
      $content: null,
      $contentInputs: null,
      valueTemplate: '',
      isPopoverOpen: false,
      isEditable: false,
    });
    // The boxes in the open popover are copies with the ids of the hidden ones.
    const copies = () => $(document.getElementsByClassName(control.contentid)).find('input');
    control.showOrHidePopover = () => {
      if (control.isPopoverOpen) return void control.$popverTriger.popover('hide');
      control.$popverTriger.popover('show');
      copies().first().trigger('focus');
    };
    control.updateContent = () => {
      const entered = new Map(
        copies()
          .toArray()
          .map((box) => [box.id, box.value.trim()]),
      );
      for (const box of control.$contentInputs) if (entered.has(box.id)) box.setAttribute('value', entered.get(box.id));
      control.updateValue();
    };
    control.updateValue = () => {
      if (control.isMakerRequest || !control.isEditable) return;
      const lines = control.valueTemplate.split('{BREAK}');
      for (const box of control.$contentInputs)
        for (const [index, line] of lines.entries())
          lines[index] = line.replace(`{${box.id}}`, () => box.value.trim()).trim();
      control.$popverTriger.val(lines.join('\r\n'));
    };
    const isDone = (target) => target.id?.includes('UpdateButton');
    const inPopover = (target) => $(target).parents(`.${popoverClass}`).length > 0;
    const focusNextBox = () => {
      const boxes = control.$popverTriger.closest('form').find(':input:visible').toArray();
      const next = boxes[boxes.indexOf(control.$popverTriger[0]) + 1];
      if (next) $(next).trigger('focus');
    };
    const onKey = (event) => {
      const button = event.target.id?.includes('Button') ?? false;
      if (event.key === 'Enter' && (button || !control.isPopoverOpen)) {
        event.preventDefault();
        const done = control.isPopoverOpen;
        if (done) {
          control.updateContent();
          control.$popverTriger.one('hidden.bs.popover', focusNextBox);
        }
        control.showOrHidePopover();
      } else if (event.key === 'Escape') {
        control.$popverTriger.popover('hide').trigger('focus');
      } else if (event.key === 'Tab' && button && !event.shiftKey) control.$popverTriger.popover('hide');
    };
    const startPopover = () => {
      control.$popverTriger.popover({
        trigger: 'manual',
        html: true,
        sanitize: false,
        template: $(
          bootstrap5()
            ? '<div class="popover" role="tooltip"><div class="popover-arrow"></div><h3 class="popover-header"></h3><div role="application" class="popover-body"></div></div>'
            : '<div class="popover" role="tooltip"><div class="arrow"></div><h3 class="popover-title"></h3><div role="application" class="popover-content"></div></div>',
        )
          .find(`.${popoverClass}`)
          .addClass(control.contentid)
          .end()
          .prop('outerHTML'),
        content: () => control.$content.html(),
        placement: 'bottom',
      });
      control.$popverTriger.on({
        'inserted.bs.popover': () => {
          copies().removeAttr('name');
          control.isPopoverOpen = true;
        },
        'hide.bs.popover': () => {
          control.isPopoverOpen = false;
        },
      });
    };
    control.init = () => {
      const $trigger = $(trigger);
      const attribute = (name) => $trigger.attr(name) ?? '';
      control.$popverTriger = $trigger;
      control.contentid = attribute('data-content-id');
      control.valueTemplate = attribute('data-content-template');
      control.isEditable = attribute('data-editable').toLowerCase() === 'true';
      control.isMakerRequest = trigger.hasAttribute('data-gjs-type'); // NOSONAR: actual attributes exclude inherited dataset values
      control.$content = $(document.getElementById(control.contentid) ?? []);
      control.$contentInputs = control.$content.find('input');
      // The name of a person has no boxes of its own here: nothing to open, and its value stays.
      if (!control.isEditable || !control.$contentInputs.length) return;
      $trigger.attr('readonly', 'true');
      control.updateValue();
      startPopover();
      $trigger.on('click', () => control.showOrHidePopover());
      $('body').on('click', (event) => {
        if (event.target === trigger || !control.isPopoverOpen) return;
        const done = inPopover(event.target) && isDone(event.target);
        if (done) control.updateContent();
        if (done || !$(event.target).parents('.popover').length) $trigger.popover('hide');
      });
      control.$content.parent().on('keydown', onKey);
    };
  };

  // Keys and focus. Escape takes the tooltips away first and closes the dialogs when there is none.
  const setupKeys = ($) => {
    $(document).on('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if ($('.tooltip').length) {
        event.preventDefault();
        $('.tooltip').remove();
      } else if ($('.modal').is(':visible')) $('.modal').modal('hide');
    });
    $('.crmEntityFormView select[readonly]').on('keydown', (event) => {
      if (event.key !== 'Tab') event.preventDefault();
    });
  };
  // A dialog gives the focus back to what had it, and Tab stays inside.
  const TAB_STOPS =
    'a[href], area[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), iframe, object, embed, *[tabindex], *[contenteditable]';
  const frameStops = (frame) => {
    try {
      return [...frame.contentDocument.querySelectorAll(TAB_STOPS)].filter(shown);
    } catch {
      return []; // a frame of another origin keeps its own keys
    }
  };
  const keepTabInside = function (event) {
    if (event.key !== 'Tab' || document.activeElement?.closest('section.modal') !== this) return;
    const stops = all(TAB_STOPS, this);
    const [first, last] = [stops[0], stops.at(-1)];
    if (!event.shiftKey && document.activeElement === last) first.focus();
    else if (event.shiftKey && document.activeElement === first)
      (last.tagName === 'IFRAME' ? (frameStops(last).at(-1) ?? last) : last).focus();
    else return;
    event.preventDefault();
  };
  const setupDialogs = ($) => {
    // A fading dialog can finish closing after another one opens. Remember each launcher separately
    // and leave focus alone when the user has already moved to another control.
    const before = new WeakMap();
    $(document).on('show.bs.modal', ({ target }) => before.set(target, document.activeElement));
    $(document).on('hidden.bs.modal', ({ target }) => {
      const launcher = before.get(target);
      before.delete(target);
      const active = document.activeElement;
      if (launcher?.isConnected && (!active || active === document.body || target.contains(active)))
        $(launcher).trigger('focus');
    });
    $('section.modal').on('keydown', keepTabInside);
    // From the file box of a note, back is always its text.
    $('section.modal input[type="file"]').on('keydown', (event) => {
      if (event.key === 'Tab' && event.shiftKey)
        setTimeout(() => $('section.modal textarea[name="text"]').trigger('focus'));
    });
  };

  ready(() => {
    setupSitemapStates();
    setupSearchButtons();
    setupPanels();
    const $ = jq();
    if (!$) return;
    setupSelectMenus($);
    setupQueryBoxes($);
    setupSubmenus($);
    setupBadges($);
    setupCartCounts($);
    setupKeys($);
    setupDialogs($);
    for (const box of all('[data-composite-control]')) new portal.CompositeControl(box).init();
    showCookieNotification($);
    $('.facebook-signin').on('click', function (event) {
      event.preventDefault();
      open(
        $('.facebook-signin').attr('href'),
        'facebook_auth',
        'menubar=1,resizable=1,scrollbars=yes,width=800,height=600',
      );
    });
    for (const link of all('.drop_language ~ ul a[data-code], .drop_language + ul a[data-code]'))
      link.addEventListener('click', () => {
        document.cookie = `ContextLanguageCode=${encodeURIComponent(link.dataset.code)}; path=/; SameSite=Strict`;
      });
  });

  // ---- the confirmation dialog of the submit button
  // Sources: the recorded app bundle (app.bundle and app.BootstrapV5.bundle carry the same code) for the names, the
  // `.modal-submit` dialog beside the button and what its buttons do. postBackOnSubmit is null until the page is ready
  // and stays null on a page without a `.submit-btn`.
  const submitAction = { container: null, text: '' };
  globalThis.postBackOnSubmit = null;
  const rememberSubmitAction = () => {
    // The last container with a submit button counts, and div.actions comes after .form-custom-actions.
    for (const selector of ['.form-custom-actions', 'div.actions'])
      for (const container of document.querySelectorAll(selector)) {
        const button = container.querySelector('.submit-btn');
        if (!button) continue;
        submitAction.container = container;
        submitAction.text = button.value;
        globalThis.postBackOnSubmit = globalThis.WebForm_DoPostBackWithOptions;
      }
  };
  const openSubmitDialog = ($) => {
    const actions = $(submitAction.container);
    const dialog = actions.children('.modal-submit');
    const restoreSubmit = () => {
      dialog.attr('aria-hidden', 'true');
      actions.find('.submit-btn').removeAttr('disabled').first().val(submitAction.text);
    };
    const onClick = (selector, handler) => dialog.find(selector).off('click').on('click', handler);
    onClick('button.primary', () => {
      dialog.attr('aria-hidden', 'true').modal('hide');
      const name = actions.find('.submit-btn').attr('name');
      globalThis.postBackOnSubmit(new globalThis.WebForm_PostBackOptions(name, '', true, '', '', false, true));
    });
    onClick('button.cancel', () => {
      restoreSubmit();
      actions.find('.previous-btn').removeAttr('disabled');
    });
    onClick('button.form-close', restoreSubmit);
    dialog.off('keydown.submitModal').on('keydown.submitModal', (event) => {
      if (event.key === 'Escape') restoreSubmit();
    });
    dialog.attr('aria-hidden', 'false').modal('show');
  };
  globalThis.SubmitModal = () => {
    const validate = typeof globalThis.Page_ClientValidate;
    if (validate === 'undefined' || (validate === 'function' && globalThis.Page_IsValid)) openSubmitDialog(jq());
    return false;
  };
  ready(rememberSubmitAction);

  // ---- Functions that the bundle leaves in the page for other scripts.
  globalThis.base64DecodeUnicode ||= (value) =>
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      Uint8Array.from(atob(value), (character) => character.codePointAt(0)),
    );
  globalThis.getUrlWithRelatedReference ||= ($element, url) => {
    const [table, id, relationship, role] = ['entity', 'id', 'rel', 'rel-role'].map((name) =>
      $element.data(`ref-${name}`),
    );
    if (!table || !id || !relationship) return String(url);
    const [address, ...fragment] = String(url).split('#');
    const added = new URLSearchParams({ refentity: table, refid: id, refrel: relationship });
    if (role) added.append('refrelrole', role);
    let joint = '?';
    if (address.includes('?')) joint = /[?&]$/.test(address) ? '' : '&';
    return [`${address}${joint}${added}`, ...fragment].join('#');
  };
  globalThis.setCapatchFocus ||= (id) => document.getElementById(id)?.focus();
  globalThis.scrollToCapatchPosition ||= (id) => {
    let element = id == null ? null : document.getElementById(id);
    if (!element) return;
    let [left, top] = [0, 0];
    for (; element; element = element.offsetParent) {
      left += element.offsetLeft;
      top += element.offsetTop;
    }
    scrollTo(left, top);
  };
  globalThis.scrollToAndFocusCapatch ||= () => {
    const box = document.querySelector('.RadCaptcha input[type=text]');
    if (!box) return;
    globalThis.scrollToCapatchPosition(box.id);
    globalThis.setCapatchFocus(box.id);
  };
  // The token for a chat agent. A refusal sends the visitor to sign in once; the second one answers the caller.
  const auth = (globalThis.auth = globalThis.auth || {});
  const forcedLogin = (value) => {
    document.cookie = `chatForcedLogin=${value}`;
  };
  const respondedStatus = (request) => JSON.parse(request.getResponseHeader('X-Responded-JSON'))?.status;
  auth.getAuthenticationToken ||= (callback, options) => {
    const signedIn = sessionStorage.getItem('isPvaBotAuthenticated')?.toLowerCase() === 'true';
    if (options?.isMidAuthEnabled === true && !signedIn) return callback(null);
    jq().ajax({
      type: 'POST',
      url: '/_services/auth/token',
      cache: false,
      success(token, _status, request) {
        if (respondedStatus(request) !== 401) return callback(token);
        if (Number(cookieValue('chatForcedLogin')) === 1) {
          forcedLogin(0);
          return callback('', 'Login Required');
        }
        forcedLogin(1);
        location.assign(`/SignIn?returnUrl=${encodeURIComponent(location.pathname + location.search)}`);
      },
      error: () => callback(null),
    });
  };
})();
