# Repository maintenance

For maintainers of the Paqvilo repository. Portal developers start with [getting started](getting-started.md);
contributors use [CONTRIBUTING](../CONTRIBUTING.md), which owns the CI lanes, hooks and `check:pr`.

## Repository settings

`scripts/github-admin.mjs` declares the repository settings (`--help` lists its options). Without arguments it prints
the plan as JSON and contacts nothing; `--apply` applies it with the signed-in GitHub CLI and needs repository admin
permission on the public repository:

```sh
gh auth status
node scripts/github-admin.mjs
node scripts/github-admin.mjs --apply
```

| Area         | Declared settings                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merging      | Squash only (PR title and body), auto-merge allowed, branches deleted on merge                                                                                          |
| `main`       | Strict required checks `CI gate` and `Security gate`, enforced for admins; linear history; resolved conversations; stale reviews dismissed; no force pushes or deletion |
| Release tags | Ruleset "Immutable release tags": `refs/tags/v*` cannot be updated or deleted                                                                                           |
| CodeQL       | Ruleset from `.github/code-scanning-ruleset.json` (error alerts, high/critical security alerts), applied once `main` has a CodeQL analysis                              |
| Actions      | Read-only workflow tokens; only GitHub-owned actions and `SonarSource/sonarqube-scan-action`; full-SHA pins required                                                    |
| Security     | Secret scanning and push protection, Dependabot alerts and security fixes, private vulnerability reporting                                                              |
| Environments | `github-pages` deploys from `main`; `npm` admits `v*` tags; Pages is built by Actions on the homepage domain with HTTPS enforced                                        |
| Metadata     | Description, homepage, topics, Discussions and the `bug`, `enhancement` and `skip-changelog` labels                                                                     |

The Pages custom domain is the `package.json` homepage host (`paqvilo.dev`). Its DNS is outside this repository: the
apex has the GitHub Pages `A`/`AAAA` records and `www` is a `CNAME` to `maksii.github.io`, all DNS-only (an orange-cloud
proxy stops GitHub from issuing the certificate). The domain is verified on the `maksii` account
(`_github-pages-challenge-maksii` TXT record), so no other repository can claim it.

The script updates its named rulesets and leaves others alone. It does not publish packages, commit or post
announcements. Re-run `--apply` after the first Pages deployment (HTTPS certificate) and after the first `main` Security
run (CodeQL ruleset). It saves the resulting settings to ignored `.paqvilo/admin/setup.json`; compare them with GitHub.
The script requires no approving reviews; set review requirements to match the active maintainer team (an author cannot
approve their own PR).

A self-hosted runner needs Git, Node and npm at the pinned versions, HTTPS access to the npm registry, NuGet, the .NET
installer and GitHub archives, free loopback port 80 (the ServiceClient gate), and on Linux passwordless `sudo` or
Chromium's system libraries (`sudo node node_modules/playwright-core/cli.js install-deps chromium`). CI turns off Git
auto-maintenance for the runner account and reinstalls dependencies on every run.

## Security alerts

Every PR, including a documentation-only change, must report all three CodeQL configurations used by `main`
(`actions`, `csharp`, `javascript-typescript`). Check each configuration before merging. A missing comparison can
block the PR even when `Security gate` passes.

