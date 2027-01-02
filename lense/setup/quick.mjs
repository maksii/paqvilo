// Quick setup (/_setup/, default view): set up and run a project in plain language, without knowing the configuration
// format. Pure string builders and edit builders; app.mjs owns state, requests and events. Every choice saves through
// the same validated configuration operations as All settings, and every value stays editable there.

// What a project runs, chosen together. The runtime kind follows from the choice (kindFor); the other parts are the
// runtime's own switches: dataverse.enabled, modelDriven.enabled and canvas.enabled.
export const PARTS = Object.freeze({
  website: { title: 'Power Pages website', text: 'The website your visitors use, built from your website export.' },
  modelDriven: {
    title: 'Model-driven apps',
    text: 'The apps staff use to work with records, built from your exported Solutions.',
  },
  canvas: {
    title: 'Canvas apps',
    text: 'Apps made in Power Apps Studio, from your exported Solutions. Their formulas and data run so you can check them; their screens are not drawn.',
  },
  api: {
    title: 'Dataverse Web API',
    text: 'A local Dataverse API at its own address, for scripts, integrations and automated tests.',
  },
});
export const DATA_FILE_RULE =
  'Saving to project files requires a sample data module. Edits to business tables without a declared file are refused.';
const LEVELS = Object.freeze({
  'dry-run': [
    'Keep changes only while it runs',
    'Records you add or edit reset when the preview restarts. Your project files never change.',
  ],
  simulation: ['Save records to declared data files', DATA_FILE_RULE],
  deep: [
    'Save data and table changes',
    'The same file requirements apply. Table and column changes also require a declared schemaPath.',
  ],
});
// Findings in plain words and the step that fixes them; other findings link to All settings.
const PLAIN = Object.freeze({
  'missing-source': 'files',
  'source-layout': 'files',
  'missing-solution': 'files',
  'solution-layout': 'files',
  'missing-pack': 'data',
});
const LOCAL = 'http://127.0.0.1:';
export function stripTrailingCharacter(text, character) {
  let end = text.length;
  while (end > 0 && text[end - 1] === character) end--;
  return text.slice(0, end);
}
export const sourcePath = (value) =>
  stripTrailingCharacter(
    String(value ?? '')
      .replaceAll('\\', '/')
      .replace(/^\.\//, ''),
    '/',
  ) || '.';
export const normalPath = (value) => sourcePath(value).toLowerCase();
const samePath = (a, b) => sourcePath(a) === sourcePath(b);
/** A path without the double quotes that "Copy as path" of the Windows Explorer adds; a Windows path never has any. */
export const copiedPath = (text) => /^\s*"([^"]+)"\s*$/.exec(text)?.[1] ?? text;
// A path inside the project folder, shown from that folder.
const shortPath = (directory, file) => {
  const base = stripTrailingCharacter(String(directory ?? '').replaceAll('\\', '/'), '/'),
    value = String(file ?? '').replaceAll('\\', '/');
  return base && value.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? `.${value.slice(base.length)}` : value;
};
export const slugName = (text) =>
  stripTrailingCharacter(
    String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+/, ''),
    '-',
  ).slice(0, 40) || 'my-project';
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The runtime kind of a choice of parts: a website needs the Power Pages host; apps without one the standalone app host. */
export const kindFor = (parts) => {
  if (parts.website) return 'power-pages';
  return parts.modelDriven || parts.canvas ? 'model-driven' : 'dataverse-api';
};
const partsOf = (kind, settings) => ({
  website: kind === 'power-pages',
  modelDriven: kind !== 'dataverse-api' && settings.modelDriven?.enabled !== false,
  canvas: kind !== 'dataverse-api' && settings.canvas?.enabled !== false,
  api: kind === 'dataverse-api' || settings.dataverse?.enabled === true,
});
// A website runs without a Solution, and its apps are on until they are turned off: only apps alone need one.
export const needsSolutions = (parts) => !parts.website && (parts.modelDriven || parts.canvas);
const filesReady = (target) =>
  Boolean(target) &&
  (!target.parts.website || Boolean(target.sourceStatus?.format)) &&
  target.solutions.every((item) => item.exists && item.recognized !== false) &&
  (!needsSolutions(target.parts) || target.solutionRoots.length > 0);

/** The values Quick setup shows for one target: a catalogue site, or the project file of a standalone project. */
export function targetOf(state, siteId) {
  if (state.kind === 'project') {
    const settings = state.settings ?? {},
      portal = state.sites?.find((site) => site.id === settings.defaultSite) ?? state.sites?.[0],
      kind = settings.runtime?.kind ?? 'power-pages';
    const switches = {
      modelDriven: settings.modelDriven,
      canvas: settings.mirage?.canvas ?? settings.canvas,
      dataverse: settings.dataverse,
    };
    return {
      id: portal?.id ?? null,
      project: true,
      kind,
      parts: partsOf(kind, switches),
      switches,
      source: portal?.source ?? null,
      sourceStatus: portal?.sourceStatus ?? null,
      dataModel: portal?.dataModel ?? null,
      facts: portal?.facts,
      ignoredFacts: portal?.ignoredFacts,
      solutionRoots: (settings.solutions ?? []).map((item) => item.path),
      solutions: state.solutions ?? [],
      packs: state.packs ?? [],
      preset: settings.mirage?.preset ?? null,
      presetMode: settings.mirage?.presetMode ?? null,
      presetConfiguration: settings.mirage?.presetConfiguration ?? null,
      level: settings.simulation?.level ?? null,
      port: null,
    };
  }
  const site = (state.sites ?? []).find((item) => item.id === siteId) ?? (state.sites ?? [])[0];
  if (!site) return null;
  const mirage = site.mirage ?? {},
    linkedStartup = state.layers?.[`project:${site.id}`]?.values,
    effective = site.effectiveMirage ?? mirage,
    kind = site.runtime?.kind ?? 'power-pages';
  const switches = { modelDriven: effective.modelDriven, canvas: effective.canvas, dataverse: effective.dataverse };
  return {
    id: site.id,
    project: false,
    kind,
    parts: partsOf(kind, switches),
    switches,
    source: site.source,
    sourceStatus: site.sourceStatus,
    dataModel: site.dataModel ?? null,
    facts: site.facts,
    ignoredFacts: site.ignoredFacts,
    solutionRoots: mirage.solutionRoots ?? [],
    defaultSolutions: state.settings?.solutionRoots ?? [],
    solutions: site.solutions ?? [],
    packs: site.packs ?? [],
    preset: mirage.preset ?? null,
    presetMode: mirage.presetMode ?? linkedStartup?.presetMode ?? null,
    presetConfiguration:
      linkedStartup?.presetConfiguration === 'apply' ? 'apply' : (mirage.presetConfiguration ?? null),
    personalStartup: site.personalStartup,
    linkedStartup,
    level: effective.simulation?.level ?? null,
    port: mirage.port ?? null,
    environments: site.environments ?? {},
  };
}

const targetFindings = (state, target) =>
  (state.findings ?? []).filter((item) => !item.site || !target || item.site === target.id);
/** A finding that leaves the project ready: it is shown, and no step waits for it. */
export const isWarning = (finding) => finding.severity === 'warning';
const unavailable = (node) => node.status === 'missing' || node.status === 'error';

