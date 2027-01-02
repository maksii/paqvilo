// paqvilo mirage local-resources: turns the external URLs that confinement blocked in a running runtime into
// localResources entries (list), and downloads chosen ones into the project (fetch URL...), also those that the
// configuration maps to a file that the checkout lacks (fetch --missing). It never edits the configuration.
import path from 'node:path';
import { reportResult } from '../lense/cli-contract.mjs';
import { printableText } from '../lense/printable.mjs';
import { connect, runtimeCommand } from './runtime-command.mjs';
import { assertToolPaths, checkRuntimeSelection, toolAction } from './tool-options.mjs';

/** The file of the selected configuration, whose folder its relative paths start from; null for --origin. */
async function configurationFile(values) {
  if (values.project) return path.resolve(values.project);
  if (values.origin) return null;
  const { catalogueOptions, loadCatalogue } = await import('../lense/config.mjs');
  return loadCatalogue(catalogueOptions(values)).configFile;
}

/** The `localResources` entries of the selected configuration, with its files and the source folders of all its portals. */
async function configuredResources(values) {
  if (values.origin) return { mapped: [], sourceRoots: [], inputs: [] };
  const [{ toolSelection }, { runtimeOptions }, { siteInputFiles }] = await Promise.all([
    import('./lib/tool-selection.mjs'),
    import('./lib/config-keys.mjs'),
    import('./lib/site-input-files.mjs'),
  ]);
  const { cfg, project, sourceDir, solutionRoots } = await toolSelection(values);
  const { localResources = [] } = runtimeOptions({ project, catalogue: cfg?.mirageConfig });
  const portals = project?.portals ?? [];
  return {
    mapped: localResources.filter(({ file }) => file),
    inputs: await siteInputFiles({ configFile: cfg?.configFile }, cfg?.mirageConfig, project, ...portals),
    sourceRoots: [
      sourceDir,
      ...solutionRoots,
      ...portals.flatMap((portal) => [portal.sourceDir, ...(portal.solutionRoots ?? [])]),
    ].filter(Boolean),
  };
}

function listLines(report, entryLines) {
  const missing = report.entries.filter(({ file, available }) => file && !available);
  return [
    ...blockedLines(report, entryLines),
    ...(missing.length
      ? [
          `# ${missing.length} mapped ${missing.length === 1 ? 'file is' : 'files are'} missing; paqvilo mirage local-resources fetch --missing downloads:`,
          ...missing.map(({ url, file }) => `#   ${url} -> ${file}`),
        ]
      : []),
  ];
}

function blockedLines({ recording, resources }, entryLines) {
  const mappable = resources.filter(({ entry }) => entry),
    others = resources.filter(({ entry }) => !entry);
  if (!recording)
    return [
      'Nothing is recorded: confinePortalPages is off, external content is admitted, or localResources switches everything off ([] or standIn: none alone).',
    ];
  if (!resources.length)
    return ['No blocked external URL is recorded in this run. Open the pages in a browser, then run this again.'];
  const [heading] = entryLines([]);
  return [
    ...(mappable.length ? [heading] : ['No blocked URL can have a localResources entry.']),
    ...mappable.flatMap(({ entry, pages, query, downloaded }) => [
      `  # requested by ${pages.join(', ') || 'a page'}` +
        (query ? '; the page adds a query, which is not shown' : '') +
        (downloaded ? '' : '; no file yet'),
      ...entryLines([entry]).slice(1),
    ]),
    ...(others.length ? ['# localResources maps scripts, style sheets and frames only. Also blocked:'] : []),
    ...others.map(({ url, directive }) => `# ${directive}: ${url}`),
  ];
}

function fetchLines({ resources }, entryLines) {
  if (!resources.length) return ['Every file that localResources maps is there.'];
  // The configuration has the entry of a mapped file already.
  const entries = resources.flatMap(({ entry, mapped }) => (mapped ? [] : (entry ?? [])));
  return [
    ...resources.flatMap(({ url, status, reason, sha256, notes, entry, mapped }) => [
      `# ${url}: ${status}` +
        (reason ? ` (${reason})` : '') +
        (mapped && entry ? `, ${entry.file}` : '') +
        (sha256 ? `, sha256 ${sha256}` : ''),
      ...notes.map((note) => `#   Note: ${note}.`),
    ]),
    ...(entries.length ? entryLines(entries) : []),
  ];
}

