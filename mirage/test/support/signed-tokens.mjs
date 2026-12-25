// Checks of the RS256 tokens and PEM keys of the implicit grant, and the state of a site with one contact to sign in.
import { createVerify } from 'node:crypto';

/** Whether a compact token is signed with the private key of `publicPem`. */
export const verifies = (token, publicPem) => {
  const [header, payload, signature] = token.split('.');
  return createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicPem, signature, 'base64url');
};
/** The base64 body of a PEM block: what a leak of the key would contain in any encoding of the file. */
export const pemBody = (pem) => pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
/** The starting state of a site whose only row is the contact `contactid`. */
export const oneContactState = (contactid) => ({
  version: 1,
  mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' } },
  tables: { contact: [{ contactid, fullname: 'Invented Contact', firstname: 'Invented' }] },
  permissions: [],
  settings: { permissionMode: 'enforce' },
  simulator: { mode: 'local', pageMode: 'local', identity: { roles: [] }, live: { origin: null }, endpoints: [] },
});
