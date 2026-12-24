import path from 'node:path';
import { createHash } from 'node:crypto';
import { MAX_COMMAND_PAYLOAD_BYTES } from './command-payload.mjs';
import { paqviloPrefix } from './command-hint.mjs';
import { encodedCommands, nodeCommand, shellWord, startCommands } from './shell-words.mjs';

// CMD accepts at most 8191 characters. Leave room for its invocation prefix;
// use the same bound for portable hints copied between supported shells.
const MAX_HINT_CHARACTERS = 8000;

export function listenerPort(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return undefined;
    return url.port || (url.protocol === 'https:' ? '443' : '80');
  } catch {
    return undefined;
  }
}

/**
 * Copyable CLI hints, with an exact argv batch when a group needs distinct selectors. A readable hint starts the way
 * paqvilo is run from `from` (lense/command-hint.mjs). With `lines`, a group whose every argument can be quoted is
 * printed as one readable command per line instead of the batch.
 */
export function mirageCommandHint(
  commands,
  { cli, platform = process.platform, storePayload, cwd, from = process.cwd(), lines = false } = {},
) {
  validateCommandArguments(commands, cli);
  if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')))
    throw new Error('Command working directory must be an absolute path without NUL bytes.');
  if (!commands.length) return null;
  if ((commands.length === 1 || lines) && cwd === undefined) {
    const quoted = commands.map((command) =>
      [...paqviloPrefix(from), ...command.map(String)].map((value) => shellWord(value, platform)),
    );
    if (quoted.every((command) => command.every((value) => value !== null))) {
      const readable = quoted.map((command) => command.join(' ')).join('\n');
      if (readable.length <= MAX_HINT_CHARACTERS) return readable;
    }
  }
  const batch = commands.map((args) => [cli, ...args.map(String)]);
  const data = Buffer.from(JSON.stringify(batch));
  if (data.length > MAX_COMMAND_PAYLOAD_BYTES) throw new Error('Command payload exceeds its byte limit.');
  const inline = encodedCommands(batch, { cwd });
  if (inline.length <= MAX_HINT_CHARACTERS) return inline;
  if (typeof storePayload !== 'function')
    throw new Error('Command exceeds the copyable shell limit; configure owned command payload storage.');
  const file = storePayload(data);
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))
    throw new Error('Command payload storage must return an absolute filename without NUL bytes.');
  const encodedFile = Buffer.from(file).toString('base64'),
    hash = createHash('sha256').update(data).digest('hex');
  // Read at most the admitted byte limit plus one, and verify immutable argv
  // before invoking any child. Replacing or corrupting a payload cannot change
  // which toolkit or arguments a previously printed command will execute.
  const external = nodeCommand(
    `const fs=require('node:fs'),fd=fs.openSync(Buffer.from('${encodedFile}','base64').toString('utf8'),fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0));let data;try{const info=fs.fstatSync(fd);if(!info.isFile())throw Error('Command payload must be a regular file.');if(info.size>${MAX_COMMAND_PAYLOAD_BYTES})throw Error('Command payload exceeds its byte limit.');data=Buffer.alloc(${MAX_COMMAND_PAYLOAD_BYTES + 1});let size=0,n;while(size<data.length&&(n=fs.readSync(fd,data,size,data.length-size,null))>0)size+=n;if(size>${MAX_COMMAND_PAYLOAD_BYTES})throw Error('Command payload exceeds its byte limit.');data=data.subarray(0,size)}finally{fs.closeSync(fd)}if(require('node:crypto').createHash('sha256').update(data).digest('hex')==='${hash}'){}else throw Error('Command payload changed.');const commands=JSON.parse(data.toString('utf8'));${startCommands(cwd)}`,
  );
  if (external.length > MAX_HINT_CHARACTERS)
    throw new Error('Command payload filename exceeds the copyable shell limit.');
  return external;
}

function validateCommandArguments(commands, cli) {
  if (
    typeof cli !== 'string' ||
    !path.isAbsolute(cli) ||
    cli.includes('\0') ||
    commands.some((args) => args.some((value) => String(value).includes('\0')))
  )
    throw new Error('Command arguments require an absolute CLI path and cannot contain NUL bytes.');
}

/** A copyable stop hint: CMD, PowerShell and Git Bash on Windows, POSIX shells elsewhere. */
export function mirageStopCommand(args, options) {
  return mirageCommandHint([['mirage', 'stop', ...args]], options);
}
