// Programs whose output another process still holds after they have exited, as a CLR plug-in host holds the pipes of a
// program that another thread starts at the same moment.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAlive } from '../../../lense/process-identity.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { compileClr } from '../fixtures/clr-sdk.mjs';

// A holder ends with the process of the test at the latest.
const HOLDER = `setInterval(() => { try { process.kill(${process.pid}, 0); } catch { process.exit(); } }, 500);`;
/** JavaScript of a program that has started a holder: `folder` gets a file `holder-<pid>` for it. */
const startHolder = (folder) => `{
  const holder = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(HOLDER)}],
    { stdio: ['ignore', 'inherit', 'inherit'], cwd: ${JSON.stringify(folder)}, detached: true, windowsHide: true });
  holder.unref();
  require('node:fs').writeFileSync(require('node:path').join(${JSON.stringify(folder)}, 'holder-' + holder.pid), '');
}`;

const windowsStandIn = (program, folder) => `using System; using System.Diagnostics; using System.IO;
public static class StandIn {
  static Process Start(string file, string arguments) {
    return Process.Start(new ProcessStartInfo(file, arguments) { UseShellExecute = false });
  }
  public static int Main() {
    // The arguments as they were given: all after the name of this program.
    var line = Environment.CommandLine;
    var end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    var program = Start(${JSON.stringify(program)}, end > 0 ? line.Substring(end) : "");
    program.WaitForExit();
    var holder = Start(${JSON.stringify(process.execPath)}, ${JSON.stringify(`-e "${HOLDER}"`)});
    File.WriteAllText(Path.Combine(${JSON.stringify(folder)}, "holder-" + holder.Id), "");
    return program.ExitCode;
  }
}`;
const posixStandIn = (program, folder) => `#!${process.execPath}
const { status } = require('node:child_process').spawnSync(${JSON.stringify(program)}, process.argv.slice(2), { stdio: 'inherit' });
${startHolder(folder)}
process.exit(status ?? 1);
`;
/** A Node program that runs the command given as its arguments, and leaves a holder of its output (and input) each time. */
const leaveHolder = (folder) => `
const [file, ...args] = process.argv.slice(2);
const { status } = require('node:child_process').spawnSync(file, args, { stdio: 'inherit', windowsHide: true });
${startHolder(folder)}
process.exit(status ?? 1);
`;

/**
 * A folder for one test. `dir` is empty but for the holders; `holders()` are the processes that hold an output now, and
 * they end before the test's other resources close.
 */
export async function heldOutput(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-held-output-'));
  const PATH = process.env.PATH;
  const holders = async () =>
    (await fs.readdir(dir))
      .filter((name) => name.startsWith('holder-'))
      .map((name) => Number(name.slice(7)))
      .filter(isAlive);
  // First, so that a runtime whose close still waits for the holders can close.
  ownedFixture(t).add(async () => {
    process.env.PATH = PATH;
    for (const pid of await holders()) process.kill(pid);
  });
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  return {
    dir,
    holders,
    startHolder: startHolder(dir),
    async leaveHolder() {
      const file = path.join(dir, 'leave-holder.cjs');
      await fs.writeFile(file, leaveHolder(dir));
      return file;
    },
    /** Puts a program `name` first on PATH: it runs `program` and leaves a holder of its output each time. */
    async standIn(name, program) {
      const folder = path.join(dir, 'bin');
      await fs.mkdir(folder, { recursive: true });
      if (process.platform === 'win32') {
        const source = path.join(dir, `${name}.cs`);
        await fs.writeFile(source, windowsStandIn(program, dir));
        compileClr(source, path.join(folder, `${name}.exe`), { target: 'exe' });
      } else await fs.writeFile(path.join(folder, name), posixStandIn(program, dir), { mode: 0o755 });
      process.env.PATH = folder + path.delimiter + PATH;
    },
  };
}
