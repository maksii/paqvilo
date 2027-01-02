# Local corrections of an exported portal

An exported portal does not always run locally as it is: a template has a defect that the owners of the portal must
repair, the export lacks what the hosted site has, or a value of one environment is wrong. Do not edit the export or a
deployment profile for that. Declare a correction: Mirage applies it in memory, every report shows it, and it stops
applying by itself when the source is repaired.

## When to write one

| Situation                                                                                        | Use                                                                              |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| The portal has a defect that is not repaired yet                                                 | A correction with `purpose: fixes-defect`                                        |
| The export differs from what the hosted site shows                                               | A correction with `purpose: matches-live`                                        |
| A value makes sense on your computer only                                                        | A correction with `purpose: local-only`                                          |
| An environment has its own values, and they are uploaded with a profile                          | A [deployment profile](deployment-profiles.md)                                   |
| The hosted site behaves in a way that no export records                                          | An [`observed` setting](../../docs/configuration.md#observed-platform-behaviour) |
| The Solution export lacks a column, a variable or a plug-in step that the hosted environment has | A correction with `create` ([below](#solutions-flows-and-roles))                 |
| A backend that is not there: a flow, a plug-in, an outside service                               | [Operations](operations.md) or a [data pack](data-packs.md)                      |
| The change needs logic, such as a loop over all templates                                        | A [pages module](deployment-profiles.md#compute-the-patches), which has no guard |
| You own the source and can repair it now                                                         | An edit of the source                                                            |

`paqvilo mirage compare-hosted --draft` [writes such entries](hosted-comparison.md#review-the-draft) from the differences
between a profile and the hosted site.

## Example

Name the file in the settings of the site. A list of files is accepted too, and the files of several levels
[add up](#where-to-name-the-files).

```yaml
# paqvilo.config.yml
sites:
  sample:
    source: portal
    environments: { dev: https://sample-dev.example.com }
    mirage:
      corrections: corrections/site.yml
```

```yaml
# yaml-language-server: $schema=../node_modules/paqvilo/schemas/corrections.schema.json
# corrections/site.yml
corrections:
  - id: report-title-quotes
    purpose: fixes-defect
    reason: A title with a quotation mark ends the script, and the report list stays empty.
    defect: https://tracker.example.com/items/101
    target: { webtemplate: Orders - Reports }
    replace:
      - find: 'const title = "{{ report.x_title }}";'
        with: |-
          const title = "{{ report.x_title | replace: '\\', '\\' | replace: '"', '\"' | replace: '<', '\u003c' }}";

  - id: order-status-column
    purpose: fixes-defect
    reason: The order page reads x_status, and the setting does not name it.
    defect: '102'
    target: { sitesetting: Webapi/x_order/fields }
    include: [x_status]
    changesAccess: true

  - id: sign-in-dialog
    purpose: matches-live
    profiles: [dev]
    reason: The snippet was switched on after the export.
    evidence: Seen on dev, 2026-11-02
    target: { contentsnippet: Site/SignIn/DialogEnabled }
    expect: 'false'
    set: 'true'
```

`paqvilo mirage corrections --site sample` then lists each entry with its status. The comment on the first line gives your
editor the [schema of a corrections file](../../docs/configuration.md#check-the-files-in-your-editor).

The text of a `fixes-defect` entry must also be right in the portal's own source, because its owners will copy it. The first
entry writes the escapes with `replace`: Power Pages has [no `json` filter](liquid-parity.md#the-json-filter), so
`| json` would change nothing, and `| escape` would show `&quot;` in the title.

## Keys of an entry

| Key             | Meaning                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | A name of its own: letters, digits, dots, hyphens and underscores. The reports use it.                                                                             |
| `purpose`       | `matches-live` (as on the hosted site), `fixes-defect` (better than the hosted site) or `local-only`.                                                              |
| `reason`        | Why the correction is needed, for a reader who does not know the portal.                                                                                           |
| `defect`        | The link or number under which the owners of the portal know the defect. Required for `fixes-defect`.                                                              |
| `evidence`      | Where and when you saw it on the hosted site. Required for `matches-live`.                                                                                         |
| `profiles`      | The deployment profiles for which it applies, with every profile that extends one of them. Without it: every one, and a start without a profile.                   |
| `target`        | One table word and one record, by name or id: `{ webtemplate: Main }`. The table can have its prefix.                                                              |
| `field`         | The column, with or without its prefix. Default: `value` of a snippet, setting or variable, `source` of a template, `filecontent` of a web file, `copy` of a page. |
| `targets`       | Instead of `target`: [several environment variables](#several-variables-in-one-entry).                                                                             |
| `optional`      | `true` lets [a file that the entry names](#a-file-that-not-everybody-has) be missing.                                                                              |
| `changesAccess` | `true` states that the entry changes who may read or write. Without it such an entry is refused.                                                                   |

Put a name with only digits, and `'true'` and `'false'` of a snippet or setting, in quotation marks.

A name must find one record. For a record that exists in several languages add `language` to `target`: a code, name, LCID
or id, as in `{ contentsnippet: Orders/Title, language: de-DE }`. A page content field without a language needs a page
with one language. An active record goes before inactive ones of the same name.

`target` also names what is no portal record: an environment variable, a column, a connection reference, a plug-in step, a
cloud flow, a contact or an application user. See [Solutions, flows and roles](#solutions-flows-and-roles).

## The six changes

Each entry has exactly one of them. Each has a guard: a condition on the source without which nothing is changed.

| Change    | Effect                                                         | Guard                                                        |
| --------- | -------------------------------------------------------------- | ------------------------------------------------------------ |
| `set`     | Replaces the whole value                                       | `expect`, the value that the source has now                  |
| `replace` | Replaces parts of a text                                       | Each `find` occurs exactly `count` times (default 1)         |
| `include` | Adds names to a comma-separated list, or web roles to a record | At least one is missing                                      |
| `exclude` | Takes names out of such a list, or web roles from a record     | At least one is there                                        |
| `active`  | Switches the record on (`true`) or off (`false`)               | The record has the other state                               |
| `create`  | Adds a record with these fields                                | The run has [no such record](#records-that-the-export-lacks) |

- A value of `set` or `expect` is a text, number, `true` or `false`, or one of these objects:
  - `{ file: ./files/orders.css }`: the content of a file, relative to the corrections file.
    Use `{ file: ./files/orders.css, sha256: … }` to require a specific download. Supply the 64 hexadecimal digits of
    its SHA-256 digest. Mirage checks the exact bytes, including line endings, whenever it reads the file. Even an
    optional file must match if present.
  - `{ profile: test }`: what the record has with that deployment profile. Nobody has to copy the value.
  - `{ export: true }`: what the export has, without the profile. For a variable, the value of the Solution.
  - `{ sha256: … }`: only for `expect`, the hash of a large file.
- `expect: any` accepts every value that a portal record, an environment variable or a connection reference has, so
  one entry covers profiles that each have another value. The record or variable must exist. Only `purpose: local-only` takes it, because such an
  entry never says that the source was repaired. For the text `any` itself write `expect: { sha256: … }`, and in a flow `expect: { json: any }`.
- `expect: { profile: dev }` in an entry with `profiles: [dev]` compares the value with itself. `--check` reports it as
  `CORRECTION_EXPECTS_OWN_PROFILE` and exits 1.
- `expect: ''` also means that the field is missing. For an environment variable, `expect: null` means that neither the
  profile nor the Solution sets a value.
- `replace` is a list of `{ find, with, count }`. All of its steps apply, or none. There are no patterns. It changes texts
  only: a number, a lookup or a list of roles gives `source-changed`. When a text to remove (`with: ''`) is gone, the
  status is `source-changed` too: whether it was repaired cannot be told.
- A step `{ after, before, with }` replaces what lies between two texts, whatever that is; `with: ''` removes it. Both texts
  stay, and each must occur exactly once, `after` first. Use it for a block whose inside differs between environments.
- `include` and `exclude` on a column that links web roles take their names or ids and leave the other roles alone.
- A list that is only `*` names everything: `include` is not needed and `exclude` is refused (`source-changed`). Beside other
  names a `*` names nothing, so both work on `x_name,*`. An `exclude` that would leave only `*` is refused too.
- `replace`, `include` and `exclude` need UTF-8 text. For a file in another encoding use `set` with the whole file.
- `create` needs the fields without which the portal does not serve the record: `value` for a snippet or setting,
  `source` for a template, `partialurl` and `parentpageid` for a web file, `partialurl`, `parentpageid` and
  `pagetemplateid` for a page. `create.id` sets the id; otherwise it follows from the id of the entry and stays the same.
- Line ends do not matter when texts are compared. The content of a web file is compared byte for byte, unless the extension
  of its name, or else its `mimetype`, says that it is text, such as CSS, JavaScript, JSON, SVG or HTML.

## Records that the export lacks

`create` adds a record for the profiles that the entry names. [`compare-hosted --draft`](hosted-comparison.md#review-the-draft)
writes such entries for the records that only the hosted site has.

```yaml
# corrections/hosted-only.yml
corrections:
  - id: reviewers
    purpose: matches-live
    reason: Only the hosted site has this web role.
    evidence: Seen on dev, 2026-11-02
    changesAccess: true
    target: { webrole: Reviewers }
    create: { id: 0b6c2f5e-4b0a-4a55-9d0e-1f6a7c1d2e3f, authenticatedusersrole: false }

  - id: cases-of-reviewers
    purpose: matches-live
    reason: Only the hosted site has this table permission.
    evidence: Seen on dev, 2026-11-02
    changesAccess: true
    target: { tablepermission: Cases }
    create:
      entitylogicalname: x_case
      scope: 756150000
      read: true
      entitypermission_webrole: [0b6c2f5e-4b0a-4a55-9d0e-1f6a7c1d2e3f]
```

- The name of a table permission is its `adx_entityname`; the table it is for stands in `adx_entitylogicalname`.
- Without `create.id`, no record of this name (and language) may exist. Pages, web files, table permissions, page rules and
  website access can share a name, so with `create.id` the ID tells them apart. Such an entry is `not-needed` once the
  export has the record, also under another ID with the same values. It is `source-changed` when the export has another
  page or file at the address.
- Every link to another record of the portal (a web role, a page, a page template, a parent permission, a language, a form step
  and so on) takes the ID of that record, never its name. A name gives `target-missing`, and the message shows the ID of each record
  that has the name, or a similar one. An ID that the run does not have is `target-missing` too. A record that another
  entry creates with that `create.id` is made first, wherever the two stand. Two new records can name each other, such as a form step and the one before it.
- The text of a page in one language is a page of its own: `isroot: false`, `rootwebpageid` and `target.language`.
- A web file without `filecontent` is one that the export lists without content:
  [`capture-web-files`](platform-resources.md#web-files-without-content) reads it from the reference site. With
  `filecontent`, its `--refresh` says whether the hosted file is still the same.
- A record that decides who may read or write needs `changesAccess: true`. That is each web role, table permission, page rule
  and website access, and each page with a publishing state or with `isroot: false`.
- A page rule or website access without web roles, by an empty list or without the field, names nobody, as on the hosted site. A
  Restrict Read rule then lets nobody in: alone it closes its page, and beside another Restrict Read rule of an enhanced
  site it changes nothing. On a standard site it closes the page also beside another rule. To add roles later, use `include`.
- A second record of a name makes that name ambiguous for other entries: they then need the ID in `target`.
- `--corrections none` shows the site without these records. `--corrections faithful` keeps those with
  `purpose: matches-live`, because the hosted site has them.

## Changes inside a text and a list of roles

```yaml
# corrections/orders.yml
corrections:
  - id: report-script
    purpose: local-only
    reason: The block between the two marks calls a service that differs in each environment.
    target: { webtemplate: Orders - Export }
    replace:
      - after: '// service: start'
        before: '// service: end'
        with: "\nconst service = '/local';\n"

  - id: orders-without-editors
    purpose: matches-live
    reason: The hosted permission is no longer linked to the editors.
    evidence: Seen on dev, 2026-11-02
    changesAccess: true
    target: { tablepermission: Orders }
    field: entitypermission_webrole
    exclude: [Order Editors]
```

## Solutions, flows and roles

These targets are no portal records. An entry has the same keys, guard, status and switch as any other.

| `target`                           | Change                      | What it does                                                          |
| ---------------------------------- | --------------------------- | --------------------------------------------------------------------- |
| `column: x_order.x_section`        | `create`                    | Declares a column that the export lacks                               |
| `environmentVariable: x_Limit`     | `set`                       | Sets the value; `expect: null` when nothing gives it one              |
| `environmentVariable: x_Limit`     | `create`                    | Declares a variable that no Solution defines, with or without a value |
| `connectionReference: x_Mail`      | `set`, `create`             | Gives the reference a connection, or declares the reference           |
| `pluginStep: Check orders`         | `set`, `create`             | Points the step at another plug-in type, or declares the step         |
| `flow: Notify buyer`               | `set`, `replace`            | Changes one value inside the definition; `field` is its JSON pointer  |
| `contact: pat@example.com`         | `include`, `exclude`        | Gives or takes web roles, by name or id                               |
| `applicationUser: Order functions` | `set`, `include`, `exclude` | Changes the security roles of the local user of an application        |

```yaml
# corrections/solution.yml
corrections:
  - id: order-section
    purpose: matches-live
    reason: The order page selects x_section, and the Solution export lacks the column.
    evidence: Seen on dev, 2026-11-02
    target: { column: x_order.x_section }
    create: { type: lookup, label: Section, targets: [x_section] }

  - id: region-for-test
    purpose: local-only
    profiles: [test]
    reason: The settings file of test does not name x_Region.
    target: { environmentVariable: x_Region }
    expect: null
    set: north

  - id: order-limit
    purpose: fixes-defect
    reason: The order page reads x_Limit, and no Solution and no profile has it.
    defect: '103'
    target: { environmentVariable: x_Limit }
    create: { type: number, value: 5 }

  - id: mail-connection
    purpose: local-only
    reason: No profile names a connection for x_Mail.
    changesAccess: true
    target: { connectionReference: x_Mail }
    expect: null
    set: local-mail

  - id: check-orders-type
    purpose: fixes-defect
    reason: The step names a plug-in type that the assembly no longer has.
    defect: '104'
    changesAccess: true
    target: { pluginStep: Check orders }
    expect: null
    set: Contoso.Rules.Check

  - id: audit-step
    purpose: matches-live
    reason: The step is registered in the environment and is in no Solution.
    evidence: Seen on dev, 2026-11-02
    changesAccess: true
    target: { pluginStep: Audit later }
    create:
      message: Update
      table: x_order
      stage: PostOperation
      mode: Asynchronous
      type: Contoso.Rules.Audit
      filteringAttributes: [x_name]
      images: [{ alias: before, type: PreImage, attributes: [x_name] }]

  - id: notify-recipient
    purpose: local-only
    reason: The local run must not address the buyer.
    target: { flow: Notify buyer }
    field: /properties/definition/actions/Compose/inputs/to
    expect: old@example.com
    set: test@example.com

  - id: pat-edits-orders
    purpose: local-only
    reason: Pat tests the editor pages.
    changesAccess: true
    target: { contact: pat@example.com }
    include: [Order Editors]

  - id: functions-least-roles
    purpose: matches-live
    reason: The application is no administrator in the environment.
    evidence: Seen on dev, 2026-11-02
    changesAccess: true
    target: { applicationUser: Order functions }
    expect: [System Administrator]
    set: [Basic User]
```

**Column.** `type` is `string`, `memo`, `integer`, `bigint`, `decimal`, `double`, `money`, `boolean`, `datetime`, `choice`,
`choices`, `lookup` or `uniqueidentifier`. A lookup needs `targets`; a choice needs `options`
(`[{ value: 1, label: Open }]`) or `optionSet`, the name of a choice of the Solutions. `label`, `schemaName`, `required`, `maxLength`,
`precision`, `relationship` and `navigation` are optional. Forms, lists, Liquid, the Web API, Dataverse and plug-ins see the
column like an exported one. The report says "Declared by a correction, not in the export." When a later export has the
column, the entry becomes `not-needed`. A column that only your generated data needs belongs in a
[data pack](data-packs.md); use a correction for one that the environment has and the export lacks.

**Environment variable.** `type` is `string`, `number`, `boolean`, `json`, `datasource` or `secret`. A value of a profile goes
before `create.value`: a profile with another value makes the entry `source-changed`, so leave `value` out when the profiles
have it. A correction repairs what the environments lack and shows in every report; the setting `environmentVariables` holds
the wishes of the local run and go before it. [Reports](deployment-profiles.md#variables-and-connections-without-a-value)
name each variable and connection reference without a value.

**Connection reference.** `set` takes the id of a connection of the setting `connections`, or `{ profile: test }`. `create` takes
`connectorId` and `connectionId`.

**Plug-in step.** `expect` is the present type, by name or id, and `null` when the export names none that the assembly has. When
several assemblies have the type, or none lists it, write `{ type: …, assembly: … }`. The stages are `PreValidation`,
`PreOperation` and `PostOperation`. A declared step also takes `rank` and `configuration`.

**Flow.** `field` starts at the root of the exported file. `set` and `expect` take a text, number, `true` or `false`, `{ json: … }`
for an object or a list, and `null` for no value; `expect` also takes `{ sha256: … }`. `replace` needs a text at that place.

**Contact and application user.** Their roles are data of a run, so the entries apply when the runtime starts, resets or
reloads its content, and win over a change of the same role in `/_sim/`. The local state remembers what they changed: a
run without the entry takes it back. `inspect`, `preflight` and `mirage corrections` cannot see a contact and show `pending`.
A contact is named by id, full name or email address, an application user by client id or display name.

### Several variables in one entry

`targets` gives one explanation to several environment variables. A list gives all of them the same change:

```yaml
# corrections/mail.yml
corrections:
  - id: mail-off
    purpose: local-only
    reason: No local run sends mail, whatever the environment has.
    targets: { environmentVariable: [x_OrderMail, x_ReportMail] }
    expect: any
    set: 'no'
```

A map gives each its own `set`, `expect`, `create`, `changesAccess` or `optional`. What the entry states beside `targets` holds
for each variable that does not state it, and the keys of `create` are merged:

```yaml
# corrections/order-settings.yml
corrections:
  - id: order-settings
    purpose: fixes-defect
    reason: The order page reads these variables, and no Solution declares them.
    defect: '105'
    targets:
      environmentVariable:
        x_PageSize: { create: { type: number, value: 20 } }
        x_Currency: { create: { value: EUR } }
        x_Footer:
    create: { type: string }
```

Each variable has its own row and status in every report, under the id `<id>:<variable>`, such as `order-settings:x_Currency`.
JSON also has the id of the entry as `group`. `--check` calls each variable stale on its own: take that one out of `targets`.

### A file that not everybody has

An entry whose `file` is missing stops the start. With `optional: true` it does not: the entry changes nothing, has the status
`file-missing`, and every start, `preflight` and `--check` warn with `CORRECTION_FILE_MISSING`. Use it for a file that stays
out of version control:

```yaml
# corrections/own-styles.yml
corrections:
  - id: own-styles
    purpose: local-only
    optional: true
    reason: Whoever works on the styles keeps a build beside the project.
    target: { webfile: theme.css }
    expect: any
    set: { file: ./own/theme.css }
```

- The file applies as soon as it is there, also while Mirage runs.
- An entry that changes who may read or write cannot be optional: `optional` together with `changesAccess` is refused, and an
  optional entry on such a record is refused also while its file is missing. Otherwise the rights of a run would depend on
  who has the file.
- A file outside the folder of the configuration is refused, missing or not.

## Order

Export → deployment profile → corrections → `environmentVariables` → values that you change in `/_sim/`.

[`environmentVariables`](../../docs/configuration.md#settings-table) is a setting of a catalogue site
(`sites.<id>.mirage`) and of a project file. When both name a variable, the project file decides; a
[startup profile](data-packs.md#startup-profiles) goes before both. Letter case does not matter.

A guard therefore sees the value that the profile gave. Entries apply in the order of the files. Two entries can replace
different parts of one text; two that set the same field for one profile are refused. The content that a
[pages module](deployment-profiles.md#compute-the-patches) receives in `portal` has no corrections.

A setting that takes its value from an environment variable is corrected through that variable.

## Status of an entry

| Status           | When                                                                           | What to do                    |
| ---------------- | ------------------------------------------------------------------------------ | ----------------------------- |
| `applied`        | The guard holds                                                                | Nothing                       |
| `not-needed`     | The source already has the wanted value                                        | Delete the entry              |
| `source-changed` | The source has another value, or a text to find occurs another number of times | Look at the source again      |
| `target-missing` | No such record, or several with that name                                      | Correct the target, or delete |
| `file-missing`   | An `optional` entry names a file that does not exist                           | Add the file, or nothing      |
| `not-selected`   | It is for another profile, or this run switched it off                         | Nothing                       |
| `pending`        | Only a running Mirage can check it: the roles of a contact                     | Nothing                       |

`not-needed`, `source-changed`, `target-missing` and `file-missing` change nothing and give a warning. The start goes on, because a repair
in the portal must not stop you. A corrections file that is wrong stops the start, and the message names the entry and the
key. While Mirage runs, it reads a changed file again; when the new content is wrong, the last good one stays.

## Choose what a run applies

| Value      | Applies                                                                           |
| ---------- | --------------------------------------------------------------------------------- |
| `all`      | Every entry of the active profile. This is the default.                           |
| `faithful` | All but `fixes-defect`: as near to the hosted site as possible, with its defects. |
| `none`     | Nothing                                                                           |

- `--corrections faithful` on `mirage start`, `dev`, `serve`, `preflight`, `inspect` and `render-sweep`.
- `corrections: faithful` in a [startup profile](data-packs.md#startup-profiles), which sets the default of that profile.
- `/_sim/` → **Environment** → **Corrections**, while Mirage runs. The choice is kept in the local state with the pinned
  profile, and **Use configured defaults** removes it. A runtime without a portal does not switch while it runs.

A value given at the start goes before the kept one.

The setting `corrections` of a catalogue, a project or a portal names files only. `all`, `faithful` or `none` there stops
the start with a message.

## See what applied

| Place                                                             | What it shows                                                                                                                                                                                         |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mirage start`, `inspect` and `preflight`                         | One line, such as `Corrections: 5 applied (2 fix defects, 1 changes access), 1 no longer needed`, and a warning for each entry that no longer matches. JSON has every entry in `corrections.entries`. |
| `mirage inspect`                                                  | Also `profileChanges`: the records that the deployment profile changes, with `computed: true` for a value of a pages module                                                                           |
| `mirage preflight --strict`                                       | Fails for an entry of the active profile that no longer matches (requirement kind `correction`)                                                                                                       |
| `lense doctor --mirage`                                           | Checks the files for every configured profile                                                                                                                                                         |
| `/_sim/` → **Environment**                                        | Each entry with purpose, reason, status, record and file                                                                                                                                              |
| `/_sim/` → **Activity**                                           | The corrections whose records a page used                                                                                                                                                             |
| Response header `x-sim-corrections`                               | The ids of the applied corrections                                                                                                                                                                    |
| `render-sweep`, `runAcceptance`, `observeContext`, `parity-suite` | `corrections: { apply, configured, applied }` in the report                                                                                                                                           |

The header is on every answer that Mirage gives for the portal while any correction applies: pages, fragments, JSON and
files. An answer that the hosted site gives (data or page mode `live`) has none. When local pages with applied corrections
use live data, the diagnostics have the warning `CORRECTIONS_WITH_LIVE_DATA`: a corrected script can save records on the
hosted site that the deployed one cannot. The header does not say that this answer used a corrected record; Activity does. There is no mark
on the page itself, because that would change its layout.

The value of the header has at most 2000 characters. When the ids do not fit, it ends with `, +N more`, where N is the number of
ids that it leaves out. The whole list is in `status.corrections` of `GET /_sim/api/state?summary=1`, with the status, reason and
file of each entry, and in **Environment**. In your own process read it with `status()`:

```js
const { line, applied, entries } = simulator.status().corrections;
```

`simulator.state({ summary: true }).status.corrections` is the same.

`liquid-inventory`, `webapi-inventory` and `query-inventory` read a site with its default deployment profile and its
corrections, as a start does. They say so, list the entries that applied, and mark each corrected item with `correctedBy`,
the id of its entry. `--corrections all|faithful|none` and `--deployment-profile <name>` read another state, and `--bare`
the export as it is. `--portal DIR` names a folder without a configuration, so it reads the bare export. A correction of a
variable, a Solution or a role changes nothing that they count; they give the number of such entries.

The reports about the portal itself still show its defects, and say which of them a correction resolves in a local run:

| Report                                                                                            | A corrected defect or difference                            |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [`PP-API-006`](../../docs/static-analysis.md#web-api-field-lists) of `analyze` and `lense doctor` | `Corrected locally by <id>`; does not count for `--fail-on` |
| [`compare-profiles`](deployment-profiles.md#compare-the-profiles)                                 | `(corrected locally by <id>)`; no unexplained difference    |
| [`compare-hosted`](hosted-comparison.md#read-the-comparison)                                      | `(corrected locally by <id>)`; no open difference           |

## The command

```sh
npx --no-install paqvilo mirage corrections --site sample
npx --no-install paqvilo mirage corrections --site sample --check
npx --no-install paqvilo mirage corrections --site sample --report defects.md
```

- Without an option it lists the entries for the profile that is pinned in the local state, else the default one, or for
  `--deployment-profile test`. It always reads as with `all`.
- `--check` reads every configured profile, and a start without one when no profile is the default. It exits 1 when an
  entry is stale (none of the profiles it is for applies it) or expects the value of its own profile. An entry that `dev` needs and `test` does not is listed and
  does not fail, and neither does a missing file of an `optional` entry. `findings` in the JSON has both kinds with their
  `severity`. Run it in the project's validation. It reads no capture: whether an entry with `purpose: matches-live` still
  matches the hosted site is checked by
  [`compare-hosted --fail-on-rule HOSTED_CORRECTION_CONTRADICTED`](hosted-comparison.md#read-the-comparison).
- `--report FILE` writes Markdown (`.md`) or JSON (`.json`) for the owners of the portal: defect, reason, record, exported
  file and line, present and wanted text of each entry that a profile needs. It leaves out `local-only` entries. Values
  that look like a secret are masked, but read the report before you send it: it quotes the source of the portal.

Use `--project FILE` with `--portal ID` for a project file, and `--json` for machine output.

## Tests and evidence

- `runAcceptance({ corrections: 'none' })` refuses a runtime that has another switch value. A runtime without corrections
  passes with every value.
- `checkCorrections({ config, site })` of `paqvilo/mirage` returns what `--check --json` prints, without a runtime and without
  the command line ([public API](../../docs/public-api.md#check-the-corrections-in-a-test)).
- `parity-suite` compares with the hosted site, so it refuses a runtime that applies `fixes-defect` entries. Start it with
  `--corrections faithful` or `none`. A runtime that the suite starts itself applies none.
- An allowance for an error that a correction removes names it in `correctedBy`
  ([allowances](../../docs/public-api.md#allowances-that-end-with-their-defect)). The id of an entry with `targets` stands for
  each of its variables.

## Where to name the files

The setting `corrections` adds up: the files of each level come after those of the level below, and a file that is named twice is
read once.

| Level, lowest first                 | In a catalogue                   | In a project file          |
| ----------------------------------- | -------------------------------- | -------------------------- |
| Every site or portal                | `defaults.mirage.corrections`    | `corrections`              |
| The sites of one organization       | `organizations.<id>.corrections` |                            |
| One site or portal                  | `sites.<id>.mirage.corrections`  | `portals.<id>.corrections` |
| Your own file, at each of the above | `paqvilo.config.local.yml`       | `<name>.local.yml`         |

**One file for several sites.** Sites that share a Solution name its corrections once, above them:

```yaml
# paqvilo.config.yml
defaults:
  mirage:
    corrections: corrections/shared-solution.yml
sites:
  orders:
    source: portals/orders
    environments: { dev: https://orders-dev.example.com }
  reports:
    source: portals/reports
    environments: { dev: https://reports-dev.example.com }
    mirage:
      corrections: corrections/reports.yml
```

`reports` reads both files. `--check` reads one site, so an entry that only one of the sites needs is stale for the others: put
only what they share into the shared file.

**Personal corrections.** Your own file names only what you add. A shared file that somebody adds later applies to you as well:

```yaml
# paqvilo.config.local.yml
sites:
  sample:
    environments: { local: http://127.0.0.1:8787 }
    mirage:
      corrections: corrections/own.local.yml
```

**Other files instead.** `corrections: { replace: corrections/own.local.yml }` names the only files, a list or one, and leaves out
those of the levels below. `corrections: null` leaves them out and names none.

When a catalogue site links a project file and both have corrections, those of the site apply and those of the project do not.
A project file that [extends a catalogue site](../../docs/configuration.md#standalone-mirage-projects) takes the corrections of that
site, unless it has the setting itself; `corrections: null` leaves them out.

## Boundaries

- Corrections exist in the memory of Mirage. No command writes them to the export, uploads them or makes a profile of them.
- Lense never applies them on a hosted site: the page would match neither your files nor the site, and a corrected script
  could save records that the deployed one cannot. `lense dev` and `lense doctor` say how many the site has. In front of
  Mirage, Lense shows the corrected pages; for a corrected field the source panel names the correction and opens its file
  instead of the export.
- A change of who may read or write needs [`changesAccess: true`](#changes-of-access). Every report marks it.
- Several portals can share one organization and its Solutions. The profile and the switch of the first portal then decide
  about the corrections of the Solutions, for all of them. Name their file for the whole project, or for the first portal
  too: an entry that only another portal has stops the start.
- A corrections file and the files it names must be in the folder of the configuration, also when they are links. The setting takes one file
  name or a list of them, and nothing else.
- A secret in an entry is refused. Use the [`secrets` setting](../../docs/configuration.md#local-runtime-options).
- There are no wildcards and no patterns. Write one entry for each record; only environment variables can share one.

## Changes of access

Mirage compares what a record says about access before and after an entry. When that differs and the entry does not have
`changesAccess: true`, the start is refused, whether the value comes from a text, a file, a profile, the export, a rename or
a variable. An entry that switches such a record on or off counts too. These parts of a portal decide access:

- **Records:** table and column permissions, web roles, page access rules, website access, publishing states and their
  transitions, website languages, server logic and cloud flow registrations.
- **Site settings** that start with `Webapi/`, `Authentication/`, `HTTP/`, `ServerLogic/`, `ImplicitGrantFlow/`,
  `CustomCertificates/` or `KnowledgeManagement/`; the search settings that widen the results; the upload and download
  settings under `Site/FileManagement/`; `Site/EnableDefaultHtmlEncoding`, `Site/DisableFormDataSafeHtmlValidation`,
  `Site/EnableCustomPluginError`, `Connector/ImplicitGrantFlowEnabled` and
  `CustomerSupport/DisplayAllUserActivitiesOnTimeline`. Letter case does not matter, and a setting that becomes or stops being
  one of them by a new name counts.
- **Environment variables** from which one of these settings takes its value, also one that `create` declares.
- **Solutions and roles:** connection references, plug-in steps, the connections and sign-in of a flow, and the roles of
  contacts and application users.
- **Site markers** `Access Denied` and `Page Not Found`: every visitor reads their page, whatever its rules say.
- **Pages and web files:** the parent page, the publishing state, the root page and language of a content page, and the release
  and expiration dates. A new page or file needs no flag for its parent.
- **Lists and forms:** whether table permissions apply, the filters by user, account and website, the OData feed and, while the
  feed is on, every column of the list but its script; the sign-in and record limits of an advanced form.
- **Website:** enhanced authorization and the default language.
- Every column with web roles.

Mirage does not judge what the content of a template, script, snippet, page or form shows or does. A snippet or an own
setting that a template reads as a switch, a query in a template, and a page or file that is switched on or off need no flag.
Neither do another site setting than those above, deployment profiles, pages modules and values that you change in
`/_sim/`.
