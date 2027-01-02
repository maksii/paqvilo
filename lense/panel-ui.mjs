import { inspectionUiSource, renderInspectionEvidence } from './inspection-evidence-ui.mjs';
import { lenseUiKit } from './ui-kit.mjs';

// The dev panel as it runs inside the portal page.
//
// panelUi is handed to page.evaluate, which sends its source text to the browser: it must not use
// anything from this module's scope. It keeps its state on the host element, so calling it again
// with new data updates the panel that is already there. Everything lives in a shadow root (the
// portal's CSS does not reach in, ours does not leak out) and talks to the dev loop with requests
// to /__paqvilo/api/, which the overlay answers itself: they never reach the portal.

/** @param {object} data what panel.mjs builds for one tab */
function panelBrowserImpl(data) {
  // A queued draw may execute after the tab has navigated to another configured portal.
  if (location.origin !== data.origin) return;
  const ID = 'paqvilo-panel';
  if (globalThis.__paqviloRetiredSessions?.includes(data.token)) return;
  // A panel inside a page's dialog in a shadow root is not found by its id.
  let host = document.getElementById(ID) ?? globalThis.__paqviloPanelUi?.dialogHost?.();
  if (!host) {
    if (!document.body) return;
    host = document.createElement('div');
    host.id = ID;
    document.body.appendChild(host);
  }
  if (!host.__pp) {
    // A panel whose host the page removed or replaced is not reachable through the document: release it before another
    // one is created. Its X-ray is the current one and stays.
    globalThis.__paqviloPanelUi?.release?.();
    host.__pp = globalThis.__paqviloPanelUi = create(host);
  }
  host.__pp.update(data);

  function create(host) {
    const lifetime = new AbortController();
    // The panel keeps its own look: nothing of the page's CSS reaches it. :host only resets the host's own box; page
    // rules that match the host element (div, #paqvilo-panel, an !important body rule) still win there, so .wrap
    // resets every inherited property again inside the shadow root and sets the ones it needs.
    // One Lense look: tokens, icons, buttons, chips and rows come from the kit X-ray and the evidence renderer use too.
    const kit = lenseUiKit();
    const CSS = `
      :host { all: initial; }
      @media print { :host { display:none!important; } }
      * { box-sizing: border-box; }
      [hidden] { display:none!important; }
      .wrap { all: initial; display: block; direction: ltr; unicode-bidi: isolate;
        ${kit.tokens}
        font: 13px/1.45 var(--font); color: var(--fg); text-align: left; letter-spacing: 0; }
      .wrap.hidden .pill, .wrap.hidden .panel { display: none !important; }
      mark { background: var(--warn-bg); color: inherit; padding: 0; }

      .sr, .selection-summary[open] .sel-name.repeated { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
      .pp-persona-picker { margin-top: 8px; min-width: 0; }
      .pp-find { display: flex; align-items: center; gap: 2px; }
      .pp-find .search { margin-right: 4px; }
      .pp-facets { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; padding: 6px 8px; background: var(--tint); border-radius: var(--radius); }
      .pp-facet { display: grid; grid-template-columns: 64px 1fr; align-items: baseline; gap: 4px; }
      .pp-chips { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
      .pp-chips .f { max-width: 100%; white-space: normal; }
      .pp-persona-picker, .tw.who { overflow-wrap: anywhere; }
      .pp-persona-picker [data-panel-persona-count].dim { margin: 0; }
      .pp-skip { color: var(--link); padding: 4px 0; text-decoration: underline; }
      .pp-choice-note { overflow-wrap: anywhere; }
      .pp-scene progress { width: 100%; accent-color: var(--primary); }
      .pp-scene [role=alert] { color: var(--danger); }
      .pp-scene button[aria-disabled=true] { opacity: .45; cursor: default; filter: none; }
      .acts span.ib[data-act] { cursor: pointer; }
      .pp-persona-picker .group { margin: 8px 0 0; }
      .pill { display: inline-flex; align-items: center; gap: 8px; height: 32px; padding: 0 10px; border-radius: var(--radius);
        max-width: calc(100vw - 16px);
        background: var(--bg); border: 1px solid var(--panel-line); box-shadow: var(--shadow);
        cursor: grab; user-select: none; -webkit-user-drag: none; white-space: nowrap; touch-action: none; }
      .pill:hover { border-color: var(--primary); }
      .wrap.open .pill { display: none; }
      .pill b { font-weight: 700; color: var(--link); }
      .pill .lbl { color: var(--muted); overflow: hidden; text-overflow: ellipsis; }
      .branch { color: var(--muted); max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .branch.moved { color: var(--warn-text); font-weight: 600; }
      .branch { display: inline-flex; align-items: center; gap: 4px; }
      .branch > span { overflow: hidden; text-overflow: ellipsis; }
      .group-note { padding: 6px 8px; white-space: normal; }
      /* A kind the row's own name already says takes no room. */
      .ico:empty { display: none; }
      .caution .pill, .caution .panel { border-color: var(--danger); }
      .real { background: var(--danger); color: var(--on-danger); font-weight: 700; font-size: 11px; padding: 1px 6px; border-radius: var(--radius); }

      .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--success); flex: none; }
      .dot.paused { background: var(--warn); }
      .dot.off { background: var(--muted); }

      .panel { display: none; flex-direction: column; width: min(500px, calc(100vw - 16px)); height: min(620px, calc(100vh - 16px)); border-radius: var(--radius); overflow: hidden;
        background: var(--bg); border: 1px solid var(--panel-line); box-shadow: var(--shadow); }
      .wrap.open .panel { display: flex; overflow: auto; overscroll-behavior: contain; }
      .panel > :not(.body) { flex-shrink: 0; }
      .panel .body { min-height: 150px; }
      /* In landscape and at high zoom the controls alone can fill the window. Scroll the entire panel. */
      @media (max-height: 520px) {
        .panel .body { flex: 1 0 auto; overflow: visible; }
      }
      .wrap.large .panel { width: min(860px, calc(100vw - 16px)); height: min(900px, calc(100vh - 16px)); }
      .wrap.dragging .panel { opacity: .9; }

      .head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px 8px 6px 12px; border-bottom: 1px solid var(--line); cursor: grab; user-select: none; -webkit-user-drag: none; touch-action: none; }
      /* The controls stay one row; on a narrow screen that row moves below the name as a whole. */
      .ident { flex: 1 1 155px; min-width: 0; line-height: 1.3; }
      .ident > div { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
      .ident .where { padding-left: 14px; font-size: 12px; }
      .ctl { display: flex; align-items: center; gap: 2px; flex: none; margin-left: auto; }
      .ctl .seg { margin-right: 4px; }
      .head .ctl { max-width: 100%; flex-wrap: wrap; }
      .head .ctl .seg button { padding-inline: 7px; }
      .brand { color: var(--link); font-size: 14px; white-space: nowrap; }
      /* the site name gives way first: the environment says what the page is running against */
      .tag { color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1000 auto; }
      .tag.env { color: var(--fg); font-weight: 600; flex: 0 1 auto; }
      @media (max-width: 520px) { .foot .stats { display: none; } .pill .branch { max-width: 70px; } }
      .grow { flex: 1; min-width: 4px; }

      .tabs { text-wrap: balance; padding: 0 6px; border-bottom: 1px solid var(--line); }
      .targets { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--line); }
      .target-confirm { flex-basis:100%; padding:8px; border:1px solid var(--danger); border-radius:var(--radius); }
      .target-confirm p { margin:0 0 8px; }
      .targets label { flex: none; font-size: 12px; color: var(--muted); }
      .targets select { flex: 1 1 100px; }
      @media (max-width: 380px) {
        .targets label { flex-basis: 100%; }
        .targets { gap: 4px; padding-block: 4px; }
      }
      .target-confirm, .panel .banner { overflow-wrap: anywhere; }
      .panel .banner { flex-wrap: wrap; }
      .panel .banner .grow { flex: 1 1 140px; }
      .panel .pp-preset-confirm > .grow { flex-basis: 100%; }
      .panel .pp-preset-confirm label.tw { flex-wrap: nowrap; }
      .panel .banner .btn { max-width: 100%; white-space: normal; }
      .tw select { flex: 1 1 260px; }
      .gitline { display: flex; align-items: center; gap: 8px; padding: 4px 10px; border-bottom: 1px solid var(--line); font-size: 12px; color: var(--muted); }
      .gitline:empty { display: none; }
      .gitline .branch { min-width: 0; flex: 1; max-width: none; }
      .gitline .commit { flex: none; }
      .tab { vertical-align: middle; margin-inline-end: 2px; padding: 8px 8px 6px; color: var(--fg); border-bottom: 3px solid transparent; display: inline-flex; gap: 5px; align-items: center; flex: none; white-space: nowrap; }
      .tab:hover { color: var(--primary); }
      .tab.on { color: var(--fg); border-bottom-color: var(--primary); font-weight: 600; }

      .tools { display: flex; align-items: center; gap: 8px; padding: 8px 10px; }
      .toolbtns { display: flex; align-items: center; gap: 2px; }
      .toolbtns:empty { display: none; }
      .subtools { padding: 0 10px 6px; }
      .subtools:empty { display: none; }
      .subtools .filters { margin: 0; }
      .inspect-nav { display: flex; gap: 6px; overflow-x: auto; scrollbar-width: thin; padding-bottom: 2px; }
      .inspect-nav .f { flex: none; }

      .body { flex: 1; overflow: auto; padding: 0 10px 10px; overscroll-behavior: contain; }
      button[aria-busy=true]{cursor:wait;} .working{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--line);background:var(--tint);font-size:12px;color:var(--fg)}.spinner{display:inline-block;width:14px;height:14px;flex:none;border:2px solid var(--line);border-top-color:var(--primary);border-radius:50%;animation:panel-spin .9s linear infinite}.loading-state{display:flex;gap:10px;align-items:flex-start;padding:24px 10px;color:var(--muted)}.loading-state strong{display:block;color:var(--fg);margin-bottom:4px}.loading-state .spinner{margin-top:3px}@keyframes panel-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.spinner{animation:none}}
      .foot { display: flex; gap: 10px; align-items: center; padding: 5px 12px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11.5px; background: var(--tint); white-space: nowrap; overflow: hidden; }
      .foot .stats { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .foot > span:first-child { white-space: normal; }

      .card { padding: 2px 2px 8px; margin-bottom: 8px; border-bottom: 1px solid var(--line); }
      .card .path { font-size: 15px; overflow-wrap: anywhere; }
      .card .dim { color: var(--muted); font-size: 12.5px; }
      .srcs { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 6px; align-items: center; }
      .card > .sub { white-space: normal; overflow-wrap: anywhere; margin-top: 4px; }
      .banner .grow { flex: 1; }
      .selection-summary { position: relative; margin: 8px 0; border: 1px solid var(--line); border-radius: var(--radius); }
      .selection-summary[open] > summary { width: auto; margin-right: 34px; }
      .sel-head { display: flex; flex-direction: column; min-width: 0; }
      .sel-head .eyebrow { font-size: 11px; font-weight: 400; color: var(--muted); }
      .sel-name { overflow-wrap: anywhere; }
      .selection-summary[open] > summary [data-evidence-headline] { display: none; }
      .selection-summary > summary .inspection-evidence { flex: 1; min-width: 0; font-weight: 400; }
      .selection-summary > .inspection-evidence { padding: 0 8px 8px; }
      .selection-summary > .selection-clear { position: absolute; right: 3px; top: 2px; }
      div.selection-summary { padding: 7px 10px; }

      .filters { display: flex; align-items: center; gap: 6px; margin: 2px 2px 8px; flex-wrap: wrap; }
      .lbl2 { color: var(--muted); font-size: 12px; }
      .scope { display: inline-flex; align-items: center; gap: 6px; }

      .group { margin-bottom: 10px; }
      .gh .line { flex: 1; }

      .row.fresh { animation: fresh 2.2s ease-out 1; }
      @keyframes fresh { 0% { background: var(--head-bg); } 100% { background: transparent; } }
      .row.off .name > span:first-child { color: var(--muted); font-weight: 400; }
      .wrapt .sub, .wrapt .name > span:first-child { white-space: normal; overflow-wrap: anywhere; }
      .panel .row .name { flex-wrap: wrap; row-gap: 3px; }
      .panel .row .name > span:first-child, .panel .name .what, .panel .name .c {
        max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
      .panel .row .acts { flex-wrap: wrap; max-width: 42%; }
      @media (max-width: 480px) {
        .panel .tab { padding: 6px; }
        .panel .row { flex-wrap: wrap; gap: 4px 8px; align-items: flex-start; }
        .panel .row .main { flex: 1 1 65%; }
        .panel .row .acts { max-width: 100%; margin-left: auto; }
        .panel .row .time { align-self: center; }
        .panel .row:is(.d2,.d3,.d4,.d5,.d6) { padding-left: 24px; }
        .panel .tools { flex-wrap: wrap; }
        .panel .tools .search { flex-basis: 126px; }
        .panel .toolbtns { margin-left: auto; }
      }
      /* Row actions are always shown, the same on every tab, so a row never moves or rewraps its text on hover. */
      .time { color: var(--muted); font-size: 11.5px; flex: none; font-variant-numeric: tabular-nums; }

      .dhead { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
      .dhead .t { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .plus { color: var(--success); } .minus { color: var(--danger); }
      .difft { font: 12px/1.5 Consolas, "Cascadia Mono", monospace; border: 1px solid var(--line); border-radius: var(--radius); overflow: auto; background: var(--bg); }
      .dl { display: flex; white-space: pre; min-width: max-content; }
      .dl[data-act] { width: 100%; min-height: 24px; align-items: center; }
      .dl[data-act]:hover span { text-decoration: underline; }
      .dl i { font-style: normal; width: 42px; text-align: right; padding-right: 8px; color: var(--muted); background: var(--tint); flex: none; user-select: none; }
      .dl span { padding: 0 8px; flex: 1; }
      .dl.a, .dl.a i { background: var(--success-bg); }
      .dl.r, .dl.r i { background: var(--danger-bg); }
      .dl.g { background: var(--tint); color: var(--muted); justify-content: center; font-family: var(--font); }

      .toast, .float { background: var(--fg); color: var(--bg); border-radius: var(--radius); width: max-content; white-space: normal; overflow-wrap: anywhere; text-align: center; pointer-events: none; opacity: 0; transition: opacity .15s; }
      .feedback { position: absolute; left: 50%; bottom: 36px; transform: translateX(-50%); width: max-content; max-width: 90%; z-index: 3; pointer-events: none; }
      .wrap:not(.open) .feedback { position: fixed; max-width: min(500px, calc(100vw - 32px)); bottom: 56px; }
      .wrap.hidden .feedback { display: none; }
      .toast { width: auto; padding: 5px 12px; }
      .toast.show, .float.show { opacity: 1; }
      .toast.bad { background: var(--danger-bg); color: var(--danger); border: 1px solid var(--danger); pointer-events: auto; text-align: left; padding: 8px 48px 8px 12px; min-height: 36px; max-height: min(220px, 40vh); overflow: auto; overscroll-behavior: contain; }
      .feedback .ib { display: none; position: absolute; top: 4px; right: 14px; pointer-events: auto; }
      .toast.bad + .ib { display: inline-flex; }
      .float { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); padding: 7px 14px; max-width: calc(100vw - 32px); box-sizing: border-box; font: 13px var(--font); box-shadow: 0 2px 8px rgba(0,0,0,.2); }
      .panelwrap { position: relative; }
      .row.d1 { padding-left: 22px; } .row.d2 { padding-left: 36px; } .row.d3 { padding-left: 50px; }
      .row.d4 { padding-left: 64px; } .row.d5 { padding-left: 78px; } .row.d6 { padding-left: 92px; }
      .morebtn { display: block; width: 100%; padding: 6px 8px; color: var(--link); text-align: center; border-bottom: 1px solid var(--line); }
      .morebtn:hover { background: var(--tint); }
      .tw { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 6px 0; }
      .who { margin: 4px 0 2px; }
      .srcs .dim { overflow-wrap: anywhere; }
      .cov { display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 200px; }
      @media (prefers-reduced-motion: reduce) {
        .row.fresh { animation: none; }
        .toast, .float { transition: none; }
      }
    `;
    const { ICON, icon, kindLabel, displayPath } = kit;
    const GROUPS = [
      ['page', 'This page'],
      ['forms', 'Forms & lists'],
      ['markup', 'Templates & snippets'],
      ['js', 'Script files'],
      ['css', 'Style files'],
      ['media', 'Images & fonts'],
      ['other', 'Other files'],
    ];
    const TABS = [
      ['overrides', 'Overrides'],
      ['runtime', 'Inspect'],
      ['tweaks', 'Tweaks'],
      ['mirage', 'Mirage'],
      ['issues', 'Issues'],
      ['activity', 'Activity'],
      ['explore', 'Explore'],
      ['actions', 'Actions'],
    ];
    const MIRAGE_TABS = new Set(['tweaks', 'mirage']);
    const availableTab = (id, d) => {
      if (id === 'actions') return d.capabilities?.actions === true;
      if (MIRAGE_TABS.has(id)) return d.mirageMode && (d.mirage?.active !== false || Boolean(d.mirage.error));
      return TABS.some(([tab]) => tab === id);
    };
    const MODEL_DRIVEN_PLACEHOLDER = {
      runtime: 'Filter tables, forms, views, columns ...',
      explore: 'Find a table, form, view, web resource ...',
    };
    const PLACEHOLDER = {
      overrides: 'Filter overrides',
      runtime: 'Filter tables, templates, settings ...',
      issues: 'Filter issues',
      activity: 'Filter activity',
      explore: 'Find a page, file, template, snippet ...',
    };

    const S = {
      d: null,
      ui: {
        pos: { h: 'left', v: 'bottom', dx: 12, dy: 12 },
        open: false,
        hidden: false,
        tab: 'overrides',
        large: false,
        collapsed: { insync: true },
        filter: 'all',
        localOnly: false,
      },
      first: true,
      queries: new Map(),
      searchCollapsed: {},
      q: '',
      terms: [],
      catalog: null,
      catalogOffset: 0,
      catalogLoading: null,
      catalogError: null,
      /** @type {null | { rel: string, loading?: boolean, [key: string]: unknown }} */
      diff: null,
      html: {},
      flashed: (() => {
        try {
          return Number(sessionStorage.getItem('paqvilo:last-change:' + data.token)) || 0;
        } catch {
          return 0;
        }
      })(),
      dragged: 0,
      targets: [],
      // Mirage: the page report is fetched once per runtime version, tweaks once per revision.
      inspect: null,
      inspectLoading: null,
      inspectRequest: 0,
      completedInspectionLoadingId: 0,
      tweaks: null,
      /** @type {null | { version: number }} */
      tweaksLoading: null,
      tweaksAgain: false,
      presetQuery: '',
      defaults: {},
      more: {},
      pick: {},
      confirm: null,
      inspectSection: 'all',
      selectedElement: null,
      selectedIdentity: null,
      selectionScope: null,
      selectionGeneration: -1,
      selectionAnchor: null,
      selectionReason: '',
      pickingElement: false,
      pendingActions: new Map(),
    };
    const nativeFetch = globalThis.fetch.bind(globalThis);
    // A change the runtime has seen but not reloaded yet: behind a running reload, or before one starts.
    const pendingReloadText = (s) => (s.reloading ? 'another reload queued' : 'source change waiting to reload');
    const esc = (s) =>
      String(s ?? '').replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
      );
    const failedReloadChip = (failed) => {
      if (!failed) return '';
      const text = 'reload failed, previous sources shown' + (failed.retrying ? '; trying again' : '');
      return `<span class="c warn" title="${esc(failed.message)}">${text}</span>`;
    };
    /** A local runtime that serves the local sources itself: there is no other version to switch to. */
    const sourcesOnly = (d) => Boolean(d.mirageMode || d.localSimulation);
    const updateQuery = (value) => {
      S.q = value.trim();
      S.terms = S.q.toLowerCase().split(/\s+/).filter(Boolean);
      S.searchCollapsed = {};
      if (S.ui.tab === 'explore') S.catalogOffset = 0;
    };
    const matches = (...texts) => {
      if (!S.q) return true;
      const hay = texts.join('\n').toLowerCase();
      return S.terms.every((t) => hay.includes(t));
    };
    /** escaped text with the search terms marked */
    const hl = (text) => {
      const s = String(text ?? '');
      if (!S.q) return esc(s);
      const low = s.toLowerCase();
      const spans = [];
      for (const t of S.terms)
        for (let at = low.indexOf(t); at >= 0; at = low.indexOf(t, at + t.length)) spans.push([at, at + t.length]);
      if (!spans.length) return esc(s);
      spans.sort((a, b) => a[0] - b[0]);
      let out = '';
      let pos = 0;
      for (const [from, to] of spans) {
        if (to <= pos) continue;
        const start = Math.max(from, pos);
        out += esc(s.slice(pos, start)) + '<mark>' + esc(s.slice(start, to)) + '</mark>';
        pos = to;
      }
      return out + esc(s.slice(pos));
    };
    const clock = (at) => new Date(at).toLocaleTimeString('en-GB');
    const baseName = (p) =>
      String(p).split('#')[0].split(/[\\/]/).pop() + (String(p).includes('#') ? ' #' + String(p).split('#')[1] : '');
    /** "Home.en-US" for Home.en-US.webpage.custom_javascript.js: the kind is shown next to it */
    const shortName = (rel) =>
      baseName(rel).replace(
        /\.(?:webpage|basicform|advancedformstep|list|webtemplate|contentsnippet)\.[a-z_]+\.(?:js|css|html)$/i,
        '',
      );
    /** The kit kind of a file row: its own kind, else what its extension says. */
    const fileKind = (item) => {
      if (item.kind && item.kind !== 'web-file' && kindLabel(item.kind)) return item.kind;
      const ext = (/\.([a-z0-9]+)$/i.exec(item.url || item.rel || '')?.[1] ?? '').toLowerCase();
      if (ext === 'js' || ext === 'mjs') return 'script';
      if (ext === 'css') return 'stylesheet';
      if (/^(?:png|jpe?g|gif|svg|ico|webp)$/.test(ext)) return 'image';
      if (/^(?:woff2?|ttf|eot|otf)$/.test(ext)) return 'font';
      return 'web-file';
    };
    /** A sentence without its closing full stop, to continue it ("No grant: read, create"). */
    const withoutFullStop = (text) => {
      const trimmed = String(text).trimEnd();
      return trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
    };
    const escapeRegExp = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    // Words a row name uses for a kind: "JavaScript (en-US)" already says Script, "Project · table" says Table.
    const SAID = { Script: /script|\bjs\b/i, Style: /\bcss\b|style/i };
    /**
     * A row's kind cell, in words; the tooltip names the kind in full. When the row's name already says the kind, the
     * cell stays empty (its tooltip still names it), so a row never repeats its own word.
     */
    const ico = (kind, tone = '', name = '') => {
      const [label, title] = kindLabel(kind) ?? [kind, kind];
      const said = Boolean(name) && (SAID[label] ?? new RegExp(String.raw`\b${escapeRegExp(label)}\b`, 'i')).test(name);
      const tip = title && (said || title !== label) ? ` title="${esc(title)}"` : '';
      return `<span class="ico${tone ? ' ' + tone : ''}"${tip}>${said ? '' : esc(label)}</span>`;
    };
    /** A kit icon in the kind column, for rows whose name says what they are (the Mirage tab). */
    const icoIcon = (name, title) => `<span class="ico icon" title="${esc(title)}">${icon(name)}</span>`;
    /** A path line: an ID segment reads "{…}", the full path is the tooltip (and what Copy copies). */
    const pathLine = (value, marked = esc(displayPath(value))) => {
      const tip = displayPath(value) === String(value) ? '' : ' title="' + esc(value) + '"';
      return `<div class="sub path"${tip}><bdi>${marked}</bdi></div>`;
    };
    /** An attribute only when it says something: no empty title, no title that repeats the visible text. */
    const attr = (name, value, visible = '') =>
      value && String(value) !== String(visible) ? ` ${name}="${esc(value)}"` : '';
    // A file row opens with its own click; its buttons are only what the row cannot do itself: Copy, on every tab.
    const fileActs = (rel) =>
      `<button class="ib" data-act="copy" aria-label="Copy the file path of ${esc(rel)}" title="Copy the file path">${icon('copy')}</button>`;

    const api = async (name, body) => {
      if (lifetime.signal.aborted) return { ok: false, error: 'the dev loop has stopped' };
      const controller = new AbortController();
      let timedOut = false;
      const budget = 120_000;
      // Mirage can freeze the portal's Date. Session requests use the same clock as browser timers.
      const deadline = Math.floor(performance.timeOrigin + performance.now()) + budget;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, budget);
      const stop = () => controller.abort();
      lifetime.signal.addEventListener('abort', stop, { once: true });
      try {
        if (S.d.transport === 'model-driven') {
          if (typeof globalThis.__paqviloModelPanelApi !== 'function')
            return { ok: false, error: 'The model-driven dev loop is unavailable.' };
          return await Promise.race([
            globalThis.__paqviloModelPanelApi({ token: S.d.token, name, body: body ?? {} }),
            new Promise((resolve) =>
              controller.signal.addEventListener(
                'abort',
                () =>
                  resolve({
                    ok: false,
                    error: timedOut
                      ? 'The request timed out. Its result is unknown; inspect current state before retrying.'
                      : 'The dev loop has stopped.',
                  }),
                { once: true },
              ),
            ),
          ]);
        }
        return await nativeFetch('/__paqvilo/api/' + name, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-paqvilo-token': S.d.token,
            ...(['signin', 'signout', 'scenario'].includes(name) ? { 'x-paqvilo-deadline': String(deadline) } : {}),
          },
          body: JSON.stringify(body ?? {}),
          signal: controller.signal,
        }).then((r) => r.json());
      } catch {
        const writing = [
          'mode',
          'live',
          'persona',
          'signin',
          'signout',
          'permissions',
          'preset',
          'scene',
          'scenario',
          'toggle',
          'scope',
          'rebaseline',
          'baseline',
          'clear',
          'ui',
        ].includes(name);
        let error = 'the dev loop does not answer (is it still running?)';
        if (lifetime.signal.aborted) error = 'the dev loop has stopped';
        else if (timedOut && writing)
          error = 'The request timed out. Its result is unknown; check the current state before retrying.';
        else if (timedOut) error = 'The request timed out. Check the dev loop and retry.';
        return { ok: false, error };
      } finally {
        clearTimeout(timeout);
        lifetime.signal.removeEventListener('abort', stop);
      }
    };

    // Page CSS that matches the host (body>div, div, *) must not filter, rotate, fade, pad or frame the panel: the host
    // resets every property inline with !important, as the X-ray host does, and its position is set the same way.
    host.style.cssText =
      'all:initial!important;display:block!important;position:fixed!important;z-index:2147483647!important;direction:ltr!important;unicode-bidi:isolate!important;';
    const pin = (sides) => {
      for (const [side, value] of Object.entries(sides)) host.style.setProperty(side, value, 'important');
    };
    const root = host.attachShadow({ mode: 'open' });
    // a constructed stylesheet is not subject to the page's Content-Security-Policy for inline styles
    const sheet = new CSSStyleSheet();
    // The evidence styles start with the kit too: the panel's sheet carries the kit once.
    const evidenceStyles = renderInspectionEvidence(null, { part: 'styles' });
    sheet.replaceSync(
      kit.css + CSS + (evidenceStyles.startsWith(kit.css) ? evidenceStyles.slice(kit.css.length) : evidenceStyles),
    );
    root.adoptedStyleSheets = [sheet];
    for (const type of ['click', 'dblclick', 'auxclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup'])
      root.addEventListener(type, (event) => event.stopPropagation(), { signal: lifetime.signal });
    // The page never learns that focus is in the panel: the focus trap of an open modal would take it back, and what
    // is typed for the panel would land in the modal. jQuery's focusin is a capturing listener on the document, so the
    // event has to stop at the window, before it reaches the page.
    let panelFocus = null;
    const noteFocus = (type, target, relatedTarget) => {
      if (type === 'focusin') {
        panelFocus = target;
        if (feedback.contains(target) && !feedback.contains(relatedTarget)) beforeFeedback = relatedTarget;
      }
      if (type !== 'focusout') return;
      // A page's dialog that closes under the panel hands focus back to the page, and one that is removed drops it:
      // follow() returns it to the panel. Nothing tells a removal from any other loss of focus until this task ends.
      if (dialog && !relatedTarget) setTimeout(forgetFocus);
      else if (!dialog || isModal(dialog)) panelFocus = null;
    };
    const forgetFocus = () => {
      if (!root.activeElement) panelFocus = null;
    };
    for (const type of ['focus', 'focusin', 'focusout', 'blur'])
      globalThis.addEventListener(
        type,
        (event) => {
          if (event.target !== host) return;
          event.stopImmediatePropagation();
          noteFocus(type, event.composedPath()[0], event.relatedTarget);
        },
        { capture: true, signal: lifetime.signal },
      );
    root.innerHTML = `
      <div class="wrap">
        <div class="pill" role="button" tabindex="0" aria-haspopup="dialog" title="Open paqvilo. Drag or use Shift and an arrow key to move."></div>
        <div class="panelwrap">
          <div class="panel" role="dialog" aria-label="paqvilo dev panel">
            <div class="head"></div>
            <div class="targets"></div>
            <div class="gitline"></div>
            <div class="tabs" role="tablist" aria-label="Dev panel tabs" aria-description="Shift and an arrow key move the panel to that edge." title="Move panel with Shift and an arrow key"></div>
            <div class="tools">
              <label class="search">${icon('search')}<input type="text" spellcheck="false" autocomplete="off"><kbd>/</kbd></label>
              <button class="ib" data-act="clear-search" aria-label="Clear filter" title="Clear filter (Esc)" hidden>${icon('close')}</button>
              <span class="toolbtns"></span>
            </div>
            <div class="subtools"></div>
            <div class="body" role="tabpanel" tabindex="0" id="paqvilo-tab-content"><div class="selection-host"></div><div class="content"></div></div>
            <div class="foot"></div>
          </div>
          <div class="feedback">
            <div class="toast" role="status" aria-live="polite"></div>
            <button class="ib" aria-label="Dismiss error" title="Dismiss error">${icon('close')}</button>
          </div>
          <div class="sr search-status" role="status"></div>
        </div>
        <div class="float" role="status" aria-live="polite"></div>
      </div>`;
    const $ = (sel) => root.querySelector(sel);
    // The selected element's details scroll with the tab content: one scroll area, no nested one.
    const selectionHost = $('.selection-host');
    const wrap = $('.wrap');

    const el = {
      pill: $('.pill'),
      panel: $('.panel'),
      head: $('.head'),
      targets: $('.targets'),
      git: $('.gitline'),
      tabs: $('.tabs'),
      body: $('.body'),
      content: $('.body > .content'),
      foot: $('.foot'),
      input: $('.search input'),
      tools: $('.tools'),
      searchHint: $('.search kbd'),
      clearSearch: $('[data-act=clear-search]'),
      searchStatus: $('.search-status'),
      toolbtns: $('.toolbtns'),
      subtools: $('.subtools'),
      toast: $('.toast'),
      float: $('.float'),
    };
    const working = document.createElement('div');
    working.className = 'working';
    working.hidden = true;
    working.setAttribute('role', 'status');
    working.setAttribute('aria-live', 'polite');
    el.body.before(working);
    const actionLabels = {
      mode: 'Switching source mode…',
      live: 'Updating live reload…',
      persona: 'Switching persona…',
      signin: 'Signing in…',
      signout: 'Signing out…',
      permissions: 'Updating permissions…',
      'scene-change': 'Starting scene…',
      'confirm-yes': 'Applying local setup…',
      open: 'Opening the source editor…',
      toggle: 'Updating override…',
      scope: 'Updating source scope…',
      rebaseline: 'Pinning the comparison baseline…',
      baseline: 'Changing the comparison baseline…',
      clear: 'Clearing the list…',
    };
    const mutationActions = new Set([
      'mode',
      'live',
      'persona',
      'signin',
      'signout',
      'permissions',
      'scene-change',
      'confirm-yes',
      'toggle',
      'scope',
      'rebaseline',
      'baseline',
    ]);
    const pendingFeedback = () => {
      if (!S.pendingActions.size && working.hidden) return;
      const jobs = [...S.pendingActions.values()];
      working.hidden = !jobs.length;
      const message = jobs[0]?.label ?? '',
        html = `<span class="spinner" aria-hidden="true"></span><span>${esc(message)}</span>`;
      if (working.innerHTML !== html) working.innerHTML = html;
      const mutating = jobs.some((job) => mutationActions.has(job.name));
      for (const button of el.panel.querySelectorAll('[data-act]')) {
        // A control disabled by its own state (e.g. a stopping scene) stays disabled after the request.
        if (button.getAttribute('aria-disabled') === 'true' && !button.hasAttribute('aria-busy')) continue;
        const busy = S.pendingActions.has(button.dataset.act) || (mutating && mutationActions.has(button.dataset.act));
        // act() blocks concurrent dispatch. Native disabling would drop focus and
        // leave keyboard users on the host page while waiting for the response.
        if (busy && !button.disabled) {
          button.setAttribute('aria-disabled', 'true');
          button.setAttribute('aria-busy', 'true');
        } else if (actionLabels[button.dataset.act] && button.getAttribute('aria-disabled') === 'true') {
          button.removeAttribute('aria-disabled');
          button.removeAttribute('aria-busy');
        }
      }
    };

    // ---- feedback
    let toastTimer = 0,
      beforeFeedback;
    const feedback = $('.feedback');
    const dismissToast = () => {
      clearTimeout(toastTimer);
      if (feedback.contains(root.activeElement) && beforeFeedback?.isConnected)
        beforeFeedback.focus({ preventScroll: true });
      beforeFeedback = null;
      el.toast.className = 'toast';
      el.toast.removeAttribute('tabindex');
    };
    // Focus that moves inside the panel; focus that enters it stops at the window.
    root.addEventListener('focusin', (event) => noteFocus('focusin', event.target, event.relatedTarget));
    feedback.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissToast();
      }
    });
    feedback.querySelector('button').addEventListener('click', dismissToast);
    const toast = (text, bad = false) => {
      // An answer that arrives after the panel was removed arms no timer.
      if (lifetime.signal.aborted) return;
      dismissToast();
      // An error is announced at once (alert); other notes wait for a pause (status). The role is set before the text.
      el.toast.setAttribute('role', bad ? 'alert' : 'status');
      el.toast.setAttribute('aria-live', bad ? 'assertive' : 'polite');
      el.toast.textContent = text;
      el.toast.className = 'toast show' + (bad ? ' bad' : '');
      el.toast.scrollTop = 0;
      if (bad) el.toast.tabIndex = 0;
      // An error stays long enough to read in full: at least five seconds, longer for a long message.
      toastTimer = setTimeout(
        () => {
          if (!feedback.contains(root.activeElement)) dismissToast();
        },
        bad ? Math.max(5000, String(text).length * 60) : 1800,
      );
    };
    let floatTimer = 0;
    const float = (html, ms = 2600) => {
      el.float.innerHTML = html;
      el.float.classList.add('show');
      clearTimeout(floatTimer);
      floatTimer = setTimeout(() => el.float.classList.remove('show'), ms);
    };
    let saveTimer = 0;
    const saveUi = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = 0;
        if (S.d) void api('ui', S.ui);
      }, 250);
    };
    // A navigation inside the delay would drop the change, so a pending save goes out with keepalive as the page hides.
    window.addEventListener(
      'pagehide',
      () => {
        if (!saveTimer || !S.d) return;
        clearTimeout(saveTimer);
        saveTimer = 0;
        if (S.d.transport === 'model-driven') {
          void api('ui', S.ui);
          return;
        }
        nativeFetch('/__paqvilo/api/ui', {
          method: 'POST',
          keepalive: true,
          headers: { 'content-type': 'application/json', 'x-paqvilo-token': S.d.token },
          body: JSON.stringify(S.ui),
        }).catch(() => {});
      },
      { signal: lifetime.signal },
    );

    // ---- page dialogs
    // showModal() makes everything outside the dialog inert, the panel included. The panel moves into the topmost open
    // modal dialog, as X-ray does, and back to the page when that dialog closes, is removed or is emptied.
    let dialog = null,
      modals = [];
    const isModal = (node) => node.isConnected && node.matches('dialog:modal');
    const topModal = () => {
      modals = modals.filter(isModal);
      return (
        modals.at(-1) ??
        document.activeElement?.closest('dialog:modal') ??
        [...document.querySelectorAll('dialog:modal')].at(-1) ??
        null
      );
    };
    const noteModal = (node) => {
      modals = [...modals.filter((known) => known !== node), node];
    };
    const dialogObserver = new MutationObserver((records) => {
      // The page can close its dialog and show it again in one task: it is then painted over the panel it holds.
      let reopened = false;
      for (const { type, target } of records) {
        if (type !== 'attributes' || !isModal(target)) continue;
        noteModal(target);
        reopened ||= target === dialog;
      }
      follow(reopened);
    });
    // Attribute changes find a dialog of the page that opens or closes. Inside a dialog, its removal matters as well,
    // in every shadow tree around it.
    const watchDialogs = () => {
      dialogObserver.disconnect();
      const watch = { subtree: true, attributeFilter: ['open'] };
      dialogObserver.observe(document, { ...watch, childList: Boolean(dialog) });
      for (let tree = dialog?.getRootNode(); tree?.host; tree = tree.host.getRootNode())
        dialogObserver.observe(tree, { ...watch, childList: true });
    };
    const moveHost = (container) => {
      const scrolled = [...root.querySelectorAll('*')]
        .filter((node) => node.scrollTop || node.scrollLeft)
        .map((node) => [node, node.scrollTop, node.scrollLeft]);
      const focused = panelFocus;
      container.append(host);
      // A popover is placed in the window, also inside a dialog that is transformed, filtered or clipped.
      if (dialog) {
        host.setAttribute('popover', 'manual');
        host.showPopover();
      } else host.removeAttribute('popover');
      for (const [node, top, left] of scrolled) node.scrollTo({ top, left, behavior: 'instant' });
      if (focused?.isConnected) focused.focus({ preventScroll: true });
    };
    const follow = (reopened = false) => {
      if (lifetime.signal.aborted) return;
      const modal = topModal();
      // Outside a dialog the host stays where the page has it, also when the page removed it.
      if (modal === dialog && (!dialog || (host.parentNode === dialog && !reopened))) return;
      const container = modal ?? document.body;
      if (!container) return;
      dialog = modal;
      moveHost(container);
      watchDialogs();
      if (S.d) place();
    };
    watchDialogs();
    // A dialog in a shadow tree is seen when it takes focus, as showModal() makes it do.
    globalThis.addEventListener(
      'focusin',
      (event) => {
        const path = event.composedPath();
        if (path.includes(host)) return;
        const inner = path.find((node) => node.localName === 'dialog' && isModal(node));
        if (!inner || inner === topModal()) return;
        noteModal(inner);
        follow();
      },
      { capture: true, signal: lifetime.signal },
    );

    // ---- placement
    /* NOSONAR: single-pass routine, splitting it would change shared state */ const place = () => {
      if (!S.ui.open) S.pillPos ??= { h: 'left', v: 'bottom', dx: 12, dy: 12 };
      const pos = S.ui.open ? S.ui.pos : S.pillPos;
      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = window.innerHeight;
      const box = (S.ui.open ? el.panel : el.pill).getBoundingClientRect();
      const dx = Math.max(4, Math.min(pos.dx, vw - box.width - 4));
      const dy = Math.max(4, Math.min(pos.dy, vh - box.height - 4));
      pin({
        left: pos.h === 'left' ? dx + 'px' : 'auto',
        right: pos.h === 'right' ? dx + 'px' : 'auto',
        top: pos.v === 'top' ? dy + 'px' : 'auto',
        bottom: pos.v === 'bottom' ? dy + 'px' : 'auto',
      });
      if (!S.ui.open && !S.ui.hidden && !stopDrag) {
        const rect = el.pill.getBoundingClientRect();
        // The X-ray's own bar, legend and card count as controls too: the pill moves to a corner they leave free.
        const xrayChrome = document.getElementById('paqvilo-xray')?.shadowRoot?.querySelectorAll('.bar,.legend,.card');
        const controls = [
          ...[
            ...document.querySelectorAll(
              'a[href],button,input:not([type=hidden]),select,textarea,[role=button],iframe',
            ),
          ].filter((node) => !node.closest('#paqvilo-panel,#paqvilo-xray')),
          ...(xrayChrome ?? []),
        ].flatMap((node) => {
          const r = node.getBoundingClientRect();
          return r.width &&
            r.height &&
            r.right > 0 &&
            r.bottom > 0 &&
            r.left < vw &&
            r.top < vh &&
            getComputedStyle(node).visibility !== 'hidden'
            ? [r]
            : [];
        });
        const score = (left, top) => {
          let count = 0,
            area = 0;
          for (const r of controls) {
            const overlap =
              Math.max(0, Math.min(left + rect.width, r.right) - Math.max(left, r.left)) *
              Math.max(0, Math.min(top + rect.height, r.bottom) - Math.max(top, r.top));
            if (overlap) {
              count++;
              area += overlap;
            }
          }
          return { count, area };
        };
        // Every corner, then along each edge from it: a corner the page fills (a sign-in link, a footer card) gives way
        // to the nearest free place on the same edge. Fewest covered controls, then least covered area, then nearest
        // to a corner.
        const better = (a, b) => {
          if (a.count !== b.count) return a.count < b.count;
          if (a.area !== b.area) return a.area < b.area;
          return a.offset < b.offset;
        };
        const at = (candidate) => ({
          ...score(
            candidate.h === 'left' ? candidate.dx : vw - candidate.dx - rect.width,
            candidate.v === 'top' ? candidate.dy : vh - candidate.dy - rect.height,
          ),
          offset: candidate.dx + candidate.dy,
        });
        // Where the pill is now (the default corner, or where it was dragged) stays unless a place covers less.
        const current = { pos, score: { ...score(rect.left, rect.top), offset: -1 } };
        if (!current.score.count) return;
        let best = current;
        const STEP = 24;
        for (const h of ['left', 'right'])
          for (const v of ['bottom', 'top']) {
            const candidates = [];
            for (let dx = 12; dx <= Math.max(12, (vw - rect.width) / 2); dx += STEP)
              candidates.push({ h, v, dx, dy: 12 });
            for (let dy = 12 + STEP; dy <= Math.max(12, (vh - rect.height) / 2); dy += STEP)
              candidates.push({ h, v, dx: 12, dy });
            for (const candidate of candidates) {
              const candidateScore = at(candidate);
              if (better(candidateScore, best.score)) best = { pos: candidate, score: candidateScore };
            }
          }
        S.pillPos = best.pos;
        pin({
          left: best.pos.h === 'left' ? best.pos.dx + 'px' : 'auto',
          right: best.pos.h === 'right' ? best.pos.dx + 'px' : 'auto',
          top: best.pos.v === 'top' ? best.pos.dy + 'px' : 'auto',
          bottom: best.pos.v === 'bottom' ? best.pos.dy + 'px' : 'auto',
        });
      }
    };
    let stopDrag = null;
    const moveToEdge = (event) => {
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
      const edge = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom' }[event.key];
      if (!edge) return false;
      event.preventDefault();
      event.stopPropagation();
      const pos = S.ui.open ? S.ui.pos : S.pillPos;
      if (edge === 'left' || edge === 'right') Object.assign(pos, { h: edge, dx: 12 });
      else Object.assign(pos, { v: edge, dy: 12 });
      place();
      if (S.ui.open) saveUi();
      return true;
    };
    const startDrag = (e) => {
      if (e.button !== 0 || e.target.closest('a, button, input, .seg')) return;
      stopDrag?.();
      const handle = e.currentTarget;
      const box = (S.ui.open ? el.panel : el.pill).getBoundingClientRect();
      const x0 = e.clientX;
      const y0 = e.clientY;
      let moved = false;
      const move = (ev) => {
        // the button was let go where this page did not see it (another window, a dialog)
        if (!(ev.buttons & 1)) return stop();
        const mx = ev.clientX - x0;
        const my = ev.clientY - y0;
        if (!moved && Math.hypot(mx, my) < 5) return;
        moved = true;
        wrap.classList.add('dragging');
        const vw = document.documentElement.clientWidth || window.innerWidth;
        const vh = window.innerHeight;
        const left = Math.max(4, Math.min(vw - box.width - 4, box.left + mx));
        const top = Math.max(4, Math.min(vh - box.height - 4, box.top + my));
        // anchored to the nearest corner, so it stays put when the window is resized
        const pos = S.ui.open ? S.ui.pos : S.pillPos;
        pos.h = left + box.width / 2 < vw / 2 ? 'left' : 'right';
        pos.v = top + box.height / 2 < vh / 2 ? 'top' : 'bottom';
        pos.dx = Math.round(pos.h === 'left' ? left : vw - left - box.width);
        pos.dy = Math.round(pos.v === 'top' ? top : vh - top - box.height);
        place();
        ev.preventDefault();
      };
      const stop = () => {
        for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'])
          handle.removeEventListener(type, type === 'pointermove' ? move : stop);
        stopDrag = null;
        wrap.classList.remove('dragging');
        if (moved) {
          S.dragged = Date.now();
          saveUi();
        }
      };
      stopDrag = stop;
      // every event of this pointer comes to the handle until the button is let go, wherever the
      // pointer is and whatever the page does with its own listeners
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        /* a pointer that is already gone */
      }
      handle.addEventListener('pointermove', move);
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) handle.addEventListener(type, stop);
    };
    for (const handle of [el.pill, el.head]) {
      handle.addEventListener('pointerdown', startDrag);
      // Without this the browser may begin a drag of its own (of a link of the page that lies
      // under the panel) and take the pointer away after the first few pixels.
      handle.addEventListener('mousedown', (e) => {
        if (!e.target.closest('a, button, input, .seg')) e.preventDefault();
      });
    }
    globalThis.addEventListener(
      'dragstart',
      (e) => {
        if (stopDrag) e.preventDefault();
      },
      { capture: true, signal: lifetime.signal },
    );
    let placeTimer;
    const schedulePlace = () => {
      clearTimeout(placeTimer);
      placeTimer = setTimeout(place, 100);
    };
    window.addEventListener('resize', schedulePlace, { signal: lifetime.signal });
    window.addEventListener('scroll', schedulePlace, { capture: true, passive: true, signal: lifetime.signal });
    window.addEventListener('scrollend', schedulePlace, { capture: true, passive: true, signal: lifetime.signal });

    // ---- pieces
    // The environment's name stays in the header: next to Local, a chip such as "≠ local" reads as nonsense.
    // What a local file is compared with: the deployed site, or (in front of a local Mirage) the version it serves.
    const servedWords = () =>
      sourcesOnly(S.d)
        ? {
            differs: 'differs from served version',
            same: 'unchanged',
            group: 'Unchanged',
            filter: 'Differs from served version',
            filterTitle: 'Files whose local version differs from the version this site serves',
            against: 'the served version',
            isNew: 'The served site has no such file',
            differsTitle: 'Your local file differs from the version this site serves',
            sameTitle: 'Same content as the served file: this override changes nothing',
            pause: 'Pause this override: show the served version',
            notApplied: 'Differs from served version, not applied',
          }
        : {
            differs: 'differs from deployed',
            same: 'same as deployed',
            group: 'Same as deployed',
            filter: 'Differs from deployed',
            filterTitle: 'Files whose local version differs from the deployed one that Online shows',
            against: 'the deployed version',
            isNew: 'Not deployed yet: Online has no such file',
            differsTitle: 'Your local file differs from the deployed one that Online shows',
            sameTitle: 'Same content as the deployed file: this override changes nothing',
            pause: 'Pause this override: show the online version',
            notApplied: 'Differs from deployed, not applied',
          };
    const NOT_APPLIED = {
      'out-of-scope': [
        'not laid over: same as Git',
        'Local files is set to changed vs Git and this file matches the Git baseline, so the page keeps its own block',
      ],
      inactive: ['not laid over', 'Lense recognised this block of the page but did not lay your local file over it'],
    };
    const chips = (it) => {
      const words = servedWords();
      let out = '';
      if (it.paused) out += '<span class="c muted">paused</span>';
      if (it.edited) out += '<span class="c info" title="Differs from the Git baseline: your change">edited</span>';
      if (it.isNew) out += `<span class="c ok" title="${words.isNew}">new</span>`;
      else if (it.differs === true) out += `<span class="c warn" title="${words.differsTitle}">${words.differs}</span>`;
      else if (it.differs === false) out += `<span class="c muted" title="${words.sameTitle}">${words.same}</span>`;
      // A block that differs from your local file and is not laid over says why.
      if (it.state === 'differs-not-applied') {
        const [label, title] = NOT_APPLIED[it.reason] ?? NOT_APPLIED.inactive;
        out += `<span class="c muted" title="${esc(title)}">${esc(label)}</span>`;
      }
      if (it.note) out += `<span class="c act">${esc(it.note)}</span>`;
      if (it.count > 1)
        out += `<span class="c act" title="This page requested the file ${it.count} times">${it.count} requests</span>`;
      return out;
    };
    const itemRow = (it) => {
      const kind = fileKind(it);
      const title = it.title || shortName(it.rel);
      const sub = it.url && it.kind === 'web-file' ? `${it.url} · ${it.rel}` : it.rel;
      const whatTag =
        kindLabel(it.kind) && it.kind !== 'web-file' ? `<span class="what">${esc(kindLabel(it.kind)[1])}</span>` : '';
      const diffButton = it.canDiff
        ? `<button class="ib" data-act="diff" title="Compare ${esc(title)} with ${servedWords().against}">${icon('diff')}</button>`
        : '';
      const toggleButton = () => {
        if (!it.canPause) return '';
        const label = it.paused ? 'Use the local file again' : servedWords().pause;
        return `<button class="ib" data-act="toggle" data-off="${it.paused ? '' : '1'}" aria-label="${label}: ${esc(it.rel)}" title="${label}">${icon(it.paused ? 'play' : 'pause')}</button>`;
      };
      return `<div class="row${it.fresh ? ' fresh' : ''}${it.paused ? ' off' : ''}" data-rel="${esc(it.rel)}" data-path="${esc(it.path ?? '')}" data-url="${esc(it.url ?? '')}" data-label="${esc(title)}">
        ${ico(kind)}
        <button class="main" data-act="open" title="Open ${esc(title)} in the editor">
          <div class="name"><span>${hl(title)}</span>${whatTag}${chips(it)}</div>
          ${pathLine(sub, hl(displayPath(sub)))}
        </button>
        <div class="acts">${diffButton}${toggleButton()}${fileActs(it.rel)}</div>
      </div>`;
    };
    const emptyState = (title, text) => `<div class="empty"><b>${esc(title)}</b>${text}</div>`;
    // ---- the portal serves another version than the baseline (the checkout is ahead of it, or behind it)
    const servedDiffering = (d) => (d.served?.files ?? []).filter((file) => file.state === 'differs');
    const baselineName = (d) => {
      const spec = d.served?.baseline?.spec ?? 'HEAD';
      const commit = (d.served?.baseline?.commit ?? '').slice(0, 7);
      return /^[0-9a-f]{40,}$/.test(spec) || !commit ? esc(spec.slice(0, 7)) : `${esc(spec)} ${esc(commit)}`;
    };
    const servedBanner = (d) => {
      const differing = servedDiffering(d);
      if (!differing.length || d.online) return '';
      const search = d.served.search;
      const words = (list) => {
        const count = list.length === 1 ? '<b>1</b> file is' : `<b>${list.length}</b> files are`;
        return `${count} served in another version than your baseline <b>${baselineName(d)}</b> holds`;
      };
      const banner = (text, button = '') => `<div class="banner"><span class="grow">${text}</span>${button}</div>`;
      if (!search || search.state === 'searching')
        return banner(`${words(differing)}. Looking in Git for the version the portal serves…`);
      if (search.state === 'unavailable')
        return banner(`${words(differing)}. Git could not be asked which version that is.`);
      // A file no version of the repository explains is listed below; the banner is about the files Git explains.
      const files = differing.filter((file) => file.versions?.fits?.length);
      // Only part of the history was compared: "none holds it" would say more than was looked at.
      const partly = search.limited ? ' Only the newest versions and refs were compared.' : '';
      if (!files.length) return partly ? banner(`${words(differing)}.${partly}`) : '';
      const lead = words(files);
      const it = files.length === 1 ? 'it' : 'them';
      const ref = search.refs?.[0];
      if (ref) {
        const others =
          search.refs.length > 1
            ? ` (also ${search.refs
                .slice(1, 4)
                .map((other) => esc(other.name))
                .join(', ')})`
            : '';
        // The full ref name goes to the session: a branch and a tag can share the short one.
        const target = ref.ref ?? ref.name;
        return banner(
          `${lead}. The pages opened show ${it} as <b>${esc(ref.name)}</b> ${esc(ref.commit.slice(0, 7))} has ${it}${others}: compare with that to lay your checkout over the version served.`,
          `<button class="btn" data-act="baseline" data-v="${esc(target)}" title="Compare with ${esc(target)} from now on, as a restart with that --baseline would">Compare with ${esc(ref.name)}</button>`,
        );
      }
      return banner(
        `${lead}. No branch or tag ${search.limited ? 'among those compared ' : ''}holds ${files.length === 1 ? 'it' : 'all of them'} as served; the commit each one matches is listed below.`,
      );
    };
    const SERVED_CHANGE = {
      'served-only': 'only in the served page',
      'local-only': 'only in your file',
      changed: 'differs',
    };
    const servedPlace = (place) => {
      const sides = [place.served ? `served: ${place.served}` : '', place.local ? `yours: ${place.local}` : ''].filter(
        Boolean,
      );
      return `<div class="sub">Line ${place.line} · ${SERVED_CHANGE[place.change] ?? 'differs'}${sides.map((side) => '<br>' + esc(side)).join('')}</div>`;
    };
    const servedVersion = (file, deployed, fits) => {
      if (deployed) return 'the portal already serves your working copy, nothing is laid over';
      if (file.versions && !fits && file.versions.limited)
        return `none of the ${file.versions.searched} newest versions in this repository is what the portal serves`;
      if (fits) {
        const date = fits.date ? ' of ' + fits.date.slice(0, 10) : '';
        return `served as in commit ${fits.commit.slice(0, 7)}${date}`;
      }
      if (file.versions)
        return 'no version in this repository is what the portal serves (deployed from elsewhere, edited in the studio, or rendered by the portal from its own copy)';
      return '';
    };
    const servedWhere = (file) => {
      if (file.onPage) {
        const plural = file.count === 1 ? '' : 's';
        return `${file.count} place${plural} on this page`;
      }
      const more = file.pages.length > 2 ? ' …' : '';
      return `not on this page; seen on ${file.pages.slice(0, 2).join(', ')}${more}`;
    };
    const servedRow = (file) => {
      const title = baseName(file.rel);
      const deployed = file.state === 'deployed';
      const version = servedVersion(file, deployed, file.versions?.fits?.[0]);
      const where = servedWhere(file);
      const chip = deployed
        ? '<span class="c muted" title="The portal rendered this page from your working copy of the file">already served</span>'
        : '<span class="c warn" title="The portal rendered this page from another version of the file than your baseline holds">other version</span>';
      const line = file.places[0]?.line;
      const lineAttr = line ? ` data-line="${line}"` : '';
      const more = file.count > 6 ? `<div class="sub">${file.count - 6} more on this page.</div>` : '';
      return `<div class="row" data-rel="${esc(file.rel)}" data-label="${esc(title)}"${lineAttr}>
        ${ico(fileKind({ rel: file.rel, kind: file.kind }))}
        <button class="main" data-act="open" title="Open ${esc(title)} in the editor">
          <div class="name"><span>${hl(title)}</span>${chip}</div>
          ${pathLine(file.rel, hl(displayPath(file.rel)))}
          <div class="sub">${esc(where)}${version ? ' · ' + esc(version) : ''}</div>
          ${file.places.slice(0, 6).map(servedPlace).join('')}${more}
        </button>
        <div class="acts">${fileActs(file.rel)}</div>
      </div>`;
    };
    const servedGroup = (d) => {
      const files = (d.served?.files ?? []).filter((file) => matches(file.rel));
      if (!files.length) return '';
      // The files of this page first, the ones the portal serves differently before the ones already deployed.
      const order = (file) => (file.onPage ? 0 : 2) + (file.state === 'differs' ? 0 : 1);
      files.sort((a, b) => order(a) - order(b));
      return rgroup('served-version', 'Served in another version than the baseline', files, servedRow);
    };
    const loadingState = (title, text) =>
      `<div class="loading-state" role="status"><span class="spinner" aria-hidden="true"></span><div><strong>${esc(title)}</strong>${esc(text)}</div></div>`;
    // Loading epochs let a completed response retire a delayed progress push without
    // hiding a newer background metadata refresh that retains the previous report.
    const inspectionPending = (inspection) =>
      Boolean(
        inspection?.loading &&
        (Number.isSafeInteger(inspection.loadingId)
          ? inspection.loadingId > S.completedInspectionLoadingId
          : !S.inspect?.report),
      );

    // ---- Page requests: every request of the current document, by where it came from (lense/request-classes.mjs).
    // [class, summary words (one, many), group title]
    const REQUEST_CLASSES = [
      ['local', ['from your sources', 'from your sources'], 'From your sources'],
      ['document', ['page', 'pages'], 'Pages'],
      [
        'export',
        ['in your sources, not laid over', 'in your sources, not laid over'],
        'In your sources, not laid over',
      ],
      ['portal-data', ['portal data', 'portal data'], 'Portal data'],
      ['platform-asset', ['portal runtime', 'portal runtime'], 'Portal runtime files'],
      ['external', ['other site', 'other sites'], 'Other sites'],
      ['unidentified', ['unidentified', 'unidentified'], 'Not identified'],
    ];
    // Why a request was answered as it was, in words: the ledger's reasons are codes.
    const REQUEST_REASONS = {
      'out-of-scope': 'not laid over: Local files is set to changed vs Git',
      paused: 'not laid over: the override is paused',
      excluded: 'not laid over: excluded by your configuration',
      'passthrough-route': 'not laid over: a route passes it to the portal',
      'duplicate-url': 'not laid over: several web files have this address',
      inactive: 'not laid over: the web file is not active',
      'no-content-file': 'not laid over: the web file has no content file',
      'page-first': 'not laid over: a page has the same address',
      'outside-export': 'not laid over: the file is outside your sources',
      'read-failed': 'not laid over: the local file could not be read',
      'too-large': 'not laid over: too large',
      'not-served': 'not laid over',
      method: 'not laid over: only reads are laid over',
      bypass: 'not laid over: overrides are off (Online)',
      mirage: 'served by Mirage',
      'not-intercepted': 'loaded before Lense could lay it over',
      pending: 'waiting for an answer',
      'not-found': 'not found',
      failed: 'the request failed',
      'fetch-failed': 'the request failed',
      unmapped: 'not in your sources',
      'not-in-export': 'not in your sources',
      'not-200': 'the portal did not answer it as a page',
      'not-text': 'not a text file',
      download: 'a download',
      'not-html': 'not a page',
      'rewrite-failed': 'your sources could not be laid over it',
    };
    // What a portal request is, in words.
    const PLATFORM_WORDS = {
      'server-logic': 'server logic',
      'cloud-flow': 'cloud flow',
      'file-upload': 'file upload',
      'web-api': 'Web API',
      odata: 'OData feed',
      'auth-token': 'sign-in token',
      'ads-polls': 'ads and polls',
      'portal-service': 'portal service',
      'anti-forgery-token': 'anti-forgery token',
      'resource-manager': 'portal text resources',
      'form-dialog': 'form in a pop-up',
      'note-attachment': 'note attachment',
      'portal-documents': 'documents',
      'external-sign-in': 'external sign-in',
      'aspnet-resource': 'ASP.NET resource',
      'xrm-adx': 'portal script or icon',
      areas: 'portal area file',
      glyphicons: 'icon font',
      blockui: 'page blocking script',
      'web-resource': 'web resource',
    };
    const platformWords = (value) =>
      PLATFORM_WORDS[value] ?? (/\.[a-z0-9]+$/i.test(value ?? '') ? value : String(value ?? '').replaceAll('-', ' '));
    // Elements of the page (its accessible frames and open shadow roots too) that load a file, by address: the
    // pathname for this site, the origin for another site (the ledger keeps only the origin of those).
    const LOADERS =
      'script[src],link[href],img[src],img[srcset],source[src],source[srcset],video[src],video[poster],audio[src],iframe[src],embed[src],object[data],input[type=image][src],track[src]';
    const addressKey = (value, base = location.href) => {
      try {
        const url = new URL(String(value), base);
        if (!/^https?:$/.test(url.protocol)) return '';
        if (url.origin !== location.origin) return 'origin:' + url.origin;
        let path = url.pathname;
        try {
          path = decodeURIComponent(path);
        } catch {
          /* a malformed escape keeps the raw path */
        }
        const lowered = path.toLowerCase();
        let end = lowered.length;
        while (end > 0 && lowered[end - 1] === '/') end--;
        return 'path:' + (lowered.slice(0, end) || '/');
      } catch {
        return '';
      }
    };
    // The documents a node opens: its shadow root and, when same-origin, its frame's document.
    const queueSurfaces = (roots, node) => {
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (node.localName === 'iframe')
        try {
          if (node.contentDocument?.documentElement) roots.push(node.contentDocument);
        } catch {
          /* a frame of another site is a boundary */
        }
    };
    const loaderAddresses = (node) =>
      [
        node.getAttribute('src'),
        node.getAttribute('href'),
        node.getAttribute('data'),
        node.getAttribute('poster'),
        ...String(node.getAttribute('srcset') ?? '')
          .split(',')
          .map((part) => part.trim().split(/\s+/)[0]),
      ].filter(Boolean);
    const indexSurface = (surface, roots, index) => {
      for (const node of surface.querySelectorAll('*')) {
        if (node.closest('#paqvilo-panel,#paqvilo-xray,#paqvilo-handle')) continue;
        queueSurfaces(roots, node);
        if (!node.matches(LOADERS)) continue;
        const base = node.ownerDocument.baseURI;
        for (const value of loaderAddresses(node)) {
          const key = addressKey(value, base);
          if (key && !index.has(key)) index.set(key, node);
        }
      }
    };
    const loaderIndex = () => {
      const index = new Map();
      const roots = [document];
      for (let at = 0; at < roots.length && at < 200; at++) indexSurface(roots[at], roots, index);
      return index;
    };
    let loaders = null;
    const loaderOf = (url) => {
      loaders ??= loaderIndex();
      return loaders.get(addressKey(url)) ?? null;
    };
    /** The button that selects the element loading `url`, when the page has one. */
    const loaderButton = (url, name) =>
      url && loaderOf(url)
        ? `<button class="ib" data-act="select-loader" data-url="${esc(url)}" aria-label="${esc('Select the element that loads ' + name)}" title="Select the element that loads this file">${icon('locate')}</button>`
        : '';
    const requestFacts = (item) => {
      const reason = REQUEST_REASONS[item.reason] ?? '';
      let status = `HTTP ${item.status}`;
      if (item.status == null) status = 'no answer yet';
      else if (item.status === 'failed') status = 'failed';
      const what = item.platform ? platformWords(item.platform) : '';
      return [
        item.method && item.method !== 'GET' ? item.method : '',
        item.type && item.type !== 'other' ? item.type : '',
        what,
        status,
        reason,
      ]
        .filter(Boolean)
        .join(' · ');
    };
    const requestRow = (item) => {
      const facts = requestFacts(item);
      const count =
        item.count > 1
          ? `<span class="c act" title="This page requested it ${item.count} times">${item.count} requests</span>`
          : '';
      const name = item.rel ? shortName(item.rel) : String(item.url ?? '');
      const kind = item.rel
        ? fileKind({ url: item.url, rel: item.rel })
        : ({ document: 'page', unidentified: 'unidentified-request' }[item.class] ?? item.class);
      const body = `<div class="name"><span>${hl(name)}</span>${count}</div>${item.rel ? pathLine(item.rel, hl(displayPath(item.rel))) : ''}<div class="sub">${hl(facts)}</div>`;
      const main = item.rel
        ? `<button class="main" data-act="open" data-rel="${esc(item.rel)}" title="Open ${esc(name)} in the editor">${body}</button>`
        : `<div class="main" title="${esc(item.url ?? '')}">${body}</div>`;
      const copyButton = item.rel
        ? `<button class="ib" data-act="copy" data-rel="${esc(item.rel)}" aria-label="Copy the file path of ${esc(item.rel)}" title="Copy the file path">${icon('copy')}</button>`
        : '';
      return `<div class="row wrapt" data-request="${esc(item.class)}" data-request-rel="${esc(item.rel ?? '')}" data-url="${esc(item.url ?? '')}" data-label="${esc(name)}">${ico(kind, '', name)}${main}<div class="acts">${loaderButton(item.url, name)}${copyButton}</div></div>`;
    };
    const requestsHtml = (d) => {
      const requests = d.requests;
      if (!requests || typeof requests !== 'object' || !requests.counts) return '';
      const words = (id, one, many) => {
        if (id === 'export' && d.mirageMode) return ['served by Mirage', 'served by Mirage'];
        return [one, many];
      };
      const parts = REQUEST_CLASSES.filter(([id]) => requests.counts[id] > 0).map(([id, [one, many]]) => {
        const n = requests.counts[id];
        return `${n.toLocaleString('en-US')} ${words(id, one, many)[n === 1 ? 0 : 1]}`;
      });
      const total = Number(requests.total) || 0;
      const plural = total === 1 ? '' : 's';
      const summary = total
        ? `${total.toLocaleString('en-US')} request${plural}: ${parts.join(', ')}`
        : 'No request of this page was recorded yet.';
      const items = (requests.items ?? []).filter(
        (item) => !S.q || matches(item.url, item.rel, item.platform, item.reason, item.method, requestFacts(item)),
      );
      const listed = (requests.items ?? []).length;
      const notes = [
        requests.truncated && listed < total
          ? `Only the first ${listed.toLocaleString('en-US')} addresses are listed; the counts include every request.`
          : '',
        requests.uncounted ? `${requests.uncounted.toLocaleString('en-US')} more requests could not be recorded.` : '',
      ].filter(Boolean);
      const noteRows = notes.map((note) => `<div class="sub group-note">${esc(note)}</div>`).join('');
      let out = `<div class="group" data-group="requests"><h4 class="gh">Page requests</h4><div class="sub group-note" data-requests-summary>${esc(summary)}</div>${noteRows}</div>`;
      for (const [id, , title] of REQUEST_CLASSES) {
        const rows = items.filter((item) => item.class === id);
        const groupTitle = id === 'export' && d.mirageMode ? 'Served by Mirage' : title;
        // What needs a look is open: files of your sources that were not laid over and requests nothing names.
        out += rgroup(`requests-${id}`, groupTitle, rows, requestRow, {
          count: S.q ? rows.reduce((sum, item) => sum + (item.count ?? 1), 0) : requests.counts[id],
          collapsed: !['export', 'unidentified'].includes(id),
        });
      }
      return out;
    };

    /* NOSONAR: single-pass routine, splitting it would change shared state */ const overridesHtml = () => {
      const d = S.d;
      let out = '';
      if (d.page) {
        // The page's own files, as the file rows of every tab (X-ray lists them as "Page files" too).
        const files = d.page.sources.filter((s) => matches(s.label, s.rel));
        const pageRow = (s) =>
          `<div class="row${s.empty ? ' off' : ''}" data-rel="${esc(s.rel)}" data-label="${esc(s.label)}">${ico(kindLabel(s.kind) ? s.kind : 'page-metadata', '', s.label)}<button class="main" data-act="open" title="Open ${esc(s.label)} in the editor"><div class="name"><span>${hl(s.label)}</span>${s.empty ? '<span class="what">empty</span>' : ''}</div>${pathLine(s.rel, hl(displayPath(s.rel)))}</button><div class="acts">${fileActs(s.rel)}</div></div>`;
        // A model-driven app has one address for every page: its table or form names the page, not /main.aspx.
        const pageDir = d.page.dir ? ' &middot; ' + esc(d.page.dir) : '';
        out += d.modelDriven
          ? `<div class="card"><div class="path">${esc(d.page.title ?? d.page.name ?? '')}</div></div>`
          : `<div class="card"><div class="path">${esc(d.page.path)} <span class="dim">&nbsp;${esc(d.page.name ?? '')}${pageDir}</span></div></div>`;
        out += rgroup('page-files', 'Page files', files, pageRow);
      } else {
        out += `<div class="card"><div class="path">${esc(location.pathname)} <span class="dim">&nbsp;no web page with this address in the local sources</span></div></div>`;
      }
      if (d.online) {
        // In front of a local Mirage the environment is often named "local": "as local serves it" reads as nonsense.
        const servedBy = sourcesOnly(d) ? 'your local Mirage' : `<b>${esc(d.env)}</b>`;
        out += `<div class="banner grey"><span class="grow">Overrides are off: this is the page exactly as ${servedBy} serves it.</span><button class="btn" data-act="mode" data-v="local">Back to local</button></div>`;
      }
      if (d.pendingBaseline)
        out +=
          '<div class="banner"><span class="grow">The Git baseline changed since this page loaded.</span><button class="btn" data-act="reload">Reload</button></div>';
      const git = d.git ?? {};
      if (git.headMoved && git.baseline?.pinned) {
        out += `<div class="banner"><span class="grow">Git HEAD moved to <b>${esc(git.branch ?? 'detached')} ${esc((git.commit ?? '').slice(0, 7))}</b> after the baseline was pinned at <b>${esc((git.baseline.commit ?? '').slice(0, 7))}</b>: edited markers and template patches still compare with that commit.</span>${git.canRepin ? '<button class="btn" data-act="rebaseline" title="Compare with the current HEAD from now on, as a restart would">Pin HEAD</button>' : ''}</div>`;
      }
      out += servedBanner(d);
      if (d.pending.length) {
        out += `<div class="banner"><span class="grow"><b>${d.pending.length}</b> file${d.pending.length > 1 ? 's' : ''} changed since this page loaded: ${esc(d.pending.slice(0, 2).map(baseName).join(', '))}${d.pending.length > 2 ? ' ...' : ''}</span><button class="btn" data-act="reload">Reload</button></div>`;
      }
      const all = d.items;
      // Every row a filter lists counts under it: model-driven rows not observed on this revision, paused overrides,
      // blocks that differ and are not applied, and blocks that are the same as deployed. The counts are counted from
      // the lists themselves, so a count never names rows its list leaves out.
      const counted = [
        ...all,
        ...(d.modelDriven ? (d.unobserved ?? []) : []),
        ...(d.paused ?? []),
        ...(d.notApplied ?? []),
        ...(d.insync ?? []),
      ];
      const counts = {
        all: counted.length,
        edited: counted.filter((i) => i.edited).length,
        differs: counted.filter((i) => i.differs === true || i.isNew).length,
      };
      // Without a Git baseline nothing is Edited and "changed vs Git" would override nothing: neither is offered.
      const noBaseline = d.git?.baseline?.available === false;
      const unavailableFilter = d.capabilities?.comparison === false || (noBaseline && S.ui.filter === 'edited');
      const filter = unavailableFilter || counts[S.ui.filter] == null || !counts.all ? 'all' : S.ui.filter;
      const scopeButton = ([s, label, title]) => {
        const unavailable = s === 'changed' && noBaseline && d.scope !== 'changed';
        return `<button class="${d.scope === s ? 'on' : ''}" data-act="scope" data-v="${s}" aria-pressed="${d.scope === s}" title="${unavailable ? 'Needs a Git baseline: Issues says why there is none' : title}"${unavailable ? ' disabled' : ''}>${label}</button>`;
      };
      const scopeSwitch =
        d.mirageMode || d.capabilities?.scope === false
          ? ''
          : `<span class="scope"><span class="lbl2">Local files</span><span class="seg" role="group" aria-label="Local files that override the site">${[
              ['all', 'all', 'Every local file overrides the site. Reloads the page.'],
              [
                'changed',
                'changed vs Git',
                'Only files that differ from the Git baseline override the site. Reloads the page.',
              ],
            ]
              .map(scopeButton)
              .join('')}</span></span>`;
      // With nothing to filter, the filters and the scope switch are noise above the empty state; a scope that hides
      // every file stays switchable.
      if (counts.all || d.scope === 'changed')
        S.subtools = `<div class="filters">
        ${[
          ['all', 'All', 'Every file of this page that comes from your local sources'],
          ['edited', 'Edited', 'Files that differ from the Git baseline: your changes'],
          ['differs', servedWords().filter, servedWords().filterTitle],
        ]
          // A filter that would show nothing is left out, unless it is the one chosen.
          .filter(
            ([id]) =>
              id === 'all' ||
              (d.capabilities?.comparison !== false &&
                (counts[id] > 0 || filter === id) &&
                !(id === 'edited' && noBaseline)),
          )
          .map(
            ([id, label, title]) =>
              `<button class="f${filter === id ? ' on' : ''}" data-act="filter" data-v="${id}" aria-pressed="${filter === id}" title="${title}">${esc(label)} <b>${counts[id]}</b></button>`,
          )
          .join('')}
        <span class="grow"></span>${scopeSwitch}
      </div>`;
      const inFilter = (i) => {
        if (filter === 'edited') return i.edited;
        if (filter === 'differs') return i.differs === true || i.isNew;
        return true;
      };
      const include = (item) => inFilter(item) && matches(item.rel, item.url ?? '', item.title ?? '');
      const shown = all.filter(include);
      let lists = '';
      for (const [id, title] of GROUPS)
        lists += rgroup(
          id,
          title,
          shown.filter((item) => item.group === id),
          itemRow,
        );
      lists += rgroup('paused', 'Paused overrides', (d.paused ?? []).filter(include), itemRow);
      if (d.modelDriven)
        lists += rgroup('unobserved', 'Not loaded by this page', (d.unobserved ?? []).filter(include), itemRow);
      lists += servedGroup(d);
      // Blocks of the page that differ from your local file but are not laid over: why is on each row.
      lists += rgroup('not-applied', servedWords().notApplied, (d.notApplied ?? []).filter(include), itemRow);
      lists += rgroup('insync', servedWords().group, (d.insync ?? []).filter(include), itemRow);
      // Paused overrides of other pages are not this page's rows: they are only counted.
      const pausedWords = d.pausedElsewhere === 1 ? '1 more override is' : d.pausedElsewhere + ' more overrides are';
      const elsewhere =
        d.pausedElsewhere > 0 && !S.q ? `<div class="sub group-note">${pausedWords} paused on other pages.</div>` : '';
      const requests = elsewhere + requestsHtml(d);
      if (!lists) {
        if (S.q || filter !== 'all') {
          const hint =
            filter === 'all'
              ? 'Clear the search to see all overrides.'
              : 'Choose All and clear the search to see all overrides.';
          out += emptyState('No matching overrides', hint);
        } else if (!d.online) {
          let hint = 'No web file, script, template or snippet of the local sources was found in this page.';
          if (d.scope === 'changed')
            hint =
              'Scope is <i>changed vs Git</i>: only files that differ from the Git baseline override the site. Edit a file and save.';
          else if (d.modelDriven)
            hint =
              'No web resource or code component (PCF) of your Solution sources was loaded by this page. Open Inspect for its table, form and views.';
          out += d.mirageMode
            ? emptyState(
                'Mirage renders this page from your sources',
                'Open Inspect to see this page’s templates, tables, permissions and sources, or Tweaks to change the persona.',
              )
            : emptyState('Nothing on this page comes from local sources', hint);
        }
      }
      return out + lists + requests;
    };

    // ---- Mirage: Inspect and Tweaks
    const FORM_MODE = { 100000000: 'insert', 100000001: 'edit', 100000002: 'read only' };
    const PERMISSION_CHIPS = ['read', 'create', 'update', 'delete'];
    const isGuid = (value) => /^\{?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\}?$/i.test(String(value ?? ''));
    // "Language page JavaScript" is page JavaScript: the kind is the end of the source's name.
    const pageSourceKind = (name, kind = '') =>
      [
        [/form$/i, 'form', kind],
        [/^view$/i, 'view', kind],
        [/^table/i, 'table', kind],
      ].find(([pattern, , text]) => pattern.test(text))?.[1] ??
      [
        [/copy$/i, 'page-copy'],
        [/javascript$/i, 'page-js'],
        [/css$/i, 'page-css'],
        [/summary$/i, 'page-summary'],
      ].find(([pattern]) => pattern.test(name ?? ''))?.[1] ??
      'page-metadata';
    // Why the current persona may or may not read the page, in words (Mirage reports a code and a reason).
    const ACCESS_WORDS = {
      'public-or-role': 'No page access rule restricts this page',
      'grant-change': 'A Grant Change rule gives this persona access',
      'service-page': 'A system page (access denied, page not found): always readable',
      'external-url': 'Links to an external address',
      PAGE_ACCESS_DENIED: 'A Restrict Read rule applies and none of its web roles is this persona’s',
      PAGE_RULE_UNRESOLVED: 'A page access rule names no web role, or one that is not in your sources',
      PAGE_UNPUBLISHED: 'The page is in a publishing state that is not visible',
      LANGUAGE_UNPUBLISHED: 'The page’s language is not published',
      WEB_FILE_NOT_RELEASED: 'The web file is outside its release and expiration dates',
      PAGE_IDENTITY_UNRESOLVED: 'The page is not in your sources',
      PAGE_HIERARCHY_UNRESOLVED: 'A parent page is not in your sources',
    };
    const accessWords = (access) =>
      ACCESS_WORDS[access.reason] ??
      ACCESS_WORDS[access.code] ??
      access.diagnostics?.find((item) => item?.code === access.code)?.message ??
      (access.allowed === false ? 'Denied by the local access rules' : '');
    const RUNTIME_LIMIT = 80;
    /** A panel group: collapsible (with a default), filtered, and capped until "Show all". */
    const rgroup = (id, title, items, toRow = (row) => row, { count, collapsed = false, note = '' } = {}) => {
      if (!items.length && !note) return '';
      S.defaults[id] = collapsed;
      const closed = S.q ? S.searchCollapsed[id] : (S.ui.collapsed[id] ?? collapsed);
      const capped = !closed && items.length > RUNTIME_LIMIT && !S.more[id];
      // Rows are built only for open groups, and only up to the cap.
      let shown = [];
      if (!closed) shown = (capped ? items.slice(0, RUNTIME_LIMIT) : items).map(toRow);
      const moreButton = capped
        ? `<button class="morebtn" data-act="more" data-id="${id}">Show all ${items.length}</button>`
        : '';
      const noteLine = note && !closed ? `<div class="sub group-note">${esc(note)}</div>` : '';
      return `<div class="group" data-group="${id}"><button class="gh${closed ? '' : ' openg'}" data-act="fold" data-id="${id}" aria-expanded="${!closed}">${icon('right')}<span>${esc(title)}</span><span class="n dimn">${count ?? items.length}</span><span class="line"></span></button>${shown.join('')}${moreButton}${noteLine}</div>`;
    };
    /** One reported item; rows with a reference open their local source (at `find` when given). */
    const rrow = (
      item,
      {
        kind,
        title,
        what = '',
        sub = '',
        subTitle = '',
        chips = '',
        acts = '',
        depth = 0,
        find = '',
        wrap = false,
        tone = '',
      },
    ) => {
      const ref = item?.ref ?? '';
      // Enhanced components keep each field as a JSON key inside powerpagecomponent.xml.
      const findText =
        find ||
        (/powerpagecomponent\.xml$/i.test(ref) && /^[a-z_]+$/i.test(item?.fieldPath ?? '')
          ? `"${item.fieldPath}":`
          : '');
      // A sub line that is only the file path keeps the file name visible.
      let subLine = sub ? `<div class="sub"${attr('title', subTitle, sub)}>${hl(displayPath(sub))}</div>` : '';
      if (sub && sub === ref && !wrap) subLine = pathLine(sub, hl(displayPath(sub)));
      const whatTag = what ? `<span class="what">${hl(what)}</span>` : '';
      const body = `<div class="name"><span>${hl(title)}</span>${whatTag}${chips}</div>${subLine}`;
      const depthClass = depth ? ` d${Math.min(depth, 6)}` : '';
      const mainHtml = ref
        ? `<button class="main" data-act="open" title="Open ${esc(title)} in the editor">${body}</button>`
        : `<div class="main">${body}</div>`;
      return `<div class="row${wrap ? ' wrapt' : ''}${depthClass}" data-rel="${esc(ref)}" data-path="${esc(item?.path ?? '')}" data-find="${esc(findText)}" data-label="${esc(title)}">
        ${ico(kind, tone, title)}
        ${mainHtml}
        <div class="acts">${acts}${ref ? fileActs(ref) : ''}</div>
      </div>`;
    };
    const simButton = (hash, title) =>
      S.d.mirageMode
        ? `<button class="ib" data-act="sim" data-hash="${esc(hash)}" title="${esc(title)}">${icon('sim')}</button>`
        : '';
    const pageRecordId = () => {
      try {
        return new URLSearchParams(location.search).get('id');
      } catch {
        return null;
      }
    };
    const recordsHash = (entity) => {
      const recordId = pageRecordId();
      const idQuery = recordId ? `&id=${encodeURIComponent(recordId)}` : '';
      return `records?entity=${encodeURIComponent(entity)}${idQuery}`;
    };
    const count = (n, one, many = one + 's') =>
      `${Number(n ?? 0).toLocaleString('en-US')} ${Number(n) === 1 ? one : many}`;
    // What Inspect did not read of this page or of your sources: a list is complete only when nothing was cut.
    const inspectionLimitsHtml = (report) => {
      const limits = report.elementSourceLimits ?? {};
      const read = report.inputLimits ?? {};
      const names = (refs, max = 3) => {
        const list = (refs ?? []).map((ref) => baseName(ref)).filter(Boolean);
        if (!list.length) return '';
        const more = list.length > max ? ' ...' : '';
        return `: ${list.slice(0, max).join(', ')}${more}`;
      };
      const lines = [
        (report.modelDriven?.limits?.truncated || report.modelDriven?.catalogue?.limits?.truncated) &&
          'The Solution catalogue is incomplete. Some files and form details may be missing.',
        read.renderedReadFailed && 'The page itself could not be read: only your sources were inspected.',
        limits.renderedTruncated &&
          'Only part of the page was read: it has more elements or controls than Inspect reads.',
        read.assetsTruncated && 'Only the first 300 files the page loads were read.',
        read.inaccessibleFrames > 0 &&
          `${count(read.inaccessibleFrames, 'frame')} could not be read: the browser keeps cross-origin and sandboxed frames closed to the page (open a frame in its own tab to inspect it).`,
        read.webFilesTruncated && 'Only the first 100 scripts and stylesheets of your web files were searched.',
        read.roundsTruncated && 'Web files that other web files load were followed eight levels deep, not further.',
        limits.candidateTruncated &&
          `Only the first ${Number(limits.renderedCandidates ?? 1200).toLocaleString('en-US')} markup matches were compared.`,
        limits.markupOmittedSourceCount > 0 &&
          `${count(limits.markupOmittedSourceCount, 'source file')} too large to search ${limits.markupOmittedSourceCount === 1 ? 'was' : 'were'} skipped${names(limits.markupOmittedSources)}.`,
        limits.scriptTruncated &&
          `Some scripts name more elements than are read (${limits.scriptHintsPerSource ?? 120} per file)${names(limits.scriptTruncatedSources)}.`,
      ].filter(Boolean);
      if (!lines.length) return '';
      return `<div class="banner" data-inspection-limits role="note"><span class="grow"><b>Not everything was read.</b> ${lines.map(esc).join(' ')}</span></div>`;
    };
    // How much of the page is identified, asked of X-ray on request: it reads every element, so it never runs by
    // itself.
    const runCoverage = () => {
      const xray = document.getElementById('paqvilo-xray')?.__px;
      if (S.coverage?.running) return;
      const inspection = S.inspect;
      if (!xray?.coverage) {
        S.coverage = { inspection, error: 'X-ray is not available on this page.' };
        render();
        return;
      }
      S.coverage = { inspection, running: true };
      render();
      let done = false;
      const go = () => {
        if (done || lifetime.signal.aborted || inspection !== S.inspect) return;
        done = true;
        try {
          S.coverage = { inspection, result: xray.coverage(), at: Date.now() };
        } catch (error) {
          S.coverage = {
            inspection,
            error: 'The check could not finish: ' + String(error?.message ?? error).split('\n')[0],
          };
        }
        render();
      };
      // The progress line is drawn before the check takes the page's main thread.
      requestAnimationFrame(() => setTimeout(go));
      setTimeout(go, 250);
    };
    const COVERAGE_STATE = {
      none: ['not identified', 'muted'],
      likely: ['likely', 'warn'],
      conflict: ['conflict', 'bad'],
      // X-ray could not read the element (its answer failed): said as that, never as "not identified".
      failed: ['could not be read', 'bad'],
    };
    const coverageSampleRow = (sample, index) => {
      const [state, tone] = COVERAGE_STATE[sample.state] ?? COVERAGE_STATE.none;
      const where = [sample.path, sample.frame ? 'in a frame' : ''].filter(Boolean).join(' · ');
      const label = `Select ${sample.tag} element ${index + 1} in X-ray`;
      return `<div class="row wrapt" data-coverage-sample="${index}">${ico('element', '', sample.tag)}<div class="main"><div class="name"><span>${esc(sample.tag)}</span><span class="c ${tone}">${esc(state)}</span></div><div class="sub">${esc(where)}</div></div><div class="acts"><button class="ib" data-act="coverage-select" data-index="${index}" aria-label="${esc(label)}" title="Select this element in X-ray">${icon('locate')}</button></div></div>`;
    };
    // The summary line and the sample rows of a finished identification check.
    const coverageResultHtml = (r) => {
      const k = r.counts ?? {};
      const extra = [
        k.likely ? `${Number(k.likely).toLocaleString('en-US')} likely` : '',
        k.conflict ? `${Number(k.conflict).toLocaleString('en-US')} in conflict` : '',
        k.failed ? `${Number(k.failed).toLocaleString('en-US')} could not be read` : '',
      ].filter(Boolean);
      const extraText = extra.length ? ', ' + extra.join(', ') : '';
      const summary = `${count(r.total, 'element')}: ${Number(k.direct ?? 0).toLocaleString('en-US')} identified, ${Number(k.contained ?? 0).toLocaleString('en-US')} inside an identified element, ${Number(k.none ?? 0).toLocaleString('en-US')} not identified${extraText}`;
      const line = `<span data-coverage-summary>${esc(summary)}</span>`;
      const notes = [
        r.truncated ? `Only the first ${count(r.total, 'element')} were checked.` : '',
        r.report ? '' : 'X-ray has not read this page’s inspection yet: check again once Inspect has loaded.',
      ].filter(Boolean);
      const samples = r.unidentified ?? [];
      const open = (k.none ?? 0) + (k.likely ?? 0) + (k.conflict ?? 0) + (k.failed ?? 0);
      if (samples.length && samples.length < open)
        notes.push(`Showing the first ${samples.length} of ${count(open, 'element')} without a definite match.`);
      const body =
        notes.map((note) => `<div class="sub group-note">${esc(note)}</div>`).join('') +
        samples.map(coverageSampleRow).join('');
      return { line, body };
    };
    const identificationHtml = () => {
      // A refresh can replace the inspection without changing its version. Samples belong to one report only.
      if (S.coverage?.inspection !== S.inspect) S.coverage = null;
      const c = S.coverage;
      const button = `<button class="btn sec" data-act="coverage-run" title="Check up to 20,000 elements, including accessible frames and open shadow roots. On a large page this takes a moment."${c?.running ? ' disabled aria-busy="true"' : ''}>${c?.result ? 'Check again' : 'Check identification'}</button>`;
      let line;
      let body = '';
      if (c?.running)
        line = '<span class="spinner" aria-hidden="true"></span><span>Checking elements on this page…</span>';
      else if (c?.error) line = `<span class="dim">${esc(c.error)}</span>`;
      else if (c?.result) {
        const shown = coverageResultHtml(c.result);
        line = shown.line + `<span class="dim">Checked at ${esc(clock(c.at))}</span>`;
        body = shown.body;
      } else {
        const elements = document.getElementsByTagName('*').length;
        const intro = `Checks every element of this page (about ${count(elements, 'element')}), up to 20,000 including accessible frames and open shadow roots.`;
        line = `<span class="dim">${esc(intro)}</span>`;
      }
      return `<div class="card" data-identification><div class="srcs"><span class="lbl2">Identification</span><span class="cov" role="status" aria-live="polite">${line}</span>${button}</div>${body}</div>`;
    };
    /* NOSONAR: single-pass routine, splitting it would change shared state */ const runtimeHtml = () => {
      const runtime = S.d.inspection ?? S.d.mirage;
      if (!runtime || (inspectionPending(runtime) && !(S.inspect?.report && S.inspect.version >= runtime.version)))
        return loadingState(
          'Reading local sources…',
          runtime?.phase ?? 'Finding the page for this address in your sources.',
        );
      if (!runtime?.active)
        return emptyState(
          'Source inspection unavailable',
          esc(runtime?.error ?? 'Your local sources could not be read.'),
        );
      const live = ['live-sources', 'model-driven'].includes(runtime.mode);
      // The runtime itself is on the Mirage tab: Inspect starts with the inspection.
      let out = '';
      if (inspectionPending(runtime) && S.inspect?.report)
        out += loadingState('Updating source inspection…', runtime.phase ?? '');
      if (!S.inspect || S.inspect.version < runtime.version)
        return (
          out + loadingState('Inspecting this page…', 'Matching templates, fields and controls to their local sources.')
        );
      if (S.inspect.error && !S.inspect.report)
        return (
          out +
          emptyState('Inspection failed', esc(S.inspect.error)) +
          '<button class="btn" data-act="inspect-refresh">Retry inspection</button>'
        );
      const report = S.inspect.report;
      if (!report)
        return (
          out +
          emptyState('Inspection failed', esc(runtime.error ?? 'No result for this page. Click Refresh inspection.')) +
          '<button class="btn" data-act="inspect-refresh">Refresh inspection</button>'
        );
      // The tools come first; what this page is follows them, as on a portal page.
      const head = out;
      out = '';
      if (report.modelDriven) {
        const c = report.modelDriven,
          catalogue = c.catalogue ?? {};
        // Names, not IDs: the IDs stay in the tooltip.
        const app = (catalogue.apps ?? []).find((item) => c.appId && [item.id, item.appId, item.key].includes(c.appId));
        const form = (catalogue.forms ?? []).find((item) => c.formId && [item.id, item.formId].includes(c.formId));
        const table = (catalogue.tables ?? []).find((item) => item.logicalName === c.entity || item.name === c.entity);
        const appName = c.appName ?? app?.name ?? app?.label ?? app?.uniqueName;
        const formName = c.formName ?? form?.name;
        const formType = typeof c.formType === 'string' ? c.formType : (form?.formType ?? form?.type);
        const view = (report.views ?? []).find((item) => item.evidence === 'rendered-view-id');
        const unknownForm = !formName && (c.formId || c.pageType === 'entityrecord');
        // Only names: an app or form without one in your sources is left out (its ID is in the tooltip).
        const facts = [
          appName && `App: ${appName}`,
          formName && 'Form: ' + formName + (formType ? ' (' + formType + ')' : ''),
          unknownForm && 'The open form could not be identified. Listed forms are candidates.',
          c.pageType === 'entitylist' &&
            (view?.name ? 'View: ' + view.name : 'The current view could not be identified.'),
        ].filter(Boolean);
        const ids = [c.appId && 'App ID ' + c.appId, c.formId && 'Form ID ' + c.formId].filter(Boolean).join(' · ');
        const tableLabel = c.entityLabel ?? table?.label ?? table?.displayName;
        const logical =
          tableLabel && tableLabel !== c.entity && c.entity ? ' <span class="dim">' + esc(c.entity) + '</span>' : '';
        const factLine = facts.length
          ? '<div class="sub"' + attr('title', ids) + '>' + esc(facts.join(' · ')) + '</div>'
          : '';
        out += `<div class="card"><div class="path">${esc(tableLabel ?? c.entity ?? 'App context')}${logical}</div>${factLine}</div>`;
      }
      const sections = [
        ['all', 'All', 'Show every group'],
        report.modelDriven
          ? ['source', 'Solution sources', 'The form, view and table files this app page comes from']
          : ['source', 'Page & templates', 'The page, its template chain and related metadata'],
        report.modelDriven
          ? ['components', 'Forms & controls', 'Forms, events, views, fields, grids and code components']
          : [
              'components',
              'Forms & controls',
              'Forms, views, fields, lookups, grids, code components and server logic',
            ],
        report.modelDriven
          ? ['data', 'Tables', 'Table definitions in your Solution sources']
          : ['data', 'Tables & access', 'Tables, permissions, web roles, page access rules and Web API references'],
        report.modelDriven
          ? ['assets', 'Resources', 'Web resources of your Solutions']
          : ['assets', 'Files & snippets', 'Web files, content snippets and site settings'],
        ['unresolved', 'Unresolved', 'Missing or ambiguous references and source diagnostics'],
      ];
      const sectionButtons = sections
        .map(
          ([id, label, title]) =>
            `<button class="f${S.inspectSection === id ? ' on' : ''}" data-act="inspect-section" data-v="${id}" aria-pressed="${S.inspectSection === id}" title="${title}">${label}</button>`,
        )
        .join('');
      // The section chips sit under the search box, above the selection: the selection never moves them.
      S.subtools = `<div class="inspect-nav" role="group" aria-label="Inspection sections">${sectionButtons}</div>`;
      if (S.pickingElement)
        out +=
          '<div class="card"><div class="path">Select an element on the page</div><div class="sub">Click a control or content block. Its action is paused for this click. Press Escape to cancel.</div></div>';
      const page = report.page;
      if (page) {
        const access = page.access ?? {};
        const matched = access.rules?.some((rule) => rule.right === 2 && rule.matches);
        const why =
          matched && access.reason === 'public-or-role'
            ? 'This persona matches the applicable read restrictions'
            : accessWords(access);
        let verdict = '';
        if (access.allowed === true) verdict = '<span class="c ok">allowed</span>';
        else if (access.allowed === false) verdict = '<span class="c bad">denied</span>';
        const pageName = page.pageName ?? page.name ?? location.pathname;
        // A live portal cannot say whether the persona may read the page: it says what it does not know instead.
        const whyLine = why ? '<span class="dim">' + esc(why) + '</span>' : '';
        const accessLine = live
          ? '<div class="sub">' +
            esc(report.evidence?.identity ?? 'Live web-role membership and record access are not known here.') +
            '</div>'
          : `<div class="srcs"><span class="lbl2">Current persona</span>${verdict}${whyLine}</div>`;
        const hiddenState = page.publishingState?.visible === false ? ' (not visible)' : '';
        const publishing = page.publishingState?.name
          ? page.publishingState.name + hiddenState
          : 'Publishing state not set';
        const facts = [
          `Template: ${page.pageTemplateName ?? 'none'}`,
          page.parent && `Parent: ${page.parent.name ?? page.parent.url}`,
          publishing,
        ].filter(Boolean);
        out += `<div class="card"><div class="path">${esc(pageName)} <span class="dim">${esc(page.url ?? '')}</span></div>
          <div class="sub">${esc(facts.join(' · '))}</div>
          ${accessLine}</div>`;
      } else if (!report.modelDriven)
        out += `<div class="card"><div class="path">${esc(location.pathname)} <span class="dim">&nbsp;no web page in your sources has this address</span></div></div>`;
      out += inspectionLimitsHtml(report) + identificationHtml();
      const keep = (...texts) => matches(...texts.map((text) => String(text ?? '')));
      const groups = [];
      // Skip row markup, loader lookups and highlighting outside the selected section.
      const inspectGroup = (section, ...args) =>
        S.inspectSection === 'all' || S.inspectSection === section ? rgroup(...args) : '';
      // Names, never IDs: a record the report names by ID is looked up among the records it lists.
      const plainId = (value) =>
        String(value ?? '')
          .replace(/[{}]/g, '')
          .toLowerCase();
      const named = [
        ...(report.webTemplates ?? []),
        ...(report.templateChain ?? []),
        ...(report.forms ?? []),
        ...(report.views ?? []),
        ...(report.components ?? []).map((item) => ({ ...item, id: item.recordId ?? item.id })),
        ...(report.permissionRules ?? []),
      ].filter((item) => item?.id && item.name);
      const nameOf = (id) => named.find((item) => plainId(item.id) === plainId(id))?.name ?? null;
      const OWNER_ROOT = {
        page: 'in this page',
        'website-header': 'in the website header',
        'website-footer': 'in the website footer',
        'page-shell': 'in the page shell',
      };
      const ownerName = (owner) => {
        if (!owner) return '';
        if (OWNER_ROOT[owner]) return OWNER_ROOT[owner];
        const at = String(owner).indexOf(':');
        const [kind, key] = at < 0 ? [owner, ''] : [owner.slice(0, at), owner.slice(at + 1)];
        const kindName = ((kindLabel(kind) ?? [kind, kind.replaceAll('-', ' ')])[1] ?? '').toLowerCase();
        const name = isGuid(key) ? nameOf(key) : key;
        return name ? `in ${kindName} ${name}` : `in a ${kindName}`;
      };
      const ruleSub = (rule) => {
        const named = (rule.roles ?? []).filter((role) => role.name).map((role) => role.name);
        const unknown = (rule.roles ?? []).length - named.length;
        const roles =
          [...named, ...(unknown ? [`${unknown} role${unknown > 1 ? 's' : ''} not in your sources`] : [])].join(', ') ||
          'no roles';
        const inherited = rule.inherited
          ? ` · inherited from ${rule.page?.name ?? rule.page?.url ?? 'an ancestor'}`
          : '';
        return [rule.page?.url, rule.rightLabel, rule.scopeLabel, roles].filter(Boolean).join(' · ') + inherited;
      };
      // How a template joined the chain; Mirage names one way by a code.
      const VIA = { 'page-template': 'the page template renders it' };
      const chainSub = (row) => {
        if (row.kind === 'root') return 'renders the templates below';
        return [
          row.via && row.kind === 'web-template' ? (VIA[row.via] ?? row.via) : '',
          row.repeated ? 'included again' : '',
          row.ref,
        ]
          .filter(Boolean)
          .join(' · ');
      };
      const sourceRows = (report.pageSources ?? []).filter((item) => keep(item.name, item.ref));
      groups.push(
        inspectGroup(
          'source',
          'runtime-page-sources',
          report.modelDriven ? 'Solution source files' : 'Page source files',
          sourceRows,
          (item) =>
            rrow(item, {
              kind: pageSourceKind(item.name, item.kind),
              title: item.name,
              sub: item.ref ?? item.fieldPath ?? '',
            }),
        ),
      );
      const rules = (page?.access?.rules ?? []).filter((rule) =>
        keep(rule.name, rule.rightLabel, rule.page?.url, ...(rule.roles ?? []).map((role) => role.name ?? role.id)),
      );
      groups.push(
        inspectGroup('data', 'runtime-access', 'Page access rules', rules, (rule) =>
          rrow(rule, {
            kind: rule.right === 1 ? 'access-grant' : 'access-rule',
            title: isGuid(rule.name) ? 'Unnamed access rule' : rule.name,
            sub: ruleSub(rule),
            chips: `${rule.matches ? '<span class="c ok">current persona</span>' : ''}${rule.overridden ? '<span class="c info">local override</span>' : ''}`,
            find: rule.id,
            wrap: true,
            acts: simButton(
              `portal?kind=access-rules&name=${encodeURIComponent(rule.id)}`,
              'Edit this rule in Mirage admin',
            ),
          }),
        ),
      );
      const chain = (report.templateChain ?? []).filter((row) => keep(row.name, row.kind, row.via, row.ref));
      groups.push(
        inspectGroup('source', 'runtime-chain', 'Template chain', chain, (row) =>
          rrow(row, {
            kind: row.kind === 'root' ? 'page' : row.kind,
            title: row.name,
            sub: chainSub(row),
            depth: row.depth,
          }),
        ),
      );
      const tables = (report.tables ?? []).filter((table) =>
        keep(table.logicalName, table.displayName, table.entitySet, table.ref),
      );
      groups.push(
        inspectGroup('data', 'runtime-tables', 'Tables', tables, (table) => {
          const operations = table.permissions?.operations ?? {};
          const chips = PERMISSION_CHIPS.map((op) => {
            const result = operations[op];
            if (!result) return '';
            let tone = 'ok',
              label = op;
            if (!result.allowed) [tone, label] = ['bad', `no ${op}`];
            else if (result.scoped) [tone, label] = ['warn', `${op}, scoped`];
            return `<span class="c ${tone}"${attr('title', result.reason)}>${label}</span>`;
          }).join('');
          // One reason for several operations is said once: "No grant for Anonymous Users: read, create".
          const byReason = new Map();
          for (const op of PERMISSION_CHIPS)
            if (operations[op]?.reason)
              byReason.set(operations[op].reason, [...(byReason.get(operations[op].reason) ?? []), op]);
          const reasons = [...byReason]
            .map(([reason, ops]) => `${withoutFullStop(reason)}: ${ops.join(', ')}`)
            .join(' · ');
          const layers =
            (table.sourceRefs ?? []).length > 1
              ? (table.sourceRefs ?? [])
                  .map(
                    (layer, index) =>
                      `<button class="ib text" data-act="open" data-rel="${esc(layer.ref)}" title="Open layer ${index + 1} of this table: ${esc(layer.ref)}">Layer ${index + 1}</button>`,
                  )
                  .join('')
              : '';
          const inferred = table.entitySetInferred ? ' (inferred)' : '';
          const entitySetText = table.entitySet ? `entity set ${table.entitySet}${inferred}` : 'entity set unknown';
          let fieldCount =
            table.fieldCount == null ? 'column count unknown' : count(table.fieldCount, 'column') + ' in your sources';
          if (table.metadataState === 'not-requested') fieldCount = 'table definition not loaded';
          if (table.metadataState === 'not-in-solution-sources') fieldCount = 'table definition unavailable';
          const accessNote = !live && table.permissions?.mode === 'permissive' ? ' · permissions not enforced' : '';
          const reasonNote = reasons ? ` · ${reasons}` : '';
          return rrow(table, {
            kind: 'table',
            title: table.displayName || table.logicalName,
            what: table.displayName ? table.logicalName : '',
            sub: `${entitySetText} · ${fieldCount}${accessNote}${reasonNote}`,
            chips,
            wrap: true,
            acts:
              layers + simButton(recordsHash(table.logicalName), `Open ${table.logicalName} records in Mirage admin`),
          });
        }),
      );
      const grants = (report.permissionRules ?? []).filter((rule) =>
        keep(rule.name, rule.entity, rule.scope, ...(rule.roles ?? [])),
      );
      const permissionSub = (rule) => {
        const operations = (rule.operations ?? []).join(', ') || 'no operations';
        const roles = (rule.roles ?? []).join(', ') || 'none';
        const relationship = rule.relationshipName ? ` · relationship ${rule.relationshipName}` : '';
        const parentName = (report.permissionRules ?? []).find((item) => item.id === rule.parentPermissionId)?.name;
        let parent = '';
        if (rule.parentPermissionId) parent = ` · parent ${parentName ?? 'permission not in your sources'}`;
        return `${rule.entity} · ${rule.scope} · ${operations} · roles ${roles}${relationship}${parent}`;
      };
      groups.push(
        inspectGroup('data', 'runtime-permissions', 'Table permissions and web roles', grants, (rule) =>
          rrow(rule, {
            kind: 'table-permission',
            title: rule.name,
            sub: permissionSub(rule),
            wrap: true,
          }),
        ),
      );
      const roles = (report.webRoles ?? []).filter((role) => keep(role.name, role.ref, ...(role.usedBy ?? [])));
      groups.push(
        inspectGroup(
          'data',
          'runtime-roles',
          'Web role definitions',
          roles,
          (role) => {
            const owners = (role.usedBy ?? []).filter((name) => !isGuid(name));
            let status = '';
            if (!role.resolved) status = '<span class="c warn">not found</span>';
            else if (role.active === false) status = '<span class="c warn">inactive</span>';
            return rrow(role, {
              kind: 'web-role',
              title: role.name || 'Unnamed web role',
              chips: status,
              sub: owners.length ? 'Used by ' + owners.join(', ') : '',
              find: role.id,
              wrap: true,
            });
          },
          { collapsed: roles.length > 25 },
        ),
      );
      const formSub = (form) => {
        let kind = 'basic form';
        if (form.kind === 'advanced-form') kind = 'advanced form';
        else if (form.kind === 'model-driven-form') kind = `${form.formType ?? 'main'} form`;
        const mode = FORM_MODE[form.mode] ? ` · ${FORM_MODE[form.mode]}` : '';
        const formName = form.formName && form.formName !== form.name ? ` · form ${form.formName}` : '';
        let evidence = '';
        if (form.evidenceLabel) evidence = ' · ' + form.evidenceLabel;
        else if (form.evidence === 'rendered-component-id') evidence = ' · open on this page';
        else if (form.evidence === 'configured-modal-form') evidence = ' · opens as a pop-up';
        return `${kind}${mode} · table ${form.entity ?? 'unknown'}${formName}${evidence}`;
      };
      const stepSub = (step) => {
        const mode = FORM_MODE[step.mode] ? ` · ${FORM_MODE[step.mode]}` : '';
        const formName = step.formName ? ` · form ${step.formName}` : '';
        return `${step.entity ?? 'no table'}${mode}${formName}`;
      };
      const forms = (report.forms ?? []).filter((form) =>
        keep(form.name, form.entity, form.formName, form.kind, ...(form.steps ?? []).map((step) => step.name)),
      );
      groups.push(
        inspectGroup('components', 'runtime-forms', 'Forms', forms, (form) =>
          [
            rrow(form, {
              kind: form.kind === 'model-driven-form' || form.kind === 'advanced-form' ? form.kind : 'basic-form',
              title: form.name,
              sub: formSub(form),
              wrap: true,
              acts: form.entity
                ? simButton(recordsHash(form.entity), `Open ${form.entity} records in Mirage admin`)
                : '',
            }),
            ...(report.components ?? [])
              .filter(
                (component) =>
                  component.recordId === form.id && component.kind === 'basic-form' && component.ref !== form.ref,
              )
              .map((component) =>
                rrow(component, {
                  kind: 'basic-form-js',
                  title: 'Form JavaScript',
                  sub: component.ref ?? 'Custom JavaScript',
                  depth: 1,
                }),
              ),
            ...(form.formXml?.ref
              ? [
                  rrow(form.formXml, {
                    kind: 'formxml',
                    title: form.formXml.name ?? 'Form XML',
                    sub: form.formXml.ref,
                    depth: 1,
                  }),
                ]
              : []),
            ...(form.steps ?? []).flatMap((step) => [
              rrow(step, {
                kind: 'advanced-form-step',
                title: step.name ?? 'Unnamed step',
                sub: stepSub(step),
                depth: 1,
              }),
              ...(step.formXml?.ref
                ? [
                    rrow(step.formXml, {
                      kind: 'formxml',
                      title: step.formXml.name ?? 'Form XML',
                      sub: step.formXml.ref,
                      depth: 2,
                    }),
                  ]
                : []),
            ]),
          ].join(''),
        ),
      );
      // Model-driven exports describe registrations. They do not establish which handlers ran.
      const handlerText = (handler) => {
        const name = handler.functionName || 'Unnamed handler';
        return [name + (handler.enabled === false ? ' (disabled)' : ''), handler.library].filter(Boolean).join(' · ');
      };
      const events = (report.components ?? []).filter(
        (event) =>
          event.kind === 'form-event' &&
          keep(event.name, event.owner, event.entity, event.ref, ...(event.handlers ?? []).map(handlerText)),
      );
      groups.push(
        inspectGroup('components', 'runtime-events', 'Configured form events', events, (event) =>
          rrow(event, {
            kind: 'script',
            title: event.name || 'Unnamed event',
            sub: [event.owner, ...(event.handlers?.length ? event.handlers.map(handlerText) : ['No handlers listed'])]
              .filter(Boolean)
              .join(' · '),
            wrap: true,
          }),
        ),
      );
      const viewSub = (view) => {
        const columnNames = (view.fields ?? []).map((field) => field.name).join(', ');
        const usedBy = view.usedBy?.length ? ` · used by ${[...new Set(view.usedBy)].join(', ')}` : '';
        const observed = view.evidence === 'rendered-view-id' ? ' · shown on this page' : '';
        const names = columnNames ? ': ' + columnNames : '';
        return `${view.entity} · ${count(view.fields?.length, 'column')}${names}${usedBy}${observed}`;
      };
      const views = (report.views ?? []).filter((view) =>
        keep(view.name, view.entity, ...(view.fields ?? []).map((field) => field.name)),
      );
      groups.push(
        inspectGroup('components', 'runtime-views', 'Views', views, (view) =>
          rrow(view, {
            kind: 'view',
            title: view.name,
            sub: viewSub(view),
            wrap: true,
          }),
        ),
      );
      const nativeKind = (item) => (['subgrid', 'quickform', 'lookup'].includes(item.kind) ? item.kind : 'notes');
      const lookupView = (item) => {
        if (item.viewSource === 'table-default') {
          const defaults = (item.defaultViews ?? []).map((view) => view.entity + ' · ' + view.name);
          return defaults.length ? 'default lookup view: ' + defaults.join(', ') : 'default lookup view';
        }
        const selected = item.viewId && nameOf(item.viewId);
        return selected ? 'configured view: ' + selected : 'configured view';
      };
      const nativeSub = (item) => {
        if (item.kind === 'lookup') {
          const targets = item.targets?.length ? 'targets ' + item.targets.join(', ') : '';
          return [item.owner, targets, lookupView(item)].filter(Boolean).join(' · ');
        }
        const relationship = item.relationship ? ` · relationship ${item.relationship}` : '';
        const lookup = item.lookup ? ` · lookup ${item.lookup}` : '';
        const control = item.evidence === 'rendered-control-id' ? 'on this page' : 'in the form layout';
        const hidden = item.hidden ? ' · hidden on the form' : '';
        return `${item.owner} · table ${item.entity ?? 'unknown'}${relationship}${lookup} · ${control}${hidden}`;
      };
      const native = (report.nativeComponents ?? []).filter((item) =>
        keep(
          item.name,
          item.id,
          item.kind,
          item.entity,
          item.owner,
          item.relationship,
          item.lookup,
          ...(item.targets ?? []),
          ...(item.defaultViews ?? []).map((view) => view.name),
          ...(item.actions ?? []).flatMap((action) => [action.name, action.formName]),
        ),
      );
      groups.push(
        inspectGroup('components', 'runtime-native', 'Grids, lookups, quick views and notes', native, (item) =>
          [
            rrow(item, {
              kind: nativeKind(item),
              title: item.name,
              sub: nativeSub(item),
              wrap: true,
            }),
            ...(item.metadataSources ?? []).map((source) =>
              rrow(source, { kind: 'metadata', title: source.name, sub: source.ref ?? '', depth: 1 }),
            ),
            ...(item.actions ?? []).map((action) => {
              const formName = action.formName ? `: ${action.formName}` : '';
              const modal = action.formId && !action.formName ? ' · opens a form in a pop-up' : '';
              const conditional = action.conditional ? ' · shown only when its condition is met' : '';
              return rrow(action, {
                kind: 'grid-action',
                title: `${action.name}${formName}`,
                sub: `grid action${modal}${conditional}`,
                depth: 1,
                wrap: true,
              });
            }),
          ].join(''),
        ),
      );
      const columnSub = (column) => {
        if (column.resolved === false) return 'column not found in your Solution sources';
        const maxLength = column.maxLength ? ` · max ${column.maxLength}` : '';
        let options = '';
        if (column.optionCount) {
          const more = column.optionCount > (column.options ?? []).length ? ' ...' : '';
          const labels = (column.options ?? []).map((option) => option.label).join(', ');
          options = ` · ${column.optionCount} options: ${labels}${more}`;
        }
        return `${column.label ?? column.name} · ${column.type ?? 'unknown type'}${maxLength}${options}`;
      };
      const columns = (report.columns ?? []).filter((column) =>
        keep(column.entity, column.name, column.label, column.type),
      );
      groups.push(
        inspectGroup(
          'components',
          'runtime-columns',
          'Fields and columns',
          columns,
          (column) =>
            rrow(column, {
              kind: 'column',
              title: `${column.entity}.${column.name}`,
              sub: columnSub(column),
              wrap: true,
              chips: column.required ? '<span class="c info">required</span>' : '',
              find: `<LogicalName>${column.name}</LogicalName>`,
              acts: `<button class="ib" data-act="inspect-locate" data-field="${esc(column.name)}" aria-label="Find field ${esc(column.entity)}.${esc(column.name)} on the page" title="Find this field on the page">${icon('locate')}</button>`,
            }),
          { collapsed: columns.length > 25 },
        ),
      );
      const USAGE_KIND = {
        entityform: 'basic-form',
        entitylist: 'list',
        webform: 'advanced-form',
        entityview: 'view',
        editable: 'editable',
        include: 'include',
        snippet: 'snippet',
        fetchxml: 'fetchxml',
      };
      const usageTitle = (usage) => {
        const kindName = (kindLabel(USAGE_KIND[usage.kind]) ?? [usage.kind, usage.kind])[1];
        if (!usage.reference) return `${kindName} chosen at run time`;
        const name = isGuid(usage.reference) ? nameOf(usage.reference) : usage.reference;
        return name ? `${kindName}: ${name}` : `${kindName} not in your sources`;
      };
      const lists = (report.components ?? []).filter(
        (component) => component.kind === 'list' && keep(component.name, component.entity, 'list'),
      );
      const usages = (report.usages ?? []).filter((usage) =>
        keep(usage.kind, usage.reference, usage.expression, usage.owner, usage.target),
      );
      groups.push(
        inspectGroup(
          'components',
          'runtime-components',
          'Components and controls',
          [...lists.map((list) => ({ list })), ...usages.map((usage) => ({ usage }))],
          ({ list, usage }) =>
            list
              ? rrow(list, {
                  kind: 'list',
                  title: list.name,
                  sub: list.entity ? `table ${list.entity}` : '',
                })
              : rrow(
                  {},
                  {
                    kind: USAGE_KIND[usage.kind] ?? 'include',
                    title: usageTitle(usage),
                    // The Liquid line says more than the title only when the reference is chosen at run time.
                    sub: [usage.reference ? '' : usage.expression, ownerName(usage.owner)].filter(Boolean).join(' · '),
                    wrap: true,
                  },
                ),
          { collapsed: usages.length > 40 },
        ),
      );
      const renderedSub = (item) => [item.tag, item.type].filter(Boolean).join(' · ');
      const allControls = (report.renderedControls ?? []).filter((item) =>
        keep(item.id, item.name, item.field, item.entity),
      );
      const controls = allControls.filter((item) => item.evidence === 'rendered-and-source');
      const unmatched = allControls.filter((item) => item.evidence !== 'rendered-and-source');
      const locateButton = (item) =>
        item.id || item.name
          ? `<button class="ib" data-act="inspect-locate" data-field="${esc(item.id || item.name)}" aria-label="Find control ${esc(item.field || item.name || item.id)} on the page" title="Find this control on the page">${icon('locate')}</button>`
          : '';
      // A control without a source says why: nothing matches it (Not found), or several definitions claim it
      // (Conflict, with the columns that match).
      const unmatchedRow = (item) => {
        const candidates = item.candidates ?? [];
        let chip =
          '<span class="c muted" title="No column or form of your sources matches this control">not found</span>';
        let why = 'matches no source';
        if (item.evidence === 'rendered-conflict') {
          chip =
            '<span class="c bad" title="The page address names more than one form, so this control has no single source">conflict</span>';
          why = 'the page address names more than one form';
        } else if (candidates.length > 1) {
          chip = '<span class="c bad" title="Several columns of your sources match this control">conflict</span>';
          why = 'matches several columns: ' + candidates.join(', ');
        }
        return rrow(item, {
          kind: 'control',
          title: item.name ?? item.id ?? item.tag,
          sub: [renderedSub(item), why].filter(Boolean).join(' · '),
          chips: chip,
          wrap: true,
          acts: locateButton(item),
        });
      };
      groups.push(
        inspectGroup(
          'components',
          'runtime-rendered',
          'Rendered controls',
          controls,
          (item) =>
            rrow(item, {
              kind: 'control',
              title: item.field ?? item.name ?? item.id ?? item.tag,
              sub: renderedSub(item),
              acts: locateButton(item),
            }),
          { collapsed: controls.length > 25 },
        ),
        inspectGroup(
          'components',
          'runtime-rendered-unmatched',
          'Rendered controls without a source',
          unmatched,
          unmatchedRow,
          {
            collapsed: unmatched.length > 25,
          },
        ),
      );
      const apiSub = (item) => {
        const target = item.entity ? `table ${item.entity}` : 'table could not be confirmed from your Solution sources';
        const evidence =
          item.evidence === 'observed-api-request' ? 'requested by this page' : 'referenced in source code';
        return `${target} · ${evidence}`;
      };
      groups.push(
        inspectGroup(
          'data',
          'runtime-api',
          'Web API references',
          (report.apiReferences ?? []).filter((item) => keep(item.name, item.entity)),
          (item) =>
            rrow(item, {
              kind: 'api',
              title: `/_api/${item.name}`,
              sub: apiSub(item),
            }),
        ),
      );
      const logicKind = (item) => (['cloud-flow', 'plugin-step'].includes(item.kind) ? item.kind : 'logic');
      const logicSourceKind = (source) =>
        ['plugin-type', 'plugin-code'].includes(source.kind) ? source.kind : 'plugin-assembly';
      groups.push(
        inspectGroup(
          'components',
          'runtime-logic',
          'Server logic, flows and plugin registrations',
          (report.logic ?? []).filter((item) =>
            keep(item.name, item.ref, item.entity, item.typeName, item.assemblyName),
          ),
          (item) =>
            [
              rrow(item, {
                kind: logicKind(item),
                title: item.name,
                sub: item.kind === 'plugin-step' ? item.description : (item.description ?? item.path ?? ''),
                wrap: true,
              }),
              ...(item.sources ?? []).map((source) =>
                rrow(source, {
                  kind: logicSourceKind(source),
                  title: source.name,
                  sub:
                    source.kind === 'plugin-code'
                      ? 'Plug-in source (C#) · changes need a build and a deployment'
                      : 'Registration settings',
                  depth: 1,
                }),
              ),
            ].join(''),
        ),
      );
      const pcfSub = (item) => {
        let binding = 'not bound in your Solution sources';
        if (item.binding === 'exported-formxml')
          binding = `Configured on the form ${item.owner ?? ''} · activation unknown`;
        else if (item.binding === 'native-formxml') {
          binding = `Bound on the form · ${item.selectedDesktop ? 'desktop' : 'other device type'} · portal ${item.enablement}`;
        } else if (item.binding === 'declared-schema-name') binding = 'Matched by schema name';
        else if (item.schemaName) binding = 'Matched by component setting';
        return `${item.expression} · ${binding}`;
      };
      const datasetSub = (dataset) => {
        let detail = 'table or view not found';
        if (dataset.resolved) {
          const view = dataset.viewName ? ` · ${dataset.viewName}` : '';
          detail = `${dataset.entity}${view} · ${dataset.fields?.length ?? 0} columns`;
        }
        return `${dataset.binding || 'no binding'} · ${detail}`;
      };
      groups.push(
        inspectGroup(
          'components',
          'runtime-pcf',
          'Code components',
          (report.codeComponents ?? []).filter((item) => keep(item.name, item.schemaName, item.owner)),
          (item) =>
            [
              rrow(item, {
                kind: 'pcf',
                title: item.schemaName ?? item.name,
                sub: pcfSub(item),
                wrap: true,
              }),
              ...(item.formSourceFile
                ? [
                    rrow(item.formSource, {
                      kind: 'formxml',
                      title: item.owner,
                      sub: `${item.entity ?? ''}.${item.field ?? ''} · ${(item.boundAttributes ?? []).join(', ') || 'No bound columns'}`,
                      depth: 1,
                    }),
                  ]
                : []),
              ...(item.metadataSources ?? []).map((source) =>
                rrow(source, { kind: 'pcf-settings', title: source.name, sub: 'Column settings', depth: 1 }),
              ),
              ...(item.datasets ?? []).map((dataset) =>
                rrow(dataset, {
                  kind: 'dataset',
                  title: dataset.name,
                  sub: datasetSub(dataset),
                  depth: 1,
                }),
              ),
              ...(item.resources ?? []).map((resource) =>
                rrow(resource, {
                  kind: 'pcf-file',
                  title: resource.ref ?? resource.url,
                  sub: resource.name,
                  depth: 1,
                }),
              ),
            ].join(''),
        ),
      );
      const assetKind = (item) => (report.modelDriven ? 'web-resource' : fileKind({ url: item.url }));
      const assetSub = (item) => {
        if (report.modelDriven)
          return item.evidence === 'rendered-asset'
            ? 'Current revision served from your file'
            : 'Declared in your Solution';
        let evidence = 'referenced in source';
        if (item.evidence === 'rendered-asset') evidence = 'on this page';
        else if (item.observed === 'requested') evidence = 'requested by this page';
        else if (item.evidence === 'platform-linked-stylesheet') evidence = 'linked by the portal';
        return `${evidence} · ${item.ref ?? 'no local file'}`;
      };
      groups.push(
        inspectGroup(
          'assets',
          'runtime-assets',
          report.modelDriven ? 'Web resources of your Solutions' : 'Web files used on this page',
          (report.assets ?? []).filter((item) => keep(item.name, item.url, item.ref)),
          (item) =>
            rrow(item, {
              kind: assetKind(item),
              title: item.url || item.name,
              sub: assetSub(item),
              wrap: true,
              acts: report.modelDriven ? '' : loaderButton(item.url, item.name ?? item.url),
            }),
        ),
      );
      // Markup reads as what it is ("HTML · 1 line · link"); plain text as itself, shortened.
      const snippetSub = (snippet) => {
        if (snippet.deleted) return 'removed locally';
        if (snippet.value == null) return '';
        const value = String(snippet.value);
        const tags = [...new Set([...value.matchAll(/<([a-z][a-z0-9-]*)/gi)].map((match) => match[1].toLowerCase()))];
        if (tags.length) {
          const lines = value.split(/\r?\n/).filter((line) => line.trim()).length;
          return `HTML · ${lines} line${lines === 1 ? '' : 's'} · ${tags.slice(0, 3).join(', ')}${tags.length > 3 ? ' ...' : ''}`;
        }
        return `“${value.length > 120 ? value.slice(0, 117) + '...' : value}”`;
      };
      const snippets = (report.snippets ?? []).filter((snippet) => keep(snippet.name, snippet.value, snippet.ref));
      groups.push(
        inspectGroup(
          'assets',
          'runtime-snippets',
          'Content snippets',
          snippets,
          (snippet) =>
            rrow(snippet, {
              kind: 'snippet',
              title: snippet.name,
              sub: snippetSub(snippet),
              subTitle: snippet.value ?? '',
              chips: snippet.overridden ? '<span class="c info">local override</span>' : '',
              acts:
                (snippet.value
                  ? `<button class="ib" data-act="copy" data-copy="${esc(snippet.value)}" data-copy-kind="value" title="Copy the snippet value">${icon('copy')}</button>`
                  : '') +
                simButton(
                  `portal?kind=snippets&name=${encodeURIComponent(snippet.name)}`,
                  'Edit this snippet in Mirage admin',
                ),
            }),
          { collapsed: snippets.length > 40 },
        ),
      );
      const settings = (report.siteSettings ?? []).filter((setting) => keep(setting.name, setting.value));
      groups.push(
        inspectGroup(
          'assets',
          'runtime-settings',
          'Site settings',
          settings,
          (setting) =>
            rrow(setting, {
              kind: 'setting',
              title: setting.name,
              sub: setting.deleted ? 'removed locally' : `= ${setting.value ?? ''}`,
              chips: setting.overridden ? '<span class="c info">local override</span>' : '',
              find: setting.recordId ?? setting.name,
              acts: simButton(
                `portal?kind=settings&name=${encodeURIComponent(setting.name)}`,
                'Edit this setting in Mirage admin',
              ),
            }),
          { collapsed: settings.length > 40 },
        ),
      );
      const related = report.related ?? {};
      const relatedItems = [
        ...(related.weblinks ?? []).filter((link) => keep(link.name, link.set)).map((item) => ({ kind: 'link', item })),
        ...(related.sitemarkers ?? [])
          .filter((marker) => keep(marker.name, 'site marker'))
          .map((item) => ({ kind: 'marker', item })),
        ...(related.redirects ?? [])
          .filter((redirect) => keep(redirect.name, redirect.inboundUrl, 'redirect'))
          .map((item) => ({ kind: 'redirect', item })),
        ...(related.shortcuts ?? [])
          .filter((shortcut) => keep(shortcut.name, shortcut.title, 'shortcut'))
          .map((item) => ({ kind: 'shortcut', item })),
      ];
      const relatedRow = ({ kind, item }) => {
        if (kind === 'link')
          return rrow(item, {
            kind: 'link',
            title: item.name,
            sub: `web link in ${item.set ?? 'an unknown set'}`,
            find: item.id,
          });
        if (kind === 'marker') return rrow(item, { kind: 'marker', title: item.name, find: item.id });
        if (kind === 'redirect') {
          const name = item.name ? ` · ${item.name}` : '';
          return rrow(item, {
            kind: 'redirect',
            title: `/${String(item.inboundUrl ?? '').replace(/^\//, '')}`,
            sub: `redirect ${item.statusCode ?? ''} to this page${name}`,
            find: item.id,
          });
        }
        return rrow(item, { kind: 'shortcut', title: item.title ?? item.name, find: item.id });
      };
      groups.push(inspectGroup('source', 'runtime-related', 'Related metadata', relatedItems, relatedRow));
      const unresolved = (report.unresolved ?? []).filter((item) =>
        keep(item.name, item.expression, item.kind, item.reason, item.message, item.owner, item.ref),
      );
      groups.push(
        inspectGroup(
          'unresolved',
          'runtime-unresolved',
          'Unresolved references and source diagnostics',
          unresolved,
          (item) => {
            if (report.modelDriven)
              return rrow(
                {},
                {
                  kind: 'diagnostics',
                  title: displayPath(item.name || 'Solution sources'),
                  sub: [item.message ?? item.reason, item.name === item.ref ? '' : item.ref]
                    .filter(Boolean)
                    .join(' · '),
                  wrap: true,
                },
              );
            const owner = item.owner ? ` · ${esc(ownerName(item.owner))}` : '';
            const kindName = (kindLabel(USAGE_KIND[item.kind] ?? item.kind) ?? [])[1] ?? '';
            const kindTag = kindName ? '<span class="what">' + esc(kindName) + '</span>' : '';
            const reference = item.expression || item.name;
            const label = isGuid(reference) ? nameOf(reference) : reference;
            return `<div class="row wrapt">${ico('diagnostics', 'warn')}<div class="main"><div class="name"><span>${hl(label || 'Unknown reference')}</span>${kindTag}</div><div class="sub">${hl(item.reason ?? item.message ?? '')}${owner}</div></div></div>`;
          },
          { collapsed: unresolved.length > 20 },
        ),
      );
      const shownGroups = groups.filter(Boolean);
      const listed = shownGroups.join('');
      // A closed group draws its header without the "openg" class; the search row's fold button follows it.
      S.inspectAnyClosed = shownGroups.some((group) => group.includes('class="gh"'));
      S.inspectGroups = shownGroups.length > 0;
      return (
        head +
        out +
        (listed ||
          emptyState(
            S.q ? 'Nothing matches' : 'Nothing in this section',
            S.q
              ? 'Clear the filter to see the page inspection.'
              : 'Choose another section or refresh after navigating.',
          ))
      );
    };

    const personaFold = (value) =>
      String(value ?? '')
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[øæœßđðłþ]/g, (letter) => S.tweaks?.personaCatalog?.transliterations?.[letter] ?? letter);
    const personaPreferences = () => {
      try {
        const value = JSON.parse(
          localStorage.getItem(`paqvilo:panel-personas:${S.tweaks?.personaCatalog?.scope ?? location.origin}`) ?? '{}',
        );
        return {
          pinned: Array.isArray(value.pinned) ? value.pinned.filter((v) => typeof v === 'string').slice(0, 100) : [],
          recent: Array.isArray(value.recent) ? value.recent.filter((v) => typeof v === 'string').slice(0, 5) : [],
        };
      } catch {
        return { pinned: [], recent: [] };
      }
    };
    const savePersonaPreferences = (value) => {
      try {
        localStorage.setItem(
          `paqvilo:panel-personas:${S.tweaks?.personaCatalog?.scope ?? location.origin}`,
          JSON.stringify(value),
        );
      } catch {
        /* optional preference */
      }
    };
    const personaCollator = new Intl.Collator('en', { sensitivity: 'base' });
    let personaOrderCache;
    const orderedPersonas = () => {
      const people = S.tweaks?.personas ?? [];
      if (personaOrderCache?.people === people) return personaOrderCache.ordered;
      const index =
        S.tweaks?.personaIndex ??
        people.map((person) => ({
          key: person.key ?? `@contact:${person.contactId}`,
          text: personaFold([person.name, ...(person.roles ?? [])].join(' ')),
          roles: (person.roles ?? []).map(personaFold),
          tags: [],
          group: '__other',
        }));
      const groups = S.tweaks?.personaCatalog?.groups ?? [],
        groupOrder = new Map(groups.map((group, index) => [personaFold(group.id), index])),
        subgroups = new Map(
          groups.map((group) => [
            personaFold(group.id),
            new Map((group.subgroups ?? []).map((sub, index) => [personaFold(sub.id), index])),
          ]),
        );
      personaOrderCache = {
        people,
        ordered: index
          .map((entry, i) => ({ ...entry, persona: people[i] }))
          .filter((entry) => entry.persona)
          .sort(
            (a, b) =>
              (groupOrder.get(a.group) ?? groups.length) - (groupOrder.get(b.group) ?? groups.length) ||
              (a.subgroup ? (subgroups.get(a.group)?.get(a.subgroup) ?? 1000) : -1) -
                (b.subgroup ? (subgroups.get(b.group)?.get(b.subgroup) ?? 1000) : -1) ||
              (a.persona.order ?? 1000) - (b.persona.order ?? 1000) ||
              personaCollator.compare(
                String(a.persona.label ?? a.persona.name ?? a.key),
                String(b.persona.label ?? b.persona.name ?? b.key),
              ) ||
              a.key.localeCompare(b.key, 'en'),
          ),
      };
      return personaOrderCache.ordered;
    };
    const matchesFacet = (entry, name, keys) => personaFacetValues(entry, name).some((key) => keys.has(key));
    // A persona matching every filter contributes to all choices. One missing a single filter
    // contributes only to that filter, so users can see the alternatives to their selection.
    const addPersonaChoices = (available, entry, missed) => {
      if (!available || missed.length > 1) return;
      for (const [name, values] of available) {
        if (missed.length && missed[0].name !== name) continue;
        for (const value of personaFacetValues(entry, name)) values.add(value);
      }
    };
    const personaMatches = (query, showFacets) => {
      const terms = personaFold(query.q).trim().split(/\s+/).filter(Boolean);
      const selected = PERSONA_FACETS.filter((name) => query[name]?.length).map((name) => ({
        name,
        keys: new Set(query[name].map(personaFold)),
      }));
      const matching = [];
      const available = showFacets ? new Map(PERSONA_FACETS.map((name) => [name, new Set()])) : null;
      for (const entry of orderedPersonas()) {
        if (entry.persona.active === false || !terms.every((term) => entry.text.includes(term))) continue;
        if (query.any?.some((facet) => !personaFacetValues(entry, facet, true).length)) continue;
        const missed = selected.length
          ? selected.filter(({ name, keys }) => !matchesFacet(entry, name, keys))
          : selected;
        if (!missed.length) matching.push(entry);
        addPersonaChoices(available, entry, missed);
      }
      return { matching, available };
    };
    const PERSONA_FACETS = ['roles', 'tags', 'accounts', 'groups', 'subgroups'];
    const personaFilterCount = (query = S.personaFilters ?? {}) =>
      PERSONA_FACETS.reduce((total, key) => total + (query[key]?.length ?? 0), 0) + (query.any?.length ?? 0);
    const personaFacetValues = (entry, name, any = false) => {
      if (name === 'groups') return entry.group && !(any && entry.group === '__other') ? [entry.group] : [];
      if (name === 'accounts' && any && entry.accounts?.includes('__none')) return [];
      if (name === 'subgroups') return entry.subgroup ? [`${entry.group}:${entry.subgroup}`] : [];
      return entry[name] ?? [];
    };
    const filteringPersonas = () => Boolean(S.personaFilters?.q) || personaFilterCount() > 0;
    const filteredPersonaFolds = new Set();
    const expandedPersonaFacets = new Set();
    // The persona list: pinned, recent and default personas first (each listed once), then the catalogue groups as the
    // panel's group headers, 50 rows a page. A row signs this browser in (or sets the runtime persona) in one click.
    const personaRowsHtml = (matching) => {
      const preferences = personaPreferences(),
        session = S.tweaks?.session?.supported ? S.tweaks.session : null,
        filtering = filteringPersonas(),
        paged = matching.length > 50;
      const row = (entry) => {
        const p = entry.persona,
          name = p.label ?? p.name ?? p.contactId,
          pinned = preferences.pinned.includes(entry.key);
        const setup = p.context
          ? `isolated setup in Mirage admin: ${S.tweaks.personaCatalog?.contexts?.find((c) => c.id === p.context)?.label ?? p.context}`
          : '';
        const facts = [(p.roles ?? []).join(', ') || 'no web roles', p.tags?.join(', '), p.account?.name, setup]
          .filter(Boolean)
          .join(' · ');
        const contact = p.name && p.name !== name ? `<span class="what">${esc(p.name)}</span>` : '';
        const description = p.description
          ? `<div class="sub" title="${esc(p.description)}">${esc(p.description.split(/\r?\n/, 1)[0])}</div>`
          : '';
        const use = session
          ? ['signin', `Sign in as ${name}`, "through the portal's sign-in, in this browser only"]
          : ['persona', `Use ${name}`, 'pages without their own sign-in run as this persona'];
        // The persona this browser is signed in as is marked, and signing in as it again is not offered.
        const current = Boolean(session?.signedIn && p.contactId && p.contactId === session.contactId);
        const signedIn = current ? '<span class="c ok">signed in</span>' : '';
        const [useTitle, useLabel] = current
          ? ['This browser is signed in as ' + name, 'Signed in as ' + name]
          : [use[1] + ': ' + use[2], use[1]];
        const useButton = `<button class="ib" data-act="${use[0]}" data-contact="${esc(p.contactId)}" data-key="${esc(entry.key)}" title="${esc(useTitle)}" aria-label="${esc(useLabel)}"${current ? ' disabled' : ''}>${icon('signin')}</button>`;
        const favoriteTitle = pinned
          ? 'Remove ' + name + ' from favorites'
          : 'Add ' + name + ' to favorites: favorites stay on top in this browser';
        const defaultChip = p.default ? '<span class="c muted" title="The Mirage default persona">default</span>' : '';
        return `<div class="row wrapt" data-panel-persona-row="${esc(entry.key)}"${current ? ' aria-current="true"' : ''}><div class="main"><div class="name"><span>${esc(name)}</span>${contact}${defaultChip}${signedIn}</div>${description}<div class="sub">${esc(facts)}</div></div><div class="acts"><button class="ib${pinned ? ' on' : ''}" data-act="pinpersona" data-key="${esc(entry.key)}" aria-pressed="${pinned}" title="${esc(favoriteTitle)}">${icon(pinned ? 'starred' : 'star')}</button>${useButton}</div></div>`;
      };
      // A group header as on every tab. Unless a search or filter narrows the list, a group starts folded when it has no
      // row on this page, or (on an unpaged list) more than 25 rows.
      const section = (id, title, entries, count = entries.length, more = '') => {
        if (!count) return '';
        S.defaults[id] = !filtering && (!entries.length || (!paged && count > 25));
        const closed = filtering ? filteredPersonaFolds.has(id) : (S.ui.collapsed[id] ?? S.defaults[id]);
        return `<div class="group" data-group="${esc(id)}"><button class="gh${closed ? '' : ' openg'}" data-act="fold" data-id="${esc(id)}" aria-expanded="${!closed}">${icon('right')}<span>${esc(title)}</span><span class="n dimn">${count}</span><span class="line"></span></button>${closed ? '' : entries.map(row).join('') + more}</div>`;
      };
      // Shortcuts are extra rows on the first page only. Exclude them from every catalogue slice.
      const listed = new Set(),
        byKey = new Map(matching.map((entry) => [entry.key, entry]));
      const shortcut = (id, title, keys) => {
        const entries = [...new Set(keys)]
          .map((key) => byKey.get(key))
          .filter((entry) => entry && !listed.has(entry))
          .slice(0, 10);
        for (const entry of entries) listed.add(entry);
        return section(id, title, entries);
      };
      const shortcuts =
        shortcut('persona:pinned', 'Favorites', preferences.pinned) +
        shortcut('persona:recent', 'Recent', preferences.recent) +
        shortcut(
          'persona:default',
          'Default',
          matching.filter((entry) => entry.persona.default).map((entry) => entry.key),
        );
      const remaining = matching.filter((entry) => !listed.has(entry)),
        offset = Math.max(0, Math.min(S.personaPage ?? 0, Math.floor((remaining.length - 1) / 50) * 50)),
        pageRows = new Set(remaining.slice(offset, offset + 50));
      S.personaPage = offset;
      const groups = [...(S.tweaks?.personaCatalog?.groups ?? []), { id: '__other', label: 'Other contacts' }];
      // Count each entry once regardless of how many sections the catalogue contains.
      const sections = new Map();
      for (const entry of remaining) {
        const key = `${entry.group || '__other'}:${entry.subgroup || ''}`;
        const bucket = sections.get(key) ?? { count: 0, shown: [] };
        bucket.count++;
        if (pageRows.has(entry)) bucket.shown.push(entry);
        sections.set(key, bucket);
      }
      // One header per group and subgroup ("Group / Subgroup"): a single level, like every other list in the panel.
      const groupHtml = (group) =>
        [{ id: '', label: '' }, ...(group.subgroups ?? [])]
          .map((sub) => {
            const key = `${group.id}:${sub.id}`;
            const bucket = sections.get(key);
            if (!bucket) return '';
            const label = sub.id ? `${group.label} / ${sub.label}` : group.label;
            // The group filter includes subgroups and promoted shortcuts, unlike the section's row count.
            const more =
              paged && bucket.shown.length < bucket.count
                ? `<button class="morebtn" data-act="persona-group" data-group="${esc(group.id)}" data-subgroup="${esc(sub.id)}">Filter by ${esc(label)}</button>`
                : '';
            return section(`persona:${key}`, label, bucket.shown, bucket.count, more);
          })
          .join('');
      const first = offset ? listed.size + offset + 1 : Number(matching.length > 0);
      const range = `${first}–${listed.size + offset + pageRows.size} of ${matching.length} personas`;
      const previous = offset
        ? '<button class="btn sec" data-act="persona-page" data-direction="-1">Previous</button>'
        : '';
      const following =
        offset + 50 < remaining.length
          ? '<button class="btn sec" data-act="persona-page" data-direction="1">Next</button>'
          : '';
      // The count is announced always and shown only when the list is paged.
      const count = `<p class="${paged ? 'dim' : 'sr'}" role="status" data-panel-persona-count>${range}</p>`;
      const paging = paged ? `<div class="tw">${count}${previous}${following}</div>` : count;
      return `${paging}${offset ? '' : shortcuts}${groups.map(groupHtml).join('')}${matching.length ? '' : '<p class="dim">No personas match. Clear a filter or use fewer terms.</p>'}`;
    };
    const personaFacetsHtml = (query, available) => {
      const people = S.tweaks?.personas ?? [],
        activeGroups = new Set(people.filter((person) => person.active !== false).map((person) => person.group)),
        groups = [
          ...(S.tweaks?.personaCatalog?.groups ?? []).filter((group) => activeGroups.has(group.id)),
          ...(activeGroups.has('__other') ? [{ id: '__other', label: 'Other contacts' }] : []),
        ];
      const facets = [
        ['roles', 'Web role', [...new Set(people.flatMap((p) => p.roles ?? []))].map((id) => ({ id, label: id }))],
        ['tags', 'Tag', [...new Set(people.flatMap((p) => p.tags ?? []))].map((id) => ({ id, label: id }))],
        [
          'accounts',
          'Account',
          [
            ...new Map(
              people.filter((p) => p.account?.id).map((p) => [p.account.id, p.account.name ?? p.account.id]),
            ).entries(),
          ].map(([id, label]) => ({ id, label })),
        ],
        ['groups', 'Group', groups],
        [
          'subgroups',
          'Subgroup',
          groups.flatMap((group) =>
            (group.subgroups ?? []).map((sub) => ({
              id: `${group.id}:${sub.id}`,
              label: `${group.label} / ${sub.label}`,
            })),
          ),
        ],
      ];
      // A filter offers only values that still match something (and keeps the ones selected).
      for (const facet of facets) {
        const [name] = facet;
        facet[2] = facet[2].filter(
          (item) => available.get(name).has(personaFold(item.id)) || query[name]?.includes(item.id),
        );
      }
      const chip = (name, item) => {
        const on = Boolean(query[name]?.includes(item.id));
        return `<button class="f${on ? ' on' : ''}" data-act="persona-facet" data-facet="${name}" data-v="${esc(item.id)}" aria-pressed="${on}">${esc(item.label)}</button>`;
      };
      const chips = (name, items) => items.map((item) => chip(name, item)).join('');
      // Filters are the panel's toggle chips; a long facet shows its first values and the selected ones.
      const facetHtml = ([name, label, options]) => {
        const first = options.slice(0, 24);
        const extra = options.slice(first.length);
        const selected = extra.filter((item) => query[name]?.includes(item.id));
        // Every facet starts with the same "any" chip: personas that have any value of it.
        const anyOn = Boolean(query.any?.includes(name));
        const any = `<button class="f${anyOn ? ' on' : ''}" data-act="persona-any" data-facet="${name}" aria-pressed="${anyOn}" aria-label="Any ${label.toLowerCase()}" title="Only personas with any ${label.toLowerCase()}">any</button>`;
        const hidden = extra.length - selected.length;
        const expanded = expandedPersonaFacets.has(name);
        const action = expanded ? 'Show fewer' : 'Show ' + hidden + ' more';
        const more = hidden
          ? `<button class="pp-skip" data-act="persona-expand" data-facet="${name}" aria-expanded="${expanded}" aria-label="${action} (${label})">${action}</button>`
          : '';
        return `<div class="pp-facet" role="group" aria-label="${label}"><span class="lbl2">${label}</span><div class="pp-chips">${any}${chips(name, first)}${more}${chips(name, expanded ? extra : selected)}</div></div>`;
      };
      return `<div class="pp-facets" data-panel-persona-facets>${facets
        .filter(([name, , options]) => options.length || query.any?.includes(name))
        .map(facetHtml)
        .join('')}</div>`;
    };
    // The groups a startup profile hides, for this browser tab. The choice outlives the reload of a sign-in.
    const PERSONA_GROUPS_KEY = 'paqvilo:panel-persona-groups';
    const showsAllPersonaGroups = () => {
      try {
        return sessionStorage.getItem(PERSONA_GROUPS_KEY) === 'all';
      } catch {
        return S.allPersonaGroups === true;
      }
    };
    const setAllPersonaGroups = (all) => {
      S.allPersonaGroups = all;
      try {
        if (all) sessionStorage.setItem(PERSONA_GROUPS_KEY, 'all');
        else sessionStorage.removeItem(PERSONA_GROUPS_KEY);
      } catch {
        /* kept in memory */
      }
    };
    const personaGroupSwitchHtml = () => {
      const filter = S.tweaks?.personaCatalog?.groupFilter;
      if (!filter) return '';
      const label = filter.showingAll ? 'Show only the profile’s groups' : `Show all groups (${filter.hidden} more)`;
      return `<button class="pp-skip" data-act="persona-groups">${esc(label)}</button>`;
    };
    const personaPickerHtml = () => {
      const query = S.personaFilters ?? { q: '', roles: [], tags: [], groups: [], subgroups: [] },
        active = personaFilterCount(query),
        open = S.personaFilterDisclosureOpen ?? active > 0,
        { matching, available } = personaMatches(query, open),
        skip =
          S.tweaks.personas.length > 6
            ? '<button class="pp-skip" data-act="persona-skip">Skip to local settings</button>'
            : '',
        facetArea = skip + personaGroupSwitchHtml() + (open ? personaFacetsHtml(query, available) : '');
      const activeNote = active ? ` · ${active} active` : '';
      const clear =
        active || query.q
          ? `<button class="ib" data-act="persona-clear" title="Clear the search and filters">${icon('close')}</button>`
          : '';
      return `<div class="pp-persona-picker"><div class="pp-find"><label class="search">${icon('search')}<input type="search" data-panel-persona-query value="${esc(query.q)}" aria-label="Find a persona" placeholder="Find a persona: name, account, role, tag"><kbd>/</kbd></label><button class="ib${active ? ' on' : ''}" data-act="persona-filters" aria-expanded="${open}" aria-label="Filters${activeNote}" title="Filter by web role, tag, account or group${activeNote}">${icon('filter')}</button>${clear}<button class="ib" data-act="sim" data-hash="identity" title="Open the persona picker in Mirage admin: details, editing and isolated setups">${icon('sim')}</button></div>${facetArea}<div data-panel-persona-results>${personaRowsHtml(matching)}</div></div>`;
    };
    /* NOSONAR: single-pass routine, splitting it would change shared state */ const refreshPersonaRows = () => {
      filteredPersonaFolds.clear();
      // Recompute available facets as well as rows, preserving the focused search/control.
      const picker = el.panel.querySelector('.pp-persona-picker');
      if (!picker) return;
      const active = root.activeElement,
        search = active?.hasAttribute('data-panel-persona-query');
      const identity = active && picker.contains(active) ? { tag: active.tagName, data: { ...active.dataset } } : null;
      const next = document.createElement('template');
      next.innerHTML = personaPickerHtml();
      // Keep the native editor, including composition and selection, even if a host added attributes.
      if (search) morphAttributes(active, next.content.querySelector('[data-panel-persona-query]'));
      morph(picker, next.content.firstElementChild);
      delete S.html.body;
      if (search) return;
      const replacement = identity
        ? [...el.panel.querySelectorAll('.pp-persona-picker button,.pp-persona-picker input')].find(
            (node) =>
              node.tagName === identity.tag &&
              Object.entries(identity.data).every(([key, value]) => node.dataset[key] === value),
          )
        : null;
      // A paging button that is gone hands focus to its sibling. Other missing controls return to the search.
      const fallback = () =>
        (identity.data.act === 'persona-page' && picker.querySelector('[data-act="persona-page"]')) ||
        el.panel.querySelector('.pp-persona-picker [data-panel-persona-query]');
      if (identity) (replacement ?? fallback())?.focus();
    };

    /** How the portal signs in through an identity provider: its name, type, callback and local port. */
    const providerSignIn = (provider, idp) => {
      const type = provider.type ? ' (' + provider.type + ')' : '';
      const port = idp.port ? ' · local identity provider on port ' + idp.port : '';
      return `Signs in through ${provider.caption ?? provider.name ?? provider.id}${type} · callback ${provider.callbackPath ?? 'not reported'}${port}`;
    };
    /** How the portal signs in without one: the local page, and why ("; external sign-in is off (...)."). */
    const localSignIn = (reason) => {
      if (!reason) return 'Signs in on the local sign-in page.';
      const sentence = reason.charAt(0).toLowerCase() + withoutFullStop(reason.slice(1)) + '.';
      return `Signs in on the local sign-in page; ${sentence}`;
    };
    // Fold the searchable fields once per refresh, including for large saved libraries.
    const indexPreset = (item) => {
      let group = item.source === 'builtin' ? 'Built-in' : 'Local preset';
      if (item.pack) group = 'Pack · ' + item.pack;
      if (item.source === 'stored') group = 'Stored in Mirage';
      const label = item.name && item.name !== item.id ? item.name + ' · ' + item.id : item.id;
      const search = personaFold(
        [
          label,
          group,
          item.description,
          item.configurationPreset,
          item.reason,
          item.unavailable ? 'unavailable' : '',
        ].join(' '),
      );
      return { ...item, group, label, search };
    };
    // Applying can empty tables. Never turn the first item or a retired choice into a selection.
    const presetChoices = (items) => {
      if (!Array.isArray(items)) return [];
      const choices = new Map();
      for (const item of items) {
        if (typeof item?.id !== 'string' || !item.id.trim()) continue;
        const existing = choices.get(item.id);
        if (existing) {
          existing.unavailable = true;
          existing.reason = 'Duplicate ID. Give each preset a unique ID, then refresh.';
        } else choices.set(item.id, { ...item });
      }
      return [...choices.values()].map(indexPreset);
    };
    const presetTerms = () => personaFold(S.presetQuery).split(/\s+/).filter(Boolean);
    const presetMatches = (item, terms = presetTerms()) => terms.every((term) => item.search.includes(term));
    const selectedTweak = (kind) => {
      if (kind === 'preset') {
        const item = S.tweaks?.presets.find((entry) => entry.id === S.pick.preset);
        return item && presetMatches(item) ? item : undefined;
      }
      const list = S.tweaks?.scenarios ?? [];
      const id = S.pick.scenario ?? S.tweaks?.activeScenario?.id;
      return list.find((item) => item.id === id) ?? list[0];
    };
    const presetOptions = (presets, chosen) => {
      const terms = presetTerms();
      const groups = new Map();
      let matches = 0;
      for (const item of presets) {
        if (!presetMatches(item, terms)) continue;
        const group = item.group;
        const label = item.label + (item.unavailable ? ' (unavailable)' : '');
        if (!groups.has(group)) groups.set(group, []);
        groups
          .get(group)
          .push(`<option value="${esc(item.id)}"${item === chosen ? ' selected' : ''}>${esc(label)}</option>`);
        matches++;
      }
      const options = [...groups]
        .map(([group, rows]) => `<optgroup label="${esc(group)}">${rows.join('')}</optgroup>`)
        .join('');
      return { options, matches };
    };
    const presetStartup = (startup) => {
      if (!startup?.name) return startup === null ? 'no preset configured' : 'not reported';
      const mode = startup.mode === 'always' ? 'always, on every start' : 'bootstrap, only without saved state';
      return `${esc(startup.name)} · ${mode} (${startup.applied ? 'applied at launch' : 'existing state kept'})`;
    };
    const presetHistory = ({ startupPreset, lastAppliedPreset: last }) => {
      let history = last === null ? 'No preset applied in this runtime' : 'Last applied · not reported';
      if (last?.id)
        history = `Last applied · ${esc(last.id)} (${esc(last.via)}${last.applyConfiguration ? ', with linked configuration' : ''})`;
      return `<div class="dim pp-choice-note">${history}<br>Startup · ${presetStartup(startupPreset)}</div>`;
    };
    const presetResults = () => {
      const chosen = selectedTweak('preset');
      const { options, matches } = presetOptions(S.tweaks.presets, chosen);
      const countText = matches ? count(matches, 'preset') : 'No matching presets. Try another search.';
      const unavailable = chosen?.unavailable
        ? `<div>Unavailable · ${esc(chosen.reason || 'Check the local pack and refresh.')}</div>`
        : '';
      const note = chosen
        ? `<div class="dim pp-choice-note" data-preset-details>ID · ${esc(chosen.id)} · ${esc(chosen.group)}<div id="pp-preset-note">${esc(chosen.description)}${unavailable}</div></div>`
        : '';
      const disabled = !chosen || chosen.unavailable || S.tweaksLoading !== null;
      return `<div class="tw"><select data-pick="preset" aria-label="Preset"${note ? ' aria-describedby="pp-preset-note"' : ''}><option value="">Choose a preset</option>${options}</select><button class="btn" data-act="ask" data-kind="preset"${disabled ? ' disabled' : ''}>Review preset</button></div><div role="status" class="dim${matches ? ' sr' : ''}">${countText}</div>${note}`;
    };
    const presetCard = (t) => {
      if (!t.presets.length && !t.presetContext) return '';
      const history = t.presetContext ? presetHistory(t.presetContext) : '';
      const picker = t.presets.length
        ? `<div class="tw"><label class="search">${icon('search')}<input type="search" data-preset-query value="${esc(S.presetQuery)}" aria-label="Find a preset" placeholder="Find by task, name, ID or pack"></label></div><div data-preset-results>${presetResults()}</div>`
        : '<div class="dim">No presets reported. Check the local packs and refresh.</div>';
      const busy = S.tweaksLoading !== null;
      return `<div class="card"><div class="tw"><div class="path grow">Data presets</div><button class="btn sec" data-act="preset-refresh" aria-label="Refresh presets" aria-disabled="${busy}" aria-busy="${busy}">${busy ? 'Refreshing…' : 'Refresh'}</button></div>${history}${picker}</div>`;
    };
    // The scene keeps running in Mirage when the panel closes. Refresh just its progress, independently of Tweaks.
    const scenes = { visible: false, items: [], error: '', timer: 0, request: 0, refreshing: false, writing: false };
    const running = (scene) => ['running', 'stopping'].includes(scene.run?.status);
    const selectedScene = () =>
      scenes.items.find((scene) => scene.id === S.pick.scene) ?? scenes.items.find(running) ?? scenes.items[0];
    const renderScene = () => {
      if (!scenes.visible) return;
      const card = el.content.querySelector('.pp-scene');
      if (card && set('scene', card, sceneContents())) {
        delete S.html.body;
        pendingFeedback();
      }
    };
    const refreshScenes = async (manual = false) => {
      if (scenes.writing || document.hidden) return;
      clearTimeout(scenes.timer);
      const request = ++scenes.request;
      scenes.refreshing = manual;
      const result = await api('scenes', { refresh: manual && scenes.items.length > 0 });
      if (lifetime.signal.aborted || request !== scenes.request) return;
      scenes.refreshing = false;
      scenes.error = result.ok ? '' : result.error || 'Could not read scenes. Refresh to try again.';
      if (result.ok) {
        scenes.items = result.scenes;
        // Keep an automatically selected running scene in view when it finishes.
        S.pick.scene = selectedScene()?.id;
      }
      renderScene();
      scheduleScenes();
    };
    const syncScenes = () => {
      const { open, hidden, tab } = S.ui;
      const visible = Boolean(open && !hidden && tab === 'tweaks' && S.d.mirage?.active && S.tweaks?.sceneCount > 0);
      if (scenes.visible === visible) return;
      scenes.visible = visible;
      if (visible) void refreshScenes(true);
      else clearTimeout(scenes.timer);
    };
    document.addEventListener(
      'visibilitychange',
      () => {
        if (!scenes.visible) return;
        if (document.hidden) clearTimeout(scenes.timer);
        else void refreshScenes();
      },
      { signal: lifetime.signal },
    );
    const scheduleScenes = () => {
      if (!scenes.visible || document.hidden || scenes.error || !scenes.items.some(running)) return;
      const request = scenes.request;
      scenes.timer = setTimeout(() => {
        if (scenes.visible && request === scenes.request) void refreshScenes();
      }, 1000);
    };
    const changeScene = async (action) => {
      const item = selectedScene();
      if (!item || !scenes.visible || scenes.error || scenes.refreshing || item.run?.status === 'stopping') return;
      if (action !== (running(item) ? 'stop' : 'start')) return;
      clearTimeout(scenes.timer);
      const request = ++scenes.request;
      scenes.writing = true;
      S.pick.scene = item.id;
      const result = await api('scene', {
        action,
        id: item.id,
        version: item.version,
        ...(action === 'stop' ? { runId: item.run.runId } : {}),
      });
      if (lifetime.signal.aborted) return;
      scenes.writing = false;
      if (request !== scenes.request) {
        // The preview reconnected during the write. Read its state without replaying the action.
        if (scenes.visible) void refreshScenes(true);
        return;
      }
      if (result.ok) {
        scenes.items = scenes.items.map((entry) => (entry.id === item.id ? result.scene : entry));
      } else scenes.error = result.error || 'Could not confirm the result. Refresh scenes before trying again.';
      renderScene();
      scheduleScenes();
    };
    const scenePicker = (scene) => {
      const options = scenes.items
        .map((entry) => {
          const title = entry.name === entry.id ? entry.name : `${entry.name} (${entry.id})`;
          const suffix = running(entry) ? ' · ' + entry.run.status : '';
          return `<option value="${esc(entry.id)}"${entry === scene ? ' selected' : ''}>${esc(title + suffix)}</option>`;
        })
        .join('');
      const stop = running(scene);
      const stopping = scene.run?.status === 'stopping';
      const disabled = scenes.refreshing || scenes.error || stopping;
      const action = stop ? 'stop' : 'start';
      const label = stop ? 'Stop scene' : 'Start scene';
      return `<div class="tw"><select data-pick="scene" aria-label="Scene" aria-describedby="pp-scene-note">${options}</select><button class="btn${stop ? ' sec' : ''}" data-act="scene-change" value="${action}"${disabled ? ' aria-disabled="true"' : ''}>${stopping ? 'Stopping…' : label}</button></div>`;
    };
    const sceneProgress = (scene) => {
      const { run } = scene;
      if (!run) return '';
      const failed = run.status === 'failed';
      const status = run.status[0].toUpperCase() + run.status.slice(1);
      const count = run.total ? ' · ' + run.completed + ' / ' + run.total : '';
      const message = failed ? 'Check the scene in the local pack.' : run.message;
      const text = `<div role="${failed ? 'alert' : 'status'}"><b>${status}</b>${count}${message ? ' · ' + esc(message) : ''}</div>`;
      if (!running(scene)) return text;
      const value = run.total ? ` value="${run.completed}" max="${run.total}"` : '';
      return text + `<progress aria-label="Scene progress"${value}></progress>`;
    };
    const sceneContents = () => {
      const scene = selectedScene();
      const active = scenes.items.filter(running).length;
      const heading = active ? 'Scenes · ' + active + ' active' : 'Scenes';
      const refresh = `<button class="btn sec" data-act="scene-refresh" aria-label="Refresh scenes" aria-busy="${scenes.refreshing}" aria-disabled="${scenes.refreshing}">${scenes.refreshing ? 'Refreshing…' : 'Refresh'}</button>`;
      let html = `<div class="tw"><div class="path grow">${heading}</div>${refresh}</div>`;
      if (scenes.error) html += `<div role="alert">${esc(scenes.error)}</div>`;
      if (!scene) return html + (scenes.error || scenes.refreshing ? '' : 'No scenes reported by this preview.');
      html += scenePicker(scene);
      const note = [scene.packId, scene.description].filter(Boolean).join(' · ');
      html += `<div id="pp-scene-note">${esc(note)}<div class="dim">Runs in the background and can change local records. Stopping keeps changes already made.</div></div>`;
      return html + sceneProgress(scene);
    };
    const presetLink = (item) => {
      if (!item.configurationPreset) return '';
      const unavailable = item.configurationUnavailable;
      const reason = unavailable ? `<br>${esc(item.configurationReason || 'Linked configuration unavailable.')}` : '';
      return `<label class="tw"><input type="checkbox" data-preset-configuration${unavailable ? ' disabled' : ''}><span class="grow">Also apply linked configuration · ${esc(item.configurationPreset)}${reason}</span></label>`;
    };
    const currentChoice = (pending) =>
      JSON.stringify(pending.item) === JSON.stringify(selectedTweak(pending.kind)) &&
      (pending.kind !== 'preset' ||
        (pending.version === S.tweaks.version &&
          JSON.stringify(pending.context) === JSON.stringify(S.tweaks.presetContext)));
    const cancelPreset = () => {
      if (S.confirm?.kind === 'preset') S.confirm = null;
    };
    const findPreset = (input) => {
      S.presetQuery = input.value;
      S.pick.preset = undefined;
      input.defaultValue = input.value;
      // Remove the review in place. Replacing the native editor here resets the caret during typing.
      cancelPreset();
      el.body.querySelector('.pp-preset-confirm')?.remove();
      el.body.querySelector('[data-preset-results]').innerHTML = presetResults();
      delete S.html.body;
    };
    const confirmation = (pending) => {
      const preset = pending.kind === 'preset';
      const stale = !currentChoice(pending);
      const text = stale ? 'This choice changed. Review the current options and try again.' : pending.text;
      const link = preset && !stale && S.tweaksLoading === null ? presetLink(pending.item) : '';
      const disabled = S.tweaksLoading !== null ? ' disabled' : '';
      return `<div class="banner${preset ? ' pp-preset-confirm' : ''}" role="alertdialog" aria-label="Confirm local setup" aria-describedby="pp-confirm-text"><div class="grow"><span id="pp-confirm-text">${esc(text)}</span>${link}</div><button class="btn" data-act="confirm-yes"${disabled}>${stale ? 'Review changes' : esc(pending.label)}</button><button class="btn sec" data-act="confirm-no">Cancel</button></div>`;
    };
    // The failed response remains visible while the next automatic read is in flight.
    const tweaksRetry = (style) =>
      `<button class="${style}" data-act="tweaks-retry"${S.tweaksLoading === null ? '' : ' disabled aria-busy="true"'}>Retry</button>`;
    const inactiveMirage = (runtime, hint = '') => {
      if (runtime?.active === false && runtime.error)
        return (
          emptyState('Mirage is not active', esc(runtime.error)) +
          '<button class="btn" data-act="inspect-refresh">Read again</button>'
        );
      return emptyState('Mirage is not active', hint);
    };
    /* NOSONAR: single-pass routine, splitting it would change shared state */ const tweaksHtml = () => {
      const runtime = S.d.mirage;
      if (S.d.mirageMode && !runtime) return loadingState('Connecting to Mirage…', '');
      if (!runtime?.active) return inactiveMirage(runtime, 'Tweaks change the local Mirage runtime.');
      const t = S.tweaks;
      // A refresh keeps the current Tweaks (the body is aria-busy meanwhile), so an open
      // confirmation and its keyboard focus survive a newer runtime version.
      if (!t || t.runtimeOnly)
        return loadingState('Loading local setup…', 'Reading personas, permissions and scenarios.');
      if (!t.ok) return emptyState('Tweaks unavailable', esc(t.error ?? '')) + tweaksRetry('btn');
      let out = (S.confirm ? confirmation(S.confirm) : '') + presetCard(t);
      if (scenes.visible) {
        S.html.scene = sceneContents();
        out += `<div class="card pp-scene pp-choice-note">${S.html.scene}</div>`;
      }
      const choiceLabel = (item) => {
        const name = item.name ?? item.id;
        if (!item.catalogue) return name;
        const context = item.context || item.preset ? ', isolated setup' : '';
        return `${name} (${item.persona} at ${item.startPath ?? '/'}${context})`;
      };
      const choiceCard = (kind, label, items, title) => {
        if (!items.length) return '';
        const chosen = selectedTweak(kind);
        const manual = t.presetContext?.lastAppliedPreset?.via === 'manual';
        const heading = manual && t.activeScenario ? 'Last scenario' : label;
        const prefix = manual ? '·' : 'active:';
        const current =
          kind === 'scenario' && t.activeScenario
            ? ` <span class="dim">${prefix} ${esc(t.activeScenario.name ?? t.activeScenario.id)}</span>`
            : '';
        const options = items
          .map(
            (item) =>
              `<option value="${esc(item.id)}"${item === chosen ? ' selected' : ''}>${esc(choiceLabel(item))}</option>`,
          )
          .join('');
        const note = chosen.description
          ? `<div class="dim pp-choice-note" id="pp-${kind}-note">${esc(chosen.description)}</div>`
          : '';
        const described = note ? ` aria-describedby="pp-${kind}-note"` : '';
        return `<div class="card"><div class="path">${heading}${current}</div><div class="tw"><select data-pick="${kind}" aria-label="${label}"${described}>${options}</select><button class="btn" data-act="ask" data-kind="${kind}" title="${title}">Apply ${kind}</button></div>${note}</div>`;
      };
      const session = t.session?.supported ? t.session : null;
      const noPersonas =
        '<div class="dim">No local personas available.</div><button class="pp-skip" data-act="sim" data-hash="access" aria-description="Opens Mirage admin in a new tab">Manage personas in Mirage admin</button>';
      const picker = () =>
        t.personas.some((p) => p.active !== false) ? personaPickerHtml() : noPersonas + personaGroupSwitchHtml();
      if (session) {
        // This browser's own sign-in session (a cookie): not the Mirage default persona. One line says who this browser
        // is; how the portal signs in is its tooltip: the site's identity provider (the local stand-in on loopback), or
        // the local persona sign-in page when the site has no external provider.
        const idp = session.identityProvider;
        const provider = idp?.available ? idp.provider : null;
        const via = provider ? providerSignIn(provider, idp) : localSignIn(idp?.reason);
        const who = session.signedIn
          ? `Signed in as <b>${esc(session.name ?? session.contactId)}</b>`
          : '<b>Not signed in</b>';
        const override =
          session.roleSource === 'override'
            ? ' <span class="c warn" title="Set in Mirage admin: the roles of this signed-in session are overridden">Simulation override</span>'
            : '';
        const signout = session.signedIn
          ? `<button class="btn sec" data-act="signout" title="Sign out through the portal's own sign-out; other browsers keep their sessions">Sign out</button>`
          : '';
        const account = session.accountId ? ` · account ${session.accountId}` : '';
        const sessionError = session.error ? '<div class="dim">' + esc(session.error) + '</div>' : '';
        out += `<div class="card"><div class="path">Browser session</div><div class="tw who" data-idp="${provider ? 'external' : 'local'}" title="${esc(via + account)}"><span class="grow">${who} · ${esc((session.roles ?? []).join(', ') || 'no web roles')}${override}</span>${signout}</div>${sessionError}${picker()}</div>`;
        // Publishing preview (Enable / Disable preview), offered only to a contact whose web roles hold the right.
        if (session.signedIn && t.preview?.eligible) {
          const previewButton = ([value, label, title]) => {
            const pressed = t.preview.enabled === (value === 'on');
            return `<button class="${pressed ? 'on' : ''}" data-act="preview" data-v="${value}" aria-pressed="${pressed}" title="${title}">${label}</button>`;
          };
          out += `<div class="card"><div class="path">Publishing preview</div><div class="tw"><span class="seg" role="group" aria-label="Publishing preview" aria-describedby="pp-preview-note">${[
            ['on', 'On', 'This browser sees unpublished pages, snippets and web files; the page reloads'],
            ['off', 'Off', 'This browser sees published content only; the page reloads'],
          ]
            .map(previewButton)
            .join(
              '',
            )}</span><span class="dim" id="pp-preview-note">Show unpublished content in this browser. Changing this reloads the page.</span></div></div>`;
        }
      } else {
        // No sign-in sessions: the runtime persona serves every request without one.
        const current = t.identity?.contactId
          ? `Pages run as <b>${esc(t.identity.name ?? t.identity.contactId)}</b>`
          : '<b>Anonymous visitor</b>';
        const anonymous = t.identity?.contactId
          ? '<button class="btn sec" data-act="persona" data-contact="" title="Run pages without their own sign-in anonymously; pages reload">Anonymous</button>'
          : '';
        out += `<div class="card"><div class="path">Persona</div><div class="tw who"><span class="grow">${current} · ${esc((t.identity?.roles ?? []).join(', ') || 'no web roles')}</span>${anonymous}</div>${t.personasAvailable ? picker() : '<div class="dim">This Mirage does not report personas.</div>'}</div>`;
      }
      const permissionButton = ([value, label]) => {
        const title =
          value === 'enforce'
            ? 'Apply table permissions, web roles and scopes'
            : 'Sandbox: every identity may read and write all local tables';
        return `<button class="${t.permissionMode === value ? 'on' : ''}" data-act="permissions" data-v="${value}" aria-pressed="${t.permissionMode === value}" title="${title}">${label}</button>`;
      };
      const PERMISSION_SOURCE = {
        exported: 'Rules from your sources',
        configured: 'Rules set in Mirage admin',
        combined: 'Rules from your sources and Mirage admin',
      };
      const permissionSource = PERMISSION_SOURCE[t.permissionSource]
        ? `<span class="dim">${PERMISSION_SOURCE[t.permissionSource]}</span>`
        : '';
      out += `<div class="card"><div class="path">Table permissions</div><div class="tw"><span class="seg" role="group" aria-label="Table permissions" aria-describedby="pp-permissions-note">${[
        ['enforce', 'Enforce'],
        ['permissive', 'Permissive'],
      ]
        .map(permissionButton)
        .join(
          '',
        )}</span>${permissionSource}</div><div class="dim" id="pp-permissions-note">Permissive lets every visitor read and write all local tables. Changing modes reloads the page.</div></div>`;
      out += choiceCard('scenario', 'Scenario', t.scenarios, 'Review the scenario before applying it');
      return out;
    };

    // The Mirage tab: the runtime this page runs on and the Mirage admin pages for it, as the panel's rows.
    const MIRAGE_ICON = {
      runtime: ['sim', 'Local Mirage runtime'],
      diagnostics: ['alert', 'Runtime findings'],
      requests: ['swap', 'Requests of this page'],
      policy: ['shield', 'Content policy'],
      identity: ['user', 'Personas and permissions'],
      setting: ['setup', 'Site settings and content snippets'],
      administration: ['grid', 'Mirage admin'],
      address: ['link', 'Page address'],
      table: ['table', 'Table records'],
    };
    const mirageRow = (name, { kind, sub = '', path = '', what = '', chips = '', hash, act, title, acts = '' }) => {
      const subLine = path
        ? `<div class="sub path"><bdi>${esc(path)}</bdi></div>`
        : sub && `<div class="sub">${esc(sub)}</div>`;
      const whatTag = what ? '<span class="what">' + esc(what) + '</span>' : '';
      const body = `<div class="name"><span>${esc(name)}</span>${whatTag}${chips}</div>${subLine}`;
      const target = hash === undefined ? `data-act="${act}"` : `data-act="sim" data-hash="${esc(hash)}"`;
      const main =
        act || hash !== undefined
          ? `<button class="main" ${target} title="${esc(title)}" aria-description="Opens Mirage admin in a new tab">${body}</button>`
          : `<div class="main">${body}</div>`;
      // Both targets open the same page. Give the whole destination a single keyboard stop.
      const open =
        act || hash !== undefined
          ? `<span class="ib" ${target} aria-hidden="true" title="${esc(title)}">${icon('sim')}</span>`
          : '';
      return `<div class="row wrapt">${icoIcon(...(MIRAGE_ICON[kind] ?? ['sim', 'Mirage']))}${main}<div class="acts">${acts}${open}</div></div>`;
    };
    // Loopback confinement of local pages (an opt-in Content-Security-Policy) and its exceptions; null when unknown.
    const contentPolicyText = (s) => {
      if (typeof s.confinePortalPages !== 'boolean') return null;
      if (!s.confinePortalPages) return 'Not confined: pages carry only the headers their site settings define';
      const plural = s.externalFrameOrigins === 1 ? '' : 's';
      const frames = s.externalFrameOrigins
        ? `${s.externalFrameOrigins} online embed origin${plural} allowed`
        : 'no online embedded content';
      return `Confined to loopback · external assets ${s.externalAssets ? 'allowed' : 'blocked'} · ${frames}`;
    };
    const mirageHtml = () => {
      const runtime = S.d.mirage;
      if (!runtime) return loadingState('Connecting to Mirage…', '');
      if (!runtime.active) return inactiveMirage(runtime);
      // The runtime's Tweaks read adds rows (content policy, records) above others: until it answered, the tab waits, so
      // a row is never replaced under the pointer between pressing and releasing a button.
      const t = S.tweaks?.ok ? S.tweaks : null;
      if (!t && (S.tweaksLoading !== null || (runtime.loading && !runtime.version)))
        return loadingState('Reading the Mirage runtime…', '');
      // The pushed runtime status is the current one; the Tweaks read adds what it alone reports (content policy).
      const s = {
        ...t?.status,
        ...Object.fromEntries(Object.entries(runtime.status ?? {}).filter(([, value]) => value != null)),
      };
      const diagnostics = Number(s.diagnostics?.total ?? s.diagnostics ?? 0);
      const reload =
        (s.reloading ? '<span class="c warn">reloading sources</span>' : '') +
        (s.pendingReload ? '<span class="c warn">' + pendingReloadText(s) + '</span>' : '') +
        failedReloadChip(s.failedReload);
      const policy = contentPolicyText(s);
      const id = pageRecordId();
      const rows = [
        mirageRow(s.site ?? S.d.site, {
          kind: 'runtime',
          what: s.format ?? 'portal source',
          sub: s.revision == null ? '' : `revision ${s.revision}`,
          chips: reload,
        }),
        mirageRow('Diagnostics', {
          kind: 'diagnostics',
          chips: `<span class="c ${diagnostics ? 'warn' : 'muted'}">${diagnostics}</span>`,
          hash: 'activity?tab=findings',
          title: 'Open the findings of this runtime in Mirage admin',
        }),
        mirageRow('Requests for this page', {
          kind: 'requests',
          sub: location.pathname,
          hash: `audit?path=${encodeURIComponent(location.pathname)}`,
          title: 'Open the requests this page made in Mirage admin',
        }),
        policy &&
          `<div data-policy="${s.confinePortalPages ? 'confined' : 'open'}">${mirageRow('Content policy', {
            kind: 'policy',
            sub: policy,
            hash: 'connection',
            title: 'Change the content policy of local pages in Mirage admin',
          })}</div>`,
        mirageRow('Personas & permissions', {
          kind: 'identity',
          hash: 'access',
          title: 'Edit personas, web roles and table permissions in Mirage admin',
        }),
        mirageRow('Settings & snippets', {
          kind: 'setting',
          hash: 'portal',
          title: 'Edit site settings and content snippets in Mirage admin',
        }),
        mirageRow('Administration', { kind: 'administration', act: 'admin', title: 'Open Mirage admin' }),
        mirageRow('Local URL', {
          kind: 'address',
          path: location.href,
          acts: `<button class="ib" data-act="copypage" title="Copy the local address of this page">${icon('copy')}</button>`,
        }),
      ];
      const unavailable =
        S.tweaks && !t
          ? `<div class="banner" role="status"><span class="grow">Some runtime details could not be loaded.</span>${tweaksRetry('btn sec')}</div>`
          : '';
      const records = rgroup('mirage-records', 'Records', t?.tables ?? [], (table) =>
        mirageRow(table, {
          kind: 'table',
          sub: id ? 'at this page’s record' : '',
          hash: recordsHash(table),
          title: `Open the ${table} records${id ? ' at this page’s id' : ''} in Mirage admin`,
        }),
      );
      return rows.filter(Boolean).join('') + unavailable + records;
    };

    const issueKind = (p) => {
      if (p.type === 'http' || p.type === 'failed') return ['request', 'bad'];
      if (['deploy', 'baseline', 'note', 'warning'].includes(p.type)) return [p.type, 'warn'];
      return ['error', 'bad'];
    };
    const issueRow = (p) => {
      const kind = issueKind(p);
      const line = p.line ? ':' + p.line : '';
      const where = p.rel ? `${p.rel}${line}` : (p.where ?? '');
      const status = p.status ? `<span class="c bad">${p.status}</span>` : '';
      const localBadge =
        p.rel && p.type !== 'deploy' && p.type !== 'note'
          ? '<span class="c info" title="Comes from one of your local files">local</span>'
          : '';
      const count = p.count > 1 ? `<span class="c act">${p.count} times</span>` : '';
      const main = `<div class="name"><span>${hl(p.text)}</span>${status}${localBadge}${count}</div><div class="sub">${hl(where)}</div>`;
      const mainLine = p.line ? ' at line ' + p.line : '';
      const timeTag = p.at ? `<span class="time">${clock(p.at)}</span>` : '';
      const mainHtml = p.rel
        ? `<button class="main" data-act="open" title="Open ${esc(baseName(p.rel))} in the editor${mainLine}">${main}</button>`
        : `<div class="main">${main}</div>`;
      // A message that explains a raw error copies the raw error, for a bug report or a search.
      return `<div class="row wrapt" data-rel="${esc(p.rel ?? '')}" data-line="${p.line ?? ''}" data-col="${p.col ?? ''}" data-text="${esc(p.detail ?? p.text)}">
        ${ico(kind[0], kind[1])}
        ${mainHtml}
        ${timeTag}
        <div class="acts"><button class="ib" data-act="copytext" title="${p.detail ? 'Copy the Git error' : 'Copy the message'}">${icon('copy')}</button></div>
      </div>`;
    };
    const issuesHtml = () => {
      const d = S.d;
      const keep = (p) =>
        (!S.ui.localOnly || p.rel) &&
        (!S.q ||
          matches(p.text, p.rel, p.where, p.status, p.type, p.line && `${p.rel}:${p.line}`, p.at && clock(p.at)));
      const deploy = d.needsDeploy.map((n) => ({ type: 'deploy', text: n.reason, rel: n.rel })).filter(keep);
      const notes = d.notes
        .filter((n) => n.kind !== 'baseline')
        .map((n) => ({ type: 'note', text: n.reason, rel: n.rel }))
        .filter(keep);
      const baseline = d.notes
        .filter((n) => n.kind === 'baseline')
        .map((n) => ({ type: 'baseline', text: n.reason, detail: n.detail }))
        .filter(keep);
      const errors = d.problems.filter((p) => p.type === 'error' || p.type === 'console').filter(keep);
      const net = d.problems.filter((p) => p.type === 'http' || p.type === 'failed').filter(keep);
      const warnings = d.problems.filter((p) => p.type === 'warning').filter(keep);
      const lists =
        rgroup('deploy', 'Needs deployment or a source fix', deploy, issueRow) +
        rgroup('baseline', 'Comparison unavailable', baseline, issueRow) +
        rgroup('notes', 'Changes not applied on this page', notes, issueRow) +
        rgroup('errors', 'JavaScript errors', errors, issueRow) +
        rgroup('warnings', 'Console warnings', warnings, issueRow) +
        rgroup('net', 'Failed requests', net, issueRow);
      return (
        lists ||
        emptyState(
          S.q || S.ui.localOnly ? 'Nothing matches' : 'No issues on this page',
          S.q || S.ui.localOnly
            ? 'Clear the filter to see everything.'
            : 'JavaScript errors, failed requests and changes that need deployment show up here.',
        )
      );
    };

    const activityKind = (a) => {
      if (a.type === 'fault') return ['error', 'bad'];
      if (a.type === 'signin' || a.type === 'action') return [a.type, a.failed ? 'bad' : ''];
      if (a.type === 'dialog' || a.type === 'deploy') return [a.type, 'warn'];
      if (a.type === 'switch') return ['switch', ''];
      return a.how === 'css' ? ['style-swap', ''] : ['save', ''];
    };
    const activityHtml = () => {
      const rows = S.d.activity
        .filter((a) => !S.q || matches(a.text, a.type, clock(a.at), (a.files ?? []).join(' ')))
        .map((a) => {
          const kind = activityKind(a);
          const files = a.files?.length ? `<div class="sub">${hl(a.files.join(', '))}</div>` : '';
          return `<div class="row wrapt">${ico(kind[0], kind[1])}<div class="main"><div class="name"><span>${hl(a.text)}</span></div>${files}</div><span class="time">${clock(a.at)}</span></div>`;
        });
      return (
        rows.join('') ||
        (S.q
          ? emptyState('Nothing matches', 'Clear the filter to see all activity.')
          : emptyState('Nothing happened yet', 'Saves, reloads and switches of this session are listed here.'))
      );
    };

    const catalogMatches = () => {
      if (!S.q) return S.catalog;
      const q = S.q.toLowerCase();
      const exact = [],
        prefixes = [],
        other = [];
      for (const c of S.catalog) {
        if (!matches(c.title, c.url, c.rel)) continue;
        const url = (c.url ?? '').toLowerCase();
        const names = [
          url,
          url.replace(/^\/|\/$/g, ''),
          (c.title ?? '').toLowerCase(),
          baseName(c.rel ?? '').toLowerCase(),
        ];
        if (names.includes(q)) exact.push(c);
        else if (names.some((name) => name.startsWith(q))) prefixes.push(c);
        else other.push(c);
      }
      return exact.concat(prefixes, other);
    };
    const exploreHtml = () => {
      if (S.catalogLoading !== null)
        return loadingState(
          'Reading the source catalogue…',
          S.d.modelDriven
            ? 'Finding tables, forms, views and web resources.'
            : 'Finding pages, files, templates and snippets.',
        );
      if (S.catalogError)
        return (
          emptyState('Source catalogue unavailable', esc(S.catalogError)) +
          '<button class="btn" data-act="catalog-retry">Retry</button>'
        );
      if (!S.catalog) return loadingState('Reading the source catalogue…', '');
      const found = catalogMatches();
      const start = S.catalogOffset;
      const end = Math.min(start + RUNTIME_LIMIT, found.length);
      const rows = found.slice(start, end).map((c) => {
        const kind = c.t === 'page' ? 'page' : fileKind(c);
        const sub = [c.url, c.rel].filter(Boolean).join(' · ');
        const isPage = c.t === 'page';
        const goButton =
          c.url && c.rel && !isPage
            ? `<button class="ib" data-act="go" title="Go to ${esc(c.url)}">${icon('go')}</button>`
            : '';
        const label = c.title || shortName(c.rel);
        const openTitle = `Open ${esc(label)} in the editor`;
        return `<div class="row" data-rel="${esc(c.rel ?? '')}" data-path="${esc(c.path ?? '')}" data-url="${esc(c.url ?? '')}" data-label="${esc(label)}">
          ${ico(kind, '', label)}
          <button class="main" data-act="${isPage || !c.rel ? 'go' : 'open'}" title="${isPage || !c.rel ? `Go to ${esc(c.url)}` : openTitle}">
            <div class="name"><span>${hl(label)}</span>${isPage || !c.rel ? icon('go') : ''}</div>${pathLine(sub, hl(displayPath(sub)))}
          </button>
          <div class="acts">
            ${goButton}
            <button class="ib" data-act="${c.rel ? 'copy' : 'copyurl'}" aria-label="Copy the ${c.rel ? 'file path' : 'address'} of ${esc(c.rel || c.url)}" title="Copy the ${c.rel ? 'file path' : 'address'}">${icon('copy')}</button>
          </div>
        </div>`;
      });
      const paged = found.length > RUNTIME_LIMIT;
      let head = '';
      if (paged) {
        head = `<div class="filters"><span role="status">${start + 1} to ${end} of ${found.length}</span><span class="grow"></span>
          <button class="btn" data-act="catalog-page" data-offset="${start - RUNTIME_LIMIT}"${start ? '' : ' disabled'}>Previous</button>
          <button class="btn" data-act="catalog-page" data-offset="${end}"${end < found.length ? '' : ' disabled'}>Next</button></div>`;
      } else if (found.length && found.length < S.catalog.length) {
        head = `<div class="filters"><span class="lbl2">Matches</span><span class="n dimn">${found.length}</span></div>`;
      }
      const next =
        end < found.length
          ? `<button class="morebtn" data-act="catalog-page" data-offset="${end}">Next results</button>`
          : '';
      return (
        head +
        (rows.join('') + next ||
          emptyState(
            'Nothing found',
            S.d.modelDriven
              ? 'Try a table, form, view or web resource name.'
              : 'Try part of a page address, a file name or a template name.',
          ))
      );
    };

    const diffHtml = () => {
      const f = S.diff;
      if (f.loading)
        return (
          `<div class="dhead"><button class="ib" data-act="closediff" title="Back (Esc)">${icon('back')}</button><span class="t">${esc(baseName(f.rel))}</span></div>` +
          loadingState('Comparing sources…', 'You can go back while the comparison runs.')
        );
      const counts = f.ok ? `<b class="plus">+${f.added}</b> <b class="minus">&minus;${f.removed}</b>` : '';
      const head = `<div class="dhead"><button class="ib" data-act="closediff" title="Back (Esc)">${icon('back')}</button><span class="t" title="${esc(f.rel)}">${esc(baseName(f.rel))}</span>
        <span class="lbl2">local vs ${esc(f.against ?? '')}</span><span class="grow"></span>${counts}
        <button class="ib" data-act="open" data-rel="${esc(f.rel)}" title="Open ${esc(baseName(f.rel))} in the editor">${icon('code')}</button></div>`;
      if (!f.ok) return head + emptyState('Cannot compare', esc(f.error ?? ''));
      if (!f.lines.length)
        return (
          head +
          (f.rawEqual === false
            ? emptyState(
                'No line difference',
                'Raw bytes differ, including BOM or newline formatting. The line comparison normalizes that formatting.',
              )
            : emptyState('No difference', `The local file has the same content as the ${esc(f.against)} version.`))
        );
      let firstLocal = true;
      const diffLine = ([t, a, b, s]) => {
        if (t === '@') return `<div class="dl g"><span>${esc(s)}</span></div>`;
        let tone = '';
        if (t === '+') tone = 'a';
        else if (t === '-') tone = 'r';
        const target = t !== '-' && b ? ` data-act="open" data-rel="${esc(f.rel)}" data-line="${b}"` : '';
        const line = `<i>${a ?? ''}</i><i>${b ?? ''}</i><span>${t}${esc(s)}</span>`;
        const tabStop = firstLocal ? 0 : -1;
        if (target) firstLocal = false;
        return target
          ? `<button class="dl ${tone}"${target} tabindex="${tabStop}" title="Open line ${b} in the editor"><span class="sr">Open local line ${b} in the editor</span>${line}</button>`
          : `<div class="dl ${tone}">${line}</div>`;
      };
      const lines = f.lines.map(diffLine).join('');
      return (
        head +
        (firstLocal
          ? ''
          : '<div class="sub group-note">Use Up or Down to select a local line and Enter to open it.</div>') +
        `<div class="difft">${lines}</div>${f.truncated ? '<div class="sub group-note">The comparison is long; only its beginning is shown.</div>' : ''}`
      );
    };

    // ---- render
    /**
     * Brings `from` to the markup of `to` while keeping every node that did not change: a status tick that changes one
     * row must not replace the element under the pointer (the browser would drop its tooltip and :hover) or the
     * focused one. A form control whose markup changed is replaced, so it shows the drawn state, as before.
     */
    /** Gives `a` the attributes of `b`, touching only those that differ. */
    const morphAttributes = (a, b) => {
      // getAttributeNames is a copy: removing while iterating it skips nothing.
      for (const name of a.getAttributeNames()) if (!b.hasAttribute(name)) a.removeAttribute(name);
      for (const { name, value } of b.attributes) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
    };
    const morph = (from, to) => {
      const next = [...to.childNodes];
      next.forEach((b, i) => {
        const a = from.childNodes[i];
        if (!a) from.append(b);
        else if (a.isEqualNode(b)) return;
        else if (a.nodeType === 3 && b.nodeType === 3) a.data = b.data;
        else if (a.nodeType !== 1 || a.nodeName !== b.nodeName || /^(?:INPUT|TEXTAREA|SELECT)$/.test(a.nodeName))
          a.replaceWith(b);
        else {
          morphAttributes(a, b);
          morph(a, b);
        }
      });
      while (from.childNodes.length > next.length) from.lastChild.remove();
    };
    const set = (key, node, html) => {
      if (S.html[key] === html) return false;
      S.html[key] = html;
      const active = root.activeElement;
      const identity = (item) => {
        const row = item.closest('[data-rel],[data-panel-persona-row],[data-group]');
        return row ? JSON.stringify({ ...row.dataset }) : '';
      };
      const focused =
        active && node.contains(active)
          ? { tag: active.tagName, data: { ...active.dataset }, id: active.id, row: identity(active) }
          : null;
      const parsed = document.createElement('template');
      parsed.innerHTML = html;
      morph(node, parsed.content);
      const same = (item) =>
        !item.disabled &&
        item.tagName === focused.tag &&
        item.id === focused.id &&
        identity(item) === focused.row &&
        Object.entries(focused.data).every(([key, value]) => item.dataset[key] === value);
      // A focused element that was kept as it was stays focused; otherwise focus moves to the one that now stands for it.
      if (focused && !(active.isConnected && same(active))) {
        const replacement = [...node.querySelectorAll('button,input,select,summary,a,[tabindex]')].find(same);
        (replacement ?? el.tabs.querySelector('[aria-selected=true]'))?.focus({ preventScroll: true });
      }
      return true;
    };
    // Refresh, select an element, and expand or collapse every group: icon buttons with their action as name.
    const inspectToolButtons = () => {
      const pickTitle = S.pickingElement
        ? 'Stop selecting (Esc)'
        : 'Select an element on the page to see its form, column or template and its source file';
      const pick = `<button class="ib${S.pickingElement ? ' on' : ''}" data-act="inspect-pick" aria-pressed="${S.pickingElement}" aria-label="Select an element" title="${pickTitle}">${icon('locate')}</button>`;
      const [foldValue, foldLabel, foldTitle, foldIcon] = S.inspectAnyClosed
        ? ['open', 'Expand all', 'Expand all groups', 'expand']
        : ['closed', 'Collapse all', 'Collapse all groups', 'collapse'];
      const fold = S.inspectGroups
        ? `<button class="ib" data-act="inspect-fold" data-v="${foldValue}" aria-label="${foldLabel}" title="${foldTitle}">${icon(foldIcon)}</button>`
        : '';
      return `<button class="ib" data-act="inspect-refresh" aria-label="Refresh inspection" title="Refresh inspection: re-read your local sources and what the page shows now">${icon('reload')}</button>${pick}${fold}`;
    };
    /* NOSONAR: single-pass routine, splitting it would change shared state */ const render = () => {
      if (lifetime.signal.aborted) return;
      const d = S.d;
      if (!d) return;
      // The elements that load files are looked up again for each draw: the page may have changed them.
      loaders = null;
      const ui = S.ui;
      if (!ui.open || ui.hidden || ui.tab !== 'tweaks' || !d.mirage?.active) cancelPreset();
      syncScenes();
      if (S.searchTab !== ui.tab) {
        if (S.searchTab) S.queries.set(S.searchTab, el.input.value);
        S.searchTab = ui.tab;
        el.input.value = S.queries.get(ui.tab) ?? '';
        updateQuery(el.input.value);
      }
      const localOnly = sourcesOnly(d);
      const errs = d.problems.filter((p) => p.type === 'error' || p.type === 'console').length;
      const warns = d.needsDeploy.length + d.notes.length + d.problems.filter((p) => p.type === 'warning').length;
      const net = d.problems.filter((p) => p.type === 'http' || p.type === 'failed').length;
      wrap.className = `wrap${ui.open ? ' open' : ''}${ui.hidden ? ' hidden' : ''}${ui.large ? ' large' : ''}${d.caution ? ' caution' : ''}`;
      host.dataset.mode = d.online ? 'online' : 'local';
      host.dataset.overrides = String(d.items.length);
      host.dataset.issues = String(warns + errs + net);
      // A model-driven project names itself by its app or project (siteLabel), not by its file name.
      const siteName = d.siteLabel || d.site;
      host.dataset.label = `${d.site} @ ${d.env}`;
      // The drawn local runtime state: a failed read is distinguishable from a runtime that is still being read.
      let runtimeState = '';
      if (d.mirage?.active) runtimeState = 'active';
      else if (d.mirage?.error) runtimeState = 'failed';
      else if (d.mirage) runtimeState = 'inactive';
      host.dataset.runtime = runtimeState;
      if (ui.open && !ui.hidden) place();
      let dotState = ' paused';
      if (d.online) dotState = ' off';
      else if (d.mirageMode || d.live) dotState = '';
      let dotTitle = 'live reload is off';
      if (d.mirageMode) dotTitle = 'Mirage renders your local sources and reloads the page when they change';
      else if (d.online) dotTitle = 'overrides are off';
      else if (d.live) dotTitle = 'live reload is on';
      const dot = `<span class="dot${dotState}" title="${dotTitle}"></span>`;
      const real = d.caution ? '<span class="real" title="this environment holds real data">REAL DATA</span>' : '';
      // which checkout state the overlay serves: branch, HEAD commit and the comparison baseline
      const git = d.git ?? {};
      const gitLabel = git.branch ?? (git.commit ? git.commit.slice(0, 7) : null);
      let baselineText = 'no Git baseline';
      if (git.baseline?.available) {
        const pinned = git.baseline.pinned ? ` pinned at ${(git.baseline.commit ?? '').slice(0, 7)}` : '';
        baselineText = `baseline ${git.baseline.requested}${pinned}`;
      }
      let gitTitle = baselineText;
      if (gitLabel) {
        const head = git.detached ? 'detached HEAD' : `branch ${git.branch}`;
        const moved = git.headMoved ? ' · HEAD differs from the comparison baseline' : '';
        gitTitle = `${head} @ ${(git.commit ?? '').slice(0, 7)} · ${baselineText}${moved}`;
      }
      let branch = '';
      if (gitLabel) {
        const movedFromBaseline = git.headMoved && git.baseline?.pinned;
        branch = `<span class="branch${movedFromBaseline ? ' moved' : ''}" title="${esc(gitTitle)}">${icon('branch')}<span>${esc(gitLabel)}${movedFromBaseline ? ' · moved' : ''}</span></span>`;
      }
      const overrideCount =
        d.online || d.mirageMode || !d.items.length
          ? ''
          : `<span class="n ok" title="${d.items.length} overrides on this page">${d.items.length}</span>`;
      const warnTitle = d.mirageMode
        ? 'source notes or runtime issues'
        : `${warns} source notes, deployment limitations or console warnings`;
      const warnCount = warns ? `<span class="n warn" title="${warnTitle}">${warns}</span>` : '';
      const errorLabel = errs === 1 ? 'error' : 'errors';
      const requestLabel = net === 1 ? 'request' : 'requests';
      const errorCount =
        errs + net
          ? `<span class="n err" title="${errs} JavaScript ${errorLabel}, ${net} failed ${requestLabel}">${errs + net}</span>`
          : '';
      const pendingTitle = d.mirageMode
        ? 'source changes are being applied by Mirage'
        : 'sources or baseline changed since this page loaded';
      const pendingMark =
        d.pending.length || d.pendingBaseline
          ? `<span class="n warn" title="${pendingTitle}">${icon('reload')}</span>`
          : '';
      set(
        'pill',
        el.pill,
        `${dot}<b>${d.online ? 'ONLINE' : 'LOCAL'}</b><span class="lbl" title="${esc(siteName)} @ ${esc(d.env)}">${esc(siteName)}</span>${real}${branch}
         ${overrideCount}
         ${warnCount}
         ${errorCount}
         ${pendingMark}`,
      );
      // a save that just arrived: say so even while the panel is closed or hidden
      if (d.lastChange && d.lastChange.at !== S.flashed) {
        const fresh = d.now - d.lastChange.at < 8000;
        S.flashed = d.lastChange.at;
        try {
          sessionStorage.setItem('paqvilo:last-change:' + d.token, String(S.flashed));
        } catch {
          /* optional toast deduplication */
        }
        if (fresh && !d.online && d.lastChange.how !== 'skipped') {
          let changeVerb = 'Saved';
          if (d.lastChange.how === 'css') changeVerb = 'Styles swapped';
          else if (d.lastChange.how === 'reload') changeVerb = 'Reloaded';
          const names =
            d.lastChange.files.slice(0, 2).map(baseName).join(', ') +
              (d.lastChange.files.length > 2 ? ` +${d.lastChange.files.length - 2}` : '') ||
            (d.lastChange.baselineChanged ? 'Git baseline updated' : '');
          float(`${changeVerb} &middot; ${esc(names)}`);
        }
      }
      const xray = document.getElementById('paqvilo-xray')?.__px;
      const currentInspection = d.inspection ?? d.mirage;
      const inspected =
        currentInspection?.active && S.inspect && S.inspect.version >= currentInspection.version ? S.inspect : null;
      xray?.update(
        {
          ...d,
          ui,
          inspectionLoading: S.inspectLoading !== null || inspectionPending(currentInspection),
          inspectionError: inspected?.error,
        },
        inspected?.report ?? null,
      );
      if (xray?.enabled) ensureInspect();
      if (S.pendingTarget && (!ui.open || ui.hidden || !targetAvailable(S.pendingTarget))) {
        S.pendingTarget = null;
        resetTarget();
      }
      if (ui.hidden) return;
      if (!ui.open) {
        place();
        return;
      }
      let selectionMarkup = '';
      if (S.selectedElement)
        selectionMarkup = `<details class="selection-summary" data-selected-identity data-disclosure="selected-summary"${ui.tab === 'runtime' ? ' open' : ''}><summary class="gh" data-focus-key="selected-summary">${icon('right')}<span class="sr">Selected:</span><span class="sel-head"><span class="eyebrow">${esc(S.selectedIdentity?.kind || 'Selected element')}</span><span class="sel-name">${esc(S.selectedIdentity?.title || S.selectedElement.tag || 'element')}</span></span>${renderInspectionEvidence(S.selectedIdentity?.evidence, { part: 'headline', context: 'panel' })}</summary><button class="ib selection-clear" data-act="selection-clear" data-focus-key="selection-clear" aria-label="Clear selection" title="Deselect the element and remove its highlight on the page">${icon('close')}</button>${renderInspectionEvidence(S.selectedIdentity?.evidence, { context: 'panel' })}${document.getElementById('paqvilo-xray')?.__px?.piercedMarkup?.() ?? ''}</details>`;
      else if (S.selectionReason === 'anchor-detached')
        selectionMarkup =
          '<div class="selection-summary" role="status">The page replaced this element. Select it again.</div>';
      const disclosures = [...selectionHost.querySelectorAll('details[data-disclosure]')].map((item) => [
        item.dataset.disclosure,
        item.open,
      ]);
      // A tab switch decides the selection's fold again; on one tab, the user's fold stays.
      const selectionTabChanged = S.selectionTab !== ui.tab;
      S.selectionTab = ui.tab;
      if (set('selection', selectionHost, selectionMarkup)) {
        const title = selectionHost.querySelector('.sel-name');
        const owner = selectionHost.querySelector('[data-evidence-role=owner] .name > span:first-child');
        if (title && owner) title.classList.toggle('repeated', owner.textContent === title.textContent);
        for (const [key, open] of disclosures) {
          if (selectionTabChanged && key === 'selected-summary') continue;
          const item = [...selectionHost.querySelectorAll('[data-disclosure]')].find(
            (node) => node.dataset.disclosure === key,
          );
          if (item) item.open = open;
        }
      }
      const localClass = d.online ? '' : 'on live';
      const onlineClass = d.online ? 'on online' : '';
      const liveClass = d.live ? 'on' : 'warn';
      const liveState = d.live
        ? 'on: local changes can refresh styles or reload the page'
        : 'off: reload the page yourself';
      const liveIcon = icon(d.live ? 'bolt' : 'pause');
      // What each side serves: the session's overrides switched on or off (session.bypass, or the model-driven overlay's
      // online flag), for every tab of this target in this browser. The environment's name stays out: the header shows
      // it, and a name such as "local" reads badly in a sentence.
      const env = esc(d.env);
      const key = esc(d.keys.mode);
      const [localTip, onlineTip] = d.modelDriven
        ? [
            `Load web resources from your local Solution files in all tabs of this app (${key})`,
            `Load the deployed web resources, without your local files. All tabs of this app switch (${key})`,
          ]
        : [
            `Show all tabs of this site with your local files applied (${key})`,
            `Show the site as deployed, without your local files. All tabs of this site switch (${key})`,
          ];
      // Against a local Mirage (portal or model-driven local simulation) Online would show the same local sources.
      const modeSwitch = localOnly
        ? ''
        : `<span class="seg" role="group" aria-label="Source mode"><button class="${localClass}" data-act="mode" data-v="local" aria-pressed="${!d.online}" title="${localTip}">Local</button><button class="${onlineClass}" data-act="mode" data-v="online" aria-pressed="${Boolean(d.online)}" title="${onlineTip}">Online</button></span>`;
      // Mirage reloads portal pages itself; a model-driven local simulation still reloads through Lense.
      const liveButton = d.mirageMode
        ? ''
        : `<button class="ib ${liveClass}" data-act="live" aria-label="Live reload" aria-pressed="${Boolean(d.live)}" title="Live reload is ${liveState}">${liveIcon}</button>`;
      const setupLink = d.setupUrl
        ? `<a class="ib" href="${esc(d.setupUrl)}" target="_blank" rel="noopener noreferrer" title="Project setup: sources, sites and browser (opens in a new tab)" aria-label="Project setup">${icon('setup')}</a>`
        : '';
      const simLink = d.mirageMode
        ? `<a class="ib" href="/_sim/" target="_blank" rel="noopener noreferrer" title="Manage data and personas" aria-label="Manage data and personas">${icon('sim')}</a>`
        : '';
      set(
        'head',
        el.head,
        `<div class="ident"><div>${dot}<span class="brand">paqvilo</span>${real}</div><div class="where" title="${esc(siteName)} @ ${env}"><span class="tag">${esc(siteName)}</span><span class="tag env">${env}</span></div></div>
         <div class="ctl">${modeSwitch}${liveButton}
         <button class="ib" data-act="xray" title="X-ray: highlight page elements and show the source file of each (Alt+Shift+X)" aria-label="Toggle Lense X-ray" aria-pressed="${Boolean(document.getElementById('paqvilo-xray')?.__px?.enabled)}">${icon('xray')}</button>
         ${setupLink}
         ${simLink}
         <button class="ib" data-act="size" title="${ui.large ? 'Smaller panel' : 'Larger panel'}">${icon('size')}</button>
         <button class="ib" data-act="hide" title="Hide everything (${d.keys.hide})">${icon('hide')}</button>
         <button class="ib" data-act="close" title="Collapse (${d.keys.panel} or Esc)">${icon('down')}</button></div>`,
      );
      const inspection = d.inspection ?? d.mirage;
      const issueTone = errs + net ? 'err' : 'warn';
      const tabCount = {
        overrides: d.items.length ? `<span class="n ok">${d.items.length}</span>` : '',
        runtime: '',
        tweaks: '',
        issues: warns + errs + net ? `<span class="n ${issueTone}">${warns + errs + net}</span>` : '',
        activity: '',
        explore: '',
      };
      const targetGroups = [
        [
          'Local runtimes',
          (t) => /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(t.origin) && !t.caution,
        ],
        ['Remote', (t) => !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(t.origin) && !t.caution],
        ['Caution · REAL DATA', (t) => t.caution],
      ]
        .map(([name, keep]) => {
          const options = S.targets
            .map((target, index) => {
              if (!keep(target)) return '';
              const selected = target.origin === location.origin ? 'selected' : '';
              return `<option value="${index}" ${selected}>${esc(target.siteName)} @ ${esc(target.envName)}</option>`;
            })
            .join('');
          return options ? `<optgroup label="${name}">${options}</optgroup>` : '';
        })
        .join('');
      const pendingTarget = S.pendingTarget;
      const realNote = pendingTarget?.caution ? ' (REAL DATA)' : '';
      const confirmBox = pendingTarget
        ? `<div class="target-confirm" role="alertdialog" aria-labelledby="paqvilo-target-title"><p id="paqvilo-target-title">Open ${esc(pendingTarget.siteName)} @ ${esc(pendingTarget.envName)}${realNote}? Browser actions can change live data.</p><button class="btn sec" data-target-cancel>Cancel</button> <button class="btn" data-target-confirm>Confirm</button></div>`
        : '';
      set(
        'targets',
        el.targets,
        `<label for="paqvilo-target">${d.modelDriven ? 'App' : 'Portal'} / environment</label><select id="paqvilo-target">${targetGroups}</select><button data-target-go class="btn" aria-busy="${Boolean(S.targetSwitching)}" title="Open the selected environment in this tab" ${S.targetSwitching ? 'aria-disabled="true"' : 'disabled'}>${S.targetSwitching ? 'Opening…' : 'Go'}</button>${confirmBox}`,
      );
      syncTargetChoice();
      const gitMoved = git.headMoved && git.baseline?.pinned ? ' moved' : '';
      const gitHead = gitLabel
        ? `<span class="branch${gitMoved}" title="${esc(gitTitle)}">${icon('branch')}<span>${esc(gitLabel)} <span class="commit">@ ${esc((git.commit ?? '').slice(0, 7))}</span></span></span>`
        : '<span class="grow"></span>';
      // One chip says that there is no baseline; Issues says why and what to do, when it has a note on it.
      const baselineWhy = d.notes.some((note) => note.kind === 'baseline') ? ' Issues says why there is none.' : '';
      const baselineNeeds = d.modelDriven
        ? 'Edited markers and the changed vs Git choice need a Git baseline.'
        : 'Edited markers, template and snippet changes and the changed vs Git choice need a Git baseline.';
      // A model-driven app without local web resources has nothing a baseline would compare.
      let gitBaseline = git.baseline?.available
        ? `<span class="commit" title="${esc(baselineText)}">baseline ${esc((git.baseline.commit ?? '').slice(0, 7))}</span>`
        : `<span class="commit" title="${baselineNeeds}${baselineWhy}">No Git baseline</span>`;
      if (!git.baseline?.available && d.modelDriven && !d.stats?.webFiles) gitBaseline = '';
      set('git', el.git, d.mirageMode ? '' : gitHead + gitBaseline);
      // Only a target other than this one is a choice; with none the row is noise.
      el.targets.hidden =
        d.capabilities?.targets === false || !S.targets.some((target) => target.origin !== location.origin);
      el.git.hidden = d.capabilities?.git === false;
      set(
        'tabs',
        el.tabs,
        TABS.filter(([id]) => availableTab(id, d))
          .map(
            ([id, label]) =>
              `<button class="tab${ui.tab === id ? ' on' : ''}" data-act="tab" data-v="${id}" id="paqvilo-tab-${id}" role="tab" aria-selected="${ui.tab === id}" aria-controls="paqvilo-tab-content" tabindex="${ui.tab === id ? 0 : -1}">${label}${tabCount[id] ?? ''}</button>`,
          )
          .join(''),
      );
      el.body.setAttribute('aria-labelledby', 'paqvilo-tab-' + ui.tab);
      el.input.placeholder = (d.modelDriven ? MODEL_DRIVEN_PLACEHOLDER[ui.tab] : null) ?? PLACEHOLDER[ui.tab] ?? '';
      el.input.setAttribute('aria-label', el.input.placeholder || 'Search');
      el.tools.hidden = Boolean(S.diff) || MIRAGE_TABS.has(ui.tab) || ui.tab === 'actions';
      // WebKit can leave a sibling styled for the previous :placeholder-shown state.
      el.searchHint.hidden = el.input.value !== '';
      el.clearSearch.hidden = el.input.value === '';
      if (ui.tab === 'runtime') ensureInspect();
      if (MIRAGE_TABS.has(ui.tab)) ensureTweaks();
      if (ui.tab === 'explore' && !S.catalog && !S.catalogError) void loadCatalog();
      let body;
      S.subtools = '';
      if (S.diff) body = diffHtml();
      else if (ui.tab === 'actions' && d.capabilities?.actions) body = '<div data-panel-actions-host></div>';
      else if (ui.tab === 'runtime') body = runtimeHtml();
      else if (ui.tab === 'tweaks') body = tweaksHtml();
      else if (ui.tab === 'mirage') body = mirageHtml();
      else if (ui.tab === 'issues') body = issuesHtml();
      else if (ui.tab === 'activity') body = activityHtml();
      else if (ui.tab === 'explore') body = exploreHtml();
      else body = overridesHtml();
      let toolButtons = '';
      if (ui.tab === 'issues')
        toolButtons = `<button class="f${ui.localOnly ? ' on' : ''}" data-act="localonly" aria-pressed="${Boolean(ui.localOnly)}" title="Show only issues that come from your local files">Local files only</button> <button class="ib" data-act="clear" data-v="problems" title="Clear all recorded errors, warnings and failed requests, including filtered ones"${d.problems.length ? '' : ' disabled'}>${icon('clear')}</button>`;
      else if (ui.tab === 'activity')
        toolButtons = `<button class="ib" data-act="clear" data-v="activity" title="Clear all activity, including filtered entries"${d.activity.length ? '' : ' disabled'}>${icon('clear')}</button>`;
      else if (ui.tab === 'runtime' && S.inspect?.report && !S.diff)
        // Inspect's commands are icon buttons beside its filter; the fold button follows the groups below.
        toolButtons = inspectToolButtons();
      set('toolbtns', el.toolbtns, toolButtons);
      set('subtools', el.subtools, S.diff ? '' : S.subtools);
      const top = el.body.scrollTop;
      if (set('body', el.content, body)) {
        el.body.scrollTop = S.keepScroll === false ? 0 : top;
        const shown = S.q && !S.diff ? el.content.querySelectorAll('.row').length : 0;
        const result = shown ? `${count(shown, 'row')} shown` : el.content.querySelector('.empty b')?.textContent;
        el.searchStatus.textContent = S.q && !S.diff ? (result ?? '') : '';
      }
      host.dispatchEvent(new CustomEvent('paqvilo-panel-render', { detail: { token: d.token, tab: ui.tab } }));
      el.body.setAttribute(
        'aria-busy',
        String(
          Boolean(
            S.diff?.loading ||
            (ui.tab === 'runtime' && (S.inspectLoading !== null || inspectionPending(inspection))) ||
            (MIRAGE_TABS.has(ui.tab) && S.tweaksLoading !== null) ||
            (ui.tab === 'explore' && S.catalogLoading !== null),
          ),
        ),
      );
      pendingFeedback();
      S.keepScroll = true;
      const modeHint = localOnly ? '' : `, ${d.keys.mode} switches between local and online`;
      const modeKey = localOnly ? '' : ` &nbsp;<kbd>${d.keyCodes.mode.slice(-1)}</kbd> online`;
      let statsTitle =
        'What the local sources hold: web files, custom scripts and styles, changed templates and snippets';
      if (d.mirageMode) statsTitle = 'Mirage renders your local sources and reloads the page when they change';
      else if (d.modelDriven) statsTitle = 'The web resources of your Solution sources that Lense can serve';
      let statsText = 'Mirage runtime';
      if (d.modelDriven) statsText = count(d.stats.webFiles, 'web resource', 'web resources');
      else if (!d.mirageMode)
        statsText =
          [
            d.stats.webFiles && count(d.stats.webFiles, 'file', 'files'),
            d.stats.blocks && count(d.stats.blocks, 'script', 'scripts'),
            d.stats.patches && count(d.stats.patches, 'patch', 'patches'),
          ]
            .filter(Boolean)
            .join(' &middot; ') || 'no local overrides';
      // Esc and / are shown where they apply (the search box, the panel's own Esc); the footer keeps the global keys.
      set(
        'foot',
        el.foot,
        `<span title="${d.keys.hide} hides or shows paqvilo, ${d.keys.panel} opens or closes this panel${modeHint}, Esc closes it">Alt+Shift+ <kbd>${d.keyCodes.hide.slice(-1)}</kbd> hide &nbsp;<kbd>${d.keyCodes.panel.slice(-1)}</kbd> panel${modeKey} &nbsp;<kbd>X</kbd> X-ray</span><span class="grow"></span><span class="stats" title="${statsTitle}">${statsText}</span>`,
      );
    };

    // ---- actions
    const copy = async (text, what) => {
      try {
        await navigator.clipboard.writeText(text);
        toast(`${what} copied`);
      } catch {
        toast('The browser did not allow copying', true);
      }
    };
    const fresh = ({ focus, keepScroll = false } = {}) => {
      S.keepScroll = keepScroll;
      render();
      if (focus) el.content.querySelector(focus)?.focus();
    };
    let previousFocus;
    const setOpen = (open) => {
      // Opening the panel ends X-ray; nothing is left to bring back afterwards.
      if (open) S.restoreAfterXray = null;
      if (open) document.getElementById('paqvilo-xray')?.__px?.toggle(false);
      if (open && !S.ui.open) previousFocus = root.activeElement ?? document.activeElement;
      S.ui.open = open;
      if (open) S.ui.hidden = false;
      if (open && S.ui.tab === 'explore') S.catalogError = null;
      saveUi();
      render();
      if (open) el.tabs.querySelector('[aria-selected=true]')?.focus();
      else (previousFocus?.isConnected ? previousFocus : el.pill).focus();
    };
    const setHidden = (hidden) => {
      S.ui.hidden = hidden;
      // Hiding wins over the panel coming back when X-ray, which this also turns off, ends.
      if (hidden) {
        S.restoreAfterXray = null;
        if (root.activeElement && previousFocus?.isConnected && previousFocus.getRootNode() !== root)
          previousFocus.focus({ preventScroll: true });
      }
      saveUi();
      render();
      if (hidden) float(`paqvilo is hidden &middot; <kbd>${S.d.keys.hide}</kbd> brings it back`, 3200);
    };
    const reloadPage = () => {
      // reload() may repeat the POST that produced a form result. Navigating explicitly uses GET.
      const url = new URL(location.href);
      // A same-URL navigation with a fragment is only a scroll; vary the query to fetch a document.
      if (url.href.includes('#'))
        url.searchParams.set('paqvilo', `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`); // NOSONAR: pseudo-random value for simulation, not a secret
      location.assign(url.href);
    };
    let reloadTimer = 0;
    /** A Mirage change reloads open pages through its own event; reload here only if that never comes. */
    const reloadAfterTweak = (text) => {
      toast(text);
      if (reloadTimer) return;
      reloadTimer = setTimeout(() => {
        reloadTimer = 0;
        reloadPage();
      }, 2000);
      window.addEventListener(
        'pagehide',
        () => {
          clearTimeout(reloadTimer);
          reloadTimer = 0;
        },
        { once: true, signal: lifetime.signal },
      );
    };
    const setMode = async (online) => {
      // A local Mirage has no other version to show; turning overrides back on stays possible (--no-overrides).
      if (online && sourcesOnly(S.d)) return;
      if (online === S.d.online) return;
      const r = await api('mode', { online });
      if (r.ok) reloadPage();
      else toast(r.error ?? 'failed', true);
    };
    /** The Inspect report is requested once per runtime version, outside of every redraw. */
    const inspectionScope = () => document.getElementById('paqvilo-xray')?.__px?.getSelectionScope?.() ?? null;
    const sameInspectionScope = (a, b) =>
      (!a && !b) ||
      (a && b && ['documentId', 'frameId', 'uiEpoch', 'sourceRevision'].every((key) => a[key] === b[key]));
    const acceptInspection = (request, version, answer, scope) => {
      if (lifetime.signal.aborted || S.inspectRequest !== request) return false;
      S.inspectLoading = null;
      if (
        !sameInspectionScope(scope, inspectionScope()) ||
        (answer.scope && !sameInspectionScope(scope, answer.scope))
      ) {
        render();
        return false;
      }
      if (Number.isSafeInteger(answer.loadingId))
        S.completedInspectionLoadingId = Math.max(S.completedInspectionLoadingId, answer.loadingId);
      const current = S.d?.inspection ?? S.d?.mirage,
        resultVersion = Math.max(version, answer.version ?? 0);
      if (!current?.active || current.version > resultVersion) {
        render();
        return false;
      }
      S.inspect = answer.ok
        ? { version: resultVersion, report: answer.report, status: answer.status, error: answer.error, scope }
        : { version, report: null, error: answer.error ?? 'inspection failed', scope };
      render();
      return true;
    };
    const ensureInspect = () => {
      const c = S.d?.inspection ?? S.d?.mirage;
      if (S.inspect && !sameInspectionScope(S.inspect.scope ?? null, inspectionScope())) S.inspect = null;
      if (
        !c?.active ||
        c.loading ||
        !c.version ||
        (S.inspect && S.inspect.version >= c.version) ||
        S.inspectLoading === c.version
      )
        return;
      const version = c.version;
      const request = ++S.inspectRequest;
      const scope = inspectionScope();
      S.inspectLoading = version;
      void api('inspect', { scope }).then((r) => {
        acceptInspection(request, version, r, scope);
      });
    };
    // A failed read is requested again by the next draws, up to this many reads per runtime version.
    const TWEAKS_ATTEMPTS = 3;
    // Neither the choices nor an open confirmation belong to a replacement preview.
    const forgetTweaks = () => {
      S.tweaks = null;
      S.tweaksLoading = null;
      S.confirm = null;
      S.tweaksAgain = false;
      S.pick = {};
      scenes.request++;
      scenes.items = [];
      scenes.error = '';
      scenes.refreshing = false;
    };
    const ensureTweaks = (force = false) => {
      const c = S.d?.mirage;
      if (!c?.active || !c.version || S.tweaksLoading?.version === c.version) return;
      // Full Tweaks data also supplies Mirage. The smaller Mirage response cannot supply Tweaks.
      const runtimeOnly = S.ui.tab === 'mirage';
      const current = S.tweaks?.runtimeOnly === runtimeOnly || (runtimeOnly && S.tweaks?.ok) ? S.tweaks : null;
      const retry = current?.version === c.version && !current.ok && current.failures < TWEAKS_ATTEMPTS;
      if (!force && (runtimeOnly || !S.tweaksAgain) && current && current.version >= c.version && !retry) return;
      const version = c.version;
      const failures = current?.version === version && !current.ok ? current.failures : 0;
      const request = { version };
      S.tweaksLoading = request;
      S.tweaksAgain = false;
      // Apply and its opt-in stop being usable on refresh. Keep focus in the review if it was there.
      root.activeElement
        ?.closest('[role=alertdialog]')
        ?.querySelector('[data-act=confirm-no]')
        ?.focus({ preventScroll: true });
      const options = runtimeOnly ? { runtimeOnly } : { allPersonaGroups: showsAllPersonaGroups() };
      void api('tweaks', options).then((r) => {
        if (lifetime.signal.aborted || S.tweaksLoading !== request) return;
        S.tweaksLoading = null;
        S.tweaks = {
          ...r,
          version,
          runtimeOnly,
          failures: r.ok ? 0 : failures + 1,
          personas: r.personas ?? [],
          scenarios: r.scenarios ?? [],
          tables: r.tables ?? [],
        };
        // Index with this response's transliterations, including on the first read.
        S.tweaks.presets = presetChoices(r.presets);
        if (!r.ok) S.confirm = null;
        if (!r.ok || (!runtimeOnly && !selectedTweak('preset'))) S.pick.preset = undefined;
        render();
      });
    };
    const loadCatalog = async () => {
      const version = S.d.catalogVersion;
      if (S.catalogLoading === version) return;
      S.catalogLoading = version;
      S.catalogError = null;
      const r = await api('catalog');
      if (lifetime.signal.aborted || S.catalogLoading !== version) return;
      S.catalogLoading = null;
      if (S.d.catalogVersion !== version) return;
      S.catalogOffset = 0;
      S.catalog = r.ok && Array.isArray(r.entries) ? r.entries : null;
      S.catalogError = S.catalog ? null : r.error || 'No source catalogue was returned.';
      render();
    };
    const stopPicking = () => {
      if (S.pickHandler) document.removeEventListener('click', S.pickHandler, true);
      if (S.pickEscape) document.removeEventListener('keydown', S.pickEscape, true);
      S.pickHandler = null;
      S.pickEscape = null;
      S.pickingElement = false;
    };
    /**
     * The element with this ID or name in the page, its accessible frames and open shadow roots: a visible control
     * first, then any visible element, then a hidden one (a hidden input carries the same name as its field).
     */
    const scanForControl = (surface, roots, found, field) => {
      for (const node of surface.querySelectorAll('*')) {
        if (node.closest('#paqvilo-panel,#paqvilo-xray,#paqvilo-handle')) continue;
        if (node.shadowRoot) roots.push(node.shadowRoot);
        if (node.localName === 'iframe')
          try {
            if (node.contentDocument?.documentElement) roots.push(node.contentDocument);
          } catch {
            /* a frame of another site is a boundary */
          }
        // getAttribute: a form's id property can be a control named "id".
        if (node.getAttribute('id') === field || node.getAttribute('name') === field) found.push(node);
      }
    };
    const findControl = (field) => {
      const found = [];
      const roots = [document];
      for (let at = 0; at < roots.length && at < 200; at++) scanForControl(roots[at], roots, found, field);
      const visible = (node) =>
        !(node.localName === 'input' && node.type === 'hidden') &&
        node.getClientRects().length > 0 &&
        node.ownerDocument.defaultView.getComputedStyle(node).visibility !== 'hidden';
      const control = (node) => node.matches('input,select,textarea,button,[contenteditable=true]');
      return found.find((node) => visible(node) && control(node)) ?? found.find(visible) ?? found[0] ?? null;
    };
    let clearHighlight;
    const locateElement = (field) => {
      const node = findControl(field);
      if (!node) return toast('This field is not present in the rendered page.', true);
      // A control inside a frame: the frame comes into view first.
      for (
        let frame = node.ownerDocument.defaultView?.frameElement;
        frame;
        frame = frame.ownerDocument.defaultView?.frameElement
      )
        frame.scrollIntoView({ block: 'center' });
      const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
      node.scrollIntoView({ block: 'center', behavior });
      // End a previous Locate first, even for the same node. Preserve page changes made during the highlight.
      clearHighlight?.();
      const style = node.style;
      const prior = ['outline-color', 'outline-width', 'outline-style', 'outline-offset'].map((name) => ({
        name,
        value: style.getPropertyValue(name),
        priority: style.getPropertyPriority(name),
      }));
      style.outline = '3px solid #c38a2e';
      style.outlineOffset = '4px';
      for (const entry of prior) entry.highlight = style.getPropertyValue(entry.name);
      const restore = () => {
        clearTimeout(timer);
        lifetime.signal.removeEventListener('abort', restore);
        for (const { name, value, priority, highlight } of prior)
          if (style.getPropertyValue(name) === highlight && !style.getPropertyPriority(name))
            style.setProperty(name, value, priority);
        clearHighlight = null;
      };
      const timer = setTimeout(restore, 2500);
      lifetime.signal.addEventListener('abort', restore, { once: true });
      clearHighlight = restore;
    };
    /* NOSONAR */ const performAction = async (name, t) => {
      const row = t.closest('[data-rel]');
      const rel = t.dataset.rel || row?.dataset.rel || '';
      const url = row?.dataset.url || '';
      const d = S.d;
      /* NOSONAR: reviewed, a rewrite would not preserve behaviour */ switch (name) {
        case 'selection-clear':
          document.getElementById('paqvilo-xray')?.__px?.clearSelection?.('user-clear');
          S.selectedElement = null;
          S.selectedIdentity = null;
          render();
          break;
        case 'xray':
          stopPicking();
          if (S.ui.open) S.restoreAfterXray = { tab: S.ui.tab };
          document.getElementById('paqvilo-xray')?.__px?.toggle();
          S.ui.open = false;
          render();
          break;
        case 'persona-skip': {
          const firstSetting = el.body.querySelector('.tw .seg');
          (firstSetting?.querySelector('[aria-pressed="true"]') ?? firstSetting?.querySelector('button'))?.focus();
          break;
        }
        case 'persona-expand': {
          const facet = t.dataset.facet;
          if (!expandedPersonaFacets.delete(facet)) expandedPersonaFacets.add(facet);
          refreshPersonaRows();
          break;
        }
        case 'persona-filters':
          S.personaFilterDisclosureOpen = !(S.personaFilterDisclosureOpen ?? personaFilterCount() > 0);
          refreshPersonaRows();
          break;
        case 'persona-facet': {
          S.personaFilters ??= { q: '', roles: [], tags: [], groups: [], subgroups: [] };
          const values = S.personaFilters[t.dataset.facet] ?? [];
          S.personaFilters[t.dataset.facet] = values.includes(t.dataset.v)
            ? values.filter((value) => value !== t.dataset.v)
            : [...values, t.dataset.v];
          S.personaPage = 0;
          refreshPersonaRows();
          break;
        }
        case 'persona-any': {
          S.personaFilters ??= { q: '', roles: [], tags: [], groups: [], subgroups: [] };
          const any = S.personaFilters.any ?? [];
          S.personaFilters.any = any.includes(t.dataset.facet)
            ? any.filter((facet) => facet !== t.dataset.facet)
            : [...any, t.dataset.facet];
          S.personaPage = 0;
          refreshPersonaRows();
          break;
        }
        case 'pinpersona': {
          const value = personaPreferences();
          value.pinned = value.pinned.includes(t.dataset.key)
            ? value.pinned.filter((key) => key !== t.dataset.key)
            : [t.dataset.key, ...value.pinned].slice(0, 100);
          savePersonaPreferences(value);
          refreshPersonaRows();
          break;
        }
        case 'persona-group': {
          const { group, subgroup } = t.dataset;
          S.personaFilters = {
            ...S.personaFilters,
            groups: [group],
            subgroups: subgroup ? [`${group}:${subgroup}`] : [],
          };
          S.personaFilterDisclosureOpen = true;
          S.personaPage = 0;
          refreshPersonaRows();
          break;
        }
        case 'persona-page':
          S.personaPage = Math.max(0, (S.personaPage ?? 0) + Number(t.dataset.direction) * 50);
          refreshPersonaRows();
          break;
        case 'persona-groups':
          setAllPersonaGroups(!S.tweaks?.personaCatalog?.groupFilter?.showingAll);
          S.personaPage = 0;
          // One read at a time: a read that runs answers with the earlier list, so another one follows it.
          if (S.tweaksLoading === null) ensureTweaks(true);
          else S.tweaksAgain = true;
          break;
        case 'persona-clear':
          expandedPersonaFacets.clear();
          S.personaFilters = { q: '', roles: [], tags: [], groups: [], subgroups: [] };
          S.personaFilterDisclosureOpen = false;
          S.personaPage = 0;
          refreshPersonaRows();
          break;

        case 'inspect-section':
          S.inspectSection = t.dataset.v;
          fresh();
          break;
        case 'inspect-fold': {
          const folds = S.q ? S.searchCollapsed : S.ui.collapsed;
          for (const group of el.content.querySelectorAll('[data-group^="runtime-"]'))
            folds[group.dataset.group] = t.dataset.v === 'closed';
          if (!S.q) saveUi();
          render();
          break;
        }
        case 'inspect-refresh': {
          if (S.inspectLoading !== null) break;
          const version = (S.d?.inspection ?? S.d?.mirage)?.version ?? 0,
            request = ++S.inspectRequest;
          const scope = inspectionScope();
          S.inspect = null;
          S.inspectLoading = version;
          render();
          const answer = await api('inspect', { refresh: true, scope });
          if (acceptInspection(request, version, answer, scope)) {
            if (!answer.ok) toast(answer.error ?? 'Inspection failed.', true);
            fresh();
          }
          break;
        }
        case 'catalog-page':
          S.catalogOffset = Number(t.dataset.offset);
          fresh({ focus: '.row .main' });
          break;
        case 'catalog-retry':
          void loadCatalog();
          render();
          break;
        case 'scene-refresh':
          if (scenes.refreshing || scenes.writing) break;
          void refreshScenes(true);
          renderScene();
          break;
        case 'scene-change':
          await changeScene(t.value);
          break;
        case 'preset-refresh':
          if (S.tweaksLoading !== null) break;
          cancelPreset();
          S.pick.preset = undefined;
          ensureTweaks(true);
          render();
          break;
        case 'tweaks-retry':
          if (S.tweaksLoading !== null) break;
          S.tweaks = null;
          ensureTweaks();
          render();
          break;
        case 'inspect-locate':
          locateElement(t.dataset.field);
          break;
        case 'select-loader': {
          // The element that loads a file: X-ray selects it, also one that is not rendered (a script, a stylesheet
          // link); Inspect shows what it is.
          loaders = null;
          const node = loaderOf(t.dataset.url);
          const xray = document.getElementById('paqvilo-xray')?.__px;
          if (!node) toast('The element that loads this file is no longer on the page.', true);
          else if (!xray?.select)
            toast('X-ray is not available on this page, so the element cannot be selected.', true);
          else {
            xray.select(node);
            S.ui.tab = 'runtime';
            saveUi();
            render();
          }
          break;
        }
        case 'coverage-run':
          runCoverage();
          break;
        case 'coverage-select': {
          const xray = document.getElementById('paqvilo-xray')?.__px;
          if (!xray?.selectCoverageSample?.(Number(t.dataset.index)))
            toast('This element is no longer on the page. Check identification again.', true);
          else render();
          break;
        }
        case 'inspect-pick': {
          const xray = document.getElementById('paqvilo-xray')?.__px;
          if (xray) {
            stopPicking();
            // A cancelled pick brings the panel back on this tab; a pick opens Inspect with the selection.
            S.restoreAfterXray = { tab: S.ui.tab };
            S.ui.open = false;
            render();
            xray.pickOnce();
            break;
          }
          if (S.pickingElement) {
            stopPicking();
            render();
            break;
          }
          S.pickingElement = true;
          S.pickHandler = (event) => {
            const node = event.target instanceof Element ? event.target : event.target?.parentElement;
            if (!node || node.closest('#paqvilo-panel, #paqvilo-handle')) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            S.selectedElement = {
              tag: node.tagName.toLowerCase(),
              id: (node.getAttribute('id') ?? '').slice(0, 160),
              name: (node.getAttribute('name') ?? '').slice(0, 160),
              classes: String(node.className ?? '').slice(0, 160),
            };
            stopPicking();
            render();
          };
          S.pickEscape = (event) => {
            if (event.key === 'Escape') {
              stopPicking();
              render();
            }
          };
          document.addEventListener('click', S.pickHandler, true);
          document.addEventListener('keydown', S.pickEscape, true);
          render();
          break;
        }
        case 'tab':
          stopPicking();
          S.ui.tab = t.dataset.v;
          S.diff = null;
          if (S.ui.tab === 'explore') S.catalogError = null;
          saveUi();
          fresh();
          break;
        case 'fold': {
          const id = t.dataset.id;
          if (id.startsWith('persona:') && filteringPersonas()) {
            if (!filteredPersonaFolds.delete(id)) filteredPersonaFolds.add(id);
          } else if (S.q) S.searchCollapsed[id] = !S.searchCollapsed[id];
          else {
            S.ui.collapsed[id] = !(S.ui.collapsed[id] ?? S.defaults[id] ?? false);
            saveUi();
          }
          render();
          break;
        }
        case 'more': {
          const id = t.dataset.id;
          // A single result can include several rows, e.g. a form with its event handlers.
          const rows = () => el.content.querySelectorAll(`[data-group="${globalThis.CSS.escape(id)}"] .row`);
          const previousCount = rows().length;
          S.more[id] = true;
          render();
          const firstNew = rows()[previousCount];
          if (firstNew) {
            firstNew.tabIndex = -1;
            firstNew.focus();
          }
          break;
        }
        case 'sim':
          // Deep links into the Mirage administration open beside the page being inspected.
          window.open(`${location.origin}/_sim/#${t.dataset.hash}`, '_blank', 'noopener');
          break;
        case 'copypage':
          void copy(location.href, 'Address');
          break;
        case 'persona': {
          const contactId = t.dataset.contact || null;
          if (contactId && !S.tweaks?.personas?.some((item) => item.contactId === contactId)) break;
          const r = await api('persona', { contactId });
          if (r.ok) reloadAfterTweak('Persona switched; reloading ...');
          else toast(r.error ?? 'Could not switch the persona', true);
          break;
        }
        case 'signin': {
          const personas = S.tweaks?.personas ?? [];
          const contactId = t.dataset.contact;
          if (!contactId || !personas.some((item) => item.contactId === contactId)) break;
          const name = personas.find((item) => item.contactId === contactId)?.name ?? contactId;
          // The page posts the portal's sign-in form and navigates; it comes back signed in.
          const r = await api('signin', { contactId });
          if (r.ok) {
            const value = personaPreferences(),
              key = t.dataset.key || `@contact:${contactId}`;
            value.recent = [key, ...value.recent.filter((item) => item !== key)].slice(0, 5);
            savePersonaPreferences(value);
          }
          if (r.ok) toast(`Signing in as ${name} through ${r.via ?? 'the portal'} ...`);
          else toast(r.error ?? 'Could not sign in', true);
          break;
        }
        case 'signout': {
          const r = await api('signout', {});
          if (r.ok) toast(r.navigating ? 'Signing out through the portal ...' : 'This browser is not signed in.');
          else toast(r.error ?? 'Could not sign out', true);
          break;
        }
        case 'preview': {
          const enabled = t.dataset.v === 'on';
          if (!S.tweaks?.preview?.eligible || S.tweaks.preview.enabled === enabled) break;
          const r = await api('preview', { enabled });
          if (r.ok) {
            toast(`Publishing preview ${enabled ? 'on' : 'off'}; reloading ...`);
            reloadPage();
          } else toast(r.error ?? 'Could not change publishing preview', true);
          break;
        }
        case 'permissions': {
          if (S.tweaks?.permissionMode === t.dataset.v) break;
          const r = await api('permissions', { mode: t.dataset.v });
          if (r.ok)
            reloadAfterTweak(`Permissions ${t.dataset.v === 'enforce' ? 'enforced' : 'permissive'}; reloading ...`);
          else toast(r.error ?? 'Could not change permission enforcement', true);
          break;
        }
        case 'ask': {
          const kind = t.dataset.kind;
          const item = selectedTweak(kind);
          if (!item || S.pendingActions.has('confirm-yes')) break;
          const id = item.id;
          const context = S.tweaks.presetContext;
          let text = `Apply scenario "${item.name ?? id}"? Its preset, persona and permission mode change in one step; pages reload.`;
          if (kind === 'preset') {
            if (item.unavailable || S.tweaksLoading !== null) break;
            const persistence =
              context?.persistence || 'This runtime does not report persistence. Changes may be saved to disk.';
            text = `Apply "${item.label}" (${item.group}) to ${context?.target || location.origin}? This can replace local records, roles, identity and settings. ${persistence} Pages reload. Startup settings stay unchanged.`;
          } else if (item.catalogue) {
            const setup =
              item.context || item.preset
                ? 'Its setup opens in an isolated local runtime.'
                : 'This browser signs in through the portal.';
            text = `Open "${item.name}" as ${item.persona} at ${item.startPath ?? '/'}? ${setup}`;
          }
          S.confirm = {
            kind,
            item,
            label: kind === 'preset' ? 'Apply now' : 'Apply scenario',
            text,
            context,
            version: S.tweaks.version,
          };
          dismissToast();
          render();
          // The action can be below the fold. Reveal its confirmation and put keyboard focus
          // on the safe action, without applying anything until the user confirms.
          const cancel = el.body.querySelector('[data-act="confirm-no"]');
          cancel?.closest('[role="alertdialog"]')?.scrollIntoView({ block: 'start' });
          cancel?.focus({ preventScroll: true });
          cancel?.scrollIntoView({ block: 'nearest' });
          break;
        }
        case 'confirm-no':
        case 'confirm-yes': {
          const pending = S.confirm;
          const applyConfiguration = Boolean(
            pending?.item.configurationPreset &&
            !pending.item.configurationUnavailable &&
            el.body.querySelector('[data-preset-configuration]:checked:enabled'),
          );
          S.confirm = null;
          render();
          if (!pending) break;
          const review = el.body.querySelector(`[data-act="ask"][data-kind="${pending.kind}"]:enabled`);
          (review ?? el.body.querySelector(`[data-pick="${pending.kind}"]`))?.focus();
          if (name === 'confirm-no') break;
          const chosen = selectedTweak(pending.kind);
          if (
            !chosen ||
            !currentChoice(pending) ||
            S.tweaksLoading !== null ||
            (pending.kind === 'preset' && chosen.unavailable)
          ) {
            toast('This choice changed. Review the current options and try again.', true);
            break;
          }
          const r = await api(pending.kind, {
            id: pending.kind === 'scenario' && chosen.catalogueId ? chosen.catalogueId : chosen.id,
            ...(pending.kind === 'scenario' && chosen.catalogue === true ? { catalogue: true } : {}),
            ...(pending.kind === 'preset' ? { version: pending.context?.version, applyConfiguration } : {}),
          });
          // A scenario persona signs this browser in (or out) through the portal after the reload.
          if (r.ok && r.navigating)
            toast(
              `${pending.label.replace('Apply ', '')} applied; ${r.contactId ? 'signing in as its persona' : 'signing out'} after the reload ...`,
            );
          else if (r.ok) reloadAfterTweak(`${pending.kind} applied; reloading ...`);
          else toast(r.error ?? `Could not apply the ${pending.kind}`, true);
          break;
        }
        case 'clear-search':
          el.input.value = '';
          updateQuery('');
          el.input.focus();
          fresh();
          break;
        case 'filter':
          S.ui.filter = t.dataset.v;
          saveUi();
          fresh();
          break;
        case 'localonly':
          S.ui.localOnly = !S.ui.localOnly;
          saveUi();
          fresh();
          break;
        case 'size':
          S.ui.large = !S.ui.large;
          saveUi();
          render();
          break;
        case 'close':
          setOpen(false);
          break;
        case 'hide':
          setHidden(true);
          break;
        case 'reload':
          reloadPage();
          break;
        case 'go':
          if (url) location.href = url;
          break;
        case 'admin':
          window.open('/_sim/', '_blank', 'noopener');
          break;
        case 'copy':
          void copy(
            t.dataset.copy ?? (row?.dataset.path || d.sourceDir.replace(/[\\/]$/, '') + '/' + rel.split('#')[0]),
            t.dataset.copyKind === 'reference' ? 'Source reference' : 'Path',
          );
          break;
        case 'copyurl':
          void copy(location.origin + url, 'Address');
          break;
        case 'copytext':
          void copy(row.dataset.text, 'Message');
          break;
        case 'open': {
          if (!rel) break;
          const line = Number(t.dataset.line || row?.dataset.line) || undefined;
          // The row's own name, as the user saw it: a file name can be an ID (a form's GUID.xml).
          const label = t.dataset.label || row?.dataset.label || baseName(rel);
          const feedbackSelection = document.getElementById('paqvilo-xray')?.__px?.feedbackState?.();
          const r = await api('open', {
            rel,
            line,
            col: Number(row?.dataset.col) || undefined,
            find: t.dataset.find || row?.dataset.find || undefined,
            ...(t.dataset.sourceKey
              ? {
                  sourceKey: t.dataset.sourceKey,
                  sourceRevision: t.dataset.sourceRevision,
                  contentRevision: t.dataset.contentRevision,
                  scope: t.evidenceScope ?? S.selectionScope,
                  anchorGeneration: t.anchorGeneration ?? S.selectionGeneration,
                  ...(t.dataset.sourceRegion ? { region: JSON.parse(t.dataset.sourceRegion) } : {}),
                }
              : {}),
          });
          document
            .getElementById('paqvilo-xray')
            ?.__px?.status(
              r.ok ? `Opened ${label} in the editor` : (r.error ?? 'Could not open the editor'),
              feedbackSelection,
            );
          if (r.ok) toast(`Opened ${label}${line ? ' at line ' + line : ''} in the editor`);
          else if (r.url) {
            // the editor's own link; the browser asks once. Say why the command itself did not run.
            if (r.error) toast(r.error, true);
            location.href = r.url;
          } else toast(r.error ?? 'Could not open the editor', true);
          break;
        }
        case 'toggle': {
          const r = await api('toggle', { rel, off: Boolean(t.dataset.off) });
          if (r.ok) reloadPage();
          else toast(r.error ?? 'failed', true);
          break;
        }
        case 'mode':
          if (!d.mirageMode) await setMode(t.dataset.v === 'online');
          break;
        case 'live': {
          const r = await api('live', { on: !d.live });
          if (r.ok) toast(`Live reload is ${d.live ? 'off' : 'on'}`);
          else toast(r.error ?? 'Could not update live reload', true);
          break;
        }
        case 'scope': {
          if (t.dataset.v === d.scope) break;
          const r = await api('scope', { scope: t.dataset.v });
          if (r.ok) reloadPage();
          else toast(r.error ?? 'failed', true);
          break;
        }
        case 'baseline': {
          const r = await api('baseline', { ref: t.dataset.v });
          if (r.ok) reloadPage();
          else toast(r.error ?? 'Could not change the baseline', true);
          break;
        }
        case 'rebaseline': {
          const r = await api('rebaseline');
          if (r.ok) reloadPage();
          else toast(r.error ?? 'Could not pin the baseline', true);
          break;
        }
        case 'clear': {
          const r = await api('clear', { what: t.dataset.v });
          const cleared =
            t.dataset.v === 'activity'
              ? 'All activity cleared'
              : 'Recorded errors, warnings and failed requests cleared';
          toast(r.ok ? cleared : (r.error ?? 'Could not clear the list'), !r.ok);
          break;
        }
        case 'diff': {
          const pending = { loading: true, rel, url };
          S.diff = pending;
          fresh({ focus: '[data-act=closediff]' });
          const r = await api('diff', { rel, url });
          if (S.diff === pending) S.diff = { ...r, rel, url };
          // The user may already have closed this comparison or scrolled a newer one.
          fresh({ keepScroll: true });
          break;
        }
        case 'closediff': {
          const previous = S.diff;
          S.diff = null;
          fresh();
          const button = [...el.content.querySelectorAll('[data-act=diff]')].find((item) => {
            const data = item.closest('[data-rel]').dataset;
            return data.rel === previous.rel && data.url === previous.url;
          });
          (button ?? el.input).focus();
          break;
        }
      }
    };
    const act = async (name, target) => {
      if (target.disabled || (target.dataset.act === name && target.ariaDisabled === 'true')) return;
      const label = name === 'scene-change' && target.value === 'stop' ? 'Stopping scene…' : actionLabels[name];
      if (!label) return performAction(name, target);
      if (
        S.pendingActions.has(name) ||
        (mutationActions.has(name) && [...S.pendingActions.values()].some((job) => mutationActions.has(job.name)))
      )
        return;
      S.pendingActions.set(name, { name, label });
      pendingFeedback();
      if (name === 'open') document.getElementById('paqvilo-xray')?.__px?.status(label);
      try {
        return await performAction(name, target);
      } catch (error) {
        if (!lifetime.signal.aborted) toast(error.message ?? 'The action could not finish.', true);
      } finally {
        S.pendingActions.delete(name);
        if (!lifetime.signal.aborted) pendingFeedback();
      }
    };

    el.panel.addEventListener('click', (e) => {
      const t = e.target.closest('[data-act]');
      if (t) void act(t.dataset.act, t);
    });
    el.panel.addEventListener('input', (event) => {
      if (event.target.matches('[data-preset-query]')) {
        findPreset(event.target);
        return;
      }
      if (!event.target.matches('[data-panel-persona-query]')) return;
      S.personaFilters ??= { q: '', roles: [], tags: [], groups: [], subgroups: [] };
      S.personaFilters.q = event.target.value;
      S.personaPage = 0;
      refreshPersonaRows();
    });
    el.panel.addEventListener('change', (e) => {
      const pick = e.target.closest?.('[data-pick]');
      if (!pick) return;
      S.confirm = null;
      S.pick[pick.dataset.pick] = pick.value;
      render();
    });
    el.pill.addEventListener('click', () => {
      if (Date.now() - S.dragged > 250) setOpen(true);
    });
    const selectedTarget = () => {
      const value = el.targets.querySelector('select')?.value;
      const target = /^\d+$/.test(value) && S.targets[Number(value)];
      return target ? { ...target, index: Number(value) } : null;
    };
    // A status tick rebuilds the target objects. Approval belongs to this exact option and destination.
    const targetAvailable = (target) =>
      S.d.capabilities?.targets !== false &&
      ['origin', 'url', 'siteName', 'envName', 'caution'].every(
        (key) => S.targets[target.index]?.[key] === target[key],
      );
    // Redrawing a confirmation can keep the select (and its current value) while replacing Go.
    const syncTargetChoice = () => {
      const select = el.targets.querySelector('select');
      select.disabled = Boolean(S.targetSwitching);
      const choice = S.pendingTarget || S.targetSwitching;
      if (choice && select.value !== String(choice.index) && targetAvailable(choice))
        select.value = String(choice.index);
      if (S.targetSwitching) return;
      const target = selectedTarget();
      // A stale option can still be submitted. Go rejects it and restores the current choice.
      el.targets.querySelector('[data-target-go]').disabled = Boolean(
        S.pendingTarget || !select.value || target?.origin === location.origin,
      );
    };
    const resetTarget = () => {
      const select = el.targets.querySelector('select');
      if (select) select.value = String(S.targets.findIndex((target) => target.origin === location.origin));
    };
    const cancelTarget = () => {
      S.pendingTarget = null;
      resetTarget();
      render();
      el.targets.querySelector('select')?.focus();
    };
    const switchTarget = async (target) => {
      if (S.targetSwitching) return;
      S.pendingTarget = null;
      S.targetSwitching = target;
      render();
      const opening = el.targets.querySelector('[data-target-go]');
      opening.focus();
      const checkDestination = () => {
        if (!targetAvailable(target)) throw new Error('The selected target is no longer available');
      };
      try {
        checkDestination();
        const result = await api('ui', S.ui);
        if (lifetime.signal.aborted) return;
        if (!result.ok) throw new Error(result.error ?? 'The dev loop did not save the current panel');
        checkDestination();
        location.assign(target.url);
      } catch (error) {
        toast(error.message, true);
      } finally {
        const returnFocus = root.activeElement === opening;
        S.targetSwitching = null;
        resetTarget();
        render();
        // Go is disabled again. Return to the choice only if the user stayed on Go.
        if (returnFocus) el.targets.querySelector('select')?.focus();
      }
    };
    const goTarget = async () => {
      if (S.targetSwitching) return;
      const target = selectedTarget();
      if (!target || target.origin === location.origin) {
        cancelTarget();
        if (!target) toast('The selected target is no longer available', true);
        return;
      }
      if (
        target.caution ||
        (S.d.mirageMode && !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(target.origin))
      ) {
        S.pendingTarget = target;
        render();
        el.targets.querySelector('[data-target-cancel]')?.focus();
        return;
      }
      await switchTarget(target);
    };
    el.targets.addEventListener('click', (event) => {
      if (event.target.closest('[data-target-cancel]')) cancelTarget();
      else if (event.target.closest('[data-target-confirm]') && S.pendingTarget) void switchTarget(S.pendingTarget);
      else if (event.target.closest('[data-target-go]')) void goTarget();
    });
    el.targets.addEventListener('change', () => {
      if (S.pendingTarget) {
        S.pendingTarget = null;
        render();
      } else syncTargetChoice();
    });
    el.targets.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target.matches('select')) {
        event.preventDefault();
        void goTarget();
      }
    });
    el.pill.addEventListener('keydown', (e) => {
      if (moveToEdge(e)) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
      }
    });
    el.input.addEventListener('input', () => {
      updateQuery(el.input.value);
      fresh();
    });
    // Route the shortcut to the active tab's own search field.
    const searchBox = () => {
      if (S.diff) return null;
      if (S.ui.tab === 'tweaks')
        return el.panel.querySelector('[data-panel-persona-query]') ?? el.panel.querySelector('[data-preset-query]');
      if (S.ui.tab === 'actions') return el.panel.querySelector('[data-actions-find]');
      return MIRAGE_TABS.has(S.ui.tab) ? null : el.input;
    };
    // typing in the panel must not trigger shortcuts of the portal page
    for (const type of ['keydown', 'keyup', 'keypress']) {
      /* NOSONAR */ el.panel.addEventListener(type, (e) => {
        e.stopPropagation();
        if (type !== 'keydown') return;
        if (e.target.matches('button.dl') && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
          e.preventDefault();
          const lines = [...el.content.querySelectorAll('button.dl')];
          const index = lines.indexOf(e.target);
          const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: lines.length - 1 }[e.key];
          if (lines[next]) {
            e.target.tabIndex = -1;
            lines[next].tabIndex = 0;
            lines[next].focus();
          }
          return;
        }
        if (e.target.matches('[role=tab]') && moveToEdge(e)) return;
        if (e.target.matches('[role=tab]') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
          const tabs = [...el.tabs.querySelectorAll('[role=tab]')],
            at = tabs.indexOf(e.target);
          let next = (at + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
          if (e.key === 'Home') next = 0;
          else if (e.key === 'End') next = tabs.length - 1;
          e.preventDefault();
          void act('tab', tabs[next]);
          el.tabs.querySelector('[aria-selected=true]')?.focus();
          return;
        }
        if (e.key === 'Escape' && S.confirm && S.ui.tab === 'tweaks') {
          e.preventDefault();
          void act('confirm-no', e.target);
          return;
        }
        if (e.key === 'Escape' && e.target.matches('[data-preset-query]') && e.target.value) {
          e.preventDefault();
          e.target.value = '';
          findPreset(e.target);
          return;
        }
        // Esc in a filled persona search clears it first, as in the main search; the panel stays open.
        if (e.key === 'Escape' && e.target.matches('[data-panel-persona-query]') && e.target.value) {
          e.preventDefault();
          e.target.value = '';
          S.personaFilters = { ...(S.personaFilters ?? { roles: [], tags: [], groups: [], subgroups: [] }), q: '' };
          S.personaPage = 0;
          refreshPersonaRows();
          return;
        }
        if (e.key === 'Escape') {
          // Not also for the page's dialog the panel is in: the browser closes it on an Escape nobody handled.
          e.preventDefault();
          if (S.pendingTarget) {
            cancelTarget();
            return;
          }
          if (S.diff) void act('closediff', e.target);
          else if (el.input.value) void act('clear-search', el.input);
          else setOpen(false);
        } else if (
          e.key === '/' &&
          searchBox() &&
          !e.target.matches('input,textarea,select,[contenteditable]:not([contenteditable=false])')
        ) {
          e.preventDefault();
          searchBox().focus();
        }
      });
    }
    document.addEventListener(
      'paqvilo-xray',
      (event) => /* NOSONAR: single-pass routine, splitting it would change shared state */ {
        const detail = event.detail ?? {};
        if (detail.action === 'open') {
          void act('open', {
            evidenceScope: detail.scope,
            anchorGeneration: detail.anchorGeneration,
            dataset: {
              rel: detail.ref,
              ...(detail.label ? { label: detail.label } : {}),
              line: detail.line,
              find: detail.find,
              sourceKey: detail.sourceKey,
              sourceRevision: detail.sourceRevision,
              contentRevision: detail.contentRevision,
              ...(detail.region ? { sourceRegion: JSON.stringify(detail.region) } : {}),
            },
            closest: () => null,
          });
        } else if (detail.action === 'pierce') {
          // Inspect below the selection where page code cannot reach; X-ray drops an answer for an older selection.
          const generation = detail.selectionGeneration;
          void api('pierce', { x: detail.x, y: detail.y }).then((result) => {
            document.getElementById('paqvilo-xray')?.__px?.setPierced?.(generation, result);
            if (generation === S.selectionGeneration) render();
          });
        } else if (detail.action === 'refresh') {
          void act('inspect-refresh', { dataset: {}, closest: () => null });
        } else if (['selected', 'updated', 'cleared', 'detached', 'stale'].includes(detail.action)) {
          const context = document.getElementById('paqvilo-xray')?.__px?.selectionState?.();
          if (!detail.scope || !Number.isSafeInteger(detail.selectionGeneration)) return;
          if (
            detail.identity?.evidence?.version === 1 &&
            !sameInspectionScope(detail.identity.evidence.scope, detail.scope)
          )
            return;
          const sameEpoch = !S.selectionScope || S.selectionScope.uiEpoch === detail.scope.uiEpoch;
          if (sameEpoch && detail.selectionGeneration < S.selectionGeneration) return;
          if (!sameEpoch && (detail.action !== 'selected' || detail.scope.uiEpoch < S.selectionScope.uiEpoch)) return;
          if (detail.identity && context?.scope && !sameInspectionScope(context.scope, detail.scope)) return;
          if (
            ['updated', 'stale'].includes(detail.action) &&
            S.selectionAnchor &&
            detail.anchorId !== S.selectionAnchor
          )
            return;
          S.selectionGeneration = detail.selectionGeneration;
          S.selectionScope = detail.scope;
          S.selectionAnchor = detail.identity ? detail.anchorId : null;
          S.selectionReason = detail.reason;
          S.selectedElement = detail.identity ? (detail.element ?? S.selectedElement) : null;
          S.selectedIdentity = detail.identity ?? null;
          if (detail.action === 'selected' && detail.oneShot) {
            S.ui.tab = 'runtime';
            setOpen(true);
            selectionHost.querySelector('[data-focus-key="selected-summary"]')?.focus({ preventScroll: true });
          } else render();
        } else if (detail.action === 'toggled') {
          el.head.querySelector('[data-act=xray]')?.setAttribute('aria-pressed', String(Boolean(detail.enabled)));
          delete S.html.head;
          if (detail.enabled) {
            // X-ray takes the panel's place while it runs; turning it off brings the panel back as it was.
            if (S.ui.open) S.restoreAfterXray ??= { tab: S.ui.tab };
            S.ui.hidden = false;
            S.ui.open = false;
          } else if (S.restoreAfterXray) {
            S.ui.tab = S.restoreAfterXray.tab;
            S.restoreAfterXray = null;
            setOpen(true);
            return;
          }
          render();
        }
      },
      { signal: lifetime.signal },
    );
    const onKey = (e) => {
      if (dialog) follow();
      if (!host.isConnected) return globalThis.removeEventListener('keydown', onKey, true);
      if (
        S.ui.open &&
        !S.ui.hidden &&
        e.key === '/' &&
        searchBox() &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e
          .composedPath()
          .some((node) => node?.matches?.('input,textarea,select,[contenteditable]:not([contenteditable=false])'))
      ) {
        e.preventDefault();
        searchBox().focus();
        return;
      }
      if (!S.d || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
      // by key position, so it works on any keyboard layout
      if (e.code === S.d.keyCodes.hide) setHidden(!S.ui.hidden);
      else if (e.code === S.d.keyCodes.panel) setOpen(!S.ui.open || S.ui.hidden);
      else if (e.code === S.d.keyCodes.mode && !sourcesOnly(S.d))
        void act('mode', { dataset: { v: S.d.online ? 'local' : 'online' }, closest: () => null });
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    globalThis.addEventListener('keydown', onKey, { capture: true, signal: lifetime.signal });

    return {
      get token() {
        return S.d?.token;
      },
      /** The host while it is in a page's dialog, put back first when the page took it out with the dialog. */
      dialogHost() {
        if (dialog) follow();
        return dialog && host.isConnected ? host : null;
      },
      openTab(tab) {
        if (availableTab(tab, S.d)) {
          S.ui.tab = tab;
          setOpen(true);
        }
      },
      collapse() {
        setOpen(false);
      },
      /** The panel's icon markup, so parts drawn into it (model-driven Actions) use the same icons. */
      icon(name) {
        return ICON[name] ? icon(name) : '';
      },
      dispose() {
        stopPicking();
        // Disposing turns X-ray off as well: that must not bring the panel back.
        S.restoreAfterXray = null;
        // The X-ray of this realm, also when the page removed its host from the document.
        (globalThis.__paqviloXrayUi ?? document.getElementById('paqvilo-xray')?.__px)?.dispose();
        host.__pp.release();
      },
      /** Ends this panel alone: its listeners, timers and host. */
      release() {
        stopPicking();
        lifetime.abort();
        dialogObserver.disconnect();
        clearTimeout(toastTimer);
        clearTimeout(floatTimer);
        clearTimeout(saveTimer);
        clearTimeout(placeTimer);
        clearTimeout(reloadTimer);
        clearTimeout(scenes.timer);
        host.remove();
        if (globalThis.__paqviloPanelUi === host.__pp) globalThis.__paqviloPanelUi = null;
      },
      /* NOSONAR: single-pass routine, splitting it would change shared state */ update(d) {
        if (lifetime.signal.aborted) return;
        const catalogChanged = S.d && S.d.catalogVersion !== d.catalogVersion;
        const previousInspection = S.d?.inspection ?? S.d?.mirage,
          nextInspection = d.inspection ?? d.mirage;
        if (catalogChanged || (previousInspection && previousInspection.version !== nextInspection?.version)) {
          S.inspectRequest++;
          S.inspectLoading = null;
        }
        if (S.d?.mirage?.active && !d.mirage?.active) forgetTweaks();
        S.d = d;
        S.targets = (Array.isArray(d.targets) ? d.targets : []).flatMap((target) => {
          try {
            // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
            if (!target || typeof target.origin !== 'string' || /[\\\x00-\x20]/.test(target.origin)) return [];
            const origin = new URL(target.origin);
            const startPath = target.startPath ?? '/';
            if (
              !['http:', 'https:'].includes(origin.protocol) ||
              origin.username ||
              origin.password ||
              origin.pathname !== '/' ||
              origin.search ||
              origin.hash ||
              typeof startPath !== 'string' ||
              !startPath.startsWith('/') ||
              // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
              /[\\\x00-\x20]/.test(startPath)
            )
              return [];
            const url = new URL(startPath, origin);
            if (url.origin !== origin.origin || url.username || url.password) return [];
            return [
              {
                siteName: target.siteName,
                envName: target.envName,
                caution: Boolean(target.caution),
                origin: origin.origin,
                url: url.href,
              },
            ];
          } catch {
            return [];
          }
        });
        if (catalogChanged) {
          S.catalog = null;
          S.catalogError = null;
        }
        if (S.first) {
          // where it was left, in whatever tab or page that was
          const saved = d.ui ?? {};
          S.ui = {
            ...S.ui,
            ...saved,
            pos: { ...S.ui.pos, ...saved.pos },
            collapsed: { ...S.ui.collapsed, ...saved.collapsed },
          };
        }
        // Validate after restoring preferences. A saved tab may belong to another runtime.
        if (!availableTab(S.ui.tab, d)) S.ui.tab = 'overrides';
        render();
        // A dialog may have been open already when this document got its panel.
        if (S.first) follow();
        S.first = false;
      },
    };
  }
}

