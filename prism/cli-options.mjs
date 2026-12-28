export const PRISM_OPTIONS = {
  refract: { type: 'string' },
  'refract-host': { type: 'string' },
  state: { type: 'string' },
  port: { type: 'string' },
  'mirage-dir': { type: 'string', multiple: true },
  open: { type: 'boolean' },
  tool: { type: 'string' },
  out: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};
export const PRISM_COMMAND_OPTIONS = {
  dev: ['refract', 'refract-host', 'state', 'port', 'mirage-dir', 'open', 'json'],
  status: ['state', 'json'],
  stop: ['state', 'json'],
  doctor: ['refract', 'refract-host', 'json'],
  connections: ['state', 'json'],
  pptb: ['refract', 'refract-host', 'tool', 'out', 'json'],
};

const PURPOSE = {
  dev: 'Start Prism and the Refract daemon it owns. Ctrl+C stops both.',
  status: 'Show the Prism instance started from this state folder.',
  stop: 'Stop that instance and its Refract daemon.',
  doctor: 'Check the selected Refract build without starting the daemon.',
  connections: 'List stored connections and their credential sources, excluding secrets.',
  pptb: 'Write a Power Platform ToolBox package for one featured tool. Both --tool and --out are required.',
};
const OPTIONS = {
  refract: 'DIR       Refract checkout or publish folder (default PAQVILO_REFRACT)',
  'refract-host': 'DIR  Staged XrmToolBox host folder (default PAQVILO_REFRACT_HOST or artifacts/local-ui/host)',
  state: 'DIR         Prism state folder (default ./.paqvilo/prism)',
  port: 'N            Loopback port (default 8797 when free, otherwise automatic. 0 always picks a free port)',
  'mirage-dir': 'DIR    Also discover Mirage runtimes started from DIR (repeatable)',
  open: '             Open Prism in your system browser',
  tool: 'ID           Featured tool, for example fetchxml-builder',
  out: 'DIR           Folder for the generated package',
  json: '             Print one JSON document',
  help: '             Show this help (-h)',
};

export function prismHelp(command) {
  const overview = 'Run original XrmToolBox tools through Paqvilo Refract against Mirage and online organizations.';
  const commands = Object.entries(PURPOSE).map(([name, text]) => '  ' + name.padEnd(13) + text);
  const keys = command ? [...PRISM_COMMAND_OPTIONS[command], 'help'] : Object.keys(OPTIONS);
  return [
    'Usage: paqvilo prism ' + (command ?? '<command>') + ' [options]',
    '',
    ...(command ? [PURPOSE[command]] : [overview, '', ...commands]),
    '',
    'Options',
    ...keys.map((name) => '  --' + name + ' ' + OPTIONS[name]),
  ].join('\n');
}
