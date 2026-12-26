// Writes the administration route table of mirage/docs/sim-administration.md from the route registry.
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { isEntryPoint } from '../lense/entry-point.mjs';
import { answerHelp } from './script-help.mjs';
import { hostRoutes, queryParameters } from '../mirage/lib/admin-routes.mjs';

const DOCUMENT = fileURLToPath(new URL('../mirage/docs/sim-administration.md', import.meta.url));
const BEGIN = '<!-- BEGIN generated administration routes -->';
const END = '<!-- END generated administration routes -->';
const HOSTS = { 'power-pages': 'Power Pages', standalone: 'Standalone' };

const hostLabel = (hosts) => (hosts.length === 2 ? 'both' : HOSTS[hosts[0]]);
const pathLabel = (route) => route.path.replaceAll(/\{(\w+)\+?\}/g, '<$1>');
const queryLabel = (operation) =>
  queryParameters(operation)
    .map(({ name }) => `\`${name}\``)
    .join(', ');

const rows = () =>
  hostRoutes(null, { localAccounts: true }).flatMap((route) =>
    Object.entries(route.methods).map(
      ([method, operation]) =>
        `| \`${method === '*' ? 'any' : method} ${pathLabel(route)}\` | ${hostLabel(operation.hosts ?? route.hosts)} | ${operation.summary} | ${queryLabel(operation)} |`,
    ),
  );

/** The document text with its generated table replaced; `text` must hold both markers. */
export async function withRouteTable(text) {
  const start = text.indexOf(BEGIN),
    end = text.indexOf(END);
  if (start < 0 || end < start) throw new Error('The administration guide has no generated route table markers.');
  const table = ['| Route | Host | Purpose | Query |', '| --- | --- | --- | --- |', ...rows()].join('\n');
  const next = `${text.slice(0, start)}${BEGIN}\n\n${table}\n\n${text.slice(end)}`;
  return format(next, { ...(await resolveConfig(DOCUMENT)), parser: 'markdown' });
}

async function main(args) {
  answerHelp(args, {
    name: 'admin-route-docs',
    options: ['--check'],
    usage: `Usage: node scripts/admin-route-docs.mjs [--check]
  (no option)   rewrite the generated route table in mirage/docs/sim-administration.md
  --check       fail when the table differs from mirage/lib/admin-routes.mjs; writes nothing
  --help        print this help`,
  });
  const text = (await fs.readFile(DOCUMENT, 'utf8')).replaceAll('\r\n', '\n');
  const next = await withRouteTable(text);
  if (next === text) return;
  if (args.includes('--check'))
    throw new Error('The route table is out of date: run node scripts/admin-route-docs.mjs.');
  await fs.writeFile(DOCUMENT, next);
}

if (isEntryPoint(import.meta.url)) await main(process.argv.slice(2));
