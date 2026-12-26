// Programs whose output another process still holds after they have exited, as a CLR plug-in host holds the pipes of a
// program that another thread starts at the same moment.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAlive } from '../../../lense/process-identity.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { compileClr } from '../fixtures/clr-sdk.mjs';

// A holder ends with the process of the test, whose ID it is given, at the latest.
const HOLDER =
  'setInterval(() => { try { process.kill(Number(process.argv[1]), 0); } catch { process.exit(); } }, 500);';
/** A module beside the holders: requiring it starts a holder, which gets a file `holder-<pid>` there. */
const START_HOLDER = 'start-holder.cjs';
const startHolder = (folder) =>
  fs.writeFile(
    path.join(folder, START_HOLDER),
    `const { code, owner } = require('./holder.json');
const holder = require('node:child_process').spawn(process.execPath, ['-e', code, owner],
  { stdio: ['ignore', 'inherit', 'inherit'], cwd: __dirname, detached: true, windowsHide: true });
holder.unref();
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'holder-' + holder.pid), '');
`,
  );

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
    var holder = Start(${JSON.stringify(process.execPath)}, ${JSON.stringify(`-e "${HOLDER}" ${process.pid}`)});
    File.WriteAllText(Path.Combine(${JSON.stringify(folder)}, "holder-" + holder.Id), "");
    return program.ExitCode;
  }
}`;
const posixStandIn = (program) => `#!${process.execPath}
const { status } = require('node:child_process').spawnSync(${JSON.stringify(program)}, process.argv.slice(2), { stdio: 'inherit' });
require('../start-holder.cjs');
process.exit(status ?? 1);
`;
/** A Node program that runs the command given as its arguments, and leaves a holder of its output (and input) each time. */
const LEAVE_HOLDER = `
const [file, ...args] = process.argv.slice(2);
const { status } = require('node:child_process').spawnSync(file, args, { stdio: 'inherit', windowsHide: true });
require('./start-holder.cjs');
process.exit(status ?? 1);
`;

/**
 * A folder for one test. `dir` holds the starter and the holders only; `holders()` are the processes that hold an output now, and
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
  await fs.writeFile(path.join(dir, 'holder.json'), JSON.stringify({ code: HOLDER, owner: String(process.pid) }));
  await startHolder(dir);
  return {
    dir,
    holders,
    /** The module to require in a program that shall leave a holder of its output. */
    startHolder: path.join(dir, START_HOLDER),
    async leaveHolder() {
      const file = path.join(dir, 'leave-holder.cjs');
      await fs.writeFile(file, LEAVE_HOLDER);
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
      } else await fs.writeFile(path.join(folder, name), posixStandIn(program), { mode: 0o755 });
      process.env.PATH = folder + path.delimiter + PATH;
    },
  };
}
