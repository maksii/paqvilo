// Tags and labels of the published Docker image (.github/workflows/docker.yml, docs/docker.md).
import { isEntryPoint } from '../lense/entry-point.mjs';
import fs from 'node:fs';

export const VARIANTS = {
  browser: { suffix: '', platforms: ['linux/amd64', 'linux/arm64'] },
  slim: { suffix: '-slim', platforms: ['linux/amd64', 'linux/arm64'] },
  // Microsoft publishes Edge for Linux on amd64 only.
  msedge: { suffix: '-msedge', platforms: ['linux/amd64'] },
};
const TAG = /^\w[\w.-]{0,127}$/;

/** The text without leading and trailing "-" and "." (a loop, not a backtracking pattern). */
function trimSeparators(text) {
  let start = 0;
  let end = text.length;
  while (start < end && '-.'.includes(text[start])) start++;
  while (end > start && '-.'.includes(text[end - 1])) end--;
  return text.slice(start, end);
}

/** A branch name as a tag fragment: lower case, Docker's tag characters only, at most 80 characters. */
export function branchSlug(branch) {
  const slug = trimSeparators(
    trimSeparators(
      String(branch ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-'),
    ).slice(0, 80),
  );
  if (!slug) throw new Error('A branch name is required for a branch image.');
  return slug;
}

/**
 * The tags of one variant. A release follows its npm dist-tag: a stable version also moves the minor line and
 * `latest`, a prerelease moves `next`, a preview moves its branch's `preview-…` tag. A branch build is
 * `branch-<slug>` and `sha-<12 hex>`. Variants append their suffix; `latest` of a variant is the variant's name.
 */
export function imageTags({ variant = 'browser', version, distTag, branch, sha }) {
  const { suffix } = VARIANTS[variant] ?? {};
  if (suffix === undefined) throw new Error(`Unknown variant ${variant}; use ${Object.keys(VARIANTS).join(', ')}.`);
  let tags;
  if (version) {
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Invalid release version ${version}.`);
    if (distTag === 'latest') {
      if (version.includes('-')) throw new Error('A prerelease cannot be published as latest.');
      tags = [version, version.split('.').slice(0, 2).join('.'), 'latest'];
    } else if (distTag === 'next' || /^preview-[a-z0-9-]+$/.test(distTag ?? '')) tags = [version, distTag];
    else throw new Error(`Unknown npm dist-tag ${distTag}.`);
  } else {
    if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('A branch image needs the full commit SHA.');
    tags = [`branch-${branchSlug(branch)}`, `sha-${sha.slice(0, 12)}`];
  }
  return tags.map((tag) => {
    const full = tag === 'latest' && suffix ? variant : `${tag}${suffix}`;
    if (!TAG.test(full)) throw new Error(`Invalid image tag ${full}.`);
    return full;
  });
}

/** The OCI labels a published image adds to the Dockerfile's own. */
export function imageLabels({ version, sha, created }) {
  return {
    'org.opencontainers.image.version': version,
    'org.opencontainers.image.revision': sha,
    'org.opencontainers.image.created': created,
  };
}

const usage = `Usage: node scripts/docker-image.mjs tags
Writes the tags, platforms and labels of one image variant to GITHUB_OUTPUT (and prints them), from the environment:
  VARIANT        browser, slim or msedge
  VERSION        a release version; with DIST_TAG (latest, next or preview-…) tags follow the npm release
  BRANCH, SHA    without VERSION: a branch image tagged branch-<slug> and sha-<12 hex>
  PACKAGE_VERSION, CREATED   label values (package.json's version and now by default)`;

if (isEntryPoint(import.meta.url)) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (command === '--help' || command === '-h') console.log(usage);
    else if (command !== 'tags' || rest.length)
      throw new Error(`Unknown command or option ${[command, rest[0]].filter(Boolean).join(' ')}; see --help.`);
    else {
      const env = process.env;
      const variant = env.VARIANT || 'browser';
      const tags = imageTags({
        variant,
        version: env.VERSION,
        distTag: env.DIST_TAG,
        branch: env.BRANCH,
        sha: env.SHA,
      });
      const version = env.VERSION || env.PACKAGE_VERSION || JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
      const labels = imageLabels({ version, sha: env.SHA ?? '', created: env.CREATED || new Date().toISOString() });
      const output = [
        `tags=${tags.join(' ')}`,
        `platforms=${VARIANTS[variant].platforms.join(',')}`,
        `labels=${Object.entries(labels)
          .map(([key, value]) => `${key}=${value}`)
          .join(' ')}`,
      ].join('\n');
      console.log(output);
      if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `${output}\n`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
