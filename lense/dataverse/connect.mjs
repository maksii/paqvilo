import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { assertKnownOptions } from '../../mirage/lib/known-options.mjs';
import { requiredArgument } from '../../mirage/lib/required-argument.mjs';
import { readInputFile, readInputJson } from './input-file.mjs';
import { connectedClient } from './client.mjs';
import {
  credentialStore,
  environmentOrigin,
  GUID,
  parseCredentialFile,
  privateJson,
  privateStatePath,
  protectSecret,
  publicConnection,
} from './connection.mjs';

export async function connectExistingApplication(
  { registrationFile, secretFile, connectionFile, role, consumeSecretFile = false, ...unknown } = requiredArgument(
    'connectExistingApplication({ registrationFile, secretFile, connectionFile })',
    'an options object with registrationFile, secretFile and connectionFile',
  ),
) {
  assertKnownOptions('connectExistingApplication(options)', unknown, [
    'registrationFile',
    'secretFile',
    'connectionFile',
    'role',
    'consumeSecretFile',
  ]);
  if (!registrationFile || !secretFile || !connectionFile)
    throw new Error('Connect requires registration, secret-file and connection paths.');
  privateStatePath(registrationFile, '--registration');
  privateStatePath(secretFile, '--secret-file');
  privateStatePath(connectionFile, '--connection');
  if (existsSync(connectionFile))
    throw new Error('Connection already exists; existing credentials will not be overwritten.');
  const registration = await readInputJson(registrationFile, 'registration');
  const supplied = parseCredentialFile(await readInputFile(secretFile, 'secret-file'));
  const secret = supplied.value;
  if (!secret || secret.length > 4096 || /\s/.test(secret))
    throw new Error('Secret file must contain only the client-secret value.');
  if (
    supplied.clientId &&
    registration.partialApplicationId &&
    supplied.clientId.toLowerCase() !== registration.partialApplicationId.toLowerCase()
  )
    throw new Error(
      'Credential application ID differs from the saved registration; reconcile the identity before connecting.',
    );
  const connection = {
    schemaVersion: 1,
    environmentUrl: environmentOrigin(registration.environmentUrl),
    environmentId: registration.environmentId,
    organisationId: registration.organisationId,
    organisationName: registration.organisationName,
    friendlyName: registration.friendlyName,
    tenantId: supplied.tenantId ?? registration.tenantId,
    clientId: supplied.clientId ?? registration.partialApplicationId ?? registration.clientId,
    secretId: supplied.secretId ?? null,
    applicationName: registration.applicationName,
    role: role ?? registration.role,
    expiration: supplied.expiration ?? null,
    createdAt: new Date().toISOString(),
    credentialSource: credentialStore().source,
    protectedSecret: await protectSecret(secret),
    state: 'Connected',
  };
  for (const field of ['tenantId', 'clientId'])
    if (!new RegExp(`^${GUID}$`, 'i').test(connection[field] ?? ''))
      throw new Error('Registration is missing its tenant/application identity.');
  const client = connectedClient(connection);
  const verified = await client.verify(connection.organisationId);
  const roles = await client.list(
    `systemusers(${verified.applicationUserId})/systemuserroles_association?$select=name,roleid`,
  );
  connection.applicationUserId = verified.applicationUserId;
  connection.verifiedRoles = roles.map((r) => ({ name: r.name, id: r.roleid }));
  await privateJson(connectionFile, connection, true);
  await privateJson(registrationFile, {
    ...registration,
    state: 'Connected',
    connectionFile: path.resolve(connectionFile),
    role: connection.role,
    applicationUserId: verified.applicationUserId,
  });
  if (consumeSecretFile) await fs.unlink(secretFile);
  return {
    ...publicConnection(connection),
    applicationUserId: verified.applicationUserId,
    verifiedRoles: connection.verifiedRoles,
    sourceSecretFileRemoved: consumeSecretFile,
  };
}
