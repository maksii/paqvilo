/*
 * Local equivalent of the platform's /xrm-adx/js/crmentityformview.js (basic and multistep
 * form pages, loaded inside the WebForms form after the WebForms resources): form field
 * helpers that page scripts and generated markup call (LimitInput, setPrecision,
 * scrollToAndFocus, validateRequiredField, updateConstantSum, ...), dirty tracking with the
 * confirm-on-exit prompt, the document-ready behaviours (active step announcer, readonly
 * URL/e-mail links, data-required, Enter key handling) and the validation summary
 * accessibility wrapper around Page_ClientValidate. Functions that the local WebForms
 * runtime (webforms-compat.js) already defines are kept. Idempotent.
 */
(() => {
  'use strict';
  if (globalThis.__ppCrmEntityFormView) return;
  globalThis.__ppCrmEntityFormView = true;
  const w = globalThis;
  const jq = () => (typeof w.jQuery?.fn?.jquery === 'string' ? w.jQuery : null);
  const define = (name, fn) => {
    if (typeof w[name] !== 'function') w[name] = fn;
  };
  const resource = (key, fallback) =>
    typeof w.ResourceManager?.[key] === 'string' ? w.ResourceManager[key] : fallback;
  const visible = (element) => Boolean(element?.getClientRects().length);

  define('GetMaxLength', (field) => field.exMaxLen);
  define('GetSelectionLength', (field) =>
    field.selectionStart == null ? 0 : field.selectionEnd - field.selectionStart,
  );
  define('LimitInput', (field, event) => {
    let allowed = true;
    const max = w.GetMaxLength(field);
    if (max != null) {
      const length = field.value.length;
      const key = event.keyCode ?? event.which;
      const permitted = key < 32 || (key >= 33 && key <= 40) || key === 46;
      if (!permitted && length - Number(w.GetSelectionLength(field)) >= Number(max)) allowed = false;
      if (length > Number(max)) field.value = field.value.substring(0, Number(max));
    }
    event.returnValue = allowed;
    return allowed;
  });
  define('LimitPaste', (field, event) => {
    let allowed = true;
    const max = w.GetMaxLength(field);
    const pasted = event.clipboardData?.getData?.('text') ?? '';
    if (max != null && field.value.length + pasted.length - Number(w.GetSelectionLength(field)) > Number(max))
      allowed = false;
    event.returnValue = allowed;
    return allowed;
  });
  define('LengthError', (field) => {
    const max = Number.parseInt(field.getAttribute('maxlength'), 10);
    document.getElementById('length_error_message')?.remove();
    if (field.value.length === max) {
      field.insertAdjacentHTML(
        'afterend',
        `<p class="alert sr-only" role="alert" id="length_error_message">${resource('Length_ErrorText', 'You’ve reached the maximum characters allowed in this field.')}</p>`,
      );
      return false;
    }
    return true;
  });
  define('setPrecision', (id, precision) => {
    const field = id ? document.getElementById(id) : null;
    if (!field || field.value === '' || Number.isNaN(Number(field.value))) return;
    field.value = Number.parseFloat(field.value).toFixed(precision || 0);
  });
  define('getUrlScheme', (value) => {
    const index = String(value).indexOf('://');
    return index === -1 ? '' : String(value).substr(0, index); // NOSONAR: deprecated API kept for compatibility
  });
  const allowedScheme = (url) =>
    ['http', 'https', 'ftp', 'ftps', 'onenote', 'tel'].includes(w.getUrlScheme(url).toLowerCase());
  define('launchTickerSymbolUrl', (symbol) => {
    if (symbol !== '')
      w.open(
        `http://go.microsoft.com/fwlink?linkid=8506&Symbol=${encodeURIComponent(String(symbol).toUpperCase())}`,
        '_blank',
      );
    return false;
  });
  define('uppercaseTickerSymbol', (element) => {
    if (element.value !== '') element.value = element.value.toUpperCase();
  });
  define('launchUrl', (url) => {
    if (url !== '' && allowedScheme(url)) w.open(url, '_blank');
    return false;
  });
  define('launchEmail', (email) => {
    if (email !== '') w.location.href = `mailto:${email}`;
    return false;
  });
  define('prefixHttp', (url, maxLength) => {
    const value = String(url).trim();
    return /^https?:\/\//i.test(value) ? value : `https://${value.substring(0, maxLength - 'https://'.length)}`;
  });
  define('validateUrlProtocol', (url, maxLength) => {
    if (url === '') return url;
    const scheme = w.getUrlScheme(url).toLowerCase();
    if (allowedScheme(url)) return url;
    if (scheme === '') return w.prefixHttp(url, maxLength || 100);
    w.alert('Invalid Protocol. Only HTTP, HTTPS, FTP, FTPS, ONENOTE and TEL protocols are allowed in this field.');
    return url;
  });
  define('validateUrlInput', (element, maxLength) => {
    element.value = w.validateUrlProtocol(element.value, maxLength);
  });
  define('validateRequiredField', (id) => {
    const control = document.getElementById(id);
    if (!control) return;
    control.setAttribute('aria-invalid', control.value === '' || control.value == null ? 'true' : 'false');
    for (const option of control.querySelectorAll('input[type="radio"], input[type="checkbox"]'))
      if (option.checked) control.setAttribute('aria-invalid', 'false');
  });
  define('scrollToPosition', (id) => {
    const element = id == null ? null : document.getElementById(id);
    if (!element) return;
    let x = element.offsetLeft;
    let y = element.offsetTop;
    for (let parent = element.offsetParent; parent; parent = parent.offsetParent) {
      x += parent.offsetLeft;
      y += parent.offsetTop;
    }
    w.scrollTo(x, y);
  });
  define('setFocus', (id) => {
    if (id != null) document.getElementById(id)?.focus();
  });
  define('scrollToAndFocus', (scrollToId, focusOnId) => {
    if (!focusOnId) return;
    w.scrollToPosition(scrollToId || focusOnId);
    w.setFocus(focusOnId);
  });
  define('disableButtons', () => {
    for (const input of document.getElementsByTagName('input'))
      if (input.type === 'submit' || input.type === 'button') input.disabled = true;
  });
  define('updateConstantSum', (name) => {
    const elements = [...document.getElementsByClassName(name)];
    const total = elements.reduce(
      (sum, element) =>
        !Number.isNaN(Number(element.value)) && element.value.length ? sum + Number.parseInt(element.value, 10) : sum,
      0,
    );
    const field = document.getElementById(`ConstantSumTotalValue${name}`);
    if (elements.length && field) field.value = total;
  });
  define('setIsDirty', (id) => {
    const element = id ? document.getElementById(id) : null;
    if (element && !element.classList.contains('dirty')) element.className = `${element.className} dirty`;
  });
  define('isDirty', () => document.getElementsByClassName('dirty').length > 0);
  define('clearIsDirty', () => {
    for (const element of document.getElementsByClassName('dirty')) element.classList.remove('dirty');
  });
  define('confirmExit', () => {
    if (document.getElementById('confirmOnExit')?.value !== 'true' || !w.isDirty()) return undefined;
    const custom = document.getElementById('confirmOnExitMessage')?.value;
    return (
      custom ||
      resource(
        'Click_Stay_To_Save_Your_Changes',
        "Your changes haven't been saved. Would you like to stay on the page to save your changes?",
      )
    );
  });
  w.onbeforeunload = w.confirmExit;
  // The form adapter replaces these built-ins on form pages:
  // document.getElementsByClassName returns an Array (page scripts call .forEach on it) that
  // matches word boundaries ("control" includes .form-control), while jQuery class selection
  // keeps native matching: the platform jQuery's selector engine does not use the method
  // (support.getElementsByClassName is false).
  /* NOSONAR: intentional compatibility override */ String.prototype.trim = function () {
    return this.replace(/^\s+|(?<!\s)\s+$/g, '');
  };
  document.getElementsByClassName = function (name) {
    const pattern = new RegExp(String.raw`\b${name}\b`);
    return [...this.getElementsByTagName('*')].filter((element) => pattern.test(element.className));
  };
  const nativeClassSelection = ($) => {
    if (!$?.find || typeof $.fn?.jquery !== 'string' || $.find.__ppNativeClassSelection) return;
    // Selector engines (jQuery <= 3.6) that check the support flag, and the class finder
    // used for compound selectors, stop using the replaced method.
    if ($.find.support && 'getElementsByClassName' in $.find.support) $.find.support.getElementsByClassName = false;
    if ($.expr?.find?.CLASS) delete $.expr.find.CLASS;
    // jQuery >= 3.7 answers a lone class selector with context.getElementsByClassName.
    const find = $.find;
    const wrapped = function (selector, context, results, seed) {
      if (
        !seed &&
        typeof selector === 'string' &&
        /^\.[\w-]+$/.test(selector) &&
        (context == null || context.nodeType === 9)
      ) {
        // jQuery reads the name after the dot as a class name (".1x" included), not as CSS.
        const output = results || [];
        Array.prototype.push.apply(output, (context || document).querySelectorAll('.' + CSS.escape(selector.slice(1))));
        return output;
      }
      return find.apply(this, arguments);
    };
    Object.assign(wrapped, find);
    wrapped.__ppNativeClassSelection = true;
    $.find = wrapped;
  };
  nativeClassSelection(w.jQuery);
  const registry = (w.__ppSimCompat ||= {});
  registry.jqueryWatchers ||= new Set();
  registry.jqueryWatchers.add(nativeClassSelection);
  if (!registry.jqueryWatched) {
    const descriptor = Object.getOwnPropertyDescriptor(w, 'jQuery');
    if (!descriptor || (!descriptor.get && !descriptor.set && descriptor.configurable !== false)) {
      let current = w.jQuery;
      try {
        Object.defineProperty(w, 'jQuery', {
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
        // A non-configurable global keeps the current instance.
      }
    }
  }
  define('setfocusOnSuccessMessage', () => {
    const message = document.getElementById('MessageLabel');
    if (visible(message)) {
      const selected = document.querySelector('#casetypecode option[selected="selected"]');
      for (const label of document.querySelectorAll('div.status > span.label-default'))
        label.textContent = selected?.textContent ?? '';
      message.setAttribute('aria-live', 'polite');
      message.setAttribute('aria-atomic', 'true');
      if (message.parentElement?.matches('div.success') && w.history.replaceState)
        w.history.replaceState(null, document.title, w.location.href);
      return;
    }
    if (visible(document.getElementById('PreviousButton'))) {
      const first = [
        ...document.querySelectorAll('form:not(.filter):not(.form-search) input, select, textarea, button'),
      ].find((element) => visible(element) && !element.disabled && !element.readOnly);
      first?.focus();
    }
  });

  // Validation summary accessibility around the WebForms validation entry point.
  if (typeof w.Page_ClientValidate === 'function' && !w.Page_ClientValidate.__ppSummary) {
    const original = w.Page_ClientValidate;
    const wrapped = function (...args) {
      original.apply(this, args);
      if (w.Page_IsValid !== false) return true;
      decorateValidationSummaries();
      decorateValidationHeaders();
      return false;
    };
    wrapped.__ppSummary = true;
    w.Page_ClientValidate = wrapped;
  }

  function decorateValidationSummaries() {
    for (const summary of document.querySelectorAll('.validation-summary')) {
      summary.setAttribute('aria-live', 'assertive');
      summary.setAttribute('aria-atomic', 'true');
      for (const list of summary.querySelectorAll('ul')) list.setAttribute('role', 'list');
      for (const item of summary.querySelectorAll('ul li')) item.setAttribute('role', 'listitem');
      for (const link of summary.querySelectorAll('ul li a')) {
        const id = link.getAttribute('referenceControlId');
        const control = id ? document.getElementById(id) : null;
        if (control && /^(INPUT|TEXTAREA|SELECT)$/.test(control.tagName)) w.validateRequiredField(id);
      }
    }
  }

  function decorateValidationHeaders() {
    for (const header of document.querySelectorAll('.validation-header')) header.setAttribute('role', 'presentation');
  }

  function refreshQuickView(frame, input) {
    if (frame.dataset.lookupElement !== input.id) return;
    const id = input.value.replace(/[{}]/g, '').trim();
    if (!id) {
      frame.setAttribute('src', 'about:blank');
      frame.setAttribute('tabindex', '-1');
      frame.style.height = '0px';
      return;
    }
    if (!frame.dataset.path?.trim()) return;
    let url;
    // URL parsing accepts malformed percent escapes; validate them before deriving a frame path.
    try {
      url = new URL(frame.dataset.path, location.href);
      decodeURI(url.href);
    } catch {
      return;
    }
    if (url.origin !== location.origin || !['http:', 'https:'].includes(url.protocol) || url.pathname.startsWith('//'))
      return;
    // Bootstrap 5 frames carry no table data attributes: the lookup's entity name input and
    // the current frame query supply them.
    let previous = new URLSearchParams();
    try {
      previous = new URL(frame.getAttribute('src') || 'about:blank', location.href).searchParams;
    } catch {
      /* Keep the lookup's own entity name when the previous URL is invalid. */
    }
    const entityname =
      frame.dataset.entityname ||
      document.getElementById(`${input.id}_entityname`)?.value ||
      previous.get('entityname') ||
      '';
    // The primary key name comes from the frame's data attribute only: Bootstrap 5 frames carry
    // none and the platform client then sends it empty.
    const primary = frame.dataset.entityprimarykeyname || '';
    // The platform client rebuilds the frame URL without the response's isprofilepage/lang
    // parameters and with the primary key name parameter always present.
    // Keep native literal spaces in the path-relative src; other query characters must
    // stay in their value rather than becoming another parameter or a fragment.
    const queryValue = (value) => encodeURIComponent(String(value ?? '')).replaceAll('%20', ' ');
    let src;
    try {
      src = `${url.pathname}?entityid=${queryValue(id)}&entityname=${queryValue(entityname)}&entityprimarykeyname=${queryValue(primary)}&formname=${queryValue(frame.dataset.formname)}&controlid=${queryValue(frame.dataset.controlid)}`;
    } catch {
      return;
    }
    if (frame.getAttribute('src') !== src) frame.setAttribute('src', src);
    frame.setAttribute('tabindex', '0');
  }

  function refreshQuickViews(input) {
    for (const frame of document.querySelectorAll('iframe.quickform[data-lookup-element]'))
      refreshQuickView(frame, input);
  }

  function initialiseQuickFrames() {
    for (const frame of document.querySelectorAll('iframe.quickform')) {
      let observer;
      const loaded = () => {
        observer?.disconnect();
        if (frame.getAttribute('src') === 'about:blank') {
          // A frame that never held a quick view keeps no style (a create form without a parent).
          if (frame.style.height) frame.style.height = '0px';
          return;
        }
        try {
          const body = frame.contentDocument?.body;
          if (!body) return;
          const resize = () => {
            frame.style.height = `${body.scrollHeight}px`;
          };
          resize();
          observer = new ResizeObserver(resize);
          observer.observe(body);
        } catch {
          /* Only local quick view documents can be inspected. */
        }
      };
      frame.addEventListener('load', loaded);
      loaded();
    }
  }

  function bindQuickViewRefresh() {
    // jQuery-triggered changes do not dispatch native DOM change events.
    const quickJquery = jq();
    if (quickJquery)
      quickJquery(document).on('change.mirageQuickView', 'input', function () {
        refreshQuickViews(this);
      });
    else
      document.addEventListener('change', (event) => {
        if (event.target instanceof HTMLInputElement) refreshQuickViews(event.target);
      });
    // Once the anti-forgery token is there the platform client replaces each bound frame's
    // response URL; the first navigation is abandoned (see quickToken below).
    const refreshBound = () => {
      for (const frame of document.querySelectorAll('iframe.quickform[data-lookup-element]')) {
        const bound = document.getElementById(frame.dataset.lookupElement);
        if (bound?.value) refreshQuickViews(bound);
      }
    };
    if (quickToken.waiting)
      quickToken.then = refreshBound; // NOSONAR: `then` is a domain property, not a thenable
    else setTimeout(refreshBound, 0);
  }

  // ---- file and image columns
  // The server renders the column's hidden fields and the save reads them with the posted file part: a chosen file is
  // uploaded, `hidden_file_change` "delete" (an image: `hidden_image_change` "true" without a file) empties the column.
  const byId = (id) => document.getElementById(id);
  const setValue = (id, value) => {
    const field = byId(id);
    if (field) field.value = value;
  };
  const show = (node, visibleNow) => {
    if (node) node.style.display = visibleNow ? '' : 'none';
  };
  const controlOf = (input, name) => {
    let node = input?.parentElement;
    while (node && !node.querySelector(`.${name}`)) node = node.parentElement;
    return node;
  };
  const errorBox = (text, role) => {
    const box = document.createElement('div');
    box.className = 'error_message';
    const line = document.createElement('p');
    line.className = 'validator-text';
    if (role) line.setAttribute('role', role);
    line.textContent = text;
    box.append(line);
    return box;
  };
  const columnMessage = (input, text) => {
    const control = input?.closest('.control') ?? input?.parentElement;
    if (!control) return;
    control.querySelector('.error_message')?.remove();
    if (!text) return;
    control.append(errorBox(text, 'alert'));
  };
  // What refuses a chosen file before it is sent; the server checks it again.
  const fileProblem = (file, maxBytes, maxMb, tooLarge) => {
    if (!file.size) return resource('MinSize_File_Error', 'This file is empty. Choose a file with content.');
    if (Number(maxBytes) > 0 && file.size > Number(maxBytes)) return tooLarge.replace('{0}', () => maxMb);
    return '';
  };
  // The chosen files of the page together stay under one limit, which page scripts can read (both set on ready).
  const overTotal = (size, earlier = 0) =>
    w.sizeOfFiles + size - earlier > w.maxAllowedRequestSize
      ? resource(
          'Max_Attachment_Limit_Exceeded',
          'The total size of all attachments exceeds the supported file limit of 128 MB',
        )
      : '';
  const chosenSize = (id) => Number(byId(id)?.value) || 0;
  const countFile = (id, size) => {
    const field = `${id}hidden_file_size`;
    w.sizeOfFiles += (size ?? 0) - chosenSize(field);
    setValue(field, size === null ? '' : String(size));
  };
  const fileText = {
    none: () => resource('Text_For_No_File', 'No file selected'),
    choose: () => resource('Text_For_Choose_File', 'Choose File'),
    change: () => resource('Text_For_Change_File', 'Change File'),
  };
  // The link of the stored file, which the server renders only when the column has one.
  const storedFileLink = (id) =>
    controlOf(byId(`${id}_input_file`), 'break-file-name')?.querySelector('.break-file-name > a');
  // A refused file leaves the column as it is stored: neither the file chosen before it nor a deletion stays pending.
  // Not so on a column that has a file (fileLoad).
  const keepStoredFile = (id) => {
    const link = storedFileLink(id);
    const name = link?.textContent ?? '';
    setValue(`${id}hidden_file_change`, '');
    setValue(`${id}hidden_filename`, name);
    setValue(`${id}hidden_filetype`, '');
    countFile(id, null);
    presentFile(id, name);
    if (!link) return;
    show(link, true);
    show(link.parentElement.querySelector(':scope > div'), false);
  };
  // Shows a file name, or that the column has none. The link of the stored file is not shown for another file.
  const presentFile = (id, name) => {
    const holder = controlOf(byId(`${id}_input_file`), 'break-file-name')?.querySelector('.break-file-name');
    show(holder?.querySelector(':scope > a'), false);
    const text = holder?.querySelector(':scope > div');
    if (text) {
      text.textContent = name || fileText.none();
      show(text, true);
    }
    const button = byId(id);
    if (button) button.textContent = name ? fileText.change() : fileText.choose();
    let remove = byId(`${id}_delete_button`);
    // The server renders the delete button only for a stored file.
    if (!remove && name && holder) {
      remove = document.createElement('button');
      remove.id = `${id}_delete_button`;
      remove.type = 'button';
      remove.className = 'btn btn-default btn-for-delete btn-without-border';
      const icon = document.createElement('span');
      icon.className = 'fa fa-trash iconforimage';
      remove.append(icon, 'Delete');
      remove.addEventListener('click', () => w.deleteFile(remove, id));
      const block = document.createElement('div');
      block.append(remove);
      holder.after(block);
    }
    show(remove, Boolean(name));
  };
  define('chooseFile', (_button, id) => byId(`${id}_input_file`)?.click());
  define('chooseImage', (_button, id) => byId(id)?.click());
  define('deleteFile', (_button, id) => {
    const input = byId(`${id}_input_file`);
    if (input) input.value = '';
    columnMessage(input, '');
    setValue(`${id}hidden_file_change`, 'delete');
    for (const part of ['filename', 'filetype']) setValue(`${id}hidden_${part}`, '');
    countFile(id, null);
    presentFile(id, '');
    const announcement = document.createElement('span');
    announcement.setAttribute('role', 'alert');
    announcement.style.fontSize = '0';
    announcement.setAttribute('aria-label', resource('File_Deleted_Successfully', 'File deleted successfully'));
    byId(id)?.append(announcement);
    w.setIsDirty?.(id);
    byId(id)?.focus();
  });
  define('fileLoad', (input, id, maxBytes, maxMb) => {
    const file = input.files?.[0];
    // An emptied box (a cancelled chooser, $pages removeFile) drops the chosen file, or deletes the stored one.
    if (!file) return w.deleteFile(input, id);
    const problem =
      fileProblem(
        file,
        maxBytes,
        maxMb,
        resource('MaxSize_File_Error', 'File is too large to upload. The maximum supported file size is {0} MB.'),
      ) || overTotal(file.size, chosenSize(`${id}hidden_file_size`));
    if (problem) {
      input.value = '';
      // A refused file on a column that has a file also marks that file for deletion, so the next save removes it
      // (recorded 2026-12-24, two runs, on a basic edit form, with a file over the size; the recorded script does the
      // same for an empty file and for one over the total). Not recorded: a column without a file.
      if (storedFileLink(id)) w.deleteFile(input, id);
      else keepStoredFile(id);
      columnMessage(input, problem);
      return undefined;
    }
    columnMessage(input, '');
    setValue(`${id}hidden_file_change`, 'upload');
    setValue(`${id}hidden_filename`, file.name);
    setValue(`${id}hidden_filetype`, file.type);
    countFile(id, file.size);
    presentFile(id, file.name);
    w.setIsDirty?.(id);
    return undefined;
  });
  const storedImages = new Map();
  // Shows the chosen file, the stored image (`stored`) or no image.
  const presentImage = (input, file, stored = false) => {
    const control = controlOf(input, 'image-inline');
    const inline = control?.querySelector('.image-inline');
    const image = inline?.querySelector('img');
    if (image && !storedImages.has(input.id))
      storedImages.set(input.id, { source: image.getAttribute('src'), shown: inline.style.display !== 'none' });
    const kept = storedImages.get(input?.id);
    if (image?.src.startsWith('blob:')) URL.revokeObjectURL(image.src);
    if (image) image.setAttribute('src', file ? URL.createObjectURL(file) : (stored && kept.source) || '');
    const shown = Boolean(file) || (stored && kept?.shown === true);
    show(inline, shown);
    show(control?.querySelector('.buttonfordeleteimage'), shown);
    // A chosen image takes the place of the choose button until it is deleted or refused.
    show(input?.nextElementSibling, !file);
    const name = control?.querySelector('.break-image-name');
    if (name) name.textContent = file ? file.name : fileText.none();
  };
  define('deleteImage', (_button, id) => {
    const input = byId(id);
    if (input) input.value = '';
    columnMessage(input, '');
    setValue(`${id}hidden`, '');
    w.sizeOfFiles -= chosenSize(`${id}hidden_image_size`);
    setValue(`${id}hidden_image_size`, '');
    setValue(`${id}hidden_image_change`, 'true');
    presentImage(input, null);
    input
      ?.closest('.control')
      ?.append(w.imageSuccessMessage(resource('Image_Deleted_Successfully', 'Image deleted successfully')));
    w.setIsDirty?.(id);
    byId(`${id}_input_image`)?.focus();
  });
  define('imageLoad', (input, maxMb, maxBytes) => {
    const { id } = input;
    const file = input.files?.[0];
    if (!file) return w.deleteImage(input, id);
    const problem =
      fileProblem(
        file,
        maxBytes,
        maxMb,
        resource('MaxSize_Image_Exceeded', 'Image is too large to upload. The maximum supported image size is {0} MB.'),
      ) || overTotal(file.size);
    if (problem) {
      input.value = '';
      w.sizeOfFiles -= chosenSize(`${id}hidden_image_size`);
      for (const part of ['', '_image_size', '_image_change']) setValue(`${id}hidden${part}`, '');
      presentImage(input, null, true);
      columnMessage(input, problem);
      return undefined;
    }
    columnMessage(input, '');
    // As in the recorded script, an image chosen in place of another one counts on top of it.
    w.sizeOfFiles += file.size;
    setValue(`${id}hidden_image_size`, String(file.size));
    setValue(`${id}hidden_image_change`, 'true');
    presentImage(input, file);
    controlOf(input, 'image-inline')
      ?.querySelector('.image-inline')
      .append(w.imageSuccessMessage(resource('Image_Uploaded_Successfully', 'Image uploaded successfully')));
    w.setIsDirty?.(id);
    return undefined;
  });

  // ---- the parts of an image or file control that a page script can build or change itself
  // Sources: the recorded /xrm-adx/js/crmentityformview.js (the same file on Bootstrap 3 and Bootstrap 5 sites) for the
  // names, the arguments and what each changes. `id` is the column's control; its hidden fields follow the control.
  define('createInputElement', (label, size, message, totalMessage) => {
    const input = document.createElement('input');
    const quoted = [totalMessage, size, message].map((value) => {
      const escaped = String(value).replace(/[\\']/g, (character) => `\\${character}`);
      return `'${escaped}'`;
    });
    for (const [name, value] of Object.entries({
      type: 'file',
      accept: 'image/*',
      'aria-label': label,
      id: label,
      onchange: `imageLoad(this,${quoted.join(', ')})`,
    }))
      input.setAttribute(name, value);
    return input;
  });
  define('imageSuccessMessage', (message) => {
    const line = document.createElement('p');
    line.setAttribute('role', 'alert');
    line.setAttribute('style', 'font-size: 0; margin: 0 0 !important');
    line.setAttribute('tabindex', '0');
    line.setAttribute('aria-label', message);
    return line;
  });
  // The note stands between the image block and the hidden fields while the image is read.
  const removeUploadingNote = (input) => {
    const note = input.parentElement.nextElementSibling?.nextElementSibling;
    if (note?.tagName === 'DIV') note.remove();
  };
  define('renderUploadingMessage', (input) => {
    const note = document.createElement('div');
    note.textContent = 'Uploading...';
    byId(`${input.id}hidden`).before(note);
    show(input.nextElementSibling, false);
  });
  define('renderInlineImage', (input, id, dataUri) => {
    const block = input.parentElement.nextElementSibling;
    const inline = block.firstElementChild;
    inline.className = 'image-inline';
    show(inline, true);
    inline.querySelector('img').setAttribute('src', dataUri);
    show(block.querySelector('.buttonfordeleteimage'), true);
    inline.append(w.imageSuccessMessage(resource('Image_Uploaded_Successfully', 'Image uploaded successfully')));
    removeUploadingNote(input);
    byId(`${id}hidden`).setAttribute('value', dataUri.slice(dataUri.indexOf(',') + 1));
  });
  define('renderErrorMessage', (input, id, _size, text) => {
    input.value = '';
    show(input.nextElementSibling, true);
    const hidden = byId(`${id}hidden`);
    hidden.setAttribute('value', '');
    removeUploadingNote(input);
    hidden.before(errorBox(text));
  });
  define('renderSizeLimitVoilatedMessage', (input, id, text) => {
    input.value = '';
    byId(`${id}hidden_filename`).before(errorBox(text, 'alert'));
  });

  function initializeFileImageValues() {
    w.sizeOfFiles = 0;
    w.maxAllowedRequestSize = 122_880_000;
    // On ready the file controls' hidden size field and the image controls' hidden value and size
    // fields (an image without a link) carry an explicit empty value, as the platform script sets
    // them; the file name field takes the shown file name.
    for (const name of document.getElementsByClassName('break-file-name')) {
      const control = name.parentElement?.parentElement?.parentElement;
      const link = name.querySelector(':scope > a');
      const hiddenName = name.parentElement?.parentElement?.nextElementSibling;
      if (link && hiddenName?.tagName === 'INPUT') hiddenName.value = link.textContent;
      const size = control?.lastElementChild;
      if (size?.tagName === 'INPUT') size.setAttribute('value', '');
    }
    for (const inline of document.getElementsByClassName('image-inline')) {
      const value = inline.parentElement?.nextElementSibling;
      if (!inline.firstElementChild?.getAttribute('href') && value?.tagName === 'INPUT')
        value.setAttribute('value', '');
      const size = value?.nextElementSibling;
      if (size?.tagName === 'INPUT') size.setAttribute('value', '');
    }
  }

  function layoutFileImageControls() {
    // File and image controls are laid out by their rendered width, as the platform script does:
    // a file container narrower than 250px drops its class and
    // stacks its link block (below 120px the name and delete blocks too); an image control whose
    // box is at least 250px wide puts its button and file name side by side.
    for (const container of document.getElementsByClassName('file-control-container')) {
      const width = container.clientWidth;
      const links = container.firstElementChild?.nextElementSibling;
      if (width >= 250 || !links) continue;
      container.removeAttribute('class');
      if (width >= 120) links.setAttribute('class', 'container-filelink-delete gap-between-vertical-element');
      else {
        links.removeAttribute('class');
        links.firstElementChild?.setAttribute('class', 'break-file-name gap-between-vertical-element');
        links.lastElementChild?.setAttribute('class', 'gap-between-vertical-element');
      }
    }
    for (const name of document.getElementsByClassName('break-image-name')) {
      const box = name.parentElement;
      if (!box || !(box.parentElement?.clientWidth >= 250)) continue; // NOSONAR: operand can be NaN or undefined, the negated test differs
      box.setAttribute('class', 'div-for-image-input');
      box.firstElementChild?.setAttribute('class', 'btn btn-default btn-for-image-input btn-for-inputofimage');
      name.setAttribute('class', 'break-image-name');
    }
  }

  function announceActiveStep() {
    const active = document.querySelector('.progress .list-group-item.active');
    if (!active) return;
    const label = active.textContent;
    const host = active.parentElement?.parentElement;
    // The platform writes the step title as an unquoted id attribute: the first word is the id
    // and every further word an empty attribute. Reproduced without interpreting the
    // title as HTML: only plain attribute-name words become attributes.
    if (host) {
      const announcer = document.createElement('div');
      const [first, ...rest] = label.trim().split(/\s+/);
      announcer.id = first ?? '';
      for (const word of rest) {
        const name = word.toLowerCase();
        if (
          /^[a-z_][a-z0-9_.-]*$/.test(name) &&
          !['id', 'class', 'aria-live'].includes(name) &&
          !announcer.hasAttribute(name)
        )
          announcer.setAttribute(name, '');
      }
      announcer.className = 'sr-only';
      announcer.setAttribute('aria-live', 'assertive');
      announcer.textContent = label;
      host.append(announcer);
    }
    document.querySelector('fieldset')?.setAttribute('aria-labelledby', label);
    setTimeout(() => document.querySelector('fieldset .control')?.firstChild?.focus?.());
  }

  function linkify(input, href, text, target) {
    let address;
    try {
      address = new URL(href, location.href);
    } catch {
      return;
    }
    if (!['http:', 'https:', 'ftp:', 'ftps:', 'onenote:', 'tel:', 'mailto:'].includes(address.protocol)) return;
    const container = document.createElement('div');
    container.className = 'control';
    const link = document.createElement('a');
    link.className = 'text-primary';
    link.style.cursor = 'pointer';
    link.setAttribute('href', address.href);
    if (target) link.setAttribute('target', target);
    link.setAttribute('readonly', 'readonly');
    link.textContent = text;
    input.style.display = 'none';
    container.appendChild(link);
    input.parentElement?.appendChild(container);
  }

  function linkifyReadOnlyFields() {
    for (const input of document.querySelectorAll(
      ".entity-form input[type='url'][readonly], .entity-form input[type='url'][disabled]",
    )) {
      const ticker = input.classList.contains('tickersymbol');
      const value = input.value;
      if (!value) continue;
      linkify(
        input,
        ticker ? `http://go.microsoft.com/fwlink?linkid=8506&Symbol=${encodeURIComponent(value.toUpperCase())}` : value,
        value,
        '_blank',
      );
    }
    for (const input of document.querySelectorAll(
      ".entity-form input[type='email'][readonly], .entity-form input[type='email'][disabled]",
    ))
      if (input.value) linkify(input, `mailto:${input.value}`, input.value, null);
  }

  function applyRequiredControls() {
    for (const span of document.querySelectorAll('.entity-form span[data-required]')) {
      const required = span.getAttribute('data-required') === 'true'; // NOSONAR: actual attributes exclude inherited dataset values
      for (const control of span.querySelectorAll('input,select,textarea')) control.required = required;
    }
  }

  function bindFormKeyHandlers() {
    for (const form of document.querySelectorAll('.entity-form'))
      form.addEventListener('keypress', (event) => {
        if ((event.keyCode || event.which) !== 13 || event.target === form) return;
        const composite = document
          .querySelector('textarea[id^=address]')
          ?.closest('.control')
          ?.querySelector('.popover-content');
        if (composite?.contains(document.activeElement)) event.preventDefault();
        event.stopPropagation();
      });
    for (const button of document.querySelectorAll('form input[type=submit], form button'))
      button.addEventListener('keypress', (event) => {
        if ((event.keyCode || event.which) !== 13) return;
        event.preventDefault();
        event.stopPropagation();
        button.click();
      });
  }

  const ready = () => {
    initialiseQuickFrames();
    bindQuickViewRefresh();
    initializeFileImageValues();
    layoutFileImageControls();
    announceActiveStep();
    linkifyReadOnlyFields();
    applyRequiredControls();
    bindFormKeyHandlers();
  };
  // Bound quick view frames wait for the shell's anti-forgery token, asked for before the page's
  // ready handlers (platform order: the token request, the replaced frame, then the other
  // token-bound requests); without the shell the replacement follows ready.
  const quickToken = { waiting: false, then: null }; // NOSONAR: `then` is a domain property, not a thenable
  const askQuickToken = () => {
    // Only frames bound to a record are replaced (an insert form's frame stays blank: no token request).
    const bound = [...document.querySelectorAll('iframe.quickform[data-lookup-element]')].some(
      (frame) => document.getElementById(frame.dataset.lookupElement)?.value,
    );
    if (!bound || typeof w.shell?.getTokenDeferred !== 'function') return;
    const deferred = w.shell.getTokenDeferred();
    if (typeof deferred?.always !== 'function') return;
    quickToken.waiting = true;
    deferred.always(() => {
      quickToken.waiting = false;
      const then = quickToken.then;
      quickToken.then = null; // NOSONAR: `then` is a domain property, not a thenable
      then?.();
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', askQuickToken, { once: true });
  else askQuickToken();
  const $ = jq();
  if ($) $(ready);
  else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
  w.addEventListener('load', () => {
    w.setfocusOnSuccessMessage();
    w.portal?.setValidationSummaryFocus?.();
  });
})();
