/*
 * Reports the controls and text that the page footer covers at the end of the page. It reads the layout and changes
 * nothing on the page: what is covered here is covered on the live page too. The runtime (lib/footer-overlap.mjs) lists
 * each covered element as a finding. The repair of the same defect is lib/footer-spacing-compat.js (compat.footerSpacing).
 */
(() => {
  const compat = (globalThis.__ppSimCompat ||= {});
  if (compat.footerOverlapCheck || compat.footerSpacing) return;
  compat.footerOverlapCheck = true;
  const ROUTE = '/__sim/footer-overlap';
  const CONTROLS = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"]';
  // The elements one page view reports, the least pixels each way that count as an overlap (the empty edge of a line of
  // text and a visually hidden element have fewer) and the time between two checks.
  const LIMIT = 5,
    LEAST = 4,
    PAUSE = 500;
  // The level of content without a position: over a negative z-index, under every positioned element.
  const IN_FLOW = -0.5;
  const root = document.documentElement;
  const reported = new Set();
  let page = location.pathname,
    suspects = new Set(),
    timer = null;

  const ancestry = (element) => {
    const nodes = [];
    for (let node = element; node; node = node.parentElement) nodes.push(node);
    return nodes;
  };

  // ---- where an element is once every scrollable part around it is at its end: what is covered then stays covered

  /** The box of a control, or of an element's own text; null for an element that is neither. */
  function contentBox(element) {
    if (element.matches(CONTROLS)) return element.getBoundingClientRect();
    const texts = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.data.trim());
    if (!texts.length) return null;
    const range = document.createRange();
    range.setStartBefore(texts[0]);
    range.setEndAfter(texts.at(-1));
    return range.getBoundingClientRect();
  }
  const remainingScroll = (node) => Math.max(0, node.scrollHeight - node.clientHeight - node.scrollTop);
  const movedUp = (box, by) => ({ left: box.left, right: box.right, top: box.top - by, bottom: box.bottom - by });
  // The overflow of the body belongs to the window unless the html element has one of its own.
  const scrollsWindow = (node) =>
    node === root || (node === document.body && getComputedStyle(root).overflowY === 'visible');
  function insideParent(box, node, footer) {
    const { overflowX, overflowY } = getComputedStyle(node);
    if (scrollsWindow(node) || (overflowX === 'visible' && overflowY === 'visible')) return box;
    const scrolls = /auto|scroll/.test(overflowY);
    // A part that scrolls the footer too moves both alike.
    if (scrolls && !footer.fixed && node.contains(footer.element)) return box;
    const { left, right, top, bottom } = scrolls ? movedUp(box, remainingScroll(node)) : box;
    const clip = node.getBoundingClientRect();
    return {
      left: Math.max(left, clip.left),
      right: Math.min(right, clip.right),
      top: Math.max(top, clip.top),
      bottom: Math.min(bottom, clip.bottom),
    };
  }
  /** The part of the element's box that the footer's box covers, or null. */
  function overlapOf(element, footer) {
    const own = contentBox(element);
    // Scrolling to the end only moves content up, so content above the footer never gets under it.
    if (!own || own.bottom <= footer.box.top) return null;
    const around = ancestry(element).slice(element.matches(CONTROLS) ? 1 : 0);
    let box = around.reduce((current, node) => insideParent(current, node, footer), own);
    if (footer.fixed) box = movedUp(box, remainingScroll(document.scrollingElement ?? root));
    const width = Math.min(box.right, footer.box.right) - Math.max(box.left, footer.box.left);
    const height = Math.min(box.bottom, footer.box.bottom) - Math.max(box.top, footer.box.top);
    if (!(width >= LEAST && height >= LEAST)) return null;
    const area = (own.right - own.left) * (own.bottom - own.top);
    return { pixels: Math.round(height), percent: Math.min(100, Math.round((width * height * 100) / area)) };
  }

  // ---- which of two elements is painted over the other

  const FORMS_CONTEXT = ['transform', 'translate', 'scale', 'rotate', 'filter', 'backdropFilter', 'perspective'];
  const formsContext = (style) =>
    ['fixed', 'sticky'].includes(style.position) ||
    Number(style.opacity) < 1 ||
    style.isolation === 'isolate' ||
    style.mixBlendMode !== 'normal' ||
    /paint|layout|strict|content/.test(style.contain) ||
    /transform|opacity|filter/.test(style.willChange) ||
    [...FORMS_CONTEXT, 'clipPath', 'maskImage'].some((name) => style[name] && style[name] !== 'none');
  /** The z-index that applies to an element, or null for `auto` and where z-index has no effect. */
  function zIndexOf(node, style) {
    if (style.zIndex === 'auto') return null;
    const item = /flex|grid/.test(node.parentElement ? getComputedStyle(node.parentElement).display : '');
    return style.position !== 'static' || item ? Number(style.zIndex) : null;
  }
  /** The stacking contexts from the page to the element, the last one its nearest positioned part if that is in none. */
  function layersOf(element) {
    const layers = [];
    for (const node of ancestry(element)) {
      const style = getComputedStyle(node);
      const zIndex = zIndexOf(node, style);
      const positioned = !layers.length && style.position !== 'static';
      if (node !== root && (zIndex !== null || positioned || formsContext(style)))
        layers.unshift({ node, level: zIndex ?? 0 });
    }
    return layers;
  }
  function paintsOver(footer, element) {
    const over = layersOf(footer),
      under = layersOf(element);
    let index = 0;
    while (over[index] && over[index].node === under[index]?.node) index++;
    const upper = over[index],
      lower = under[index];
    const levels = [upper?.level ?? IN_FLOW, lower?.level ?? IN_FLOW];
    if (levels[0] !== levels[1]) return levels[0] > levels[1];
    return Boolean(upper && lower && lower.node.compareDocumentPosition(upper.node) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  // ---- the check

  const shown = (element) =>
    element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false &&
    !element.closest('.modal,[role="dialog"],[inert]');
  const positionsOf = (element) => ancestry(element).map((node) => getComputedStyle(node).position);
  function pageFooters() {
    return [...document.querySelectorAll('footer,[role="contentinfo"]')]
      .filter((element) => !element.parentElement?.closest('footer,[role="contentinfo"]') && shown(element))
      .map((element) => ({ element, box: element.getBoundingClientRect(), positions: positionsOf(element) }))
      .filter(({ positions }) => !positions.includes('sticky')) // it leaves the content free at the end of the page
      .map((footer) => ({ ...footer, fixed: footer.positions.includes('fixed') }));
  }
  /** A selector of the element: from the nearest ID, by tag and first class, with the place among its like. */
  function selectorOf(element) {
    const parts = [];
    for (const node of ancestry(element)) {
      const tag = node.localName;
      if (node.id) {
        parts.unshift(tag + '#' + CSS.escape(node.id));
        break;
      }
      const name = tag + (node.classList.length ? '.' + CSS.escape(node.classList[0]) : '');
      const siblings = [...(node.parentElement?.children ?? [])];
      const place = siblings.filter((other) => other.localName === tag).indexOf(node) + 1;
      const unique = siblings.filter((other) => other.matches(name)).length < 2;
      parts.unshift(unique ? name : `${name}:nth-of-type(${place})`);
      if (node.parentElement === document.body) break;
    }
    return parts.join(' > ');
  }
  /** Whether an element is content of the page that this footer could cover: no part of it, and no bar that stays put. */
  const outside = (element, footer) =>
    !element.closest('footer,[role="contentinfo"]') &&
    !element.contains(footer.element) &&
    !positionsOf(element).some((position) => ['fixed', 'sticky'].includes(position));
  function coveredBy(footer) {
    const covered = [];
    for (const element of document.body.querySelectorAll('*')) {
      // The text in a covered link or paragraph is that element's.
      if (covered.some((item) => item.element.contains(element))) continue;
      const overlap = overlapOf(element, footer);
      if (overlap && outside(element, footer) && shown(element) && paintsOver(footer.element, element))
        covered.push({ element, footer: footer.element, ...overlap });
    }
    // What can be clicked comes first.
    return covered.sort((a, b) => Number(b.element.matches(CONTROLS)) - Number(a.element.matches(CONTROLS)));
  }
  function send(items) {
    // The token of this page's visitor. A beacon passes no script of the page and waits for no answer.
    const token = globalThis.__portalSimulation?.postbackToken;
    if (!token || !items.length) return;
    const report = { __RequestVerificationToken: token, page, width: innerWidth, items };
    navigator.sendBeacon(ROUTE, new Blob([JSON.stringify(report)], { type: 'application/json' }));
  }
  function check() {
    timer = null;
    const found = new Map();
    for (const footer of pageFooters())
      for (const item of coveredBy(footer).slice(0, LIMIT)) {
        const selector = selectorOf(item.element);
        if (!reported.has(selector))
          found.set(selector, {
            selector,
            footer: selectorOf(item.footer),
            pixels: item.pixels,
            percent: item.percent,
          });
      }
    // An element counts when two checks in a row find it covered: a page that is still being built settles first.
    const settled = [...found.values()].filter(({ selector }) => suspects.has(selector));
    const items = settled.slice(0, LIMIT - reported.size);
    for (const { selector } of items) reported.add(selector);
    send(items);
    suspects = new Set(found.keys());
    if (found.size > settled.length) schedule();
  }
  function schedule() {
    // An application that changes its address without a load shows another page.
    if (page !== location.pathname) {
      page = location.pathname;
      reported.clear();
      suspects.clear();
    }
    if (reported.size < LIMIT) timer ??= setTimeout(check, PAUSE);
  }
  function start() {
    new MutationObserver(schedule).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    addEventListener('resize', schedule);
    schedule();
  }
  if (document.readyState === 'complete') start();
  else addEventListener('load', start, { once: true });
})();
