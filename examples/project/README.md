# Paqvilo demo project

One account workflow built several ways in Power Pages: native lists and forms, custom Web API, PCF field editors,
server logic, Liquid and plug-ins. Includes 12 invented accounts, 24 contacts, notes, an attachment, access roles and
deployable sources.

From an empty working folder, run:

```sh
npx paqvilo mirage demo
```

npx downloads and runs the published toolkit. The command creates `paqvilo-example/`, loads the sample data and opens a
dedicated browser. Keep the terminal running. Choose **Sign in**, select **Alex Example 01**, then open **Approach > Web
API > Arcwell Services**. For VS Code, add `--scaffold` and follow the
[VS Code walkthrough](https://github.com/maksii/paqvilo/blob/main/docs/demo.md#prefer-vs-code-tasks).

## Explore the workflow

The [demo walkthrough](https://github.com/maksii/paqvilo/blob/main/docs/demo.md) lists what to try: CRUD, lookups,
paging, notes and attachments, the Liquid pages, plug-in validation and backend operations. Press **Alt+Shift+P** for
**Inspect** source links and **Tweaks** persona controls; **Manage data and personas** holds records, presets and
**Backend operations**.

Use **Alex Example 01** for editor access and **Alex Demo 01** for reader access. Readers can view accounts, related
contacts and notes; their write requests are denied. Exported web roles and table permissions give global account access
and contact access scoped through parent accounts.

## Run a scene

Open **Manage data and personas > Data > Scenes**. Start **One editor** (`solo`) with the default data. Alex Example
01 creates an account, pauses for two seconds and adds a phone number. Open **Approach > Web API** and search for
`Office of` to see the new account.

For **Busy office** (`busy-office`), first open **Data > Plugins & presets > Apply a preset** and apply **Team account
workspace** (`example-team`). Applying a preset replaces the local data it defines, including your edits. Return to
**Scenes** and start **Busy office**. Ten additional contacts create accounts in parallel. Over the next 40 seconds,
one editor adds a phone number every four seconds. Repeat the `Office of` search to see the changes or edit another
account alongside the team. Alex Demo 01 keeps read-only access.

Stopping a scene keeps completed writes. Restarting creates new accounts. Apply **Populated account workspace**
(`example-demo`) to restore the original rows and remove the ten extra editor assignments.

## Try simulated Microsoft Entra

Open **Manage data and personas > Portal identity & permissions**, then choose **Entra · editor** or **Entra · reader**
from the catalogue scenarios. Each opens an isolated local runtime; the original demo keeps its data, settings and
browser session. Launch initially signs in the selected persona; sign out in the copy, then on its **Sign in** page
choose **Demo Microsoft Entra** and an invented contact in the styled operator dialog. Search, roles, tags, accounts,
pinned/recent choices and full-page presentation work there. No Microsoft account or credentials are used. Sign out
follows the simulated provider too.

To enable that flow in the current runtime instead, open **Platform rules > Configuration presets**, select **Simulated
Microsoft Entra sign-in**, and apply it. Choose **Source defaults** to reset its overrides. The pack owns this
configuration and the editor/reader catalogue; the deployable portal export stays unchanged. **Stop and discard** in the
parent removes an isolated copy. The demo permits two copies at once; adjust `mirage.personaContexts` for your machine.
`mirage.identityProvider` in the catalogue controls the title, accent and dialog.

## Compare the source patterns

| Approach       | Implementation                                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Out of the box | Native lists/forms with HTML, CSS and JavaScript in pages, templates and forms; contact modal CRUD and notes                        |
| Web API        | Liquid presentation template, `demo-workspace.js` and `demo.css` web files; account/contact CRUD, paging, search, lookups and notes |
| PCF            | The Web API workspace with an imported standard-control bundle containing 14 typed editors                                          |
| Extended       | Exported server logic and a supported local location request/response flow                                                          |
| Liquid         | Include parameters, component manifest, custom entity lists/views, variables, loops and queries                                     |
| Plug-ins       | Account/contact PreValidation and PreOperation on Create and Update; explicit local models                                          |

Content snippets supply shared home, access and native-workflow copy. Inspect connects those references, assets and
controls to their source files.

The sample demonstrates selected scenarios. It does not include every platform control or a PCF dataset host. The
generic runtime mounts dataset controls on lists and form subgrids; React and virtual controls need project-supplied
platform libraries, and external flow connectors have separate limits. See
[coverage](https://github.com/maksii/paqvilo/blob/main/docs/coverage.md),
[PCF hosting](https://github.com/maksii/paqvilo/blob/main/mirage/docs/code-components.md) and
[operations](https://github.com/maksii/paqvilo/blob/main/mirage/docs/operations.md).

## Edit or deploy

Change `paqvilo-example/portal/web-files/demo.css` and save to check a local style edit. Running the demo command again
preserves source edits and restores sample data. Close its browser or press **Ctrl+C** to stop.

| Source                            | Purpose                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `portal/`                         | PAC portal export: pages, templates, web files, snippets, forms, lists and permissions               |
| `solution/`                       | Unpacked Solution sources for forms, views, fields, flow, plug-in assembly/steps and site components |
| `code-solution/`                  | Separate exported PCF manifests and resources                                                        |
| `components/`                     | Editable TypeScript PCF and C# Dataverse plug-in projects                                            |
| `deployment/`                     | PAC-built importable Solutions, cloned solution project, sample data and setup helper                |
| [`metadata/`](metadata/README.md) | Standard metadata absent from the sample's Solution export                                           |
| `pack/`                           | Invented data, personas, plug-in models, scenes and data presets                                     |

Follow [deployment instructions](deployment/README.md) to import the portal, components and data into your own
environment. Local personas are not online credentials. Add your portal address to the catalogue before using Lense; its
form submissions use live data.

Inside the installed demo folder, install dependencies and run its local acceptance tests:

```sh
npm install
npm test
```

Keep business data, observations and project tests in your own project. See
[project extensions](https://github.com/maksii/paqvilo/blob/main/docs/project-extensions.md).

## Use it as a starting point

This project enforces LF line endings with `.gitattributes`; AI agents working in it follow [AGENTS.md](AGENTS.md).
`npx paqvilo doctor --setup --json` checks dependency and browser readiness; `node editor-workspace.mjs` generates
editor paths from the resolved catalogue. For your own site,
`npx paqvilo mirage capture-shell --config ./paqvilo.config.yml --site my-site --env dev --path /` captures deployed
styles (the invented demo has no reference portal). For a new project, start from `paqvilo init` instead: see
[getting started](https://github.com/maksii/paqvilo/blob/main/docs/getting-started.md) and
[public APIs](https://github.com/maksii/paqvilo/blob/main/docs/public-api.md).

## Code Apps adapter example

The separate [Code Apps example](code-app/) runs an invented `x_item` app in Mirage with a local staff persona and a
loopback app server. It exercises context, CRUD and an unsupported connector; follow the
[setup and debugging guide](https://github.com/maksii/paqvilo/blob/main/mirage/docs/code-apps.md#run-the-invented-example).
It does not run Microsoft's Power Apps host or generated SDK services.
