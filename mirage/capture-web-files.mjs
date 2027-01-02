// paqvilo mirage capture-web-files: reads the web files that the export lists without content, or with 0 bytes, from the site's reference
// address and stores them beside the local state, where a runtime serves them. It sends GET requests only, for these files
// only, and never writes to the export. The reads are anonymous unless --cdp names a signed-in browser.
import fs from 'node:fs';
import path from 'node:path';
import { reportResult } from '../lense/cli-contract.mjs';
import { printableText } from '../lense/printable.mjs';
import { captureCdpUrl } from './capture-shell.mjs';
import { startedAsProgram } from './cli-output.mjs';
import { runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths } from './tool-options.mjs';

async function siteInputs(values) {
  if (values.project && values.site) throw new Error('Use --project or a catalogue site, not both.');
  if (values.portal && !values.project) throw new Error('--portal selects a portal of --project.');
  const { importedPortal, resolveReportInputs } = await import('./bootstrap-report.mjs');
  const inputs = await resolveReportInputs(values);
  if (!inputs.sourceDir) throw new Error('This runtime has no portal, so it has no web files.');
  return { inputs, portal: await importedPortal(inputs) };
}

/** The catalogues that can name an address: --config, else those beside the project file and in the current folder. */
function catalogueFiles({ config, project }) {
  if (config || !project) return [config];
  const folders = new Set([path.dirname(path.resolve(project)), process.cwd()]);
  return [...folders].map((folder) => path.join(folder, 'paqvilo.config.yml')).filter((file) => fs.existsSync(file));
}

/**
 * Refuses an address that a catalogue marks as real data, whichever site or environment names it: such reads need the
 * user's decision for each case, as for shell captures. Resolves with a notice when no catalogue can tell.
 */
async function refuseCaution(values, origin) {
  const files = catalogueFiles(values);
  const { loadCatalogue } = await import('../lense/config.mjs');
  for (const config of files) {
    const { sites } = loadCatalogue(config ? { config } : {});
    for (const [site, { environments = {} }] of Object.entries(sites))
      for (const [name, { url, caution }] of Object.entries(environments))
        if (caution && URL.parse(url)?.origin === origin)
          throw new Error(`Web file capture refuses the caution environment ${site}/${name}.`);
  }
  return files.length
    ? null
    : `A project file has no caution setting and no catalogue was found, so nothing tells whether ${origin} holds real data.`;
}

/** Runs `read` with the request context of the signed-in browser at `cdp`, or with null for anonymous reads. */
export async function withBrowserRequest(cdp, read) {
  if (!cdp) return read(null);
  const { connectLoopbackBrowser } = await import('./lib/live.mjs');
  const browser = await connectLoopbackBrowser(cdp);
  try {
    const contexts = browser.contexts();
    if (contexts.length !== 1) throw new Error('The debugging endpoint must expose exactly one browser identity.');
    return await read(contexts[0].request);
  } finally {
    await browser.close(); // Disconnects; the browser stays open.
  }
}

const size = (bytes) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`);
const content = ({ bytes, sha256 }) => `${size(bytes)}, sha256 ${sha256}`;
/** The status in words: a file that a correction supplies names it and its place. */
function statusText({ status, correction }) {
  if (!correction) return status;
  const supplied = `supplied by the correction ${correction.id} (${correction.file})`;
  return status === 'supplied' ? supplied : `${status}, ${supplied}`;
}
const fileLine = (file) =>
  `${file.path}: ${statusText(file)}` +
  (file.empty ? ' (0 bytes in the export)' : '') +
  (file.reason ? ` (${file.reason})` : '') +
  (file.bytes === undefined ? '' : `, ${content(file)}`) +
  (file.hosted ? `; on the hosted site ${content(file.hosted)}` : '');

function printFiles(files, { list, folder }, print) {
  if (!files.length) print('Every web file of the export has its content.');
  for (const file of files) print(printableText(fileLine(file)));
  if (files.some(({ status }) => status === 'captured' || status === 'updated') && !list)
    print(`Stored in ${printableText(folder)}. Restart or reload Mirage to serve them.`);
  if (files.some(({ status }) => status === 'differs'))
    print('The run keeps the content of the correction. Change the correction when the hosted content is wanted.');
}

async function run({ values }, print) {
  assertToolPaths('capture-web-files', values);
  if (values.list && (values.cdp || values.refresh)) throw new Error('--list reads local files only.');
  const cdp = values.cdp && captureCdpUrl(values.cdp);
  const { inputs, portal } = await siteInputs(values);
  const { stateFile } = inputs;
  if (!inputs.origin) throw new Error('The selected site has no reference address (an environment url or an origin).');
  const origin = new URL(inputs.origin).origin;
  const library = await import('./lib/captured-web-files.mjs');
  const options = { stateFile, origin, paths: values.path };
  let files = library.listMissingWebFiles(portal, options);
  // Before any read, also for --list, so that the notice comes first.
  const notice = values.list && !values.project ? null : await refuseCaution(values, origin);
  if (notice && !values.json) print(`Note: ${notice}`);
  if (!values.list && files.length) {
    files = await withBrowserRequest(cdp, (request) =>
      library.captureMissingWebFiles(portal, { ...options, refresh: values.refresh, request }),
    );
  }
  const ok = !files.some(({ status }) => status === 'failed');
  const folder = library.capturedWebFilesFolder(stateFile);
  if (values.json)
    print(
      JSON.stringify(
        reportResult({ command: 'capture-web-files', origin, folder, ...(notice && { notice }), files }, ok),
        null,
        2,
      ),
    );
  else printFiles(files, { list: values.list, folder }, print);
  return ok ? 0 : 1;
}

/** Runs `paqvilo mirage capture-web-files` with these arguments and resolves to its exit code. */
const runCaptureWebFilesCommand = (args, streams) =>
  runtimeCommand('capture-web-files', run, args, { ...streams, allowPositionals: false, ownCode: true });

if (startedAsProgram(import.meta.url)) process.exitCode = await runCaptureWebFilesCommand(process.argv.slice(2));
