// A Dataverse organization over Solution sources that a test can stop and start again on its state file. One application with
// the role System Administrator is signed in.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { solutionImportJob } from '../../lib/dataverse-solutions.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { stateWithClient } from './signed-in-dataverse.mjs';
import { clientCredentialsCall } from './web-api.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';
import { readStateFile } from '../../lib/state-storage.mjs';

/**
 * Starts the organization with its state under `directory`, below the portal `sourceDir` where one is given. `sim()` is the running simulator, `call` a request that answers
 * the parsed body and expects `status`, and `restart(change)` lets `change` edit the stored state in between.
 */
export async function restartableOrganization(t, { directory, solutionRoots, appId, sourceDir = null }) {
  const secret = `PAQVILO_ORGANIZATION_${process.pid}_${randomUUID().replaceAll('-', '').toUpperCase()}`;
  process.env[secret] = 'invented';
  ownedFixture(t).add(() => {
    delete process.env[secret];
  });
  const stateFile = path.join(directory, 'state/state.json');
  let sim, send;
  const start = async () => {
    sim = await createSimulator(
      withTestSigningKey({
        // A first state with the client and the secret record of this process: no slow hash at any start.
        ...(sourceDir
          ? { sourceDir }
          : {
              runtime: { kind: 'dataverse-api' },
              initial: stateWithClient({ appId, displayName: 'Invented', secret: 'invented' }),
            }),
        solutionRoots,
        solutionOrder: 'explicit',
        projectRoot: directory,
        stateFile,
        port: 0,
        watch: false,
        dataverse: {
          enabled: true,
          port: 0,
          applications: [
            { appId, displayName: 'Invented', secretEnvironmentVariable: secret, roles: ['System Administrator'] },
          ],
        },
      }),
    );
    send = await clientCredentialsCall(sim.dataverse, appId, 'invented');
  };
  await start();
  ownedFixture(t).add(() => sim.close());
  const call = async (method, route, body, status = 200, headers = {}) => {
    const answer = await send(method, route, body, headers);
    const text = await answer.text();
    assert.equal(answer.status, status, `${method} ${route}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  return {
    sim: () => sim,
    call,
    importZip: (zip, OverwriteUnmanagedCustomizations = false) =>
      call(
        'POST',
        'ImportSolution',
        {
          CustomizationFile: zip.toString('base64'),
          OverwriteUnmanagedCustomizations,
          PublishWorkflows: false,
          ImportJobId: randomUUID(),
        },
        204,
      ),
    uninstall: async (name) => {
      const { AsyncOperationId } = await call('POST', 'UninstallSolutionAsync', { SolutionUniqueName: name });
      const job = await solutionImportJob({ store: sim.store }, AsyncOperationId);
      assert.equal(job.statuscode, 30, job.message);
    },
    restart: async (change) => {
      await sim.close();
      if (change) {
        const state = await readStateFile(stateFile);
        change(state);
        await fs.writeFile(stateFile, JSON.stringify(state));
      }
      await start();
    },
  };
}
