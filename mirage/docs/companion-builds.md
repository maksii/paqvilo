# Build the .NET projects of companion services

A [companion service](data-packs.md#companion-services) such as an [Azure Functions app](azure-functions.md) runs the
output of a .NET build. Declare that build in `dotnetBuilds` and name it in `builds` of the service. `paqvilo mirage
start` and `dev` then build what is missing or out of date before the runtime starts, and a runtime never launches the
service with an old build. You need the .NET SDK 10 or later, as for
[plug-in assemblies](dataverse-plugins.md#build-the-assemblies).

Mirage runs the projects' own build on your machine, so declare trusted sources only. It deploys and uploads nothing.

## Example

The function app is in a repository of its own beside the portal checkout. Its place differs per developer:

```text
work/
  portal-project/        paqvilo.config.yml, .env
  contoso-services/      Contoso.Orders.Functions/Contoso.Orders.Functions.csproj
                         Contoso.Orders.Shared/Contoso.Orders.Shared.csproj
```

```yaml
sites:
  orders:
    source: ./portal
    environments:
      dev: { url: https://orders.example.invalid }
    mirage:
      dotnetBuilds:
        orders-functions:
          project: Contoso.Orders.Functions/Contoso.Orders.Functions.csproj
          root: { variable: CONTOSO_SERVICES, sourceRoot: ../contoso-services }
      companionServices:
        - name: functions
          builds: [orders-functions]
          command:
            - ${paqviloNode}
            - ${paqviloCli}
            - mirage
            - functions-host
            - --app
            - .paqvilo/build/orders-functions
          admin: false
          logFile: true
          stdin: pipe
          outbound: loopback-only
```

A developer who keeps the services elsewhere sets `CONTOSO_SERVICES` in the environment or in the ignored `.env` file
beside the configuration. `paqvilo mirage start --site orders` builds the app the first time, and again only after a
change. The build runs outside the service, so NuGet can download packages although the service has
`outbound: loopback-only`.

## Settings

`dotnetBuilds` maps a name to a build, in a catalogue site or a [version 2 project](standalone-organization.md):

| Key             | Value                                                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`       | The project (`.csproj`) or solution file (`.sln`, `.slnx`), relative to `root`. Required.                                                                                              |
| `root`          | The folder that holds all sources of the build; see [the source folder](#the-source-folder). Default: the folder of the configuration file.                                            |
| `configuration` | The build configuration. Default: `Release`.                                                                                                                                           |
| `framework`     | One of the target frameworks, such as `net10.0`. Needed only when the project has several. Not for a solution.                                                                         |
| `output`        | The folder for the result, below the folder of the configuration file. Default: `.paqvilo/build/<name>`. A solution gets one folder per project in it, `<project>/release`.            |
| `inputs`        | More files that the build reads: files, folders and patterns with `*`, `**` and `?`, relative to `root`. Needed when [Mirage cannot resolve the inputs](#when-a-build-is-out-of-date). |

`project`, `output` and `inputs` are relative paths without `..`. Two builds cannot share an output folder.

### The source folder

`root` is one of these:

- a path, relative to the file that declares the build;
- `{ sourceRoot: <path> }`: relative to the portal checkout, which `--repo` and `PAQVILO_REPO` move. In a project file
  it starts at the folder of that file;
- `{ variable: <NAME> }`: the folder in this environment variable, from the calling environment or else from the `.env`
  file beside the declaring file. With `sourceRoot` as well, that folder is used where the variable is not set.

Mirage reads nothing outside `root`. A referenced project, an import, a linked file or a symbolic link that leads
outside is an error that names the file: choose a `root` that holds both. MSBuild itself also applies a
`Directory.Build.props`, `global.json` or `nuget.config` above `root`, and a change there is not noticed.

## Commands

```sh
paqvilo mirage dotnet-builds build --site orders
paqvilo mirage dotnet-builds check --site orders
paqvilo mirage dotnet-builds build --project mirage.yml --name orders-functions --force
```

`build` builds what is out of date, and with `--force` everything. `check` builds nothing: it names each build that is
missing or out of date and exits 1. `--name` selects builds and can be repeated, and `--json` prints the report.

A start runs the build of each service it starts after the `preStart` commands, and lists it with them.
`--no-pre-start` skips both. `mirage inspect` reports under `preStart` what a start would build. When a service would run
with a missing or old build, for example after `mirage serve` or `--no-pre-start`, the runtime ends before it launches any
service, with the code `COMPANION_BUILD_NOT_CURRENT` and the command to run.

A running service keeps its old build. After a source change, run `mirage stop` and start again. On Windows, a running
service also locks its files, so the build fails until it is stopped.

### In a script or a test

`buildDotnetProjects` of [`paqvilo/mirage`](../../docs/public-api.md#net-builds) is the same as the commands. A test that
needs a finished build, but must not build, checks it:

```js
import { buildDotnetProjects } from 'paqvilo/mirage';

const { ok, builds } = await buildDotnetProjects({ config: './paqvilo.config.yml', site: 'orders', check: true });
if (!ok) throw new Error(`Run paqvilo mirage dotnet-builds build: ${JSON.stringify(builds)}`);
```

[`findDotnetSdk`](../../docs/public-api.md#net-builds) tells a setup script which .NET SDK these builds use, or that none is
installed. `paqvilo lense doctor` and `dotnetSdk` in the report of `paqvilo mirage inspect` say the same.

## When a build is out of date

Mirage compares the content of the files, not their times. A build is out of date when one of these changed:

- a file of the project or of a project it references, the files they import or link, and `Directory.Build.props`,
  `global.json`, `nuget.config` and similar files between the project and `root`;
- a file in `inputs`;
- `configuration`, `framework` or the version of the .NET SDK;
- the output: a missing file or a replaced assembly or native library. A service may write other files there.

`bin`, `obj` and dot folders do not count. When a project file names inputs that only MSBuild can resolve, such as a path
with an unknown property, a start builds each time and the report has the note `DOTNET_BUILD_INPUTS_UNKNOWN`. List those
files in `inputs`: Mirage then relies on the list.

Two processes never build the same output at once: the second waits, then uses the result. Intermediate files and the
record of the last build are in `.paqvilo` inside the output folder, so your checkout stays unchanged. A failed build shows
the compiler errors and leaves the last output in place.
