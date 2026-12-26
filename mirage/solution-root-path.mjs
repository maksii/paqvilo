import fs from 'node:fs';

// What scanSolutionSources (lib/solution-schema.mjs) reads besides a folder.
const FILE_ROOT = /\.(?:xml|zip)$/i;

/** What a Solution root may be, for the messages that refuse anything else. */
export const SOLUTION_ROOT_KINDS = 'a directory, a Solution ZIP or an XML metadata file';

/** 'directory' or 'file' for a root that the Solution loader reads, 'unsupported' for any other file, else 'missing'. */
export function solutionRootKind(root) {
  try {
    // The loader judges a link by the file it leads to.
    const real = fs.realpathSync(root);
    const stats = fs.statSync(real);
    if (stats.isDirectory()) return 'directory';
    return stats.isFile() && FILE_ROOT.test(real) ? 'file' : 'unsupported';
  } catch {
    return 'missing';
  }
}

/** Whether the path exists and is a root that the Solution loader reads; its content is not judged. */
export const isSolutionRoot = (root) => ['directory', 'file'].includes(solutionRootKind(root));
