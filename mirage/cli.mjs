#!/usr/bin/env node
import { endOnLostReader } from '../lense/signal-forwarding.mjs';
import { runMirageCommand } from './cli-command.mjs';

endOnLostReader();
const code = await runMirageCommand(process.argv.slice(2), { processEntry: true });
if (code !== null) process.exitCode = code;
