import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURED_TOOLS } from './ui/tools/catalogue.mjs';
import { REFRACT_KIT_FILES } from './refract-runtime.mjs';
import { prismError, readJson } from './state.mjs';

const PRISM_ROOT = fileURLToPath(new URL('./', import.meta.url));
// Keep Prism's directory layout. PPTB 1.2.8 serves .mjs as application/octet-stream, which cannot load as a module.
const PORTABLE = [
  'pptb/tool.mjs',
  'ui/adapters/pptb-host.mjs',
  'ui/tools/catalogue.mjs',
  'ui/tools/components.mjs',
  'ui/tools/connection-shape.mjs',
  'ui/tools/dom.mjs',
  'ui/tools/host-contract.mjs',
  'ui/tools/kit.mjs',
  'ui/tools/original-tool.mjs',
  'ui/tools/tool.css',
  'ui/prism.css',
];
const WORKER_ID = 'refract';
const escapeJson = (value) => JSON.stringify(value).replaceAll('<', String.raw`\u003c`);

// Refract packs one native payload per feed. Its NuGet version is independent of the Paqvilo npm version.
async function workerDeclaration(refract) {
  const config = refract.root
    ? await readJson(path.join(refract.root, 'artifacts', 'pptb', 'pptb.config.json'), null)
    : null;
  const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
  const worker = config?.workers?.[WORKER_ID];
  const declaration = {
    kind: 'dotnet-tool',
    packageId: 'Paqvilo.Refract',
    packageVersion: config ? worker?.packageVersion : '0.9.9',
    command: 'xrm-bridge',
    dotnet: { targetFramework: 'net10.0', minimumRuntimeVersion: '10.0.0', rollForward: 'Major' },
    platforms: config ? worker?.platforms : [`${os}-${process.arch}`],
  };
  if (
    (config &&
      (worker?.kind !== declaration.kind ||
        worker.packageId !== declaration.packageId ||
        worker.command !== declaration.command ||
        Object.entries(declaration.dotnet).some(([key, value]) => worker.dotnet?.[key] !== value))) ||
    typeof declaration.packageVersion !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(declaration.packageVersion) ||
    !Array.isArray(declaration.platforms) ||
    declaration.platforms.length !== 1 ||
    !/^(?:windows|linux|macos)-(?:x64|arm64)$/.test(declaration.platforms[0])
  )
    throw prismError('Use a Refract worker built with tools/Refract.Pptb/pack.py.', 'refract_not_built', 409);
  return declaration;
}

function page(tool) {
  const config = {
    id: tool.id,
    name: tool.name,
    packageId: tool.packageId,
    version: tool.version,
    workerId: WORKER_ID,
  };
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${tool.name} · Paqvilo Prism</title>
    <link rel="stylesheet" href="./ui/tools/tool.css" />
    <link rel="stylesheet" href="./kit/live-controls.css" />
    <link rel="stylesheet" href="./ui/prism.css" />
  </head>
  <body>
    <div id="status" class="prism-tool-alert" role="status" hidden></div>
    <main id="tool" class="prism-tool"></main>
    <script type="application/json" id="prism-tool">${escapeJson(config)}</script>
    <script type="module" src="./pptb/tool.js"></script>
  </body>
</html>
`;
}

/**
 * Writes a PPTB tool folder for one featured tool: package.json and pptb.config.json at the root, the page, the
 * portable Prism modules and the Refract renderer kit under dist/. The Refract worker package itself is declared, not
 * bundled: PPTB installs .NET workers as NuGet tools (see docs/prism.md#pptb-packages).
 */
export async function writePptbPackage({ toolId, out, refract, version }) {
  const tool = FEATURED_TOOLS.find((item) => item.id === toolId);
  if (!tool)
    throw prismError(`Choose one of ${FEATURED_TOOLS.map((item) => item.id).join(', ')}.`, 'invalid_argument', 400);
  if (!refract.kitDirectory)
    throw prismError('The Refract build has no renderer kit (wwwroot).', 'refract_not_built', 409);
  const workers = { workers: { [WORKER_ID]: await workerDeclaration(refract) } };
  const root = path.resolve(out);
  const dist = path.join(root, 'dist');
  await fs.mkdir(root, { recursive: true });
  if ((await fs.readdir(root)).length)
    throw prismError('Choose an empty output folder for the PPTB package.', 'invalid_argument');
  await fs.mkdir(dist);
  for (const file of PORTABLE) {
    const output = path.join(dist, file.replace(/\.mjs$/, '.js'));
    await fs.mkdir(path.dirname(output), { recursive: true });
    const content = await fs.readFile(path.join(PRISM_ROOT, file), 'utf8');
    await fs.writeFile(output, content.replaceAll(/\.mjs(?=['"])/g, '.js'));
  }
  await fs.copyFile(path.join(PRISM_ROOT, '../lense/setup/favicon.svg'), path.join(dist, 'icon.svg'));
  await fs.mkdir(path.join(dist, 'kit'), { recursive: true });
  for (const file of REFRACT_KIT_FILES)
    await fs.copyFile(path.join(refract.kitDirectory, file), path.join(dist, 'kit', file));
  await fs.writeFile(path.join(dist, 'index.html'), page(tool));
  const manifest = {
    name: `paqvilo-prism-${tool.id}`,
    version,
    icon: 'icon.svg',
    displayName: `${tool.name} (original, via Paqvilo Prism)`,
    description: `The original XrmToolBox ${tool.name} ${tool.version}, run by Paqvilo Refract. ${tool.summary}`,
    license: 'AGPL-3.0-only',
    contributors: [{ name: 'Paqvilo', url: 'https://paqvilo.dev/' }],
    configurations: {
      repository: 'https://github.com/maksii/paqvilo',
      readmeUrl: 'https://raw.githubusercontent.com/maksii/paqvilo/main/README.md',
      website: 'https://paqvilo.dev/',
    },
    features: { connections: { min: 1, max: 2 }, minAPI: '1.2.8' },
  };
  await fs.writeFile(path.join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.writeFile(path.join(root, 'pptb.config.json'), `${JSON.stringify(workers, null, 2)}\n`);
  return {
    root,
    tool: tool.id,
    files: [...PORTABLE, ...REFRACT_KIT_FILES, 'icon.svg', 'index.html'].length + 2,
  };
}
