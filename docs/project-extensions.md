# Your portal project, data packs and tests

Keep your portal and business behaviour in a separate repository. Generate it with
`npx paqvilo@1 init ./my-portal-project --name my-portal-project` (the [scaffold command](project-scaffold.md)). One pack
uses `pack/`; several `--pack` options use `packs/<id>/`. The main parts of the generated project (single pack, default
site `portal`) are:

```text
my-portal-project/
  package.json
  paqvilo.config.yml        # catalogue; sourceRoot defaults to ./sources (not created: add exports and Solutions)
  AGENTS.md
  .env.example
  pack/pack.mjs
  pack/generators/
  pack/fixtures/
  pack/test/pack.test.mjs
  support/mirage.mjs        # bound runtime adapter
  support/site.mjs
  test-browser/smoke.test.mjs
  test-browser/fixtures/portal/
  tools/                    # bootstrap and browser test runner
  docs/                     # project workflow and configuration notes
  .vscode/launch.json       # project browser/debugger workflows
  .vscode/tasks.json        # project commands and validation
```

`.paqvilo/` (local state, screenshots and reference evidence) is ignored and created when first used.

Install Paqvilo as a dependency, register your pack, and run your own tests from this project. The
[demo project](../examples/project/README.md) is a complete example with invented data. Tests consume the public modules
without editing Paqvilo's core:

```js
import { createSimulator, DataStore, discoverPacks, presetLibrary } from 'paqvilo/mirage';

const packs = await discoverPacks({ explicit: [{ module: './pack/pack.mjs' }] });
const library = presetLibrary({ packs });
const store = new DataStore();
await store.applyPreset('my-portal-project-empty', { generatedPresets: library });
const simulator = await createSimulator({
  sourceDir: './sources/portal-portal',
  dataPacks: [{ module: './pack/pack.mjs' }],
  initial: store.snapshot(),
  port: 0,
  watch: false,
});
try {
  const response = await fetch(simulator.url, { redirect: 'manual', headers: { 'x-paqvilo-local-only': 'true' } });
  console.log('Anonymous home page', response.status);
} finally {
  await simulator.close();
}
```

The starter preset has no contacts. To test protected pages, first load data with an active synthetic contact.
Add [scenes](../mirage/docs/scenes.md) to a pack to run concurrent user activity against that data from Lense,
the local administration page, the CLI or a test.
Import `signInHeaders` from `paqvilo/mirage/testing` and pass `signInHeaders(simulator, contactId)` as the request
headers while the simulator is running. Assert the page content and the access decision you expect.

Large generated presets may use the [`createOwned()` factory](../mirage/docs/data-packs.md) to hand over a fresh private
dataset instead of a memoized baseline plus a copy; `load()` presets keep their copy semantics.

Use absolute pack and source paths when a test's working directory is not predictable. A Mirage project's `dataPacks`
resolves modules relative to that project file. Loading a pack executes trusted JavaScript, so it is an explicit project
decision.

The generated adapter binds every pack registered in the catalogue once, without selecting or importing an export:

```js
import { createMirageContext } from 'paqvilo/mirage';
export const mirage = await createMirageContext({ config: new URL('../paqvilo.config.yml', import.meta.url) });
export const { DataStore, createSimulator, initialState, activatePackDeniedRoutes, presetLibrary } = mirage;
```

With `site` omitted, pack unit tests run before source checkouts exist: supply `sourceDir` to the bound simulator, or an
imported portal to `initialState`. With `site` supplied, the context imports that site's sources and metadata and
applies its runtime defaults. Runtime discovery still filters packs against the exported portal; the binding does not
enable a pack whose `matches()` returns false.

Do not depend on a pack being a global builtin. Supply the pack library to `DataStore.applyPreset` and explicit modules
to `createSimulator` or a project file. The default preset library contains only `empty-local`, `open-sandbox`,
`strict-permissions` and `contact-demo`. Presets from one project must never appear in another portal's runtime.

