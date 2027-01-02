/*
 * Local equivalent of the faceted search part of the Power Pages app bundle: the script of the keyword search page
 * (~/Pages/Search.aspx). It posts the visitor's query to the search service named on <body>, fills the site's own
 * "Faceted Search" templates with the answer and posts again for a facet or a page.
 * The templates are Handlebars. This file evaluates the part of the language they use: values, raw values, comments,
 * if, unless, each, with, else, ../ paths and the platform's ifvalue and stringFormat helpers.
 */
(() => {
  'use strict';
  if (globalThis.__ppFacetedSearch) return;
  globalThis.__ppFacetedSearch = true;

  const ENTITIES = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#x27;',
    '`': '&#x60;',
    '=': '&#x3D;',
  };
  const escapeText = (value) => String(value ?? '').replace(/[&<>"'`=]/g, (character) => ENTITIES[character]);

  // The position after the closing braces of the tag that starts at `start`; a quoted text may hold braces.
  function tagEnd(source, start, close) {
    let quote = '';
    for (let at = start; at < source.length; at++) {
      const character = source[at];
      if (quote) {
        if (character === quote) quote = '';
      } else if (character === '"' || character === "'") quote = character;
      else if (source.startsWith(close, at)) return at;
    }
    throw new Error('A search template has an unclosed tag.');
  }
  // The next tag from `at`: its text, whether it prints raw, and where the text after it starts.
  function readTag(source, at) {
    if (source.startsWith('{{!--', at)) {
      const end = source.indexOf('--}}', at);
      if (end < 0) throw new Error('A search template has an unclosed comment.');
      return { comment: true, next: end + 4 };
    }
    if (source.startsWith('{{!', at)) {
      const end = source.indexOf('}}', at);
      if (end < 0) throw new Error('A search template has an unclosed comment.');
      return { comment: true, next: end + 2 };
    }
    const raw = source.startsWith('{{{', at);
    const start = at + (raw ? 3 : 2);
    const end = tagEnd(source, start, raw ? '}}}' : '}}');
    return { raw, text: source.slice(start, end).trim(), next: end + (raw ? 3 : 2) };
  }
  // Adds one tag to the list that is being filled, and returns the list that the text after the tag goes to.
  function placeTag(tag, target, open) {
    if (tag.text.startsWith('#')) {
      const block = { block: words(tag.text.slice(1)), body: [], otherwise: [] };
      target.push(block);
      open.push({ block, outer: target });
      return block.body;
    }
    if (tag.text === 'else' && open.length) return open.at(-1).block.otherwise;
    if (tag.text.startsWith('/')) {
      const closed = open.pop();
      if (closed?.block.block[0].text !== tag.text.slice(1).trim())
        throw new Error(`A search template closes '${tag.text.slice(1)}', which is not open.`);
      return closed.outer;
    }
    target.push({ value: words(tag.text), raw: tag.raw });
    return target;
  }
  function parse(source) {
    const root = [];
    // The open blocks, each with the list that its closing tag returns to.
    const open = [];
    let target = root;
    let at = 0;
    for (let start = source.indexOf('{{'); start >= 0; start = source.indexOf('{{', at)) {
      if (start > at) target.push(source.slice(at, start));
      const tag = readTag(source, start);
      at = tag.next;
      if (!tag.comment) target = placeTag(tag, target, open);
    }
    if (open.length) throw new Error(`A search template leaves '${open.at(-1).block.block[0].text}' open.`);
    root.push(source.slice(at));
    return root;
  }
  // The words of a tag: names and paths, quoted texts, and name=word pairs.
  function words(text) {
    const list = [];
    let at = 0;
    while (at < text.length) {
      if (/\s/.test(text[at])) {
        at++;
        continue;
      }
      const word = readWord(text, at);
      if (text[word.next] === '=' && !word.quoted) {
        const value = readWord(text, word.next + 1);
        list.push({ name: word.text, text: value.text, quoted: value.quoted });
        at = value.next;
      } else {
        list.push(word);
        at = word.next;
      }
    }
    return list;
  }
  function readWord(text, start) {
    const quote = text[start];
    if (quote === '"' || quote === "'") {
      const end = text.indexOf(quote, start + 1);
      if (end < 0) throw new Error('A search template has an unclosed text.');
      return { quoted: true, text: text.slice(start + 1, end), next: end + 1 };
    }
    let end = start;
    while (end < text.length && !/[\s=]/.test(text[end])) end++;
    return { text: text.slice(start, end), next: Math.max(end, start + 1) };
  }

  const isEmpty = (value) => (Array.isArray(value) ? !value.length : !value);
  function valueOf(word, scopes) {
    if (word.quoted) return word.text;
    if (/^-?\d+(?:\.\d+)?$/.test(word.text)) return Number(word.text);
    if (word.text === 'true' || word.text === 'false') return word.text === 'true';
    let path = word.text;
    let depth = scopes.length - 1;
    while (path.startsWith('../')) {
      path = path.slice(3);
      depth--;
    }
    let value = scopes[depth];
    if (path === 'this' || path === '.' || path === '..') return path === '..' ? scopes[depth - 1] : value;
    for (const name of path.replace(/^(?:this|\.)[./]/, '').split(/[./]/))
      value = value != null && Object.hasOwn(new Object(value), name) ? value[name] : undefined;
    return value;
  }
  const HELPERS = {
    // The platform's helper: {0}, {1} in the text are the values that follow it.
    stringFormat: ([text, ...values]) =>
      values.reduce((result, value, index) => result.split(`{${index}}`).join(String(value ?? '')), String(text ?? '')),
  };
  function printed({ value: [first, ...rest], raw }, scopes) {
    let result;
    if (rest.length) {
      if (!Object.hasOwn(HELPERS, first.text))
        throw new Error(`The search template helper '${first.text}' is unknown.`);
      result = HELPERS[first.text](rest.map((word) => valueOf(word, scopes)));
    } else result = valueOf(first, scopes);
    return raw ? String(result ?? '') : escapeText(result);
  }
  const BLOCKS = {
    if: (value) => !isEmpty(value),
    unless: (value) => isEmpty(value),
    ifvalue: (value, { value: wanted }) => value === wanted,
  };
  function blockText({ block: [kind, subject, ...options], body, otherwise }, scopes) {
    const value = subject ? valueOf(subject, scopes) : undefined;
    if (kind.text === 'each') {
      const entries = Array.isArray(value) ? value : [];
      if (!entries.length) return fill(otherwise, scopes);
      return entries.map((entry) => fill(body, [...scopes, entry])).join('');
    }
    if (kind.text === 'with') return isEmpty(value) ? fill(otherwise, scopes) : fill(body, [...scopes, value]);
    if (!Object.hasOwn(BLOCKS, kind.text)) throw new Error(`The search template block '${kind.text}' is unknown.`);
    const named = Object.fromEntries(options.map((option) => [option.name, valueOf(option, scopes)]));
    return fill(BLOCKS[kind.text](value, named) ? body : otherwise, scopes);
  }
  function fill(nodes, scopes) {
    let text = '';
    for (const node of nodes) {
      if (typeof node === 'string') text += node;
      else if (node.block) text += blockText(node, scopes);
      else text += printed(node, scopes);
    }
    return text;
  }
  // The HTML of the first element with the ID of a template, whatever its tag, as the platform's script reads it. In a
  // script it is the source as written. In an element such as a div, escaped characters stay escaped: its text content
  // would turn &lt;img&gt; into an element. This protects nothing else: such an element in place of the site's template is
  // used as the template, and its triple braces print a value raw, as on the platform.
  const templateMarkup = (selector) => document.querySelector(selector)?.innerHTML ?? '';
  const fillTemplate = (selector, data) => fill(parse(templateMarkup(selector)), [data]);

  const all = (root, selector) => [...root.querySelectorAll(selector)];
  const show = (elements, visible) => {
    for (const element of elements) element.style.display = visible ? '' : 'none';
  };
  const isPress = (event) => event.type === 'click' || event.key === 'Enter' || event.key === ' ';
  function onPress(elements, action) {
    for (const element of elements)
      for (const type of ['click', 'keydown'])
        element.addEventListener(type, (event) => {
          if (!isPress(event)) return;
          event.preventDefault();
          event.stopPropagation();
          action(element);
        });
  }

  // The page links around the current one: at most four, and fewer near an end.
  function pageLinks(count, page) {
    const first = Math.max(page - 2, 1);
    const last = Math.min(page + 2, count);
    const from = Math.max(first - (page + 2 - last), 1);
    const to = Math.min(last + (first - (page - 2)), count);
    return Array.from({ length: Math.max(to - from + 1, 0) }, (_, index) => from + index);
  }

  function start(container) {
    const parameters = new URLSearchParams(location.search);
    const term = parameters.get('q') ?? '';
    const state = { pageNumber: 1, facetConstraints: undefined, sortOptions: undefined };
    const errorMessage = document.querySelector('#searchErrorMessage');
    const errorTitle = errorMessage?.querySelector('h2');

    const reportError = (message) => {
      if (!message || !errorTitle) return;
      errorMessage.classList.add('search-results');
      errorTitle.textContent = message;
    };
    const change = (next, focus) => {
      Object.assign(state, next);
      search(focus);
    };
    const selectedFacets = (root) =>
      all(root, '.control-item.active')
        .filter((item) => item.dataset.controlValue && item.dataset.facet)
        .map((item) => ({ FacetName: item.dataset.facet, Constraints: [item.dataset.controlValue] }));
    const pressFacet = (item, root) => {
      const view = item.closest('.facet-view');
      const multiple = view?.classList.contains('facet-view-multiple-select');
      if (!multiple || !item.dataset.controlValue)
        for (const active of view ? all(view, '.active') : []) active.classList.remove('active');
      item.classList.toggle('active');
      const { facet, controlValue } = item.dataset;
      change({ facetConstraints: selectedFacets(root), pageNumber: 1 }, { facet, controlValue });
    };

    function markFacets(data) {
      const selected = state.facetConstraints ?? [];
      for (const view of data.facetViews ?? []) {
        for (const option of view.facetData)
          option.active = selected.some(
            ({ FacetName, Constraints }) => FacetName === view.facetName && Constraints.includes(option.name),
          );
        const active = view.facetData.some((option) => option.active);
        const leadsWithAll = ['_logicalname', 'modifiedon.date'].includes(view.facetName) && view.facetData.length;
        if (leadsWithAll) Object.assign(view.facetData[0], { active: !active, first: true });
        else view.noActive = !active;
      }
    }
    function renderFacets(root, data) {
      root.innerHTML = fillTemplate('#facets-view-results', data);
      const items = all(root, '.control-item');
      onPress(items, (item) => pressFacet(item, root));
      for (const item of items)
        item.addEventListener('keydown', (event) => {
          const neighbour = { ArrowUp: item.previousElementSibling, ArrowDown: item.nextElementSibling }[event.key];
          if (!neighbour?.classList.contains('control-item')) return;
          event.preventDefault();
          neighbour.focus();
        });
      onPress(all(root, '.show-more'), (button) => button.closest('.facet-view')?.classList.remove('short-list'));
      onPress(all(root, '.show-less'), (button) => button.closest('.facet-view')?.classList.add('short-list'));
      if (items.every((item) => item.getClientRects().length)) show(all(root, '.show-more'), false);
    }
    function renderOrder(root, data) {
      root.innerHTML = fillTemplate('#search-order-select', data);
      const select = root.querySelector('select');
      if (!select) return;
      if (state.sortOptions) select.value = state.sortOptions;
      select.addEventListener('change', () => change({ sortOptions: select.value }));
    }
    function renderPages(root, data) {
      root.innerHTML = fillTemplate('#facets-view-pagination', data);
      for (const page of new Set([1, ...data.pageLinks, data.pageCount]))
        onPress(all(root, `.js-go-to-${page}`), () => change({ pageNumber: page }));
    }
    function renderResults(root, data) {
      root.innerHTML = fillTemplate('#search-view-results', data);
      onPress(all(root, '.facet-clear-all'), () => change({ facetConstraints: null, pageNumber: 1 }));
      const first = root.firstElementChild;
      if (!first) return;
      first.setAttribute('tabindex', '0');
      first.focus();
    }
    function showTerm() {
      const list = document.querySelector('ul.breadcrumb');
      if (!list) return;
      document.querySelector('#searchterm')?.remove();
      for (const item of all(list, 'li.active')) item.classList.remove('active');
      const item = document.createElement('li');
      item.id = 'searchterm';
      item.className = 'active';
      const text = document.createElement('span');
      text.className = 'searchterm';
      text.textContent = term;
      item.append(text);
      list.append(item);
    }
    function render(data) {
      data.firstResultNumber = (data.pageNumber - 1) * data.pageSize + 1;
      data.lastResultNumber = Math.min(data.pageNumber * data.pageSize, data.approximateTotalHits);
      // The standard templates print the query and the fragments raw: both are escaped here and by the service.
      data.query = escapeText(term);
      data.needsPagination = data.pageCount > 1;
      data.previousPage = data.pageNumber - 1;
      data.nextPage = data.pageNumber + 1;
      data.pageLinks = pageLinks(data.pageCount, data.pageNumber);
      data.isResetVisible = Boolean(state.facetConstraints?.length);
      const order = all(container, '.js-facet-order-definition > *').map((item) => item.textContent);
      if (order.length && data.facetViews)
        data.facetViews = order.flatMap((name) => data.facetViews.filter((view) => view.facetName === name));
      markFacets(data);
      const body = container.querySelector('.search-body-container');
      if (!body) return;
      body.innerHTML = fillTemplate('#facets-view-body-container', data);
      const parts = [
        ['.facets', renderFacets],
        ['.search-order', renderOrder],
        ['.search-pagination', renderPages],
        ['.search-results', renderResults],
      ];
      for (const [selector, draw] of parts) for (const root of all(container, selector)) draw(root, data);
      document.querySelector('#search_sort_options')?.parentElement.classList.add('sortoption');
    }
    function search(focus) {
      show(all(container, '.js-search-body'), false);
      show(all(container, '.loader'), true);
      if (errorTitle) errorTitle.textContent = '';
      const request = {
        query: container.dataset.query,
        parameters: { Query: parameters.get('q') },
        logicalNames: parameters.get('logicalNames'),
        facetConstraints: state.facetConstraints,
        sortingOption: state.sortOptions,
        pageNumber: state.pageNumber,
        filter: parameters.get('filter'),
        isFacetedSearch: true,
      };
      globalThis.shell
        .ajaxSafePost({
          type: 'POST',
          dataType: 'json',
          contentType: 'application/json; charset=utf-8',
          url: document.body.dataset.caseDeflectionUrl,
          data: JSON.stringify(request),
          global: false,
        })
        .done((data) => {
          showTerm();
          if (!data || data.errorMessage) return reportError(data?.errorMessage);
          render(data);
          const pressed =
            focus &&
            all(container, '.control-item').find(
              (item) => item.dataset.facet === focus.facet && item.dataset.controlValue === focus.controlValue,
            );
          if (pressed) (pressed.querySelector('input') ?? pressed).focus();
        })
        .fail((response) => reportError(response?.responseJSON?.errorMessage))
        .always(() => show(all(container, '.loader'), false));
    }
    search();
  }

  const begin = () => {
    const container = document.querySelector('.handlebars-search-container');
    if (!container || !document.body.dataset.caseDeflectionUrl) return;
    // The platform moves the template's element to the end of the page's content container.
    document.querySelector('#content_form > .container')?.append(container);
    if (typeof globalThis.shell?.ajaxSafePost === 'function') start(container);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', begin, { once: true });
  else begin();
})();
