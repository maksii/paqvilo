import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { environmentValue } from '../../lense/environment-names.mjs';
import { companionProcessOptions } from './startup-profiles.mjs';

function localEnvironment(dir) {
  try {
    return parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export function companionEnvironment(service) {
  const { passEnv } = companionProcessOptions({ ...service, env: service.devServer.env }, service.name);
  const selected = Object.create(null);
  let local;
  for (const key of passEnv) {
    if (Object.hasOwn(process.env, key)) selected[key] = process.env[key];
    else {
      local ??= localEnvironment(service.dir);
      const value = environmentValue(local, key);
      if (value !== undefined) selected[key] = value;
    }
  }
  return selected;
}
