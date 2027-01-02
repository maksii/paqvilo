// The accepted findings of a site (the setting mirage.acceptedFindings) for one analysis: which findings and which inputs
// that could not be read an entry accepts, and whether the accepted ones are all that makes the analysis incomplete.
import {
  acceptedFindingsOf,
  configuredAcceptedFindings,
  readAcceptedFindings,
} from '../../mirage/lib/accepted-findings.mjs';
import { resolveAcceptedFindings } from '../../mirage/lib/corrections-settings.mjs';
import { judgeRequests, nearRequests } from './accepted-requests.mjs';
import { INCOMPLETE_RULES } from './app-rules.mjs';
import { LIMIT_REASONS } from './limits.mjs';
import { readableProject } from './project.mjs';
import { configuredProfiles, projectPortal, settingsProfile } from './settings-profile.mjs';

/** The skipped inputs that say that the analysis could not be done as it was asked for. */
const FAILED_RUN = new Set([
  ...Object.keys(LIMIT_REASONS),
  'archive-reader-limit',
  'archive-depth-limit',
  'no-supported-sources',
  'no-recognized-platform-sources',
  'ignored-root',
  'unreadable-source-root',
  'unsupported-source-root',
  'unreadable-directory',
]);
const INVENTORY_DOMAINS = new Set(['power-pages', 'web-content']);
const cannotAccept = (reason) => FAILED_RUN.has(reason) || /-(?:budget|limit)$/.test(reason);

/**
 * The accepted findings that a site or its project configures, for a run of `command` with the requested deployment
 * profile; null without the setting.
 */
export async function siteAcceptedFindings(cfg, { command, deploymentProfile }) {
  const project = readableProject(cfg);
  const inProject = (value) => value && { acceptedFindings: resolveAcceptedFindings(value, project.base) };
  const configured = configuredAcceptedFindings({
    catalogue: cfg.mirageConfig,
    portal: project && inProject(projectPortal(cfg, project)?.acceptedFindings),
    // As for the other settings, one that the project states replaces the inherited one, and null drops it.
    project:
      project?.value.acceptedFindings === undefined ? project?.inherited : inProject(project.value.acceptedFindings),
  });
  if (!configured) return null;
  return acceptedFindingsOf(await readAcceptedFindings(configured), {
    command,
    site: cfg.siteName ?? project?.inherited?.name,
    environment: cfg.envName ?? project?.inherited?.environment,
    profile: settingsProfile(cfg, project, deploymentProfile)?.profile ?? null,
    profileConfig: configuredProfiles(cfg, project),
    judge: judgeRequests,
    nearMiss: nearRequests,
  });
}

/** What a domain names as not read; undefined when it does not say it. */
function domainGaps({ domain, skipped, limitations }, findings) {
  if (skipped) return skipped;
  const rules = INCOMPLETE_RULES[domain];
  if (rules) return findings.filter(({ ruleId }) => rules.includes(ruleId));
  const listed = (limitations ?? []).filter((item) => item?.reason);
  return listed.length ? listed : undefined;
}

/** Whether an entry accepts a gap itself, or the finding about the missing payload that the same file has beside it. */
const isAccepted = ({ accepted, file, reason }, findings) =>
  Boolean(accepted) ||
  (reason?.startsWith('component-payload-') &&
    findings.some((finding) => finding.accepted && finding.ruleId === 'PAQ-SOURCE-002' && finding.file === file));

/**
 * Marks the findings and the skipped inputs that `accepted` accepts with their entry. `explainsGaps` says that something
 * was not read and that entries accept all of it; `counts` are the accepted findings by severity.
 */
export function acceptAnalysis(accepted, { input, findings, domains }) {
  // The domains power-pages and web-content take their state from the inventory.
  const named = domains
    .filter(({ domain, files, complete }) => files && complete === false && !INVENTORY_DOMAINS.has(domain))
    .map((domain) => domainGaps(domain, findings));
  const skipped = [...new Set([...input.skipped, ...named.flat().filter((gap) => gap?.reason)])];
  const gaps = skipped.map((gap) => ({
    code: gap.reason,
    file: gap.file,
    cannotAccept: cannotAccept(gap.reason),
    gap,
  }));
  const entries = accepted.accept([...findings, ...gaps]);
  const counts = { error: 0, warning: 0, hint: 0 };
  for (const [finding, entry] of entries) {
    (finding.gap ?? finding).accepted = entry;
    if (!finding.gap) counts[finding.severity]++;
  }
  const unread = [...skipped, ...findings.filter(({ ruleId }) => ruleId === 'PAQ-SOURCE-001'), ...named.flat()];
  return {
    explainsGaps:
      unread.length > 0 &&
      // Beyond this number the inventory keeps no list of what it skipped.
      input.skipped.length < input.limits.files &&
      named.every((list) => list?.length > 0) &&
      unread.every((gap) => isAccepted(gap, findings)),
    counts: entries.size ? counts : null,
  };
}

/**
 * Adds the entries of the accepted findings to the report of a site. An entry that is stale, expired or cannot be accepted
 * fails a `gated` run as an error; otherwise it is a finding of the report.
 */
export function reportAcceptedFindings(report, accepted, { gated, isChecked }) {
  if (!accepted) return;
  const { entries, problems } = accepted.result({ isChecked });
  report.acceptedFindings = entries;
  if (!problems.length) return;
  if (gated) {
    report.errors.push(...problems.map(({ code, message }) => ({ code, message })));
    report.ready = false;
  } else report.findings = [...(report.findings ?? []), ...problems];
}