The generated `npm test` runs `pack/test/*.test.mjs`, and `npm run test:browser` runs `test-browser/` through
`tools/test-browser.mjs`; add your own suites, local scenarios and evidence collection. If a business test uncovers a
generic bug, add a minimal synthetic regression to Paqvilo and keep the complete business case in your project.
Acceptance and parity plans can be project fixtures passed to the runtime tools; running them never authorizes live
writes.

Project management scripts can import `readPowerPagesSites`, `readPowerPagesSite`, `readPowerPagesEdge` and
`setPowerPagesSiteVisibility` from
`paqvilo/dataverse`. They run the installed PAC `power-pages` commands with an explicit environment (GUID or HTTPS
origin) and shell-free arguments. The executable is `PAQVILO_PAC_EXECUTABLE`, else `pac` found on PATH; an explicit
`executable` must be named `pac`, `pac.exe` or `pac.launcher.exe` (on Windows, never the `pac.cmd` shim or a command
shell). A missing executable fails with `POWER_PAGES_PAC_MISSING` before PAC runs. Read APIs return site identity,
visibility, `trialExpiringInDays` (a non-negative integer below 100000, otherwise `null`) and `dataModel` (a string of
at most 64 characters, otherwise `null`); credentials, certificates and unknown response fields are withheld. A site
that is still provisioning is listed with `websiteRecordId: null`. The management site ID differs from the Dataverse
website record ID, so verify both and the site URL before a change. A failed command throws
`POWER_PAGES_MANAGEMENT_FAILED` with its HTTP `status`; HTTP 409 adds `reason: 'operation-in-progress'`. A change to
public refused with HTTP 400 names the documented cause to check, the tenant control "Set site visibility to public
access for non-production sites" (only tenant admins change it); PAC prints no response body, so the cause is not
confirmed. The mutation API reports command completion only: your project owns authorization, a durable journal,
propagation readback and restoration. Mirage session controls do not grant native site access.

For model-driven Solution scripts, projects can opt into
[web-resource lint](../mirage/docs/model-driven-web-resource-lint.md) with their own ESLint configuration and
dependencies.

## Project commands and editor workflows

Own your npm shortcuts, `.vscode/launch.json` and `.vscode/tasks.json` in the portal project, run with its working
directory and catalogue through the installed `paqvilo` binary. Portal and environment choices, scenario presets,
browser profiles and project tests then stay with their owners. The toolkit repository's launches and tasks are for
working on Paqvilo itself.

A project can map `npm run dev` to `paqvilo lense dev` and `npm run mirage:dev` to `paqvilo mirage dev`, adding its own
`--config`, site, environment and preset options. `mirage dev` already opens the Lense browser with Inspect and Tweaks.
Use `--portals selected` for one target or `--portals all` for a catalogue workflow. If live and local browsers run
together, give them distinct named profiles and debugger ports. A debugger launch attaches to its matching
`--debug-port` after the development task prints its browser-ready message.

Keep the project's validation task pointed at its own tests; core validation stays in the toolkit checkout. A workspace
file can include the project and its external portal and Solution source folders without moving them into Paqvilo.

Packs may contribute deterministic generators, personas, declarative backend rules, expression operators, local
endpoints, shell conventions and parity plans; see [the full contract](../mirage/docs/data-packs.md). Never check live
exports, private identifiers or capture files into the public toolkit.

## Keep a list of workarounds

A repair of the exported portal itself needs no such list: write a [correction](../mirage/docs/corrections.md), which has its
reason beside it, and run `paqvilo mirage corrections --check` in the project's validation. It fails when a correction is
no longer needed. The list below is for everything else.

A project sometimes works around a defect or a gap: a setting that allows a console message, a function that adds a missing
row, a rule that stands in for a plug-in. Keep these in one list, so that somebody removes them when the reason is gone.
A list in prose gets old without a sign, therefore keep it as data and let a test look up each place. An entry says:

