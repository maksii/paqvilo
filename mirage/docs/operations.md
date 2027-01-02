# Server logic and cloud flows

Mirage inventories exported operations automatically: portal server logic, cloud-flow consumers, matching enhanced
site records in selected Solutions, Solution workflow definitions and Solution plug-in steps. Review their source,
route, access and local behaviour at `/_sim/#operations` on the administration address (`adminUrl`). Mirage never
forwards a definition to Power Automate; to compare with the platform, compare run and action traces and resulting
data from an authorized environment running the same export.

## Choose local behaviour

| Mode                    | Result                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| Placeholder             | HTTP 501 identifies an operation without a supported local implementation                          |
| Supported exported flow | Runs the imported actions for a Power Pages Request or a supported activated Dataverse row trigger |
| JSON mock               | A response body and status for success, empty, validation or failure scenarios                     |
| Exported server logic   | Explicitly runs exported JavaScript against the local data store                                   |
| Project provider        | A trusted pack handler for business logic or unsupported integrations                              |
| Disabled                | Deliberately skips the flow or exact action and keeps a trace of that choice                       |

Save a behaviour for an operation and call its exported route from the portal; **Use source default** removes the
override. Overrides change simulation state only; they never deploy the source or activate an online flow.

- A discovered flow defaults to exported only when its trigger is supported, it has a portal consumer route or a
  Dataverse trigger, and every connector call (a Dataverse trigger included) resolves to a bound connection; otherwise
  it stays a placeholder. A manual, HTTP Request or Recurrence flow without a consumer therefore needs an explicit
  exported choice before `POST /_sim/api/flow-runs` or its trigger host runs it. Unsupported expressions,
  connectors and execution settings need an exact per-action mock or disabled choice.
- An unlinked workflow stays visible and accepts a local mock or disabled choice without an invented route or role
  grant; configuration alone never invokes it. A supported activated Dataverse row trigger with an explicit backend
  profile runs without a portal consumer; a Power Pages Request workflow needs its consumer export for its route and
  web-role binding, and those role checks still apply when the response is mocked.
- Plug-in steps run through the local CRUD stages, not a URL. Each step can take a target-field mock, a validation
  rejection or a trusted handler; see [Dataverse plug-ins](dataverse-plugins.md).

### Default modes

A default sets the mode of an operation at every start, without a startup profile and without a choice in `/_sim/`.
Use the operation keys that `GET /_sim/api/operations` lists.

```yaml
defaults:
  mirage:
    operations:
      cloud-flow:11111111-1111-4111-8111-111111111111: { mode: exported, activation: local-enabled }
      plugin-step:22222222-2222-4222-8222-222222222222: { mode: placeholder }
```

A data pack declares the same map as its `operationDefaults` export. A standalone project sets `operations` at its
root. The first of these that names an operation wins, with its whole entry:

1. a choice in `/_sim/` or its API (kept in the state);
2. `operations` of the startup profile;
3. the `operations` setting;
4. `operationDefaults` of the packs;
5. the built-in default.

- A key starts with `cloud-flow:`, `plugin-step:` or `server-logic:`. `mirage inspect`, `init --check` and every start
  refuse another key, and an unknown mode, and name the setting with the profile, group or service it is in.
- `activation: local-enabled` starts a flow that the Solution exports as Draft.
- A plug-in step with the mode `placeholder` does not run, so a declarative rule that names it in `pluginSteps` runs in
  its place. The step needs no dummy handler.
- An item of `GET /_sim/api/operations` has `configurationSource` (`profile`, `site` or `pack`) when one of them set its
  mode. **Use source default** removes only the choice made in `/_sim/`; the defaults apply again.
- A default that names an unknown operation is a warning (`OPERATION_DEFAULT_UNKNOWN`), because one default can serve
  several sites. A mode the operation cannot run stops the start when it comes from the setting. From a pack it is
  ignored with `OPERATION_DEFAULT_UNAVAILABLE`.
- Sites that share an organization share these modes. Different values for one operation stop the start.

### Name a plug-in step

A plug-in step can be named by what it is registered for instead of its GUID: the plug-in type, the message and the
table, with `/` between them.

```yaml
defaults:
  mirage:
    operations:
      plugin-step:Contoso.Orders.StampOrder/Create/x_order: { mode: placeholder }
      plugin-step:Contoso.Orders.Notify/x_SendNotice/none: { mode: disabled }
```

- The type is the full class name without its assembly. The table is `none` for a step without one. Letter case does not
  matter.
