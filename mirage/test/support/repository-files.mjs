/**
 * The files that make `dir` a Git repository in a fixture written from a map of files: the entries Git asks of a `.git`
 * folder before it takes it for one (a HEAD that names a branch, objects and refs). A `.git` folder without them is no
 * repository: Git looks above it, and so does the Solution discovery.
 */
export const repositoryFiles = (dir) => ({
  [`${dir}/.git/HEAD`]: 'ref: refs/heads/main\n',
  [`${dir}/.git/objects/.keep`]: '',
  [`${dir}/.git/refs/.keep`]: '',
});