/** Quick steps with their state: done, current (the first open one) or todo. */
export function quickSteps(state, target, session, { dashboard, dashboardError } = {}) {
  const created = state.layers?.shared?.exists === true;
  const running = Boolean(session?.ready) || state.runtime?.product === 'Lense';
  const healthFailed = session?.ready && (dashboardError || dashboard?.nodes?.some(unavailable));
  const steps = [
    { id: 'kind', title: created ? 'What you want to run' : 'Create your project', done: created && Boolean(target) },
    { id: 'files', title: 'Your exported files', done: created && filesReady(target) },
    {
      id: 'data',
      title: 'Data',
      done:
        created &&
        Boolean(target) &&
        target.packs.every((item) => item.exists) &&
        (!target.packs.length || Boolean(target.preset)),
      optional: true,
    },
    { id: 'run', title: 'Run it', done: running },
    {
      id: 'check',
      title: 'Check',
      done: running && !healthFailed && targetFindings(state, target).every(isWarning),
    },
  ];
  const current = steps.find((step) => !step.done && !step.optional) ?? null;
  return steps.map((step) => {
    if (step.done) return { ...step, status: 'done' };
    return { ...step, status: step === current ? 'current' : 'todo' };
  });
}

const linkOf = (session, key, fallback) => {
  // A link the preview reports wins, also when it is null (a surface switched off).
  const value = session?.links && Object.hasOwn(session.links, key) ? session.links[key] : fallback;
  if (!value || !session?.url) return null;
  try {
    return new URL(value, session.url).href;
  } catch {
    return null;
  }
};

/** The whole Quick setup view. `checking` is true until the first preview status arrived. */
export function quickView(ctx) {
  const { state, esc, target, session, quick, editing } = ctx;
  const steps = quickSteps(state, target, session, ctx);
  const created = state.layers?.shared?.exists === true;
  const sites = state.kind === 'catalogue' ? (state.sites ?? []) : [];
  const siteOptions = sites
    .map(
      (site) => `<option value="${esc(site.id)}" ${site.id === target?.id ? 'selected' : ''}>${esc(site.id)}</option>`,
    )
    .join('');
  const picker =
    sites.length > 1
      ? `<label class="quick-target">Project <select id="quick-site" class="compact-select">${siteOptions}</select></label>`
      : '';
  const body = {
    kind: () => kindStep(ctx, created),
    files: () => filesStep(ctx),
    data: () => dataStep(ctx),
    run: () => runStep(ctx),
    check: () => checkStep(ctx),
  };
  const head = `<div class="quick-head"><div><h2>Set up and run your project</h2><p>Choose what to run, point to your exports, and start a local preview.</p></div>${picker}</div>`;
  if (!quick && created) return `${head}<p class="muted">Looking for your project files…</p>`;
  const invalid = state.findings?.find((item) => item.code === 'configuration');
  if (invalid)
    return `${head}<div class="quick-error"><p>${esc(invalid.message)}</p><a href="#advanced" data-quick-all>Open the settings file</a></div>`;
  if (created && !target)
    return `${head}<p>The settings file has no projects yet. <a href="#portals" data-quick-all>Add a project in All settings</a>.</p>`;
  return `${head}<ol class="quick-steps">${steps
    .map((step, index) => {
      const open =
        editing === step.id || (editing == null && step.status === 'current') || ['run', 'check'].includes(step.id);
      const summary = summaryOf(ctx, step);
      const locked = !created && step.id !== 'kind';
      const change =
        target && (step.done || step.optional) && !open && ['kind', 'files', 'data'].includes(step.id)
          ? `<button type="button" class="button quiet small" data-quick-edit="${step.id}" aria-label="Change ${esc(step.title.toLowerCase())}">Change</button>`
          : '';
      let stateText = 'to do';
      if (step.done) stateText = 'done';
      else if (step.status === 'current') stateText = 'next step';
      const summaryHtml =
        summary && (!open || (step.id === 'run' && !session?.ready && !locked))
          ? `<p class="quick-summary">${summary}</p>`
          : '';
      let bodyHtml = '';
      if (open && !locked) bodyHtml = `<div class="quick-step-body">${body[step.id]()}</div>`;
      return (
        `<li class="quick-step is-${step.status}${locked ? ' is-locked' : ''}" id="quick-${step.id}"><div class="quick-step-head"><span class="quick-num" aria-hidden="true">${step.done ? '✓' : index + 1}</span>` +
        `<div class="quick-title"><h3>${esc(step.title)}${step.optional ? ' <span class="muted small">(optional)</span>' : ''}</h3>${summaryHtml}</div>` +
        `<span class="ui-sr-only">${stateText}</span>${change}</div>` +
        bodyHtml +
        '</li>'
      );
    })
    .join('')}</ol>`;
}

const partsText = (parts) =>
  Object.entries(PARTS)
    .filter(([key]) => parts[key])
    .map(([, item]) => item.title)
    .join(', ');
const MODEL_SOURCE = { export: 'from the export', configured: 'declared', default: 'not declared' };
const dataModelNote = (model) => (model ? `, ${model.value} data model (${MODEL_SOURCE[model.source]})` : '');
const FACT_SOURCE = {
  ...MODEL_SOURCE,
  default: 'not recorded, so this is the default',
  'environment variable': 'environment variable',
};
/** A declaration that the website export contradicts has no effect. */
const ignoredFactsNote = (esc, { ignoredFacts = [] }) =>
  ignoredFacts.map((message) => `<p class="quick-warn" data-ignored-fact>${esc(message)}</p>`).join('');
/** The authorization model and the Bootstrap version of a website with their sources, and what the export contradicts. */
export function siteFactsNote(esc, site) {
  if (!site.facts) return '';
  const { authorizationModel, bootstrapVersion, withoutProfile } = site.facts;
  const unread = withoutProfile
    ? ` Read without deployment profile ${esc(withoutProfile)}: Setup does not run its pages module, which can change them.`
    : '';
  const shown = ({ value, source }) => `${esc(value ?? 'unknown')} (${FACT_SOURCE[source]})`;
  return `<p class="field-hint" data-site-facts>Authorization model: ${shown(authorizationModel)}. Bootstrap version: ${shown(bootstrapVersion)}.${unread}</p>${ignoredFactsNote(esc, site)}`;
}
function fileSummary(target, esc) {
  let website = '';
  if (target.parts.website)
    website = target.sourceStatus?.format
      ? `Website: <code>${esc(target.source)}</code>${dataModelNote(target.dataModel)}`
      : '<span class="quick-warn">Website export not chosen yet</span>';
  const solutionList = target.solutionRoots.map((item) => `<code>${esc(item)}</code>`).join(', ');
  let apps = 'No Solutions';
  if (target.solutionRoots.length) apps = `Solutions: ${solutionList}`;
  else if (needsSolutions(target.parts)) apps = '<span class="quick-warn">No Solution chosen yet</span>';
  return [website, apps].filter(Boolean).join(' · ') + ignoredFactsNote(esc, target);
}

function dataSummary(target, presets, esc) {
  const selected = presets.find((item) => item.id === target.preset);
  const when =
    target.presetMode === 'bootstrap' && target.level !== 'dry-run' ? 'Only without a state file' : 'Every start';
  const startup = target.preset
    ? `Startup preset <strong>${esc(selected?.label ?? target.preset)}</strong> · ${when}`
    : 'No startup preset set here';
  const persistence =
    !target.packs.length && ['simulation', 'deep'].includes(target.level)
      ? 'Business record edits require a sample data module with declared data files.'
      : (LEVELS[target.level]?.[0] ?? 'Changes are kept in a local state file');
  return `${startup} · ${esc(persistence)}`;
}

function runSummary({ state, esc, session, operation, checking }) {
  if (state.runtime?.product === 'Lense') {
    const siteText = state.runtime.site ? ` · ${esc(state.runtime.site)}` : '';
    return `Lense preview running${siteText}`;
  }
  if (checking) return 'Checking…';
  if (operation?.state === 'running') return 'Working…';
  if (session?.ready) return `Running at <code>${esc(session.url)}</code>`;
  if (session?.probe === 'no-answer') return 'Not answering yet…';
  return session ? 'Starting…' : 'Not running';
}