function checkOptions(action, urls, values) {
  if (action === 'list') {
    if (urls.length || values.refresh || values.missing)
      throw new Error('local-resources list takes no URL, no --refresh and no --missing; use fetch.');
    return;
  }
  if (values.missing) {
    const other = ['refresh', 'out', 'origin'].find((name) => values[name]);
    const refused = other ? `--${other}` : 'URL';
    if (urls.length || other)
      throw new Error(
        `--missing fetches every file that localResources maps and that is not there, so it takes no ${refused}.`,
      );
  } else if (!urls.length)
    throw new Error('local-resources fetch needs a URL that list shows or localResources maps, or --missing.');
}

/** What the running runtime knows; the listed folders are those of every portal of a shared organization. */
async function runtimeResources(values) {
  const client = await connect(values);
  const { recording, blocked, entries, sourceRoots = [] } = await client.localResources();
  const { sourceDir, solutionRoots = [] } = await client.status();
  return {
    origin: client.origin,
    recording,
    blocked,
    entries,
    sourceRoots: [...sourceRoots, sourceDir, ...solutionRoots],
  };
}

const WITHOUT_RUNTIME = { origin: null, recording: null, blocked: [], sourceRoots: [] };

/** Downloads the URLs, or every missing file. A runtime is asked only about an address that the configuration does not map. */
async function fetchResources(urls, values, at) {
  const [library, { assertKeepsInputs }] = await Promise.all([
    import('./lib/local-resource-download.mjs'),
    import('./lib/report-output.mjs'),
  ]);
  const { mapped, sourceRoots, inputs } = await configuredResources(values);
  // The record of the downloads lies in the folder under a fixed name.
  await assertKeepsInputs(path.join(at.folder, library.MANIFEST), inputs);
  if (values.missing)
    return {
      runtime: WITHOUT_RUNTIME,
      resources: await library.downloadMissingResources(mapped, { ...at, sourceRoots }),
    };
  const configured = urls.map((url) => library.mappedResource(url, mapped));
  const redirected = configured.find((item) => item && library.missingResources([item.entry]).length);
  if (values.out && redirected)
    throw new Error(
      `localResources maps ${redirected.url.origin}${redirected.url.pathname} to a file, so --out does not go with it.`,
    );
  const runtime = configured.every(Boolean) ? WITHOUT_RUNTIME : await runtimeResources(values);
  const resources = await library.downloadResources(urls, {
    ...at,
    mapped,
    blocked: runtime.blocked,
    sourceRoots: [...sourceRoots, ...runtime.sourceRoots.filter(Boolean)],
    refresh: values.refresh,
  });
  return { runtime, resources };
}

async function run({ values, positionals }, print) {
  const action = toolAction('local-resources', positionals);
  const urls = positionals.slice(1);
  checkOptions(action, urls, values);
  checkRuntimeSelection(values);
  assertToolPaths('local-resources', values);
  const { entryLines, suggestedResources } = await import('./lib/local-resource-download.mjs');
  const configFile = await configurationFile(values);
  const base = configFile ? path.dirname(configFile) : process.cwd();
  const folder = values.out ? path.resolve(values.out) : path.join(base, 'local-resources');
  const listed = async () => {
    const runtime = await runtimeResources(values);
    return { runtime, resources: suggestedResources(runtime.blocked, { folder, base }) };
  };
  const { runtime, resources } =
    action === 'list' ? await listed() : await fetchResources(urls, values, { folder, base });
  const ok = !resources.some(({ status }) => status === 'failed');
  const { origin, recording, entries = [] } = runtime;
  const report = {
    command: action,
    origin,
    folder,
    recording,
    ...(action === 'list' ? { entries } : {}),
    resources,
  };
  if (values.json) print(JSON.stringify(reportResult(report, ok), null, 2));
  else for (const line of (action === 'list' ? listLines : fetchLines)(report, entryLines)) print(printableText(line));
  return ok ? 0 : 1;
}

/** Runs `paqvilo mirage local-resources` with these arguments and resolves to its exit code. */
export const runLocalResourcesCommand = (args, streams) =>
  runtimeCommand('local-resources', run, args, { ...streams, ownCode: true });
