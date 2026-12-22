#!/usr/bin/env node
import { followLauncher } from '../lense/launcher-link.mjs';
import { endOnLostReader } from '../lense/signal-forwarding.mjs';
import { runMirageCommand } from './cli-command.mjs';

followLauncher();
endOnLostReader();
const code = await runMirageCommand(process.argv.slice(2), { processEntry: true });
if (code !== null) process.exitCode = code;