function summaryOf({ state, esc, target, session, operation, checking, presets = [] }, step) {
  if (!target) return '';
  if (step.id === 'kind')
    return (
      esc(partsText(target.parts) || 'Nothing chosen') +
      (state.kind === 'catalogue' ? ` · <span class="muted">project ${esc(target.id)}</span>` : '')
    );
  if (step.id === 'files') return fileSummary(target, esc);
  if (step.id === 'data') return dataSummary(target, presets, esc);
  if (step.id === 'run') return runSummary({ state, esc, session, operation, checking });
  return '';
}

const choiceBox = (esc, name, value, checked, title, text, type = 'checkbox') =>
  `<label class="quick-choice"><input type="${type}" name="${esc(name)}" value="${esc(value)}" ${checked ? 'checked' : ''}><span><strong>${esc(title)}</strong><span class="muted">${esc(text)}</span></span></label>`;
export function partsFieldset(esc, parts, found = {}) {
  const partItems = Object.entries(PARTS)
    .map(([key, item]) => {
      const foundNote = found[key] ? ` ${found[key]}` : '';
      return choiceBox(esc, 'part', key, parts[key], item.title, `${item.text}${foundNote}`);
    })
    .join('');
  return `<fieldset class="quick-choices"><legend>What do you want to run? <span class="muted">Choose one or more.</span></legend>${partItems}</fieldset>`;
}
const MODEL_HINT =
  'The site stores its content in one of two data models. Some answers of its web files follow the model that you choose here. Power Platform admin center: Resources, Power Pages sites, your site, Manage, then Data Model under Site Details. An export that records the model wins.';
/** The choice that leaves the data model to the settings below: the site states nothing in the edited file. */
const INHERITED = 'inherited';
/** The choice that the form shows for a declaration, as the edited file has it. */
function shownDataModel(current, layer) {
  const { states, inherited } = current?.layers?.[layer] ?? {};
  return inherited && !states ? INHERITED : (current?.declared ?? '');
}
/**
 * The data model of one website: a choice, or a line when the export records it. `current` is the state of the site,
 * `layer` the file that a save edits, and a form that also runs without a website shows the field when Website is ticked.
 */
export function dataModelField(
  esc,
  id,
  { name = 'data-model', label = 'Data model', current = null, shown = true, layer = 'shared' } = {},
) {
  if (current?.source === 'export')
    return `<p class="field-hint">Data model: ${esc(current.value)}, as the export records it.</p>`;
  if (current?.declaredIn)
    return `<p class="field-hint" data-model-declared>Data model: ${esc(current.value)}, as <code>${esc(current.declaredIn)}</code> declares it. A declaration here has no effect; change it in that file.</p>`;
  const chosen = shownDataModel(current, layer);
  const inherited = current?.layers?.[layer]?.inherited;
  // Short labels: a closed select on a phone cuts a longer one off, and the hint wraps.
  const notDeclared = current ? 'Not declared' : 'Not sure';
  const tables = current ? `the tables are read as ${current.assumed}, and ` : '';
  const below = inherited ? ` Inherited: ${inherited}, as the settings that this project shares declare it.` : '';
  const hint = `${MODEL_HINT} ${notDeclared}: ${tables}the general defaults apply.${below}`;
  const options = [
    ...(inherited ? [[INHERITED, `Inherited: ${inherited}`]] : []),
    ['', notDeclared],
    ['standard', 'Standard'],
    ['enhanced', 'Enhanced'],
  ]
    .map(([value, text]) => `<option value="${value}" ${value === chosen ? 'selected' : ''}>${esc(text)}</option>`)
    .join('');
  return `<div class="quick-field"${name === 'data-model' ? ' data-website-model' : ''}${shown ? '' : ' hidden'}><label for="${esc(id)}">${esc(label)}</label><select id="${esc(id)}" name="${esc(name)}" aria-describedby="${esc(id)}-help">${options}</select><p class="field-hint" id="${esc(id)}-help">${esc(hint)}</p></div>`;
}
/** The data model chosen in a create form for one website export: its own choice, or the only one of the form. */
export const chosenDataModel = (data) => (portal) =>
  String(data.get(`data-model:${portal?.value}`) ?? data.get('data-model') ?? '');

/** A standalone project can hold multiple portals. A catalogue gives each site its own project. */
export function websitesFieldset(esc, portals = [], project = false) {
  if (portals.length < 2) return '';
  const portalItems = portals
    .map((item, index) => {
      const profilesNote = item.profiles?.length ? ` · ${item.profiles.length} deployment profile(s)` : '';
      const modelField = dataModelField(esc, `website-model-${index}`, {
        name: `data-model:${item.value}`,
        label: `Data model of ${item.name ?? item.path}`,
      });
      return `<label class="quick-choice compact"><input type="checkbox" name="website-pick" value="${esc(item.value)}" checked><span><strong>${esc(item.name ?? item.path)}</strong><span class="muted"><code>${esc(item.path)}</code>${profilesNote}</span></span></label>${modelField}`;
    })
    .join('');
  return `<fieldset class="quick-group"><legend>Websites to set up <span class="muted">${project ? 'These websites share the same project. The first selected website is the default.' : 'Each one becomes a project of its own, with its own local address.'}</span></legend>${portalItems}</fieldset>`;
}
/** The websites ticked in a create form, or null (all found) when the form offered no choice. */
export const chosenWebsites = (data, candidates) =>
  (candidates?.portals ?? []).length > 1 ? data.getAll('website-pick').map(String) : null;
// Why a part is ticked: what was found for it.
const foundText = (found) => ({
  website: found.portals.length ? `Found: ${found.portals.map((item) => item.name ?? item.path).join(', ')}.` : '',
  modelDriven: found.solutions.some((item) => item.apps?.modelDriven) ? 'Found in your Solutions.' : '',
  canvas: found.solutions.some((item) => item.apps?.canvas) ? 'Found in your Solutions.' : '',
});
// Default choice for a new project: what the found exports can run (a Solution's AppModules and CanvasApps folders).
export const foundParts = (found) => {
  const parts = {
    website: found.portals.length > 0,
    modelDriven: found.solutions.some((item) => item.apps?.modelDriven),
    canvas: found.solutions.some((item) => item.apps?.canvas),
    api: false,
  };
  if (!parts.website && !parts.modelDriven && !parts.canvas) parts.api = true;
  return parts;
};
// A standalone website must have a path when its project is first saved.
export function websitePath(id) {
  return `<div class="quick-field" data-portal-source hidden><label for="${id}">Website export folder</label><input id="${id}" name="portal-path" placeholder="../website"><button type="button" class="button small" data-pick-folder="website" data-pick-into="${id}">Choose folder…</button></div>`;
}
function kindStep({ state, esc, target, quick }, created) {
  if (created)
    return (
      `<form data-form="quick-kind" class="quick-form">${partsFieldset(esc, target?.parts ?? {})}` +
      (target?.project && !target.source
        ? websitePath('quick-kind-source') + dataModelField(esc, 'quick-kind-model', { shown: target.parts.website })
        : '') +
      '<div class="toolbar"><button type="submit" class="button primary">Save</button><button type="button" class="button quiet" data-quick-edit="">Cancel</button></div></form>'
    );
  const found = quick?.candidates ?? { portals: [], solutions: [], packs: [] };
  const seen = [
    found.portals.length && plural(found.portals.length, 'website export'),
    found.solutions.length && plural(found.solutions.length, 'Solution'),
    found.packs.length && 'a sample data module',
  ].filter(Boolean);
  const parts = foundParts(found);
  const folder = String(state.directory ?? '')
    .split(/[\\/]/)
    .findLast(Boolean);
  const seenText = seen.length
    ? `In this project folder we found ${esc(seen.join(', '))}. Check or change the selected folders in the next step.`
    : 'No exports found. Start with the Web API and simulator, or choose a website or app and point to your exports.';
  return (
    `<form data-form="quick-create" class="quick-form"><p>${seenText}</p>` +
    partsFieldset(esc, parts, foundText(found)) +
    websitesFieldset(esc, found.portals, state.kind === 'project') +
    (state.kind === 'project' && !found.portals.length ? websitePath('quick-create-source') : '') +
    (found.portals.length < 2 ? dataModelField(esc, 'quick-create-model', { shown: parts.website }) : '') +
    packFieldset(esc, found.packs) +
    String.raw`<label class="quick-field">Project name<input name="name" value="${esc(slugName(folder))}" required pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" aria-describedby="quick-name-help"></label><p class="field-hint" id="quick-name-help">Start with a letter or number. Use letters, numbers, hyphens and underscores.</p>` +
    `<div class="toolbar"><button type="submit" class="button primary">Create project</button></div><p class="muted small">Creates the settings file <code>${esc(
      String(state.layers?.shared?.file ?? '')
        .split(/[\\/]/)
        .pop() || 'paqvilo.config.yml',
    )}</code> in the project folder.</p></form>`
  );
}

