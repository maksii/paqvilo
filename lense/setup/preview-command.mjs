// The paqvilo commands of a /_setup/ preview operation: run one to its end, tell why it failed, and end a start that is
// still running.
import { spawn } from 'node:child_process';
import { endRecordedWindowsProcess, processIdentityAsync } from '../process-identity.mjs';
import { endProcessTree } from '../process-tree.mjs';

const KEPT_OUTPUT = 16 * 1024 * 1024;
/** A start that is ended stops its preStart command and the half-started runtime itself within this time. */
const END_START_GRACE_MS = 15_000;

function outputOf(stream) {
  let text = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    text = (text + chunk).slice(-KEPT_OUTPUT);
  });
  return () => text;
}

/**
 * Runs `node <args>` to its end and resolves with { status, signal, stdout, stderr, error, limitMs }: limitMs is set when
 * the command was ended because it took longer than that limit. Without a limit it runs as long as it needs.
 */
export function runCommand(args, { cwd, limitMs = null, spawnChild = spawn }) {
  return new Promise((resolve) => {
    const child = spawnChild(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const stdout = outputOf(child.stdout),
      stderr = outputOf(child.stderr);
    let timer;
    const finish = (result) => {
      clearTimeout(timer);
      resolve({ status: null, signal: null, stdout: stdout(), stderr: stderr(), ...result });
    };
    if (limitMs)
      timer = setTimeout(() => {
        // A process the command left behind can keep its output open, so only the end of the command counts now.
        child.once('exit', (status, signal) => finish({ status, signal, limitMs }));
        child.kill();
      }, limitMs);
    child.once('error', (error) => finish({ error }));
    child.once('close', (status, signal) => finish({ status, signal }));
  });
}

/** The JSON report a command printed, or null. */
export function commandReport({ stdout }) {
  try {
    return JSON.parse(stdout.slice(stdout.indexOf('{')));
  } catch {
    return null;
  }
}

/** The progress a line of a starting command reports, or null for a line of text. */
function progressOf(line) {
  if (!line.startsWith('{')) return null;
  try {
    const value = JSON.parse(line);
    return value?.type === 'startup' ? value : null;
  } catch {
    return null;
  }
}

/** Why `paqvilo mirage <step>` failed: its own error, the limit or signal that ended it, else its last line of text. */
export function failureReason(step, result) {
  const reported = commandReport(result)?.errors?.[0]?.message;
  if (reported) return reported;
  const lines = result.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const phase = lines.map(progressOf).findLast((progress) => progress?.phase)?.phase;
  const during = phase ? ` in the phase "${phase}"` : '';
  const command = `paqvilo mirage ${step}`;
  if (result.limitMs) return `${command} did not finish within ${result.limitMs / 1000} seconds${during}.`;
  if (result.signal) return `${command} was ended (${result.signal})${during}.`;
  return result.error?.message ?? lines.findLast((line) => !progressOf(line)) ?? `${command} failed${during}.`;
}

/**
 * Ends the operation runner `pid`, recorded as the process `recorded`, with the start command, its preStart commands and
 * the runtime it is starting. A process that is gone, or another program that has its number now, is left alone.
 */
export async function endStart({ pid, process: recorded }) {
  if (process.platform === 'win32') {
    const answer = await endRecordedWindowsProcess(pid, recorded, { tree: true });
    if (!['ended', 'gone', 'other'].includes(answer))
      throw new Error('The running start could not be ended. End it in Task Manager, then refresh.');
    return;
  }
  if ((await processIdentityAsync(pid)) === recorded) await endProcessTree(pid, { graceMs: END_START_GRACE_MS });
}
