import { DataError } from './data-error.mjs';

// What reading definitions needs, in the order the organization asks for it (live list-bg-enhanced c-meta and c-keys,
// 2026-12-25, two runs with twelve kinds of callers):
// - Every read of a table or relationship definition, also of one part, a count or a name that does not exist, needs all
//   three, whether or not the request asks for relationships. RetrieveMetadataChanges asks for the same three.
// - Choices and managed properties need one each.
// - A query option that names an unknown property is refused before the privileges.
// Not recorded, so not checked: $metadata and the service document. No caller was asked for prvReadAsyncOperation or
// prvReadEntityKey: Keys were read without them.
const TABLE_READS = ['prvReadEntity', 'prvReadAttribute', 'prvReadRelationship'];
const NEEDED = {
  EntityDefinitions: TABLE_READS,
  RelationshipDefinitions: TABLE_READS,
  RetrieveMetadataChanges: TABLE_READS,
  GlobalOptionSetDefinitions: ['prvReadOptionSet'],
  ManagedPropertyDefinitions: ['prvReadCustomization'],
};

/** Refuses `user` the definitions of `set` (a definition set or RetrieveMetadataChanges) without the privileges to read them. */
export function assertDefinitionRead({ principals }, user, set) {
  const held = principals.privileges(user);
  const missing = NEEDED[set]?.find((name) => !held.has(name));
  if (!missing) return;
  const { id, total } = principals.privilegeFacts(missing);
  // Learn gives the text for a person (Asset Management mobile app FAQ), the recording the one for an application user.
  const application = user.applicationid ? ` ApplicationId/FullName: ${user.applicationid}/${user.fullname},` : '';
  throw new DataError(
    `SecLib::CheckPrivilege failed. User: ${user.systemuserid},${application} PrivilegeName: ${missing}, PrivilegeId: ${id}, Required Depth: Basic, BusinessUnitId: ${businessUnitOf(user)}, MetadataCache Privileges Count: ${total}, User Privileges Count: ${held.size}`,
    403,
    'PrivilegeDenied',
    { innerCode: '0x80040220', privilege: missing },
  );
}

const businessUnitOf = ({ businessunitid }) => businessunitid?.id ?? businessunitid;

/** The answer of `read()` for `user`: a request the service cannot read is refused first, an absent definition last. */
export function readDefinitions(service, user, set, read) {
  let answer;
  try {
    answer = read();
  } catch (error) {
    if (error.status === 404) assertDefinitionRead(service, user, set);
    throw error;
  }
  assertDefinitionRead(service, user, set);
  return answer;
}