// A chosen folder: its path, a hidden input the form submits, and a remove button.
const folderRow = (esc, name, value, label = value) =>
  `<li class="quick-folder"><input type="hidden" name="${esc(name)}" value="${esc(value)}"><code>${esc(label)}</code><button type="button" class="button quiet small" data-folder-remove aria-label="Remove ${esc(label)}">Remove</button></li>`;
export const folderRowHtml = folderRow;
function filesStep({ esc, target, quick, layer }) {
  const found = quick?.candidates ?? { portals: [], solutions: [], packs: [] };
  const website = !target.parts.website
    ? ''
    : (() => {
        const known = found.portals.some((item) => samePath(item.value, target.source));
        const other = known ? '' : (target.source ?? '');
        const options = found.portals
          .map(
            (item) =>
              `<label class="quick-choice compact"><input type="radio" name="website" value="${esc(item.value)}" ${samePath(item.value, target.source) ? 'checked' : ''}><span><strong>${esc(item.name ?? item.path)}</strong><span class="muted"><code>${esc(item.path)}</code> · ${esc(item.kind)}</span></span></label>`,
          )
          .join('');
        const pickedText = other ? `<code>${esc(other)}</code>` : '<span class="muted">No folder chosen</span>';
        return (
          `<fieldset class="quick-group"><legend>Website export</legend><p class="muted small">The folder your website was downloaded into from Power Pages (with the Power Platform CLI: <code>pac pages download</code>).</p>${options || '<p class="quick-warn">No website export was found in this project folder. Choose its folder below.</p>'}` +
          `<label class="quick-choice compact"><input type="radio" name="website" value="" ${known ? '' : 'checked'}><span><strong>${options ? 'Another folder' : 'Website export folder'}</strong><span class="quick-picked" data-picked="website">${pickedText}</span></span></label>` +
          `<input type="hidden" name="website-other" value="${esc(other)}"><button type="button" class="button small" data-pick-folder="website">Choose folder…</button>${dataModelField(esc, 'quick-files-model', { current: target.dataModel, layer })}${siteFactsNote(esc, target)}</fieldset>`
        );
      })();
  const chosen = new Set(target.solutionRoots.map(sourcePath));
  const solutions = found.solutions
    .map(
      (item) =>
        `<label class="quick-choice compact"><input type="checkbox" name="solution" value="${esc(item.value)}" ${chosen.has(sourcePath(item.value)) ? 'checked' : ''}><span><strong>${esc(item.name ?? item.path)}</strong><span class="muted"><code>${esc(item.path)}</code></span></span></label>`,
    )
    .join('');
  const others = target.solutionRoots.filter((root) => !found.solutions.some((item) => samePath(item.value, root)));
  const why = needsSolutions(target.parts)
    ? 'Needed for your apps: your tables, forms, views and apps come from here.'
    : 'Optional: add one to include your own tables, forms and apps.';
  const invalid = target.solutions
    .filter((item) => !item.exists || item.recognized === false)
    .map(
      (item) =>
        `<p class="quick-warn">${item.exists ? 'No Solution found in' : 'Missing folder'} <code>${esc(item.path)}</code>. Select its unpacked Solution or remove this folder.</p>`,
    )
    .join('');
  const solutionsNote =
    solutions ||
    `<p class="${needsSolutions(target.parts) ? 'quick-warn' : 'muted'}">No exported Solution was found in this project folder.</p>`;
  const scope =
    target.project && target.id
      ? `<p>Website changes apply to <b>${esc(target.id)}</b>. The Solution list belongs to the whole project. A website with its own list of Solution IDs still uses only those IDs.</p>`
      : '';
  return (
    `<form data-form="quick-files" class="quick-form">${scope}${website}<fieldset class="quick-group"><legend>Solutions</legend><p class="muted small">${why} Select a folder containing <code>Other/Solution.xml</code> or <code>solutions/&lt;name&gt;/solution.yml</code>.</p>${invalid}` +
    `${solutionsNote}` +
    `<ul class="quick-folders" data-folder-list="solution">${others.map((root) => folderRow(esc, 'solution', root)).join('')}</ul><button type="button" class="button small" data-pick-folder="solution">Add a Solution folder…</button></fieldset>` +
    '<div class="toolbar"><button type="submit" class="button primary">Save</button><button type="button" class="button quiet" data-quick-edit="">Cancel</button></div></form>'
  );
}

