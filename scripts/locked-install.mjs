// The `npm ci` calls of CI preparation (scripts/ci.mjs prepare). `npm ci` deletes a project's node_modules and
// installs its lockfile again. A local run leaves a call out when it can prove the call would change nothing: the
// record of the last install here names what decided it (installKey) and what it wrote (installedTree), and the folder
// still holds exactly that. The calls that remain are independent projects with a folder each and run side by side.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const seconds = (start) => `${((performance.now() - start) / 1000).toFixed(1)} s`;

/**
 * What an installed dependency folder holds: one digest of every file below it (path, bytes and, outside Windows, its
 * execute bits) and of every link (path and target, never what it points at), and the folders, parents first. Null
 * for a folder that is missing or is itself a link. An entry that is neither file, folder nor link is an error.
 */
export function installedTree(modules, platform = process.platform) {
  if (!fs.lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) return null;
  const hash = createHash('sha256');
  const folders = [];
  const visit = (directory, prefix) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) hash.update(`link\0${name}\0${fs.readlinkSync(absolute)}\0`);
      else if (entry.isDirectory()) {
        folders.push(name);
        visit(absolute, name);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(absolute);
        const executable = platform === 'win32' ? 0 : fs.statSync(absolute).mode & 0o111;
        hash.update(`file\0${name}\0${executable}\0${content.length}\0`).update(content);
      } else throw new Error(`Unexpected entry in an installed dependency folder: ${name}`);
    }
  };
  visit(modules, '');
  return { digest: hash.digest('hex'), folders };
}

/**
 * Identifies everything that decides what `npm ci` writes for the project in `directory`: its manifest, lockfile and
 * .npmrc, the manifest of every folder the lockfile links (npm writes that package's command shims), the flags, the
 * effective npm configuration (`config`: a digest that also names the npm version), Node.js and the platform. Null
 * when the manifest or the lockfile cannot be read: the install itself then reports it.
 */
export function installKey({ directory, flags, config, platform = process.platform, arch = process.arch }) {
  const digest = (file) => {
    try {
      return sha256(fs.readFileSync(file));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  let lockText, links;
  try {
    lockText = fs.readFileSync(path.join(directory, 'package-lock.json'), 'utf8');
    links = Object.entries(JSON.parse(lockText).packages ?? {})
      .filter(([, entry]) => entry?.link)
      .map(([name, entry]) => [
        name,
        entry.resolved,
        digest(path.join(directory, entry.resolved ?? '', 'package.json')),
      ]);
  } catch {
    return null;
  }
  const manifest = digest(path.join(directory, 'package.json'));
  if (manifest === null) return null;
  return sha256(
    JSON.stringify({
      version: 1,
      node: process.version,
      platform,
      arch,
      flags,
      config,
      manifest,
      lock: sha256(lockText),
      npmrc: digest(path.join(directory, '.npmrc')),
      links,
    }),
  );
}

/**
 * True when `modules` holds exactly what the install recorded in `file` under `key` wrote: every file and link has
 * the recorded digest and every recorded folder is there. A folder that was not there then holds no file and no link
 * (a tool's temporary folder, left empty): it is removed, as the install would remove it, children first. Anything
 * missing, unreadable or different is no proof.
 */
export function provenInstall(file, key, modules, { removeFolder = fs.rmdirSync } = {}) {
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (record?.version !== 1 || record.key !== key || !Array.isArray(record.folders)) return false;
    const tree = installedTree(modules);
    if (!tree || tree.digest !== record.digest) return false;
    const recorded = new Set(record.folders),
      present = new Set(tree.folders);
    if (record.folders.some((folder) => !present.has(folder))) return false;
    for (const folder of tree.folders.filter((name) => !recorded.has(name)).toReversed())
      removeFolder(path.join(modules, folder));
    return true;
  } catch {
    return false;
  }
}

/** Records what the install that just succeeded for `key` wrote into `modules`; without a folder nothing is kept. */
export function recordInstall(file, key, modules) {
  const tree = installedTree(modules);
  if (!tree) return;
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, key, ...tree }) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** One `npm ci` beside others: its output is collected and returned with its exit status. */
function installBeside(cli, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.on('data', (chunk) => output.push(chunk));
    child.once('error', (error) => resolve({ status: null, output: `${error.message}\n` }));
    child.once('close', (status) => resolve({ status, output: Buffer.concat(output).toString('utf8') }));
  });
}

/**
 * One project's install as installLocked runs it: the npm arguments, the node_modules folder and, with `records` and
 * `config`, the record that proves or keeps what the install wrote. Read after the project folder was prepared.
 */
function plannedInstall(root, project, flags, records, config) {
  const directory = path.join(root, project);
  const args = ['ci', ...(project ? ['--prefix', project] : []), ...flags];
  const modules = path.join(directory, 'node_modules');
  const key = records && config ? installKey({ directory, flags, config }) : null;
  const record = key ? { key, file: path.join(records, `${project.replaceAll('/', '-') || 'root'}.json`) } : null;
  return { project: project || '.', args, modules, record };
}

/**
 * Runs `npm ci` for every project of `projects` ([folder below `root`, npm flags]); the projects must not depend on
 * one another's node_modules. `reset` prepares a project folder first. With `records` (a folder) and `config`, a
 * project whose installed dependencies are proven unchanged is left out (provenInstall) and every install that
 * succeeds is recorded; a record is deleted before its project is installed, so a failed install leaves none.
 *
 * One install, or `jobs` of 1, runs through `serial(args)`, which streams npm's output and throws when npm fails.
 * Otherwise at most `jobs` run at once: each prints its output in one piece when it ends, every install runs to its
 * end, and the error names every project that failed. The processes share npm's cache, which checks the integrity
 * of everything it returns and writes each entry under a temporary name first.
 */
export async function installLocked(
  projects,
  {
    root,
    cli,
    serial,
    jobs = 1,
    records = null,
    config = null,
    reset = () => {},
    log = console.log,
    beside = installBeside,
  },
) {
  const pending = [];
  for (const [project, flags] of projects) {
    reset(path.join(root, project));
    const install = plannedInstall(root, project, flags, records, config);
    const { args, modules, record } = install;
    const start = performance.now();
    if (record && provenInstall(record.file, record.key, modules)) {
      log(
        `[ci] npm ${args.join(' ')}: not run, node_modules holds exactly what this lockfile installed (${seconds(start)})`,
      );
      continue;
    }
    if (record) fs.rmSync(record.file, { force: true });
    pending.push(install);
  }
  const installed = ({ record, modules }) => record && recordInstall(record.file, record.key, modules);
  if (jobs <= 1 || pending.length <= 1) {
    for (const install of pending) {
      serial(install.args);
      installed(install);
    }
    return;
  }
  const failed = [];
  const queue = [...pending];
  const worker = async () => {
    for (let install = queue.shift(); install; install = queue.shift()) {
      const start = performance.now();
      const { status, output } = await beside(cli, install.args, root);
      if (output.trim()) log(output.trimEnd());
      if (status === 0) {
        installed(install);
        log(`[ci] npm ${install.args.join(' ')} (${seconds(start)})`);
      } else {
        failed.push(install.project);
        log(`[ci] npm ${install.args.join(' ')} failed (${status ?? 'not started'}).`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, pending.length) }, worker));
  const names = pending.map(({ project }) => project).filter((project) => failed.includes(project));
  if (names.length) throw new Error(`npm ci failed for ${names.join(', ')}.`);
}
