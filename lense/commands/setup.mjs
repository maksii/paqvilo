import { spawn } from 'node:child_process';
import { helpText, reportResult } from '../cli-contract.mjs';
import { parseSetupOptions } from '../cli-options.mjs';

function openSetupUrl(url) {
  let command;
  if (process.platform === 'win32')
    command = [
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${url}' -WindowStyle Hidden`],
    ];
  else if (process.platform === 'darwin') command = ['open', [url]];
  else command = ['xdg-open', [url]];
  const child = spawn(command[0], command[1], { windowsHide: true, stdio: 'ignore' });
  child.on('error', (error) => console.error(`Open ${url} in your browser (${error.message}).`));
}

const SETUP_HELP = `Usage: paqvilo setup [--config FILE | --project FILE] [--port N] [--open] [--json]

Serve the local /_setup/ configuration workspace, including incomplete projects.

  --config FILE   Shared catalogue (default: ./paqvilo.config.yml; no bundled fallback)
  --project FILE  Standalone Mirage project (YAML or JSON)
  --port N        Loopback port; 0 chooses a free port (default)
  --open          Open the workspace in your system browser
  --json          Print the setup URL and project scope as JSON
  --help, -h      Show this help

Ctrl+C stops only this setup server. Saves apply on the next preview start.
`;

export async function runSetup(args) {
  const { values } = parseSetupOptions(args);
  if (values.help) {
    console.log(helpText(SETUP_HELP, values.json));
    return 0;
  }
  if (values.config && values.project)
    throw new Error(
      `--config ${values.config} and --project ${values.project} are alternatives; select one: --config for a catalogue or --project for a standalone Mirage project.`,
    );
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535))
    throw new Error('--port must be an integer between 0 and 65535');
  // Loaded for a start only: help and a refused command line answer without the workspace's modules.
  const { startSetupServer } = await import('../setup/server.mjs');
  const server = await startSetupServer({
    config: values.config,
    project: values.project,
    port: Number(values.port ?? 0),
  });
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    console.log(
      values.json
        ? JSON.stringify(
            reportResult({
              url: server.url,
              // config names the project file too, as before; project names it accurately.
              config: values.config ?? values.project ?? './paqvilo.config.yml',
              ...(values.project ? { project: values.project } : {}),
            }),
          )
        : `setup       ${server.url}\nLocal project configuration. Ctrl+C to stop.`,
    );
    if (values.open) openSetupUrl(server.url);
    await stopped;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await server.close();
  }
  return 0;
}