// Model-driven uses the panel on its own. The portal draw shares inspectionUiSource with X-ray.
export const panelUiSource = `const drawPanel=(${panelBrowserImpl.toString()});`;
/* NOSONAR: intentional local script execution or generated handler */ export const panelUi = new Function(
  'data',
  `${inspectionUiSource}${panelUiSource}return drawPanel(data);`,
);

/** Evaluated in the page during detach; a queued old draw cannot recreate a stopped panel. */
export function removePanelUi({ token }) {
  const retired = Array.isArray(globalThis.__paqviloRetiredSessions) ? globalThis.__paqviloRetiredSessions : [];
  if (!retired.includes(token)) retired.push(token);
  if (retired.length > 32) retired.splice(0, retired.length - 32);
  globalThis.__paqviloRetiredSessions = retired;
  // The live panel and X-ray of this realm are registered at creation, so a host the page removed from the document
  // (a body swap) is still torn down: its listeners, timers and attachShadow hook do not outlive the session.
  for (const ui of new Set([
    document.getElementById('paqvilo-panel')?.__pp,
    globalThis.__paqviloPanelUi,
    document.getElementById('paqvilo-xray')?.__px,
    globalThis.__paqviloXrayUi,
  ]))
    if (ui?.token === token) ui.dispose();
}
