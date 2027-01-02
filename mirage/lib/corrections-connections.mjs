// The corrections of connection references: which connection of a run stands behind a name that apps and flows use. They
// apply to the ConnectionReferences of the active deployment profile, before the runtime seeds its rows.

const matches = (name) => (item) => item.logicalName.toLowerCase() === name.toLowerCase();
const originOf = ({ profile }) => `the profile ${profile}`;

/** The connection that an entry states or takes from another profile; undefined when that profile has none. */
const statedConnection = ({ literal, profile }, name, plan) =>
  profile === undefined ? literal : plan.borrowed.get(profile).connectionReferences.find(matches(name))?.connectionId;

function createConnection(entry, connections, { declared, bound, found }) {
  const { connectorId, connectionId } = entry.create;
  const detail = { ...found.detail, wanted: connectionId };
  if (declared || bound) {
    const has = bound?.connectionId === connectionId && bound.connectorId === connectorId;
    return has
      ? { status: 'not-needed', message: 'The run already has the connection reference.', ...found, detail }
      : {
          status: 'source-changed',
          message: `${declared ? 'A Solution declares' : 'The profile binds'} the connection reference now; use set with expect.`,
          ...found,
          detail,
        };
  }
  connections.push({ logicalName: entry.target.record, connectionId, connectorId });
  return {
    status: 'applied',
    message: 'Declared by a correction; no Solution and no profile has it.',
    ...found,
    record: { id: null, name: entry.target.record },
    detail,
  };
}

/** One entry on `connections`, the list that the run uses. */
export function applyConnection(entry, connections, plan) {
  const name = entry.target.record;
  const declared = (plan.solution?.connectionReferences ?? []).find(matches(name));
  const index = connections.findIndex(matches(name));
  const bound = connections[index];
  const found = {
    record: declared || bound ? { id: null, name: (declared ?? bound).logicalName } : null,
    origin: declared?.source ?? null,
    detail: { present: bound?.connectionId ?? null, wanted: null },
  };
  if (entry.change === 'create') return createConnection(entry, connections, { declared, bound, found });
  if (!found.record)
    return {
      status: 'target-missing',
      message: `No Solution declares and no profile binds the connection reference ${name}.`,
    };
  const present = bound?.connectionId ?? null;
  const wanted = statedConnection(entry.set, name, plan);
  const stated = { ...found, detail: { present, wanted: wanted ?? null } };
  if (wanted === undefined)
    return {
      status: 'source-changed',
      message: `${originOf(entry.set)} has no connection for the reference.`,
      ...stated,
    };
  if (present === String(wanted))
    return { status: 'not-needed', message: 'The reference already has the wanted connection.', ...stated };
  const expected = entry.expect.any ? present : statedConnection(entry.expect, name, plan);
  if (expected === undefined || present !== (expected === null ? null : String(expected)))
    return {
      status: 'source-changed',
      message: 'The reference has neither the expected nor the wanted connection.',
      ...stated,
    };
  const connectorId = bound?.connectorId ?? declared?.connectorId;
  if (!connectorId)
    return { status: 'source-changed', message: 'The Solution names no connector for the reference.', ...stated };
  const next = { logicalName: found.record.name, connectionId: String(wanted), connectorId };
  if (bound) connections[index] = next;
  else connections.push(next);
  return { status: 'applied', ...stated };
}
