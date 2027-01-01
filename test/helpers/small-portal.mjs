// An invented one-page portal with a catalogue, and the installed CLI run on it as a user's terminal runs it (`run`), or
// in the CLI host of the test file (`hosted`, helpers/cli-host.mjs) where the process of the command is not the subject.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTemporaryDirectorySync, ownedFixture } from '../../mirage/testing/owned-fixture.mjs';
import { withProcessSlot } from '../../mirage/test/process-slots.mjs';
import { HIDES_CHILD_WINDOW } from './child-console.mjs';
import { hostedCli } from './cli-host.mjs';

const cli = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_') && !key.startsWith('GIT_')),
);

/** The catalogue of the portal: site `contoso`, with these `mirage` settings. */
export const contosoCatalogue = (mirage = {}, environments = { local: 'http://127.0.0.1:8787' }) => ({
  sites: { contoso: { source: 'portal', defaultEnv: Object.keys(environments)[0], environments, mirage } },
});

/**
 * `{ directory, file(name), write(name, content), run(...args), hosted(...args) }`; an object is written as JSON, which
 * YAML reads. Both `run` and `hosted` resolve with `{ status, stdout, stderr }` of `paqvilo <args>` run in the portal's
 * folder; `hosted` is for commands that end by themselves and are read by what they print.
 */
export function smallPortal(t, { catalogue = contosoCatalogue() } = {}) {
  const directory = fs.realpathSync(makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-contoso-')));
  ownedFixture(t).remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = (name) => path.join(directory, name);
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    return file(name);
  };
  write('portal/website.yml', 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n');
  write(
    'portal/web-pages/home/Home.webpage.yml',
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
  );
  write('paqvilo.config.yml', catalogue);
  const run = (...args) =>
    withProcessSlot(
      () =>
        new Promise((resolve) => {
          execFile(
            process.execPath,
            [cli, ...args],
            { cwd: directory, env, encoding: 'utf8', windowsHide: HIDES_CHILD_WINDOW, maxBuffer: 64 * 1024 * 1024 },
            (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
          );
        }),
    );
  const hosted = (...args) => hostedCli(args, { cwd: directory, env, signal: t.signal });
  return { directory, file, write, run, hosted, env, cli };
}
