import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { environmentValue } from '../../lense/environment-names.mjs';
import { companionProcessOptions } from './startup-profiles.mjs';
import { savedText } from '../../lense/local-file.mjs';

function localEnvironment(dir) {
  const file = path.join(dir, '.env');
  try {
    return parseEnv(savedText(fs.readFileSync(file, 'utf8'), file));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

/** The values of the names in `passEnv`: from the caller's environment, else from the .env file in `dir`. */
export function forwardedValues(passEnv, dir) {
  const selected = Object.create(null);
  let local;
  for (const key of passEnv) {
    if (Object.hasOwn(process.env, key)) selected[key] = process.env[key];
    else {
      local ??= localEnvironment(dir);
      const value = environmentValue(local, key);
      if (value !== undefined) selected[key] = value;
    }
  }
  return selected;
}

export function companionEnvironment(service) {
  const { passEnv } = companionProcessOptions({ ...service, env: service.devServer.env }, service.name);
  return forwardedValues(passEnv, service.dir);
}