// The status list includes stored overrides and availability. A module's library alone does not.
const sensitiveMetadata = /(?:password|passwd|secret|token|authorization|cookie|api[_-]?key)["']?\s*[:=]/i;
const safeLabel = (value) => {
  if (typeof value !== 'string') return '';
  const text = value.trim().slice(0, 1024);
  return sensitiveMetadata.test(text) || /\b(?:bearer\s|eyJ[\w-]+\.|https?:\/\/)/i.test(text) ? '[redacted]' : text;
};
const displayLabel = (name, id) => (name && name !== id ? `${name} (${id})` : id);
const validId = (value) =>
  typeof value === 'string' &&
  /^[\w.-]+$/.test(value) &&
  !['.', '..', '__proto__', 'constructor', 'prototype'].includes(value) &&
  safeLabel(value) === value;
function presetGroup(item, modules) {
  if (item.source === 'stored') return 'Saved in the preview';
  if (!validId(item.pack)) return 'Built-in examples';
  return `Project module · ${displayLabel(modules.get(item.pack), item.pack)}`;
}
function configurationLink(item, status) {
  const id = item.configurationPreset;
  if (item.configurationUnavailableReason) return { reason: safeLabel(item.configurationUnavailableReason) };
  if (!id) return {};
  if (
    status.linkedPresetConfiguration !== true ||
    typeof id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)
  )
    return { reason: 'Linked settings are unavailable. You can still choose the data alone.' };
  return { id };
}
// These two projections are also the complete allowlist for Setup's discovered project relay.
export function presetPacks(packs) {
  if (!Array.isArray(packs?.packs)) return [];
  return packs.packs.filter((item) => validId(item?.id)).map((item) => ({ id: item.id, name: safeLabel(item.name) }));
}
function presetEntry(item, status) {
  const link = configurationLink(item, status);
  const reason =
    safeLabel(item.unavailableReason) ||
    (item.unavailable || item.available === false ? 'Unavailable in this preview.' : '');
  return {
    id: item.id,
    name: safeLabel(item.name),
    description: safeLabel(item.description),
    source: item.source === 'stored' ? 'stored' : 'builtin',
    pack: validId(item.pack) ? item.pack : undefined,
    unavailableReason: reason,
    configurationPreset: link.id,
    configurationUnavailableReason: link.reason,
  };
}
export function presetStatus(status) {
  const entries = status?.presets ?? status?.availablePresets;
  const startup = status?.startupPreset;
  const last = status?.lastAppliedPreset;
  return {
    startupPreset: validId(startup?.name) ? { name: startup.name, applied: startup.applied === true } : null,
    lastAppliedPreset: validId(last?.id) ? { id: last.id } : null,
    manualPresetApplication: status?.manualPresetApplication === true,
    linkedPresetConfiguration: status?.linkedPresetConfiguration === true,
    presets: Array.isArray(entries)
      ? entries.filter((item) => validId(item?.id)).map((item) => presetEntry(item, status))
      : [],
  };
}
export function presetChoices({ status, packs }) {
  const modules = new Map(presetPacks(packs).map((item) => [item.id, item.name]));
  const entries = presetStatus(status).presets;
  const byId = new Map();
  for (const item of entries) {
    const id = item.id;
    if (byId.has(id)) {
      byId.get(id).reason = 'Duplicate preset ID. Give each preset a unique ID.';
      continue;
    }
    byId.set(id, {
      id,
      label: displayLabel(item.name, id),
      description: item.description,
      group: presetGroup(item, modules),
      module: Boolean(item.pack),
      reason: item.unavailableReason,
      link: { id: item.configurationPreset, reason: item.configurationUnavailableReason },
    });
  }
  return [...byId.values()].sort((a, b) => Number(b.module) - Number(a.module));
}
function presetGroups(esc, presets, chosen) {
  const groups = new Map();
  for (const item of presets) {
    const text = [item.label, item.reason ? 'Unavailable' : item.description].filter(Boolean).join(' · ');
    const option = `<option value="${esc(item.id)}"${item.id === chosen ? ' selected' : ''}${item.reason ? ' disabled' : ''}>${esc(text)}</option>`;
    groups.set(item.group, (groups.get(item.group) ?? '') + option);
  }
  return [...groups].map(([label, html]) => `<optgroup label="${esc(label)}">${html}</optgroup>`).join('');
}
function runtimeStartup(esc, status) {
  const startup = status?.startupPreset;
  const last = status?.lastAppliedPreset;
  const verb = startup?.applied ? 'applied' : 'skipped';
  const atStart = validId(startup?.name) ? `At startup, ${esc(startup.name)} was ${verb}.` : '';
  const applied = validId(last?.id) ? `Last applied in this run · ${esc(last.id)}.` : '';
  return atStart || applied ? `<p class="muted small">${atStart} ${applied}</p>` : '';
}
export function presetDetails(esc, item, apply = false) {
  if (!item || item.reason) return '';
  const details = `<strong>${esc(item.label)}</strong> · ${esc(item.group)}`;
  const repair =
    apply && item.link.reason
      ? '<label class="checkbox-line"><input type="checkbox" name="discardPresetConfiguration">Use data only and remove the unavailable link from startup settings</label>'
      : '';
  const checked = apply ? ' checked' : '';
  const description = item.description ? `<p>${esc(item.description)}</p>` : '';
  const link = item.link.id
    ? `<label class="checkbox-line"><input type="checkbox" name="presetConfiguration" value="apply"${checked}>Also load linked settings (${esc(item.link.id)}). This can change the preview persona or scenario.</label>`
    : esc(item.link.reason ?? '');
  return `<p>${details}</p>${description}${link}${repair}`;
}
function unavailablePresets(esc, presets, missing) {
  const reasons = presets
    .filter((item) => item.reason)
    .map((item) => `<li>${esc(item.label)} · ${esc(item.reason)}</li>`);
  if (missing)
    reasons.unshift(`<li>${esc(missing)} is missing from this preview. Check the module and restart the preview.</li>`);
  return reasons.length ? `<ul class="quick-warn">${reasons.join('')}</ul>` : '';
}
function linkedStartupHint(esc, linked) {
  if (!linked?.preset && !linked?.presetConfiguration) return '';
  const preset = linked.preset
    ? `The linked project sets ${esc(linked.preset)} when no catalogue preset is chosen.`
    : '';
  const apply =
    linked.presetConfiguration === 'apply'
      ? 'The linked project enables linked settings. Change it to data-only there before saving a data-only choice here.'
      : '';
  return `<p class="quick-warn">${preset} ${apply}</p>`;
}
function manualStartup(esc, target, id) {
  const tick = target.presetConfiguration === 'apply' ? ' checked' : '';
  const link =
    target.kind === 'power-pages'
      ? `<label class="checkbox-line"><input type="checkbox" name="presetConfiguration" value="apply"${tick}>Also load linked settings if present. Verify the link in the preview before restarting.</label>`
      : '';
  return `<label class="quick-field">Startup preset ID (optional)<input type="text" name="preset" value="${esc(target.preset ?? '')}" id="${id}"></label><p class="muted small">Start this preview and use Refresh status to list its presets. A manually entered ID cannot be checked offline.</p>${link}`;
}
function presetControl(esc, presets, target, fieldId, missing) {
  const id = esc(fieldId);
  if (!presets.length) return manualStartup(esc, target, id);
  const extra = missing ? `<option value="${esc(missing)}" disabled selected>${esc(missing)} (missing)</option>` : '';
  return `<label class="quick-field">Startup preset<select id="${id}" name="preset"><option value="">No startup preset here</option>${presetGroups(esc, presets, target.preset)}${extra}</select></label>`;
}
const startupMode = (target) => target.presetMode ?? (target.preset || target.linkedStartup?.preset ? 'always' : '');
export function presetPickerHtml(esc, presets, target, status, fieldId) {
  if (!presets.length && status !== undefined)
    return `<p class="quick-warn" id="${esc(fieldId)}">No startup presets could be verified for this preview. Saved startup settings are unchanged. Check the project and use Refresh status.</p>`;
  const selected = presets.find((item) => item.id === target.preset);
  const missing = !selected && presets.length ? target.preset : '';
  const timing = startupMode(target);
  const defaultOption = timing ? '' : '<option value="" disabled selected>Choose a preset first</option>';
  const apply = target.presetConfiguration === 'apply';
  const manual = status?.manualPresetApplication ? ' For an immediate change, use Apply now in Lense Tweaks.' : '';
  return `<fieldset class="quick-group startup-presets"><legend>Startup data</legend>
    ${runtimeStartup(esc, status)}${linkedStartupHint(esc, target.linkedStartup)}
    ${presetControl(esc, presets, target, fieldId, missing)}
    ${unavailablePresets(esc, presets, missing)}
    <div data-preset-details role="status" data-revision="${esc(typeof status?.presetRevision === 'string' ? status.presetRevision : '')}">${presetDetails(esc, selected, apply)}</div>
    <label class="quick-field">When to load the preset<select name="presetMode">${defaultOption}
      <option value="bootstrap"${timing === 'bootstrap' ? ' selected' : ''}>Bootstrap · only without a state file</option>
      <option value="always"${timing === 'always' ? ' selected' : ''}>Every start · even with saved state</option>
    </select></label>
    <p class="muted small">Saving changes startup settings only.${manual} Bootstrap skips a preset if a state file exists. Dry-run ignores saved state and loads the preset each time. Every start can replace saved sections. Rows in project data files take priority at startup.</p>
  </fieldset>`;
}
export function packFieldset(esc, found) {
  if (!found.length) return '';
  const items = found
    .map(
      (item) =>
        `<label class="quick-choice compact"><input type="checkbox" name="pack" value="${esc(item.value)}"><span><strong><code>${esc(item.path)}</code></strong></span></label>`,
    )
    .join('');
  return `<fieldset class="quick-group"><legend>Sample data modules (optional)</legend><p class="muted small">Choose only modules you trust. Their code runs when the preview starts.</p>${items}</fieldset>`;
}
function dataStep({ state, esc, target, quick, presets, presetStatus }) {
  const found = quick?.candidates?.packs ?? [];
  const intro =
    target.packs.length || found.length
      ? '<p class="muted small">A sample data module can provide example presets and project data files.</p>'
      : '';
  let packs;
  if (target.packs.length) {
    const packItems = target.packs
      .map(
        (item) =>
          `<code>${esc(shortPath(state.directory, item.module))}</code>${item.exists ? '' : ' <span class="quick-warn">(file not found)</span>'}`,
      )
      .join(', ');
    packs = `<p>Sample data module: ${packItems}</p>`;
  } else if (found.length) {
    packs = packFieldset(esc, found);
  } else {
    packs =
      '<p class="muted">No sample data module was found. You can still try edits with “Keep changes only while it runs”.</p>';
  }
  const level = target.level ?? 'local-state';
  const localState =
    level === 'local-state'
      ? [
          [
            'local-state',
            [
              'Keep changes in local state',
              'Restarting the preview keeps your record changes in its local state file.',
            ],
          ],
        ]
      : [];
  const levels = [...localState, ...Object.entries(LEVELS)]
    .filter(([value]) => value !== 'deep' || level === 'deep')
    .map(([value, [title, text]]) =>
      choiceBox(esc, 'level', value, value === level, title, text, 'radio').replace(
        'class="quick-choice"',
        'class="quick-choice compact"',
      ),
    )
    .join('');
  return (
    `<form data-form="quick-data" class="quick-form">${intro}${packs}${presetPickerHtml(esc, presets, target, presetStatus, 'quick-preset')}<fieldset class="quick-group"><legend>When you add or change records in the preview</legend>${levels}</fieldset>` +
    '<div class="toolbar"><button type="submit" class="button primary">Save</button><button type="button" class="button quiet" data-quick-edit="">Cancel</button></div></form>'
  );
}

