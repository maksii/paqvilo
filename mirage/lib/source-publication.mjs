import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';

/**
 * Two versions of the sources during a reload. `live` reads the sources in force. While `prepare(candidate, work)` runs,
 * the functions that compose the next state read the candidate through `sources()`; every other request reads the
 * sources in force. The host puts the candidate in force in one synchronous step, so no request sees a mix.
 */
export function createSourcePublication(live) {
  const scope = new AsyncLocalStorage();
  return {
    sources() {
      const publication = scope.getStore();
      return publication?.open ? publication.candidate : live;
    },
    async prepare(candidate, work) {
      const publication = { candidate, open: true };
      try {
        return await scope.run(publication, work);
      } finally {
        // Background work started meanwhile (a job runner, a timer) keeps this context: from here on it reads what is in force,
        // and does not keep the candidate in memory after later reloads.
        publication.open = false;
        publication.candidate = null;
      }
    },
  };
}

/** The part of the source fingerprint that comes from the Solutions, computed once per loaded set of Solution sources. */
export function createSolutionFingerprint() {
  let last = null;
  return ({ solutionMetadata, solutionData, operationWorkflows, solutionOperations, codeComponents }) => {
    const inputs = [
      solutionMetadata.fingerprint,
      solutionData,
      operationWorkflows,
      solutionOperations,
      codeComponents.controls,
    ];
    if (!last || inputs.some((input, index) => input !== last.inputs[index]))
      last = {
        inputs,
        parts: [
          solutionMetadata.fingerprint ?? '',
          solutionData.fingerprint ?? JSON.stringify(solutionData),
          JSON.stringify([...operationWorkflows]),
          JSON.stringify(solutionOperations),
          JSON.stringify([...codeComponents.controls].map(([name, control]) => [name, control.fingerprint])),
        ],
      };
    return last.parts;
  };
}

/** The web files whose bytes a deployment profile supplies (`filecontent`) instead of the export. */
export const suppliedWebFiles = (portal) => (portal.webFiles ?? []).filter((entry) => entry.root && entry.file);

/** A digest of the bytes of these web files, or null without any. A file that cannot be read counts as absent. */
export async function suppliedFilesDigest(webFiles) {
  if (!webFiles.length) return null;
  const digests = [];
  for (const { id, file } of webFiles) {
    const bytes = await fs.readFile(file).catch(() => null);
    digests.push([id, bytes && createHash('sha256').update(bytes).digest('hex')]);
  }
  return JSON.stringify(digests);
}
