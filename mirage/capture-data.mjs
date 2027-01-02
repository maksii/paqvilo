#!/usr/bin/env node
// paqvilo mirage capture-data: reads the rows that the setting hostedData declares from the Web API of the organisation of a
// hosted site, for compare-data. It sends GET requests only, in the browser of --cdp where a person is signed in, and
// stores no cookie or token.
import { captureCdpUrl } from './capture-shell.mjs';
import { withBrowserRequest } from './capture-web-files.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { selection } from './compare-profiles.mjs';
import { captureOutcome } from './lib/hosted-data-report.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolOptions } from './tool-registry.mjs';

async function run({ values }, print) {
  assertToolOptions('capture-data', values, ['organisation', 'cdp']);
  const cdp = captureCdpUrl(values.cdp);
  const selected = await selection(values);
  const { captureData } = await import('./lib/hosted-capture.mjs');
  const captured = await captureData(selected, values, (read) => withBrowserRequest(cdp, read));
  const { ok, text } = captureOutcome(captured, values);
  print(text);
  return ok ? 0 : 1;
}

if (startedAsProgram(import.meta.url))
  process.exitCode = await runtimeCommand('capture-data', run, process.argv.slice(2), {
    allowPositionals: false,
    ownCode: true,
  });