The `javascript-typescript` analysis covers the code the package ships (`files` in `package.json`) and the repository's
own automation (`scripts/`, `.github/`, `docker/`, `site/`). Test code is excluded, because query time grows with the
square of the analysed code volume and test code is more than half of it.
[`.github/codeql/javascript.yml`](https://github.com/maksii/paqvilo/blob/main/.github/codeql/javascript.yml) lists the
excluded test folders and `*.test.*` files for the local scan (`scripts/codeql.mjs`); the two configuration files of the
Security workflow repeat the list, and a test fails when they differ. An entry is test code or a path the package does
not ship: `test/codeql-config.test.mjs` fails when an entry covers shipped code that is not test code, and when a test
folder or `*.test.*` file is not covered. CodeQL reports nothing for an excluded path: it raises no alert there and does
not see a flow that passes through test code. The `actions` and `csharp` analyses have no configuration file and cover
the whole repository.

The Security workflow runs the JavaScript queries in two jobs, each with its own database, because one job with the
whole suite is bound by the memory of a hosted runner.
[`.github/codeql/javascript-listed.yml`](https://github.com/maksii/paqvilo/blob/main/.github/codeql/javascript-listed.yml)
names the queries of `CodeQL JavaScript (listed queries)`;
[`.github/codeql/javascript-remaining.yml`](https://github.com/maksii/paqvilo/blob/main/.github/codeql/javascript-remaining.yml)
excludes the same list, so `CodeQL JavaScript (remaining queries)` runs every other query of the suite, including one
that an update of the query pack adds. Keep the two lists equal; to move a query between the jobs, change both. Neither
job uploads to code scanning. `CodeQL (javascript-typescript)` checks that each job ran its side of the list, merges the
two results into the one run a single analysis writes (`.github/scripts/codeql-merge-sarif.mjs`) and uploads it under
the category `/language:javascript-typescript`, so code scanning has the same three configurations. When either job
fails, nothing is uploaded for JavaScript and the gate fails. `test/codeql-query-split.test.mjs` resolves both
configurations with the CodeQL CLI of the local scan, where it is installed, and fails unless the two jobs together run
exactly the queries of the local scan, each once. The CodeQL database of the JavaScript analysis is not uploaded to
GitHub.

The gate requires successful change classification and CodeQL jobs: both JavaScript query jobs and the job of each
language. For PRs that change dependencies it also requires dependency review, which fails on moderate or higher
advisories. The gate reads the alert API with a read-only token, without checking out PR sources. It fails if that read
fails or if the analyzed ref has an open CodeQL alert. Inspect findings as well as job conclusions.

Triage decisions are recorded in
[`.github/security/codeql-triage.json`](https://github.com/maksii/paqvilo/blob/main/.github/security/codeql-triage.json)
and in the GitHub alert disposition. Before dismissing an exact false positive, verify the current source, sink, caller
authority, destination constraints and relevant regressions, and record that constraint, a focused regression where
applicable, and validation on the affected revision. Do not dismiss an alert because code runs locally or appears in a
test. Formatting can change fingerprints and reopen an earlier finding: a historical rule/path match is a review aid,
not permission to dismiss automatically. Do not disable a query, exclude code that is not test code or reuse an old
decision without checking current behaviour. Entries for test paths in the triage record describe analyses that
included test code. The `security-extended` suite includes review queries for intentional flows (pinned archive
downloads, deterministic identifiers, owned loopback protocols); preserve compatibility behaviour when a diagnostic is
not a security sanitizer.

Vulnerability reports go through [private reporting](https://github.com/maksii/paqvilo/blob/main/SECURITY.md).

## Packages

The [Release workflow](https://github.com/maksii/paqvilo/blob/main/.github/workflows/release.yml) resolves an immutable
tag and publishes a package smoke tested on that commit. Stable and prerelease tags require successful `CI gate`,
`Security gate` and applicable Sonar checks from the exact commit's `main` push. Release reuses that CI run's tested
archive when available. If the archive is absent or expired, release runs package validation and smoke on the same
commit. Preview tags run the full CI gate with their stamped package version.

| Tag                                     | Condition                                                      | npm dist-tag             | GitHub release |
| --------------------------------------- | -------------------------------------------------------------- | ------------------------ | -------------- |
| `v<version>`                            | Equals `package.json` version; commit is an ancestor of `main` | `latest`                 | yes            |
| `v<version>-<pre>` (not `-preview.`)    | Same                                                           | `next`                   | prerelease     |
| `v<base>-preview.<token>.<time>.g<sha>` | Created by [the preview helper](branch-packages.md)            | `preview-<branch-token>` | no             |

Wait for the exact `main` commit's checks before pushing a stable or prerelease tag. The preview helper dispatches its run. A
manual run takes an existing tag as both ref and input (`gh workflow run release.yml --ref <tag> -f tag=<tag>`; the
plan step refuses a ref that differs from the input) and defaults to `npm publish --dry-run`. A
version already on npm is skipped. Publishing uses npm provenance through the trusted publisher configured for
`maksii/paqvilo`, workflow `release.yml` and environment `npm`; keep these in step when changing the workflow identity.
A dry run does not prove permission to write to the registry.

After npm, the same run publishes the [Docker image](docker.md) `ghcr.io/maksii/paqvilo` with matching tags through
the [Docker image workflow](https://github.com/maksii/paqvilo/blob/main/.github/workflows/docker.yml), using the
workflow token's `packages: write`. The first push creates the GHCR package as private and linked to this repository:
make it public once in the package settings so consumers can pull it anonymously. Branch and preview images
accumulate; delete old `branch-…`, `sha-…` and `preview-…` versions in the package settings.

Before publishing, inspect CI and security findings, install the packed package into a separate project, and check the
[release notes](release-notes.md). Afterwards, verify the exact npm version and dist-tag, then run the
[preview cleanup](branch-packages.md#preview-retention).

## Website

`npm run site:build` builds the static site and checks local paths and fragments against the case-sensitive output.
For site changes, the Pages workflow runs the site and guide tests on PRs to `main`. Release-branch PRs run them
in CI's static checks unless the Lense unit suite already includes them. Only a build from `main` deploys through
the `github-pages` environment. When updating the guide, check the visible release labels, search metadata and
example commands together. Test keyboard and touch navigation on narrow and desktop layouts, including direct links to panel
explanations. Discussion categories and npm access settings are maintained in their own UIs.
