// Compares the source checkouts of a site with the branches that its environment and its deployment profile expect. Git is
// only read: nothing is fetched, switched or pulled.
import path from 'node:path';
import { gitHead, refsAtHead, repositoryFolder } from '../../lense/git.mjs';
import { expectedBranchesOf } from './deployment-profiles.mjs';
import { ENVIRONMENT_BRANCH, expectedBranches, isExpectedBranch, OTHER_CHECKOUTS } from './expected-branches.mjs';

/** The folders of plug-in projects that a resolved configuration reads. */
export const pluginSourceFolders = ({ pluginAssemblySources: sources, selectedPluginRoot }) => [
  ...[sources?.folders ?? sources ?? []].flat(),
  ...(selectedPluginRoot ? [selectedPluginRoot] : []),
];

/** Include a checkout used only for deployment files when named explicitly. A general branch rule for the portal and
 * Solutions should not constrain the project repository just because it holds a settings file. */
export function deploymentSourceFolders(deploymentProfiles, profiles, expectations) {
  const names = new Set(expectations.flatMap(({ expected }) => Object.keys(expected)));
  names.delete(OTHER_CHECKOUTS);
  if (!names.size) return [];
  const folders = new Set();
  for (const id of profiles) {
    const sources = deploymentProfiles?.profiles?.[id];
    for (const file of Object.values(sources ?? {}).flat()) {
      if (typeof file === 'string') folders.add(path.dirname(file));
    }
  }
  return checkoutsOf(folders)
    .filter(({ name, isCheckout }) => isCheckout && names.has(name))
    .map(({ folder }) => folder);
}

/**
 * What an environment and the deployment `profiles` that a run combines with the sources expect: `[{ owner, expected }]`,
 * empty when none of them says it.
 */
export function branchExpectations({ environment, expectedBranch, deploymentProfiles, profiles = [] }) {
  const ofProfiles = [...new Set(profiles)]
    .filter((profile) => profile != null)
    .map((profile) => ({
      owner: `deployment profile ${profile}`,
      expected: expectedBranchesOf(deploymentProfiles, profile),
    }));
  return [
    ...(expectedBranch === undefined
      ? []
      : [{ owner: `environment ${environment}`, expected: expectedBranches(expectedBranch) }]),
    ...ofProfiles.filter(({ expected }) => expected),
  ];
}

/** The checkouts that hold the `folders`: their folder, or the source folder itself where it is in no repository. */
function checkoutsOf(folders) {
  const found = new Map();
  for (const folder of folders) {
    const root = repositoryFolder(folder);
    // A source that does not exist is the finding of another check.
    if (root !== undefined) found.set(root ?? path.resolve(folder), root !== null);
  }
  return [...found].map(([folder, isCheckout]) => ({ name: path.basename(folder), folder, isCheckout }));
}

/** The names of what is checked out: the branch, or for a commit every local or remote branch and tag that points at it. */
async function checkedOut({ folder, isCheckout }) {
  if (!isCheckout) return { branch: null, names: [], text: 'is in no Git repository' };
  const head = await gitHead(folder, true);
  if (!head) return { branch: null, names: [], text: 'has no commit yet' };
  if (head.branch) return { branch: head.branch, names: [head.branch], text: `is on branch ${head.branch}` };
  const text = `is on no branch (commit ${head.commit.slice(0, 12)})`;
  return { branch: null, commit: head.commit, names: await refsAtHead(folder), text };
}

const mismatch = (resource, message, file) => ({
  code: 'SOURCE_BRANCH_MISMATCH',
  severity: 'warning',
  resource,
  ...(file ? { file } : {}),
  message,
});

/** One checkout against everything that expects a branch of it; null when nothing does. */
function comparedCheckout({ name, folder, state }, expectations) {
  const expected = expectations
    .map(({ owner, expected: patterns }) => ({ by: owner, branches: patterns[name] ?? patterns[OTHER_CHECKOUTS] }))
    .filter(({ branches }) => branches)
    .map((item) => ({ ...item, matches: isExpectedBranch(item.branches, state.names) }));
  const { branch, commit, text } = state;
  return expected.length ? { name, folder, branch, ...(commit ? { commit } : {}), expected, text } : null;
}

/**
 * Compares the checkouts of the source `folders` with the `expectations` (branchExpectations): `{ checkouts, findings }`, or
 * null without any. `allSources` says that `folders` are all sources of the site, so that a name without a checkout is a
 * finding too.
 */
export async function checkSourceBranches(folders, expectations, { allSources = false } = {}) {
  if (!expectations.length) return null;
  const found = checkoutsOf(folders);
  const states = await Promise.all(found.map(checkedOut));
  const compared = found
    .map((checkout, index) => comparedCheckout({ ...checkout, state: states[index] }, expectations))
    .filter(Boolean);
  const mismatches = compared
    .map((checkout) => ({ ...checkout, unmet: checkout.expected.filter(({ matches }) => !matches) }))
    .filter(({ unmet }) => unmet.length)
    .map(({ name, folder, text, unmet }) => {
      const expected = unmet.map(({ by, branches }) => `${by} expects ${branches.join(' or ')}`).join(', and ');
      return mismatch(name, `Source checkout ${name} (${folder}) ${text}; ${expected}.`, folder);
    });
  const unknown = expectations.flatMap(({ owner, expected }) =>
    Object.keys(expected)
      .filter((name) => name !== OTHER_CHECKOUTS && !found.some((checkout) => checkout.name === name))
      .map((name) =>
        mismatch(name, `The expectedBranch of ${owner} names ${name}, which is no source checkout of this site.`),
      ),
  );
  return {
    checkouts: compared.map(({ text: _text, ...checkout }) => checkout),
    findings: [...mismatches, ...(allSources ? unknown : [])],
  };
}

/**
 * The findings of inspect and preflight about the checkouts of one portal or runtime: `options` as a start takes them, with
 * the deployment `profile` that applies.
 */
export async function sourceBranchFindings(options, profile) {
  const { sourceDir, solutionRoots, deploymentProfiles } = options;
  const expectations = branchExpectations({
    ...options[ENVIRONMENT_BRANCH],
    deploymentProfiles,
    profiles: [profile],
  });
  const folders = [
    ...(sourceDir ? [sourceDir] : []),
    ...(solutionRoots ?? []),
    ...pluginSourceFolders(options),
    ...deploymentSourceFolders(deploymentProfiles, [profile], expectations),
  ];
  return (await checkSourceBranches(folders, expectations))?.findings ?? [];
}
