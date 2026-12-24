import { catalogueOptions, loadCatalogue, loadConfig, mirageOnlySite } from '../config.mjs';
import { PortalModel } from '../portal-model.mjs';
import { auditResources } from '../resource-audit.mjs';
import { auditCodeComponents } from '../pcf-audit.mjs';
import { plural, sortFindings, summarizedErrors, summarizeSites, summaryLines, totalLines } from '../findings.mjs';

// One code component finding as an audit warning: "<file>: <code> (<name>): <reason>".
function codeComponentWarning(finding) {
  const location = finding.relativePath ? `${finding.relativePath}: ` : '';
  const name = finding.name ? ` (${finding.name})` : '';
  return `${location}${finding.code}${name}: ${finding.reason}`;
}

// A Mirage-only site has no portal export to audit; under --all it is reported as skipped when the catalogue has a portal.
function skippedReport(site) {
  return {
    site,
    skipped: {
      code: 'mirage_only_site',
      reason: 'Mirage-only site without a portal export: not a Lense target, so it is not audited',
    },
    errors: [],
    resources: [],
  };
}

async function auditSite(args, catalogue, site, env = args.env) {
  try {
    const cfg = await loadConfig({
      ...catalogueOptions(args),
      site,
      env,
    });
    const report = auditResources(await PortalModel.create(cfg.sourceDir), cfg.site);
    // Code component tags against the Solution and pcf.sources catalogue (lense/pcf-audit.mjs): a finding is a warning
    // and leaves the audit incomplete.
    // A failure of these checks (an unreadable Solution) is their own finding, never the site's inventory error.
    const codeComponents = await auditCodeComponents(cfg).catch((error) => ({
      references: null,
      findings: [{ code: 'PCF_AUDIT_FAILED', reason: error.message }],
    }));
    if (codeComponents.findings.length) {
      report.warnings = [...report.warnings, ...codeComponents.findings.map(codeComponentWarning)];
      report.coverage = { ...report.coverage, complete: false };
    }
    return { site: cfg.siteName, environment: cfg.envName, ...report, codeComponents };
  } catch (err) {
    return {
      site: site ?? catalogue.settings.values.PAQVILO_SITE ?? catalogue.root.defaultSite,
      ...(env ? { environment: env } : {}),
      coverage: { inventoryComplete: false, complete: false, runtimeVerified: false },
      errors: [{ reason: err.message }],
      resources: [],
    };
  }
}

/** The findings of one site: what could not be read, then the resources without a mapping, then the warnings. */
function auditFindings(item) {
  const unmapped = item.resources.filter(({ status }) => status === 'gap' || status === 'blocked');
  return sortFindings([
    ...item.errors.map((error) => ({
      severity: 'error',
      code: error.code ?? 'AUDIT_ERROR',
      file: error.relativePath,
      message: error.reason,
      shown: `ERROR: ${error.relativePath ?? ''}: ${error.reason}`,
    })),
    ...unmapped.map(({ status, id, reason }) => ({
      severity: 'warning',
      code: status,
      message: `${id}: ${reason}`,
      shown: `${status.toUpperCase()}: ${id}: ${reason}`,
    })),
    ...(item.diagnostics ?? []).map(({ code, relativePath, reason }) => ({
      severity: 'warning',
      code,
      message: `${relativePath}: ${reason}`,
      shown: `WARNING: ${relativePath}: ${reason}`,
    })),
    ...(item.warnings ?? []).map((warning) => ({
      severity: 'warning',
      code: 'AUDIT_WARNING',
      message: warning,
      shown: `WARNING: ${warning}`,
    })),
  ]);
}

/** Prints the sites. With --summary they are the entries of summarizeSites, and `totals` counts all of them. */
function printReports(reports, totals) {
  console.log('Independent offline resource inventory (mapping does not prove browser coverage)');
  for (const item of reports) {
    if (item.skipped) {
      console.log(`\n${item.site}: skipped (${item.skipped.reason})`);
      continue;
    }
    let summary = 'inventory failed';
    if (item.totals)
      summary = `${item.totals.mapped}/${item.totals.resources} mapped, ${item.totals.blocked} blocked, ${plural(item.totals.gaps, 'gap')}, ${item.totals.inactive} inactive, ${item.totals.deployment} deployment metadata, ${item.totals.disabled} disabled`;
    const label = item.environment ? `${item.site} (${item.environment})` : item.site;
    console.log(`\n${label}: ${summary}`);
    const lines = totals ? summaryLines(item.findingSummary) : auditFindings(item).map(({ shown }) => shown);
    for (const line of lines) console.log(`  ${line}`);
  }
  if (totals) for (const line of totalLines(totals)) console.log(line);
}

/** What --summary keeps of one site: its totals and coverage, and its findings as counts and errors. */
function summarizedReport(item, findingSummary) {
  if (item.skipped) return item;
  const { site, environment, totals, coverage } = item;
  return {
    site,
    ...(environment ? { environment } : {}),
    totals,
    coverage,
    errors: summarizedErrors(item.errors),
    findingSummary,
  };
}

async function auditTargets(args, catalogue) {
  const hasPortal = Object.values(catalogue.sites).some((site) => !mirageOnlySite(site));
  const reports = [];
  for (const site of args.all ? Object.keys(catalogue.sites) : [args.site]) {
    if (args.all && hasPortal && mirageOnlySite(catalogue.sites[site])) {
      reports.push(skippedReport(site));
      continue;
    }
    const environments = args.all ? Object.keys(catalogue.sites[site].environments) : [];
    for (const env of environments.length ? environments : [args.env])
      reports.push(await auditSite(args, catalogue, site, env));
  }
  return reports;
}

export default async function audit(_cfg, args) {
  const catalogue = loadCatalogue(catalogueOptions(args));
  const reports = await auditTargets(args, catalogue);
  const audited = reports.filter((report) => !report.skipped);
  const complete = audited.length > 0 && audited.every((report) => report.coverage.complete);
  const ok =
    audited.length > 0 && audited.every((report) => report.coverage.inventoryComplete) && (!args.strict || complete);
  const found = reports.flatMap((report) => report.errors ?? []);
  const errors = args.summary ? summarizedErrors(found) : found;
  const { reports: shown, totals } = args.summary
    ? summarizeSites(reports, (item) => (item.skipped ? [] : auditFindings(item)), summarizedReport)
    : { reports };
  if (args.strict && !complete) {
    const total = (key) => reports.reduce((sum, report) => sum + (report.totals?.[key] ?? 0), 0);
    const diagnostics = reports.reduce(
      (sum, report) => sum + (report.diagnostics?.length ?? 0) + (report.warnings?.length ?? 0),
      0,
    );
    errors.push({
      code: 'strict_failed',
      message: `Strict source audit failed: ${plural(total('blocked'), 'blocked resource')}, ${plural(total('gaps'), 'gap')}, ${plural(total('disabled'), 'disabled resource')} and ${plural(diagnostics, 'diagnostic')}; inventory is incomplete or coverage needs attention.`,
      blocked: total('blocked'),
      gaps: total('gaps'),
      disabled: total('disabled'),
      diagnostics,
    });
  }
  const report = {
    schemaVersion: 1,
    command: 'audit',
    ok,
    offline: true,
    writesFiles: [],
    errors,
    complete,
    reports: shown,
    ...(totals ? { totals } : {}),
  };
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printReports(shown, totals);
  return ok ? 0 : 1;
}
