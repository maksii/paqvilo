// Whether a live process may still use a CLR folder that names no owner (clr-cache-owner.mjs). Older versions made such
// folders, and one of them may run beside this process.
//
// How an older version uses a folder, and what shows it:
// - A host runs from its `clr-pool-` or `clr-run-` folder, so the folder's name is in the command line of the host.
// - A prepared folder (`clr-<hash>-`) belongs to its Node.js process until that one ends, also while no host runs. Nothing
//   names it then. It is certain to be left over only when no Node.js process that runs now is older than the folder.
// - A process in a container or a virtual machine that shares the folder is not listed here. On Linux the processes of a
//   container are listed; elsewhere the virtual machine is, and it counts as a possible user.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listProcesses } from '../../lense/process-identity.mjs';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// A listed start time and a file time can differ by the rounding of the listing.
const CLOCK_MS = 5000;
// From the creation of a `clr-pool-` or `clr-run-` folder to the start of its host, far more than it takes.
const HOST_START_MS = 10 * 60 * 1000;
const HOST_FOLDER = /^clr-(?:pool|run)-/;
// The name of the program, which a listed text starts with. Linux lists the main thread of Node.js, MainThread.
const NODE = /^(?:node|bun|deno|electron|mainthread)/i;
const VIRTUAL_MACHINE =
  /com\.apple\.Virtualization\.VirtualMachine|com\.docker\.(?:virtualization|hyperkit|krun)|vmmem|qemu-system|vfkit|krunkit|OrbStack Helper|prl_vm_app|VBoxHeadless|VirtualBoxVM|vmware-vmx/i;
// File systems of a local disk on Linux: ext, xfs, btrfs, f2fs, zfs and tmpfs.
const LINUX_DISKS = new Set([0xef53, 0x58465342, 0x9123683e, 0xf2f52010, 0x2fc12fc1, 0x01021994]);

const fileSystem = (folder) => fsSync.statfsSync(folder).type >>> 0;

/**
 * Whether every process that can use the folder `root` runs on this computer and is listed here: not on a network share, a
 * shared folder of a virtual machine or in a container. In doubt it answers false.
 */
function usersAreLocal(root) {
  try {
    if (process.platform === 'win32') return !fsSync.realpathSync.native(root).startsWith('\\\\');
    if (process.platform !== 'linux') return fileSystem(root) === fileSystem('/');
    // Kernel threads are listed only outside containers (and WSL), and only when the processes of other users are too.
    return (
      LINUX_DISKS.has(fileSystem(root)) && fsSync.readFileSync('/proc/2/comm', 'utf8').trim() === 'kthreadd' // NOSONAR: fixed kernel path
    );
  } catch {
    return false;
  }
}

// A modern .NET folder may have come from WSL or a container, even though Windows can also create one.
const madeElsewhere = (folder) =>
  process.platform !== 'win32' || fsSync.existsSync(path.join(folder, 'paqvilo-plugin-host.runtimeconfig.json'));

/**
 * Answers for the entries of `root` that name no owner. `check(name)` is `{ state }`: 'unused' (certain), 'used', 'gone', or
 * 'unknown' with `pids`, the processes that may use it; the list is empty when a possible user cannot be seen from here.
 * The processes are listed once, for the first entry that needs it; an aborted `signal` ends that read: 'unknown'.
 */
export function createFolderUsers(
  root,
  { now, bootedAt, local = () => usersAreLocal(root), processes = listProcesses, elsewhere = madeElsewhere, signal },
) {
  let listing, isLocal;
  const unknown = (users = []) => ({ state: 'unknown', pids: users.map((user) => user.pid) });
  const judge = (name, changedAt, listed) => {
    if (listed.some((entry) => entry.text.includes(name))) return { state: 'used' };
    const older = listed.filter((entry) => entry.startedAt <= changedAt + CLOCK_MS && entry.pid !== process.pid);
    const machines = older.filter((entry) => VIRTUAL_MACHINE.test(entry.text));
    if (machines.length && elsewhere(path.join(root, name))) return unknown(machines);
    if (HOST_FOLDER.test(name) && changedAt < now - HOST_START_MS) return { state: 'unused' };
    const nodes = older.filter((entry) => NODE.test(entry.text));
    return nodes.length ? unknown(nodes) : { state: 'unused' };
  };
  return async function check(name) {
    const stat = await fs.lstat(path.join(root, name)).catch(() => null);
    if (!stat) return { state: 'gone' };
    const changedAt = Math.max(stat.mtimeMs, stat.ctimeMs);
    isLocal ??= local();
    // No process is older than the start of its computer. A user on another computer is given a week.
    if (changedAt < (isLocal ? bootedAt : Math.min(bootedAt, now - WEEK_MS))) return { state: 'unused' };
    if (!isLocal) return unknown();
    listing ??= processes({ signal });
    const listed = await listing;
    return listed ? judge(name, changedAt, listed) : unknown();
  };
}
