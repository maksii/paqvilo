import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURED_TOOLS } from './ui/tools/catalogue.mjs';
import { REFRACT_KIT_FILES } from './refract-runtime.mjs';
import { prismError } from './state.mjs';

const PRISM_ROOT = fileURLToPath(new URL('./', import.meta.url));
// The portable modules a PPTB page needs, at the same relative paths as in Prism so their imports resolve unchanged.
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
    <main id="tool" class="prism-tool"></main>
    <script type="application/json" id="prism-tool">${escapeJson(config)}</script>
    <script type="module" src="./pptb/tool.mjs"></script>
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
  const root = path.resolve(out);
  const dist = path.join(root, 'dist');
  await fs.mkdir(dist, { recursive: true });
  for (const file of PORTABLE) {
    await fs.mkdir(path.dirname(path.join(dist, file)), { recursive: true });
    await fs.copyFile(path.join(PRISM_ROOT, file), path.join(dist, file));
  }
  await fs.mkdir(path.join(dist, 'kit'), { recursive: true });
  for (const file of [...REFRACT_KIT_FILES, 'live-controls.css'])
    await fs.copyFile(path.join(refract.kitDirectory, file), path.join(dist, 'kit', file));
  await fs.writeFile(path.join(dist, 'index.html'), page(tool));
  const manifest = {
    name: `paqvilo-prism-${tool.id}`,
    version,
    displayName: `${tool.name} (original, via Paqvilo Prism)`,
    description: `The original XrmToolBox ${tool.name} ${tool.version}, run by Paqvilo Refract. ${tool.summary}`,
    license: 'AGPL-3.0-only',
    contributors: [{ name: 'Paqvilo', url: 'https://paqvilo.dev/' }],
    configurations: {
      repository: 'https://github.com/maksii/paqvilo',
      readmeUrl: 'https://raw.githubusercontent.com/maksii/paqvilo/main/docs/prism.md',
      website: 'https://paqvilo.dev/',
    },
    features: { connections: 1, minAPI: '1.2.8' },
  };
  const workers = {
    workers: {
      [WORKER_ID]: {
        kind: 'dotnet-tool',
        packageId: 'Paqvilo.Refract',
        packageVersion: version,
        command: 'xrm-bridge',
        dotnet: { targetFramework: 'net10.0', minimumRuntimeVersion: '10.0.0', rollForward: 'Major' },
        platforms: ['win-x64', 'osx-arm64', 'linux-x64'],
      },
    },
  };
  await fs.writeFile(path.join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.writeFile(path.join(root, 'pptb.config.json'), `${JSON.stringify(workers, null, 2)}\n`);
  return {
    root,
    tool: tool.id,
    files: [...PORTABLE, ...REFRACT_KIT_FILES, 'live-controls.css', 'index.html'].length + 2,
  };
}
