// Plug-in assemblies, steps and connection references are written again from the Solution source at each start. The
// description that a person gave one of them stays, as on a role: it is the person's when it is not what the source said last.
const FROM_SOURCE = '__simSourceDescription';

/** The row that the source defines, with the description that it keeps of the `stored` row of an earlier start. */
export function withKeptDescription({ description, [FROM_SOURCE]: _earlier, ...row }, stored) {
  const said = description ?? null;
  const present = stored?.description ?? null;
  const changed = present !== (stored?.[FROM_SOURCE] ?? null);
  if (said === null && present === null) return row;
  return { ...row, description: changed ? present : said, ...(said === null ? {} : { [FROM_SOURCE]: said }) };
}
