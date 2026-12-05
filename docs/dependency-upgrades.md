# Toolchain versions and dependency upgrades

The development toolchain of Paqvilo 0.9.9, where each version is pinned, and the constraints to respect when upgrading.
Contributor setup is in [CONTRIBUTING](../CONTRIBUTING.md).

## Pinned versions

| Area                     | Version                                                                        | Pinned in                                                              |
| ------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Node.js                  | 26.13.1; consumers need `^26.13.1`                                             | `.node-version`, `scripts/ensure-dependencies.mjs`                     |
| npm                      | 12.2.2; CI installs it before any package command                              | `package.json` `packageManager`, workflows                             |
| .NET SDK                 | 11.0.100, later 11.0.1xx patches allowed                                       | `global.json` (`rollForward: latestPatch`)                             |
| .NET SDK client gates    | `net11.0`, restored with lock files                                            | `mirage/test-sdk/*/Gate/Gate.csproj`                                   |
| Python SDK client        | CPython 3.15, locked with wheel SHA-256 hashes                                 | `mirage/test-sdk/python-dataverse/requirements.lock.txt`               |
| CI runners               | `ubuntu-26.04`, `windows-2025`, `macos-26`; Docker arm64 on `ubuntu-26.04-arm` | workflows; `.github/actionlint.yaml` registers the Ubuntu 26.04 labels |
| Root compiler and linter | TypeScript 6.0.3, typescript-eslint 8.74.0, ESLint 10.16.0                     | `package.json`                                                         |
| Browser automation       | playwright-core 1.65.1 in the root, Mirage and the example project             | each `package.json`                                                    |
| Code Apps                | Vite 8.4.0 (root), @microsoft/power-apps 1.6.0 (example project)               | `package.json`, `examples/project/package.json`                        |
| PCF examples             | pcf-scripts and pcf-start 1.51.1, TypeScript 5.9.3, ESLint 9.39.5              | `examples/project/components/pcf-*/package.json`                       |
| PCF/solution MSBuild     | Microsoft.PowerApps.MSBuild.Pcf and .Solution 2.15.1                           | `*.pcfproj`, `*.cdsproj`                                               |
| Plug-in examples         | `net462`; Microsoft.CrmSdk.CoreAssemblies 9.0.2.60, ReferenceAssemblies 1.0.3  | `*.csproj`                                                             |
| CodeQL                   | bundle 2.27.5 of the pinned `codeql-action`, verified by archive digest        | `.github/workflows/security.yml`, `scripts/codeql.mjs`                 |
| Workflow linters         | actionlint 1.7.12, ShellCheck 0.11.0, verified by archive digest               | `scripts/check-workflows.mjs`                                          |

GitHub Actions are pinned to full commit SHAs (the repository requires it). Dependabot (`.github/dependabot.yml`)
proposes weekly updates for Actions, every npm project (root, Mirage, example projects, the four PCF controls, the SDK
client packages), the NuGet SDK gates and plug-in projects, and the Python requirements.

## When upgrading

- **Root lockfile.** npm 12 neither reads nor packs `npm-shrinkwrap.json`. The package ships `paqvilo-lock.json`, an
  exact copy of `package-lock.json` that the installed-package bootstrap uses to repair dependencies. After changing
  root dependencies, copy `package-lock.json` to `paqvilo-lock.json`; `release:check` fails while they differ.
- **Node.js.** `package.json` `engines` only tells npm where it may install the package. npm passes over a release whose
  range excludes the running Node and installs an older one without a warning, so the range stays broad and the
  `paqvilo` command checks `MINIMUM_NODE` when it starts (`bin/paqvilo.mjs` holds an equal copy).
- **`npm pack --json`.** npm 12 returns a map keyed by package name; the shared packaging reader also accepts the older
  array and rejects several or non-local archives. Release checks, cache preparation and package smoke use it.
- **Audit.** `npm run audit:dependencies` (`scripts/audit-dependencies.mjs`; takes no options besides `--help`) audits
  the root (`paqvilo-lock.json`), Mirage, the company-operations example, the three npm SDK clients and the four PCF
  controls, and fails on any finding. No risk acceptance is in force (`scripts/dependency-risk-acceptance.json` holds
  `{}`); how a time-limited acceptance is pinned and when it lapses is in [dependency
  audit](../CONTRIBUTING.md#dependency-audit).
- **PCF peers.** pcf-scripts declares TypeScript 4/5 and ESLint 8/9 peers, which cap the PCF examples' TypeScript and
  ESLint versions. Installs do not bypass peer validation. The PCF projects override `applicationinsights`,
  `@opentelemetry/instrumentation-http`, `minimatch` and `ws` to remove inherited advisories.
- **TypeScript 7** removes the compiler library API that typescript-eslint and eslint-plugin-sonarjs load. Both cap
  TypeScript below 6.1 (a peer range and a direct dependency), so the root stays on TypeScript 6 until both accept 7;
  Dependabot ignores TypeScript major updates. Repository code does not load the compiler as a library: tests
  type-check through its command line (`test/tsc.mjs`) and source inspection uses Vite's parser.
- **Portal runtime libraries.** jQuery 3.7.1, Moment 2.31.0 and the Bootstrap compatibility layer reproduce the portal
  runtime surface; Dependabot ignores jQuery and Moment so routine upgrades do not change emulator behaviour.
- **Plug-in examples** keep their `net462` deployment target; their compiler advances with the SDK. The solution
  projects package `Unmanaged`, matching their exported metadata.
- **actionlint** 1.7.12 predates the `ubuntu-26.04` and `ubuntu-26.04-arm` labels; `.github/actionlint.yaml` adds only
  those labels. Remove them when actionlint knows them.
- **Not tooling pins.** Recorded parity cases, public source-capture commits, API protocol versions and sample assembly
  identities are evidence or compatibility contracts: do not bump them with toolchain upgrades.
- **Windows shells.** CI runs portable commands in Bash so PowerShell does not consume npm's `--` separator; in
  interactive PowerShell use `npm.cmd run <script> -- <arguments>`.

Upstream metadata: [Node releases](https://nodejs.org/dist/index.json),
[.NET releases](https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json),
[pcf-scripts](https://registry.npmjs.org/pcf-scripts/latest),
[typescript-eslint](https://registry.npmjs.org/typescript-eslint/latest),
[eslint-plugin-sonarjs](https://registry.npmjs.org/eslint-plugin-sonarjs/latest) and
[GitHub runner images](https://github.com/actions/runner-images).
