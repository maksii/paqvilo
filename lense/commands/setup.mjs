import { spawn } from 'node:child_process';
import { parseOptions } from '../cli-options.mjs';
import { startSetupServer } from '../setup/server.mjs';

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

export const SETUP_HELP = `Usage: paqvilo setup [--config FILE | --project FILE] [--port N] [--open] [--json]

Serve the local /_setup/ configuration workspace, including incomplete projects.
  --config   Shared catalogue (default: ./paqvilo.config.yml; no bundled fallback)
  --project  Standalone Mirage project (YAML or JSON)
  --port     Loopback port; 0 chooses a free port (default)
  --open     Open the workspace in your system browser
  --json     Print the setup URL and project scope as JSON
Ctrl+C stops only this setup server. Saves apply on the next preview start.
`;

export function parseSetupOptions(args) {
  return parseOptions({
    args,
    options: {
      config: { type: 'string' },
      project: { type: 'string' },
      port: { type: 'string' },
      open: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

export async function runSetup(args) {
  const { values } = parseSetupOptions(args);
  if (values.help) {
    console.log(SETUP_HELP);
    return 0;
  }
  for (const [key, value] of Object.entries(values)) {
    const entries = Array.isArray(value) ? value : [value];
    if (entries.some((item) => typeof item === 'string' && !item.trim()))
      throw new Error(`--${key} must not be empty or whitespace`);
  }
  if (values.config && values.project)
    throw new Error(
      `--config ${values.config} and --project ${values.project} are alternatives; select one: --config for a catalogue or --project for a standalone Mirage project.`,
    );
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535))
    throw new Error('--port must be an integer between 0 and 65535');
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
        ? JSON.stringify({
            schemaVersion: 1,
            url: server.url,
            // config names the project file too, as before; project names it accurately.
            config: values.config ?? values.project ?? './paqvilo.config.yml',
            ...(values.project ? { project: values.project } : {}),
          })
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
