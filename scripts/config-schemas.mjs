// Writes the JSON Schemas of the configuration files into schemas/: from the settings table, and for a corrections file from
// the words of its reader.
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { catalogueSchema, projectSchema } from './config-schema-shapes.mjs';
import { correctionsSchema } from './corrections-schema-shape.mjs';
import { answerHelp } from './script-help.mjs';

const FOLDER = new URL('../schemas/', import.meta.url);
const SCHEMAS = {
  'catalogue.schema.json': catalogueSchema,
  'project.schema.json': projectSchema,
  'corrections.schema.json': correctionsSchema,
};

/** The generated files: `{ name, file, text }`, formatted as the repository formats JSON. */
export async function schemaFiles() {
  return Promise.all(
    Object.entries(SCHEMAS).map(async ([name, schema]) => {
      const file = fileURLToPath(new URL(name, FOLDER));
      const text = await format(JSON.stringify(schema()), { ...(await resolveConfig(file)), parser: 'json' });
      return { name, file, text };
    }),
  );
}

async function main(args) {
  answerHelp(args, {
    name: 'config-schemas',
    options: ['--check'],
    usage: `Usage: node scripts/config-schemas.mjs [--check]
  (no option)   rewrite the files in schemas/
  --check       fail when a schema differs from what the readers take; writes nothing
  --help        print this help`,
  });
  for (const { name, file, text } of await schemaFiles()) {
    const current = await fs.readFile(file, 'utf8').catch(() => '');
    if (current.replaceAll('\r\n', '\n') === text) continue;
    if (args.includes('--check'))
      throw new Error(`schemas/${name} is out of date: run node scripts/config-schemas.mjs.`);
    await fs.mkdir(FOLDER, { recursive: true });
    await fs.writeFile(file, text);
  }
}

if (isEntryPoint(import.meta.url)) await main(process.argv.slice(2));
