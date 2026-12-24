// A pack flowIdentities entry { objectId } runs one flow as a user of the local organization, with that user's security
// roles. The user is looked up at each use, so a role change or a disabled user counts at once.
const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const namesUser = (entry) => entry?.objectId !== undefined;

export function assertUserIdentity(entry, flow) {
  const extra = Object.keys(entry).filter((key) => !['objectId', 'evidence'].includes(key));
  if (typeof entry.objectId !== 'string' || !GUID.test(entry.objectId) || extra.length)
    throw new Error(
      `flowIdentities.${flow} that names a user takes objectId (the Microsoft Entra object ID of a local user) and an optional evidence only.`,
    );
}

/** The pack identities by flow, with a named user as a backend profile of that user's roles. */
export class FlowIdentities extends Map {
  #store;
  constructor(entries, store) {
    super(entries);
    this.#store = store;
  }
  get(flow) {
    const entry = super.get(flow);
    if (!namesUser(entry)) return entry;
    const user = this.#store.recordPipeline?.organizationApi?.principals?.byObjectId(entry.objectId);
    // Never undefined: a missing profile would let the flow run as the user of its connection.
    if (!user || user.isdisabled)
      return {
        unresolved: `The user that flowIdentities names for flow ${flow} is ${user ? 'disabled' : 'not in the local organization'}.`,
      };
    return {
      userId: user.systemuserid,
      evidence: entry.evidence ?? 'Security roles of the user that flowIdentities names',
      grants: [],
      dataverseSecurity: user,
    };
  }
  /** Why a named user cannot run its flow now: [{ flow, message }]. */
  unresolved() {
    return [...this.keys()]
      .map((flow) => ({ flow, message: this.get(flow).unresolved }))
      .filter(({ message }) => message);
  }
}
