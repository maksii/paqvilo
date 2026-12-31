// Contributor bootstrap prepares the exact metadata needed by the offline tarball smoke test.
import { isEntryPoint } from '../lense/entry-point.mjs';
import fs from 'node:fs';
import { packedPackage } from './npm-pack.mjs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CHILD_HANG_GUARD_MS } from './smoke-process.mjs';
import { answerHelp } from './script-help.mjs';
import { createWorkFolder, releaseOnExit, releaseWorkFolder, sweepWorkFolders } from './work-folders.mjs';

/** The work folders this script creates in .paqvilo/distribution, and the script a process that owns one runs. */
export const CACHE_WORK = { prefix: 'cache-', scripts: ['prime-package-cache.mjs'] };

export function cacheSpecs(lock, example) {
  return [
    ...new Set([
      ...Object.entries(lock.packages)
        .filter(([name, entry]) => name && !entry.dev && !entry.link)
        .map(([name, entry]) => `${name.split('node_modules/').pop()}@${entry.version}`),
      ...Object.entries(example.devDependencies ?? {})
        .filter(([name]) => name !== 'paqvilo')
        .map(([name, version]) => `${name}@${version}`),
    ]),
  ];
}

// npm cache add fetches its arguments concurrently. Bound registry traffic while sharing CLI startup.
function* cacheBatches(items) {
  const size = 4;
  for (let start = 0; start < items.length; start += size) yield items.slice(start, start + size);
}

async function main() {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('Run npm run setup:repo or npm run cache:package.');
  const lock = JSON.parse(fs.readFileSync('paqvilo-lock.json', 'utf8'));
  const example = JSON.parse(fs.readFileSync('examples/project/package.json', 'utf8'));
  const specs = cacheSpecs(lock, example);
  for (const batch of cacheBatches(specs)) {
    const result = spawnSync(process.execPath, [npmCli, 'cache', 'add', ...batch], {
      stdio: 'inherit',
      windowsHide: true,
      timeout: CHILD_HANG_GUARD_MS,
    });
    if (result.status !== 0)
      throw new Error(result.error?.message ?? `Cannot prepare offline package metadata for ${batch.join(', ')}`);
  }
  console.log(`Offline package cache prepared for ${specs.length} locked packages.`);

  // npm may select a newer compatible transitive dependency when a tarball is
  // installed into a fresh consumer. Resolve that actual package layout first,
  // then cache its archives too; the smoke install itself remains offline.
  await withPreparation(path.resolve('.paqvilo', 'distribution'), (preparation) =>
    prepareConsumerCache(preparation, npmCli),
  );
}

/**
 * Runs `body` in a new work directory of `parent`, after removing the directories that earlier runs left there and no
 * live process owns (work-folders.mjs). The directory is removed whether the primer passes, fails or is interrupted;
 * PAQVILO_KEEP_WORK=1 (`keep`) leaves it for diagnosis until the user deletes it. A killed process leaves its
 * directory to the next run.
 */
export async function withPreparation(
  parent,
  body,
  { keep = process.env.PAQVILO_KEEP_WORK === '1', events = process, ...sweep } = {},
) {
  await sweepWorkFolders(parent, CACHE_WORK, sweep);
  const preparation = createWorkFolder(parent, CACHE_WORK.prefix);
  const release = () => releaseWorkFolder(preparation, { keep, label: 'cache', ...sweep });
  const finish = releaseOnExit(release, { events });
  try {
    return await body(preparation);
  } finally {
    finish();
  }
}

function prepareConsumerCache(preparation, npmCli) {
  const run = (args, cwd) => {
    const result = spawnSync(process.execPath, [npmCli, ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CHILD_HANG_GUARD_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(result.error?.message ?? `Cannot prepare consumer cache: ${result.stderr}`);
    return result.stdout;
  };
  const packed = packedPackage(
    run(['pack', '--json', '--ignore-scripts', '--pack-destination', preparation], process.cwd()),
  );
  fs.writeFileSync(
    path.join(preparation, 'package.json'),
    JSON.stringify({
      name: 'paqvilo-cache-preparation',
      private: true,
      dependencies: { paqvilo: `file:${path.join(preparation, packed.filename).replaceAll('\\', '/')}` },
    }),
  );
  run(['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], preparation);
  const consumerLock = JSON.parse(fs.readFileSync(path.join(preparation, 'package-lock.json'), 'utf8'));
  const archives = [
    ...new Set(
      Object.values(consumerLock.packages)
        .filter((entry) => !entry.dev && (entry.resolved ?? '').startsWith('https://'))
        .map((entry) => entry.resolved),
    ),
  ];
  for (const batch of cacheBatches(archives)) run(['cache', 'add', ...batch, '--allow-remote=root'], preparation);
  console.log(
    `Consumer package cache prepared for ${archives.length} resolved archives; subsequent smoke installs remain offline.`,
  );
}

if (isEntryPoint(import.meta.url)) {
  answerHelp(process.argv.slice(2), {
    name: 'prime-package-cache',
    usage: `Usage: npm run cache:package   (node scripts/prime-package-cache.mjs under npm)
Adds the locked packages and the archives a fresh consumer install resolves to the npm cache, so npm run release:smoke
installs offline. Contacts the npm registry; writes the npm cache and a temporary .paqvilo/distribution/cache-*
directory, removed when the run ends (PAQVILO_KEEP_WORK=1 keeps it until you delete it); a run first removes the
cache-* directories that killed runs left there. Takes no options; --help prints this help.`,
  });
  await main();
}
