# Contributing to Paqvilo

Reproducible bug reports, documentation fixes and reusable platform fixes are welcome. For portal development with
Paqvilo, use the [getting started guide](docs/getting-started.md); this guide covers work on the toolkit checkout. AI
agents also follow [AGENTS.md](AGENTS.md).

## Set up

| Tool          | Version                                                          | Pinned in                                                |
| ------------- | ---------------------------------------------------------------- | -------------------------------------------------------- |
| Node.js       | 26.15.1                                                          | `.node-version`, `package.json`                          |
| npm           | 12.2.3                                                           | `packageManager`                                         |
| .NET SDK      | 11.0.100, or a later 11.0.1xx patch (`rollForward: latestPatch`) | `global.json`                                            |
| Python        | 3.15 (Mirage TLS tests and the Python SDK gate)                  | `mirage/test-sdk/python-dataverse/requirements.lock.txt` |
| Also required | Git, OpenSSL (bundled with Git for Windows), Edge on Windows     |                                                          |

Check `node --version` and `npm --version` before cloning. The Node.js installer can bundle an older npm. If so,
run `npm install --global npm@12.2.3 --ignore-scripts --no-audit --no-fund` outside the checkout, then verify
`npm --version` again. The repository checks both versions before any npm script runs.

```sh
git clone https://github.com/maksii/paqvilo.git
cd paqvilo
npm run setup:repo
```

On Windows, use a short checkout path such as `D:\src\paqvilo` if Git reports `Filename too long` for the
example portal. A failed checkout can leave tracked files missing.

`setup:repo` runs `npm run ci:prepare -- --quality` to install the toolkit, Mirage, the three npm SDK clients and the
examples. The project example links to this checkout without a lockfile. Use `npm run ci:sdk:prepare` for the
Python and .NET fixtures. Setup also primes the offline package-smoke cache (`npm run cache:package`) and
configures or verifies the tracked Git hooks (`npm run hooks:install`). `npm run setup` runs only
the dependency bootstrap that the published package also uses. In PowerShell, call `npm.cmd` when passing script
arguments after `--`.

Mirage unit lanes fail when Python or OpenSSL is missing. On Linux, CI installs matching Chromium with
`node node_modules/playwright-core/cli.js install --with-deps chromium`.
The macOS WebKit and Firefox rendering lanes run the Chromium loopback cases for Lense's panel, X-ray and setup UI:
install the browsers with `node node_modules/playwright-core/cli.js install webkit firefox`, then run
`npm run test:lense:webkit` or `npm run test:lense:firefox`. `npm run probe:lense:bidi` and
`npm run probe:lense:firefox-transport` probe the installed Firefox and Safari over WebDriver BiDi; Safari needs
**Allow remote automation and external agents** in its Developer settings, and `LENSE_FIREFOX_BINARY` selects another
Firefox binary.

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `<type>[(scope)][!]: <description>`, for
  example `fix(lense): preserve language identity` or `feat(mirage)!: change session contract`. Separate a body or
  footer from the subject with a blank line; mark breaking changes with `!` or a `BREAKING CHANGE:` footer.
- PRs are squash-merged with the PR title as the commit subject, so the title follows the same convention
  (`PR_TITLE="<title>" npm run check:contribution`).
- Never bypass hooks with `--no-verify`; a push that skipped them reaches CI unvalidated.
- Every test you add or change declares its kind: see [test kinds](docs/test-kinds.md).
- A runtime change needs relevant regressions and a passing `npm run validate`. Tests use invented schemas and
  identities; browser tests use synthetic loopback fixtures, never a live portal.
- For documentation-only changes, the hooks below suffice. Check that examples still match the CLI.
  `npm run release:check` checks section links from guides and GitHub Pages against Markdown headings in your
  checkout offline.