- **what** the workaround does,
- **where** it is, by the name of an exported function or by the key of a setting. Do not rely on line numbers: they
  still point somewhere after the code has moved,
- **why** it is needed,
- **what removes it**: the fix, release or decision after which it can go.

```yaml
# docs/workarounds.yml
- id: legacy-widget
  what: Allows the console error of the old widget
  where: { file: tests/allowances.mjs, export: legacyWidgetAllowance }
  why: The exported header still loads the widget
  removeWhen: The header template no longer loads /legacy/widget.js
- id: slow-start
  what: Gives the start three minutes
  where: { file: mirage.project.yml, setting: [startupTimeout] }
  why: The Solutions are read from a network folder
  removeWhen: The Solutions are part of the checkout
```

```js
// tests/workarounds.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

const root = new URL('../', import.meta.url);
const readYaml = async (file) => parse(await fs.readFile(new URL(file, root), 'utf8'));
const entries = await readYaml('docs/workarounds.yml');

test('each workaround has an id of its own', () => {
  assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length);
});

for (const { id, what, where, why, removeWhen } of entries)
  test(`the workaround ${id} is still where the list says`, async () => {
    assert.ok(what && why && removeWhen, 'an entry needs what, why and removeWhen');
    if (where.export) {
      const module = await import(new URL(where.file, root));
      assert.ok(where.export in module, `${where.file} has no export ${where.export}`);
    } else {
      assert.ok(where.setting?.length, 'where needs an export or a setting');
      let value = await readYaml(where.file);
      for (const key of where.setting) value = value?.[key];
      assert.notEqual(value, undefined, `${where.file} has no setting ${where.setting.join('.')}`);
    }
  });
```

The test needs `yaml` as a development dependency of the project. When it fails, the workaround was removed or renamed:
delete the entry or correct its place. For something that is neither exported nor a setting, export it, so that the list can
name it. The key of a list item is its number, counted from 0.

