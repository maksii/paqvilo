import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

/**
 * The temporary folder, else another one when its path is not ASCII (a Windows account such as José): /tmp, or on Windows
 * the checkout's local state folder. The Arc key files stay in the project only while its path is ASCII, so tests that
 * check that place use it.
 */
export function asciiTemporaryFolder() {
  if (/^[\x20-\x7e]+$/.test(tmpdir())) return tmpdir();
  if (process.platform !== 'win32') return '/tmp';
  const folder = fileURLToPath(new URL('../../../.paqvilo', import.meta.url));
  mkdirSync(folder, { recursive: true });
  return folder;
}