- `GET /_sim/api/operations` lists the name of each step as `namedKey`, next to its `key`.
- The name works in `operations` of the setting, startup profiles, operation groups and companion services, in
  `operationDefaults` of a pack, in `PATCH` and `DELETE /_sim/api/operations`, and without `plugin-step:` in
  `pluginSteps` of a [declarative rule](data-packs.md#plug-ins). A choice in `/_sim/` is stored under the GUID.
- A name that several registered steps have, such as two stages of one type, stops the start and lists their GUIDs. Use
  the GUID there. When a later change of the sources makes a name mean several steps, its setting no longer applies
  and a rule with that name refuses its writes.
- One map cannot give the same step different settings under its name and its GUID.
- A name that no step has is an unknown operation, as an unknown GUID is. In a rule it is the warning
  `PLUGIN_RULE_STEP_UNKNOWN`.
- `pluginSteps` handlers and `pluginRuntimes` of a pack keep the GUID. A handler for a class is one in `pluginTypes`.

### Choose the mode of a step by record

One step often holds several branches, and only some of them run locally. `cases` of its entry choose the mode for each
record. In this example the step handles every `x_request`. Requests of kind 3 and 4 run the real code, and a rule of
the pack models the other kinds:

```yaml
defaults:
  mirage:
    operations:
      plugin-step:Contoso.Requests.HandleRequest/Create/x_request:
        mode: placeholder
        cases:
          - { when: 'x_kind in (3,4)', mode: clr }
```

```js
// A rule of the pack's preset: it applies to the kinds that no case gives to the real code.
{ id: 'handle-request', entity: 'x_request', operations: ['create'],
  pluginSteps: ['Contoso.Requests.HandleRequest/Create/x_request'], set: { x_status: 1 } }
```

The cases are tried in order and the first that matches decides. Without a match the `mode` of the entry applies. All
conditions of one case must hold, and a case needs at least one:

| Condition            | Matches when                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `when`               | the record meets the filter, written as the `when` of a [declarative rule](data-packs.md#plug-ins)     |
| `targetHas: [x_a]`   | the Target has every listed column, also with an empty value                                           |
| `targetLacks: [x_a]` | the Target has none of the listed columns                                                              |
| `message`, `stage`   | the step is registered on that message or at stage 10, 20 or 40, for a list that several entries share |

A case has the `mode` of its records, and for `mock` its own `status` and `body`.

- **What `when` reads.** The record as it will be written: the columns of the Target over the stored row. An Update that
  does not send `x_kind` is decided by the stored value, and a Delete by the deleted row. The write has loaded that
  row, so a case reads nothing more. An empty column meets `eq null` and no other comparison, `ne` included.
- **When it is decided.** Once for each record, before the first step of the stage runs. A step at stage 40, or an
  asynchronous one, is decided after the PreOperation steps and before the rules. Its stage, its rules and its job keep
  that choice, also when something changes the column afterwards. In a bulk request the steps of every record are decided
  before the steps of the multiple message run, too.
- **Rules.** A rule that names the step in `pluginSteps` stands aside for exactly the records whose case runs the step.
  For the others it applies. A rule on another table than the step always applies, which a start reports as
  `PLUGIN_RULE_STEP_CASES_UNUSED`.
- **Unchanged.** The order of the steps, their transactions and the waits for rows are those of a step without cases.
- **Messages.** Create, Update, Delete, CreateMultiple and UpdateMultiple. For a multiple message each record is
  decided on its own. A step registered on the multiple message itself runs once, so Targets that choose different
  modes are refused with 501 `LocalPluginCaseMixed`. For an asynchronous step its job fails instead and the records stay
  written, whatever other steps are registered.
- **Filtering attributes.** A refusal counts only where the step runs. A step that its filtering attributes leave out
  refuses nothing. When an earlier step adds a column of the filter, the step runs with the case of the record as it was
  before that step.
- **Assembly.** A case with `clr` needs what a step with `clr` needs, and a stale build has the same finding. Without an
  assembly the setting stops the start, and a pack's whole entry is ignored with `OPERATION_DEFAULT_UNAVAILABLE`, so the
  rule then applies to every record.
- **Errors.** A condition that cannot be evaluated refuses the write with
  `LocalPluginCaseFailed`, because the default could skip the code that checks the record. For an asynchronous step its
  job fails with that code and the record stays written, unless a rule that names the step has to know the case. A step
  that the request bypasses refuses nothing.
- **Web hooks.** An entry replaces the delivery of a web hook step, and no case can choose the delivery.
- **The whole entry wins.** A choice in `/_sim/` for the step replaces its cases too. Its form keeps them unless you
  clear **Keep the cases by record**. `operations set KEY --mode MODE` drops them, so that the mode is for every record.

To see what ran, read the diagnostics: each execution has a `PLUGIN_STEP_CASE` with the case and its condition, and real
code adds `PLUGIN_STEP_CLR_EXECUTED`. In a trace the step span has `case` and `caseCondition`. They name the condition
and no value of the record. `mirage inspect` lists such a step as `PLUGIN_STEP_BY_RECORD`, and the start summary counts
it as `by record`.

A start and `mirage inspect` report a case that no record can meet (`PLUGIN_STEP_CASE_UNREACHABLE`: another message or
stage, a column in both lists, a repeated condition) and a column that the table does not have
(`PLUGIN_STEP_CASE_COLUMN_UNKNOWN`).

### Operation groups

A group is a named set of operation modes and plug-in rule switches. Startup profiles and companion services list the
groups they use, so the maps are written once:

```yaml
sites:
  portal:
    source: portal
    environments: { dev: https://portal-dev.example.com }
    mirage:
      operationGroups:
        no-mail:
          operations:
            plugin-step:22222222-2222-4222-8222-222222222222: { mode: disabled }
          pluginRules: { record-mail: true, send-mail: false }
      profiles:
        team-a: { operationGroups: [no-mail] }
        team-b:
          operationGroups: [no-mail]
          operations:
            cloud-flow:11111111-1111-4111-8111-111111111111: { mode: mock }
```

A profile's own `operations` and `pluginRules`, inherited ones included, win over its groups. Two groups that set one
key differently are refused unless the profile sets that key. An unknown group is refused with the list of groups.

`pluginRules` of a profile switches declarative rules on or off while that profile runs. The state keeps the rules' own
flags. A rule switched in `/_sim/` keeps that choice, and a companion service controls its own rules while it runs. An
unknown rule or operation of a profile or a service, from a group or its own, stops the start. The error names the
profile or service, the key and close matches.

A rule with `pluginSteps` stands aside while all those steps run, so a switch for it changes nothing then.
`mirage inspect` lists such switches as `SETTING_WITHOUT_EFFECT`, with the profiles and services that set them. It lists
a rule only when the switch has no effect in any of them, and only for rules of the startup preset.

A separate persona runtime starts with the `operations` setting and the pack defaults. It does not take over the
`operations` and `pluginRules` of the startup profile.

### Change several operations at once

`PATCH /_sim/api/operations` on both hosts changes the operations it names and keeps
every other override. The administration token applies as for the other writes.

```json
{
  "operations": { "cloud-flow:<id>": { "mode": "placeholder" }, "server-logic:<id>": null },
  "uploadedAssemblies": "placeholder"
}
```

- `operations` maps an operation key to its override; `null` resets it. An unknown key (404), an invalid override (400)
  or a mode the operation cannot run (409) refuses the whole request.
- `uploadedAssemblies` sets the mode of every plug-in step that runs an
  [uploaded assembly](dataverse-plugins.md#uploaded-assemblies-run-by-default): `clr`, `placeholder`, or `default` to reset
  them. Steps with a pack handler or a web hook are not changed. A step that cannot take the mode (disabled in the
  export, unsupported) is listed in `skipped` with its `reason`. An entry in `operations` wins.

The answer is `{ ok, applied: [{ key, mode }], skipped: [{ key, reason }] }`, where `mode` is the mode after the change.

### From the command line

`paqvilo mirage operations` lists and changes the operations of a running runtime, on both hosts. Select the runtime
with the catalogue site (`--config`, `--site`), with `--project FILE` or with `--origin http://127.0.0.1:PORT`.

```sh
npx --no-install paqvilo mirage operations list --site portal --kind plugin-step --json
npx --no-install paqvilo mirage operations set cloud-flow:11111111-1111-4111-8111-111111111111 --mode placeholder
npx --no-install paqvilo mirage operations set --uploaded-assemblies placeholder
```

- `list` shows each operation's effective `mode` and what chose it. In JSON `modeSource` is `state` (a choice in `/_sim/`,
  its API or this command, or a running companion service), `profile`, `site` (the `operations` setting), `pack`,
  `uploadedAssemblies` (that setting) or `default`. `--kind` is `cloud-flow`, `plugin-step` or `server-logic`.
- `set KEY --mode MODE` changes one operation and keeps its mock answer, action choices and activation, but not the
  [cases](#choose-the-mode-of-a-step-by-record) of a step. `default`
  removes the choice, so the next source in [the order above](#default-modes) applies again.
- `set --uploaded-assemblies clr|placeholder|default` changes only the steps that run an uploaded assembly. Steps that
  cannot take the mode are listed in `skipped` with the reason.
- An unknown key, kind or mode is refused and names the closest one. A mode the operation cannot run is refused with the
  runtime's reason. Nothing is changed then.

The command changes the runtime's state only, never the sources or a live environment.

## Execution boundary

Imported routes keep their exported web-role checks, and local data access applies the current identity and table
permissions. Exported server logic can query and change local records through the supported Dataverse helpers; writes
need a verified HTTP write request and the native CSRF checks, and Liquid helper calls stay read-only. Workers and
interpreter budgets bound execution time but are not a sandbox for untrusted code: enable exported code only from
sources you trust.

Server logic reaches the host only through these bridges. A bridge whose host service is absent answers status 501
with `ServerError: true`, never success.

For HTTP invocations, `Server.Context.Url` carries the full local request URL and `Server.Context.Headers` carries
request headers with credential values redacted.

| Bridge                                                                           | Local behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Server.Connector.Dataverse.InvokeCustomApi(httpMethod, url, payload)`           | Runs the custom API through the operation registry (unbound `name`, or `set(id)/Microsoft.Dynamics.CRM.name`; function parameters as inline literals) as the principal below. A bound row must be readable by the signed-in contact, else 403. Answers the server-object envelope (`StatusCode`, `Body`, `IsSuccessStatusCode`, `ReasonPhrase`, `ServerError`, `ServerErrorMessage`, `Headers`).                                                                                    |
| `Server.Connector.CloudFlow.TriggerAsync(flowId, payload)`                       | Runs the site's cloud flow like `/_api/cloudflow/v1.0/trigger/<guid>` and answers the [flow API](#power-pages-flow-api)'s status and body in the envelope (a refusal, a run that ended without its Response and a Response status alike), with its web-role check. The payload carries `siteId` (the site's `Portal.id`), `siteUrl` (the local site origin, no trailing slash) and `userId` first. A flow without a Response answers 202 with an empty `Body`, reported as success. |
| `Server.Connector.HttpClient.GetAsync/PostAsync/PutAsync/PatchAsync/DeleteAsync` | Contract: the URL is rewritten by the connections' `settings.rewrites`, and only a loopback target is called (no redirects). Any other host gets [the answer of an unreachable target](#outbound-calls-of-server-logic) and records `SERVER_LOGIC_HTTP_REFUSED`.                                                                                                                                                                                                                    |
| `Server.Logger.Log/Warn/Error`                                                   | Lines go to the diagnostics stream (`SERVER_LOGIC_LOG`) with the operation id (`Server.Context.ActivityId`).                                                                                                                                                                                                                                                                                                                                                                        |
| `Server.EnvironmentVariable.get(name)`                                           | Non-secret effective values; see [environment variables and secrets](deployment-profiles.md#environment-variable-types-effective-values-and-secrets).                                                                                                                                                                                                                                                                                                                               |

### Reproduce a hosted Server Logic call

Server logic answers as a hosted site does: `requestId`, `success`, `serverLogicName`, and `data` or, on a failure,
`error`. `error` is a text that does not say why the call failed. Find the reason in the diagnostics of
[`/_sim/`](sim-administration.md), as a finding with the name of the server logic:

| Finding                                                             | Reason                                                                                 |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `ServerLogicFailed`, `ServerLogicTimeout`                           | The exception of the code, a missing function or the time limit                        |
| `SERVER_LOGIC_TIME_LIMIT`                                           | The local limit that ended the run. The text of the answer names the limit of the site |
| `SERVER_LOGIC_NOT_FOUND`                                            | The export has no active server logic with the name                                    |
| `SERVER_LOGIC_NAME_MISSING`                                         | The address ends after `/_api/serverlogics/`                                           |
| `SERVER_LOGIC_UNSUPPORTED`                                          | The site is in live mode. The call is neither run nor forwarded                        |
| `MissingPortalRequestVerificationToken`, `HttpAntiForgeryException` | A write without a valid token                                                          |
| `SERVER_LOGIC_CUSTOM_API_REFUSED`                                   | Why `InvokeCustomApi` was refused. The connector's own text is a general one           |

A server logic without a local handler (501), a disabled one (503) and a mock with a failure status keep their own status
and say why in `error`. No hosted site sends those answers.

Mirage runs only the operations you enable locally.

- Parse the HTTP response first. On success, `data` is the string returned by the handler. Parse it again if it
  contains JSON and check the application's result. A returned `{ "ok": false }` can arrive with HTTP 200 and
  `success: true`. An uncaught exception produces a generic 400. Use the request ID to investigate.
- Use flat names when you plan to download the site with PAC. Hosted routing keeps the full name after
  `/_api/serverlogics/`, including a trailing slash. Repeated query values are comma-separated. Prefer arrows or named
  functions. The observed source check rejects `function (` even inside a string literal.
- Check `IsSuccessStatusCode` before parsing a Dataverse response. Hosted reads return a JSON string in `Body`.
  Create and update return 204 with an empty body. Read the ID from `Headers.entityId`. A create answers no column, also
  not one that the visitor may read. Its headers are the same whether or not the visitor may read the written column. Only
  on a site with the standard data model the create answer has no `Expires` header (recorded, two runs on each site).
- Site column permissions do not apply to the connector: `RetrieveRecord` returns a column that the Web API refuses to the
  same visitor with 403 `90040101` (recorded, two runs on each site). Leave such a column out of `data`.
- `RetrieveMultipleRecords` never applies `top` of FetchXML: it returns all matching rows (recorded, two runs), and [`mirage inspect`](bootstrap-and-sources.md) names such a query. `top` beside `page`, `count` or
  `returntotalrecordcount` answers 500. Use `count`, or OData `$top`.
- Write the query without a leading `?`. `?$select=x_name` answers 400 `The ?$select query parameter is not supported`.
  A `?` before `fetchXml` or in `RetrieveRecord` was not recorded. Mirage ignores it.
- On a hosted failure `Body` and `Headers` are null. Read `ReasonPhrase` or `ServerErrorMessage`. This was recorded for
  reads. For writes and custom APIs the null `Headers` were not recorded: Mirage assumes the same shape.
- The connector needs table permissions, but no `Webapi/<table>` site setting (recorded, two runs).
- For a Custom API, start with an unbound action. The demo returned 400 for an unknown API, 403 for a bound POST
  without a create grant and 404 for an absent target. One collection-bound action returned 500. To reproduce
  that error, list only affected actions in `observed.serverLogicCollectionActionErrors`. Other registered actions
  still run. Verify the binding and deployed metadata on your site. Mirage does not reproduce the site's metadata
  cache lifetime.
- The plug-in receives the visitor separately from the executing Dataverse user. Use `IsPortalsClientCall` and
  `PortalsContactId` in the plug-in context or `isPortalsClientCall` and `portalsContactId` in a pack handler.
  A contact ID passed in a request body cannot establish the caller.

#### Calls that a hosted site refuses

These answers of `/_api/serverlogics/<name>` were recorded, two runs each.

| Call                                                             | Status | `error`                                                 |
| ---------------------------------------------------------------- | ------ | ------------------------------------------------------- |
| The server logic has no web role, or none that the caller holds  | 403    | `User does not have permissions to invoke Server Logic` |
| The server logic is deactivated, or no server logic has the name | 404    | `Server Logic not found in Dataverse`                   |
| `HEAD` or `OPTIONS`                                              | 406    | No body and no content type                             |
| The file has a syntax error, or uses the `delete` operator       | 400    | `Exception occurred while processing this request`      |

The Liquid tag `{% serverlogic name: 'x_logic', operation: 'get', output: r %}` leaves the page at 200 and lets it render
on. Its output says what happened (recorded, two runs):

| Tag                                                                                            | `r.success` | `r.status_code` |
| ---------------------------------------------------------------------------------------------- | ----------- | --------------- |
| The function returns                                                                           | true        | 200             |
| No `operation`                                                                                 | false       | 400             |
| No web role, or none that the visitor holds                                                    | false       | 403             |
| Unknown name, or a deactivated server logic                                                    | false       | 404             |
| The function throws or does not exist, or the file has a syntax error or the `delete` operator | false       | 500             |

- After a failure `r.data` and `r.raw_result` are empty. The reason is in the diagnostics.
- When the function returns a JSON object, read its members: `{{ r.data.total }}`. `{{ r.data }}` prints nothing, and
  `{{ r.data | escape }}` prints a Liquid error, because the object is no text. `r.raw_result` is the returned text.
  `r.data` for any other result was not recorded.
- A tag without `operation` was recorded for a visitor who holds the web role. Mirage checks the web role first.
- A deactivated server logic stays off when a Solution in `solutionRoots` has an active copy of it.
- The `delete` operator was recorded inside the called function. Mirage takes it as a rule for the file: one operator
  anywhere stops every function, and `SERVER_LOGIC_DELETE_REFUSED` names the file and the line. Set the property to
  `undefined`, or copy the object without it. Mirage does not count the word in a text, a comment or a name, such as
  `map.delete(key)`. Those cases were not recorded.
- Microsoft's documentation names more restricted words than `delete`. What a site does with those was not recorded, so
  Mirage runs them. Test such a file on your site.

If a child read or expansion fails with `9004010D` and `0x80040216` through a Parent permission on a Contact-scoped
table, compare the same read using `fetchXml=` plus the encoded XML. Table permissions still apply. Only configure
`observed.serverLogicParentODataError` for child tables where you have reproduced this particular failure.
Our demo returned successful reads, so this model is opt-in. See Olashyn's
[Server Logic examples](https://olashyn.dev/server-logic-the-good-the-bad-the-ugly/) and
[Custom API findings](https://olashyn.dev/server-logic-custom-apis/) for the site differences.

### Server logic site settings and principal

- `ServerLogic/Enabled` false refuses every call with 403 `ServerLogicDisabled` (`SERVER_LOGIC_DISABLED`).
- `ServerLogic/AllowedDomains` and `ServerLogic/AllowNetworkingToAllDomains` decide which hosts `HttpClient` may call; see
  [outbound calls](#outbound-calls-of-server-logic).
- Time limit: a local run defaults to 5 seconds. The simulator option `serverLogicTimeoutMs` (milliseconds, a finite
  number above 0, else a `TypeError`) replaces the default. The applied limit is capped at
  `ServerLogic/TimeoutInSeconds` (default 120, at most 240) and never below 100 ms; a site value above the local limit
  records `SERVER_LOGIC_TIMEOUT_LOCAL` (info).
- A run stopped at the limit answers HTTP 400 with `Script execution timed out after N seconds`, as a hosted site does.
  The message uses the site's limit. The worker still stops at its shorter local limit, which the finding
  `SERVER_LOGIC_TIME_LIMIT` (warning) names. If a recording shows
  a shorter platform deadline, set `observed.serverLogicTimeout: { seconds: 120 }` to cap the site setting.
  Optionally include `flowPayloadBytes` in that object to reproduce a `TriggerAsync` flow with an HTTP 200 response whose
  caller times out. Use the first failing UTF-8 payload size you measured, before adding portal fields.
  The simulation keeps the successful flow run and ends the caller immediately, without a two-minute wait.
  No payload threshold is assumed by default.
- `InvokeCustomApi` never runs as SYSTEM. Under enhanced authorization it runs as the visitor's mapped Dataverse user
  when there is one; otherwise as the site's application user: the observed one
  (`observed.portalApplicationUserId`) when that row exists, else a local application user `# Portals-<site name>`
  (the website record's name without a trailing ` - <subdomain>`) created once with System Administrator standing in
  for the native Portal Application User, Service Writer and Service Deleter roles.
- The capability record `serverLogic` lists Dataverse, InvokeCustomApi, CloudFlow, Logger, EnvironmentVariable and
  site settings at `behaviour`, HttpClient at `contract`.

### Outbound calls of server logic

The two site settings are checked against the host in the code, before any local rewrite (recorded for `GetAsync`, two
runs for each row):

| Site settings                                                      | Allowed hosts                          |
| ------------------------------------------------------------------ | -------------------------------------- |
| None                                                               | Every host, also over plain `http`     |
| `ServerLogic/AllowedDomains` alone                                 | **Every host: the list has no effect** |
| The list and `ServerLogic/AllowNetworkingToAllDomains` = `false`   | The listed domain and its subdomains   |
| `ServerLogic/AllowNetworkingToAllDomains` = `false` without a list | None                                   |

Not recorded, so Mirage lets the list restrict them: a list beside `ServerLogic/AllowNetworkingToAllDomains` = `true`, and
a list alone for `PostAsync`, `PutAsync`, `PatchAsync` and `DeleteAsync`. A hosted site may allow these calls.

To restrict the calls of your site, set both. The letter case of the host does not matter. One listed domain was
recorded. Mirage separates several with a comma or a semicolon.

A call never makes the server logic fail. Read the connector's envelope:

| Call                               | `StatusCode` | `ServerErrorMessage`                                                                   |
| ---------------------------------- | ------------ | -------------------------------------------------------------------------------------- |
| The target answers, also with 404  | Its status   | null, and `ServerError` is false. Check `IsSuccessStatusCode`                          |
| Refused by the settings, or no URL | 0            | `Error executing GET request to '<url>': Request to URL '<url>' is not allowed`        |
| The target cannot be reached       | 0            | `Error executing GET request to '<url>': An error occurred while sending the request.` |

With `StatusCode` 0, `ReasonPhrase`, `Headers` and `Body` are null. Only `GetAsync` was recorded: Mirage puts the other
methods into the same sentence. `IsBinaryBody` is always false in Mirage. Its value for a binary body was not recorded.

**Mirage has a limit of its own.** Whatever the site settings say, it calls only a loopback service that a connection
rewrite names. Any other host answers as a target that cannot be reached, although a hosted site would call it. The
findings tell the cases apart and name the server logic and the host:

| Finding                            | Reason                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `SERVER_LOGIC_HTTP_DOMAIN_BLOCKED` | The site settings refuse the host, or the text is no URL. The message says when that was not recorded |
| `SERVER_LOGIC_HTTP_REFUSED`        | Only Mirage refuses the host: declare a rewrite to a local service                                    |
| `SERVER_LOGIC_HTTP_FAILED`         | The declared local service did not answer                                                             |

## Cloud flows

Imported definitions run in a bounded local interpreter. This local queue and interpreter are not the Power Automate
scheduler or its retry service.

### Triggers

| Trigger                                                           | Local behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Power Pages Request                                               | Runs from its portal consumer through the [Power Pages flow API](#power-pages-flow-api). The flow runs with whatever was sent, as on a hosted site. When the trigger's declared schema does not accept the input, the warning `FLOW_TRIGGER_SCHEMA_MISMATCH` names the flow and the reason, once for each cause. A run that waits before its Response holds the request, on the runtime clock, until the resumed run answers its Response or ends, for up to 120 seconds after the request arrived; then the request answers 400 `BadGateway`, the run continues and its Response action fails the run. Without the run store the request answers 202 `Default`.                                                                                       |
| Manual (`Button`)                                                 | Runs as a child flow or on demand (`POST /_sim/api/flow-runs`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| HTTP Request (`kind: Http`)                                       | On demand through `POST /_sim/api/flow-triggers/<flowId>`; its callback URL is served only locally. Runs as a child flow too, whoever may trigger it. The body is checked against the schema only with `operationOptions: EnableSchemaValidation` (400 `InvalidRequest`), as for [Schema Validation](https://learn.microsoft.com/en-us/azure/connectors/connectors-native-reqres#add-a-request-trigger); Button triggers always check it. The caller waits up to 120 seconds for the Response, also when the run waits before it; then it gets 504 `ResponseTimeout`, the run continues and its Response fails. A flow without a Response answers 202 at once. [Who can trigger the flow](#who-can-trigger-an-http-flow) follows the exported trigger. |
| `Recurrence`                                                      | Runs on the runtime scheduler once the flow has the exported choice and explicit local activation (rules below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Dataverse row trigger                                             | Added, modified, deleted and combined messages, Organization scope, scalar submitted-column selection and saved-row OData filters (rules below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Dataverse "When an action is performed" (`BusinessEventsTrigger`) | Each committed run of the named custom API (`catalog`, `category`, `entityname`, `sdkmessagename`; `entityname` `none` for an unbound action) stages a durable job that starts a run (trigger type `Automated`) with body `{ InputParameters, OutputParameters }`. A rolled-back action starts nothing. A trigger without `catalog` and `category` matches by action name. Otherwise the Solution's Dataverse "Catalog" and "Catalog Assignment" rows (`catalog`, `catalogassignment`) must assign the action to that category; when no `catalog` row is loaded it matches by action name and records `FLOW_TRIGGER_CATALOG_UNCHECKED`.                                                                                                                |
| Connector webhook or polling trigger                              | Contract, only when a pack `flowTriggers` export hosts its connector operation: subscribed on activation, a run per `fire(body)`, a polling `poll()` at the recurrence `frequency` and `interval` from `startTime` (a schedule does not apply), unsubscribed when the flow is disabled or the runtime closes.                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Without a host, another connector trigger answers `Unsupported trigger <type>/<operation> (<connector>; no pack
flowTriggers entry hosts it); configure an explicit flow mock or disable it.` Request triggers with splitting,
concurrency, recurrence, operation options or unsupported inputs are explicit capability errors. An HTTP Request trigger
accepts `runtimeConfiguration.secureData` for `outputs` only ([secure outputs](#flow-runs-waits-and-approvals)). A Dataverse row
trigger accepts `runtimeConfiguration.concurrency.runs` (1–100) and no other `runtimeConfiguration`: its committed-event
runs are durable jobs started one at a time, though a run that waits (a `Wait` or approval) does not hold the next.

**Activation.** Draft or unknown activation stays inactive. **Explicitly activate this source locally** (or
`{ mode: 'exported', activation: 'local-enabled' }` through `PATCH /_sim/api/operations/<key>` or
`PATCH /_sim/api/config`) records a local override without altering the export or the online flow. Both hosts
re-synchronize the Recurrence and connector trigger hosts at startup and after every override, so the flow is scheduled
at once. The `flow-triggers` capability record is part of the host registry.

**Recurrence.** `frequency` Second to Month, `interval`, optional `startTime`, `timeZone` and `schedule`. `timeZone` is
an IANA name resolved through Intl, or a Windows id mapped through the Unicode CLDR 45 windowsZones table (territory
001, `mirage/lib/windows-time-zones.mjs`); any other id is refused by name (`Coordinated Universal Time` reads as UTC).
A `startTime` without `Z` or an offset is wall-clock time in that zone. `schedule` takes `hours` and `minutes` (Day,
Week, Month), `weekDays` (Week) and `monthDays` (Month, `-1` for the last day); a schedule on another frequency or an
unknown key is an error. With a schedule, or a non-UTC zone on Day, Week or Month, occurrences are wall-clock times in
the zone across daylight-saving changes, no sooner than `startTime`, with unset parts taken from `startTime` (or the
moment the host was armed); otherwise occurrences follow `startTime` in whole intervals. Missed occurrences are not
back-filled.

**Row triggers.** Without select columns every update starts a run, also one with the old value or with an empty body `{}`. With
select columns an update starts a run when it writes one of them, also with its old value; added and deleted rows start one anyway.
A trigger condition that is not met, and a change set that is rolled back, start none (all recorded 2026-12-24, two runs, for the
scope Organization). A lookup counts by its logical name, also when it is cleared or bound to the same row again (recorded the same
way); customer and owner columns follow it here, not recorded. Rows written while the flow is off start no run
later (recorded the same way). A row that was deleted before its creation was processed started no run, seen once; Mirage runs the flow. Other ownership
scopes, runAs and unsupported source settings are reported unsupported. A row-triggered run can succeed without an
HTTP Response; a request-triggered run cannot invent one. The trigger body has the column values of the saved row, so
`triggerOutputs()?['body/_<lookup>_value']` reads the lookup id. What synchronous plug-in steps wrote is in it, by a
PreOperation step into the row and by a PostOperation step that updates the row, while `_modifiedby_value` stays the user who wrote
the row. As recorded 2026-12-24 and 2027-01-01, two runs each:

- It has no empty columns, no `@odata` names and no formatted values. The only annotation is the `lookuplogicalname` of a lookup.
- It adds `_<lookup>_type` (the entity set), `_statecode_label`, `_statuscode_label`, `ItemInternalId` (the id), `SdkMessage`,
  `RunAsSystemUserId` and `RowVersion` (a text). It has no `versionnumber`, `timezoneruleversionnumber` or `_owninguser_value`.
- For a deleted row it is only the id column, `ItemInternalId`, `SdkMessage` and `RunAsSystemUserId`.

Filter rows read the same row; that they see what a step wrote is not recorded. `RunAsSystemUserId` is the flow owner here. Labels of
other choice columns are not recorded and not added. A hosted trigger also has the `headers` of its callback request; Mirage has
none. A row that a visitor adds in the create dialog of a subgrid, or in another basic form with a parent in its address, is
created and then updated, so a flow for a modified row starts too, and a flow for an added or modified row starts twice. The
Update is recorded ([Parent in the address of a basic form](forms-lists-parity.md#submission)); a flow that listens to it is
not.

A trigger for added rows only (`message` 1) with select columns never runs. Power Automate turns the flow on, but its subscription
fails with `0x80040203` (recorded 2026-12-24, two runs). Mirage reports `FLOW_TRIGGER_SUBSCRIPTION_FAILED` with that text once per
flow. A trigger for deleted rows only, or for added or deleted ones, fails with the same text when a select column is one that the
table does not have (recorded 2027-01-01, two runs each). With select columns of the table it is not recorded and runs here.

The same happens to a trigger for modified rows whose select columns name a lookup `_x_parent_value` instead of `x_parent` (recorded
2026-12-24, two runs). The finding names the logical name to use. Change types that also include modified rows follow it here, not
recorded.

The same happens when the select columns or the filter rows name a column that the table does not have: no added, modified or
deleted row starts a run (recorded 2027-01-01, two runs each, for a trigger of all three changes, and for the filter rows of one for
deleted rows only). The other change types follow it here, not recorded. Letter case counts in select columns: `X_Name` is not
`x_name` there, while filter rows take both. Filter rows cannot follow a relationship, such as `x_Parent/x_name eq 'go'`, also when
the table has it (both recorded 2027-01-01, two runs each).

Power Automate does not turn on a flow with one of these faults in its definition. Mirage does not run such a flow,
`mirage inspect` lists it as `unsupported` with the text of the service, and turning it on through the Dataverse API is refused
with 400 `0x80060467` (recorded 2026-12-31 and 2027-01-01, two runs each):

- The inputs of an action name an action in `outputs()` or `body()`, or a variable, that the flow does not have.
- An action reads `body()`, `outputs()` or `actions()` of an action that is not on its `runAfter` path, such as one of a parallel
  branch or a later one in the same loop. The condition of an `If` or `Until`, the expression of a `Switch` and the list of a
  `Foreach` count too. After a scope or loop its inner actions can be read; `body()` of one in a `Foreach` is a list with the
  body of each iteration.
- An action reads `body()` of itself, or of a scope or loop around it.
- A variable is initialized twice, by two actions or by one that lists it twice. Letter case does not count.

Of several faults the first of this order is told: an unknown action, a reference off the path, a repeated variable. The text of
the service also has a line and a column, which Mirage leaves out.

Filter rows have no effect on deleted rows: every deleted row starts the flow (recorded 2026-12-24, two runs, for a trigger of
deleted rows only; the change types that also include deleted rows follow it here, not recorded). Mirage says so once per flow with
`FLOW_TRIGGER_FILTER_IGNORED`.

**Trigger conditions.** Source `conditions: [{ expression: '@...' }]` (at most 100) run before a run is created, for
every trigger host. Each must evaluate to boolean true; false creates no run history or effects
([Microsoft](https://learn.microsoft.com/en-us/power-automate/customize-triggers)) and reports `FLOW_TRIGGER_SKIPPED`.
HTTP routes and Power Pages calls answer a skipped request with 202 and no run id; a parent `Workflow` action whose
child condition is false fails `ChildFlowNotStarted`. Conditions use the supported functions, the trigger body and
non-secret parameters; unknown functions, malformed syntax, unavailable fields and non-boolean results are errors.
Uncaptured trigger headers or status metadata and secret parameters are not invented.

**Committed-event queue.** Only committed events trigger runs: a failed primary write emits nothing, while an
independently committed top-level PreValidation SDK write keeps its events. Each accepted run is a Ready
`asyncoperation` row (System Event) holding the event, run FIFO by the store's durable job runner together with
asynchronous plug-in steps ([Dataverse plug-ins](dataverse-plugins.md)); the row is removed when the run starts, and Ready
rows resume once after a restart, at the end of the start. A run that the restart interrupted ends `Failed`
([Flow runs](#flow-runs-waits-and-approvals)). The queue never drops runs: past 100 queued runs (and each further 100) it records
`FLOW_TRIGGER_BACKLOG`. Row triggers that start each other stop after 32 runs in a
row or 100 in all with `FLOW_TRIGGER_LIMIT`. This is a local safeguard against an endless loop: a hosted flow started itself 13
times in a row and only its own condition ended it (recorded 2026-12-24, two runs). Chains of asynchronous plug-in steps stop
after 12. All chains drain before reload or stop. A run that waits stays in its chain after the wait and after a restart: a flow that waits and then
updates its own row stops after 32 cycles with `FLOW_TRIGGER_LIMIT`, and the next change of the row starts a new chain.
Job errors are separate from the original response. Tests drive the queue with a manual scheduler
(`createScheduler({ clock: fixedClock(), manual: true })` as the organization runtime's `scheduler`) and `runDue()`.

### Power Pages flow API

`POST /_api/cloudflow/<version>/trigger/<processid>` answers as hosted Power Pages does. Any
version segment is routed; the id is the consumer's process id in any letter case, with or without a trailing slash.
Error bodies are `{ "ErrorCode", "Message" }` as `application/json; charset=utf-8`.

| Request                                                                                                                                                                                                                               | Answer                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Another method than POST                                                                                                                                                                                                              | 404, no body                                                                                                                         |
| No `__RequestVerificationToken` of the session, no `X-Requested-With`, or a body that does not parse                                                                                                                                  | 500 with the platform error page; the flow does not run                                                                              |
| An `eventData` string that is not JSON                                                                                                                                                                                                | 500, no body                                                                                                                         |
| No id (`/trigger/`)                                                                                                                                                                                                                   | 400 `{ "error": { "code": "9004010A" } }`                                                                                            |
| An id that is not a process id of the site's consumers (braced, a consumer id, unknown, malformed, another site's flow)                                                                                                               | 404 `00000005` `IncorrectFlowId`                                                                                                     |
| A caller without one of the consumer's web roles                                                                                                                                                                                      | 403 `00000003` `MissingPermissions`; a signed-in visitor does not hold Anonymous Users                                               |
| A workflow that is not activated: its `.data.xml` has a `StateCode` other than 1, or none (Mirage seeds its workflow row as Draft), or its workflow row was set to Draft through the Dataverse API; explicit local activation runs it | 400 `00000002` `FlowDisabled`                                                                                                        |
| A consumer whose workflow is not in the sources                                                                                                                                                                                       | 404 `00000008` `FlowNotFound`, with `CLOUD_FLOW_DEFINITION_MISSING`: select the flow's Solution or configure a local mock or handler |
| A body without an `eventData` string (raw JSON, `eventData` as an object, empty)                                                                                                                                                      | The flow runs and its Response action fails                                                                                          |

For JSON requests the browser route accepts up to 2,097,152 UTF-16 code units, including the outer
`eventData` wrapper, escaping and whitespace. Larger JSON within the local request limit returns an HTML
500 error before a flow starts. URL-encoded forms bypass this JSON check and have a local 20 MiB request limit.

The trigger body is `siteId` (the site's `Portal.id`: the
[observed](../../docs/configuration.md#observed-platform-behaviour) `portalId`, else the website id), `siteUrl` (the
site origin, no trailing slash) and `userId` (the contact ID), then the event data. The injected values take precedence.
For a visitor who is not signed in, `userId` is the zero GUID, as recorded for calls from the page.
[Olashyn's cloud flow tests](https://olashyn.dev/server-logic-cloud-flows/) report it for `TriggerAsync` too.

Pass the input object as a JSON string to `Server.Connector.CloudFlow.TriggerAsync`. Browser calls wrap that string in
`eventData`. Both paths use the same flow roles. Validate inputs in the flow, even when the page calls Server Logic
first. A flow with no Response action returns 202 while delayed work continues. Hosted Server Logic returns a null
`Body` and `IncorrectFlowId` in `ReasonPhrase` for an unknown flow.

| Flow outcome                                                                                                                            | Answer                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Response 200                                                                                                                            | 200 with the body (a string as is, anything else as JSON text), `text/html; charset=utf-8`. Without a body, or with `null` or an empty text: 200, no body and no `Content-Type` |
| Response 204                                                                                                                            | 204, no body                                                                                                                                                                    |
| Response 201, 202, 203, 206, 207 or 299 (another 2xx except 205 follows)                                                                | That status, `0000000B` `Default`                                                                                                                                               |
| Response 403                                                                                                                            | 403 `0000000A` `FlowAccessDenied`                                                                                                                                               |
| Response 404                                                                                                                            | 404 `00000008` `FlowNotFound`                                                                                                                                                   |
| Response 400 without a body                                                                                                             | 400 `IncorrectPayload`, "The response is not in a JSON format."                                                                                                                 |
| Another 4xx                                                                                                                             | That status, `00000006` `IncorrectPayload`                                                                                                                                      |
| Response 205, 500, 502 or 503                                                                                                           | 400 `{ "ErrorCode": "IncorrectPayload", "Message": "BadGateway" }`                                                                                                              |
| Response 504                                                                                                                            | 400 `IncorrectPayload`, "Content length mismatch"                                                                                                                               |
| Response 501, 505 or 599 (another 5xx follows)                                                                                          | That status, `00000007` `ServerError`                                                                                                                                           |
| No Response action in the definition, however the run ends                                                                              | 202 `0000000B` `Default`                                                                                                                                                        |
| The run ends without answering its Response (a failed action, a computed 3xx, `Terminate` with any status, a cancelled run)             | 400 `IncorrectPayload`, "The server did not receive a response from an upstream server. Request tracking id '<runId>'."                                                         |
| No Response within 120 seconds of the request (also a data pack's cloud-flow handler that does not answer within 120 seconds: own rule) | 400 `IncorrectPayload` `BadGateway`                                                                                                                                             |

A run ends Succeeded also when its Response has a status of 400 or above. Online, a Response 205 is answered only after about two
minutes, and sometimes with "Content length mismatch"; Mirage answers it at once.

Custom Response headers are dropped. Answers carry `cache-control: no-cache, no-store, must-revalidate`,
`pragma: no-cache` and `expires: -1`; for a visitor who is not signed in, every answer with
an `ErrorCode`, also a 2xx, carries only `cache-control: private`. The
workflow-state checks (`FlowDisabled`, `FlowNotFound`) apply to exported and placeholder flows; a local mock or pack
handler answers without reading the definition. A run that a
`Terminate` ends with Succeeded or Cancelled keeps that status; a failure after the Response still fails the run. A
Response whose caller no longer waits (the 120 seconds passed, or the body had no `eventData` string) fails, and the run
ends Failed with `ActionFailed` "An action failed. No dependent actions succeeded."; the run record keeps that the
caller stopped waiting, so a resume after a restart fails the Response too.

### Actions and limits

Supported actions: variables (an Initialize variable without `value`, as the designer saves an empty Value box, starts as `0`, `false`, `''` or `[]`, and an object as `null`, as measured on a hosted flow; a variable type is written in small letters or with a capital first letter, as in Microsoft's [variable examples](https://learn.microsoft.com/power-automate/create-variable-store-values#examples-of-other-variable-types), so `Integer` is `integer`; a connector action's `authentication` input is not evaluated, since the local connection supplies identity), Compose, conditions, scopes, `Foreach`, `Until`, `Switch`, `runAfter`,
Response/Terminate, `Wait`, the data operations ParseJson, Select, Query (Filter array), Join and Table (CSV or HTML),
child flows (`Workflow`), the `Http` action, the connector operations under
[connections and connectors](#connections-and-connectors), and pack `flowActions` action types (contract; run with
resolved inputs and journalled like connector actions, see [data packs](data-packs.md)).

| Limit                                   | Value                                                                                                                                          |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Source actions per definition           | 250                                                                                                                                            |
| Executed actions per run (`maxActions`) | default 2,000, at most 10,000                                                                                                                  |
| Run time                                | none, unless the caller passes `limits.timeoutMs` (store clock; the next action after it fails 504 `LocalFlowTimeout`)                         |
| Loop items (`maxIterations`)            | `Foreach` items and `Until` iterations: default 100, at most 1,000                                                                             |
| `Until`                                 | `limit.count` default 60, at most 5,000 and `maxIterations`; `limit.timeout` default `PT1H`; either ends it `Succeeded`                        |
| Concurrent `Foreach`                    | a top-level `Foreach` with `runtimeConfiguration.concurrency.repetitions` 1–50; others run sequentially                                        |
| Child flow depth                        | 16 (`FLOW_MAX_DEPTH`, `ChildFlowDepthExceeded`, 400)                                                                                           |
| Request and ParseJson schema            | depth 32; 10,000 schema traversal checks; 10,000 evaluation checks and 1,000 more for each object or array inside the value, at most 1,000,000 |
| Expression nesting                      | 64 levels, chained property access included                                                                                                    |

- **ParseJson and Request schemas** support `type`, `enum`, `required`, `properties`, `items`, `additionalProperties`
  and bounded `allOf`, `anyOf` and `oneOf`
  ([composition](https://json-schema.org/understanding-json-schema/reference/combining)), keeping sibling constraints,
  exact numeric types and nested boolean schemas; annotations are ignored. Other assertions and `$ref` fail explicitly
  (even in an unchosen branch) and are never resolved remotely. A value mismatch is `ValidationFailed`; an unsupported
  schema is `LocalFlowUnsupported`.
- **Table** writes the texts of Power Automate (recorded 2026-12-24). A CSV row ends with CR LF, the last one too. A cell is
  quoted only when it has a comma, a quote or a line break, and yes/no values are `True` and `False` (in HTML too, not recorded).
  Without `columns` there is one for every name of the rows, in the order of appearance, and an array of plain values fails. An
  empty array is an empty text in CSV and `<table><tbody></tbody></table>` in HTML. HTML writes `'` as `&#39;` and `é` as `&#233;`.
- **Until.** Each iteration sets the status of the loop, so an iteration that succeeds settles the failures before it and
  only a failure in the last one fails the action. `limit.timeout` counts from the start of the loop, waits inside it
  included, also across a restart.
- **Concurrency.** Actions with no runAfter path between them start together, and a join waits for every dependency.
  Branches whose runAfter statuses on the same predecessor exclude each other are not concurrent. A waiting action
  (`Wait`, approval, waiting child) holds only its branch; the others' built-in actions continue, so a Response in a
  concurrent branch answers before the run waits (the `/_sim/api` start routes return that Response too), while
  provider-backed actions and further waits run after the resume. Branches that write the same variable, where one
  writes what another reads (`variables('<name>')` in inputs, expressions or `foreach`), or that both answer a
  Response need an explicit mock or disabled choice (else the run fails 501 `LocalFlowUnsupported` naming the
  actions), as do concurrent `Foreach` iterations that write a variable. A dynamic variable name or malformed
  expression cannot prove independence. Mocked and disabled actions are excluded; `variables()` finds
  its variable in any letter case, while the actions that write one need its exact name (not recorded).
- **Completion.** `Terminate` stops the run at once; with `runStatus` `Failed` or `Cancelled` it fails with its
  `runError.message` (`LocalFlowTerminated`). Completion follows terminal branch statuses: a successful failure handler
  resolves its branch and a skipped terminal action inherits its predecessor's status
  ([error handling](https://learn.microsoft.com/en-us/azure/logic-apps/error-exception-handling)); unchosen branches
  keep Skipped states. Response accepts 2xx, 4xx and 5xx; a static 3xx is rejected before execution and a computed one
  fails the action. Response headers are validated locally.
- **Variables** must be declared at the global workflow level (nested declarations are rejected unless mocked or
  disabled) and get no inferred default without an initial value.
- **Not approximated:** an action-level `retryPolicy`, `operationOptions` (except `Sequential` on a `Foreach` and
  `DisableAsyncPattern` on an `Http` or connector action), `limit` (except on `Until`, and `timeout` on an `Http` or
  connector action, which has no effect) or
  `staticResults`, an enabled `runtimeConfiguration.staticResult`, and arbitrary external connectors. A connector
  action accepts `runtimeConfiguration.secureData` and `inputs.retryPolicy` ([flow runs](#flow-runs-waits-and-approvals)).
  Any action accepts `runtimeConfiguration.staticResult` with `staticResultOptions` `Disabled` (and its `name`), which
  has no effect: the action runs.

- **Conditions.** `If` and `Until` take an expression string or a condition object, `{ "<function>": operands }`, whose
  operands can be condition objects. An `and` or `or` object takes one or more operands (the designer writes one row as
  `{ "and": [predicate] }`), stops at the first operand that decides and needs Boolean operands. The `and()` and `or()`
  expression functions take two or more arguments. A comparison also takes `null` as an operand
  (`{ "equals": ["@outputs('Find')", null] }`). An unknown function, a wrong operand count or another value in a
  condition refuses the flow before it runs.

### Expressions

The interpreter implements these functions, and refuses an argument count outside each one's range before execution:
`triggerBody`, `triggerOutputs`, `item`, `variables`, `parameters`, `body`, `outputs`, `actions`, `items`, `concat`,
`and`, `or`, `coalesce`, `createArray`, `equals`, `not`, `if`, `add`, `sub`, `mul`, `div`, `mod`, `greater`,
`greaterOrEquals`, `less`, `lessOrEquals`, `string`, `int`, `float`, `json`, `length`, `empty`, `contains`,
`startsWith`, `endsWith`, `split`, `join`, `substring`, `skip`, `take`, `first`, `last`, `toLower`, `toUpper`, `trim`,
`replace`, `ticks`, `utcNow`, `formatDateTime`, `addDays`, `addHours`, `addMinutes`, `addSeconds`, `addToTime`,
`subtractFromTime`, `startOfDay`, `startOfHour`, `startOfMonth`, `dayOfWeek`, `dayOfMonth`, `dayOfYear`, `guid`,
`base64ToString`, `decodeBase64`, `uriComponent`, `encodeUriComponent`, `uriComponentToString`,
`decodeUriComponent`, `union`, `workflow`, `result`, `trigger`, `iterationIndexes`, `indexOf`, `lastIndexOf`,
`nthIndexOf`, `slice`, `array`, `chunk`, `reverse`, `sort`, `intersection`, `addProperty`, `setProperty`,
`removeProperty`, `mergeObjects`, `strongEquals`, `bool`, `decimal`, `isInt`, `isFloat`, `formatNumber`, `max`, `min`,
`pow`, `rand`, `range`, `base64`, `encodeBase64`, `base64ToBinary`, `base64ToJson`, `binary`, `dataUri`,
`dataUriToBinary`, `dataUriToString`, `decodeDataUri`, `uriComponentToBinary`, `uriHost`, `uriPath`,
`uriPathAndQuery`, `uriPort`, `uriQuery`, `uriScheme`, `encodeXmlName`, `decodeXmlName`, `encodeXmlValue`,
`decodeXmlValue`, `trimByteOrderMark`, `xml`, `xpath`, `parse`, `formDataValue`, `formDataMultiValues`,
`multipartBody`, `triggerFormDataValue`, `triggerFormDataMultiValues`, `triggerMultipartBody`, `getFutureTime`,
`getPastTime`, `convertFromUtc`, `convertToUtc`, `convertTimeZone`, `dateDifference`, `formatTimeSpan`,
`parseDateTime`, `actionBody` and `actionOutputs`
([function reference](https://learn.microsoft.com/en-us/azure/logic-apps/expression-functions-reference)). `actionBody` and `actionOutputs` read the
same as `body` and `outputs`. A flow that calls one of these four without a name is refused before it runs; Power Automate does not
turn it on (recorded 2026-12-24, for `outputs` assumed).

`action`, `listCallbackUrl` and `appsetting` fail the action that has them in its inputs when it runs (`InvalidTemplate`, `The
template function 'action' is not expected at this location.`, recorded 2026-12-24 in a `Compose`), and `contract.warnings` names
them with `FLOW_FUNCTION_UNKNOWN`. In a condition, a loop, a trigger condition and a webhook they are refused with their reason
(not recorded).

Any other name is not a function of the language, for example `property`. It fails the action that calls it when that action
runs, as recorded on hosted flows (`InvalidTemplate`, `The template function 'property' is not defined or not valid.`), and
`contract.warnings` names it with `FLOW_FUNCTION_UNKNOWN`. That holds for the inputs of an action and for the expression of an
`If`, `Switch`, `Foreach` or `Until`.

**Trigger conditions** (recorded 2026-12-23 with an HTTP trigger). A condition that fails, for example with an unknown
function, answers the caller 400 `InvalidTemplate` with the reason. A condition that is false or a text answers 202 without a
body; Mirage takes any other value that is not `true` in the same way. Neither starts a run.

- **Names of actions, variables and parameters** match in any letter case in `outputs()`, `body()`, `actions()`, `variables()`,
  `parameters()` and a `runAfter` key (recorded 2026-12-31, two runs). `result()`, `items()`, `iterationIndexes()`, `actionBody()`,
  `actionOutputs()` and the form functions are not recorded and need the exact name. A flow whose action inputs name an action or a
  variable that it does not have [cannot be turned on](#triggers).
- **Property names** match in any letter case, with and without `?`, as recorded on hosted flows on 2026-12-22:
  `outputs('Child')?['Body']` and `outputs('Child')?['body']` read the same value, and so do `triggerOutputs()?['Body']`,
  `item()['a']` of `{ "A": 1 }` and every nested name.
  - The exact spelling wins. Without one, the first key of the object that matches is read: `['Ab']` of
    `{ "ab": 1, "AB": 2 }` is 1.
  - `?` only decides what a missing property does: null with it, a failed expression that lists the available properties
    without it. A `Select` reports that failure with its whole map, and its code in `result()` is `InvalidTemplate`.
  - `contains`, `setProperty`, `addProperty`, `removeProperty` and the property name of `sort` (recorded 2026-12-23) find a
    key of an object the same way. `setProperty` keeps the
    spelling the key has and moves it to the end; `addProperty` fails when the key exists in any letter case.
  - `union`, `intersection` and `equals` compare key names with their case, and `union` replaces a nested object as a whole.
  - Letters outside ASCII match one for one (`É` and `é`, `σ` and `ς`); `ß` is not `ss` and `ı` is not `I`.
- **Dates and ids** read the run's `store.clock` and `store.ids`, so a fixed store repeats results. `utcNow([format])`
  and `formatDateTime(timestamp[, format[, locale]])` default to `o`. `addDays`/`addHours`/`addMinutes`/`addSeconds`
  take `(timestamp, interval[, format])`; `addToTime`/`subtractFromTime` take `(timestamp, interval, unit[, format])`
  with Second to Year (a short month clamps the day); `startOfDay`/`startOfHour`/`startOfMonth` take
  `(timestamp[, format])`; `dayOfWeek` (0 is Sunday), `dayOfMonth` and `dayOfYear` return integers; `guid([format])`
  takes N, D (default), B, P or X. Formats are .NET date patterns, in `en-us` or the locale given; a locale whose
  calendar is not the Gregorian one is refused (501). A timestamp without a zone is computed as UTC and its result names
  no zone either: `formatDateTime('03/15/2018')` is `2018-03-15T00:00:00.0000000`. A bare time is refused. Invalid input
  fails the [expression](#failed-actions-and-expressions).
- **Time zones and time spans.** `convertFromUtc`, `convertToUtc` and `convertTimeZone` take Windows time zone names, IANA
  names, `UTC` and `GMT` in any letter case and use the offsets of the local Intl database. `Coordinated Universal Time`, `Z`, `CET`
  and an offset such as `+01:00` are no time zones there (recorded 2026-12-24). A local time that a clock change skips or repeats fails the
  expression, for example 02:30 on both change days of `W. Europe Standard Time` (recorded 2026-12-23). A timestamp with its own zone converts only from the source zone UTC. `parseDateTime` takes a
  timestamp, a locale and an exact format, the last two optional. `dateDifference` answers a time span such as
  `1268.00:00:00`, and `formatTimeSpan` takes the .NET formats `c`, `g`, `G` and custom ones.
- **`ticks(timestamp)`** takes UTC `yyyy-MM-ddTHH:mm:ss[.fffffff]Z` in years 0001–9999 and returns exact 100-ns
  intervals since 0001-01-01 as Int64; invalid dates, zone-less values and other offsets are refused.
- **Strings and collections.** `concat` reads null as empty text. `split` treats a nonempty delimiter literally
  (empty is refused); `join` uses the Join action's exact conversion and refuses results above 104,857,600 characters;
  `substring`, `skip` and `take` need non-negative safe integers and reject overflow; `skip` and `take` keep collection
  types. `startsWith` and `endsWith` are case-insensitive and need two strings (null fails: use
  `coalesce(item()?['x_name'], '')`); `contains` is case-sensitive in a text and in an array. `indexOf`, `lastIndexOf`
  and `nthIndexOf` ignore case. `sort` takes numbers, texts or Booleans of one type, or objects with the name of such a
  property. A plain array orders texts by code unit (`A`, `B`, `a`), null first; a property orders them by language without
  letter case (`A`, `a`, `B`), as `greater` and `less` compare two texts (recorded 2026-12-23). By property, null beside texts and 1.5 beside 3 are different types
  and fail (recorded 2026-12-23); a plain array takes null beside texts or numbers, and 1.5 beside 3 (recorded 2026-12-24). A property that is
  `3.0` in one object and `1.5` in another sorts in Power Automate and fails here: a JSON number `3.0` is read as `3`.
- **`json` of a text** reads more than strict JSON, as recorded on hosted flows on 2026-12-24. It ignores what follows the first
  value: `json('1 2')` is 1. It takes a further comma (`[1,]`), names without quotes (`{a:1}`), single quotes, a comment before the
  value, `NaN`, `Infinity` and `undefined`, `.5`, `1.`, `01`, `0x1F` (31) and `new Date(1)`. An empty text is null. Any other form,
  such as `010`, `-Infinity` or a comment further inside, is refused with a local text (not recorded).
- **`iterationIndexes('<until>')`** counts from 0 and works inside that loop only. In the loop's own condition, with the name of an
  Apply to each and outside the loop it fails the action (recorded 2026-12-24).
- **Numbers.** `float` and `isFloat` read a text as .NET does, in the invariant culture or the locale given: group
  separators anywhere before the decimal separator, and the sign before or after (`'12,345-'`). `decimal`
  computes as .NET's decimal and `string(decimal(...))` writes every digit; the result used as a number is a float of about
  16 digits. `formatNumber` takes .NET number formats and a locale. `rand` excludes its second number;
  a resumed run keeps the numbers it drew. `range` takes a count of 1 to 100,000.
- **Binary content.** `binary`, `base64ToBinary`, `uriComponentToBinary` and `dataUriToBinary` answer
  `{ "$content-type", "$content" }`. `string`, `concat` and `@{...}` give the decoded text of such a value, `base64` its
  base64 text; `length` fails on it. `?['$content']` works on such an object only: on text it fails.
- **Form data.** `formDataValue('<action>', '<field>')` and `formDataMultiValues` read the fields of a form answer as
  texts and the parts of a multipart answer as content objects; `formDataValue` fails when a field occurs twice.
  `multipartBody('<action>', <index>)` gives the body of a part, counted from 0 (recorded for the first part).
  The `trigger...` forms read the same from the trigger body; a local HTTP Request trigger takes JSON, so its caller passes
  `$formdata` or `$multipart` in that shape.
- **XML.** `xml` takes XML text or an object with one root property and answers XML content. XML content keeps its own type
  (`application/xml`), and any other content becomes `application/xml;charset=utf-8` without being read: only `xpath` and
  `json` find out that it is no XML. Form data and multipart content are refused. `json` turns XML content into
  an object (`@name` for an attribute, `#text` for text beside other content, an array for a repeated element). `xpath`
  evaluates XPath 1.0: nodes answer as an array (elements as XML content, attributes and text as texts), `sum(...)` or
  `string(...)` as one value. A DTD, a prefix in a name test, a variable and an expression that visits more than 500,000
  nodes are refused.
- **URI components.** `uriComponent` and `encodeUriComponent` encode one string using UTF-8 and keep RFC 3986
  unreserved characters. `uriComponentToString` shares the local `decodeUriComponent` implementation. When
  composing a managed action path with `concat`, encode individual segments so slashes stay within their segment.
- **Decoding and union.** `base64ToString` and `decodeBase64` decode base64 (whitespace ignored, padding required) to
  UTF-8 text; `decodeUriComponent` decodes `%` escapes as UTF-8 and a `+` as a space; an invalid UTF-8 sequence becomes
  U+FFFD and a `%` that starts no escape stays (`'100%'`, the `%A` of `'%E0%A4%A'`), as measured on a hosted flow.
  `union` answers the distinct items of arrays in order of first appearance (deep JSON equality) or merges objects, a
  later property winning. Of equal array items the last instance is kept, so an object item has the key order of its
  last instance (measured for a single item; its position among several is not). A hosted flow keeps an integer and
  a float of the same value apart (`union(createArray(1), createArray(1.0, '1'))` answers three items); locally a
  JSON number is one value, so they are one item and that call answers `[1, "1"]`. Invalid base64, a non-string, null
  and mixed collection types fail the [expression](#failed-actions-and-expressions).
- **`workflow()`** answers `id`, `name`, `type`, `location`, `run` (`id`, `name`, `type`) and `tags`
  (`flowDisplayName`, `environmentName`, `logicAppName`, `xrmWorkflowId`). `name` and `logicAppName` stand for the
  flow's resource id, which a hosted flow answers as a GUID of its own: a Solution export does not carry it, so
  both are the process id. `xrmWorkflowId` is the process id, `flowDisplayName` the
  workflow's name and `environmentName` the local Dataverse environment id (`local` without one). `run.name` is the
  tracked run's id, or the run's correlation id outside a tracked run: every action of one run reads the same value
  and another run reads another one. `id` (`/workflows/<name>`), `run.id` (`<id>/runs/<run.name>`), `type`, `run.type`
  and `location` (`local`) are local values; a hosted flow answers a subscription resource path, its region and a
  run id in the platform's own format. A run without a flow identity has a null `name`, `logicAppName`,
  `xrmWorkflowId` and `flowDisplayName`. The other tags a hosted flow carries (`capabilities`,
  `licenseContextConfigName`, `environmentWorkflowId`, `environmentFlowSuspensionReason`, `sharingType`, `state`,
  `createdTime`, `lastModifiedTime`, `createdBy`, `triggerType`, `createdByUserId`) cannot be derived from the sources
  and are not set.
- **`result(scope)`** answers the actions directly inside a completed `Scope`, `If`, `Switch` or loop, in definition order, each
  with `name`, `outputs`, `startTime`, `endTime`, `clientTrackingId`, `code`, `status` and, when it failed or was skipped,
  `error`. `clientTrackingId` is the run's id (`workflow().run.name`). Hosted flows answer so (recorded 2026-12-22 to 2026-12-24):
  - `result('<If>')` lists the actions of both branches, and `result('<Switch>')` those of all cases and then the default.
  - A succeeded action has the code `OK`, and a child flow that answered 201 or 202 `Created` or `Accepted`. A succeeded
    `Scope`, `If`, `Switch`, `Foreach` or `Until` has neither a code nor `outputs`, also when an action that runs after a failure
    handled one inside it. An `Until` has its `iterationCount`, also when an action inside it failed.
  - An action whose expression failed has the code `BadRequest`, a `Select` or `Filter array` with a failing item
    `InvalidTemplate`. Its error is described under [failed actions](#failed-actions-and-expressions).
  - An `Http` action or a child flow that answered an error status has the reason phrase as its code (`NotFound`,
    `InternalServerError`), the answer as its `outputs` and no `error`. Status 429 is `429` for `Http` and `TooManyRequests` for a
    child flow. A connector action does the same: `BadRequest`, `Forbidden` and `NotFound` were recorded with the
    Dataverse connector (2026-12-24, two runs), its other statuses follow the child flow.
  - A `ParseJson` that does not match its schema has the code `ValidationFailed` and `{ "errors": [...] }` as its `outputs`.
    Mirage lists the first mismatch, and only the text of a wrong type is the one of the service.
  - A `Scope`, `If`, `Switch` or loop with a failed action has the code and the error code `ActionFailed` and no `outputs`.
    `actions('<name>')?['error']` is the same.
  - A skipped action has the code `ActionSkipped`, no `outputs` and an `error`: `ActionConditionFailed` when its own `runAfter`
    does not fit (several statuses are joined with `, `), `ActionBranchingConditionNotSatisfied` for the first action of a
    branch or case that was not taken, and `ActionDependencyFailed` for the first action inside a skipped group.

  `inputs`, `trackingId`, `billableCount`, `failureCause` and `error.messageTemplate` of a hosted entry are not set, and a
  `secureData` outputs action has no `outputs`. A tracked run keeps the times on its volatile tape, so a resume reports the
  first run's times. An unknown or unfinished scope fails the expression.

- **`result(loop)`** (recorded 2026-12-23).
  - A `Foreach` answers one entry for each action directly in it: `name`, `outputs`, `startTime`, `endTime`,
    `clientTrackingId`, `code`, `status` and `repetitionCount`. `outputs` lists the results of that action, one per turn in the
    order of the items. The status covers all turns (recorded 2026-12-24): `Failed` when one turn failed, else `Skipped` when a
    failure before the action skipped one turn, else `Succeeded` when one turn ran. The code is `NotSpecified`, for `Skipped`
    `ActionSkipped` with an `error`. An action further down the chain after the failed one counts the same way here (not recorded).
  - An `Until` answers the results of its last turn, each with `repetitionCount` and without `clientTrackingId`.
    `actions('<until>')?['iterationCount']` is the number of turns.
  - A `Foreach` without items succeeds and answers its actions as skipped entries without `outputs`. A skipped loop answers them
    as a skipped scope does.
- **Syntax.** Interpolation keeps literal `@@{...}` escapes and exact numeric digits ([expression
  syntax](https://learn.microsoft.com/en-us/azure/logic-apps/workflow-definition-language-schema#expressions)). Omitted
  arguments, including a trailing comma, are rejected; commas inside quoted strings and zero-argument calls are valid.
  Quoted or escaped expression-looking text is literal. Expression failures still allow ordinary `runAfter` handling.

#### Failed actions and expressions

An action whose inputs hold an expression that fails has `status` `Failed`, an `error` and no `outputs`, as recorded on
hosted flows on 2026-12-22. Read the error with `actions('<action>')?['error']` or `result('<scope>')`; `outputs('<action>')`
is null.

```json
{
  "status": "Failed",
  "error": {
    "code": "InvalidTemplate",
    "message": "Unable to process template language expressions in action 'Size' inputs at line '0' and column '0': 'The template language function 'length' expects its parameter to be an array or a string. The provided value is of type 'Object'. Please see https://aka.ms/logicexpressions#length for usage details.'."
  }
}
```

- **Recorded reasons:** `length` and `json` of an object, `json` of text that is no JSON, `base64ToString` of
  null, `formDataValue`, `formDataMultiValues` and `multipartBody` of another type of body, `formDataValue` of a repeated
  field, `xml` of form data or multipart content, `xpath` of content that is no XML, `?['name']` on a text, `int` of a text
  that is no integer, `greater` and `startsWith` of null, and a `Wait` until a text that is no date. These have the text of the service. The names of other types in these texts (`Integer`,
  `Boolean`), a property of a number or a yes/no value, and the `trigger...` form functions follow the recorded ones.
- **Every other reason** is a local text, such as `Division by zero.`, inside the same message. Do not compare those texts.
- **Conditions and loops** (recorded 2026-12-23). An expression of an `If`, `Switch`, `Foreach` or `Until` that fails has the
  code `InvalidTemplate` and the message `Unable to process template language expressions for action '<action>' at line '0' and
column '0': '<reason>'.` An `Until` names line `1` and, on the service, a column that depends on the stored definition;
  locally the column is always `0`. An `If` with a text, a `Switch` on anything but a text or an integer and a `Foreach` over
  anything but an array fail with `ExpressionEvaluationFailed`, and an `Until` with a text with `ActionUntilConditionFailed`;
  the message names the expression and the type of its value. The actions inside an `If`, `Switch` or `Foreach` that failed so
  are `Skipped`. An `Until` runs its actions once before it reads its condition.
- **Other failures before a call**, such as a `Wait` until a time without `Z` or a `Select` or `Table` from a text
  (`BadRequest`, recorded), have their `error` and no `outputs` too. Only a `ParseJson` that does not match its schema
  (`ValidationFailed`) has the errors in its `outputs`.
- **A skipped action** has its reason as `error`, and no `outputs`.
- **The code of an action.** `actions('<action>')?['code']` is the code that `result('<scope>')` reports for it: `OK`,
  `ActionSkipped`, or the code of the failure. A condition, `Switch`, loop or `Scope` that succeeded has none (recorded
  2026-12-24, two runs). The rule was recorded with calls, `Compose` and these groups; Mirage follows it for every other action.
- **An `Http` action without an answer** has an `error` and no `outputs` (recorded 2026-12-23). A host under `.invalid` fails with
  `UnresolvableHostName`; text that is no URL, a TLS call to a plain port and a service that does not answer in time fail with
  `BadRequest` and the message of the service. The status is then `Failed`, not `TimedOut`. The service refuses loopback URLs;
  Mirage calls them. A loopback service that is down, and a URL that Mirage does not call, have a local code
  (`ProviderUnavailable`).
- **A connector action that is refused** has no `error`. Its `code` is the name of the status (`BadRequest`, `Forbidden`,
  `NotFound`), and its `outputs` hold `statusCode` and `body`. Read the reason from `body('<action>')?['error']`. This is recorded
  for the Dataverse connector and the statuses 400, 403 and 404 (2026-12-24, two runs). Mirage does the same for other
  connectors and for every status of 400 or more. It adds no response headers and no annotations to a Dataverse refusal.
- **A connector action without an answer in 120 seconds** is `Failed`, not `TimedOut`, with the `code` and `error` `BadRequest`
  and no `outputs` (recorded 2026-12-24, two runs). For Dataverse this is a plug-in that reaches its time limit.
  `limit.timeout` of the action does not end the call.
- **A `Scope` with a failed action** is `Failed` with the `code` and `error` `ActionFailed`, also when an action that runs after the
  failure succeeds and another one is skipped (recorded 2026-12-24, two runs).
- **Another failed call** of a connector, `Http` or child flow has the `error` `ActionFailed` and keeps the answer, or the local
  error, in its `outputs`. The `error` is the same after a wait or a restart of the runtime. An action mocked as `Failed` takes it from the mock's `outputs`: from `error`
  (`{ code, message }`) or from a `statusCode` of 400 or more.
- A message names the text that `json` could not read, up to 10,000 characters of it. In a run with secure inputs or
  outputs it leaves the text out.

A `Wait` that ends has no `outputs`.

#### Who can trigger an HTTP flow

The trigger input `triggerAuthenticationType` of an export decides who may call the callback URL
([Microsoft Learn](https://learn.microsoft.com/en-us/power-automate/oauth-authentication)). The URL of an open trigger has
`api-version`, `sp`, `sv` and the signature `sig`. The URL of a `Tenant` or `User` trigger has `api-version` only: the token
decides, and a `sig` in the query is ignored (recorded 2026-12-23).

| Value          | In Power Automate     | Locally                                                                                                                                                    |
| -------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `All`, or none | Anyone                | No further check                                                                                                                                           |
| `Tenant`       | Any user in my tenant | A bearer token of the local tenant for `https://service.flow.microsoft.com/` (or the audience of another cloud)                                            |
| `User`         | Specific users        | The same token, of a user or application whose object id, sign-in name or e-mail address is in `triggerAllowedUsers`; an empty list means the whole tenant |

Request the token from the [local authority](dataverse-api.md) with the scope `https://service.flow.microsoft.com//.default`.
The refusals are those of Power Automate (recorded 2026-12-23):

| Trigger          | Call                                             | Answer                                            |
| ---------------- | ------------------------------------------------ | ------------------------------------------------- |
| `Tenant`, `User` | No token                                         | 401 `DirectApiAuthorizationRequired`              |
| `Tenant`, `User` | A token for another audience, or of another user | 403 `MisMatchingOAuthClaims`                      |
| `All`, or none   | No `sig` and no token                            | 401 `DirectApiAuthorizationRequired`              |
| `All`, or none   | A wrong `sig`                                    | 401 `AuthorizationFailed`                         |
| `All`, or none   | A `sig` and a token                              | 401 `DirectApiRequestHasMoreThanOneAuthorization` |
| `All`, or none   | A token and no `sig`                             | 401 `OAuthAccessPolicyNotFound`                   |
| Any              | A malformed token, or one with a wrong signature | 401 with the text `MISE unauthorized.`, no JSON   |

An expired token answers like one with a wrong signature here. The hosted answer to it and to a token of another tenant is
outside the purpose of a local development tool and not recorded.

A runtime without a local Dataverse API issues no tokens. It keeps the signature in every URL, does not read the
`Authorization` header, runs the flow and reports `FLOW_TRIGGER_CALLER_UNCHECKED`. `POST /_sim/api/flow-triggers/<flowId>` is
administration and checks no caller.

#### Check expressions without a run

Two pure APIs from `paqvilo/mirage/fixtures` check expressions and conditions without starting a run or a provider:

```js
import { inspectFlowExpression, evaluateFlowTriggerConditions } from 'paqvilo/mirage/fixtures';

const syntax = inspectFlowExpression("@equals(triggerBody()?['enabled'], true)"); // { supported, diagnostics: [{ code, message }] }
const matches = evaluateFlowTriggerConditions(definition, { input, parameters });
```

`inspectFlowExpression` reports syntax, known-function and arity diagnostics with the execution signatures; it never
evaluates dynamic fields or infers types from an absent schema or sample.

### Azure Logic Apps managed actions

For an imported workflow with an [`ApiConnection` action](https://learn.microsoft.com/en-us/azure/logic-apps/logic-apps-workflow-actions-triggers#apiconnection-action),
bind the [managed connection alias](https://learn.microsoft.com/en-us/troubleshoot/azure/logic-apps/troubleshoot-connector-configuration-permission-failures)
to a connector in a trusted local pack. For example, both of the following select `logicapps.orders`.

- Consumption uses `inputs.host.connection.name` equal to `@parameters('$connections')['orders']['connectionId']`.
- Standard uses `inputs.host.connection.referenceName` equal to `orders`.

The pack's operation name is the uppercase method. A local handler can check the resolved path and payload and
supply a status and body for subsequent actions. For example, add this property to your pack:

```js
connectors: {
  'logicapps.orders': {
    operations: {
      POST({ parameters }) {
        if (parameters.path !== '/records') return { statusCode: 404, body: {} };
        return { statusCode: 201, body: { count: parameters.body.count } };
      },
    },
  },
},
```

Use the existing Solution workflow import with `properties.definition`. For an HTTP Request trigger, set the
operation mode to `exported` and call `POST /_sim/api/flow-triggers/<flowId>` with local simulator CSRF protection.
Use synthetic values in the workflow. The interpreter resolves `path`, optional `queries` and optional `body`
and handles the retry policy and `runAfter` locally. A path starts with a single slash. Pass query values in
the separate object. The supported methods are GET, POST, PUT, PATCH, DELETE and HEAD.

The binding uses the static alias only. No Azure deployment or connection-ID lookup occurs. Missing pack
operations, dynamic aliases, explicit authentication, headers and managed webhook actions require a mock
or a disabled action. Managed triggers and ARM deployment expressions remain outside this local contract.

## Connections and connectors

An `OpenApiConnection` action, the built-in `Http` action and a Dataverse trigger resolve along this chain, and every
failed hop is a coded error, never an implicit success:

1. the action's `host.connectionName` names an entry of the flow's `properties.connectionReferences`, giving the
   connection reference logical name;
2. the `connectionreference` row with that name gives the bound `connectionid`;
3. the project `connections[<connectionid>]` entry gives connector, provider, principal and settings;
4. the provider runs the operation.

For Dataverse, a reference without a bound `connectionid` can use a local connection keyed by the exported
reference logical name (case insensitive). Set `provider: dataverse` and select an enabled local user by
`objectId`, or name a trusted pack principal. The following catalogue configuration binds all supported,
activated Dataverse row flows that use `x_sharedlocal`. The example assumes a Solution role called
`Widget processor` granting read access to the trigger rows and permission for the flow's actions.

```yaml
defaults:
  mirage:
    dataverse:
      users:
        - domainname: processor@example.test
          fullname: Local processor
          objectId: 11111111-1111-4111-8111-111111111111
          roles: [Widget processor]
    connections:
      x_sharedlocal:
        provider: dataverse
        principal: { objectId: 11111111-1111-4111-8111-111111111111 }
```

A standalone project uses the same `dataverse` and `connections` keys at its root. To vary the local
user by deployment, set `ConnectionId` in the profile's [connection references](deployment-profiles.md)
and key the connection by that ID. A bound ID takes precedence, including when that ID is missing from
the local configuration.

The chat and mail connectors (`shared_teams`, `shared_office365`, `shared_outlook` and `shared_sendmail`) are easier: an
entry keyed by the connection ID, the logical name or the connector ID applies with every deployment profile, and an
action that only sends is captured in the outbox without an entry. See
[connector send actions](messaging-and-outbox.md#connector-send-actions).

Unresolved users and unbound external connectors keep flows in placeholder
mode. An explicit `flowIdentities` entry for a flow still wins over its Dataverse connections.

Each Dataverse action runs as the identity of its own connection, a local user or a pack principal: its grants are checked, and
it is the `createdby`, `modifiedby` and default owner of what the action writes. The connection of a row trigger decides only
what the trigger may read. An action whose connection has no identity does not run as the trigger: `mirage inspect` lists
the missing `identity`. An action that names no connection, as in a hand-written flow, runs as the trigger's identity. How a
hosted flow with connections of different users behaves is not recorded.

A binding by reference activates every supported row flow that uses the reference. To run one flow as a user, name the
user in the pack's `flowIdentities` and leave the reference unbound:

```js
flowIdentities: {
  '11111111-1111-4111-8111-111111111111': { objectId: '33333333-3333-4333-8333-333333333333' },
},
```

`objectId` is the `objectId` of an enabled user in `dataverse.users`. The flow has the security roles of that user and
takes no `grants`. No other flow is activated. When the user is missing or disabled, the flow does not run and never
falls back to the user of its connection: `FLOW_IDENTITY_USER_MISSING` reports it at the start and `contract.identityError`
in the operation list.

An action without a connection reference (the built-in `Http` action) uses `connections.<connectorId>` when declared,
else the connector's built-in provider. A pack `flowIdentities[<processId>]` profile overrides a connection principal
and binds Dataverse actions on its own. Portal role access and flow connection identity are separate.

| Provider                  | Level                                                 | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dataverse`               | behaviour (files and bound/unbound actions: contract) | Dataverse connector operations through the organization record pipeline ([below](#dataverse-provider)).                                                                                                                                                                                                                                                                                                                                              |
| `http`                    | behaviour                                             | The `Http` action: `settings.rewrites` (longest prefix first), then only loopback URLs, no redirects, the remaining flow time as timeout.                                                                                                                                                                                                                                                                                                            |
| `fixture`                 | behaviour                                             | The `Http` action answered by pack `httpFixtures` (method and URL pattern); no network.                                                                                                                                                                                                                                                                                                                                                              |
| `pack:<id>`               | behaviour                                             | Pack `connectors[<connectorId>].operations[<operationId>]` called with `(request, context)`. Pack connector ids cannot be `flow`.                                                                                                                                                                                                                                                                                                                    |
| `azure-blob`              | behaviour (native envelope: contract)                 | [Azure Blob actions](azure-blob-connector.md) over a named local storage provider. Bind one account and container per connection.                                                                                                                                                                                                                                                                                                                    |
| `azure-queues`            | behaviour (native envelope: contract)                 | [Azure Queue Storage actions](azure-queues.md) on a configured local queue.                                                                                                                                                                                                                                                                                                                                                                          |
| `azure-tables`            | behaviour (native envelope: contract)                 | [Azure Table Storage V2 actions](azure-tables-connector.md) on a configured local table.                                                                                                                                                                                                                                                                                                                                                             |
| `memory-queue`            | behaviour (native envelope: contract)                 | Service Bus queue actions `SendMessage`, `SendMessages`, `GetMessagesFromQueueWithPeekLock`, `CompleteMessageInQueue`, `AbandonMessageInQueue`, `DeadLetterMessageInQueue` over the [local bus](messaging-and-outbox.md#local-message-bus); `queueType: DeadLetter` reads the dead-letter queue. Inside a run they join its transaction (a nested receive cannot wait: 400). Without a bus: 503 `ProviderUnavailable`. Topic actions are not mapped. |
| `approvals`               | behaviour (native envelope: contract)                 | `CreateAnApproval`, `StartAndWaitForAnApproval`, `WaitForAnApproval`; see [flow runs](#flow-runs-waits-and-approvals).                                                                                                                                                                                                                                                                                                                               |
| `outbox`                  | behaviour (native envelope: contract)                 | Capture only: the chat and mail send actions of the Teams, Outlook and Mail connectors become [outbox entries](messaging-and-outbox.md#connector-send-actions); nothing is sent. The default for these actions; a connection can name it.                                                                                                                                                                                                            |
| `custom-connector:<name>` | contract                                              | A Solution custom connector compiled from its OpenAPI 2.0 definition ([below](#custom-connectors)).                                                                                                                                                                                                                                                                                                                                                  |

```yaml
connections:
  dataverse-dev: # the ConnectionId a deployment profile binds to the reference
    connector: shared_commondataserviceforapps
    provider: dataverse
    principal: { pack: invented-pack, identity: flow-service } # a pack connectionPrincipals entry
  http:
    connector: http
    provider: http
    settings:
      rewrites: { 'https://functions.example.test/api/': 'http://localhost:7071/api/' }
```

An entry takes only `connector`, `provider`, `principal` and `settings`, and `settings` only `rewrites`,
`auth` and `parameters`. `settings.auth` takes only `apiKey`, `username`, `password`, `token`, `clientId` and
`clientSecret`. Connection entries never hold credentials: every `settings.auth` value, and any value under a
`principal` or `settings.parameters` key named like secret, password, key or token, must be an `env:NAME` or
`variable:NAME` reference. Rewrite prefixes are absolute http(s) URLs without user information, a query or a fragment.
Validation runs when the configuration loads and stops with a message that names the full key path, for example
`Unknown sites.example.mirage.connections.c1.settings key 'headers'`, or for a literal secret
`sites.example.mirage.connections.c1.settings.auth takes apiKey, username, password, token, clientId, clientSecret as env:NAME or variable:NAME references only`
(the runtime does not start; the `mirage preflight` exit code is 2).

**Errors.** `ConnectorNotConfigured` (501), `ConnectionNotBound` (409), `ConnectionUnauthorized` (401, undeclared
principal), `PermissionDenied` (403), `OperationUnsupported` (501), `ProviderUnavailable` (503, including a non-loopback
URL), `ProviderTimeout` (504, including a pack connector operation or `httpFixtures` responder that has not settled
within the call's time limit), `ProviderFailed` (502, including a refused redirect); Dataverse backend errors such as
`LocalBackendPermissionDenied` keep their codes. A failed call, or an `Http`, child-flow or pack action answer
of 400 or above (including the last answer of an exhausted retry policy), fails the action with
`error: { code: 'ActionFailed', message }` and keeps the status, headers and body as outputs; a throwing provider adds
`cause: { code }` and keeps `{ error: { code, message } }` as outputs. `runAfter` failure branches handle both. A
connector action that is refused, or gets no answer in time, differs: see [failed actions](#failed-actions-and-expressions). Every
call records `CONNECTOR_INVOKE` (connector, operation, reference, connection, provider, principal id, caller, status,
duration, correlation id), never parameter values, URLs, headers or bodies.

**Paging.** An action that declares only `runtimeConfiguration.paginationPolicy.minimumItemCount` follows `nextLink`
pages until it has that many items, at most 10 pages (`CONNECTOR_PAGINATION_TRUNCATED` when cut); a later non-2xx page
fails the action, and a complete result carries no `nextLink`. Without the policy only the first page is returned.

The operation contract lists `connections` (name, connector, reference, connection id, provider, bound, using actions)
and each connector action's `connection` (`referenceLogicalName`, `bound`, `provider`). An unbound reference keeps its
action unsupported.

Turning on a flow through the Dataverse API is refused with 400 `0x80060467` while an action names a connection reference of
another connector than Dataverse that has no connection. One of Dataverse turns on (both recorded 2027-01-01, two runs each). A
connection of the project, a mocked or disabled action and a handler of a data pack count as a connection here. A `PATCH` of
`connectionid` on a `connectionreference` row binds another connection; with null or an empty text it answers 204 and the
connection stays (recorded 2027-01-01, two runs).

### What an exported flow needs

`mirage inspect` lists every activated cloud flow of the export under `flowReadiness`, for a portal and for a standalone
Dataverse project. Each entry has a `verdict`:

- `runs`: the flow runs from the export with the present configuration.
- `runs-when`: it runs under the conditions that `runsWhen` names, which only a start or the run can tell.
- `needs-configuration`: it runs after the changes that `needs` names, without project code.
- `unsupported`: `blockers` names the connector, action, trigger, expression or child flow that has no local support. Mock or
  disable the action under `operations.<key>.steps`, or register a handler. A trigger that never starts its flow is
  `unsupported` too: a row trigger that Power Automate cannot subscribe, such as one for added rows only with select columns,
  filter rows that cannot be read, and a trigger condition with a function that does not exist. So is `$expand` over a
  many-to-many relationship, which local flow actions do not run. So is an action on the normal path with a function that does
  not exist or that its inputs do not take: it fails whenever it runs, as in Power Automate. The same holds for every action
  that its definition alone makes fail, such as `item()` outside a loop, a parameter that does not exist, a malformed
  expression or query, a list of more than 100 items (the local iteration limit), and a fixed value of the wrong type. A fixed
  expression, the inputs of a Compose that an action reads, and a variable that no action has changed yet are followed. A value
  of a secure parameter is never read for this. A flow that a `Terminate` always ends with the status `Failed` is `unsupported`
  too; one that only a condition of the run reaches does not change the verdict.
  A definition that is malformed in a way that none of these checks foresees makes only its own flow `unsupported`:
  the blocker says that the flow cannot be judged, names the action where it can, and gives the fault.

An action that never runs needs nothing and stops nothing: one in the branch that a fixed condition or Switch value excludes, in
a loop over a fixed empty list, or behind a `Terminate` that the flow surely meets. A condition on a variable that keeps its first
value, or on a Compose of fixed values, is fixed too. An action that never runs changes no variable, and its outputs are null. What the runtime refuses a flow for before its
first action still counts there, such as an action or connector without local support or a missing connection. A mocked or
disabled action, and what is inside one, needs no identity.

When the run builds a list, the report cannot tell its length. The flow `runs-when` the list is short enough, with a `list` entry
in `runsWhen` for each Foreach, Select, Filter array, Create table and Join action:

```json
{
  "kind": "list",
  "action": "Each_row",
  "message": "Action Each_row runs while its list has at most 100 items, the local iteration limit."
}
```

A List rows action with a fixed `$top` of 100 or less cannot answer more rows than that, so an action over its rows has no
such entry.

When the action fails for every item, the entry says that it runs while its list is empty, and why.

A site with startup `profiles` is judged for each of them, as `serve --profile` starts it, and not for a start without a profile.
When every profile gives the same result, the entry has that result. Otherwise the entry has the worst verdict,
`startupProfiles` names the profiles that it holds for, and `otherProfiles` has the results under the others:

```json
{
  "verdict": "needs-configuration",
  "needs": [{ "kind": "systemuser", "reference": "x_shareddataverse", "action": "Ask" }],
  "startupProfiles": ["review"],
  "otherProfiles": [{ "startupProfiles": ["team", "demo"], "verdict": "runs", "needs": [] }]
}
```

A profile whose start is refused is left out, and the warning `STARTUP_PROFILE_REFUSED` says why.

The normal path of the flow, that is what runs while no action fails, decides the verdict for the child flows that it calls.
When only a failure reaches a call, through a `runAfter` without `Succeeded` or inside a scope with one, a child flow that
cannot run does not make the flow `unsupported`. `errorBranchBlockers` lists the call instead:

```json
{
  "verdict": "runs",
  "blockers": [],
  "errorBranchBlockers": [
    {
      "action": "Report",
      "message": "Child flow 7a5e0000-0000-4000-8000-000000000009 of action Report cannot run: The child flow has no exported definition in the selected sources."
    }
  ]
}
```

Such a flow runs. When a local failure takes that branch, the call fails too, and `failedAction` of the run names the same
action unless a later action handles its failure. An action, connector or expression without local support stays in `blockers`
on every branch, because the runtime refuses the whole flow before its first action. A connection or an identity that is
missing stays in `needs` on every branch for the same reason.

The answer of a child counts too. A child stops its parent when its trigger condition is never true, when it gives no Response
while no action fails (the call answers status 502), or when each Response that it can give first has a fixed status of 400 or
more. When only the call decides the trigger condition of the child, the parent `runs-when` that condition is true. It also
`runs-when` the child answers, when a path of the child ends without a Response.

The parent continues with the answer. So it needs only what the child does before its Response: an action after the Response, or
beside it, that fails or lacks a privilege changes the verdict of the child, not that of the parent.

`errorBranchNeeds` lists in the same way what only a failure needs: `privileges`, `http-service`, `list` and `child-flow` entries of
actions off the normal path. They do not change the verdict. What the normal path of a child flow needs before its
answer counts for its parent, what only a failure in the child needs does not.

`onlyWhenMissing` lists the `privileges` that an "Update a row" (`UpdateRecord`) needs only when no row has its id, because the
action then creates the row: `create` on the table. It does not change the verdict either. `grants` lists the operation in
`operations` and marks it under `onlyWhenMissing` of the table, unless another action needs it in any case. Without the privilege the action fails for a
missing row and succeeds for an existing one.

`onlyWhenOwnerChanges` lists `assign` on a table in the same way, for an update that binds `ownerid`. The run asks a local user for
Assign only when the row has another owner, and never for the owner of a new row. Explicit grants ask `read` on the table of the
owner and nothing more. In both cases of a local user the new owner needs Read on the table, which `notes` says for each action.

`onlyWhenBound` lists in the same way what an action asks only when a bind that an expression builds names a row: Append on the
written table and, when the expression names the table, `read` and Append To on that one. An expression that answers null binds
nothing and asks nothing. A bind that always names a row, such as `@concat('x_requests(', …, ')')`, is a need.

`dependsOnRow` lists what the identity holds for a part of the rows only. It is information and changes no verdict:

```json
"dependsOnRow": [
  {
    "kind": "privileges",
    "grants": [{ "entity": "x_log", "operations": ["update"], "depth": "Basic" }],
    "message": "The configured identity of the flow holds for a part of the rows only: update on x_log (Basic)."
  }
]
```

`depth` is [`Basic`, `Local` or `Deep`](dataverse-api.md) (the levels User, Business Unit and Parent: Child Business Units of a role),
`RecordFilter` for a privilege with a record filter, `Team` for the rows that a team of the user owns, or `Predicate` for an explicit
grant with one. A row that is shared with the user or a team can be reached beyond it. A create that names no owner makes a row of
the user, so it is listed only when the privilege does not reach that row.

```json
{
  "key": "cloud-flow:7a5e0000-0000-4000-8000-000000000001",
  "name": "Log a request",
  "trigger": "dataverse",
  "mode": "placeholder",
  "verdict": "needs-configuration",
  "needs": [
    { "kind": "identity", "reference": "x_shareddataverse", "message": "Give connection reference x_shareddataverse …" }
  ],
  "blockers": [],
  "grants": [
    { "entity": "x_log", "operations": ["create"] },
    { "entity": "x_request", "operations": ["read"] }
  ]
}
```

| `needs[].kind`         | Missing                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `identity`             | A Dataverse user for the connection of an action or row trigger. `grants`: what its roles must allow |
| `privileges`           | Privileges of the configured user, or `grants` of the pack principal, one entry per identity         |
| `connection`           | An entry in `connections` for a connector that a local provider serves                               |
| `environment-variable` | A variable that the normal path reads and that has no value, or no definition in the Solutions       |
| `metadata`             | The table, column or relationship `name` of the trigger or of an action, in the Solutions            |
| `http-service`         | A local address (`settings.rewrites`) or a pack answer (`httpFixtures`) for an `Http` action         |
| `child-flow`           | Configuration of a flow that this one starts                                                         |
| `message`              | What handles the message `name` of an action: a custom API, or its local implementation              |
| `systemuser`           | The `systemuser` row of the pack identity `userId` that runs a message                               |
| `operation-mode`       | `mode: exported`, or the activation of a trigger with a host, under `operations.<key>` (see below)   |

A flow does not get the mode `exported` by itself, so its export does not run, when:

- it has neither a portal route nor a row trigger, or its mode is set to another one;
- a Dataverse action names no connection, and only the identity of the trigger could run it;
- a data pack handler has its display name. If another flow has that name too, the handler serves neither.

A Recurrence, connector or action trigger (`BusinessEventsTrigger`) has a host of its own, which starts only with
`activation: local-enabled` beside the mode.

Another flow can start a placeholder as its child, so this need of a child does not count for its parent.

Each action, and the row trigger, is checked against the identity that the run gives it, which is that of its own connection
unless a data pack names one for the flow. In a flow with several identities, a `privileges` entry has the `reference` of the
connection whose identity lacks them. For a local user the entry also names the privileges `append` and `appendto`, which the run asks for a bind
(Append on the written table, Append To on the table of the bound row), a related row and a many-to-many relationship. The
parties of an activity ask them on the activity. Explicit grants have no such operations, so `grants` does not list them. `grants` of the flow lists what all its steps need together.

A bound or unbound action and a function are listed by message. A pack principal needs the grant
`{ "message": "x_Echo", "operations": ["execute"] }`. A local user needs none, but a custom API with an `executeprivilegename`
asks the user behind either identity for that privilege, which the entry then names in `privilege`.

A table that the Solutions do not have can come from elsewhere in a start: the saved state, the startup preset, a dataset, the
site itself or another site of its shared organization. `mirage inspect` looks there too. When a source that only a start can read is left, the `metadata` entry is in
`runsWhen`.

A column that the select columns or the filter rows of a trigger name and the schema does not have is a `metadata` need too. No
change starts such a flow, whatever the rest of the filter says. So is a column that "Add a new row" names and the table does not
have: the action fails with 400 `0x80048d19` when it runs. Power Automate does not turn on a flow that names it in a field of its
own, and neither does the Dataverse API of Mirage; inside the whole `item` only the action fails (recorded 2027-01-01, two runs
each).

The requests of a changeset (`ExecuteChangeset`) are checked like actions of their own, for the identity of the changeset. When
the run builds the requests, or the operation or parameters of one, by an expression, the report cannot tell what they write:
the flow `runs-when` its identity holds what they ask, with a `changeset` entry in `runsWhen`. A whole row (`item`) that the run
builds is a `row` entry in the same way.

A query with expressions in it is judged by its fixed text: a column that the text names, and a fault that stays whatever the
expressions answer, are found. The report cannot tell the rest.

A message needs more than its grant, as the run does:

- Something handles it: a standard message that Mirage has, a custom API or action of the Solutions, or a custom API that the rows
  of the start define. A `customApis` handler of a data pack alone defines none. A custom API whose plug-in has no local
  implementation is a `message` need too. Names compare with their case.
- A pack principal has a `systemuser` row with its `userId`, because the message runs as that user.

For these two `mirage inspect` reads the rows of the start that it describes: those of the Solutions, of the saved state, of the
startup preset and, for a portal, of its datasets. It runs no function of a data pack, so the rows of a preset with `load` or
`createOwned` and of a dataset function stay unknown. What is missing in the rows that it read is then a condition, not a need:

```json
{
  "verdict": "runs-when",
  "needs": [],
  "runsWhen": [
    {
      "kind": "systemuser",
      "reference": "x_sharedwriter",
      "action": "Ask",
      "userId": "7a5e0000-0000-4000-8000-000000000023",
      "message": "Action Ask runs when the row of systemuser 7a5e0000-0000-4000-8000-000000000023, the identity of connection reference x_sharedwriter, exists. …"
    }
  ]
}
```

A parent of such a child flow has a `child-flow` entry in `runsWhen`. For an action that only a failure reaches, needs and
conditions alike are in `errorBranchNeeds`.

`notes` names environment variables that fall back to the default value of their flow parameter or that nothing on the normal
path reads, and child flows that are not activated in the export (the local run starts them all the same). `unresolvedGrants` names the actions whose table the export does not tell. The example becomes `runs` with the `dataverse.users` and `connections` entries
[above](#connections-and-connectors), for a role that allows both grants. The checks are those that the flow runtime makes when
it loads a flow or starts a child flow. `runs` means that no privilege is missing, not that every row is within reach: the run
checks each row that it meets, and `dependsOnRow` names the privileges for which that can fail. It does not prove the values of
expressions either.

`draftFlowReadiness` lists the flows that are not activated in the export, with the same fields and the verdict that they would
get as activated flows. Two more fields tell their state:

- `state`: `Draft`, or `Unknown` when the export has no state.
- `activatedBy`: what starts the flow locally with `activation: local-enabled`: `pack`, `site` or `profile`
  ([default modes](#default-modes)), else `null`.

A Draft flow with the verdict `runs` can replace a rule that was written by hand for it: give it
`{ mode: exported, activation: local-enabled }` in `operations` or in `operationDefaults` of a data pack, and remove the rule.

### Dataverse provider

Each request uses the registered `flowIdentities` backend profile, else the principal of its bound connection.
Local users selected by `objectId` use the organization's roles and row access checks for trigger reads, record
and file actions, and bound and unbound actions: a bound action needs read access to its row, and a custom API with an
`executeprivilegename` needs that privilege. Pack principals use their explicit backend grants;
[preflight](capabilities-and-preflight.md#flow-grants) lists the grants a flow needs.

- `CreateRecord` (Add a new row), `UpdateRecord` (Upsert: updates the row with that id or creates it with that id),
  `UpdateOnlyRecord` (a missing row fails `NotFound`) and `DeleteRecord` run the organization record pipeline (state
  defaults, hooks, audit and version columns, alternate-key answers) and answer the row in the body. An asynchronous
  hook remainder that fails afterwards reports `SDK_DEFERRED_EFFECT`. Each operation is committed when it answers
  ([Services that call back](#flow-runs-waits-and-approvals)), so a later failed action keeps earlier completed writes.
  An action on a missing row fails with `NotFound`; its outputs are status 404 and the error code `0x80040217`.
- **The whole row.** `CreateRecord` takes the row as an expression or an object in `item`, also together with fields of their own
  (`item/x_name`), which win for a column that stands in both (recorded 2027-01-01, two runs each). An object in `item` of an
  update or upsert is not recorded and refused.
- **Related rows in a create.** `CreateRecord` takes the whole row as one expression in `item`, such as
  `@json('{"x_name":"One","x_order_lines":[{"x_name":"First"}]}')`, and then also creates the rows of a collection or
  single-valued navigation, in the same transaction (recorded 2027-01-01, two runs). In a field of their own
  (`item/x_order_lines`) Power Automate does not turn the flow on, so Mirage does not run it: `mirage inspect` lists it as
  `unsupported` with the recorded text, and turning it on through the Dataverse API is refused with 400 `0x80060467`. The
  preflight cannot list the grants of such an expression. Each related row needs the access that the Web API asks: for a local user Create and Append on its
  table and Append To on the row it links to and on each row it binds; for a principal with grants `create` on its table and
  `read` on each bound row. Explicit grants have no `append` or `appendTo`: `read` on the table of the row is what every bind
  asks. One refusal leaves no row. An update and an upsert, also one that creates its row, refuse related rows in the whole `item`
  with 400 `0x80060888`, as a Web API PATCH does, except the parties of an activity. In a field of their own they keep the flow
  from being turned on, as for a create (recorded 2027-01-01, two runs each).
- **Activity parties.** The "Activity Parties" field (`item/activitypointer_activity_parties`, in item or array mode; the whole
  `item` also takes the name of the activity itself, such as `email_activity_parties`, which has no field of its own) takes
  `participationtypemask` with `partyid@odata.bind` (`queues(<id>)`, `contacts(<id>)`, `accounts(<id>)`, `systemusers(<id>)`)
  or, without a row, `addressused`
  ([activity parties in a flow](https://learn.microsoft.com/power-automate/dataverse/relationships#activity-party-relationships),
  [party types](https://learn.microsoft.com/power-apps/developer/data-platform/activityparty-entity)). The email gets its
  `sender` and `torecipients` and the platform's Owner party. "Update a row" replaces the parties that callers gave and
  keeps the Owner. Parties are part of their activity and take its security
  ([activity tables](https://learn.microsoft.com/power-apps/developer/data-platform/activity-entities)): `activityparty` has no
  owner and no privileges, so no identity needs a grant on it. `create` on the activity covers the parties of a create and
  `update` those of an update, for explicit grants and, as Create and Write on Activity, for a local user; each bound row is
  checked as any other. Recorded 2027-01-01, two runs each: a create with a list and with an expression, an address without a
  row, an invalid `participationtypemask` (the party is left out without an error), an update, an upsert of a new row and a
  missing contact (404 `0x80040217`, no email). The privileges are those of the Web API, not recorded for a flow: the parties of
  a new email and those that replace them ask a local user for Append To and Append on Activity, and a contact that they name
  for Append To on Contact (recorded 2027-01-01 for the Dataverse Web API, two runs of seven roles). An email without parties
  asks for neither. An update of another activity with parties asks for no Append To.
- `GetItem` (`$select` of direct columns and `_<lookup>_value` properties, `partitionId`) and `ListRecords` (`$select`, `$filter`, `$orderby`, `$top`,
  `$expand`, `fetchXml`, `$skiptoken`) return the Web API read projection (computed columns, column security).
  A name that the table does not have, in any of these options, fails `ListRecords` with 400 `0x80060888`, as the Web API does
  (recorded for `$filter`, 2026-12-24, two runs).
  `ListRecords` answers at most 5,000 rows per page with `@odata.nextLink`
  ([skip token](https://learn.microsoft.com/power-automate/dataverse/list-rows#skip-token)); the token format and link
  host differ from the platform's. `fetchXml` runs through the SDK FetchXML read. A null `fetchXml` leaves the OData
  query in effect locally. With FetchXML, `$select` adds columns, `$filter` narrows the rows, `$orderby` sorts before
  the query's own orders and `$top` limits the result. A many-to-one `$expand` is allowed, and a one-to-many
  expansion fails with 400 `0x80060888` (List rows, recorded 2027-01-02, two runs per case). Mirage uses the Web API's
  link projection for the expansion. The recorded rows had empty lookups. Paging across multiple responses with
  these options is a local model. Without FetchXML, `$expand` reads each expanded table with its own grants and
  keeps nested options. A many-to-many navigation answers 501 `LocalFlowUnsupported`. `GetItem` rejects `$expand` and other options.
  Other parameters are rejected before the run (`Unsupported Dataverse parameter`).
- Every answered row is a Dataverse Web API row, as the connector returns it: lookup, owner and customer columns as
  `_<name>_value` with their `lookuplogicalname`, `associatednavigationproperty` and `FormattedValue` annotations,
  choice, state and status columns as integers with a `FormattedValue`, the id column and `@odata.etag`
  ([lookup properties](https://learn.microsoft.com/power-apps/developer/data-platform/webapi/web-api-properties#lookup-properties),
  [formatted values](https://learn.microsoft.com/power-apps/developer/data-platform/webapi/query/select-columns#include-formatted-values-in-results)).
  `_<name>_type` and `ItemInternalId` are not added.
- `AssociateEntities`/`DisassociateEntities` take a related-row URL that is relative or on this organization's
  loopback origin (otherwise 400). A `ChangeSet` scope of Add, Update, Upsert and Delete actions on one connection,
  without dependencies between them, commits or rolls back together.
- `GetEntityFileImageFieldContent` and `UpdateEntityFileImageFieldContent` use the profile's read and update grants.
- `PerformBoundAction` and `PerformUnboundAction` run the registered message (custom API, Function, built-in or pack
  message) as the profile's systemuser, never SYSTEM: the profile needs an `execute` grant naming the message
  (`grants: [{ message: 'x_Echo', operations: ['execute'] }]`, else 403 `LocalBackendPermissionDenied`; grant and
  `actionName` compare without the `Microsoft.Dynamics.CRM.` prefix and without case), a bound action also `read` on its
  row, `SendEmail` `update` on `email` (without that grant the roles of the systemuser decide), and a `userId` that is no systemuser answers 403 `LocalBackendIdentityRequired`. A custom API
  handler has a transaction of its own. Without an organization these four answer 501 `OperationUnsupported`.
- Not run: `GetRelevantRows` (no relevance index; 501), background operations, the `…WithOrganization` operations and
  the MCP operations. Connector headers and generated service identifiers can differ.
- `CreateRecord`, `UpdateRecord`, `UpdateOnlyRecord` and `GetItem` answer as recorded 2027-01-01 in two runs for a custom table:
  - An action that does not set "Return Full Metadata" (`x-ms-odata-metadata-full`) answers as with Yes, also when its flow
    does not read the metadata, so `outputs('Add')?['body/@odata.id']` reads the address of an added row.
  - With No the types and the ID, edit and relationship links are missing. `@odata.context`, `@odata.etag`, formatted values and
    lookup annotations stay.
  - Addresses name the organization and the version of the Web API that the action uses: `v9.2` for "Update a row"
    (`UpdateOnlyRecord`) and `v9.1` for the others. Without a listening Dataverse host they have no host
    (`/api/data/v9.1/x_lines(<id>)`).
  - A whole row has no empty columns, except in the answer of an upsert that created its row, which lists them as null. With
    `$select` only the navigations of the selected lookups are linked.
  - What a synchronous plug-in step wrote after the row was saved is in the answer of the action that wrote the row.
  - Not recorded: rows in a change set, and an empty column that `$select` names (null here).
- `ListRecords` rows have the same metadata and the `v9.1` addresses, and keep their empty columns; neither is recorded. FetchXML
  output is unchanged.

### Http requests and bodies

- **Numbers** that a JavaScript number cannot hold keep their digits in the query, headers, path and body of an `Http` or
  custom connector action, and in the JSON answer a flow reads.
- **Files.** An answer that is neither JSON nor text is `{ "$content-type", "$content" }` with base64 content, for the
  connector calls of code apps and canvas apps too. Such an object as a body is sent as its bytes with its content type,
  unless a header names one; invalid base64 fails with 502 `ProviderFailed`.
- **Content types of an `Http` action in a flow.** `text/*` is text and JSON is parsed. Every other type is a content object,
  `application/xml` too. Form data (`application/x-www-form-urlencoded`) has its fields beside the content as `$formdata`
  (`[{ key, value }]`), and a multipart answer its parts as `$multipart` (`[{ headers, body }]`), with the size of each part
  as the header `Content-Length`
  ([content types](https://learn.microsoft.com/en-us/azure/logic-apps/logic-apps-content-type)). A code app, a canvas app
  and a custom connector read XML and form data as text.
- **Header names** of an answer keep the spelling of the server for an `Http` action in a flow (`Content-Type`); an expression
  finds them in any letter case. A code app, a canvas app and a custom connector get them in lower case.
- **Authentication** of an `Http` action: `Basic` (`username`, `password`) and `Raw` (`value`) are sent as
  `Authorization`, unless the action sets that header, and only to the action's own request. Any other type needs an
  identity the local runtime does not have: the request goes out without it, and `contract.warnings` of the flow names the
  action with `HTTP_AUTHENTICATION_NOT_SENT`.

### Custom connectors

Solution custom connectors (`Connectors/*_openapidefinition.json`) are registered as `custom-connector:<name>`
providers and follow source reloads. A connector compiles from OpenAPI 2.0:

- path, query, header, body and formData parameters; a body is sent with the first supported `consumes` type: JSON,
  `application/x-www-form-urlencoded` or `multipart/form-data` (a file parameter `{ "$content-type", "$content" }`
  becomes a file part);
- API key, basic or OAuth security, with values from `settings.auth` (`apiKey`, `username` and `password`, a static
  `token`, or `clientId` and `clientSecret`, each an `env:NAME` or `variable:NAME` reference) and connection parameter
  values from `settings.parameters`;
- the policy templates `setheader` (Request and Response), `setqueryparameter`, `routerequesttoendpoint`,
  `dynamichosturl`, `setproperty`, `convertarraytoobject` and `convertobjecttoarray`, in instance order, with
  `@headers()`, `@queryParameters()`, `@connectionParameters()`, `@environmentVariables()`, `@body()` and `@item()`;
- a C# `script.csx` for its `scriptOperations` (all operations when the API properties list none), run through the
  local .NET SDK in place of the backend request; other operations go to the backend directly. A script runs only when
  the project trusts it: `connectorScripts` ([configuration](../../docs/configuration.md)) names
  `{ connector, sha256 }` of its exact text. An untrusted script (`CONNECTOR_SCRIPT_UNTRUSTED`, the message names the
  hash to register) or a missing SDK (`CONNECTOR_SCRIPT_SDK_MISSING`) makes the scripted operations unsupported.
  The SDK is the one that the [.NET builds](companion-builds.md) use, from `DOTNET_ROOT`, `PATH` or a standard install
  folder; without one, an older SDK on `PATH` also runs the scripts.
  The host is built once per script under the state directory; its first build restores Newtonsoft.Json and
  Microsoft.Extensions.Logging.Abstractions through NuGet. A trusted script runs unsandboxed with your user rights;
  `Context.SendAsync` goes through the connection rewrites and the loopback rule. A build error
  (`CONNECTOR_SCRIPT_BUILD_FAILED`), an exception thrown by the script or invalid JSON in its answer fails the action
  with 502 `ProviderFailed` naming the cause.

Requests go to a matching pack `httpFixtures` entry or a loopback URL after `settings.rewrites`; any other URL answers
`ProviderUnavailable`. A `nextLink` page is requested only on the operation's host or its rewritten origin (else 403
`PermissionDenied`, nothing sent), with authentication and Request `setheader` policies.

OAuth: client credentials (`flow: application`, needs `clientId` and `clientSecret`) without a static token posts
`grant_type=client_credentials` to the definition's `tokenUrl` (after rewrites; loopback or fixture only) and caches the
token in memory until `expires_in`. Authorization code (`flow: accessCode`, needs `clientId`) is signed in through
`POST /_sim/api/connections/<connection id>/authorize`: it answers 202
`{ connectionId, authorizeUrl, redirectUri, expiresAt }`; open `authorizeUrl` in a browser within 10 minutes. The
authorization server redirects to a one-time loopback listener (`http://127.0.0.1:<port>/callback`, PKCE `S256`),
which exchanges the code and refreshes the token later with its refresh token. A refreshed token stays when the flow
run that needed it fails. `GET /_sim/api/connections` lists the
connections and `GET /_sim/api/connections/<connection id>/authorization` answers
`{ signedIn, expiresAt, refreshable }`; a connection of another flow answers 400 `ConnectionNotAuthorizationCode`, an
unknown one 404 `ConnectionNotFound`. Until sign-in, or on a refused sign-in or token request, calls answer 401
`ConnectionUnauthorized`. Any other OAuth flow (implicit, password) is never signed in locally: its connector is not
blocked, a connection with a static token reference (`auth.token: env:<NAME>`) sends it as `Authorization: Bearer`,
and a call on a connection without one answers 501 `OperationUnsupported`. For each cloud flow that uses such a
connection without a token, the flow's entry in `GET /_sim/api/operations` lists a `CONNECTOR_AUTH_UNSUPPORTED` warning
in `contract.warnings` naming the connector, the connection, the actions and the OAuth flow; the same warning, with the
flow name (`flow`) and `operationKey`, is reported once in `GET /_sim/api/diagnostics` and in the preflight report's
`diagnostics` (`GET /_sim/api/preflight`, `mirage preflight --json`). Authorization-code tokens are
[sealed](#flow-runs-waits-and-approvals) in state; tokens and secrets never reach diagnostics or `/_sim` answers.

Anything else blocks the connector and makes its actions unsupported with a named diagnostic:
`CONNECTOR_POLICY_UNSUPPORTED`, `CONNECTOR_MEDIA_TYPE_UNSUPPORTED`, `CONNECTOR_SCRIPT_MISSING`,
`CONNECTOR_SCRIPT_OPERATION_UNKNOWN`, `CONNECTOR_OPENAPI_VERSION_UNSUPPORTED`, `CONNECTOR_OPENAPI_INVALID`,
`CONNECTOR_AUTH_UNSUPPORTED`; an unknown operation id is `CONNECTOR_OPERATION_UNKNOWN`.

### Flow runs, waits and approvals

Both hosts keep one run store (capability `flow-runs`). Every flow kind (row triggers, `ExecuteWorkflow`, portal
request flows, child flows) runs as a tracked run. The run and its actions commit as they go, so a failed run keeps its
`Failed` row and the rows it wrote.

- **Rows.** Mirage writes history immediately. Scheduled runs use `Scheduled` in the table and `Recurrence`
  in the simulator. Use `workflow` to expand the related workflow and `createdon` or `modifiedon` for time filters.
  Each run records `flowrunid`, `workflowid`, `status` (`Running`, `Waiting`, `Succeeded`,
  `Failed`, `Cancelled`, `TimedOut`), `starttime`, `endtime`, `duration`, `triggertype`, `correlationid`, and
  `errorcode`/`errormessage` on failure. A run that a failed action failed has `ActionFailed` "An action failed. No
  dependent actions succeeded."; `failedAction` of the run, its journal, its trace and the diagnostics name the action. Replay state lives in `state.simulator.flowRuns[<runId>]` (definition hash,
  trigger input until the run ends, configured `steps`, the journal of executed connector actions, the current wait).
- **From a test.** `simulator.flowRuns({ processId, status })` and the same method of `connectRuntime` list the runs
  ([example](../../docs/public-api.md#read-flow-runs)). `triggerRow` names the row that started a run: `{ table, id }`, or
  `null`.
- **Failed action.** Every read of a run, `/_sim/#flows`, the error answer of `POST /_sim/api/flow-runs` and the diagnostics
  `FLOW_TRIGGER_FAILED` and `FLOW_RUN_RESUME_FAILED` have `failedAction`:
  `{ action, iteration?, type, status, code, statusCode?, message }`. `action` is the path through scopes, branches
  (`<condition>/else/<action>`, `<switch>/case:<name>/<action>`) and loops, `iteration` the same path with the turn of each loop
  (`Each/Call#3`, absent in the first turn). A failure that a later action handled is not named; of several, the last one is.
  In a run with secured data `message` is `null`. It is `null` for a run that no action failed.
- **Retention.** The organization's `flowruntimetoliveinseconds` sets the lifetime of completed rows
  (28 days by default). Zero discards completed history. Local limits also apply. The newest 200 runs, the journals of the newest 50 finished runs and 200 finished approvals are kept
  (`FLOW_RUN_JOURNAL_PRUNED`); running and waiting runs and pending approvals are never pruned.
- **Waits.** A run suspends on a `Wait` (`inputs.interval { count, unit }` with Second to Week or a whole number of
  calendar Months, where a short month clamps the day, or `inputs.until.timestamp`) or a waiting
  approval, recording
  `wait = { kind: 'delay' | 'approval' | 'webhook' | 'child', id, actionPath, until?, timeoutAt?, assignedTo? }`.
  `until.timestamp` takes only a time in UTC that ends in `Z`; without a zone, with an offset or as a plain date the action
  fails with `BadRequest`, and a past time ends the wait at once.
  Timers run on the store's scheduler (`runDue()`/`advance(ms)` when manual): a delay ends `Succeeded`, a timeout ends
  the action and any pending approval `TimedOut` so `runAfter: ['TimedOut']` branches can run. Waits are re-armed
  at the end of the next start, and one that ended or was answered meanwhile resumes then. A run that was still executing
  when the runtime stopped ends `Failed` with `FlowRunInterrupted` (diagnostic `FLOW_RUN_INTERRUPTED`): its finished
  actions stay done and it is not run again. A waiting action also suspends inside `Foreach` (concurrent included) and `Until`; only a run
  without a run store answers 501 `FlowSuspendNotWired`: mock or disable it.
- **Resume** is deterministic replay. Non-secret parameter values are frozen when the run starts, `Secret` parameters
  are resolved again. `resume(runId, outcome)` answers `{ steps, journal, input, parameters, replay, processId,
correlationId, definitionHash }`; `steps` maps every journalled action path (a repeated loop action is `<path>#2`)
  and the suspended action to mocks, so completed connector writes are not repeated. A replay that reaches a live
  provider call with a journalled path unreplayed, or ends with one, fails `NotResumable` (`ReplayDiverged`); a changed
  definition hash or a definition that left the sources also fails `NotResumable` (409); a second resume of the same
  wait answers 409 `FlowRunNotWaiting`, and the host ignores a repeated answer (`FLOW_RUN_RESUME_IGNORED`), also when the
  run already waits again. An on-demand run without a Response requirement keeps that across resume.
- **Secure outputs** (`runtimeConfiguration.secureData` covering `outputs`) are sealed in the journal; views show only
  `{ status, secure: true }`. What an HTTP Request trigger with secure outputs received is sealed in the run's state too. A
  memory-only runtime cannot open them after a restart: the resume fails `NotResumable` (`SecureOutputs (action <path>)` or
  `SecureOutputs (trigger)`).
- **Retry.** `inputs.retryPolicy` on a connector action takes `{ type: 'fixed' | 'exponential' | 'none', count: 1–4,
interval: <ISO 8601, at most one day> }` (`none` takes only `type`); `ProviderUnavailable`, `ProviderTimeout`, 408, 429
  and 5xx are retried up to `count` times after the first attempt on the scheduler (exponential waits
  interval × 2^(n−1)), each attempt journalled under `attempts`; other answers are not retried. A policy on a built-in
  action or with invalid values is 400 `InvalidRequest`.
- **Services that call back.** Each Dataverse action of a run is a request of its own and is committed when it answers;
  only a `ChangeSet` is atomic. So a service that an `Http` action, a custom connector or a pack handler calls can read
  and change the row that the run just created, and write other rows, before it answers. Later actions of the run see
  those changes, an update writes its own columns only, and the last write to a column stays. No request waits for the
  run, also during a retry, and the finished actions stay when the run fails. Child flows, parallel branches and loops
  work the same way. Recorded on 2026-12-23 in two runs, with a delay in the place of the service; a `ChangeSet`
  follows its [documentation](https://learn.microsoft.com/power-automate/dataverse/change-set).
  A run that starts inside an open transaction, for example when pack code starts it in `store.transact`, is part of
  that transaction and commits nothing on its own. While it waits, a service does not see its rows. An update or delete
  that the called service makes of a row that the transaction changed is answered at once, and the transaction then fails
  with 409; that of a page in a browser waits until the transaction ends
  ([which requests wait](dataverse-plugins.md#service-callbacks-during-clr-execution)).
  A reset or a preset does not wait for a run either: a run that it removed starts no further action.
- **Child flows.** A `Workflow` action runs its child through the internal `flow` connector (`RunChildFlow`) as its
  own run (trigger type `ChildFlow`), whose rows stay when the parent fails later. The child needs an exported definition (404
  `ChildFlowNotFound`) with a manual `Button` trigger or an HTTP Request trigger (else 400 `ChildFlowTriggerUnsupported`).
  The callers that an HTTP trigger names restrict its URL, not a parent flow. It needs no exported choice of
  its own and no activation (a Draft child runs), but a child in mock, disabled or handler mode fails 501 `ChildFlowNotExecutable`. The answer has the headers of
  the Response, then the `Content-Type` of its body when the Response sets none, also for "Respond to a Power App or flow":
  text is `text/plain; charset=utf-8`, an object, array, number or yes/no value `application/json; charset=utf-8`. A Response
  without a body, or with `null`, has no type, and its answer has no `body`; an empty text has the type of text and no `body`.
  The `Content-Length` and `x-ms-*` headers that a hosted parent also gets are not given. A child Response of 400 or
  above fails the parent action. So does a child that ends without its Response, because none was taken, an action before it
  failed or `Terminate` ended the run: the action has the code `BadGateway`, the status 502 and the body error `NoResponse` with
  the child's run id, and the run of the child keeps the reason. Online, the default retry policy calls such a child again
  until the action times out; Mirage calls it again only for an explicit `retryPolicy`,
  because a local development tool has no use for the repeated calls. Turning on a flow through the Dataverse API is refused with 400 `0x80060467` while a child that it calls has no
  Response action at all (`ChildFlowMissingResponseOperation`, recorded 2026-12-24, two runs) or a connection reference with
  `runtimeSource: invoker`, the connection of its caller (`ChildFlowUnsupportedForInvokerConnections`, recorded 2027-01-01, three
  runs). `mirage inspect` lists such a parent as `unsupported`, and it stays a placeholder unless its mode is set to `exported`. A child that answered before waiting answers its
  parent at once and keeps running. A child that waits first suspends its parent (wait kind `child`, `id` the child
  run); when it completes, a still-waiting parent resumes with its Response (400 and above, or a failed, cancelled or
  timed-out child, fails the action). `POST /_sim/api/flow-waits/<id>` refuses a child wait with 409
  `FlowWaitOwnedByChild`. Only an untracked parent cancels a waiting child and fails 501
  `ChildFlowSuspendUnsupported`.
- **Cancel.** `CancelAllCloudFlowRuns` cancels the workflow's `Running` and `Waiting` runs (stopping timers and
  pending approvals; a call in progress is ended), then updates other open `flowrun` rows to `Cancelled` through the record path; `flowrun` is an
  elastic table, so a failed update does not roll back earlier ones.

**Sealed values.** Secure outputs, authorization-code tokens and per-flow HTTP callback keys are sealed with
AES-256-GCM under `mirage-vault.key` in the runtime's state directory, readable by the current user only (sealing fails
with `VaultKeyAclFailed` when Windows cannot restrict it). The key never reaches state, configuration, diagnostics or
`/_sim`. Without a state directory the key lives in the process only.

**Approvals.** The `approvals` provider stores each approval in `state.simulator.approvals[<id>]` (`title`,
`assignedTo` split on `;`, `details`, `status` `Pending` → `Approved` | `Rejected` | `Completed` | `TimedOut` |
`Cancelled`, `responses`). `CreateAnApproval` answers at once; `StartAndWaitForAnApproval` and a pending
`WaitForAnApproval` suspend only for a caller passing `context.canSuspend` (else 501 `FlowSuspendNotWired`), with a
default `timeoutAt` of 30 days, the Power Automate run limit.

| `approvalType`    | Completes when                                                                          |
| ----------------- | --------------------------------------------------------------------------------------- |
| `Basic` (default) | the first response; `Approve` or `Reject` (case-sensitive) is the outcome               |
| `AwaitAll`        | any `Reject` (as `Rejected`), or every assignee approved                                |
| `Custom`          | the first response, which must be one of the `;`-separated `responseOptions` (required) |
| `CustomAwaitAll`  | every assignee answered; the outcome joins the responses                                |

Any other type, or a Custom type without `responseOptions`, is refused at creation (400 `ProviderFailed`). A response
must come from an assignee (email or id, case-insensitive; else 403 `ApprovalResponderNotAssigned`), once per assignee
(else 409 `ApprovalAlreadyAnswered`), with an outcome among the type's options (else 400 `InvalidRequest` listing
them); a response without a responder counts for the only assignee, and with several the 400 `InvalidRequest` names
them. At `timeoutAt` the approval and the action end `TimedOut`. A completing response
answers `{ statusCode: 200, body: { name, title, details, outcome, requestDate, completionDate, responses: [...] } }`
with field names from the Approvals output definition; while `Pending` it answers `statusCode: 202` with
`completed: false`. Status codes and the dynamic envelope are not reproduced exactly.

#### Administration routes

Every `POST` needs the administration token in `x-sim-csrf` (`csrf` of `/_sim/api/status`, or `simulator.csrf`); answers
pass through `redactSecrets`.

| Route                                             | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /_sim/api/flow-runs?processId=&status=`      | Run summaries, newest first, each with the `triggerRow` that started it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET /_sim/api/flow-runs/<runId>`                 | One run with its journal; never trigger input or secure outputs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET /_sim/api/flow-waits?state=overdue\|pending` | Waiting runs and their waits; an approval wait carries an `approval` block (type, title, options, assignees, responses, awaiting, requireAll).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /_sim/api/flow-waits/<waitId>`              | `{ outcome, responder, comments }` for an approval, `{ outputs }` for a delay or webhook wait. Records the response and schedules the resume (202) once the approval completes; a still-pending approval answers 202 with `scheduled: false`. A run that a reset or a preset removes while the answer is recorded: 404 `FlowRunNotFound` with its `runId`, and nothing resumes. Without a resume function: 501 `FlowResumeNotWired`, nothing changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /_sim/api/flow-runs`                        | `{ processId, input }` starts a tracked run (trigger type `Manual`) of a manual, HTTP Request, Recurrence or pack connector-trigger flow whose choice is exported: 201 with the summary, plus `response` when the run answered a Response (also when it waits after answering); another choice 409 `FlowNotExecutable`, another trigger 400 `FlowTriggerUnsupported`, a flow without an exported definition 404 `FlowNotFound`, a run that fails because its identity lacks a grant 403 `LocalBackendPermissionDenied`, a run that a reset or a preset removes before this answer 404 `FlowRunNotFound` with its `runId`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /_sim/api/flow-triggers/<flowId>`           | Runs an HTTP Request trigger flow with the JSON body; answers the Response status and body with only the Response's `content-type` and `x-*` headers (never `x-sim*`, `x-trace-id`, cookies, `location` or CSP). Text is answered as it is (`text/plain` without a content type, also when it looks like XML or JSON), a `{ "$content-type", "$content" }` body as its bytes and any other body as JSON; a null or missing body is empty, without a content type. The answer carries `x-content-type-options: nosniff` and, unless it is JSON, `content-security-policy: sandbox`, so a page a flow answers runs no script on the simulator origin. Values named like credentials are masked; the signed callback URL answers them unchanged. The host adds its own `x-trace-id` and `x-sim-span-id`. The route answers also when the run waits after answering, and 202 `{ runId, status }` without a Response. A run that waits first keeps the request open for its Response, at most 120 seconds (504 `ResponseTimeout`); a reset or a preset that removes the waiting run ends the wait with 409 `FlowRunCancelled`. |
| `GET /_sim/api/flow-triggers`                     | One entry per Recurrence, HTTP Request and pack-hosted connector-trigger flow: `kind`, `state` (`scheduled`, `subscribed`, `on-demand`, `inactive`), `nextRun` and why an entry is inactive. Reading only lists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Local portal routes

- `GET /search/` renders the default search page (`portal-search.mjs`) when the export has none, following the
  `Search/*` site settings and table permissions, with the usual portal response headers and
  `x-sim-route: portal-search-local`. See [Liquid parity](liquid-parity.md#search).
- `/_services/sharepoint-data.json|addfiles|addfolder|deleteitem/<website>` are the Power Pages document control's
  services, and `/_apps/portal-documents/<table>/<id>/<name>` downloads a listed file; see
  [SharePoint documents](sharepoint.md#power-pages-document-control).
- `/__sim-static/pages-client-api.js` serves the `$pages` client API script for pages that do not load the platform
  bundles. See [forms and lists](forms-lists-parity.md#modern-lists-and-the-client-api).

## Local services

Azure Functions, Azurite, the Service Bus emulator and other loopback HTTP services are declared and probed, never
started. Run them yourself (Functions with Core Tools `func start`, the emulators as their docs describe). Core talks to
the two emulators as providers: [Azurite storage](storage-providers.md#azurite) and the
[Service Bus emulator bus](messaging-and-outbox.md#service-bus-emulator).

```yaml
localServices:
  functions: { kind: http, baseUrl: 'http://localhost:7071', probe: '/admin/host/status', browserAccess: true }
  azurite:
    { kind: azure-storage, blob: 'http://127.0.0.1:10000/devstoreaccount1', probe: '/devstoreaccount1?comp=list' }
  servicebus: { kind: service-bus, connectionStringVariable: FX_SB_EMULATOR }
  fx-api: { kind: http, baseUrl: 'http://127.0.0.1:5000' }
```

- Settings validation requires every `baseUrl`, `blob` and probe to stay on localhost, 127.0.0.0/8 or ::1, a probe to
  be a path on that origin, and refuses a `connectionString` key (name an environment variable in
  `connectionStringVariable` instead). A refusal names the key path, for example
  `sites.example.mirage.localServices.f.baseUrl must be an http(s) URL on localhost, 127.0.0.0/8 or ::1`.
- Preflight sends one GET per service without redirects, ended by a caller's `timeoutMs` or the 30-second
  idle window, and answers `{ id, kind, reachable, status, required, message }` without throwing; messages show origin
  and path only. A Service Bus entry reads its variable at probe time and checks the emulator's loopback health
  endpoint; an unset variable is reported by name.
- The capability registry lists each service as a `contract` capability `local-service:<id>` with
  `requires: ['external-process:<id>']` and lifecycle `external-process`.
- For a portal page that calls an HTTP service from the browser, set `browserAccess: true` on that service or select
  **Allow portal pages to call this web service** in Setup under **Outside services**. With portal confinement
  enabled, Mirage adds the configured origin to `connect-src`. Use `localhost` for an IPv6 service because browsers do
  not accept a literal IPv6 address in this directive. The HTTP service must allow the portal origin in its CORS policy.
  Any CSP configured in the portal's site settings also applies.
- Route a cloud URL to a local service with a connection's `settings.rewrites`
  ([connections and connectors](#connections-and-connectors)).
