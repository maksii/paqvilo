// The first line of a generated YAML file: it tells the YAML editor where the installed package keeps the schema.
import fs from 'node:fs';
import path from 'node:path';

const PACKAGED = 'node_modules/paqvilo/schemas/';
const comment = (schema) => ` yaml-language-server: $schema=${schema}`;

/** The comment for the catalogue of a new project, which installs the toolkit in its own folder. */
export const newCatalogueSchemaComment = () => comment(`./${PACKAGED}catalogue.schema.json`);

/**
 * The comment for a `catalogue`, `project` or `corrections` file in `folder`; null when no folder from there up has the toolkit
 * installed, because an editor reports a schema that it cannot read.
 */
export function installedSchemaComment(kind, folder) {
  const schema = `${PACKAGED}${kind}.schema.json`;
  let up = './';
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, schema))) return comment(up + schema);
    if (path.dirname(current) === current) return null;
    up = up === './' ? '../' : `../${up}`;
  }
}
