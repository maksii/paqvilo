#!/usr/bin/env node
// paqvilo mirage corrections: which corrections of a site still match its source. It reads local files only and writes
// nothing but the file of --report.
import fs from 'node:fs/promises';
import path from 'node:path';
import { reportResult } from '../lense/cli-contract.mjs';
import { printableText } from '../lense/printable.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import {
  activeProfileId,
  correctionInputs,
  correctionsCheck,
  evaluatedCorrections,
  profileRun,
} from './lib/corrections-status.mjs';
import { assertToolPaths } from './tool-options.mjs';

const profileText = (profile) => profile ?? 'no profile';

const isLeftOut = ({ status }) => !['applied', 'not-selected', 'pending', 'file-missing'].includes(status);

const isNotChecked = ({ pending, statuses }) => pending || statuses.some(({ status }) => status === 'file-missing');

function checkText({ profiles, entries, stale, findings }) {
  const lines = [
    `Checked ${entries.length} ${entries.length === 1 ? 'correction' : 'corrections'} with: ${profiles.map(profileText).join(', ')}.`,
  ];
  for (const { id, file, stale: isStale, appliedFor, statuses } of entries) {
    const leftOut = statuses.filter(isLeftOut);
    if (isStale) {
      lines.push(`STALE ${id} (${file}): no profile it is for needs it.`);
      for (const { profile, status, message } of leftOut)
        lines.push(`  ${profileText(profile)}: ${status}. ${message}`);
    } else if (leftOut.length) {
      const others = leftOut.map(({ profile, status }) => `${status} with ${profileText(profile)}`);
      lines.push(`${id}: applied with ${appliedFor.map(profileText).join(', ')}; ${others.join(', ')}.`);
    }
  }
  for (const { id, file, pending } of entries)
    if (pending) lines.push(`${id} (${file}): checked when the runtime starts.`);
  for (const { severity, message } of findings) lines.push(`${severity.toUpperCase()} ${message}`);
  const checked = entries.some(isNotChecked) ? 'correction that can be checked here' : 'correction';
  lines.push(
    stale.length ? `${stale.length} stale. Delete or update them in their file.` : `Every ${checked} is still needed.`,
  );
  return lines.join('\n');
}

async function check(inputs, values, print) {
  const report = await correctionsCheck(inputs);
  print(values.json ? JSON.stringify(report, null, 2) : printableText(checkText(report)));
  return report.ok ? 0 : 1;
}

async function writeReport(inputs, values, print) {
  const [{ assertKeepsInputs, assertReportOutput }, { assertProjectOutput }, { siteInputFiles }, evidence] =
    await Promise.all([
      import('./lib/report-output.mjs'),
      import('./lib/project-output.mjs'),
      import('./lib/site-input-files.mjs'),
      import('./lib/corrections-evidence.mjs'),
    ]);
  const output = path.resolve(values.report);
  if (!/\.(?:md|json)$/i.test(output)) throw new Error('--report must name a .md or .json file.');
  const roots = [inputs.sourceDir, ...inputs.solutionRoots].filter(Boolean);
  await assertReportOutput(output, {
    sourceRoots: roots,
    inputFiles: [inputs.configFile, values.config, values.project, inputs.stateFile, ...inputs.corrections.files],
  });
  await assertKeepsInputs(output, [inputs.catalogueFile, ...(await siteInputFiles(inputs))]);
  assertProjectOutput(output);
  const { entries } = await evaluatedCorrections(inputs);
  const report = await evidence.correctionEvidence(entries, roots);
  await fs.mkdir(path.dirname(output), { recursive: true });
  const text = /\.json$/i.test(output)
    ? JSON.stringify(reportResult(report), null, 2) + '\n'
    : evidence.correctionEvidenceText(report);
  await fs.writeFile(output, text);
  const result = { command: 'corrections', report: output, items: report.items.length, omitted: report.omitted };
  print(
    values.json
      ? JSON.stringify(reportResult(result), null, 2)
      : printableText(`Wrote ${result.items} items to ${output}; left out ${result.omitted.length}.`),
  );
  return 0;
}

function listText({ profile, report }, targetText) {
  const lines = [`Deployment profile: ${profileText(profile)}`, report.line ?? 'The files have no corrections.'];
  for (const entry of report.entries)
    lines.push(
      `${entry.status.padEnd(14)} ${entry.id}  ${targetText(entry.target, entry.field)}`,
      `  ${entry.purpose}${entry.changesAccess ? ', changes access' : ''}: ${entry.reason}`,
      ...(entry.message ? [`  ${entry.message}`] : []),
    );
  return lines.join('\n');
}

async function list(inputs, values, print) {
  const run = await profileRun(inputs, await activeProfileId(inputs, values['deployment-profile']));
  const { targetText } = await import('./lib/corrections-report.mjs');
  print(
    values.json
      ? JSON.stringify(reportResult({ command: 'corrections', ...run.report }), null, 2)
      : printableText(listText(run, targetText)),
  );
  return 0;
}

async function run({ values }, print) {
  if (values.check && values.report !== undefined) throw new Error('Use --check or --report, not both.');
  if (values['deployment-profile'] && (values.check || values.report !== undefined))
    throw new Error('--check and --report read every profile; --deployment-profile is for the list.');
  assertToolPaths('corrections', values);
  const inputs = await correctionInputs(values);
  if (values.check) return check(inputs, values, print);
  return values.report !== undefined ? writeReport(inputs, values, print) : list(inputs, values, print);
}

if (startedAsProgram(import.meta.url))
  process.exitCode = await runtimeCommand('corrections', run, process.argv.slice(2), {
    allowPositionals: false,
    ownCode: true,
  });
