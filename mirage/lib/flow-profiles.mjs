// The verdicts about the cloud flows of a site with startup profiles: each start takes one of them, so each is judged.
import { isDeepStrictEqual } from 'node:util';

const IDENTITY = new Set(['key', 'processId', 'name', 'trigger']);
const VERDICTS = ['unsupported', 'needs-configuration', 'runs-when', 'runs'];

/** One flow: its row when every profile gives the same, else that of the worst verdict with the profiles it is for. */
function rowOfProfiles(judged) {
  const groups = [];
  for (const { profile, row } of judged) {
    const same = groups.find((group) => isDeepStrictEqual(group.row, row));
    if (same) same.startupProfiles.push(profile);
    else groups.push({ row, startupProfiles: [profile] });
  }
  groups.sort((a, b) => VERDICTS.indexOf(a.row.verdict) - VERDICTS.indexOf(b.row.verdict));
  const [{ row, startupProfiles }, ...others] = groups;
  if (!others.length) return row;
  const otherProfiles = others.map((group) => ({
    startupProfiles: group.startupProfiles,
    ...Object.fromEntries(Object.entries(group.row).filter(([field]) => !IDENTITY.has(field))),
  }));
  return { ...row, startupProfiles, otherProfiles };
}

/** One report { flowReadiness, draftFlowReadiness } of `reports`, a list of { profile, flows } with the one of each profile. */
export function flowsOfProfiles(reports) {
  const merged = (list) => {
    const rows = reports.flatMap(({ profile, flows }) => flows[list].map((row) => ({ profile, row })));
    return [...Map.groupBy(rows, ({ row }) => row.key).values()].map(rowOfProfiles);
  };
  return { flowReadiness: merged('flowReadiness'), draftFlowReadiness: merged('draftFlowReadiness') };
}
