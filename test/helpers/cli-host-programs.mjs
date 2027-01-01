// Test-only: programs whose run the CLI host of the tests has to end or refuse (test/cli-host.test.mjs).
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const [kind, file] = process.argv.slice(2);
// Never ends by itself, as a command that hangs.
if (kind === 'waits') setInterval(() => {}, 1000);
// Its child writes to the console it inherits: the output of a command that only a process of its own has.
else if (kind === 'console-child')
  spawn(process.execPath, ['-e', "console.log('from the child')"], { stdio: ['ignore', 'inherit', 'inherit'] });
// Loads a module of a project, as a command loads a data pack, and prints what it exports.
else if (kind === 'loads') console.log((await import(pathToFileURL(file).href)).default);
else throw new Error(`Unknown program: ${kind}`);
