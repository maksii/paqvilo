import fs from 'node:fs/promises';
import path from 'node:path';
import { fileIdentity, sameFile } from '../../lense/file-identity.mjs';
import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';

const CALL = 'assertReportOutput(file, options)';

// Resolve a not-yet-created output through its nearest existing ancestor as well.
async function canonicalOutput(file) {
  let current = path.resolve(file);
  const tail = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...tail);
    } catch (error) {
      throwUnlessMissing(error);
      // realpath also reports ENOENT for a dangling link. Climbing past it
      // would resolve the wrong destination and could permit a source write.
      let stat;
      try {
        stat = await fs.lstat(current);
      } catch (statError) {
        throwUnlessMissing(statError);
      }
      if (stat?.isSymbolicLink())
        throw new Error('Report output must not use a dangling symbolic link', { cause: error });
      const parent = path.dirname(current);
      if (parent === current) throw error;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};

function throwUnlessMissing(error) {
  if (error.code !== 'ENOENT') throw error;
}

async function containsLinkedSource(rootReal, outputStat) {
  const pending = [rootReal];
  while (pending.length) {
    const directory = pending.pop();
    if (await scanLinkedSourceDirectory(directory, pending, outputStat)) return true;
  }
  return false;
}

async function scanLinkedSourceDirectory(directory, pending, outputStat) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) pending.push(candidate);
    else if (entry.isFile() || entry.isSymbolicLink())
      if (await matchesLinkedSourceFile(candidate, outputStat)) return true;
  }
  return false;
}

async function matchesLinkedSourceFile(candidate, outputStat) {
  let stat;
  try {
    stat = await fs.stat(candidate, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return stat.isFile() && stat.ino && stat.ino === outputStat.ino && stat.dev === outputStat.dev;
}

// A directory always has several links, and none of them is a source file.
const needsLinkedSourceScan = (output) => Boolean(output.stat?.isFile() && output.stat.nlink > 1n && output.stat.ino);

function rejectInputReplacement(output, input) {
  if (sameFile(output, input)) throw new Error('Report output must not replace a configuration or source file');
}

/**
 * Keep generated reports outside the exports and distinct from the selected configuration. `file` is a report file or
 * folder that need not exist yet; links in its path are followed, also a hard link to a source.
 */
export async function assertReportOutput(file = requiredArgument(CALL, 'the path of the report'), options = {}) {
  assertKnownOptions(CALL, options, ['sourceRoots', 'inputFiles']);
  const { sourceRoots = [], inputFiles = [] } = options;
  const output = await fileIdentity(file);
  const canonical = await canonicalOutput(file);
  for (const input of inputFiles.filter(Boolean)) rejectInputReplacement(output, await fileIdentity(input));
  for (const root of sourceRoots.filter(Boolean)) {
    const rootPath = path.resolve(root);
    if (inside(rootPath, output.resolved)) throw new Error('Report output must be outside portal and solution sources');
    let rootReal;
    try {
      rootReal = await fs.realpath(rootPath);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (inside(rootReal, canonical)) throw new Error('Report output must be outside portal and solution sources');
    // Only an existing output with multiple links can be an external hardlink to a source.
    if (!needsLinkedSourceScan(output)) continue;
    if (await containsLinkedSource(rootReal, output.stat))
      throw new Error('Report output must not replace a configuration or source file');
  }
}

/** The refusal of an output that would replace `what`. */
export const wouldReplace = (file, what) =>
  Object.assign(new Error(`The output ${path.resolve(file)} would replace ${what}. Name another file.`), {
    code: 'invalid_argument',
  });

const identities = (files) =>
  Promise.all(
    [files]
      .flat()
      .filter(Boolean)
      .map((file) => fileIdentity(file)),
  );

/**
 * Refuses an output, or one of a list of them, that is a file which the command reads, by any spelling or link, before
 * anything is written. Empty entries of `inputs` are skipped.
 */
export async function assertKeepsInputs(outputs, inputs) {
  const read = await identities(inputs);
  for (const output of await identities(outputs))
    if (read.some((input) => sameFile(output, input)))
      throw wouldReplace(output.resolved, 'a file that this command reads');
}

const realFolder = (folder) =>
  fs.realpath(folder).catch((error) => {
    throwUnlessMissing(error);
    return path.resolve(folder);
  });

/**
 * Refuses each output that lies in a portal or Solution source, or is a hard link to a file there. A source can be the
 * whole checkout: the folder .paqvilo in it holds what the toolkit writes, and no source.
 */
export async function assertKeepsSources(outputs, sourceRoots) {
  const roots = await Promise.all(sourceRoots.filter(Boolean).map(realFolder));
  for (const output of await identities(outputs)) {
    const canonical = await canonicalOutput(output.resolved);
    for (const root of roots) {
      const isInside = inside(root, canonical);
      if (isInside && path.relative(root, canonical).split(path.sep).includes('.paqvilo')) continue;
      if (isInside || (needsLinkedSourceScan(output) && (await containsLinkedSource(root, output.stat))))
        throw wouldReplace(output.resolved, 'or add to the sources that this command reads');
    }
  }
}

/** Refuses a file that a link in its path, or the file itself as a link, puts outside `folder`, which exists. */
export async function assertOutputBelow(folder, file) {
  if (!inside(await fs.realpath(folder), await canonicalOutput(file)))
    throw new Error(`${file} leads through a link out of ${folder}`);
}
