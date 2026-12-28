// @test-kind contract: isolated CLI entry-point probes. Only fixed help and rejection requests are run.
// Each import gets a fresh entry module. Dependencies stay warm and we never have to run a project or browser.
import { fileURLToPath } from 'node:url';
import { MIRAGE_LIFECYCLE, MIRAGE_TOOLS } from '../../mirage/tool-registry.mjs';
import { runMirageCommand } from '../../mirage/cli-command.mjs';
import { routes } from './cli-inventory.mjs';

let sequence = 0;
async function entry(file, args) {
  const url = new URL('../../' + file, import.meta.url);
  process.argv = [process.execPath, fileURLToPath(url), ...args];
  url.searchParams.set('probe', ++sequence);
  await import(url.href);
}

// Run the entry point that receives the arguments. The process-level unknown-input tests exercise
// forwarding and signals separately. Tool help, setup aliases and analyze help belong to the launcher.
async function dispatch(words) {
  const [group, command, ...args] = words;
  const help = words.includes('--help');
  if (group === 'setup' || command === 'setup') return entry('bin/paqvilo.mjs', words);
  if (group === 'prism') return entry('prism/cli.mjs', words.slice(1));
  if (group === 'lense') return entry('lense/cli.mjs', words.slice(1));
  if (group === 'dataverse') return entry('lense/dataverse/cli.mjs', words.slice(1));
  if (group === 'analyze' && !help) return entry('lense/cli.mjs', words);
  if (group !== 'mirage') return entry('bin/paqvilo.mjs', words);
  if (MIRAGE_LIFECYCLE.includes(command)) return entry('lense/cli.mjs', words);
  if (command === 'demo') return entry('lense/commands/demo.mjs', args);
  if (Object.hasOwn(MIRAGE_TOOLS, command)) {
    if (help) return entry('bin/paqvilo.mjs', words);
    return entry('mirage/' + command + '.mjs', args);
  }
  process.exitCode = await runMirageCommand(words.slice(1));
}

async function probe(words) {
  const { argv, exit } = process;
  const log = console.log;
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  const result = { stdout: '', stderr: '' };
  const stopped = new Error('process exited');
  try {
    process.stdout.write = (chunk) => {
      result.stdout += chunk;
      return true;
    };
    process.stderr.write = (chunk) => {
      result.stderr += chunk;
      return true;
    };
    process.exitCode = 0;
    process.exit = (code) => {
      process.exitCode = code;
      throw stopped;
    };
    await dispatch(words);
    // Some entry points start a promise chain. Drain all work before restoring the streams.
    await new Promise((resolve) => setImmediate(() => process.once('beforeExit', resolve)));
  } catch (error) {
    if (error !== stopped) throw error;
  } finally {
    result.status = process.exitCode;
    process.exitCode = 0;
    process.exit = exit;
    process.argv = argv;
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    console.log = log;
  }
  return result;
}

for (const route of routes) {
  const words = route.split(' ');
  const help = await probe([...words, '--help']);
  const refusal = await probe([...words, '--invented-bogus']);
  const json = await probe([...words, '--invented-bogus', '--json']);
  const beside = await probe([...words, '--invented-bogus', '--help']);
  const jsonHelp = await probe([...words, '--help', '--json']);
  const missing = words[0] === 'dataverse' ? await probe([...words, '--json']) : undefined;
  console.log(JSON.stringify({ route, help, refusal, json, beside, jsonHelp, missing }));
}
