// Copies a state and ends this process with SIGKILL just before file operation number `stop` of that copy, or before the
// one that puts the state file in place when `stop` is "state". It prints "copied" when the copy ended first.
import fs from 'node:fs/promises';
import { copyStateFiles } from '../../lib/state-copy.mjs';

const [from, to, stop] = process.argv.slice(2);
let operations = 0;
for (const name of ['mkdir', 'cp', 'copyFile', 'writeFile', 'chmod', 'link', 'rename', 'rm']) {
  const original = fs[name];
  fs[name] = (...parameters) => {
    operations++;
    if (stop === 'state' ? parameters[1] === to : operations === Number(stop)) process.kill(process.pid, 'SIGKILL');
    return original(...parameters);
  };
}
await copyStateFiles(from, to);
process.stdout.write('copied');