// What each Open button shows.
const OPENS = Object.freeze({
  website: [
    'Open website',
    'Your Power Pages site. You arrive as an anonymous visitor; use Sign in on the site to pick a test person.',
  ],
  apps: ['Open apps', 'Model-driven apps as staff see them.'],
  canvas: ['Open canvas apps', 'Your canvas apps.'],
  simulator: ['Open simulator', 'Sign in as test users, see and reset records, and check what is running.'],
});
export function runStep({
  state,
  esc,
  target,
  session,
  operation,
  restartHint,
  previewError,
  checking,
  presets,
  apps = [],
}) {
  if (!target) return '<p class="muted">Create your project first.</p>';
  return renderRunStep({ state, esc, target, session, operation, restartHint, previewError, checking, presets, apps });
}

function liveRunStep(state, esc) {
  // A Lense preview overlays your sources on a live portal in its own browser; setup does not start or stop it.
  const liveSiteText = state.runtime?.site ? ` · ${esc(state.runtime.site)}` : '';
  const liveRestartText = state.runtime?.restartCommand
    ? `<p class="muted small">To restart it, stop it in its terminal (Ctrl+C) and run <code>${esc(state.runtime.restartCommand)}</code>.</p>`
    : '';
  if (state.runtime?.product === 'Lense')
    return (
      `<p>Lense preview running${liveSiteText}: your local sources are shown on the live portal in the Lense browser window.</p>` +
      `${state.runtime.restartRequired === true ? '<p class="quick-warn">You changed settings. Restart Lense to use them.</p>' : ''}${liveRestartText}`
    );
  return null;
}

/** The site or configuration file that an operation belongs to when it is not the project shown, else null. */
export function otherOwner({ site = null, configuration }, target) {
  if (!configuration && site === (target?.project ? null : (target?.id ?? null))) return null;
  return [site, configuration].filter(Boolean).join(' in ') || 'another project';
}

