// Terminal summaries and event logs for an active overlay.
import { redactText, redactUrl } from './agent-server.mjs';
import { paqviloCommand } from './command-hint.mjs';
import { describeMirage } from './mirage-identity.mjs';
import { printable } from './printable.mjs';
import { servedVersionLine } from './served-version.mjs';
import { sourceSelectionText } from './source-reports.mjs';

export const time = () => new Date().toLocaleTimeString('en-GB');
/** Lines of every activated portal share one terminal: say which one they belong to. */
export const tag = (session) => `${session.cfg.siteName ?? 'portal'}@${session.cfg.envName ?? 'env'}`;
const short = (commit) => (typeof commit === 'string' ? commit.slice(0, 7) : null);
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

export const displayRequest = (value) => (value?.startsWith('/') ? value.split(/[?#]/, 1)[0] : redactUrl(value));

function logHitNotes(hit, label, log) {
  for (const note of hit.notes ?? []) log(`${time()}  ${label}  WARN   ${hit.url}  ${note.rel}: ${note.reason}`);
}

function logVerboseHit(hit, label, verbose, log) {
  if (!verbose && hit.page) return false;
  if (hit.type === 'file') log(`${time()}  ${label}  local  ${hit.url}  <-  ${hit.sources[0].rel}`);
  else
    for (const source of hit.sources ?? [])
      log(`${time()}  ${label}  html   ${hit.url}  ${source.action}  <-  ${source.rel}`);
  return true;
}

function prepareHitTally(hit, tallies, pageUrls, flush) {
  if (hit.navigation) {
    flush(hit.page);
    pageUrls.set(hit.page, hit.url);
    tallies.set(hit.page, { url: hit.url, files: 0, blocks: 0, patches: 0, late: false, timer: null });
  } else if (!tallies.has(hit.page)) {
    // sources requested after the summary of this page was printed (lazy loads, polling)
    if (!hit.sources?.length) return null;
    tallies.set(hit.page, {
      url: pageUrls.get(hit.page) ?? hit.url,
      files: 0,
      blocks: 0,
      patches: 0,
      late: true,
      timer: null,
    });
  }
  return tallies.get(hit.page);
}

function countHitSources(hit, tally) {
  if (hit.type === 'file') {
    tally.files++;
    return;
  }
  for (const source of hit.sources ?? []) {
    if (String(source.action).startsWith('patched')) tally.patches++;
    else tally.blocks++;
  }
}

function printMirageSummary(cfg, model, log) {
  log(
    'runtime     Mirage renders local sources and owns page reloads; the toolkit panel remains available for inspection and editing',
  );
  log(`source map  ${model.webFileByUrl.size} web-file URLs, ${model.inlineSources.length} inline sources`);
}

function printBaselineSummary(session, cfg, log) {
  const requested = cfg.site.markup.requestedBaseline ?? cfg.site.markup.baseline;
  let pinned = ' (unavailable)';
  if (session.baseline.available)
    pinned =
      requested !== session.baseline.spec
        ? ` (pinned at ${short(session.baseline.commit)})`
        : ` @ ${short(session.baseline.commit)}`;
  log(`scope       ${cfg.site.scope}, baseline ${requested}${pinned}`);
  if (session.head) {
    const pinHint = requested === 'HEAD' ? '; Pin HEAD in the panel to update it' : '';
    const drift =
      session.baseline.available && session.head.commit !== session.baseline.commit
        ? `   (HEAD differs from the baseline${pinHint})`
        : '';
    const headLabel = session.head.branch ? `branch ${session.head.branch}` : 'detached HEAD';
    log(`git         ${headLabel} @ ${short(session.head.commit)}${drift}`);
  }
}

function printSummaryDiagnostics(session, cfg, model, rewriter, log) {
  if (!session.baseline.available)
    log(
      `  WARNING: "${cfg.site.markup.baseline}" is not a git ref here, so there is no baseline: template/snippet changes cannot be shown${cfg.site.scope === 'changed' ? " and scope 'changed' overrides nothing" : ''}`,
    );
  for (const warning of model.warnings.slice(0, 3)) log(`  note: ${warning}`);
  for (const unsupported of rewriter.unsupported.slice(0, 3))
    log(`  NEEDS DEPLOY: ${unsupported.rel} - ${unsupported.reason}`);
  if (model.warnings.length > 3 || rewriter.unsupported.length > 3)
    log(
      `diagnostics ${plural(model.warnings.length, 'source warning')}, ${plural(rewriter.unsupported.length, 'deployment-only source')}; full details in the panel or "${paqviloCommand(['lense', 'doctor'], { script: 'doctor' })}"`,
    );
}

/**
 * What the overlay served, on the terminal. A page load produces dozens of file hits; they are
 * folded into one line per navigation so warnings and saves stay visible all day. PAQVILO_DEBUG
 * (or `verbose`) prints every file. Warnings and faults are printed as they happen.
 */
export function logHits(
  session,
  log = console.log,
  { verbose = Boolean(process.env.PAQVILO_DEBUG), settleMs = 700 } = {},
) {
  const label = tag(session);
  const tallies = new Map();
  const pageUrls = new WeakMap();
  const plural = (n, word, suffix = 's') => `${n} ${word}${n === 1 ? '' : suffix}`;
  const flush = (page) => {
    const tally = tallies.get(page);
    if (!tally) return;
    clearTimeout(tally.timer);
    tallies.delete(page);
    const parts = [];
    if (tally.files) parts.push(plural(tally.files, 'local file'));
    if (tally.blocks) parts.push(plural(tally.blocks, 'inline block'));
    if (tally.patches) parts.push(plural(tally.patches, 'patch', 'es'));
    log(
      `${time()}  ${label}  page   ${tally.url}  ${tally.late ? 'later: ' : ''}${parts.length ? parts.join(', ') : 'nothing from local sources'}`,
    );
  };
  const onHit = (source) => {
    const url = displayRequest(source.url);
    const hit = url === source.url ? source : { ...source, url };
    logHitNotes(hit, label, log);
    if (logVerboseHit(hit, label, verbose, log)) return;
    if (hit.uncommitted && !shownUrls.has(hit.page)) shownUrls.set(hit.page, pageUrls.get(hit.page));
    const tally = prepareHitTally(hit, tallies, pageUrls, flush);
    if (!tally) return;
    countHitSources(hit, tally);
    clearTimeout(tally.timer);
    tally.timer = setTimeout(() => flush(hit.page), settleMs);
    tally.timer.unref?.();
  };
  const onFault = (err, url) =>
    log(
      `${time()}  ${label}  ERROR  overlay could not apply to ${displayRequest(url)}: ${redactText(err.message.split('\n')[0])}`,
    );
  // The portal serves another version of some files than the baseline: said once per set of files, when Git has
  // been asked which version it is.
  let servedSaid = '';
  const onServed = (snapshot) => {
    const text = servedVersionLine(snapshot);
    if (!text || text === servedSaid) return;
    servedSaid = text;
    log(`${time()}  ${label}  NOTE   ${text}`);
  };
  // The address opened no page (a download, a 204 answer): the lines after it are about the page still shown.
  const shownUrls = new WeakMap();
  const onCancelled = ({ page }) => {
    if (!shownUrls.has(page)) return;
    const url = shownUrls.get(page);
    shownUrls.delete(page);
    pageUrls.set(page, url);
    const tally = tallies.get(page);
    if (!tally) return;
    if (tally.files + tally.blocks + tally.patches) Object.assign(tally, { url: url ?? tally.url, late: true });
    else {
      clearTimeout(tally.timer);
      tallies.delete(page);
    }
  };
  const onCommitted = ({ page }) => shownUrls.delete(page);
  session.on('hit', onHit);
  session.on('navigation-cancelled', onCancelled);
  session.on('navigation-committed', onCommitted);
  session.on('fault', onFault);
  session.on('served', onServed);
  return () => {
    session.off('hit', onHit);
    session.off('navigation-cancelled', onCancelled);
    session.off('navigation-committed', onCommitted);
    session.off('fault', onFault);
    session.off('served', onServed);
    for (const tally of tallies.values()) clearTimeout(tally.timer);
    tallies.clear();
  };
}

/**
 * The site id this session's Mirage reports (runtime.site). A Mirage session's siteName is a display name ("portal
 * Mirage"); its runtime reports the catalogue site it was started for, or the project's portal without a catalogue.
 */
function sessionSiteId(cfg) {
  if (!cfg.mirage) return cfg.siteName;
  return cfg.configFile ? (cfg.catalogueSite ?? cfg.mirageSite) : cfg.mirageSession?.portal;
}

/** Which Mirage serves the target (cfg.mirageIdentity), and a note when it reports another site. */
export function logServedBy(cfg, log = console.log) {
  if (!cfg.mirageIdentity) return;
  log(`served by   ${cfg.siteName} @ ${cfg.envName}: ${describeMirage(cfg.mirageIdentity)}`);
  const servedSite = cfg.mirageIdentity.runtime.site;
  const site = sessionSiteId(cfg);
  if (servedSite && site && servedSite !== site)
    log(`  note: the Mirage at ${cfg.origin} reports site ${printable(servedSite)}; this session's site is ${site}.`);
}

export function printSummary(session, log = console.log) {
  const { cfg, model, rewriter } = session;
  log(`site        ${cfg.siteName} @ ${cfg.envName}  ${cfg.origin}`);
  if (cfg.chosen)
    log(
      `            (site from ${cfg.chosen.site}, environment from ${cfg.chosen.env}; "${paqviloCommand(['lense', 'list'], { script: 'list', config: cfg.configFile })}" shows the choices)`,
    );
  for (const note of cfg.notes ?? []) log(`  note: ${note}`);
  if (cfg.localCorrections) log(`  note: ${printable(cfg.localCorrections.message)}.`);
  if (cfg.caution)
    log(
      `  CAUTION: ${cfg.envName} holds real data. Nothing is uploaded, but what you do in the browser there is real.`,
    );
  log(
    `sources     ${cfg.sourceDir}${model.format === 'enhanced' ? '   (enhanced data model: page JS/CSS, templates and snippets are fields of the component XML)' : ''}`,
  );
  if (cfg.sourceSelection) {
    log(sourceSelectionText(cfg.sourceSelection, 'at launch'));
    log('            Source profile changes take effect on the next launch.');
  }
  if (cfg.mirage) {
    printMirageSummary(cfg, model, log);
    return;
  }
  printBaselineSummary(session, cfg, log);
  log(`web files   ${model.webFileByUrl.size} URLs mapped to local files`);
  log(`inline      ${rewriter.activeBlocks} custom JS/CSS blocks (pages, forms, lists)`);
  log(`markup      ${rewriter.patches.length} changed templates/snippets/page copies patched into pages`);
  printSummaryDiagnostics(session, cfg, model, rewriter, log);
}
