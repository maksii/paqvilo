#!/usr/bin/env node
// paqvilo mirage capture-configuration: reads the settings, texts, permissions and variables of a hosted site from the Web
// API of its organisation, for compare-hosted. It sends GET requests only, in the browser of --cdp where a person is
// signed in, and stores no secret, cookie or token.
import { reportResult } from '../lense/cli-contract.mjs';
import { plural } from '../lense/findings.mjs';
import { printableText } from '../lense/printable.mjs';
import { captureCdpUrl } from './capture-shell.mjs';
import { withBrowserRequest } from './capture-web-files.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { selection } from './compare-profiles.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { UNCLASSIFIED } from './lib/harmless-values.mjs';
import { assertToolOptions } from './tool-registry.mjs';

/** What a capture holds, for a report: counts, never values. */
function captureReport({ file, capture, notices }) {
  const { records, variables, notReadable, reads, website, ...facts } = capture;
  const values = [
    ...Object.values(records).flatMap((all) => all.flatMap((record) => Object.values(record.values))),
    ...variables.found.map(({ value }) => value),
  ];
  return {
    file,
    site: facts.site,
    environment: facts.environment,
    capturedAt: facts.capturedAt,
    organisation: facts.organisation,
    dataModel: facts.dataModel,
    website,
    identity: facts.identity,
    records: Object.fromEntries(Object.entries(records).map(([kind, all]) => [kind, all.length])),
    variables: variables.found.length,
    secrets: values.filter((value) => value?.secret && !value.unclassified).length,
    unclassified: values.filter((value) => value?.unclassified).length,
    notReadable,
    requests: reads.length,
    notices,
  };
}

function reportText(report) {
  const kinds = Object.entries(report.records).map(([kind, count]) => `${count} ${kind}`);
  return [
    `Captured ${report.site}/${report.environment} at ${report.capturedAt}`,
    `  organisation ${report.organisation}, website ${report.website.name} (${report.dataModel} data model), read as ${report.identity ?? 'an unnamed identity'}`,
    `  ${kinds.join(', ')}, ${plural(report.variables, 'variable')}; ${plural(report.requests, 'GET request')}`,
    `  ${plural(report.secrets, 'secret')} stored as a hash only, and ${plural(report.unclassified, 'value')} ${UNCLASSIFIED}`,
    ...Object.entries(report.notReadable).map(([kind, why]) => `  not readable: ${kind}: ${why}`),
    ...report.notices.map((notice) => `Note: ${notice}`),
    `Stored in ${report.file}`,
    `Compare it: paqvilo mirage compare-hosted --site ${report.site} --env ${report.environment}`,
  ].join('\n');
}

async function run({ values }, print) {
  assertToolOptions('capture-configuration', values, ['organisation', 'cdp']);
  const cdp = captureCdpUrl(values.cdp);
  const selected = await selection(values);
  const { captureConfiguration } = await import('./lib/hosted-capture.mjs');
  const report = captureReport(await captureConfiguration(selected, values, (read) => withBrowserRequest(cdp, read)));
  print(
    values.json
      ? JSON.stringify(reportResult({ command: 'capture-configuration', ...report }), null, 2)
      : printableText(reportText(report)),
  );
}

if (startedAsProgram(import.meta.url))
  process.exitCode = await runtimeCommand('capture-configuration', run, process.argv.slice(2), {
    allowPositionals: false,
    ownCode: true,
  });
