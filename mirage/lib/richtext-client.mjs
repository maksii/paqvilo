/**
 * Self-contained browser entry point, embedded with its settings by platform.mjs.
 * purifier: the compatibility editor's private DOMPurify instance; page globals
 * (window.DOMPurify, an AMD define) neither supply nor receive it.
 */
export async function mountRichTextEditors(settings, purifier, compatibilityStyles) {
  const base = '/webresources/msdyn_/RichTextEditorControl/';
  const state = (globalThis.__portalSimulation ||= {});
  const loadJson = async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error('Rich text configuration unavailable: ' + url + ' (' + response.status + ')');
    return response.json();
  };
  const loadEditor = () =>
    (state.richTextLibrary ||= new Promise((resolve, reject) => {
      if (globalThis.CKEDITOR) return resolve(globalThis.CKEDITOR);
      globalThis.CKEDITOR_BASEPATH = base + 'libs/ckeditor_latest/';
      const script = document.createElement('script');
      script.src = globalThis.CKEDITOR_BASEPATH + 'ckeditor.js';
      script.onload = () => resolve(globalThis.CKEDITOR);
      script.onerror = () => reject(new Error('The managed rich text editor dependency is unavailable.'));
      document.head.append(script);
    }));
  const syncValue = (input, html, { inputEvent = false, emptied = false } = {}) => {
    // The value is the editor's HTML as a JSON string. An untouched empty editor leaves it empty (the server marks the
    // input), as hosted controls did; with observed.richTextEmptyValue json-string the input is not marked. An editor
    // the author emptied holds "".
    const absent = html === '' && !emptied && input.dataset.simRichtextEmpty === 'absent';
    const encoded = absent ? '' : JSON.stringify(html);
    const attribute = input.getAttribute('value') ?? '';
    if (input.value === encoded && attribute === encoded) return false;
    input.value = encoded;
    if (attribute !== encoded) {
      if (encoded) input.setAttribute('value', encoded);
      else input.removeAttribute('value');
    }
    if (inputEvent) input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
  const clean = (html) => purifier.sanitize(html, { USE_PROFILES: { html: true } });
  const installStyles = (targetDocument) => {
    const stylesheet = new targetDocument.defaultView.CSSStyleSheet();
    stylesheet.replaceSync(compatibilityStyles);
    targetDocument.adoptedStyleSheets.push(stylesheet);
    return stylesheet;
  };
  // Learn (model-driven-apps/rich-text-editor-control, FAQ): the control announces a ready editor on window.top with
  // rteEditorReady, detail.parentEntity naming the table (typeName) and the column (fieldName). A top window of another
  // origin cannot receive it from this page.
  const announceReady = (field, entity) => {
    let top;
    try {
      top = window.top.document ? window.top : null;
    } catch {
      top = null;
    }
    top?.dispatchEvent(
      new top.CustomEvent('rteEditorReady', {
        detail: { parentEntity: { typeName: entity ?? null, fieldName: field } },
      }),
    );
  };
  const BLOCKS =
    'address,article,aside,blockquote,details,dialog,div,dl,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hgroup,hr,main,menu,nav,ol,p,pre,section,table,ul';
  // Every line of the editor sits in a block, as the hosted editor's paragraphs do: text or inline markup beside a block
  // becomes a paragraph of its own, so the bound markup always starts with a tag (authored scripts parse it with jQuery).
  const paragraphs = (html) => {
    if (!html) return html;
    const template = document.createElement('template');
    template.innerHTML = html;
    const nodes = [...template.content.childNodes];
    const block = (node) => node.nodeType === 1 && node.matches(BLOCKS);
    if (!nodes.some(block)) return '<p>' + html + '</p>';
    const blank = (node) => node.nodeType === 8 || (node.nodeType === 3 && !node.textContent.trim());
    if (nodes.every((node) => block(node) || blank(node))) return html;
    const out = template.content.ownerDocument.createElement('div');
    let run = [];
    const flush = () => {
      if (run.some((node) => !blank(node))) {
        const paragraph = out.ownerDocument.createElement('p');
        paragraph.append(...run);
        out.append(paragraph);
      } else out.append(...run);
      run = [];
    };
    for (const node of nodes) {
      if (block(node)) {
        flush();
        out.append(node);
      } else run.push(node);
    }
    flush();
    return out.innerHTML;
  };
  const template = (html) => {
    const parsed = document.createElement('template');
    parsed.innerHTML = html;
    return parsed.content;
  };
  // Recorded 2026-12-24 in two runs: the hosted editor (RichTextEditorControlV2) writes this element around every value
  // the author changed, with a margin on each paragraph and a position and item ids on a bulleted list. A value nobody
  // changed is posted as it is stored. A numbered list was not recorded; it is written like a bulleted one.
  const WRAPPER =
    '<div class="ck-content" data-wrapper="true" dir="ltr" style="--ck-image-style-spacing: 1.5em; --ck-inline-image-style-spacing: calc(var(--ck-image-style-spacing) / 2); font-family: Segoe UI; font-size: 11pt;">';
  const wrapped = (html) => {
    if (!html) return html;
    const content = template(html);
    const declare = (selector, property, declaration) => {
      for (const element of content.querySelectorAll(selector)) {
        const style = element.getAttribute('style')?.trim().replace(/;$/, '') ?? '';
        if (style.split(';').some((entry) => entry.split(':')[0].trim() === property)) continue;
        element.setAttribute('style', (style && style + '; ') + declaration);
      }
    };
    declare('p', 'margin', 'margin: 0;');
    declare('ul,ol', 'list-style-position', 'list-style-position: inside;');
    const holder = document.createElement('div');
    holder.append(content);
    return WRAPPER + holder.innerHTML + '</div>';
  };
  /** The content of a stored value without the wrapper, so that a change does not wrap it twice. */
  const unwrapped = (html) => {
    const { childNodes, firstElementChild } = template(html);
    return childNodes.length === 1 && firstElementChild?.matches('div[data-wrapper="true"]')
      ? firstElementChild.innerHTML
      : html;
  };
  /** Whether the author left nothing: no text, and at most one line that holds formatting only. */
  const isEmptied = (body) =>
    !body.textContent &&
    body.childElementCount <= 1 &&
    !body.querySelector(':not(p,div,br,b,strong,i,em,u,s,strike,sub,sup,span,font,a)');
  // Every list item has an id of its own; a browser copies the id of an item that Enter splits.
  const nameListItems = (body) => {
    const names = new Set();
    for (const item of body.querySelectorAll('li')) {
      let name = item.dataset.listItemId;
      if (!name || names.has(name)) {
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
        name = 'e' + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        item.dataset.listItemId = name;
      }
      names.add(name);
    }
  };
  const textNodes = (root) => {
    const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    return nodes;
  };
  // A browser types a space beside formatted text as a no-break space. The hosted editor keeps an ordinary space between
  // two words of a line; only a space at the end of a line or beside another space stays a no-break space.
  const plainSpaces = (nodes, isLoaded) => {
    const lineOf = (node) => node?.parentElement.closest(BLOCKS + ',li,td,th,body');
    const inWord = (character) => Boolean(character) && !/\s/.test(character);
    for (const [index, node] of nodes.entries()) {
      if (isLoaded(index)) continue;
      const near = (other) => (other && lineOf(other) === lineOf(node) ? other.data : '');
      const before = near(nodes[index - 1]).slice(-1);
      const line = before + node.data + near(nodes[index + 1]).slice(0, 1);
      node.data = [...node.data]
        .map((character, at) => {
          const position = at + before.length;
          const between = character === '\u00a0' && inWord(line[position - 1]) && inWord(line[position + 1]);
          return between ? ' ' : character;
        })
        .join('');
    }
  };
  /**
   * The body's markup as the hosted editor writes it: bold that the author set is a strong element, a stored b element
   * stays one. `loaded` holds the b elements and the texts with no-break spaces that the stored value brought.
   */
  const authoredHtml = (body, loaded) => {
    const copy = body.cloneNode(true);
    const texts = textNodes(body);
    plainSpaces(textNodes(copy), (index) => loaded.has(texts[index]));
    const bold = [...body.querySelectorAll('b')];
    for (const [index, element] of [...copy.querySelectorAll('b')].entries()) {
      if (loaded.has(bold[index])) continue;
      const strong = element.ownerDocument.createElement('strong');
      strong.append(...element.childNodes);
      element.replaceWith(strong);
    }
    // A browser puts a new list into the paragraph of its first item; markup knows no block in a paragraph.
    for (const paragraph of copy.querySelectorAll('p'))
      if ([...paragraph.children].some((child) => child.matches(BLOCKS)))
        paragraph.replaceWith(...paragraph.childNodes);
    return copy.innerHTML;
  };
  const antiForgeryToken = async () => {
    const response = await fetch('/_layout/tokenhtml', {
      credentials: 'same-origin',
      headers: { 'x-requested-with': 'XMLHttpRequest' },
    });
    const value = /value="([^"]+)"/.exec(await response.text())?.[1];
    if (!response.ok || !value) throw new Error('The anti-forgery token is unavailable (' + response.status + ').');
    return value;
  };
  // An image stored as the hosted control stores it: a rich text file row naming its parent row and column, then the
  // image column's bytes; the inserted image reads the full-size image through the Dataverse path the portal serves.
  const storeImage = async (images, field, file) => {
    const headers = { __RequestVerificationToken: await antiForgeryToken(), 'x-requested-with': 'XMLHttpRequest' };
    const created = await fetch('/_api/' + images.entitySet, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        msdyn_parententityname: images.parentEntity,
        msdyn_parententity_fieldname: field,
        [images.parentIdField]: images.parentId,
      }),
    });
    const row = /\(([0-9a-f-]{36})\)\s*$/i.exec(created.headers.get('OData-EntityId') ?? '')?.[1];
    if (!created.ok || !row) throw new Error('The image could not be stored (' + created.status + ').');
    const uploaded = await fetch('/_api/' + images.entitySet + '(' + row + ')/' + images.column, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      body: file,
    });
    if (!uploaded.ok) throw new Error('The image could not be uploaded (' + uploaded.status + ').');
    return '/api/data/v9.1/' + images.entitySet + '(' + row + ')/' + images.column + '/$value?size=full';
  };
  const compatibilityEditor = async (id, input, container, configuration) => {
    state.richTextCompatibilityStyle ||= installStyles(document);
    // The replaced textarea stays hidden in the control, as CKEditor leaves it,
    // and carries the editor's HTML for page scripts that read it.
    const source = document.getElementById(id + '_editor');
    const initial = source?.value || '';
    if (source) source.style.display = 'none';
    const readOnly = container.dataset.readOnly === 'true';
    const images = configuration.images ?? null;
    // The hosted control's structure, which portal scripts and Lense address: <column>_Container > <column>_ControlView >
    // td.fullPageEditorContainer > iframe.fullPageContentEditorFrame, whose document holds the editor chrome (toolbar)
    // and the nested iframe.cke_wysiwyg_frame with the editable body. Both documents are written from this page, so they
    // are same-origin, as the hosted frames are.
    const controlHost = document.createElement('span');
    controlHost.id = id + '_Container';
    controlHost.className = 'flexbox';
    const view = document.createElement('div');
    view.id = id + '_ControlView';
    view.className = 'flexbox';
    const badge = document.createElement('span');
    badge.className = 'sim-compatibility-badge';
    badge.textContent = 'Compatibility editor';
    const layout = document.createElement('table');
    layout.className = 'sim-richtext-layout';
    layout.setAttribute('role', 'presentation');
    const cell = layout.createTBody().insertRow().insertCell();
    const cellSuffix = globalThis.crypto?.randomUUID?.() ?? String(Math.random()).slice(2); // NOSONAR: a DOM id suffix, not a secret
    cell.id = 'fullPageEditorId' + cellSuffix.replaceAll('-', '');
    cell.className = 'fullPageEditorContainer';
    const frame = document.createElement('iframe');
    frame.className = 'fullPageContentEditorFrame';
    frame.title = 'Rich text editor';
    cell.append(frame);
    view.append(badge, layout);
    controlHost.append(view);
    // The replaced textarea follows the editor, so it stays the column's last id-prefixed control.
    container.replaceChildren(
      controlHost,
      ...container.querySelectorAll(':scope > textarea, :scope > [data-sim-richtext-error]'),
    );
    container.dataset.simEditorMode = 'compatibility';
    let inner = null,
      // The value, the body markup that belongs to it, the nodes the stored value brought and whether the author changed it.
      current = paragraphs(clean(initial)),
      shown = '',
      loaded = new WeakSet(),
      changed = false;
    const body = () => inner?.contentDocument?.body;
    const listeners = new Map();
    const fire = (name, data = {}) => {
      for (const callback of listeners.get(name) || []) callback({ name, editor, ...data });
    };
    const bind = () => {
      if (source) source.value = current;
      if (syncValue(input, current, { inputEvent: true, emptied: changed })) fire('change');
    };
    // Takes over what the author changed; focus alone, or a key that changes nothing, leaves the stored value as it is.
    const read = () => {
      const editing = body();
      if (!editing || editing.innerHTML === shown) return;
      if (configuration.wrapper) {
        nameListItems(editing);
        current = isEmptied(editing) ? '' : wrapped(paragraphs(clean(authoredHtml(editing, loaded))));
      } else current = paragraphs(clean(editing.innerHTML));
      shown = editing.innerHTML;
      changed = true;
    };
    const sync = () => {
      read();
      if (changed) bind();
    };
    const getData = () => {
      read();
      return current;
    };
    /** Shows the current value in the editing body. */
    const show = () => {
      const editing = body();
      if (!editing) return;
      editing.innerHTML = unwrapped(clean(current));
      shown = editing.innerHTML;
      loaded = new WeakSet([
        ...editing.querySelectorAll('b'),
        ...textNodes(editing).filter((node) => node.data.includes('\u00a0')),
      ]);
    };
    const report = (error) => {
      const alert = container.querySelector('[data-sim-richtext-error]');
      if (alert) {
        alert.hidden = false;
        alert.textContent = error.message;
      }
      console.error(error);
    };
    // Pasted or dropped markup enters through the sanitizer, as setData does.
    const insertClean = (event, data) => {
      const html = data?.getData('text/html');
      const text = data?.getData('text/plain');
      if (!html && !text) return;
      event.preventDefault();
      const doc = event.currentTarget.ownerDocument;
      if (html)
        doc.execCommand('insertHTML', false, clean(html)); // NOSONAR: deprecated API kept for compatibility
      else doc.execCommand('insertText', false, text); // NOSONAR: deprecated API kept for compatibility
    };
    const write = (target, markup) => {
      const doc = target.contentDocument;
      doc.open();
      doc.write(markup);
      doc.close();
      return doc;
    };
    const commands = [
      ['Bold', 'bold'],
      ['Italic', 'italic'],
      ['Underline', 'underline'],
      ['Bulleted list', 'insertUnorderedList'],
      ['Numbered list', 'insertOrderedList'],
    ];
    const toolbarOf = (outer) => {
      const toolbar = outer.createElement('span');
      toolbar.className = 'sim-richtext-toolbar cke_toolbox';
      toolbar.setAttribute('role', 'toolbar');
      toolbar.setAttribute('aria-label', 'Compatibility editor formatting');
      const button = (label, run, disabled = readOnly) => {
        const element = outer.createElement('button');
        element.type = 'button';
        element.disabled = disabled;
        element.textContent = label;
        element.setAttribute('aria-label', label);
        element.addEventListener('mousedown', (event) => event.preventDefault());
        element.addEventListener('click', run);
        toolbar.append(element);
        return element;
      };
      for (const [label, command] of commands)
        button(label, () => {
          inner.contentDocument.execCommand(command, false, null); // NOSONAR: deprecated API kept for compatibility
          inner.contentWindow.focus();
        });
      if (images) {
        const picker = outer.createElement('input');
        picker.type = 'file';
        picker.accept = 'image/png,image/jpeg,image/gif';
        picker.hidden = true;
        picker.dataset.simRichtextImage = '';
        picker.addEventListener('change', async () => {
          const file = picker.files?.[0];
          picker.value = '';
          if (!file) return;
          try {
            const src = await storeImage(images, id, file);
            const editing = inner.contentDocument;
            const selection = editing.getSelection();
            let range = selection.rangeCount ? selection.getRangeAt(0) : null;
            // Without a caret in the text the image goes to the end of the last block.
            if (!range || !editing.body.contains(range.commonAncestorContainer)) {
              range = editing.createRange();
              range.selectNodeContents(editing.body.lastElementChild ?? editing.body);
              range.collapse(false);
            }
            const image = editing.createElement('img');
            image.src = src;
            range.deleteContents();
            range.insertNode(image);
            range.setStartAfter(image);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
            inner.contentWindow.focus();
            sync();
          } catch (error) {
            report(error);
          }
        });
        toolbar.append(picker);
        const image = button('Image', () => picker.click(), readOnly || !images.parentId);
        // The image belongs to a saved row: a form creating its row has none yet.
        if (!images.parentId) image.title = 'Save the record to insert images.';
      }
      return toolbar;
    };
    const chromeMarkup =
      '<!doctype html><html><head><meta charset="utf-8"></head><body class="sim-richtext-chrome"><div class="cke cke_reset cke_chrome" role="application"><div class="cke_inner cke_reset"><span class="cke_top cke_reset_all"></span><div class="cke_contents cke_reset"></div></div></div></body></html>';
    const editingMarkup =
      '<!doctype html><html><head><meta charset="utf-8"></head><body class="cke_editable cke_editable_themed sim-richtext-content" contenteditable="' +
      !readOnly +
      '" role="textbox" aria-label="Rich text content" aria-readonly="' +
      readOnly +
      '" aria-multiline="true"></body></html>';
    // Writes both documents; again after an authored DOM move reloaded the frame with an empty document.
    // Closing a written document can fire the frame's load at once: a build in progress is not started again.
    let building = false;
    const build = () => {
      const outer = frame.contentDocument;
      if (building || !outer || outer.body?.dataset.simRichtextFor === id) return false;
      building = true;
      try {
        write(frame, chromeMarkup);
        outer.body.dataset.simRichtextFor = id;
        compose(outer);
      } finally {
        building = false;
      }
      return true;
    };
    const compose = (outer) => {
      installStyles(outer);
      const root = outer.querySelector('.cke');
      root.id = 'cke_' + id + '_editor';
      root.setAttribute('aria-label', 'Rich text editor, ' + id);
      outer.querySelector('.cke_top').append(toolbarOf(outer));
      inner = outer.createElement('iframe');
      inner.className = 'cke_wysiwyg_frame cke_reset';
      inner.title = 'Compatibility rich text editor';
      inner.setAttribute('aria-label', inner.title);
      outer.querySelector('.cke_contents').append(inner);
      const editing = write(inner, editingMarkup);
      installStyles(editing);
      // A line the author starts is a paragraph, as in the hosted editor.
      editing.execCommand('defaultParagraphSeparator', false, 'p'); // NOSONAR: deprecated API kept for compatibility
      show();
      editing.body.addEventListener('input', sync);
      editing.body.addEventListener('blur', sync);
      editing.body.addEventListener('paste', (event) => insertClean(event, event.clipboardData));
      editing.body.addEventListener('drop', (event) => insertClean(event, event.dataTransfer));
      const fit = () => {
        frame.style.height = Math.ceil(root.getBoundingClientRect().height) + 'px';
      };
      new outer.defaultView.ResizeObserver(fit).observe(root);
      fit();
    };
    frame.addEventListener('load', build);
    if (!build()) await new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
    const editor = {
      name: id + '_editor',
      config: {},
      on(name, callback) {
        const rows = listeners.get(name) || [];
        rows.push(callback);
        listeners.set(name, rows);
        return editor;
      },
      fire(name, data) {
        fire(name, data);
        return editor;
      },
      getData,
      setData(value, callback) {
        // A script's value is taken as given; the wrapper belongs to what an author types.
        current = paragraphs(clean(String(value ?? '')));
        changed = false;
        show();
        bind();
        callback?.();
        return editor;
      },
      updateElement() {
        read();
        bind();
        return editor;
      },
      focus() {
        body()?.focus();
        return editor;
      },
      editable() {
        return body();
      },
      destroy() {
        frame.removeEventListener('load', build);
        controlHost.remove();
        delete globalThis.CKEDITOR.instances[editor.name];
        return editor;
      },
    };
    globalThis.CKEDITOR ||= {
      instances: {},
      replace() {
        throw new Error('Native CKEditor is unavailable in compatibility mode.');
      },
    };
    globalThis.CKEDITOR.instances ||= {};
    globalThis.CKEDITOR.instances[editor.name] = editor;
    queueMicrotask(() => {
      container.dataset.mounted = 'ready';
      container.dispatchEvent(
        new CustomEvent('sim:richtext-ready', { bubbles: true, detail: { field: id, mode: 'compatibility' } }),
      );
      fire('instanceReady');
      announceReady(id, configuration.entity);
    });
    console.info(
      'Local rich text compatibility editor active for ' + id + '; native CKEditor assets were not captured.',
    );
  };
  await Promise.all(
    Object.entries(settings).map(async ([id, configuration]) => {
      const input = document.getElementById(id);
      const container = document.querySelector('[data-sim-richtext-editor][data-field="' + id + '"]');
      if (!input || !container || container.dataset.mounted) return;
      container.dataset.mounted = 'loading';
      try {
        if (configuration.compatibility) return await compatibilityEditor(id, input, container, configuration);
        const libraryPromise = loadEditor();
        let globalConfigurationPromise = state.richTextGlobalConfiguration;
        if (!globalConfigurationPromise) {
          globalConfigurationPromise = loadJson(base + 'RTEGlobalConfiguration.json');
          state.richTextGlobalConfiguration = globalConfigurationPromise;
        }
        const [library, globalConfiguration, fieldConfiguration] = await Promise.all([
          libraryPromise,
          globalConfigurationPromise,
          configuration.configUrl ? loadJson(configuration.configUrl) : configuration.configuration,
        ]);
        library.timestamp = '';
        const editor = library.replace(id + '_editor', {
          ...globalConfiguration.defaultSupportedProps,
          ...fieldConfiguration.defaultSupportedProps,
          stylesSet: false,
          contentsCss: [base + 'libs/ckeditor_latest/contents.css'],
          language: document.documentElement.lang?.split('-')[0] || 'en',
          readOnly: container.dataset.readOnly === 'true',
        });
        const sync = () => syncValue(input, editor.getData());
        editor.on('change', sync);
        editor.on('instanceReady', () => {
          sync();
          container.dataset.mounted = 'ready';
          container.dispatchEvent(new CustomEvent('sim:richtext-ready', { bubbles: true, detail: { field: id } }));
          announceReady(id, configuration.entity);
        });
      } catch (error) {
        container.dataset.mounted = 'failed';
        let alert = container.querySelector('[data-sim-richtext-error]');
        if (!alert) {
          alert = document.createElement('p');
          alert.setAttribute('role', 'alert');
          alert.setAttribute('data-sim-richtext-error', ''); // NOSONAR: preserve DOM attribute operations
          container.append(alert);
        }
        alert.hidden = false;
        alert.textContent = error.message;
        console.error(error);
      }
    }),
  );
}
