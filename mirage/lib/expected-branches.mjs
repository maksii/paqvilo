// The setting expectedBranch of an environment and of a deployment profile: which branch the source checkouts should be on.
// This module reads the setting alone; lib/source-branches.mjs compares it with the checkouts.

/** The checkout name that stands for every checkout without a line of its own. */
export const OTHER_CHECKOUTS = '*';
/** The option that carries `{ environment, expectedBranch }` of the selected environment to a report about its sources. */
export const ENVIRONMENT_BRANCH = Symbol('expected branch of the selected environment');
/** That option for a resolved catalogue configuration; empty when its environment expects no branch. */
export const environmentBranch = (cfg) =>
  cfg?.expectedBranch === undefined
    ? {}
    : { [ENVIRONMENT_BRANCH]: { environment: cfg.envName, expectedBranch: cfg.expectedBranch } };

const REF_PATTERN = /^(?!-)[^\s~^:?[\\]+$/;

function patternList(value, label, fail) {
  const list = [value].flat();
  if (!list.length || !list.every((item) => typeof item === 'string' && REF_PATTERN.test(item)))
    fail(`${label} must be a branch name such as main or release/*, or a list of them.`);
  return list;
}

const refuse = (message) => {
  throw new Error(message);
};

/**
 * Reads `expectedBranch`: a branch or a list of them for every checkout, or a mapping from the folder name of a checkout to
 * them. The result always is a mapping of lists; one that was read before stays the same.
 */
export function expectedBranches(value, label = 'expectedBranch', fail = refuse) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return { [OTHER_CHECKOUTS]: patternList(value, label, fail) };
  const names = Object.keys(value);
  if (!names.length) fail(`${label} must name at least one checkout.`);
  for (const name of names)
    if (!name.trim() || /[/\\]/.test(name)) fail(`${label} names a checkout by the name of its folder, not ${name}.`);
  return Object.fromEntries(names.map((name) => [name, patternList(value[name], `${label}.${name}`, fail)]));
}

const escaped = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
const matches = (pattern, name) => new RegExp(`^${pattern.split('*').map(escaped).join('.*')}$`).test(name);

/** Whether one of the branch `names` is what one of the `patterns` allows; `*` stands for any text. */
export const isExpectedBranch = (patterns, names) =>
  patterns.some((pattern) => names.some((name) => matches(pattern, name)));

/** `expectedBranch` as one line of a report. */
export const expectedBranchText = (expected) =>
  Object.entries(expected)
    .map(([name, patterns]) => [...(name === OTHER_CHECKOUTS ? [] : [name]), patterns.join(' or ')].join(' '))
    .join(', ');
