/*
 * Local equivalent of the hosted PCF host for MultiSelectPicklist columns
 * (MscrmControls.MultiSelectPicklist.UpdMSPicklistControl): the server renders the host
 * (PcfControl_<id>, the PcfControlConfig_<field> span and an empty <field>_ControlView), and
 * this runtime fills the view with the control's DOM as the hosted bundle leaves it on first
 * load. The hosted bundle's instance counter is 1. Part of the app bundle equivalent; idempotent.
 *
 * The behaviour follows hosted recordings of 2027-01-01 and 02 (classes, focus, value and announcements after
 * each pointer and keyboard step). Parts of the DOM are looked up at every step, because page scripts
 * remove the search box or the "Select all" row and put rows of their own in the list. The hosted
 * control ignores rows it did not make: they open, close and filter with the list, but never reach
 * the selection or the posted value.
 */
(() => {
  'use strict';
  if (globalThis.__ppMultiSelectHost) return;
  globalThis.__ppMultiSelectHost = true;
  const escape = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const label = (option) =>
    option.Label?.UserLocalizedLabel?.Label ?? option.Label?.LocalizedLabels?.[0]?.Label ?? String(option.Value);
  const selectedItem = (id, name, option, postback) => {
    const itemLabel = escape(`${option.label} for ${name}`);
    const removeLabel = escape(`Remove ${option.label}`);
    return `<li class="msos-selected-display-item msos-visible" name="${escape(id)}-selected-item-${option.index}" aria-describedby="${escape(id)}_selecteditems_instructions" id="${escape(id)}-selected-item-${option.index}" tabindex="-1" title="" data-value="${escape(option.value)}" aria-label="${itemLabel}"><span class="msos-selected-display-item-text">${escape(option.label)}</span><button class="msos-quick-delete" tabindex="-1" name="${escape(id)}-selected-item-delete-${option.index}" aria-label="${removeLabel}"${postback ? ' type="button"' : ''}><span class="msos-glyph"></span></button></li>`;
  };
  // On a page rendered by a postback the hosted control mounts through its postback path: no
  // launch-point id and button-typed quick-delete buttons.
  const render = (context, values, postback = false) => {
    const id = context.ControlId;
    const name = context.ControlProperties?.value_DisplayName ?? id;
    const options = (context.ControlProperties?.value_Options ?? []).map((option, index) => ({
      value: String(option.Value),
      label: label(option),
      index: index + 1,
    }));
    // The chosen items come in the order of the value; the option list keeps its own order.
    const selected = values.flatMap((value) => options.find((option) => option.value === value) ?? []);
    const text = selected.map((option) => option.label).join(', ');
    const off = Boolean(context.IsDisabled);
    const selectedItems = selected.map((option) => selectedItem(id, name, option, postback)).join('');
    // The option boxes are checked by property, not attribute.
    const optionItems = options
      .map((option) => {
        const on = values.includes(option.value);
        return `<li class="msos-option${on ? ' msos-option-selected' : ''}" role="option"${on ? ' aria-selected="true"' : ''}><label name="${escape(id)}msos-label" class="msos-label" title="${escape(option.label)}"><input type="checkbox" id="${escape(id)}_item${option.index}" class="msos-checkbox" name="character" tabindex="-1" aria-label="${escape(option.label)}" value="${escape(option.value)}"><div class="msos-label-text msos-optionitem-text" aria-hidden="true">${escape(option.label)}</div></label></li>`;
      })
      .join('');
    const a11y = off
      ? ''
      : `<div class="msos-alert-text" aria-live="assertive" aria-atomic="true" aria-relevant="additions"></div><div class="msos-a11y" aria-hidden="true" id="${escape(id)}_selecteditems_instructions">Use the arrow keys to navigate through the list of currently selected items. Press delete or backspace to deselect an item. For touch devices, use swipe and touch gestures to explore the list.</div><div class="msos-a11y" aria-hidden="true" id="${escape(id)}_combobox_instructions">Use the arrow keys to navigate through the list of items. Press space to select or deselect an item. For touch devices, use swipe and touch gestures to explore this list.</div>`;
    const viewMode = `<div class="msos-viewmode-container" id="${escape(id)}_viewmodecontainer"><div class="msos-viewmode-content"><div class="msos-viewmode-text" title="${escape(text || '---')}">${escape(text || '---')}</div></div><div class="msos-viewmode-button-container msos-hidden"><button class="msos-viewmode-button" aria-controls="${escape(id)}_viewmodecontainer" aria-expanded="false" aria-label="Expand or collapse selected content" type="button"><span class="msos-glyph"></span></button></div></div>`;
    const titleAttribute = text ? ` title="${escape(text)}"` : '';
    const stripLabel = escape(`Selected values for ${name}`);
    const strip = `<div class="msos-selecteditems-container"${titleAttribute} tabindex="0"><ul class="msos-selecteditems msos-current-selection-normal" tabindex="-1" aria-label="${stripLabel}">${selectedItems}</ul><div class="msos-selecteditems-toggle-container"><button class="msos-selecteditems-toggle msos-invisible" tabindex="-1" aria-hidden="true" type="button">+{0}</button></div></div>`;
    const inputLabel = escape(text ? `${name}. Selected: ${text}` : name);
    const selectAllLabel = escape(`Select all ${options.length} items`);
    const inner = `<div class="msos-inner-container" role="combobox" aria-haspopup="true" aria-expanded="false" aria-label="${escape(name)}" aria-controls="${escape(id)}_i"><div class="msos-filter-container"><div class="msos-input-container"><input id="${escape(id)}_ledit" type="text" class="msos-input" placeholder="Select or search options" aria-label="${inputLabel}" aria-autocomplete="list" aria-describedby="${escape(id)}_combobox_instructions"></div><div class="msos-caret-container"><button class="msos-caret-button" tabindex="-1" aria-label="Toggle menu" type="button"><span class="msos-glyph"></span></button></div></div><div class="msos-selection-container"><div class="msos-action-buttons"><label name="${escape(id)}msos-label" class="msos-label msos-selectall msos-option"><input type="checkbox" class="msos-checkbox" id="${escape(id)}_selectAll" tabindex="-1" aria-label="${selectAllLabel}"><div class="msos-label-text" aria-hidden="true"><div class="msos-optionitem-text">Select all</div><div id="${escape(id)}msos-no-of-Items" class="msos-itemcount-text">${options.length} items</div></div></label></div><div id="${escape(id)}_no-results" class="msos-no-results msos-hidden">No entries found</div><ul class="msos-selected-items msos-selection" role="listbox" tabindex="-1" aria-multiselectable="true" aria-labelledby="${escape(id)}msos-no-of-Items">${optionItems}</ul></div></div>`;
    const container = `<div id="${escape(id)}_i" class="msos-container${off ? ' msos-disabled' : ''}${values.length ? '' : ' msos-none-selected'}${off ? '' : ' msos-active'}">${a11y}${viewMode}${strip}${inner}</div>`;
    // The hosted control stamps its container with its launch-point id when it has a selection on
    // a first render (none when empty or after a postback).
    const launchPoint =
      selected.length && !postback ? ' data-lp-id="UpdMSPicklistControl|UpdMSPicklistControl|undefined"' : '';
    const control = `<div class="customControl MscrmControls MultiSelectPicklist.UpdMSPicklistControl ${escape(context.ControlName)}" data-id="UpdMSPicklistControl_container" style="width: 100%;"${launchPoint}>${container}<select id="${escape(id)}_0" multiple="multiple" style="display: none;"></select></div>`;
    return `<div role="presentation" class="a flexbox"><div id="UpdMSPicklistControlshadow" style="display: none;"></div><div id="UpdMSPicklistControl1_outer" role="presentation" class="a flexbox"><div id="UpdMSPicklistControl" role="presentation" class="a flexbox"><div id="closeButtonContainer|UpdMSPicklistControl" role="presentation" class="b "><button id="closeButton|UpdMSPicklistControl" aria-label="Close Fullscreen Control button" title="Close Fullscreen Control button" tabindex="-1" type="button" class="c d e f g h i j k l m n flexbox"><div role="presentation" class="o p e f q r i j k l m flexbox">╳</div></button></div><div role="presentation" class="b "></div>${control}</div></div></div>`;
  };
  /** What the person does with an editable control. `selection` holds the chosen values in the order they were chosen. */
  const behave = ({ view, context, hidden, selection, postback }) => {
    const id = context.ControlId;
    const name = context.ControlProperties?.value_DisplayName ?? id;
    const options = context.ControlProperties?.value_Options ?? [];
    const known = new Map(
      options.map((option, index) => [
        String(option.Value),
        { value: String(option.Value), label: label(option), index: index + 1, metadata: option },
      ]),
    );
    const container = view.querySelector('.msos-container');
    const part = (selector) => container.querySelector(selector);
    const input = () => part('.msos-input');
    const selectAll = () => part('.msos-selectall .msos-checkbox');
    const strip = part('.msos-selecteditems');
    const stripContainer = part('.msos-selecteditems-container');
    const toggle = part('.msos-selecteditems-toggle');
    const inner = part('.msos-inner-container');
    const list = part('.msos-selection');
    // The control's own rows; a page's replacement rows are not in this map.
    const own = new Map([...list.querySelectorAll('.msos-checkbox')].map((box) => [box.value, box]));
    let pendingAnnouncement = null;

    const announce = (text) => {
      part('.msos-alert-text').textContent = text;
    };
    const isOpen = () => container.classList.contains('msos-open');
    const rows = () => [...list.querySelectorAll('.msos-option')];
    const shown = (row) => !row.classList.contains('msos-filtered-search');
    const ownShown = () => [...own.values()].filter((box) => box.isConnected && shown(box.closest('.msos-option')));
    const place = () => {
      const box = inner.getBoundingClientRect();
      Object.assign(part('.msos-selection-container').style, {
        position: 'fixed',
        top: `${Math.floor(box.bottom)}px`,
        left: `${container.getBoundingClientRect().left}px`,
        width: `${box.width}px`,
      });
    };
    const activate = (item) => {
      for (const other of strip.children) other.classList.toggle('msos-selecteditem-active', other === item);
      if (item) strip.setAttribute('aria-activedescendant', item.id);
      else strip.removeAttribute('aria-activedescendant');
    };
    const activeItem = () => strip.querySelector('.msos-selecteditem-active');
    // The focus goes to the list of chosen items, whose active item the keys move and remove, not to an item.
    const enterStrip = () => {
      if (!activeItem()) activate(strip.firstElementChild);
      strip.focus();
    };
    // One line of chosen options is shown; the button counts the ones on the lines below it.
    const measureStrip = () => {
      const items = [...strip.children];
      const expanded = stripContainer.classList.contains('msos-selecteditems-expanded');
      const below = items.filter((item) => item.offsetTop > items[0].offsetTop);
      for (const item of items) item.classList.toggle('msos-visible', !below.includes(item));
      toggle.classList.toggle('msos-invisible', !below.length);
      if (!items.length) toggle.textContent = '+{0}';
      else if (!below.length) toggle.textContent = '';
      else toggle.textContent = expanded ? 'less' : `+${below.length}`;
      if (below.length)
        toggle.setAttribute(
          'aria-label',
          expanded ? 'Show fewer selected items' : `Show ${below.length} more selected items`,
        );
      else {
        toggle.removeAttribute('aria-label');
        stripContainer.classList.remove('msos-selecteditems-expanded');
      }
    };
    const refreshSelectAll = () => {
      const all = selectAll();
      const boxes = ownShown();
      if (all) all.checked = boxes.length > 0 && boxes.every((box) => box.checked);
    };
    const refreshSelection = () => {
      const chosen = selection.map((value) => known.get(value));
      const text = chosen.map((option) => option.label).join(', ');
      for (const [value, box] of own) {
        const on = selection.includes(value);
        const row = box.closest('.msos-option');
        box.checked = on;
        if (!row || (!on && !row.hasAttribute('aria-selected'))) continue;
        row.classList.toggle('msos-option-selected', on);
        row.setAttribute('aria-selected', String(on));
      }
      const kept = new Map([...strip.children].map((item) => [item.dataset.value, item]));
      for (const [value, item] of kept) if (!selection.includes(value)) item.remove();
      for (const option of chosen)
        if (!kept.has(option.value)) strip.insertAdjacentHTML('beforeend', selectedItem(id, name, option, postback));
      const view = part('.msos-viewmode-text');
      view.textContent = text || '---';
      view.title = text || '---';
      if (text) stripContainer.title = text;
      else stripContainer.removeAttribute('title');
      input()?.setAttribute('aria-label', text ? `${name}. Selected: ${text}` : name);
      container.classList.toggle('msos-none-selected', !chosen.length);
      hidden?.setAttribute('value', chosen.length ? JSON.stringify(chosen.map((option) => option.metadata)) : '');
      refreshSelectAll();
      measureStrip();
      if (isOpen()) place();
    };
    const choose = (values, on) => {
      const others = selection.filter((value) => !values.includes(value));
      const added = on ? values.filter((value) => !selection.includes(value)) : [];
      selection.splice(0, selection.length, ...(on ? [...selection, ...added] : others));
      refreshSelection();
    };
    const filter = () => {
      const text = (input()?.value ?? '').trim().toLowerCase();
      let count = 0;
      for (const row of rows()) {
        const match = (row.querySelector('.msos-label')?.title ?? row.textContent).toLowerCase().includes(text);
        row.classList.toggle('msos-filtered-search', !match);
        if (match) count += 1;
      }
      part('.msos-no-results').classList.toggle('msos-hidden', count > 0);
      part('.msos-action-buttons').classList.toggle('msos-hidden', !count);
      list.classList.toggle('msos-selection-hidden', !count);
      const counter = part('.msos-itemcount-text');
      if (counter) counter.textContent = `${count} items`;
      selectAll()?.setAttribute('aria-label', `Select all ${count} items`);
      refreshSelectAll();
      announce(count ? `Number of results: ${count}` : 'No entries found');
    };
    const open = () => {
      if (isOpen()) return;
      container.classList.add('msos-open');
      inner.setAttribute('aria-expanded', 'true');
      place();
    };
    const close = () => {
      if (!isOpen()) return;
      container.classList.remove('msos-open');
      inner.setAttribute('aria-expanded', 'false');
      const box = input();
      if (box) box.value = '';
      filter();
      if (pendingAnnouncement) announce(pendingAnnouncement);
      pendingAnnouncement = null;
    };
    const enter = () => container.classList.add('msos-active', 'msos-focused');
    const leave = () => {
      if (!isOpen() && !container.classList.contains('msos-focused')) return;
      close();
      container.classList.remove('msos-active', 'msos-focused');
      if (!activeItem()) activate(strip.firstElementChild);
    };
    // The next item becomes active, else the one before it; the input has the focus when none is left.
    const removeItem = (item) => {
      const option = known.get(item.dataset.value);
      const neighbour = item.nextElementSibling ?? item.previousElementSibling;
      close();
      choose([option.value], false);
      if (neighbour) {
        activate(neighbour);
        strip.focus();
      } else input()?.focus();
      announce(`${option.label} removed`);
      // The removal reaches the host as the row's own change does.
      view.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const stripKey = (event) => {
      const active = activeItem();
      if (!active) return;
      const to = {
        ArrowRight: active.nextElementSibling,
        ArrowDown: active.nextElementSibling,
        ArrowLeft: active.previousElementSibling,
        ArrowUp: active.previousElementSibling,
      };
      const removes = event.key === 'Delete' || event.key === 'Backspace';
      if (!removes && !(event.key in to)) return;
      event.preventDefault();
      if (removes) removeItem(active);
      else if (to[event.key]) activate(to[event.key]);
    };

    container.addEventListener('mouseenter', () => container.classList.add('msos-active'));
    container.addEventListener('mouseleave', () => {
      if (!container.classList.contains('msos-focused')) container.classList.remove('msos-active');
    });
    container.addEventListener('mousedown', (event) => {
      enter();
      const remove = event.target.closest('.msos-quick-delete');
      if (!remove || event.button !== 0) return;
      // The press removes the item, so the page gets no click of the button.
      event.preventDefault();
      removeItem(remove.closest('.msos-selected-display-item'));
    });
    document.addEventListener('mousedown', (event) => {
      // An item that the press has removed is no longer in the container.
      if (!event.composedPath().includes(container)) leave();
    });
    container.addEventListener('focusin', (event) => {
      enter();
      // Shift+Tab from the input goes to the chosen items; Tab from the element before goes past them.
      if (event.target === stripContainer) {
        if (strip.firstElementChild && event.relatedTarget && event.relatedTarget === input()) enterStrip();
        else input()?.focus();
      }
      const ownBox = event.target === selectAll() || own.get(event.target.value) === event.target;
      if (!ownBox) return;
      event.target.closest('.msos-label').classList.add('msos-option-focused');
      inner.setAttribute('aria-activedescendant', event.target.id);
    });
    container.addEventListener('focusout', (event) => {
      event.target.closest('.msos-label')?.classList.remove('msos-option-focused');
      inner.removeAttribute('aria-activedescendant');
      // Focus that goes nowhere (a click on plain text) leaves the control as it is.
      if (event.relatedTarget && !container.contains(event.relatedTarget)) leave();
    });
    container.addEventListener('click', (event) => {
      const remove = event.target.closest('.msos-quick-delete');
      if (remove) {
        // A click of a page's script, which no press comes before. The button has no type; it never submits the form.
        event.preventDefault();
        removeItem(remove.closest('.msos-selected-display-item'));
      } else if (event.target.closest('.msos-caret-button')) {
        if (isOpen()) close();
        else open();
        input()?.focus();
      } else if (event.target === toggle) {
        stripContainer.classList.toggle('msos-selecteditems-expanded');
        measureStrip();
        enterStrip();
      } else if (event.target.closest('.msos-selected-display-item')) {
        // The focus stays on the item, where the keys do nothing.
        activate(event.target.closest('.msos-selected-display-item'));
      } else if (!event.target.closest('.msos-selection-container')) input()?.focus();
    });
    container.addEventListener('change', (event) => {
      const box = event.target;
      if (box === selectAll()) {
        const values = ownShown()
          .filter((item) => item.checked !== box.checked)
          .map((item) => item.value);
        choose(values, box.checked);
        // The hosted control says how many were selected when the list closes, and how many were removed at once.
        pendingAnnouncement = box.checked ? `${values.length} items selected` : null;
        announce(box.checked ? '' : `${values.length} items removed`);
      } else if (own.get(box.value) === box) {
        choose([box.value], box.checked);
        announce(`${known.get(box.value).label} ${box.checked ? 'added' : 'removed'}`);
      }
    });
    container.addEventListener('input', (event) => {
      if (event.target !== input()) return;
      filter();
      open();
    });
    container.addEventListener('keydown', (event) => {
      if (event.target === strip) stripKey(event);
      if (event.key === 'Escape') {
        close();
        input()?.focus();
        return;
      }
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      const search = input();
      const boxes = [
        selectAll(),
        ...rows()
          .filter(shown)
          .map((row) => row.querySelector('.msos-checkbox')),
      ].filter((box) => box?.getClientRects().length || (box && !isOpen()));
      const at = boxes.indexOf(event.target);
      if (!step || (event.target !== search && at < 0)) return;
      event.preventDefault();
      if (event.target === search && step < 0) return;
      open();
      (at + step < 0 ? search : boxes[at + step])?.focus();
    });
    // A stored selection that fills more than one line gets its counter; any other first load keeps the placeholder text.
    const first = strip.firstElementChild;
    if (first && strip.lastElementChild.offsetTop > first.offsetTop) measureStrip();
  };
  const postbackPage = (element) => {
    // The form's configuration script sits at the start of the form wrapper that holds the control.
    const script = [...document.querySelectorAll('script[data-paqvilo-mirage-form-config]')].find((candidate) =>
      candidate.parentElement?.contains(element),
    );
    try {
      return JSON.parse(script?.textContent || '{}').postback === true;
    } catch {
      return false;
    }
  };
  const mountOne = (config) => {
    let context;
    try {
      context = JSON.parse(config.getAttribute('pcf-controlcontext'));
    } catch {
      return;
    }
    if (context?.ControlName !== 'MscrmControls.MultiSelectPicklist.UpdMSPicklistControl') return;
    const view = document.getElementById(context.UniqueId);
    if (!view || view.childElementCount) return;
    const hidden = document.getElementById(context.PcfControlHiddenValueId ?? context.ControlId);
    let values;
    try {
      values = hidden?.value
        ? JSON.parse(hidden.value).map((item) => String(item && typeof item === 'object' ? item.Value : item))
        : [];
    } catch {
      values = String(hidden?.value ?? '')
        .split(',')
        .filter(Boolean);
    }
    const postback = postbackPage(config);
    view.innerHTML = render(context, values, postback);
    for (const box of view.querySelectorAll(".msos-selection input[type='checkbox']"))
      box.checked = values.includes(box.value);
    // The host expands the value to the selected options' metadata and, when editing, marks the
    // host dirty.
    const known = context.ControlProperties?.value_Options ?? [];
    const metadata = values.flatMap((value) => known.find((option) => String(option.Value) === value) ?? []);
    if (hidden && metadata.length) hidden.setAttribute('value', JSON.stringify(metadata));
    if (values.length && config.parentElement?.parentElement?.hasAttribute('onchange')) {
      const host = config.parentElement.parentElement;
      if (!host.classList.contains('dirty')) host.className = `${host.className} dirty`;
    }
    if (!context.IsDisabled) {
      const selection = metadata.map((option) => String(option.Value));
      behave({ view, context, hidden, selection, postback });
    }
  };
  const mount = () => {
    for (const config of document.querySelectorAll("span[id^='PcfControlConfig_'][pcf-controlcontext]")) {
      mountOne(config);
    }
  };
  globalThis.__ppMultiSelectHost = { render, mount, postbackPage };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