- For a bug report, include the toolkit version, export format, command, expected behaviour and redacted diagnostics. A
  minimal invented fixture is more useful than a private portal export. Report a vulnerability privately as
  the [security policy](https://github.com/maksii/paqvilo/blob/main/SECURITY.md)
  describes, not in a public issue.

## Checks

| Command                                     | Runs                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `npm run format`                            | Prettier, writing each changed file atomically (temporary files under `.paqvilo/format/`)           |
| `npm run format:check`                      | Prettier check of the formatted roots; passing files are kept by content under `.paqvilo/prettier/` |
| `npm run quality`                           | `format:check`, `lint` (ESLint, no warnings), `check:workflows`, `review:code`                      |
| `npm run check`                             | Syntax check of every first-party module, then `check:boundary` (`scripts/project-boundary.mjs`)    |
| `npm run check:workflows`                   | actionlint 1.7.12 and ShellCheck 0.12.0 over the workflows and Git hooks                            |
| `npm run review:code`                       | Generated watcher drift, then dead-code and duplication review ([code review](docs/code-review.md)) |
| `npm run check:sonar-rules -- --base <rev>` | Local SonarQube rule approximation on changed files; dropped promises in changed test files         |
| `npm run check:test-tags -- <files>`        | Test-kind tags ([test kinds](docs/test-kinds.md))                                                   |
| `npm run release:check`                     | Lockfile sync, package allowlist, documentation links and editor tasks                              |
| `npm run audit:dependencies`                | `npm audit` for each project in `scripts/audit-dependencies.mjs`                                    |
| `npm test`, `npm run test:browser`          | Lense unit and browser suites; Mirage has its own under `mirage/`                                   |
| `npm run ci:verify`                         | Lanes selected from the diff against `origin/main` (`--base <ref>` to change it)                    |
| `npm run validate`                          | `ci:verify --full` runs all local lanes fresh for this platform                                     |
| `npm run check:pr -- --pr <n>`              | GitHub's effective merge state of a pushed PR                                                       |

`check:workflows` downloads its pinned tools for Windows x64, Linux x64/arm64 and macOS x64/arm64 from the GitHub
releases API (other platforms stop with a message); `node scripts/check-workflows.mjs --provision` only downloads and
verifies them. When `GITHUB_TOKEN` or `GH_TOKEN` is set, it is sent to `api.github.com` only, and a request refused with
401 is repeated once without it.

The Mirage unit suite (`npm test` in `mirage/`, its lanes and their shards) runs through `scripts/test-groups.mjs`.
`node --test` still starts, limits and times every test process, but test files that can share a process run in groups:
one process loads the modules once and runs up to 16 files (60 recorded seconds) one after another, each as a suite
named after its file, with the environment, the working directory, `node:test` mocks and the globals put back between
files. A file keeps a process of its own when `scripts/test-groups.json` lists it with a reason, or when it or a test
helper it imports reads `process.argv[1]`, adds a process listener while it loads or looks at the modules or handles of
its process, when it registers `node:test` hooks from a helper, or when it awaits a test at its top level. A test file
whose assertions depend on what its process has loaded or done before says so in a line of its own,
`// @test-process own: <reason>`: the line makes the file run alone, in a helper it does so for every file that imports
the helper, and a file that the list names by its path carries it too (a pattern of the list covers its files without
the line). From `mirage/`,
`node ../scripts/test-groups.mjs --plan "test/*.test.mjs"` prints the groups and the reason of every file that runs
alone.

A file that fails in a group, or that its group process did not finish, runs again in a process of its own and the
output says whether it also fails alone; the lane has failed either way, unless the group process ended early with exit
code 0 and the files pass alone. In both runs a child or a worker that a test file starts is started as under
`node --test <file>`: the runner adds nothing to its exec arguments or its environment. A test file that changes a
global and does not restore it is a defect of that file: the runner compares every own property of `globalThis` (names
and symbols, values and descriptors, and the value an accessor such as `localStorage` keeps for what was assigned to it)
and `Date.now` before and after each file, puts back what the file removed or replaced, removes what it added, and fails
the file under its own name with what it left, as it does for a `process.exitCode` left set. What a module registers for
its process stays, as the module does: a registered symbol (`Symbol.for`) that is there when the file has loaded, and a
name or a registered symbol (written `Symbol.for(<key>)`) that `moduleGlobals` in `scripts/test-groups.json` lists with
the module, whenever the module registers it. A file that replaces one of these fails like a file that replaces any
other global, and so does a file whose tests leave a registered symbol that is not listed. Two things the runner cannot
tell from a module's registration, so a test file removes them itself: a listed global that a test sets before the
module has registered it, and a registered symbol that the top level of a test file sets. A file that is still loading
after `--test-timeout` (a top-level await that does not settle) fails under its name and ends its group; the files after
it run alone. An error that arrives outside the tests is reported under the file its stack names, else under the file
that started the code it arrived in, else with the names of the files that ran until then. A process of either run that
still runs `--test-timeout` after its last test ended is ended, and the output names its files.

`node --test <file>` runs any file alone, as the changed-test repeats of local validation do, and a run with
`--test-name-pattern`, `--test-skip-pattern` or `--test-only` has no groups. `PAQ_TEST_GROUPS=off` in the
environment runs every file of a lane in a process of its own; the Linux unit lanes of a CI push run set it, so each
file also passes when it starts a process. The Lense unit suite and the browser suites run one process per file.

## Git hooks

**Linked worktrees.** Git normally shares repository configuration across worktrees. The relative path `.githooks`
uses each checkout's wrappers. If setup finds an absolute path to this or the primary checkout's `.githooks`, it
compares the three wrappers with this checkout's copies and checks the applicable POSIX execute bits where available.
It leaves the setting alone. Filesystem ACLs and mount restrictions can still prevent Git from executing the hooks.
For a mismatch, run `git config --show-origin --get-all core.hooksPath` and compare the wrappers. If you manage the
shared setting and want per-checkout wrappers, coordinate with other worktrees before running
`git config --local core.hooksPath .githooks`. Keep any custom hooks and integrate the tracked checks with them.

| Hook         | Runs                                                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pre-commit` | In a snapshot of the index: `check-test-tags --staged`, then `quality`, `release:check` and `site:build` as the staged paths require. Unstaged edits cannot make staged code pass. |
| `commit-msg` | `scripts/conventional-commit.mjs`                                                                                                                                                  |
| `pre-push`   | Scoped `ci:verify` for branch pushes and `release:check` for a matching release tag. Requires a clean index and worktree at the pushed commit.                                     |

## Local validation

**Single-branch clones.** The hook normally compares against `origin/main`. Even full local runs need a common
ancestor for test kinds and Sonar rules. If the remote has `main`, fetch the tracking ref explicitly. A plain
`git fetch origin main` may update only `FETCH_HEAD` in these clones.

```sh
git fetch origin refs/heads/main:refs/remotes/origin/main
git merge-base origin/main HEAD
```

If a shallow clone still has no common ancestor, deepen the history of both branches before retrying.

**Feature PRs into a release branch.** Set GitHub CLI's PR base once per topic branch. For example, on a branch
created from `1.0.1`, run these commands before the first push. Replace `my-topic` with your current branch name.

```sh
git fetch origin refs/heads/1.0.1:refs/remotes/origin/1.0.1
git config --local branch.my-topic.gh-merge-base 1.0.1
```

This also sets the default base for `gh pr create`. Update the setting if you retarget the PR. A single push of the
current topic to the same branch name compares the entire PR with the merge base of `origin/1.0.1`. The hook prints
the selected commit. The target must match the package version and have a unique merge base different from HEAD.
Otherwise the usual `origin/main` comparison applies. Pushing the release line itself still checks it against main.
For explicit local verification use `npm run ci:verify -- --base origin/1.0.1`. A push already runs its own scoped
checks, so a separate verification command is optional for tooling changes.

On a fork, the hook compares against local `origin` tracking refs. Confirm that they represent the target before
configuring a release base. If the target is on a separate `upstream` remote, fetch that branch and use
`npm run ci:verify -- --base upstream/1.0.1` for the explicit comparison. The hook does not fetch or update your fork.
If your fork lacks the comparison branches, you can clone the upstream repository as `origin` and push the topic
to your fork as a separate remote. Manual verification leaves the hook's base selection unchanged.

`ci:verify` selects suites with the same classifier as GitHub (`.github/scripts/change-scope.mjs`). Shared configuration,
runtime dependencies, build and unknown paths select every suite. Isolated Lense overlay changes select Lense and
standalone Dataverse SDK fixture changes select Mirage and the SDK gates. When Git shows that only the root package
version changed consistently across the manifest and both lockfiles, the package boundary check verifies the result.
For changes confined to Git hooks, CI or release policy and their contract tests, the push hook runs the policy tests
and static checks locally. Hosted CI exercises the affected application lanes.
`--full` prepares the fixtures for your platform, runs all local suites, checks dependencies and registry signatures,
smoke-tests the package and builds the site. Hosted CI runs `ci.mjs verify --suite <suite> --unit|--browser`
per job. The macOS rendering jobs run separately. See `node scripts/ci.mjs --help` for the local options.

**Parallelism.** Local validation prepares once, then runs its independent steps (each lane, each quality script,
`check`, `release:check`, package smoke, site build) concurrently, each to its end, so one pass reports every failure.
The dependency audits of a dependency change are one of these steps. By default one step runs per four CPUs and per
4 GiB of memory. Set `git config paqvilo.ci.jobs <n>` or
`PAQ_CI_JOBS=<n>`; `1` streams serial output. Parallel steps log to `.paqvilo/ci/runs/<run>/logs/<step>.log`, and a
failed step's log tail is printed. Hosted CI runs one step at a time.

Preparation installs the locked dependencies of the toolkit, Mirage, the SDK clients and the examples with `npm ci`.
A local run starts the installs that do not read one another's folder side by side, and leaves an install out when
its `node_modules` holds exactly the files and links the last install wrote, for the same manifest, lockfile, npm
flags and configuration, Node.js and platform (`.paqvilo/ci/installs/` keeps a digest of the installed tree per
project). An empty folder a tool left there is removed; any other difference installs again. Hosted jobs install each
project in turn.

With at least four parallel steps, a full local run splits each long lane (the Lense and Mirage unit suites and each
browser channel of their browser suites) into the `local` shards of `SHARDS` in `.github/scripts/change-scope.mjs`.
The shards share the existing worker limit and together run every file once; the last Mirage unit shard also runs
the toolkit client and write-volume checks. A parallel run queues its steps longest first, by the time each took
when it last passed in this checkout (`.paqvilo/ci/runs/step-times.json`); without a record it uses the listed
order. Scoped runs keep each suite together so both changed-test repetitions follow the complete suite. Custom npm
lifecycle hooks, a nonstandard test command and oversized Windows commands keep the whole-suite path.

The commit hook selects scripts from staged paths and release metadata. Each push checks suite dependencies
against the current checkout. Only tests comparing several changes against a fixed checkout share a dependency
index. The commit hook runs up to two independent quality checks together. One job, custom quality commands or
additional npm lifecycle hooks keep the serial chain. When the staged tree is the one a `--full` run passed (see
Receipts), the worktree equals the index, nothing is untracked and the toolchain, dependencies and fixtures are still
those of that run, the hook does not run `quality`, `release:check` and `site:build` again. It still checks the staged
test kinds, and the receipt stays for the push.

Local Lense and Mirage browser lanes run two test files at once. With at least four CPUs and 8 GiB of free
memory per lane they can run two fixture processes per file. An inherited `PAQ_TEST_PROCESS_SLOTS` limit still
caps them. Hosted Mirage browser shards use the same calculation for their two concurrent files, including the
Sonar coverage jobs. An explicit fixture budget takes precedence in a standalone shard.

**Receipts.** A successful run writes a receipt for the source tree, toolchain and platform. A later scoped pre-push of
the same clean tree can reuse it. A scoped receipt also matches the comparison commit, suites, repeat count and
tests selected for repeats. An explicit scoped run with local CodeQL covers the equivalent push. A push alone
cannot qualify an explicit CodeQL run. Reusing a full pass for a different range reruns test kinds and applicable
Sonar rules. A scoped run after a full pass also runs outstanding changed-test repeats. A Lense unit pass can cover
the policy tests when the unit command includes every policy file. Single lanes and hosted runs never write local
receipts. Dependency changes refresh audits and signatures before reuse. `--full` always runs fresh, and
starting any validation revokes the previous receipt, so a failed rerun never leaves a qualifying pass. A `--full` run
can qualify a fully staged tree before you split it into commits. Worktree files must match the index and no non-ignored
file may be untracked. The final clean `HEAD` tree must then match the receipt. The push rechecks committed test kinds
after a staged run. It can reuse the local Sonar result when the merge base also matches, because Sonar reads
the worktree. Outstanding range checks and test repetitions share the same worker limit. A local pass qualifies
that tree on that platform only. Confirm hosted checks on the final pushed commit separately.

A receipt proves that the tree was the same before the lanes started and after they ended, and that no tracked file
was written in between: the run compares the modification time and size of every tracked file, so a file that was
edited and put back byte for byte fails the run like a changed one, and the message names it. It does not see an
untracked file that was added and removed again, or a file put back with its earlier modification time.

**Workspace lease.** Validation and dependency preparation hold an exclusive lease (`.paqvilo/ci/workspace.lock`); a
second independent run in the same checkout fails before changing dependencies. A lease left by a killed run is taken
over once neither its owner nor any of its worker processes runs; while a worker still runs it is refused, so stop those
processes before deleting the lock by hand. A new run also ends lane process trees that an earlier run of the checkout
left running and names each one. CI state must be physical directories inside the checkout. Do not edit tracked files
while a run validates: a changed tree fails the run, and so does a tracked file that was written and has its earlier
content again. A run that is interrupted, terminated or loses its terminal (SIGINT, SIGTERM, SIGHUP; on Windows also
Ctrl+Break) ends its lanes and releases the lease before it exits. Windows ends a process a few seconds after its
console closed; a lane that still runs then is ended by the next run.

When a checkout is busy, use `git worktree list` to locate it and check the reported PID. Wait for the owner and
workers to exit, then retry. A separate linked checkout with its own dependencies can validate independently.
If the record is incomplete, inspect the processes first and retain the lock until you can rule out live workers.
For missing local CodeQL tools, verify `gh auth status` and access to the repository's code-scanning alerts.
The normal scoped push uses hosted Security and does not need a local CodeQL installation.

**Work folders.** The package smoke and the cache primer work in `.paqvilo/distribution/smoke-*` and `cache-*`
folders and remove them when they end, also after a failure or an interruption; `PAQVILO_KEEP_WORK=1` keeps a folder
until you delete it. A killed run cannot remove its folder: the next run of the same script removes it once the
process recorded in its `owner.json` (PID and start time) has ended, and leaves the folder of a run that still
works. A folder without a record stays while any other process runs that script. A run that holds the workspace
lease keeps the five most recent `.paqvilo/ci/runs/<run>/` folders with their step logs and removes older ones; the
receipt and the step times stay. Links inside these folders are removed as links.

**What local validation adds to the hosted lanes:**

- **CodeQL.** Scoped pre-push runs leave the scan to the hosted Security workflow. Explicit local source validation
  and `--full` run the same `security-extended` analysis for every language through `scripts/codeql.mjs`, using the
  bundle pinned by the workflow's `codeql-action`, downloaded once (digest-verified) into the main checkout's
  `.paqvilo/tools/`. As in the workflow, the JavaScript analysis follows `.github/codeql/javascript.yml` of the
  validated tree: it covers the code the package ships and the repository's own automation, and leaves out test code
  ([security alerts](docs/repository-admin.md#security-alerts)). The local scan runs the JavaScript queries in one
  analysis; the workflow runs the same queries in two jobs. It needs the GitHub CLI signed in. Results are
  matched by fingerprint against alerts dismissed on `main` and open PRs; any other result fails, as `Security gate`
  would. A scan works in `.paqvilo/ci/codeql-runs/<run>/` and leaves that folder for inspection: `report.json`, the
  SARIF files, the databases with their logs and the exported source. One such folder stays: the next scan of the
  checkout first removes the folders of the scans that have ended, never that of a scan that still runs. An
  analysis runs in a fresh database. The
  JavaScript and Actions analyses do not run when an earlier complete local analysis with the pinned bundle had the
  same inputs: the exported files that language can read (every file except Markdown; for JavaScript also without
  the paths its configuration ignores), the configuration, the bundle, the query suite, the analysis options and the
  platform. The scan then reuses the SARIF kept under `.paqvilo/ci/codeql-results/`, matches it against the
  currently dismissed alerts exactly as after a fresh analysis, and names the run it came from in its output and as
  `reused` in `report.json`. A change to test code or Markdown alone therefore reuses the JavaScript result. C# is
  analysed in every scan: it is extracted without a build, so its result also depends on the installed .NET SDK, the
  NuGet packages that can be restored and MSBuild files outside the exported tree. An interrupted or failed analysis
  is not kept, and a missing or damaged stored result is analysed again. `PAQ_CODEQL_REUSE=0` analyses every
  language again. So does `PAQ_CODEQL`, which names a CodeQL CLI of the pinned version to run instead of the
  downloaded bundle: its query packs can differ from the bundle's, so its results are neither kept nor taken from
  the bundle's. The hosted workflow never reuses a result. The workflow's pinned `codeql-action` passes the same
  `--expect-discarded-cache` flag to the analysis: it lets the evaluator optimize intermediate disk writes for a
  single scan. The full query suites, SARIF files and database evidence remain available. In `report.json`, each
  analysed language records `createMs` for database creation, `analyzeMs` for analysis and `elapsedMs` for the
  time of both commands, without a wait between them.
  `PAQ_CODEQL_THREADS` and `PAQ_CODEQL_RAM_MIB` set the limits of the local scan. Run on its own, the script
  defaults threads to `0` for all available cores (a negative value leaves that many cores unused) and RAM to the
  CodeQL CLI's automatic limit. The run report records both values. These settings preserve the language and query
  suites. The languages share those limits. With two or more threads and no stored JavaScript result, the
  JavaScript database is created and analysed with one thread fewer, and that thread creates the databases of the
  other languages meanwhile: C# only once the JavaScript database exists, because its extractor restores packages
  into the exported tree. Their analyses follow the JavaScript one with all threads, so no two analyses run at once
  and the memory limit is never divided. Otherwise the languages run one after another. A language that fails ends
  the commands that still run, and the scan fails with it.
  Concurrent worktrees share the machine; a scan that runs alone pauses the lanes of its own checkout.
  Before starting another full run, check the active runs' `report.json` files and available memory. Divide
  available CPUs across simultaneous scans with `PAQ_CODEQL_THREADS` in each shell. For example, on a 20-CPU
  machine with three scans, six threads each leave two CPUs for other work. `PAQ_CI_JOBS` controls the other
  validation steps and does not limit CodeQL. `PAQ_CODEQL_RAM_MIB` applies to analysis, not database creation
  or the entire process tree. If scans compete for memory, stagger them before adding another scan.
  For a single scan on a 20-CPU workstation with 96 GiB of RAM and ample free memory, try `PAQ_CODEQL_THREADS=8`
  and `PAQ_CODEQL_RAM_MIB=57344` in that shell. Compare the per-language times in `report.json` and the eviction
  rounds at the end of `db-javascript-typescript/log/execute-queries-*.log` on similar changes. Leave room for
  the OS and other checkouts. A larger analysis budget can slow a machine under memory pressure.
  In a parallel full local run the scan shares the machine with other steps when it fits beside at least one of
  them. Without the two settings it has two fifths of the CPUs as threads, eight at most (fewer than four make it
  run alone): more threads keep more intermediate results in memory at once and make the JavaScript analysis
  slower. It is counted as four CPUs, about what its analysis keeps busy. Each step beside it is counted as four
  CPUs (more when the fixture budget allows multiple child processes) and 8 GiB of free memory, and 4 GiB stay
  free. Beside other steps the scan needs at least 32 GiB: with less, its JavaScript analysis spends most of its
  time writing intermediate results to disk. It gets the free memory those steps leave, up to 48 GiB. The steps
  beside it are at most the configured job count minus one; once the scan finishes, all workers can take queued
  steps. A machine without that room, a serial run and a scoped run with a local scan run the scan alone before
  the other steps, with up to eight threads and the free memory beside those 4 GiB, up to 48 GiB; a machine that
  has less than 16 GiB to give leaves the scan the script's own defaults. A set value is taken as given: the
  threads of `PAQ_CODEQL_THREADS` are reserved whole, and `PAQ_CODEQL_RAM_MIB` (at least 4096 beside other steps)
  is neither raised nor lowered.
  `PAQ_CI_OVERLAP_CODEQL=0` runs the scan alone with the script's own defaults. These are scheduling estimates, not
  OS resource limits: set `PAQ_CI_OVERLAP_CODEQL=0` on shared or memory-constrained machines.
- **SonarQube rules.** `scripts/sonar-rules.mjs` runs the eslint-plugin-sonarjs recommended rules on changed source and
  test files (untracked included), each rule only on the scope (`Main` or `Tests`) its SonarJS metadata declares, plus
  the unicorn, typed and parameter-count rules that matched server findings on sources. Two rules follow the server
  where it differs from the plugin: cognitive complexity counts one more for each structure after a function that is a
  branch of a conditional expression, and a name that is only exported again is reported beside names of its import that
  the file uses. It fails only on findings the change adds (a moved line is not new). Data-flow rules stay server-only;
  the hosted gate is authoritative. The rule that requires an assertion in every test follows a helper only when it is a
  function declaration in the same file. Justify a deliberate finding with `// NOSONAR: <reason>` on its line. The
  findings of the rule sets that read one file are kept by file text under `.paqvilo/sonar-rules/`, for the rule set,
  plugin versions and Node.js that produced them; the typed rules run every time. Lint threads follow the CPUs of the
  step, eight at most (`PAQ_SONAR_RULES_THREADS` sets them).
- **Dropped promises in tests.** The same script reports every promise that a changed test file or test helper starts
  and drops (`@typescript-eslint/no-floating-promises`), on changed and unchanged lines of the file alike. It is a
  local guard and no SonarQube rule: the server has no counterpart, and hosted CI does not run it. `await` or `return`
  the promise, or give it a rejection handler (`.catch(handler)` or the second argument of `.then`); `.then(handler)`
  alone drops the promise it returns. Mark a deliberate one with `void` and a comment that says why;
  `// NOSONAR` does not excuse it. A test file here is a file of the server's test folders or any `*.test.mjs`,
  `*.test.cjs` or `*.test.js` file: the example tests that the server analyses as sources
  (`examples/company-operations/portal-harness/*.test.mjs`, `examples/implicit-grant/*.test.mjs`) keep the rules for
  sources and get the guard as well. A file that does not parse is a finding of the SonarQube rules, not of the guard.
  What the guard does not see:
  - The rule knows a promise by its type: a call on a value whose type the checker cannot tell (a variable that a hook
    assigns, a parameter, the result of such a call) is not reported, and neither are the promises of Node.js modules,
    whose types are not installed. The exceptions are `rejects` and `doesNotReject` of `node:assert` and
    `node:assert/strict`, which the guard declares itself: such an assertion that is not awaited is reported (on an
    added line the server's rule for it, S8780, reports it too).
  - A subtest that is not awaited (`t.test(...)`) is not reported: the runner waits for it.
  - Only changed test files are read. When a function of a source becomes asynchronous, its calls in test files that
    the change does not touch are not checked.

  The test files are type-checked in programs of at most 200 files; more than 100 files are checked on threads with a
  heap limit of 2,560 MiB each. No more programs run at once than keep those limits together within three quarters of
  the machine's memory (two on a machine with 8 GiB; one, with what the machine has, where that is less than one
  limit), whatever `PAQ_SONAR_RULES_THREADS` allows. A thread that runs out of memory names its profile and its limit;
  `NODE_OPTIONS=--max-old-space-size=<MiB>` gives every thread a larger heap.

- **Test kinds.** `check-test-tags.mjs` compares committed `HEAD` with the selected merge base. By default this is
  the merge base with `origin/main`. An explicit `--base` or the release PR hook can change the comparison.
- **Browser channels.** On Windows every browser lane runs in Chromium and Edge, as the hosted Windows matrix does.
- **Runner environment.** Windows lanes see `TEMP` through an 8.3 short alias, as hosted runners do
  (`C:\Users\RUNNER~1\…`, or a `PAQVIL~1` folder on the work drive when the hosted job could move `TEMP` there with
  an alias); compare physical paths. The package smoke starts from an empty npm cache, so every offline
  install must be primed by `cache:package`. Tests may not assume ignored folders such as `.paqvilo/` exist. Unit lanes
  run under `NODE_V8_COVERAGE`, as the hosted SonarQube lanes do, writing to a directory in the temporary folder of
  the run (on Windows the `TEMP` alias above), outside the checkout, that is removed when the command ends (allow
  about 2 GB of free disk there).
- **Changed tests.** Scoped validation reruns changed Lense and Mirage test files from unpushed commits twice more after
  their unit and Chromium browser lanes pass (not example tests or Edge lanes, and not with `--full`). Set
  `git config paqvilo.ci.repeat <n>` or `PAQ_CI_REPEAT=<n>`; `0` turns it off.

**Downloaded fixtures.** `ci:prepare` for Mirage unit tests downloads public MIT-licensed ecosystem exports from GitHub
archives at pinned commits, verifies each SHA-256 and extracts only the needed subtrees into ignored
`.paqvilo/ci/ecosystem/`; `ci:verify` sets `PAQ_TEST_ECOSYSTEM_FIXTURES` for `mirage/test/short-key-fixtures.test.mjs`.
A direct `npm --prefix mirage test` without it skips those checks. CI preparation may read registry metadata for the
example project's exact dependency pins (it has no lockfile); the example install and package smoke stay offline.
`npm run ci:sdk:prepare` prepares the SDK client fixtures and `npm run ci:sdk` runs them; on Windows and Linux the
ServiceClient gate needs loopback port 80 free. That gate runs alone; the other gates then run side by side, one per
two CPUs of the step (two on a 4-vCPU hosted runner). Every gate runs to its end, its output is printed in one piece,
and the command names every gate that failed.

### Dependency audit

`npm run audit:dependencies` runs one fresh `npm audit --json` per entry in `auditedProjects` in
`scripts/audit-dependencies.mjs`, one at a time. Before the root audit, `package-lock.json` must equal
`paqvilo-lock.json` byte for byte. `scripts/audit-process.mjs` supervises the pinned npm over a private IPC channel:
start-up, each synchronous metadata load, each pending I/O operation, idle gaps and exit are limited to 60 seconds each,
and each project's audit to `(1 + A + E) × 60` seconds, where `A` is the advisory count and `E` the number of reachable
installed dependency edges, fixed when the audit starts; npm output cannot extend a limit. A failed or stalled audit is
terminated and fails; audits are never retried, served from a cache or fixed automatically.

**Time-limited risk acceptance.** An advisory without an official fix can be accepted for a limited time in
`scripts/dependency-risk-acceptance.json`. With `{}` every finding fails the audit. The only other valid content is
one complete entry. It names the advisory, the owner's approval, expiry and affected projects. It pins their manifests,
lockfiles, the affected development dependency graph and the normalized audit report (only the `fixAvailable` package
name and version are normalized, because npm chooses them nondeterministically). While it applies, each covered project prints `<advisory>: TEMPORARY
RISK ACCEPTANCE (not fixed)` with the approval date and expiry, and each accepted finding keeps its severity, marked
`temporarily risk accepted (not fixed)`. A project outside the scope, any changed pin, an extra advisory or node, or a
production dependency edge makes the acceptance not applicable, and the audit prints why and fails. At expiry (checked
against the current clock, which cannot be overridden) the same findings fail the audit. A report with no findings from
the unchanged pinned inputs also fails, so the entry is re-evaluated rather than left behind. Only the repository owner
approves an acceptance; never regenerate the pins to make a changed report pass, and replace the entry with `{}` when
an official fix is available, the advisory is withdrawn or a pinned input changes.

## Project boundary

- Reusable source-overlay behaviour belongs in `lense/`; rendering, platform semantics and simulation in `mirage/`.
  `test/` and `test-browser/` cover Lense and integration; `mirage/test/` and `mirage/test-browser/` cover Mirage.
- Customer data, portal extracts, environment catalogues, personas, generators, acceptance runners and business evidence
  belong in a separate project; see [project extensions](docs/project-extensions.md).
- `schemas/*.schema.json` are generated. After a change to a setting (`mirage/lib/config-keys.mjs` or its parser), describe
  its value in `scripts/config-schema-shapes.mjs`, add a sample to `test/helpers/setting-samples.mjs` and run
  `node scripts/config-schemas.mjs`; `test/config-schemas.test.mjs` compares the schemas with the parsers.
  The shape of a corrections file is in `scripts/corrections-schema-shape.mjs`.
- The release allowlist (`scripts/release-check.mjs`) and `scripts/project-boundary.mjs` protect the package and the
  tracked tree. Add reusable tools to `package.json` and the allowlist together. Never add automatic project-pack
  discovery or a business-name condition to core. Platform behaviour an export cannot reveal is a per-site `observed`
  setting with evidence.
- A behaviour recorded on all recorded sites becomes the default of Mirage at once, without a setting. Add an `observed`
  setting only when two recorded sites differ, and write in the guide what makes them differ, or that it is not known. If
  the export shows the reason, read it from there instead. When no recorded site shows a value any more, remove its
  behaviour, move the name of the setting to `REMOVED_SETTINGS` (`mirage/lib/observed-choices.mjs`), so that a
  configuration that states it is told to delete the line, and name it in the release notes. A changed default goes into
  `DEFAULTS` (`mirage/lib/observed-settings.mjs`).
- Do not commit personal configuration, session discovery, tokens, browser cookies or live captures.
- Original Paqvilo code is AGPL-3.0-only; third-party assets keep their own terms and notices.

## Continuous integration

| Workflow                                                                                 | Runs on                                                                | Required gate   |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------- |
| [CI](https://github.com/maksii/paqvilo/blob/main/.github/workflows/ci.yml)               | Pushes to `main`, PRs to `main`, `0.9.9`, `1.0.0` and `1.0.1`, release | `CI gate`       |
| [Security](https://github.com/maksii/paqvilo/blob/main/.github/workflows/security.yml)   | Same pushes and PRs; weekly                                            | `Security gate` |
| [SonarQube](https://github.com/maksii/paqvilo/blob/main/.github/workflows/sonarqube.yml) | Pushes and eligible PRs to `main`, `0.9.9`, `1.0.0` and `1.0.1`        | none            |
| [Pages](https://github.com/maksii/paqvilo/blob/main/.github/workflows/pages.yml)         | Site changes on pushes and PRs to `main`, manual dispatch              | none            |
| [Release](https://github.com/maksii/paqvilo/blob/main/.github/workflows/release.yml)     | `v*` tags except previews; manual dispatch                             | none            |
| [Docker image](https://github.com/maksii/paqvilo/blob/main/.github/workflows/docker.yml) | Image changes on `main` pushes and eligible PRs, release, dispatch     | none            |

- PR runs select Lense, Mirage and example suites from the complete merge-base-to-head diff and literal import consumers.
  Pushes to `main` use the pushed range. Manual runs and preview releases run all suites and package smoke. Stable
  and prerelease tags require successful hosted gates on the exact tagged `main` commit.
- Lanes: Ubuntu 26.04 and Windows 2025 unit lanes, browser lanes on Linux Chromium, Windows Chromium and Windows Edge
  (`PAQ_CI_BROWSER`), Lense rendering lanes on macOS WebKit and Firefox when Lense changes, the SDK client gates on both
  platforms when Mirage or shared code changes, and the package smoke.
  Long suites are split into `--shard <index>/<total>` jobs; the gate requires every shard. Each runner image and
  browser channel has its own shard count (`SHARDS` in `.github/scripts/change-scope.mjs`; the `local` count is the split
  of full local validation). A shard takes every file once. `scripts/shard-weights.json` records the seconds each test
  file takes and the shards are levelled with it; a file without a record takes turns with the other new files, so a
  stale table costs balance only. `node scripts/shard-weights.mjs --suite <lense|mirage> (--unit | --browser)`
  measures a prepared lane again (`--only <text>` for single files). The SDK client gates run in one job for each
  platform. Mirage and example lanes install the .NET SDK from `global.json`.
- Caches: a PR run restores the Chromium, fixture archive, workflow tool and plug-in compile caches and saves none of
  them, except the PR of a release line of this repository, whose keys are not on `main` before it merges. Pushes and
  manual runs save them. A PR reads its own caches and those of its base branch and of `main`.
  The SonarQube scanner cache is named by the downloads it holds: a run saves it only when the server gave it a
  download that the restored cache did not have.
  The Mirage and example unit lanes keep the checkout's plug-in compile cache (`.paqvilo/cache/compile`), whose entries
  are named by the hash of their compiler, sources and references. CodeQL keeps no cache of extracted files. The Linux
  and macOS test lanes share one Node compile cache per job (`NODE_COMPILE_CACHE`, in the runner's temporary folder);
  a local run on Linux or macOS gives its test lanes that collect no coverage one per run and removes it at the end.
  A browser lane uploads its `browser-evidence` artifact only when a test wrote evidence.
- Documentation changes keep quality and applicable release checks. A guide that a test reads can also select its
  runtime suite. For PRs that omit the Lense suite, the static job checks the CLI commands and configuration samples
  of all guides, as a scoped local run does when a guide changed, and runs the site and guide tests for release-branch
  site changes. On PRs to `main`, Pages covers those site tests.
  Editing a PR's title, base or description reruns CI. The required `CI gate` name stays the same
  and accepts only successes or intended skips. Never use CI skip tokens to bypass required gates.
- Security runs CodeQL (`security-extended`) for `actions`, `csharp` and `javascript-typescript` on every PR, including
  documentation-only ones, and dependency review (moderate or higher fails) when dependencies change. Two jobs run the
  JavaScript queries, each a part of the suite (`CodeQL JavaScript (listed queries)` and
  `CodeQL JavaScript (remaining queries)`); `CodeQL (javascript-typescript)` then uploads their results as one
  analysis ([security alerts](docs/repository-admin.md#security-alerts)).
- Fork PRs still need `CI gate` and `Security gate`. A maintainer may need to approve the workflow run.
  Repository secrets are unavailable to forks, so the SonarQube workflow skips its jobs. To check the upstream PR
  from a fork, run `npm run check:pr -- --repo maksii/paqvilo --pr <number>` at the pushed commit.
- On eligible PRs, SonarQube collects every coverage shard for changes that affect analysis. Two jobs then analyse the
  same head and coverage: all sources of the PR's source branch, and the PR's new code. `Sonar gate` requires both, and
  also reports success for a verified version-only or documentation change with no analysis inputs affected. On analysis
  failures the last step of the job prints the failed conditions, new-code issues and hotspots.
  A push to a release line waits for the run of an open PR from that branch that analyses the same commit. It repeats no
  analysis that passed there, fails when that analysis failed, and analyses the commit itself when no PR run did (none
  started, or it was cancelled); pushes to `main` are always analysed. The scan jobs keep the scanner's downloads in an
  Actions cache.
- Before reporting a PR green, run `npm run check:pr -- --pr <number>` with the GitHub CLI signed in. It requires the PR
  head to equal your checked-out `HEAD`, both gates and every Security CodeQL job (the three languages and the two
  JavaScript query jobs) to pass, no pending or failed checks, and merge state `CLEAN`. A matrix job cancelled by an
  edit right after a push counts as replaced once a newer run of that workflow reports on the head. A run that skips a
  job does not replace the failure of an earlier run that did the job.

### Docker image

The workflow builds `browser` and `slim` on amd64 and arm64, and `msedge` on amd64 only. Each build runs
`node scripts/docker-smoke.mjs --image <reference> --variant <variant>` ([Docker](docs/docker.md)).
Pull requests, pushes to `main` and release dry runs build and test the images without publishing them.
After npm publication, Release publishes `ghcr.io/maksii/paqvilo`
with an SBOM, provenance and a GitHub attestation. Stable releases get the version, minor line and `latest`
(for example `1.0.1`, `1.0` and `latest`). Prereleases and previews get the version and their npm dist-tag.
For an image of any branch, run the workflow on that branch (`gh workflow run docker.yml --ref <branch>`): it pushes
`branch-<name>` and `sha-<12>` tags. Tags are planned by `scripts/docker-image.mjs`.

Repository settings, CodeQL triage and publishing: [repository maintenance](docs/repository-admin.md). Pre-merge
packages: [branch packages](docs/branch-packages.md). Toolchain pins: [toolchain versions](docs/dependency-upgrades.md).
