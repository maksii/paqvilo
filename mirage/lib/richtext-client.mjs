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
    return writeValue(input, absent ? '' : JSON.stringify(html), inputEvent);
  };
  const writeValue = (input, encoded, inputEvent) => {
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
  const installStyles = () => {
    const stylesheet = new CSSStyleSheet();
    stylesheet.replaceSync(compatibilityStyles);
    document.adoptedStyleSheets.push(stylesheet);
    return stylesheet;
  };
  // Only with observed.richTextReadyEvent "sent": the hosted editor did not send the event in 16 recorded page loads.
  // Learn (model-driven-apps/rich-text-editor-control, FAQ): the control announces a ready editor on window.top with
  // rteEditorReady, detail.parentEntity naming the table (typeName) and the column (fieldName). A top window of another
  // origin cannot receive it from this page.
  const announceReady = (field, { readyEvent, entity }) => {
    if (!readyEvent) return;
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
  // The hosted toolbar's buttons end at 830 pixels; its padding and border follow.
  const HOSTED_TOOLBAR_WIDTH = 839;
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
  // changed is posted as it is stored.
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
  // The text is edited in the page of the form. Its own form controls and styles would act on that page and are left out
  // there; its ids, names and data attributes would name things there and wait under another name until it is written.
  const PAGE_ELEMENTS = 'style,form,input,button,select,textarea,option,optgroup,datalist,fieldset,dialog'.split(',');
  const HELD = 'data-sim-held-';
  const pageContent = (html) => {
    const content = template(purifier.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: PAGE_ELEMENTS }));
    for (const element of content.querySelectorAll('*'))
      for (const name of element.getAttributeNames()) {
        const value = element.getAttribute(name);
        if (!/^(?:id|name|for|data-(?!list-item-id$|wrapper$).*)$/.test(name)) continue;
        element.removeAttribute(name);
        // The held name itself never comes from outside: a value could bring a handler back under it.
        if (!name.startsWith(HELD)) element.setAttribute(HELD + name, value);
      }
    return content;
  };
  const release = (root) => {
    for (const element of root.querySelectorAll('*'))
      for (const name of element.getAttributeNames()) {
        const value = element.getAttribute(name);
        if (!name.startsWith(HELD)) continue;
        element.removeAttribute(name);
        element.setAttribute(name.slice(HELD.length), value);
      }
  };
  /** The content of a stored value without the wrapper, so that a change does not wrap it twice. */
  const unwrap = (content) => {
    const { childNodes, firstElementChild } = content;
    if (childNodes.length === 1 && firstElementChild?.matches('div[data-wrapper="true"]'))
      content.replaceChildren(...firstElementChild.childNodes);
    return content;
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
    const lineOf = (node) => node?.parentElement.closest(BLOCKS + ',li,td,th');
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
  // What the browser's commands write and what the hosted editor writes for it (recorded 2026-12-24, two runs).
  const COMMAND_ELEMENTS = [
    ['b', 'strong'],
    ['strike', 's'],
  ];
  // A list item whose whole text is italic has this class before its id (recorded 2026-12-24, two runs). Bold, and italic
  // together with another mark, were not recorded: such an item keeps what it has.
  const ITALIC_MARKER = 'ck-list-marker-italic';
  const markItalicItems = (copy) => {
    for (const item of copy.querySelectorAll('li')) {
      if (!item.querySelector('i')) {
        item.classList.remove(ITALIC_MARKER);
        if (!item.classList.length) item.removeAttribute('class');
      } else if ([...item.childNodes].every((node) => node.nodeName === 'I' && !node.childElementCount)) {
        const name = item.dataset.listItemId;
        delete item.dataset.listItemId;
        item.classList.add(ITALIC_MARKER);
        item.dataset.listItemId = name;
      }
    }
  };
  /**
   * The body's markup as the hosted editor writes it: bold that the author set is a strong element, a stored b element
   * stays one. `loaded` holds these elements and the texts with no-break spaces that the stored value brought.
   */
  const authoredHtml = (body, loaded) => {
    const copy = body.cloneNode(true);
    const texts = textNodes(body);
    plainSpaces(textNodes(copy), (index) => loaded.has(texts[index]));
    for (const [written, hosted] of COMMAND_ELEMENTS) {
      const shown = body.querySelectorAll(written);
      for (const [index, element] of [...copy.querySelectorAll(written)].entries()) {
        if (loaded.has(shown[index])) continue;
        const renamed = document.createElement(hosted);
        renamed.append(...element.childNodes);
        element.replaceWith(renamed);
      }
    }
    // A browser puts a new list into the paragraph of its first item; markup knows no block in a paragraph.
    for (const paragraph of copy.querySelectorAll('p'))
      if ([...paragraph.children].some((child) => child.matches(BLOCKS)))
        paragraph.replaceWith(...paragraph.childNodes);
    markItalicItems(copy);
    // The empty line that the editor keeps after an image at the end (openLine) is not part of the value.
    if (copy.lastElementChild?.matches('figure + p') && isEmptied(copy.lastElementChild))
      copy.lastElementChild.remove();
    release(copy);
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
  /**
   * Stores a file as the hosted editor does, recorded 2026-12-24: a rich text file row that names the table, the column
   * and, when the form has one, the row, then the bytes of its image or file column. Returns the address for the text.
   */
  const storeFile = async (images, field, file, column) => {
    const send = async (path, method, headers, body) => {
      const response = await fetch('/_api/' + images.entitySet + path, {
        method,
        credentials: 'same-origin',
        headers: {
          __RequestVerificationToken: await antiForgeryToken(),
          'x-requested-with': 'XMLHttpRequest',
          ...headers,
        },
        body,
      });
      if (!response.ok) throw new Error('The file was refused (' + response.status + '): ' + (await response.text()));
      return response;
    };
    const parent = {
      msdyn_parententityname: images.parentEntity,
      msdyn_parententity_fieldname: field,
      ...(images.parentId ? { [images.parentIdField]: images.parentId } : {}),
    };
    const created = await send('', 'POST', { 'content-type': 'application/json' }, JSON.stringify(parent));
    const row = created.headers.get('entityid');
    // A header takes no other characters; a name with them was not recorded.
    const name = file.name.replaceAll(/[^\x20-\x7e]/gu, encodeURIComponent);
    const bytes = { 'content-type': 'application/octet-stream', 'x-ms-file-name': name };
    await send('(' + row + ')/' + column, 'PUT', bytes, file);
    return '/api/data/v9.1/' + images.entitySet + '(' + row + ')/' + column + '/$value?size=full';
  };
  /**
   * A toolbar too narrow for the hosted buttons shows one row: what fits and "More items", which opens the others in
   * place (recorded 2027-01-01 on a standard and an enhanced site: one row at 1207 pixels, folded at 342).
   */
  const foldToolbar = (toolbar) => {
    const buttons = [...toolbar.children];
    const more = document.createElement('button');
    for (const [name, value] of Object.entries({
      type: 'button',
      'aria-label': 'More items',
      title: 'More items',
      'aria-haspopup': 'menu',
    }))
      more.setAttribute(name, value);
    more.textContent = '…';
    const fit = () => {
      const width = toolbar.offsetWidth;
      const folded = width > 0 && width < HOSTED_TOOLBAR_WIDTH;
      toolbar.classList.toggle('sim-richtext-folded', folded);
      for (const button of buttons) button.hidden = false;
      if (!folded) return more.remove();
      toolbar.append(more);
      for (const button of buttons.toReversed()) {
        if (toolbar.scrollWidth <= toolbar.clientWidth) break;
        button.hidden = true;
      }
    };
    const observer = new ResizeObserver(fit);
    more.addEventListener('mousedown', (event) => event.preventDefault());
    more.addEventListener('click', () => {
      observer.disconnect();
      toolbar.classList.remove('sim-richtext-folded');
      for (const button of buttons) button.hidden = false;
      more.remove();
    });
    fit();
    observer.observe(toolbar);
  };
  const compatibilityEditor = (id, input, container, configuration) => {
    state.richTextCompatibilityStyle ||= installStyles();
    // The replaced textarea stays hidden in the control, as CKEditor leaves it,
    // and carries the editor's HTML for page scripts that read it.
    const source = document.getElementById(id + '_editor');
    const initial = source?.value || '';
    if (source) source.style.display = 'none';
    const readOnly = container.dataset.readOnly === 'true';
    const images = configuration.images ?? null;
    // The hosted control's structure, recorded 2026-12-24: RichTextEditorControlV2 draws its toolbar and its text box into
    // the page, without a frame. How the parts of the view nest was not recorded.
    const make = (tag, attributes = {}, ...children) => {
      const element = document.createElement(tag);
      for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
      element.append(...children);
      return element;
    };
    const toolbar = make('div', { role: 'toolbar', 'aria-label': 'Editor', class: 'sim-richtext-toolbar' });
    const editing = make('div', {
      class: 'ck ck-content ck-editor__editable ck-editor__editable_inline',
      role: 'textbox',
      contenteditable: String(!readOnly),
      'aria-label': 'Rich Text Editor Control ' + (configuration.entity ?? id) + ' value',
      'aria-multiline': 'true',
      'aria-readonly': String(readOnly),
      'data-placeholder': 'Enter text...',
    });
    const view = make('div', { class: 'fui-FluentProvider' }, toolbar, editing);
    const controlHost = make(
      'span',
      { id: id + '_Container', class: 'flexbox' },
      make('span', { id: 'PcfControlConfig_' + id }),
      make(
        'div',
        { id: id + '_ControlView', class: 'flexbox' },
        make('span', { class: 'sim-compatibility-badge' }, 'Compatibility editor'),
        make('div', { id: 'RichTextEditorControlV2', role: 'presentation' }, view),
      ),
    );
    // The replaced textarea stays behind the editor in the control.
    container.prepend(controlHost);
    container.dataset.simEditorMode = 'compatibility';
    // The value, the markup shown for it, the nodes the stored value brought and whether the author changed it.
    let current = paragraphs(clean(initial)),
      shown = '',
      loaded = new WeakSet(),
      changed = false,
      given = false;
    // The value as the page brought it. It stays byte for byte until the author or a script changes the text, whatever
    // calls the editor. Only a value that the sanitizer takes something from is written clean when a script calls it.
    const brought = input.value;
    const harmless = !purifier.removed?.some(({ element }) => element?.nodeType !== 8);
    const untouched = () => harmless && !changed && !given;
    const listeners = new Map();
    const fire = (name, data = {}) => {
      for (const callback of listeners.get(name) || []) callback({ name, editor, ...data });
    };
    const bind = () => {
      if (untouched()) {
        if (source) source.value = initial;
        if (writeValue(input, brought, true)) fire('change');
        return;
      }
      if (source) source.value = current;
      if (syncValue(input, current, { inputEvent: true, emptied: changed })) fire('change');
    };
    // Takes over what the author changed; focus alone, or a key that changes nothing, leaves the stored value as it is.
    const read = () => {
      if (editing.innerHTML === shown) return;
      if (configuration.wrapper) {
        nameListItems(editing);
        current = isEmptied(editing) ? '' : wrapped(paragraphs(clean(authoredHtml(editing, loaded))));
      } else {
        const copy = editing.cloneNode(true);
        release(copy);
        current = paragraphs(clean(copy.innerHTML));
      }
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
    // Markup that a script of the page writes into the text box is cleaned before it is part of the page, too.
    const { get } = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    Object.defineProperty(editing, 'innerHTML', {
      configurable: true,
      get,
      set(html) {
        editing.replaceChildren(pageContent(String(html)));
      },
    });
    /** A line to type in after an image at the end of the text; authoredHtml leaves it out. */
    const openLine = () => {
      if (configuration.wrapper && editing.lastElementChild?.matches('figure'))
        editing.append(make('p', {}, make('br')));
    };
    /** Shows the current value in the text box. */
    const show = () => {
      editing.replaceChildren(unwrap(pageContent(current)));
      openLine();
      shown = editing.innerHTML;
      loaded = new WeakSet([
        ...editing.querySelectorAll('b,strike'),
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
    const run = (command, value = null) => document.execCommand(command, false, value); // NOSONAR: deprecated API kept for compatibility
    // Pasted or dropped markup enters through the sanitizer, as setData does; files alone are stored.
    const insertClean = async (event, data) => {
      const html = data?.getData('text/html');
      const text = data?.getData('text/plain');
      const files = [...(data?.files ?? [])];
      if (!html && !text && !files.length) return;
      event.preventDefault();
      if (readOnly) return;
      if (!html && !text) {
        for (const file of images ? files : []) await insertFile(file, event.type);
        return;
      }
      if (html) run('insertHTML', make('div', {}, pageContent(html)).innerHTML);
      else run('insertText', text);
    };
    /** The caret of the text box; at the end of its last line while the selection is elsewhere in the page. */
    const caret = () => {
      const selection = document.getSelection();
      const inside = selection.rangeCount && editing.contains(selection.getRangeAt(0).commonAncestorContainer);
      if (!inside) {
        const last = editing.lastElementChild;
        selection.selectAllChildren(last?.matches(BLOCKS) ? last : editing);
        selection.collapseToEnd();
      }
      editing.focus();
      return document.getSelection().getRangeAt(0);
    };
    const button = (label, action, disabled = readOnly) => {
      const element = make('button', { type: 'button', 'aria-label': label }, label);
      element.disabled = disabled;
      element.addEventListener('mousedown', (event) => event.preventDefault());
      element.addEventListener('click', action);
      toolbar.append(element);
      return element;
    };
    const commandButton = ([label, command, value]) =>
      button(label, () => {
        caret();
        run(command, value);
      });
    const insertLink = () => {
      const address = globalThis.prompt('Link address');
      const link = template(clean(make('a', { href: address ?? '' }).outerHTML)).firstElementChild?.getAttribute(
        'href',
      );
      if (!link) return;
      const selection = document.getSelection();
      // Without a selected text the address is the text of the link.
      if (caret().collapsed) {
        run('insertText', link);
        const { focusNode, focusOffset } = selection;
        selection.setBaseAndExtent(focusNode, focusOffset - link.length, focusNode, focusOffset);
      }
      run('createLink', link);
      selection.collapseToEnd();
    };
    /** The hosted editor's message, recorded 2026-12-24 for a refused upload. */
    const uploadFailed = () => {
      view.querySelector('.sim-richtext-notice')?.remove();
      const dismiss = make('button', { type: 'button' }, 'Dismiss');
      const text = make('span', {}, 'File upload failed. Please try again');
      const notice = make('div', { role: 'alert', class: 'sim-richtext-notice' }, text, dismiss);
      dismiss.addEventListener('click', () => notice.remove());
      view.append(notice);
    };
    /** Stores a text or PDF file and puts a link to it, with a no-break space after it, at the caret. */
    const insertAttachment = async (file, extension) => {
      const range = caret().cloneRange();
      range.collapse(false);
      const link = range.startContainer.parentElement.closest('a');
      if (link && editing.contains(link)) range.setStartAfter(link);
      try {
        const address = await storeFile(images, id, file, images.fileColumn);
        const attached = make(
          'a',
          { class: 'rte_attachment_' + extension, href: address, 'data-value': address },
          file.name,
        );
        const space = document.createTextNode('\u00a0');
        loaded.add(space);
        if (!editing.contains(range.startContainer)) range.selectNodeContents(editing);
        range.collapse(false);
        const line = range.startContainer;
        if (line.nodeName === 'P' && isEmptied(line)) line.replaceChildren(attached, space);
        else {
          range.insertNode(space);
          range.insertNode(attached);
        }
        document.getSelection().collapse(space, 1);
        sync();
      } catch (error) {
        console.error(error);
        uploadFailed();
      }
    };
    /** Takes a file as far as it was recorded: an image any way, a text or PDF file attached, a text file pasted. */
    const insertFile = async (file, way) => {
      if (images.unsupported) return report(new Error(images.unsupported));
      container.querySelector('[data-sim-richtext-error]')?.setAttribute('hidden', '');
      const size = await createImageBitmap(file).catch(() => null);
      if (size) return insertImage(file, size);
      const extension = /\.(txt|pdf)$/i.exec(file.name)?.[1].toLowerCase();
      if (extension && (way === 'attach' || (way === 'paste' && extension === 'txt')))
        return insertAttachment(file, extension);
      report(
        new Error(
          "Mirage's editor takes only image files that the browser can show, .txt and .pdf files from File Attachment and pasted .txt files.",
        ),
      );
    };
    /** Stores an image and puts it into the text as a block of its own, after the line of the caret. */
    const insertImage = async (file, size) => {
      const { width, height } = size;
      size.close();
      let line = caret().startContainer;
      while (line !== editing && line.parentNode !== editing) line = line.parentNode;
      try {
        const src = await storeFile(images, id, file, images.column);
        const figure = make(
          'figure',
          {
            class: 'image',
            style:
              'display: table; clear: both; text-align: center; margin: 0.9em auto; min-width: 50px; max-width: 100%;',
          },
          make('img', {
            style: `display: block; aspect-ratio: ${width}/${height}; height: auto; max-width: 100%; width: ${width}px;`,
            src,
            width,
            height,
          }),
        );
        if (line === editing || !editing.contains(line)) editing.append(figure);
        else line.after(figure);
        // An empty line gives its place to the image.
        if (line.nodeName === 'P' && isEmptied(line)) line.remove();
        openLine();
        document.getSelection().collapse(figure.nextSibling, 0);
        sync();
      } catch (error) {
        console.error(error);
        uploadFailed();
      }
    };
    [
      ['Bold', 'bold'],
      ['Italic', 'italic'],
      ['Underline', 'underline'],
      ['Strikethrough', 'strikeThrough'],
      ['Remove Format', 'removeFormat'],
      ['Bulleted List', 'insertUnorderedList'],
      ['Numbered List', 'insertOrderedList'],
      ['Block Quote', 'formatBlock', 'blockquote'],
      ['Subscript', 'subscript'],
      ['Superscript', 'superscript'],
    ].forEach(commandButton);
    if (images) {
      const upload = make('button', { type: 'button', role: 'menuitem' }, 'Upload from this device');
      const menu = make('div', { role: 'menu', 'aria-label': 'File Attachment', hidden: '' }, upload);
      const opener = button('File Attachment', () => {
        menu.hidden = !menu.hidden;
        upload.focus();
      });
      opener.setAttribute('aria-haspopup', 'menu');
      upload.addEventListener('click', () => {
        menu.hidden = true;
        if (images.unsupported) return report(new Error(images.unsupported));
        const picker = make('input', { type: 'file', accept: '*' });
        picker.addEventListener('change', () => insertFile(picker.files[0], 'attach'));
        picker.click();
      });
      menu.addEventListener('focusout', () => (menu.hidden = true));
      menu.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') opener.focus();
      });
      toolbar.after(menu);
    }
    button('Create or modify a link', insertLink);
    foldToolbar(toolbar);
    show();
    editing.addEventListener('input', sync);
    editing.addEventListener('blur', sync);
    editing.addEventListener('paste', (event) => insertClean(event, event.clipboardData));
    editing.addEventListener('drop', (event) => insertClean(event, event.dataTransfer));
    // A line the author starts is a paragraph, as in the hosted editor. The setting belongs to the page, so it is given back.
    let separator = 'div';
    editing.addEventListener('focus', () => {
      separator = document.queryCommandValue('defaultParagraphSeparator'); // NOSONAR: deprecated API kept for compatibility
      run('defaultParagraphSeparator', 'p');
    });
    editing.addEventListener('blur', () => run('defaultParagraphSeparator', separator));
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
        // The text that the page brought, or getData() returned for it, is no change.
        read();
        const text = String(value ?? '');
        if (!untouched() || ![initial, current].includes(text.replaceAll(/\r\n?/g, '\n'))) {
          current = paragraphs(clean(text));
          changed = false;
          given = true;
        }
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
        editing.focus();
        return editor;
      },
      editable() {
        return editing;
      },
      destroy() {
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
      announceReady(id, configuration);
    });
    console.info(
      'Local rich text compatibility editor active for ' + id + '; native CKEditor assets were not captured.',
    );
  };
  // The hosted control draws its buttons from the icon sheet of its own skin, one icon every 24 pixels in this order, and
  // not from CKEditor's sheet, which has other icons in another order (hosted editor styles, 2027-01-01).
  const useSkinIcons = (library, skin) => {
    if (skin !== 'superowa' || !library.skin?.icons) return;
    const icons = (
      'about bold italic strike subscript superscript underline bidiltr bidirtl blockquote copy-rtl copy cut-rtl cut ' +
      'paste-rtl paste bgcolor textcolor templates-rtl templates copyformatting creatediv find-rtl find replace flash ' +
      'button checkbox form hiddenfield imagebutton radio select-rtl select textarea-rtl textarea textfield-rtl ' +
      'textfield horizontalrule iframe image indent-rtl indent outdent-rtl outdent smiley justifyblock justifycenter ' +
      'justifyleft justifyright language anchor-rtl anchor link unlink bulletedlist-rtl bulletedlist numberedlist-rtl ' +
      'numberedlist maximize newpage-rtl newpage pagebreak-rtl pagebreak pastetext-rtl pastetext pastefromword-rtl ' +
      'pastefromword preview-rtl preview print removeformat save selectall showblocks-rtl showblocks source-rtl source ' +
      'specialchar scayt table redo-rtl redo undo-rtl undo spellchecker userpersonalization'
    ).split(' ');
    const path = base + 'libs/ckeditor_latest/skins/superowa/icons_hidpi.png';
    for (const [index, name] of icons.entries())
      library.skin.icons[name] = { path, offset: index * -24, bgsize: '16px' };
  };
  await Promise.all(
    Object.entries(settings).map(async ([id, configuration]) => {
      const input = document.getElementById(id);
      const container = document.querySelector('[data-sim-richtext-editor][data-field="' + id + '"]');
      if (!input || !container || container.dataset.mounted) return;
      container.dataset.mounted = 'loading';
      try {
        if (configuration.compatibility) return compatibilityEditor(id, input, container, configuration);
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
        const shared = globalConfiguration.defaultSupportedProps ?? {};
        const own = fieldConfiguration.defaultSupportedProps ?? {};
        useSkinIcons(library, own.skin ?? shared.skin);
        if (!state.richTextPageStyle) {
          state.richTextPageStyle = true;
          // A plugin of the captured library adds the text "NaN" before the next rule; the empty rule takes it.
          library.addCss?.("html{}body.cke_editable{margin:8px;font:12px 'Segoe UI','Helvetica Neue',sans-serif}");
        }
        const editor = library.replace(id + '_editor', {
          // The hosted RichTextEditorControl sets these itself (hosted editor configuration, 2027-01-01).
          resize_enabled: false,
          rteplaceholder: 'Enter text...',
          ...shared,
          ...own,
          // Plugins that a column names are added to the shared ones; they do not replace them.
          extraPlugins: [shared.extraPlugins, 'rteplaceholder', own.extraPlugins].filter(Boolean).join(','),
          // The hosted control did not load uploadfile; collapser folds the toolbar of an editor in a frame of its own.
          removePlugins: [own.removePlugins ?? shared.removePlugins, 'uploadfile', 'collapser']
            .filter(Boolean)
            .join(','),
          autoGrow_minHeight: own.autoGrow_minHeight ?? own.height ?? shared.autoGrow_minHeight ?? shared.height,
          stylesSet: false,
          contentsCss: [base + 'libs/ckeditor_latest/contents.css'],
          language: document.documentElement.lang?.split('-')[0] || 'en',
          readOnly: container.dataset.readOnly === 'true',
        });
        // The captured editor rewrites the text that it loads; only a change after that is a change of the value.
        let loaded = null;
        const sync = () => {
          const html = editor.getData();
          if (html === loaded) return;
          loaded = null;
          syncValue(input, html);
        };
        editor.on('change', sync);
        editor.on('instanceReady', () => {
          loaded = editor.getData();
          container.dataset.mounted = 'ready';
          container.dispatchEvent(new CustomEvent('sim:richtext-ready', { bubbles: true, detail: { field: id } }));
          announceReady(id, configuration);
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