function operationFailure(operation, target, esc) {
  const reason = String(operation?.message ?? '')
    .replace(/\{[^{}]*\}/g, ' ')
    .replace(/See startup log:.*/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (operation?.state !== 'failed' || otherOwner(operation, target)) return '';
  const verb = operation.step === 'stop' ? 'stop' : 'start';
  const details =
    reason !== operation.message
      ? `<details><summary>Technical details</summary><pre tabindex="0" aria-label="Preview error details">${esc(operation.message)}</pre></details>`
      : '';
  return `<div class="quick-error" role="alert"><p>The preview could not ${verb}. ${esc(reason)}</p>${details}</div>`;
}

function previewOpenLinks(target, session, apps) {
  let appLinks = [];
  if (target.parts.modelDriven && linkOf(session, 'modelDriven', '/main.aspx')) {
    if (apps.length)
      appLinks = apps.map(([id, name]) => [
        `app:${name || id}`,
        `${linkOf(session, 'modelDriven', '/main.aspx')}?appid=${encodeURIComponent(id)}`,
      ]);
    else appLinks = [['apps', linkOf(session, 'modelDriven', '/main.aspx')]];
  }
  return [
    target.parts.website && ['website', linkOf(session, 'powerPages', '/')],
    ...appLinks,
    target.parts.canvas && ['canvas', linkOf(session, 'canvas', '/_apps/canvas/')],
    ['simulator', linkOf(session, 'administration', '/_sim/')],
  ].filter((item) => item?.[1]);
}

function previewActionItems(opens, restart, esc) {
  const text = (key) =>
    key.startsWith('app:')
      ? [`Open ${key.slice(4)}`, 'A model-driven app of your project, as staff see it.']
      : OPENS[key];
  return opens
    .map(
      ([key, href], index) =>
        `<li><a class="button${index === 0 && !restart ? ' primary' : ''}" href="${esc(href)}" target="_blank" rel="noopener">${esc(text(key)[0])} ↗</a><span class="muted small">${esc(text(key)[1])}</span></li>`,
    )
    .join('');
}

function previewSampleDataHint(session, target, presets) {
  if (!(session.ready && target.packs.length && !target.preset && presets.some((item) => item.module && !item.reason)))
    return '';
  return `<p class="quick-hint">Your sample data module offers ${plural(presets.filter((item) => item.module && !item.reason).length, 'data set')}. <button type="button" class="button small" data-quick-edit="data">Choose starting data</button></p>`;
}

function previewApiHint(parts, session, esc) {
  if (!(parts.api && session.links?.dataverseApi)) return '';
  return `<p>Dataverse Web API for your scripts and tests: <code>${esc(new URL('/api/data/v9.2/', session.links.dataverseApi).href)}</code> <span class="muted small">It answers programs that send a sign-in token, as the real API does, so a browser shows an empty page. Test users and app secrets are under Organization identity &amp; API in the <a href="${esc(linkOf(session, 'administration', '/_sim/'))}" target="_blank" rel="noopener">simulator</a>.</span></p>`;
}

function renderStartedPreview({ state, esc, target, session, restartHint, presets, apps, failed, error }) {
  const parts = target.parts;
  const opens = previewOpenLinks(target, session, apps);
  const restart = restartHint || state.runtime?.restartRequired === true;
  const restartClass = restart ? ' primary' : '';
  const restartCommandHint = state.runtime?.restartCommand
    ? ` and start it again with <code>${esc(state.runtime.restartCommand)}</code>`
    : '';
  // A poll can complete while a button is pressed. Keep the process the user saw.
  const owner = session.profileMismatch === false ? ` data-preview-pid="${esc(session.pid)}"` : '';
  const controls = session.owned
    ? `<div class="toolbar"><button type="button" class="button${restartClass}" data-preview="restart"${owner}>Restart</button><button type="button" class="button quiet" data-preview="stop"${owner}>Stop</button></div>`
    : `<p class="muted small">This preview was started from a terminal: stop it there (Ctrl+C)${restartCommandHint}.</p>`;
  let readyText = 'Your preview is starting…';
  if (session.ready) readyText = `Your preview is running on this computer at <code>${esc(session.url)}</code>.`;
  else if (session.probe === 'no-answer') readyText = 'Your preview has not answered yet…';
  const openItems = previewActionItems(opens, restart, esc);
  return (
    `${failed}${error}${restart ? '<p class="quick-warn">You changed settings. Restart the preview to use them.</p>' : ''}` +
    `<p>${readyText}</p>` +
    previewSampleDataHint(session, target, presets) +
    previewApiHint(parts, session, esc) +
    `<ul class="quick-opens">${openItems}</ul>${controls}`
  );
}

function busyStep(operation, target, esc) {
  // One operation runs at a time for all projects of the folder: the page of another one names it and waits.
  const owner = otherOwner(operation, target);
  const whose = owner ? ` of ${owner}` : '';
  const text =
    operation.step === 'stop'
      ? `Stopping the preview${whose}…`
      : `Starting the preview${whose}… this can take a minute.`;
  const cancel =
    operation.cancellable && !owner
      ? '<div class="toolbar"><button type="button" class="button quiet" data-preview="stop">Cancel start</button></div>'
      : '';
  return `<p class="quick-busy" role="status"><span class="quick-spinner" aria-hidden="true"></span>${esc(text)}</p>${cancel}`;
}

function renderRunStep({ state, esc, target, session, operation, restartHint, previewError, checking, presets, apps }) {
  const live = liveRunStep(state, esc);
  if (live) return live;
  if (checking)
    return '<p class="quick-busy" role="status"><span class="quick-spinner" aria-hidden="true"></span>Checking whether your project is running…</p>';
  if (operation?.state === 'running') return busyStep(operation, target, esc);
  // A failed start shows its reason without the startup log lines; the full message stays one click away.
  const failed = operationFailure(operation, target, esc);
  const error = previewError ? kitNotice(esc, previewError) : '';
  if (!session && !filesReady(target))
    return `${failed}${error}<p>Choose the exported files for this project before starting the preview. <a href="#portals" data-quick-all>Review exported files in All settings</a>.</p>`;
  if (!session)
    return `${failed}${error}<p>The preview uses saved settings and runs on this computer. It never changes your live environment.</p><div class="toolbar"><button type="button" class="button primary" data-preview="start">Start preview</button></div>`;
  return renderStartedPreview({ state, esc, target, session, restartHint, presets, apps, failed, error });
}
const kitNotice = (esc, text) => `<p class="quick-error" role="alert">${esc(text)}</p>`;

function previewHealth(nodes, esc, productName) {
  if (!nodes.length) return '<p>The preview is running but reported no components to check.</p>';
  const bad = nodes.filter(unavailable);
  const ready = nodes.filter((node) => ['ready', 'listening'].includes(node.status)).length;
  const stand = nodes.filter((node) => node.status === 'placeholder').length;
  const standNote = stand
    ? `, ${stand} run as simplified local stand-ins for cloud services (fine for trying things out)`
    : '';
  const badItems = bad
    .map((node) => {
      const nodeStatus = String(node.id).startsWith('external:')
        ? 'is an outside service you start yourself; it is only needed if your project uses it.'
        : 'is not available.';
      return `<li><span><strong>${esc(productName(node))}</strong> ${nodeStatus}</span></li>`;
    })
    .join('');
  return (
    `<p>${bad.length ? 'The preview is running with issues to review.' : 'The preview is running.'} <span class="muted">${plural(ready, 'part')} ready${standNote}.</span></p>` +
    (bad.length ? `<ul class="quick-list">${badItems}</ul>` : '')
  );
}

export function checkStep({ state, esc, target, session, dashboard, dashboardError, productName, mapHtml, mapOpen }) {
  const matching = targetFindings(state, target);
  const findings = matching.map((item) => {
    const step = PLAIN[item.code];
    const fix = step
      ? `<button type="button" class="button quiet small" data-quick-edit="${step}">${{ kind: 'Edit what to run', files: 'Review files', data: 'Review sample data' }[step]}</button>`
      : `<a href="${esc(item.section ?? '#overview')}" data-quick-all>Review in All settings</a>`;
    return `<li><span>${esc(item.message)}</span>${fix}</li>`;
  });
  let health;
  if (session?.ready && dashboardError)
    health = `<p class="quick-warn">Setup could not read the preview health. It will try again automatically.${mapHtml ? ' The map shows the last reading.' : ''}</p>`;
  else if (session?.ready && dashboard?.nodes) health = previewHealth(dashboard.nodes, esc, productName);
  else if (session?.ready) health = '<p class="muted">Reading the running preview…</p>';
  else
    health = `<p class="muted">${matching.some((item) => !['#environments', '#packs'].includes(item.section)) ? 'Review these findings before you start the preview.' : 'Start the preview to check which project features are available.'}</p>`;
  const findingsHtml = findings.length ? `<ul class="quick-list">${findings.join('')}</ul>` : '';
  const openAttribute = mapOpen ? ' open' : '';
  return (
    `${findingsHtml}${health}` +
    (mapHtml
      ? `<details class="disclosure quick-map" data-section-key="quick-map"${openAttribute}><summary>See how everything connects</summary>${mapHtml}</details>`
      : '')
  );
}

// The runtime switches of a choice of parts; a switch the runtime has on by default is only written to turn it off.
export const switchesFor = (parts) => {
  const kind = kindFor(parts);
  return {
    ...(parts.api ? { dataverse: { enabled: true } } : {}),
    ...(!parts.modelDriven && kind !== 'dataverse-api' ? { modelDriven: { enabled: false } } : {}),
    ...(!parts.canvas && kind !== 'dataverse-api' ? { canvas: { enabled: false } } : {}),
  };
};
// Deployment profiles found in a website export, registered by name with no default, so none applies until one is chosen.
const profilesFor = (portal) =>
  portal?.profiles?.length
    ? {
        deploymentProfiles: {
          profiles: Object.fromEntries(portal.profiles.map((item) => [item.name, { pages: { source: item.file } }])),
        },
      }
    : {};
/** Project names for the chosen websites: one website takes `name`; several are each named after their website or folder. */
function websiteNames(name, portals) {
  const used = new Set(),
    own = (portal) =>
      slugName(
        portal?.name ??
          String(portal?.value ?? '')
            .split('/')
            .pop(),
      );
  return portals.map((portal) => {
    const base = portals.length > 1 ? own(portal) : name;
    let id = base;
    for (let counter = 2; used.has(id); counter++) id = `${base}-${counter}`; // NOSONAR: loop variable is advanced in the body on purpose
    used.add(id);
    return id;
  });
}
function selectedWebsites(found, websites, websitePath, project) {
  const chosen = websites ? found.filter((item) => websites.includes(item.value)) : found;
  if (found.length && !chosen.length)
    throw new Error('Select at least one website export or clear Power Pages website.');
  if (!chosen.length && websitePath) return [{ value: websitePath }];
  if (project && !chosen.length) throw new Error('Choose the website export folder or start with the Web API only.');
  return chosen;
}
/**
 * The configuration document Quick setup and All settings create: one project per chosen website export (each with its own
 * local address and the deployment profiles found in it), or one app or API project without a website; the found Solutions
 * and sample data module, and dry run. `websites` lists the chosen website exports (default: all found), and
 * `dataModelOf` answers the declared data model of one of them.
 */
export function createDocument({
  parts,
  name,
  project,
  candidates,
  port = 8787,
  ports = [],
  apiPort = null,
  websites = null,
  websitePath = '',
  packPaths = [],
  dataModelOf = () => '',
}) {
  const kind = kindFor(parts),
    found = candidates?.portals ?? [],
    solutions = (candidates?.solutions ?? []).map((item) => item.value),
    packs = (candidates?.packs ?? []).filter((item) => packPaths.includes(item.value));
  const chosen = kind === 'power-pages' ? selectedWebsites(found, websites, websitePath, project) : [];
  // A data module is registered by its path, so the runtime uses the id the module declares.
  const dataPacks = packs.map((item) => item.value),
    switches = switchesFor(parts);
  // The API keeps one address across restarts, so scripts and tests can be pointed at it once.
  if (switches.dataverse && apiPort) switches.dataverse.port = apiPort;
  const modelFor = (portal) => {
    const dataModel = dataModelOf(portal);
    return dataModel ? { dataModel } : {};
  };
  const names = websiteNames(name, chosen.length ? chosen : [null]);
  if (project)
    return {
      version: 2,
      runtime: { kind },
      simulation: { level: 'dry-run' },
      ...(chosen.length
        ? {
            defaultPortal: names[0],
            portals: chosen.map((portal, index) => ({
              id: names[index],
              path: portal.value,
              ...modelFor(portal),
              ...profilesFor(portal),
            })),
          }
        : {}),
      solutions: solutions.map((path, index) => ({ id: `solution-${index + 1}`, path })),
      ...(dataPacks.length ? { dataPacks } : {}),
      ...switches,
    };
  const site = (portal, index) => {
    const local = ports[index] ?? port + index;
    // Only the first project keeps the fixed Web API port; the others pick a free one at every start.
    const own = index && switches.dataverse ? { dataverse: { ...switches.dataverse, port: 0 } } : {};
    return {
      ...(kind === 'power-pages'
        ? { source: portal?.value ?? '.', defaultEnv: 'local', environments: { local: `${LOCAL}${local}` } }
        : {}),
      mirage: {
        port: local,
        runtime: { kind },
        simulation: { level: 'dry-run' },
        ...(solutions.length ? { solutionRoots: solutions } : {}),
        ...(dataPacks.length ? { dataPacks } : {}),
        ...switches,
        ...own,
        ...(kind === 'power-pages' ? modelFor(portal) : {}),
        ...profilesFor(portal),
      },
    };
  };
  return {
    sourceRoot: '.',
    defaultSite: names[0],
    sites: Object.fromEntries(
      (chosen.length ? chosen : [null]).map((portal, index) => [names[index], site(portal, index)]),
    ),
  };
}

const set = (path, value) => ({ op: 'set', path, value });
const remove = (path) => ({ op: 'delete', path });
function appendSwitchEdits(edits, prefix, target, parts, kind) {
  const api = target.switches?.dataverse?.enabled === true;
  if (parts.api && !api) edits.push(set([...prefix, 'dataverse', 'enabled'], true));
  if (!parts.api && api) edits.push(set([...prefix, 'dataverse', 'enabled'], false));
  for (const key of ['modelDriven', 'canvas']) {
    const off = !parts[key] && kind !== 'dataverse-api',
      wasOff = target.switches?.[key]?.enabled === false;
    if (off && !wasOff) edits.push(set([...prefix, key, 'enabled'], false));
    if (!off && wasOff) edits.push(remove([...prefix, key, 'enabled']));
  }
}

function appendNewSiteEdits(edits, target, kind, candidates) {
  if (kind !== 'power-pages' || target.project) return;
  const site = ['sites', target.id];
  if (!target.source) edits.push(set([...site, 'source'], candidates?.portals?.[0]?.value ?? '.'));
  if (!Object.keys(target.environments ?? {}).length)
    edits.push(
      set([...site, 'defaultEnv'], 'local'),
      set([...site, 'environments', 'local'], `${LOCAL}${target.port || 8787}`),
    );
}

/** Edits for a new choice of parts: the runtime kind and its switches; a new website gets a source and a local address. */
export function partsEdits(target, parts, candidates) {
  const kind = kindFor(parts),
    prefix = target.project ? [] : ['sites', target.id, 'mirage'],
    edits = [];
  if (kind !== target.kind) edits.push(set([...prefix, 'runtime', 'kind'], kind));
  appendSwitchEdits(edits, prefix, target, parts, kind);
  appendNewSiteEdits(edits, target, kind, candidates);
  return edits;
}
/** The value of a choice setting from the text of its option: a number, a switch or null is not written as text. */
export function choiceValue(choices, text) {
  const index = (choices ?? []).findIndex((choice) => String(choice) === text);
  return index < 0 ? text : choices[index];
}
/** The edit for a changed declaration of the data model in the file of `layer`; '' leaves the model undeclared. */
export function dataModelEdits(path, current, chosen, layer = 'shared') {
  if (chosen === undefined || chosen === shownDataModel(current, layer)) return [];
  if (layer === 'shared' && current?.layers?.personal.states)
    throw new Error(
      'Your personal settings override this data model. Select the personal file under All settings before saving.',
    );
  if (chosen === INHERITED) return [remove(path)];
  // An explicit null masks an inherited value, as for the startup preset; a deletion would bring it back.
  return [chosen || current?.layers?.[layer]?.inherited ? set(path, chosen || null) : remove(path)];
}
/** Edits for the chosen website export, its data model and the Solution folders. */
export function filesEdits(target, { website, solutions, dataModel, layer }) {
  const prefix = ['sites', target.id],
    edits = [];
  if (target.parts.website && website && !samePath(website, target.source))
    edits.push(set([...prefix, 'source'], website));
  if (target.parts.website)
    edits.push(...dataModelEdits([...prefix, 'mirage', 'dataModel'], target.dataModel, dataModel, layer));
  const unique = selectedSolutions(target.solutionRoots, solutions);
  if (unique.map(sourcePath).join('\n') !== target.solutionRoots.map(sourcePath).join('\n'))
    edits.push(
      unique.length || target.defaultSolutions?.length
        ? set([...prefix, 'mirage', 'solutionRoots'], unique)
        : remove([...prefix, 'mirage', 'solutionRoots']),
    );
  return edits;
}
function presetEdit(path, preset) {
  if (preset && !validId(preset)) throw new Error('Use a valid startup preset ID.');
  // An explicit null masks an inherited catalogue default, while deletion would silently restore it.
  return set(path, preset || null);
}
function startupEdits(target, prefix, { preset, presetMode, presetConfiguration, discardLink }) {
  const edits = [];
  const changed = preset !== undefined && preset !== (target.preset ?? '');
  if (changed) edits.push(presetEdit([...prefix, 'preset'], preset));
  const mode = presetMode || (changed && preset && !target.presetMode ? 'bootstrap' : '');
  if (mode && mode !== startupMode(target)) edits.push(set([...prefix, 'presetMode'], mode));
  let link = presetConfiguration;
  if (discardLink || (changed && !link)) link = 'data-only';
  if (link && link !== (target.presetConfiguration ?? 'data-only'))
    edits.push(set([...prefix, 'presetConfiguration'], link));
  return edits;
}

// Checkboxes are submitted in discovery order. Retain the user's layer order and original path spellings.
export function selectedSolutions(roots, solutions) {
  const selected = new Map(solutions.filter(Boolean).map((item) => [sourcePath(item), item]));
  const existing = roots.filter((item) => selected.delete(sourcePath(item)));
  return [...existing, ...selected.values()];
}
/** Edits for the starting data, newly registered data modules and how record changes are kept. */
export function dataEdits(target, values) {
  const { preset, presetConfiguration, packs = [], level, layer = 'shared' } = values;
  const prefix = target.project ? [] : ['sites', target.id, 'mirage'];
  const edits = startupEdits(target, prefix, values);
  if (layer === 'shared' && edits.some((edit) => target.personalStartup?.includes(edit.path.at(-1))))
    throw new Error(
      'Your personal settings override this startup choice. Select the personal file under All settings before saving.',
    );
  if (
    edits.length &&
    target.linkedStartup?.presetConfiguration === 'apply' &&
    preset &&
    presetConfiguration !== 'apply'
  )
    throw new Error('The linked project enables linked settings. Set presetConfiguration to data-only there first.');
  if (packs.length) edits.push(set([...prefix, 'dataPacks'], packs));
  if (level && level !== 'local-state' && level !== target.level) edits.push(set([...prefix, 'simulation'], { level }));
  return edits;
}