The test finds a workaround that is gone, not a reason that is gone. For an allowed browser message the
[`sourceGuard`](public-api.md#allowances-that-end-with-their-defect) of the allowance tells you that too.

## Classic workflow handlers

A trusted pack can run a classic (XAML) workflow. Export
`workflows: { '<workflowid or uniquename>': async (ctx) => ({ message }) }`. The key is matched case-insensitively
against the workflow id, then its unique name, and wins over the definition's XAML. Without a handler Mirage interprets
designer XAML that lies entirely in its supported subset ([workflows](../mirage/docs/dataverse-api.md#workflows)); any
other definition runs as a placeholder that ends a background job Canceled. `ctx` has `workflow` (a copy of the row),
`target` (`{ logicalName, id, row }`), `caller`, `inputs` (the `InputArguments` as an object), `api` and
`trace(text)`. The handler runs in one store transaction: a throw fails the job (or rejects a real-time request) and
rolls its writes back. Duplicate keys across packs are an error.

In local Power Pages invitation redemption, the `adx_redemptionworkflow` lookup can run an active, on-demand classic
workflow targeting a Contact when the trusted pack registers the handler by exact workflow GUID. Mirage uses its local
portal application user as the caller and supplies the redeemed contact as the target with empty inputs. The workflow
starts after the redemption has committed, as on a hosted site: a background workflow becomes a system job owned by the
application user, a real-time one runs in its own transaction. A failure rolls back the workflow's own writes and keeps
its log, and the redemption, the account and the sign-in stay. A failing real-time workflow also raises the warning
`INVITATION_WORKFLOW_FAILED`; a failing background one ends its system job as Failed. Other workflow configurations
still emit `INVITATION_WORKFLOW_NOT_RUN`.

A handler registered for the id of a Power Pages invitation process (UpdateInvitationCode or Send Invitation) replaces
Mirage's built-in process; see [sign-in and sessions](../mirage/docs/sim-administration.md#sign-in-and-sessions).

## Custom API handlers

A trusted pack can implement its Dataverse custom APIs. Export
`customApis: { '<uniquename>': async (ctx) => ({ outputs }) }`, or `{ '<uniquename>': { handler, pluginType } }`; the
key is the custom API's unique name. The handler implements the custom API and does not define it: the definition comes
from a Solution or a `customapi` row, and without one every call answers "Resource not found". `pluginType` is the full
name of the provisioned plug-in type (for example `Contoso.Plugins.Echo`) used in plug-in messages: the timeout message
and the `Plugin.ExceptionFromPluginExecute` and trace annotations. Without it, the custom API name stands in.

`ctx` has `name`, `inputs` (typed by parameter), `target` (`{ logicalName, id, row }` for a bound call), `caller`,
`origin`, `version`, `api` and `trace(text)`, which records a plug-in trace line (as `ITracingService.Trace` does).
`inputs` holds every declared parameter. An optional one that the caller leaves out has the default of its type: `0`,
`false`, the empty GUID or `0001-01-01T00:00:00.0000000`, and `null` for `String`, `StringArray`, `Picklist`, `Money`,
`Entity`, `EntityReference` and `EntityCollection`. Compare the value, not its presence. The handler runs after parameter
checks, as one store transaction. Its `outputs` fill the response properties by name; an output left out is the native
default. State a row reference as `{ id, logical_name }`; callers get
[the Web API's form](../mirage/docs/dataverse-api.md#custom-apis).

- Throw `{ pluginFault: 'InvalidPluginExecutionException', message, errorCode? }` for a plug-in fault: 400 `0x80040265`
  with its message. A named `errorCode` such as `0x8004F001` is not the top-level code: native carries it in
  `@Microsoft.PowerApps.CDS.ErrorDetails.SubErrorCode` as a signed decimal (`-2147160063`). Without one the SubErrorCode
  is `-2146233088`.
- Any other throw is unhandled: 400 `0x80040224` with the thrown message.
- A handler still running after `pluginTimeoutSeconds` (a simulator Dataverse setting, default `120`, the 2-minute
  sandbox limit) is a timeout: 400 `0x80040224`, with the message naming the plug-in type. Its writes roll back, and its
  expired continuation cannot reach the organization through the SDK/API after the response.

A custom API with no `customApis` entry runs a `pluginTypes` handler (see
[Plug-in type handlers](#plug-in-type-handlers)) when its `plugintypeid` names a plug-in type whose `typename` has one.
That handler is the API's main operation and receives the same `ctx`. A `customApis` entry always wins over the type
handler. The plug-in's name in messages is the type's `typename`.

The plug-in annotations (`Prefer: odata.include-annotations`) follow the native bodies: `ErrorDetails.*`, `HelpLink`,
`TraceText` and `InnerError.Message` for a plug-in fault, and the same without `ErrorDetails` for an unhandled or
timed-out call. An API without a named implementation returns its defaults. If `plugintypeid` names original logic
without a trusted handler or runtime, execution fails explicitly and capability/preflight reports the missing
implementation. Registered extension steps follow `allowedcustomprocessingsteptype`; synchronous SDK calls use the same
main/stage driver and require synchronous local providers.

## Plug-in type handlers

A trusted pack can run the plug-in steps that a Dataverse client registered through the API, and every step of one
plug-in type. Export `pluginTypes: { '<Namespace.TypeName>': handler }`. The key is the exact CLR type name of the
registered type (`plugintype.typename`), matched case-sensitively; the handler is synchronous (an async function is
refused). A type name claimed by two packs is an error.

A step whose type has a handler runs it at its stage, mode and rank, when its message, table and filtering attributes
match. A step on a type with no handler is stored and skipped (`PLUGIN_STEP_PLACEHOLDER`). A handler keyed by the
exported step id (`pluginSteps`) takes precedence over a type handler for that step.

The handler receives the arguments of a `pluginSteps` handler (`step`, `entity`, `operation`, `stage`, `target`,
`record`, `previous`, `preImage`, `postImage`, `identity`, `changedAttributes`, `sharedVariables`, `reject`, and the
organization service `service` / `organizationService(userId)`, see
[model a write](../mirage/docs/dataverse-plugins.md#model-a-write)) and also `context`, an IPluginExecutionContext-like
object:

- `MessageName`, `PrimaryEntityName`, `PrimaryEntityId`, `Stage`, `Mode` (0 or 1), `Depth` (1 at the top, one more for
  each nested handler write, a workflow's writes included) and `InitiatingUserId`.
- `UserId`: the step's impersonated user when it names one, else the initiating user.
- `InputParameters`: `Target` for Create, Update and Delete; `Targets` for bulk messages.
- `OutputParameters`: `id` for a PostOperation Create.
- `PreEntityImages` and `PostEntityImages`: the registered images, keyed by alias, limited to their attributes.
- `SharedVariables`: the same object as the `sharedVariables` argument.

`context` is a copy, except `SharedVariables`. Changes to `context.InputParameters` are applied to the operation: a
`Target` that you change before the write is what gets saved. You can also return `{ target }` to change a PreOperation
Create or Update, or throw.

- `sharedVariables` is the operation's shared variables collection as a plain object, the one argument that is not a
  copy. What a handler sets there is what later steps and stages of the same operation receive, JavaScript or CLR
  (`IPluginExecutionContext.SharedVariables`). The request `tag` value is restored before each later step, so a
  handler's change to it is not seen.
- A thrown error is the plug-in fault: 400 `0x80040265` with its message. Its `SubErrorCode` annotation is
  `-2146233088`. The write rolls back.
- An asynchronous (mode 1) step runs after commit through the same queue as the exported ones. While the Dataverse API
  is on, each run also writes an asyncoperation system job (operation type System Event): Completed with status
  Succeeded, or Failed with the handler's message. A succeeded job is removed when its step has `asyncautodelete`. The
  job is written in the run's own transaction, so the portal response does not change.
- `trace(text)` on a plug-in handler's arguments (and `context.trace` for a `pluginTypes` handler) records a trace line.
  With `organization.plugintracelogsetting` 2 every handler or CLR run writes a plugintracelog row with its trace lines
  (`messageblock`), type, message, depth and duration; 1 writes only failed runs, with `exceptiondetails`; 0 writes
  none. The diagnostic row survives business rollback, including a failed Custom API main operation.

## Dataverse message handlers

A trusted pack can answer an add-on message or an internal message of Dataverse that the simulator registers. Export
`dataverseMessages: { '<MessageName>': async (ctx) => body }`. The key is the exact message name, matched
case-sensitively. A handler replaces the simulator's own behaviour for that message. A handler for another registered
message, such as `RetrieveTimestamp`, is never called. Without one, the message runs its simulated
behaviour where it has one; otherwise it answers its documented default error.

`ctx` has `name`, `args` (the request body merged with the URL parameters), `target` (`{ logicalName, id, row }` for a
bound call, `null` otherwise), `caller`, `user`, `origin`, `version` and `api`. Return an object to set the response
body (the `@odata.context` is added); return `undefined` for 204 No Content. Two packs naming the same message is an
error. A key that no simulated message registers fails the start:
`Data pack <id>: dataverseMessages names unknown message <Name>`. Other registered messages, such as `Merge` or
`SendEmail`, call no pack handler and keep their own behaviour. The start reports such a handler with the warning
`PACK_MESSAGE_HANDLER_UNUSED`.

Some messages are marked "For internal use only" in Microsoft Learn. The simulator registers them with their native
signature, so they appear in `$metadata`. Without a pack handler they answer 501 `NotImplemented` with inner code
`0x80040216` and the message `<Name> is for internal use only and is not simulated.` Live Dataverse may answer these
messages differently.
