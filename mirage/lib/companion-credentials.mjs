// The local authority sees these credentials only while their companion group is running. The registration,
// grants and roles still come from the seeded organization. Neither secret nor hash enters the store.
import { hashSecret, newClientSecret } from './dataverse-auth.mjs';

const temporary = new WeakMap();

export function companionApplications(organization, registrations) {
  const active = temporary.get(organization);
  if (!active) return registrations;
  return registrations.map((app) => {
    const secrets = active.get(app.appId.toLowerCase());
    return secrets ? { ...app, secrets: [...(app.secrets ?? []), ...secrets] } : app;
  });
}

function provision(organization, appId, revocations) {
  const secret = newClientSecret();
  const entry = { ...hashSecret(secret), expiresOn: null };
  const active = temporary.get(organization) ?? new Map();
  const secrets = active.get(appId) ?? new Set();
  secrets.add(entry);
  active.set(appId, secrets);
  temporary.set(organization, active);
  revocations.push(() => {
    secrets.delete(entry);
    if (!secrets.size) active.delete(appId);
    if (!active.size) temporary.delete(organization);
  });
  return secret;
}

export function companionCredentials(service, { dataverse, applications }, revocations) {
  if (service.entraAuthority && !dataverse)
    throw new Error('Companion entraAuthority requires the local Dataverse API listener.');
  if (!service.clientId) return {};
  const app = applications.find((candidate) => candidate.appId === service.clientId.toLowerCase());
  if (!app || app.publicClient) throw new Error('Companion clientId requires a seeded local confidential application.');
  const secret = app.secretEnvironmentVariable
    ? process.env[app.secretEnvironmentVariable]
    : provision(dataverse.organization, app.appId, revocations);
  if (!secret) throw new Error('The local application secretEnvironmentVariable is not set.');
  return { MIRAGE_CLIENT_ID: app.appId, MIRAGE_CLIENT_SECRET: secret };
}
