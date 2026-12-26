// Shared by Solution seeding, Dataverse writes and the local resolver. Parsing a reference never reads a secret.
export const SECRET_TYPE = 100000005;
const ARM =
  /^\/subscriptions\/[a-z0-9-]+\/resourceGroups\/[^/?#\s]+\/providers\/Microsoft\.KeyVault\/vaults\/([a-z0-9-]+)\/secrets\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?\/?$/i;
const VAULT_URI = /^https:\/\/([a-z0-9-]+)\.vault\.azure\.net(?::443)?\/secrets\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?\/?$/i;
const lower = (value) => String(value ?? '').toLowerCase();

/** The vault, secret name and optional version of a Key Vault reference, or null when it is not one. */
export function parseSecretReference(reference) {
  const text = typeof reference === 'string' ? reference.trim() : '';
  const match = ARM.exec(text) ?? VAULT_URI.exec(text);
  if (!match) return null;
  const [, vault, name, version = null] = match;
  return { vault: lower(vault), name: lower(name), version, key: `${lower(vault)}/${lower(name)}` };
}

// An unfilled definition can have no value or an empty element in the exported XML.
export function hasInvalidSecretValue(type, ...values) {
  return (
    Number(type) === SECRET_TYPE &&
    values.some((value) => value != null && value !== '' && !parseSecretReference(value))
  );
}
