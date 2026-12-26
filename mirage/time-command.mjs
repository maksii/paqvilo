// The command behind mirage/time.mjs: finds the running runtime, reads its server time and sends one change.
import { reportResult } from '../lense/cli-contract.mjs';
import { printable } from '../lense/printable.mjs';
import { connect, runtimeCommand } from './operations-command.mjs';
import { timeRequest } from './time-options.mjs';
import { movesTenant, selectedTenant, tenantTime } from './time-tenant.mjs';
import { assertToolPaths, parseToolCommand } from './tool-options.mjs';
import { mirageToolHelp } from './tool-registry.mjs';

const SOURCES = {
  default: 'the time of this computer',
  setting: 'from the setting time',
  state: 'kept with the state',
  caller: 'a clock of the program that started the runtime',
};
const APPLIES = { start: 'moved at each start', seed: 'moved once when stored', never: 'not moved' };
const asOfText = ({ date, apply }) => `${date} (${APPLIES[apply] ?? apply})`;
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function statusLines({
  server,
  real,
  frozen,
  moved,
  offset,
  source,
  zone,
  tokens,
  situation,
  situations,
  asOf,
  asOfPacks = [],
  records,
}) {
  const distance = `${offset} from the real time ${real}`,
    movedText = frozen ? `frozen, ${distance}` : distance,
    state = moved ? movedText : 'the real time';
  return [
    `server time  ${server} (${state}; ${SOURCES[source] ?? source})`,
    `zone         ${zone}`,
    ...(tokens === 'real' ? ['tokens       dated with the real time'] : []),
    ...(situation ? [`situation    ${situation}`] : []),
    ...(situations.length ? [`situations   ${situations.join(', ')}`] : []),
    ...(asOf ? [`data as of   ${asOfText(asOf)}`] : []),
    ...asOfPacks.map((item) => `data as of   ${asOfText(item)}, pack ${item.pack}`),
    `record moves ${records.active || 'none'}`,
    ...records.moves.map(
      (move) =>
        `  ${move.id}  ${move.at}  ${plural(move.values, 'value')} in ${plural(move.rows, 'record')} of ${move.tables.join(', ')}${move.label ? '  ' + move.label : ''}`,
    ),
  ];
}

function effectLines({ tables = [], id, never }) {
  const left = never ? [`${plural(never, 'date')} of 9999-12-31 left as is`] : [];
  if (!tables.length) return ['no record changes', ...left];
  return [
    ...(id ? [`move ${id}`] : []),
    ...tables.flatMap((table) => [
      `${table.table}: ${plural(table.rows, 'record')}`,
      ...table.columns.map(
        ({ name, values, oldest, newest }) =>
          `  ${name}  ${plural(values, 'value')}  oldest ${oldest.before} -> ${oldest.after}  newest ${newest.before} -> ${newest.after}`,
      ),
    ]),
    ...left,
  ];
}

const dueText = ({ name, at }) => `${name} (${at})`;
function changeLines({ status, change }) {
  return [
    ...(change.dryRun ? ['Dry run: nothing changed.'] : []),
    ...(change.records ? effectLines(change.records) : []),
    ...(change.again ? ['applied again, the situation of the settings:', ...effectLines(change.again)] : []),
    ...(change.due
      ? [`due until then (of a recurrence only the next time): ${change.due.map(dueText).join(', ') || 'nothing'}`]
      : []),
    ...(change.ran === undefined ? [] : [`ran ${plural(change.ran, 'due task')}`]),
    ...(change.stopped ? ['The runtime closed on the way. What is left runs at the next start.'] : []),
    ...(change.skipped?.length ? [`more were due than --max-runs allows, skipped: ${change.skipped.join(', ')}`] : []),
    ...statusLines(status),
  ];
}

function tenantLines({ tenant, authority, sites, stopped, differ }) {
  return [
    `tenant ${tenant}`,
    ...sites.flatMap(({ site, status, change }) => [
      '',
      `${site}${site === authority ? ' (the authority)' : ''}`,
      ...(change ? changeLines({ status, change }) : statusLines(status)).map((line) => `  ${line}`),
    ]),
    ...(differ.length
      ? [
          '',
          `The time of ${differ.join(', ')} differs from ${sites[0].site}. An organization refuses the authority's tokens when the times are more than 5 minutes apart.`,
        ]
      : []),
    ...(stopped.length ? ['', `Not running, so not changed: ${stopped.join(', ')}`] : []),
  ];
}

async function run(args, print) {
  const { values, positionals } = parseToolCommand('time', args, { allowPositionals: true });
  if (values.help) return print(mirageToolHelp('time').trim());
  const request = timeRequest(positionals, values);
  assertToolPaths('time', values);
  const command = positionals[0] ?? 'show';
  const tenant = movesTenant(request) ? await selectedTenant(values) : null;
  if (tenant) {
    const result = await tenantTime(tenant, values, request);
    if (values.json) return print(JSON.stringify(reportResult({ command, ...result })));
    for (const line of tenantLines(result)) print(printable(line));
    return;
  }
  const client = await connect(values);
  const result = request ? await client.time.request(request) : { status: await client.time.status() };
  if (values.json) return print(JSON.stringify(reportResult({ command, origin: client.origin, ...result })));
  for (const line of request ? changeLines(result) : statusLines(result.status)) print(printable(line));
}

/** Runs `paqvilo mirage time` with these arguments and resolves to its exit code: 0, or 1 for a failure. */
export const runTimeCommand = (args, streams) => runtimeCommand(run, args, streams);
