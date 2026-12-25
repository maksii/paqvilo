# Dataverse contract modules

Contract modules add Dataverse business-logic capabilities to the local Web API: calculated columns, business rules,
currency, record hierarchy, state transitions, cascades, rollups, formula columns, virtual providers and business
process flows. Each module is a Dataverse API extension with `install`, `reset` and `describe`. `describe()` returns the
module's capability record, which includes its fidelity level, the operations it supports and the source metadata it
needs. A module computes only the subset it documents. Anything outside that subset produces a diagnostic and has no
effect. A trusted data pack can replace the evaluation for a specific column or rule.

Diagnostics are reported once per column or rule. Each module sends them to the `diagnostic` callback passed at install
time. They are also available from the module's `diagnostics()` accessor on the Dataverse API.

Module authors share two helpers from `mirage/lib/dataverse-addon-common.mjs`. `packOverrides(api, name)` reads a pack
export from the runtime's pack export registry (`api.packExport(name)`) as the plain object a module's validator reads,
or `undefined` when no pack exports the name. `onceReporter(diagnostic)` returns
`{ diagnostics, report(entry, key), clear() }`: `report` records an entry (severity `warning` unless the entry names
one) and forwards it to `diagnostic` the first time its key is seen, and `clear()` starts again on reset.

Each module below is installed by the organization runtime through the extension list in
`mirage/lib/dataverse-extensions.mjs`. The level is the module's capability level as its section states it: `behaviour`
means the module executes the operation locally, not that its result is proven against Dataverse. Replay cases ([test
kinds](../../docs/test-kinds.md#replay-cases)) cover parts of calculated columns, cascades, rollups and virtual
providers, as their sections name; for the rest, each test's `@test-kind` names the evidence for its assertions.

| Module                 | Extension name                | Level                                                                                                                                                          | Pack export                                                                  |
| ---------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Calculated columns     | `dataverse-calculated`        | contract (behaviour when pack functions cover every calculated column)                                                                                         | `calculatedColumns`                                                          |
| Business rules         | `dataverse-business-rules`    | contract (behaviour when pack functions cover every Entity-scope rule)                                                                                         | `businessRules`                                                              |
| Currency               | `dataverse-currency`          | behaviour                                                                                                                                                      | none                                                                         |
| Record hierarchy       | `dataverse-hierarchy`         | behaviour once the organization runtime wires the query operators, else contract (resolve operations behaviour)                                                | `hierarchies`                                                                |
| State transitions      | `dataverse-state-transitions` | behaviour                                                                                                                                                      | `transitions`                                                                |
| Cascade                | `dataverse-cascade`           | behaviour                                                                                                                                                      | none                                                                         |
| Rollup                 | `dataverse-rollup`            | behaviour                                                                                                                                                      | `rollups`                                                                    |
| Formula columns        | `dataverse-formula`           | contract (behaviour when a synchronous evaluator or pack function covers the column)                                                                           | `formulaColumns`                                                             |
| Virtual providers      | `dataverse-virtual-providers` | behaviour for the operations a registered provider implements (create, update, delete, retrieve, retrieveMultiple); contract otherwise and for external events | `virtualTableProviders`, `virtualTables` (declarations, `fallback: 'local'`) |
| Business process flows | `dataverse-bpf`               | contract                                                                                                                                                       | none                                                                         |

## Calculated columns

Module: `mirage/lib/dataverse-calculated.mjs`. Capability record: requires `metadata:FormulaDefinition`. `describe(api)`
reports level `behaviour` only when the store has calculated columns and a pack function covers every one of them;
otherwise it reports `contract`, because the evaluators cover only the subsets below.

**Behaviour.** A column with `SourceType` 1 in its metadata is calculated on every read: Web API entity, collection,
property and `$value` reads, expanded rows, FetchXML, `$filter`, `$orderby`, `$apply` aggregates and the portal reads
all use the computed value. The stored value is never returned. A calculated column that reads another calculated column
reads it computed; a chain deeper than five calculated columns reads null with `CALCULATED_UNSUPPORTED`. An `$orderby`
or FetchXML `<order>` on a calculated column whose definition references a parent column or another calculated column is
ignored without an error, and so is one on a column that reads `Now`; the next order column still sorts. A column that
reads only its own row sorts, null first when ascending, and `$filter` works on all of them (recorded 2026-12-23, two
runs). Add an order on an ordinary column when a list must have a fixed order. The value comes from the column's `FormulaDefinition`, evaluated
against the stored row. A field reference can follow one N:1 lookup to the parent row. The value is the
same for a caller who may not read that parent row, also in `$filter`; an `$expand` of the lookup is still refused with
403 `0x80040220` (recorded 2026-12-23, two runs). A decimal result is rounded to the column's precision (`Accuracy` in the
export, 2 when absent) and a whole number result to an integer. A money result is not rounded: 0.125 stays 0.125, only its
formatted value shows the decimals of the column, and its `_base` column reads null (recorded 2026-12-24, two runs, for a
column with `PrecisionSource` 2 in rows of the base currency; other currencies and precision sources are not recorded).

**Designer XAML.** The calculated-column designer stores `FormulaDefinition` as Windows Workflow XAML, and a Solution
export writes it to `Formulas/<table>-<column>.xaml`. Mirage compiles that XAML (`mirage/lib/calculated-xaml.mjs`) with
the non-resolving Solution XML reader and runs it on read; nothing is evaluated as VB. The supported designer forms:

| Designer form                                                                                                                                                                         | Meaning                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ConditionSequence` of `ConditionBranch` steps                                                                                                                                        | IF / ELSE IF / ELSE: the first branch whose condition holds sets the column; when none holds the column is null      |
| `EvaluateCondition` (`Equal`, `NotEqual`, `GreaterThan`, `GreaterEqual`, `LessThan`, `LessEqual`, `Null`, `NotNull` and the text conditions), `EvaluateLogicalCondition` `And` / `Or` | Conditions; a comparison with a null operand is false                                                                |
| `GetEntityProperty` of the row, or of `related_<lookup>#<table>`                                                                                                                      | A column of the row, or of the row one N:1 lookup away                                                               |
| `CreateCrmType` literals, `SelectFirstNonNull`                                                                                                                                        | Typed literals (Boolean, whole number, decimal, float, money, choice, text, date, GUID) and the first non-null value |
| `Add`, `Subtract`, `Multiply`, `Divide`, `Concat`                                                                                                                                     | Exact decimal arithmetic (a null operand gives null, dividing by zero gives null) and text (null reads as empty)     |
| `AddDays`, `AddHours`, `AddWeeks`, `AddMonths`, `AddYears` and their `Subtract` forms (amount, date); `DiffInDays` to `DiffInYears` (from, to); `Now`                                 | Date arithmetic in UTC; every `DiffIn` function counts the UTC unit boundaries between the two times, to minus from  |
| `TrimLeft`, `TrimRight` (text, count)                                                                                                                                                 | The text without that many characters at that end; a null text reads as empty text                                   |

Hosted observations replay as the `dataverse-calculated` parity cases: every captured value of eleven designer
columns, a direct write ignored with 204, and `$filter` and `$orderby` on a calculated column. Columns saved by the
classic calculated-field designer itself add every `Add`/`Subtract` and `DiffIn`
function, `TrimLeft`, `TrimRight`, `Concat` with a null, a Yes/No column (the designer writes its value as `"1"`/`"0"`),
And/Or, column-to-column and text conditions and ELSE IF chains: a `DiffIn` function counts unit boundaries (23:30 to
00:29 is one hour, one day and one year; weeks start on Sunday), and a text condition on a null column does not hold.
`Now` is the time of the request in UTC, cut to whole seconds and the same for every row of an answer; a comparison of a
null date with it does not hold (recorded 2026-12-23, two runs). It is UTC also for a user in another time zone, whose
formatted value shows the user's time (recorded 2026-12-24, two runs).

**Definition.** Creating a calculated column through `EntityDefinitions(...)/Attributes` refuses designer XAML in which
an arithmetic, date or text function reads a `CreateCrmType` literal directly, with 400 `0x80060424` "The \<column\>
field has an invalid XAML formula definition."; the designer wraps every literal in `SelectFirstNonNull`, as
hosted creates show. It also refuses `Now` as the value of a time-zone-independent column (400 `0x8006043b`) or a date-only
one (400 `0x8006043a`), and `DiffInMinutes` from `Now` to a time-zone-independent column (500 `0x8006042c`), as recorded
2026-12-24. Other definitions are accepted; whether a hosted environment refuses another function in the same way is not
recorded.

**Stored text.** A column loaded from a Solution serves its `Formulas` file unchanged as `FormulaDefinition`: the
exported text with its line ends and indentation and without an XML declaration, as an imported column reads on a
hosted environment.

**Subset grammar.** Mirage also reads its own `FormulaDefinition` grammar, which uses XML elements. Element names are case-insensitive and namespace prefixes
are ignored. The root element is either an optional `<Formula>` wrapper around exactly one expression, or the expression
itself.

| Element                                                                                                                       | Meaning                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `<Constant Value="…" Type="number\|string\|boolean\|datetime\|null"/>`                                                        | A literal value. If `Type` is omitted, a numeric value is a number and anything else is text. |
| `<Field Name="column"/>`, `<Field Name="lookup.column"/>`                                                                     | A column of the same row, or a column of the parent row one hop away                          |
| `<Add>`, `<Subtract>`, `<Multiply>`, `<Divide>`                                                                               | Number arithmetic. A null operand gives null, and dividing by zero gives null.                |
| `<Concat>`                                                                                                                    | Text concatenation. A null operand counts as empty text.                                      |
| `<If>` condition, then, else                                                                                                  | A conditional. When `else` is absent and the condition is false, the result is null.          |
| `<Equal>`, `<NotEqual>`, `<GreaterThan>`, `<GreaterEqual>`, `<LessThan>`, `<LessEqual>`, `<And>`, `<Or>`, `<Not>`, `<IsNull>` | Comparisons and logical operators                                                             |
| `<AddDays>`, `<AddHours>`, `<AddWeeks>`, `<AddMonths>`, `<AddYears>` (date, amount)                                           | Date arithmetic in UTC                                                                        |
| `<DiffInDays>`, `<DiffInHours>`, `<DiffInMinutes>`, `<DiffInWeeks>`, `<DiffInMonths>`, `<DiffInYears>` (from, to)             | Date differences in whole units                                                               |

Arithmetic is exact decimal arithmetic.

**Writes.** A create, update or upsert that includes a calculated column succeeds and ignores the value, as the
Dataverse Web API and the portal `/_api` do: nothing is stored for the column, reads compute it,
and an update that carries only calculated columns changes no stored column while `modifiedon` and `versionnumber`
advance, as for an empty update. `CALCULATED_WRITE_IGNORED` is reported once per column so the ignored value is
visible locally.

**Diagnostics.** `CALCULATED_UNSUPPORTED` is reported once per column in these cases:

- the column has no `FormulaDefinition`
- the definition contains a node or a designer activity outside the subsets
- a value has the wrong type, for example text where a number is expected
- a pack function returns a promise

In each case the column reads as null. Mirage never guesses a value.

**Pack override.** A pack's `calculatedColumns` export maps `'<table>.<column>'` to a synchronous function
`(row, ctx) => value`. The function receives a copy of the stored row and
`ctx = { table, column, user, related(lookup) }`, where `user` is null because the platform computes the column. When a
pack defines a function for a column, it replaces the evaluator for that column. `validateCalculatedColumns(map)` checks
the export: each key must have the form `table.column` and each value must be a synchronous function.

**Limits.** Designer XAML outside the forms above (for example a VB expression, or an activity the designer
does not write) reports `CALCULATED_UNSUPPORTED` with the first form it could not read, until a pack supplies a
function for the column. The XAML text length, element count and nesting are bounded.

## Business rules

Module: `mirage/lib/dataverse-business-rules.mjs`. Capability record: requires `workflow:category=2`. `describe(api)`
reports level `behaviour` only when the store has activated Entity-scope rules and a pack function covers every one of
them; otherwise it reports `contract`, because the parser covers only the subset below.

**Behaviour.** A business rule is a `workflow` row that is activated (`statecode` 1), is a definition (`type` 1), has
`category` 2 and names the table in `primaryentity`. Only rules with `processtriggerscope` 2 (Entity scope, which covers
forms and the server) are evaluated by the server.

Rules run in the `beforeWrite` hook for create, update and upsert, before the row is stored and inside the write's
transaction. They are evaluated synchronously in workflow-table order against the merged row: the existing values, with
the request payload applied on top. A rule can change only the payload. It cannot write other rows, so it never
increases plug-in depth. If a rule fails, the whole write is rolled back. The hook runs for every write surface: the Web
API, SDK calls from plug-ins, flow Dataverse actions, the portal `/_api` and portal forms, and the rows messages create.

**Order of an error.** The error of a rule is raised after the stage 10 steps and before the stage 20 steps of a single
create or update. A step that throws at stage 10 therefore wins over the rule, and the rule sees the values that stage 10
left. A value that a stage 20 step sets is not checked again. When several rules hit, the first one answers and the others do
not run. With `Prefer: odata.include-annotations="*"` the answer names `SyncWorkflowExecutionPlugin`, the message name
`IsvAborted` and, in the trace text, each rule that ran (recorded 2026-12-24, two runs, for the Web API). Not recorded:

- rules that set a value. Mirage runs them before the stage 10 steps, as before;
- the order in a bulk request, where Mirage raises the error before the steps, and in a portal write, where it is the same as
  for a single write;
- the order of several rules (Mirage uses the order of the workflow table) and the full wording of the trace lines.

A handler of a pack runs a second time after stage 10 of a single write. The second run counts only for its error. In both
runs a rule sees what the rules before it set, not what a later one sets, as in a bulk request.

| Action (XAML step)                                                                                          | Server behaviour                                                                                     |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `<SetAttributeValueStep Attribute Value/>`                                                                  | Sets the value in the payload; without `Value` it clears the column                                  |
| `<SetDefaultValueStep Attribute Value/>`                                                                    | On create only, sets the value when the merged value is empty                                        |
| `<SetMessageStep Message/>`                                                                                 | Fails the write with HTTP 400. The error message is the rule's message and the code is `0x80040265`. |
| `<ConditionBranchStep Logic="and\|or">` with `<Condition Attribute Operator Value/>`, `<Then>` and `<Else>` | One condition branch. Supported operators: `eq`, `ne`, `gt`, `ge`, `lt`, `le`, `null`, `not-null`.   |

The steps are the child elements of the root element. Each `Value` is parsed as JSON when it is valid JSON, for example
a number, `true`, `false` or `null`. Otherwise it is used as text. Condition branches nest at most 64 deep; a deeper
rule reports `BUSINESS_RULE_UNSUPPORTED`. Parsed rules are cached per workflow id and replaced when the rule's XAML
changes, and the activated rules are indexed by table once per store revision.

**Inventory.** Some actions affect only the client: `<SetVisibilityStep>`, `<SetDisplayModeStep>` (lock and unlock),
`<SetFieldRequiredLevelStep>` (set business required) and `<RecommendationStep>`. Microsoft Learn lists them as
model-driven app actions, and "actions that only apply to model-driven apps are ignored when the rule is run
server-side". They have no server behaviour, and each rule that contains them reports `BUSINESS_RULE_CLIENT_ONLY` once.
The parsed rule keeps the required step for the model-driven host. The rule's server actions still run. Rules with
Form or All Forms scope are never evaluated by the server.

**Diagnostics.**

- `BUSINESS_RULE_CLIENT_ONLY` lists a rule's client-only actions. It is reported once per rule.
- `BUSINESS_RULE_UNSUPPORTED` is reported once per rule when the rule's XAML is outside the subset. That rule is
  skipped.

**Pack override.** A pack's `businessRules` export maps a workflow id to a synchronous function
`(ctx) => ({ target?, error? })`. The function receives
`ctx = { workflowId, name, table, operation, rule, target, payload, userId, initiatingUserId }`. `target` is a copy of
the merged row, and `payload` is a copy of the request payload. A returned `target` patch is merged into the payload. A
returned `error` fails the write like a `SetMessageStep`. When a pack defines a function for a rule, it replaces the
parsed rule. `validateBusinessRules(map)` checks the export: each key must be a workflow GUID and each value must be a
synchronous function.

**Model-driven host.** `businessRulesFor(store, table)` returns the parsed rules for every scope. Each rule has
`{ workflowId, name, table, scope: "entity" | "form", formId, steps, clientOnly, unsupported? }`. On an installed API
the same list is available as `api.businessRulesFor(table)`, so that client-side evaluation can use the same rule model.
The model-driven host does not consume it.

**Limits.** The rule designer exports XAML with Windows Workflow `ActivityReference` wrappers, and its `clientdata` is
generated JavaScript. Neither format is read, so an exported designer rule reports `BUSINESS_RULE_UNSUPPORTED` until a
pack supplies a function for it.

## Currency

Module: `mirage/lib/dataverse-currency.mjs`. Capability record: level `behaviour`, requires `table:transactioncurrency`.

**Behaviour.** On a write to a table with a money column (a column of kind money, not its `_base` companion), the
`beforeWrite` hook stamps the row before it is stored, in the write's transaction. On create, and on an update that
gives a money value or a currency:

1. `transactioncurrencyid` is the payload's currency (sent as `transactioncurrencyid@odata.bind`), else the currency the
   stored row already holds, else the organization base currency.
2. `exchangerate` is that currency's rate. The base currency is 1, whatever its stored value.
3. `<column>_base` is `<column> / exchangerate`, rounded half away from zero, for each money column that holds a value.

The number of decimals follows the `PrecisionSource` of the column, as in a hosted organization:

| `PrecisionSource` | Stored value                              | `<column>_base`                          |
| ----------------- | ----------------------------------------- | ---------------------------------------- |
| 0 (column)        | the column's precision                    | the column's precision                   |
| 1 (organization)  | `organization.pricingdecimalprecision`    | `organization.pricingdecimalprecision`   |
| 2 (currency)      | `currencyprecision` of the row's currency | `currencyprecision` of the base currency |

A value is rounded once, when it is written, and the base amount is computed from the rounded value: with a currency of one
decimal, 1.25 is stored as 1.3. When the organization or the currency gives no precision, the column's precision applies,
then 2. In the recording the base currency and the organization both had two decimals, so it does not show which of them
rounds `<column>_base` with `PrecisionSource` 2.

A currency with `exchangerate` 0, below 0 or null is refused with 400, on create and on update.

The base currency is `organization.basecurrencyid` when set, else the first `transactioncurrency` row. Tables without a
money column are not touched.

| Operation              | Supported subset                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `CurrencyStamp`        | create and update: currency, rate and `_base` on money tables                                                                         |
| `BaseAmount`           | `_base` = column / rate, at the base currency precision                                                                               |
| `RetrieveExchangeRate` | executed by `dataverse-predefined.mjs` (not registered again here): 200 with `ExchangeRate`, 404 `0x80040217` for an unknown currency |

**Inventory / contract.** Nothing is retained that is not executed. An unknown currency on an update is refused with the
lookup inner code. Exchange rates are read at write time only. A change to a rate does not restate stored base amounts.

**Diagnostics.** `CURRENCY_BASE_MISSING` fires when a write needs the base currency and none exists (no
`organization.basecurrencyid` and no `transactioncurrency` row). It fires once per table; the write proceeds without
stamping.

**Pack override.** None. The module has no pack export.

An unknown currency in a Web API bind answers 404 `0x80040217` before the hook runs; other writers that reach the hook
get 400.

## Record hierarchy

Module: `mirage/lib/dataverse-hierarchy.mjs`. Capability record: requires `metadata:IsHierarchical`. Per operation:
`resolve:under`, `resolve:eq-or-under`, `resolve:above`, `resolve:eq-or-above` at level `behaviour`; `query:under`,
`query:eq-or-under`, `query:above`, `query:eq-or-above`, `query:not-under` at level `behaviour` once the organization
runtime has wired them (`api.hierarchyQueryWired`), else `contract`. The module level follows the query operators.

**Behaviour.** `api.hierarchy.resolve(table, rootId, direction)` walks a table's self-referencing lookup breadth first
over its rows and returns the matching record ids as a Set of lowercase GUIDs. It returns `null` when the table is not
hierarchical or has no mapping. A lookup value may be an `{ id }` object or a bare GUID. Each record is visited once; a
root that is not a row yields an empty set.

| Direction     | Records returned                            |
| ------------- | ------------------------------------------- |
| `under`       | descendants of the root, excluding the root |
| `eq-or-under` | the root and its descendants                |
| `above`       | ancestors of the root, excluding the root   |
| `eq-or-above` | the root and its ancestors                  |

A table is hierarchical when a one-to-many relationship references the table from itself and carries `IsHierarchical`
(read from the metadata relationship records). `api.hierarchy.isHierarchical(table)` returns `{ column }` (the lookup
column) or `null`.

**Query operators.** The FetchXML and OData operators `under`, `eq-or-under`, `above`, `eq-or-above` and `not-under` are
compiled in `mirage/lib/dataverse-conditions.mjs`. The organization runtime sets `store.hierarchyResolver` to
`api.hierarchy.resolve` and marks the operators wired. A Dataverse caller resolves them through `identity.hierarchy`,
which asks that resolver first. Every other caller (portal FetchXML, Liquid and the portal Web API) resolves them
through the runtime's query scope (`runWithQueryResolvers`), which the organization host enters per request. `not-under`
selects the rows outside the `under` set. On a table that is not hierarchical the query is refused with 400, inner code
`0x80047020` and reason `HIERARCHY_NOT_HIERARCHICAL`; the message reads "This query uses a hierarchical operator, but the
<table> entity doesn't have a hierarchical relationship.". Outside any query scope the operators keep the
unsupported-operator refusal.

**A condition that is joined.** Dataverse joins one `under`, `eq-or-under`, `above` or `eq-or-above` condition of a table to
the query instead of testing it in its filter (recorded 2026-12-25, two runs each). Every row must then meet the condition,
also when it stands in an `or` with a link, a nested filter or an OData `any`, and Mirage answers the same rows
(`mirage/lib/hierarchy-query.mjs`). The condition is tested where it stands

- when the table has two hierarchy conditions, or only `not-under`,
- when its `or` filter has another plain condition directly beside it,
- when the table has a `link-entity` outside its filters, an OData request expands a lookup, or the query aggregates.

Inside a link that only tests for rows (`any`, `not any`, `all`, `not all`, `exists`, `in`,
`matchfirstrowusingcrossapply`, and an OData lambda) the joined condition fails with 500, inner code `0x80044150`. To get the
rows of either part, write the hierarchy condition twice in the `or` filter, or read the ids first and use `in`. How a
portal converts an OData `$filter` with such a condition is not recorded; Mirage evaluates that one as written.

**Diagnostics.**

- `HIERARCHY_CONDITION_JOINED` (warning): once per table and column when a joined condition stands in an `or`, so that rows
  are missing without an error.
- `HIERARCHY_DEPTH_EXCEEDED`: once per table when a walk exceeds `maxDepth` (default 100, a local bound: the native
  limit is not known). The walk stops there and returns the records found so far; it never throws.
- `HIERARCHY_CYCLE`: once per table when a lookup loops back to a record already visited. The loop is not followed.

**Pack override.** Export `hierarchies`: `{ '<table>': '<lookup column>' }`, validated by `validateHierarchies(map)`
(logical names, lowercase result, `TypeError` on a bad entry). It names a table as hierarchical without the metadata
flag and wins over the flag for that table. Passed as `install(api, { hierarchies })`.

## State transitions

Module: `mirage/lib/dataverse-state-transitions.mjs`. Capability record: level `behaviour`, requires
`metadata:TransitionData`.

**Behaviour.** On a table that enforces status transitions, an update is checked before the row is stored. The answers
were recorded 2026-12-23 in two runs, with and without `If-Match`:

| Body of the update                        | Answer                                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `statecode` and `statuscode`, allowed     | 204                                                                                     |
| `statecode` and `statuscode`, not allowed | 400 `0x8004f00e` "Entity: `<table>` does not have valid status code"; nothing is stored |
| `statecode` and the current `statuscode`  | the same 400, because a status does not list itself                                     |
| `statuscode` alone, of the row's state    | 204, stored without a check of the transition                                           |
| `statuscode` alone, of the other state    | 400 `0x80048408` "`<status>` is not a valid status code for state code …"               |
| `statecode` alone                         | 204 with the default status of that state                                               |

A create is stored with any status. SOAP `SetState` names both columns and gets the same check: a change that is not
allowed is a fault with `0x8004f00e`. Send `statecode` with `statuscode` when a client relies on the check.

Not recorded: `statecode` alone when the transitions do not allow the default status of that state. Mirage stores it.

`IsValidStateTransition` answers 200 with `"IsValid": null` on an enforced table, for an allowed target, a refused one,
the current status and a status of the other state. Do not use it to decide on a change. A table that does not enforce
transitions refuses the message with 405.

A table enforces transitions when the install option `transitions` names it, or when its metadata has
`EnforceStateTransitions` true (`dataverseMetadata.EnforceStateTransitions`). Other tables are untouched.

| Allowed targets of a status                                                | Source                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------- |
| explicit list for the status in `transitions`                              | pack or test configuration, wins over metadata          |
| `TransitionData` of the status option, an array of statuscodes             | exported metadata form                                  |
| `TransitionData` of the status option, the native `allowedtransitions` XML | `sourcestatusid` is the status, `tostatusid` the target |
| none listed: any target is allowed                                         | `STATE_TRANSITIONS_UNCONFIGURED` diagnostic             |

`TransitionData` is read from the status being left (the current status).

**Inventory / contract.** This module registers no message, and `CloseIncidentRequest` is not implemented here.

**Diagnostics.**

- `STATE_TRANSITIONS_UNCONFIGURED`: a status that is left on an enforced table has no allowed-target list, so any change
  from it is allowed. Once per table and status.

**Pack override.** `install(api, { transitions })`. Export name `transitions`, a map
`{ "<table logical name>": { "<statuscode>": [<statuscode>, ...] } }`. Keys are lowercased table names and whole-number
statuscodes, values are arrays of whole-number statuscodes (an empty array allows no target). An explicit table entry
enforces even when the metadata flag is false, and its lists replace the metadata lists for the statuses it names; a
status it does not name keeps its metadata list. Validator: `validateTransitions(map)`, which throws a TypeError naming
the bad key.

## Cascade

Module: `mirage/lib/dataverse-cascade.mjs`. Capability record: level `behaviour`, every operation (`CascadeAssign`,
`CascadeShare`, `CascadeUnshare`, `CascadeReparent`, `CascadeMerge`) behaviour. Requires
`metadata:relationship cascade`.

**Behaviour.** When an update changes a row's `ownerid`, the afterWrite hook gives its one-to-many children the new
owner inside the write's transaction. Before each child is written, the caller's Assign privilege on that child is
checked (`api.principals.authorize`, operation `assign`); a refusal fails the whole write, the parent included. A host
without `api.principals` (portal only) cascades without that check. The children are written through
`store.updateRecord` with the caller's identity marked admin, which skips only the portal table-permission layer, and
their row journal rolls back with the write. A child whose owner changed applies its own relationships the same way; a
visited set bounds the depth. Children already owned by the new owner are not written. Each child receives the ownership
columns a direct Assign writes (`ownerid`, `owninguser` or `owningteam`, `owningbusinessunit`); a host without
`api.principals` writes `ownerid` only.

| Assign value                             | Children that receive the new owner                        |
| ---------------------------------------- | ---------------------------------------------------------- |
| `Cascade`                                | every child                                                |
| `Active`                                 | children with `statecode` 0                                |
| `UserOwned`                              | children owned by the parent's owner from before the write |
| `NoCascade`, `RemoveLink`, anything else | none                                                       |

`UserOwned` means "owned by the same user as the primary row". The primary row already has the new owner after the
write, so the owner from before the write is compared. A Solution export spells `Active` as `ActiveOnly`
(`<CascadeAssign>ActiveOnly</CascadeAssign>`); it is read as `Active` for every action, as the metadata Web API
answers it.

**Delete.** A delete applies each relationship's Delete value (`mirage/lib/data.mjs`): `Cascade` deletes the children,
`RemoveLink` clears their lookup and `Restrict` refuses the delete while one exists, with 405 `0x80040227` naming the
deleted table and id, the first restricting row and the relationship, as the platform words it. The intersect rows of
many-to-many relationships go with the row; the rows on the other side stay. Hosted observations of an Assign and
a delete over parental, referential, restrict and custom relationships replay as the `dataverse-cascade` parity cases.

**One parent.** A relationship whose Assign, Delete, Reparent, Share or Unshare cascades is parental. Creating a second
parental relationship from a table through `RelationshipDefinitions` is refused with 400 `0x80047007` naming the
existing parent table, as on a hosted environment; the lookups of one polymorphic or customer column may each be
parental.

**Share, Unshare, Reparent, Merge** (Microsoft Learn "Configure table relationship cascading behavior"). A share of a
row (GrantAccess, ModifyAccess, RevokeAccess from any entry point, `dataverse-security.mjs` grantAccessNow and
revokeAccessNow) reaches the rows that reference it through a relationship whose Share (Unshare for a revoke) is
`Cascade`, `Active` (statecode 0) or `UserOwned` (owned by the parent's owner), recursively, as inherited access:
`principalobjectaccess.inheritedaccessrightsmask` beside any direct share, counted in access checks and
RetrievePrincipalAccess. When an update changes a row's lookup through a relationship whose Reparent cascades, the row's
inherited access becomes its new parent's (the owner with every right but Create, and the parent's shares), and its own
cascading children follow. Merge moves the subordinate's children of every relationship whose Merge is not `NoCascade`
(`dataverse-record-messages.mjs`). The children's own GrantAccess/RevokeAccess pipelines do not run (native cascade
pipelines are uncaptured).

**Diagnostics.** Each is emitted once per key and again only after reset (every reseed):

- `CASCADE_ASSIGN_DEFAULTED`: once per relationship (parent table, child table, lookup column) whose metadata has no
  Assign value, when an owner change reaches it. NoCascade is applied.

The host reads diagnostics from `api.cascades.diagnostics()`.

**Pack override.** None. The module has no pack export.

**Limits.** Active workflows and business rules on reassigned rows are not deactivated, which the platform does.

## Rollup

Module: `mirage/lib/dataverse-rollup.mjs`. Capability record: level `behaviour`, requires `metadata:FormulaDefinition`,
`scheduler`. `MassRecalculation` is a behaviour operation when the module scheduled the periodic job; without a
scheduler it is listed under `contractOperations`.

**Behaviour.** A rollup column is a column whose metadata says SourceType 2. Its FormulaDefinition is the designer's
exported XAML or an aggregate FetchXML (one child `<entity>`, one aggregate `<attribute>`, and a `<filter>` whose
condition with `value="{id}"` names the child column that holds the parent id). The behaviour below follows hosted
observations of thirteen designer rollups (replay cases `dataverse-rollup/designer-f6`) and of rollups saved by the
classic rollup designer itself (`dataverse-rollup/designer-dc2`):

- **Definition.** Creating a rollup column through the metadata API whose designer Aggregate names an operator other
  than `Count`, `Sum`, `Average`, `Minimum` or `Maximum` (the platform refuses `Min` and `Max`) answers 400
  `0x80060417` "FormulaDefinition is not valid Xaml". Any other definition is stored as received.
- **Create.** A new parent row is Calculated: `<column>_state = 1`, `<column>_date` equal to the row's `createdon`, and
  the value of no children (0 for Count, Sum and a designer Average; null for Minimum and Maximum), as a column created
  with its definition through the Web API stamps it. A column created empty and then saved by the classic rollup
  designer (the Maker panel's path) stamps NotCalculated instead: `_state = 0`, the value 0 for a Count, Sum or Average
  over a related table and null otherwise, and `_date` the time of the column's last mass calculation (null before
  one). An export does not say which path made a column, so a site selects the designer stamp with the observed setting
  `rollupCreateState: not-calculated` (replay suites `create-state-designer` and `create-state-webapi`). A write to
  `<column>` itself is accepted and ignored on create, update and upsert, as the platform answers 204 and keeps the
  stored value.
- **Child write.** A create, update, upsert or delete of a child row changes neither the parent's value nor its
  `_state` or `_date`. Mirage marks each parent linked through a rollup for its mass recalculation (an update only for
  the rollups that read a column it writes: the aggregated column, a filter column, the link, the state; and, for a
  hierarchical rollup, every ancestor); a reparent or delete also marks the parent the row pointed at before the write,
  and moving a row of a hierarchical parent table marks its old and new ancestors. A mark made in a transaction is kept
  only when the transaction commits. A write to a row of the source table marks a rollup of its own column over the
  hierarchy, and a source-filtered hierarchical rollup, of that row and every ancestor. `api.rollups.isStale(table, id,
column)` reads it. No Update step, flow, audit
  entry or committed event runs for the parent.
- **Recalculate.** `recalculate(api, table, id, column)` (exported, and `api.rollups.recalculate(table, id, column)`)
  computes the value over the local child rows and stores `<column>`, `<column>_state = 1` (Calculated) and
  `<column>_date = now`, with the modified-on value kept. It runs as the platform (administrator), like the cascade
  module. It returns `{ table, id, column, value, state, date }`, rejects with 400 for a column that is not a rollup and
  404 for an unknown row.
- **CalculateRollupField.** The message (`dataverse-record-messages.mjs`) calls `api.rollups.recalculate` when this
  module is installed, so a pack `rollups` function is honoured and an unsupported definition stores state 2 with
  `ROLLUP_UNSUPPORTED`. A null value (Minimum, Maximum or a date over no children) is absent from the response. Without
  the module the message runs the column's FetchXML aggregate itself.
- **Mass recalculation.** When the runtime has a scheduler (`api.scheduler`), install schedules a recurring "Mass
  Calculate Rollup Fields" task every hour that recalculates every marked rollup column and every NotCalculated
  (`_state = 0`) one, for example of a seeded row (`api.rollups.recalculateStale()`). Under `rollupCreateState:
not-calculated` it visits the marked ones only, as the hosted hourly job left a NotCalculated row without related rows
  as it was. `api.rollups.massCalculate(table, column)` is a column's own "Mass calculate" job (the platform runs it
  about 12 hours after a designer save): every row is recalculated at one time, which becomes the `_date` of rows
  created later under `not-calculated`; there a row no related row reaches keeps its NotCalculated Count, Sum, Minimum
  or Maximum and only takes the date. Marks live with the running
  module: after a restart only NotCalculated columns are visited. A failed run reports `ROLLUP_MASS_RECALCULATION_FAILED` and the next run still
  comes. Closing the module cancels the task.

- **Untyped child lookups.** A child lookup that holds a bare GUID, with no table, counts for the parent only while
  the parent is the one target table of that lookup that holds the GUID. A row of another target table that is created,
  deleted, purged after its time to live or brought in by replacing the whole table (`state.tables[name] = rows`, also
  in an isolated changeset) marks the parent for recalculation when it changes that decision for a child that contributes. An elastic target
  is matched by primary key and the partition the child's `<lookup>pid` column names. A lookup that also targets a
  virtual table attributes no bare GUID (`ROLLUP_BARE_LOOKUP_UNRESOLVED`), because that table's rows are not stored
  locally; typed lookups still count. A replacement that adds or removes only GUIDs no other target table holds reads no
  rollup metadata.

The rollup columns per table and the child-to-parent links are memoised per `store.tablesRevision([])` and cleared on
reset.

**Supported subset.** The designer export is read from its XAML, in the form the classic rollup designer saves it
(opened from the Maker column panel; replay cases `dataverse-rollup/designer-dc2`): the Source
(`HierarchicalRelationshipName` `[Nothing]`, or a self-referencing relationship whose descendant rows also contribute,
with an optional source filter on the source table's own columns), the Target (the one-to-many relationship, then an
optional filter on the related rows; empty for a hierarchical rollup of the source table's own column over the row and
its descendants) and the Aggregate (`Count`, `Sum`, `Average`, `Minimum` or `Maximum` of one column). A filter reads
columns, builds option set, Boolean (`"1"`/`"0"`, or `"True"`/`"False"`), number or UTC date literals and compares them
with `Equal`, `NotEqual`, `Null`, `NotNull`, `GreaterThan`, `GreaterEqual`, `LessThan` or `LessEqual`, joined by `And`.
`Equal` with several checked options of a choice matches any of them and `NotEqual` none of them; a Yes/No condition
with both boxes checked admits only Yes rows, as hosted runs show. A row without a value matches `Null` and `NotEqual`. A source
filter drops the rows it refuses (the root row too, so a refused root reads the value of no rows) while their
descendants still count. Another operator, `Or` or another literal type is outside the
subset. Inactive children count, as the designer adds no state condition. Count counts non-null values; Sum skips nulls
(0 over none); Average divides the sum by every linked child, a null counting as 0 (0 over none); Minimum and Maximum
ignore nulls and compare numbers or date and time values (null over none). The FetchXML form supports these parts:

| Part                                                                               | Meaning                                                                                  |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `<fetch aggregate="true">` with one `<entity>`                                     | The child table is the rollup source.                                                    |
| `<attribute name="c" aggregate="count\|sum\|min\|max\|avg">` (exactly one)         | The aggregate. `count` counts non-null values; the others read numbers and ignore nulls. |
| `<filter type="and">` with `<condition attribute="p" operator="eq" value="{id}"/>` | The parent link: rows whose `p` holds the parent id.                                     |
| optional `<condition attribute="statecode" operator="eq" value="0"/>`              | Only active child rows. A row without a statecode counts as active.                      |

Anything else (a `link-entity`, an or-filter, another condition, a second attribute or filter, a non-numeric value under
sum, min, max or avg) is outside the subset.

**Inventory / contract.** Without a scheduler, `MassRecalculation` is contract only and stale columns are recalculated
only on demand. Unsupported definitions are not guessed: they are answered by a diagnostic and state 2.

**Diagnostics.** `ROLLUP_UNSUPPORTED`, once per `table.column`: the definition is outside the subset, the pack function
returned a promise, a value under the aggregate is not a number, or the parent or child table is a virtual or elastic
table. Dataverse calculates no rollup on or over a virtual table and gives elastic tables no rollup columns, and Mirage
refuses a lookup on an elastic table. The column stores null with `_state = 2`. `ROLLUP_BARE_LOOKUP_UNRESOLVED`, once
per `table.column`, names a child lookup that also targets a virtual table. `api.rollups.diagnostics()` lists them.

**Pack override.** Export `rollups`, a map of `'<table>.<column>'` keys to synchronous functions `(row, ctx) => value`.
`row` is a copy of the parent row and `ctx` is `{ table, column }`. The override wins over the definition and stores its
value with `_state = 1`. Precedence: pack override, then the supported subset, then `ROLLUP_UNSUPPORTED` with state 2.
The validator is `validateRollups(map)`; install is `install(api, { rollups, diagnostic })`.

**Limits.**

- A FetchXML SUM over no matching child rows is 0; MIN, MAX and AVG over none are null, and AVG ignores nulls (SQL).
- An unsupported definition stores state 2 (OverflowError), the nearest platform error state.
- The platform keeps no per-row stale flag; its system job recalculates incrementally per column. Mirage's marks only
  tell the hourly local task which rows to visit and never show in a row.

## Formula columns

Module: `mirage/lib/dataverse-formula.mjs`. Capability record: level `behaviour` when the installed evaluator answers
synchronously and reports behaviour (the core Power Fx engine does), or when a pack `formulaColumns` function covers
every formula column, else `contract`; requires `provider:power-fx`.

**Behaviour.** A column whose metadata says `SourceType 3` is a formula column. Every read takes its value from the
store's computed-column seam, so `$filter`, `$orderby`, `$apply` and FetchXML use the computed value too: a pack
`formulaColumns['<table>.<column>']` function wins; otherwise the evaluator's `evaluateSync(formula, ctx)` evaluates the
stored formula text against a copy of the stored row, with `symbols: { table, columns }` and `principal: null`, and its
`{ value }` is used. The column is evaluated as the system user, so the caller's identity is not passed.

**Writes.** No write of a formula column is refused, and its value is ignored: a create, an update, an upsert, a `PUT` or
`DELETE` of the property, the bulk messages and SOAP succeed, the other columns are written, and the formula keeps its
value (recorded 2026-12-24, two runs). `FORMULA_WRITE_IGNORED` (warning) names each table and column once, so that the
lost value is visible locally. Not recorded: a write through the portal, and whether a plug-in step finds the value in its
`Target`. Here it does not, as for a calculated column.

**Blanks.** A blank input counts as 0 in arithmetic and as empty text, so `x_num * 2` is never null and a filter
`x_num * 2 eq null` finds no row. A division by zero or blank, `If` without a value and `Error()` read `null`; an aggregate leaves these
rows out (recorded 2026-12-24, two runs).

**Evaluator.** The evaluator is the install option, else the host's `api.providers.powerFx` (the core Power Fx engine,
or a pack `powerFx` adapter), else `createPowerFxEvaluator()` from `canvas-power-fx.mjs`, the core engine. The formula
reads the row's columns by name or through `ThisRecord`, follows lookups to the related row (`x_parentid.x_rate`), and
reads other formula columns of the row, at most 10 deep. Decimal, currency and whole-number arithmetic is exact and
float values are doubles; a decimal result keeps the column's precision (0 to 10 places, default 2). The engine runs
with `host.formulaColumn`, so a numeric function is typed by its first argument as Learn documents for formula columns
(`Sum(1, 2, Float(1))` is a decimal, `Sum(Float(1), 1, 2)` a float), and `Decimal()` of a value outside the decimal
formula column range (-100000000000 to 100000000000) makes the formula read `null` with `FORMULA_ERROR`. A decimal
result outside that range reads `null` with `FORMULA_OUT_OF_RANGE`. A formula that
answers an error value (a division by zero, for example) reads `null` with `FORMULA_ERROR` and its error kind, once per
column. With the engine explicitly disabled (`engine: false`) it answers 501 and the column reads `null`. Read
projection is synchronous: an evaluator without `evaluateSync`, or one that answers with a promise, leaves the column
`null` with `FORMULA_NOT_EVALUATED`. The capability record reports `behaviour` when the evaluator lists `evaluateSync`
at behaviour.

**Secured inputs.** Formula columns cannot be secured (Microsoft documentation) and are computed as the system user, so
a formula over a secured column shows its result to callers who cannot read that column, and a `$filter` on the formula
column filters by that result. When the organization starts, `FORMULA_COLUMN_OVER_SECURED_COLUMN` (warning) names each
such formula column and the secured columns it reads.

**Source.** Imports read an inline `FormulaDefinition`, or the YAML file named by `FormulaDefinitionFileName`
(`Formulas/<file>.yaml` under the table, else the packaged solution's root `Formulas` directory), which maps column
names to expressions. An invalid reference reports `SOLUTION_FORMULA_REFERENCE_INVALID`, a file without the column
`SOLUTION_FORMULA_DEFINITION_MISSING`, and two files with the same table and name `SOLUTION_FORMULA_AMBIGUOUS` (names are compared regardless of case, so
`Fields.yaml` beside `fields.yaml` on a case-sensitive file system; a packed solution with such entries is refused as a
duplicate asset path). YAML
changes refresh the running formula.

| Source                | Meaning                                                                |
| --------------------- | ---------------------------------------------------------------------- |
| `SourceType 3`        | formula column (0 simple, 1 calculated, 2 rollup, 3 formula, 4 prompt) |
| `FormulaDefinition`   | the formula text, passed to the evaluator whole                        |
| evaluator `{ value }` | the column's value on read, when synchronous                           |

**Inventory / contract.** Without a synchronous evaluator or a pack override (the engine disabled), the answer is
`null`.

**Formula column dialect.** `mirage/test/dataverse-formula-coverage.test.mjs` covers every function of Learn "Formula
reference - Dataverse formula columns" and every operator of "Work with formula columns". Before a formula is evaluated,
`checkFormulaColumn` (`mirage/lib/power-fx-formula-columns.mjs`) looks for the restrictions that article documents; the
native designer refuses to save such a formula. A formula that breaks one reads `null` with `FORMULA_UNSUPPORTED` and
its `construct`:

| `construct`        | Restriction                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `text-number`      | `Text()` with a single Number argument                                                                  |
| `text-format`      | `Text()` of a String with a Format argument                                                             |
| `locale-format`    | a number format with the locale-specific `.` or `,` token                                               |
| `value-separator`  | `Value()` of a literal with a decimal separator                                                         |
| `text-coercion`    | `&` with a number, currency, date time or choice operand                                                |
| `string-argument`  | a number, currency, date time or choice value where a string function expects text                      |
| `start-of-week`    | the StartOfWeek argument of `WeekNum` or `Weekday`                                                      |
| `currency`         | a currency column used directly, not through `Decimal()`                                                |
| `related-currency` | a related table's currency column                                                                       |
| `base-currency`    | a base currency (`_base`) column                                                                        |
| `date-behaviour`   | a user local date time compared with, or in `DateDiff` with, a time zone independent or date only value |
| `literal-range`    | a number literal outside the decimal range, in a decimal formula column                                 |
| `length`           | a formula longer than 1,000 characters                                                                  |

Functions outside the documented list are evaluated, and a node the checker cannot type (`If`, `Switch`, an enum) is
never refused.

**Diagnostics.** `FORMULA_NOT_EVALUATED` fires when a formula column has no value: the evaluator has no `evaluateSync`
or answers asynchronously, the column has no formula text, the evaluator throws, returns without `value`, or a pack
function returns a promise. `FORMULA_UNSUPPORTED` and `FORMULA_OUT_OF_RANGE` are described above. Once per table and
column, until reset.

**Pack override.** Export `formulaColumns`, keys `'<table>.<column>'` (case-insensitive), values synchronous
`(row, ctx) => value` functions where `ctx` is `{ table, column, user }` with `user` null (the column is computed as the
system user). Validator: `validateFormulaColumns(map)`; an async function or a malformed key throws a `TypeError`.
Precedence: override, then the evaluator, then the diagnostic and `null`.

**Limits.** The whole stored `FormulaDefinition` text is passed to the evaluator.

## Virtual providers

Module: `mirage/lib/dataverse-virtual-providers.mjs`. Capability record (`describe(api)`): each operation (`Create`,
`Update`, `Delete`, `Retrieve`, `RetrieveMultiple`) is `behaviour` when a registered provider implements it (or its
`*Sync` form) and `contract` otherwise; a declared local fallback is listed as the `LocalFallback` operation
(`contract`, its reason names the tables); `OnExternalCreated`, `OnExternalUpdated` and `OnExternalDeleted` are
`contract`. Requires `pack:virtualTableProviders`.

**Behaviour.** Reads and writes of a virtual table go to its provider, and the local row is its mirror. A write goes to
its provider inside the write's transaction, and the local row mirrors what the provider returned. A table is virtual
when its mapping says so (`isVirtual`, `tableType` `Virtual` or a `dataSourceId`) or when the host declares it in
`virtualTables`. The data source id comes from the `virtualTables` declaration, else `mapping.dataSourceId`, else the
Solution's `dataverseMetadata.DataSourceId`. Its provider is `virtualTableProviders[dataSourceId]`, else
`virtualTableProviders[table]`. The caller's identity is passed to the provider as `ctx.userId` and
`ctx.initiatingUserId`.

The provider is the write's main operation, as data providers handle Create, Update and Delete at stage 30 on the
platform. The module's `beforeWrite` hook only checks (501 `VirtualProviderMissing`, 501
`VirtualProviderOperationMissing`) and queues the write; the records layer calls the provider in its `external` stage,
after the store write has passed every check (If-Match, alternate keys, required columns, business rules and the other
hooks, store plug-ins) and before the `afterWrite` hooks, inside the same transaction. A write refused locally (412 for
a stale If-Match or a duplicate alternate key, 400 for a validation or rule refusal) never reaches the provider. A
provider failure rolls the local write back and answers 400 `VirtualProviderFailed`, so the local row is never left half
written. A create without a primary key reaches the provider without one, and the provider's returned primary key and
columns replace the stored row's; a create that names its key (in the body, or an upsert `PATCH /set(key)`) passes that
key to the provider and keeps it, so a repeated upsert updates. The response and the `afterWrite` hooks see the merged
row. A nested standard parent in a virtual row create is created through the pipeline first and reaches the provider as
its reference (`{ id, logical_name, name }`) under the lookup column. A deep insert cannot create a virtual table row:
it answers 501 `VirtualProviderDeepInsertUnsupported`.

A provider's write runs inside the operation's transaction (stage 30, the core transaction stage). A provider joins that
transaction by exposing all three of `begin(ctx)`, `commit(ctx)` and `rollback(ctx)` (`ctx.operation` is `transaction`).
Mirage calls `begin` once per provider and outermost transaction, before the provider's first write in it. It calls
`commit` after that transaction commits. It calls `rollback` when that transaction rolls back for any reason: a provider
failure, a later request of the `$batch` change set or `ExecuteTransaction` refused locally (412, 400, a plug-in), or a
failed post-operation step. A failed `commit` or `rollback` is reported as `VIRTUAL_PROVIDER_TRANSACTION_FAILED`, and
the transaction's outcome stands. A provider without these operations is not enlisted. Its write stays when the
transaction rolls back, and `VIRTUAL_PROVIDER_EFFECT_UNCOMPENSATED` names each such row. Mirage never calls an inverse
operation to undo a write, so the external change stays. The capability record lists `TransactionEnlistment` as
`behaviour` when a registered provider declares the transaction contract, else `contract`.

| Write                             | Provider call            | Mirror                                                                                      |
| --------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------- |
| create, or an upsert that creates | `create(row, ctx)`       | the returned row (must carry the primary key); it replaces the stored row's key and columns |
| update, or an upsert that updates | `update(id, patch, ctx)` | the returned row, merged (the primary key is kept); nothing returned keeps the patch        |
| delete                            | `delete(id, ctx)`        | the local row is removed by the write itself                                                |

**Organization Web API reads.** Before a Web API read answers, the records layer runs the `source` record hook. A collection, `$count` or
navigation read calls the provider's `retrieveMultiple({ select, filter, orderby, top }, ctx)`: `select`, `filter` and
`orderby` are the caller's `$select`, `$filter` and `$orderby` text, `top` is `$top` as a number, each `null` when
absent. A single record, property or `$value` read calls `retrieve(id, ctx)`; `null` means the row does not exist (404).
An alternate-key read asks `retrieveMultiple` and matches the key locally. The answer replaces the table's mirror rows
(a returned row merges over its mirror row) without running write hooks, and the read then answers through the shared
read path, so `$filter`, `$select`, `$orderby`, paging, `$expand`, column security and masking apply to the provider's
rows as to any rows. `api.virtualProviders.query(table, { select, filter, orderby, top })` calls `retrieveMultiple`
directly and resolves with its rows, or `null` when the table is not virtual, declares the local fallback, or its
provider has no `retrieveMultiple`; a virtual table with neither a provider nor the fallback rejects with 501
`VirtualProviderMissing`.

**Portal reads.** Local Liquid, list queries and portal Web API reads load current provider rows for the root table,
authored FetchXML links and explicit OData navigation or expand targets that the visitor has a table grant to read.
The same snapshot supplies the provider-backed tables of applicable table permission paths: Parent ancestors, the
intersect table of a many-to-many Parent relationship, and an identity relationship's table and intersect.
Tables a read only joins, expands or checks permissions through are read whole (`retrieveMultiple` with `select`,
`filter`, `orderby` and `top` all `null`), so their predicates see every row. A collection read of the virtual table
itself (Liquid `{% fetchxml %}`, the portal Web API's `fetchXml` and OData collection reads) instead
passes the portal's translated query, as a hosted site passes it to a data provider plug-in (recorded as the
`portal-dataverse-query/hosted-f1-virtual` replay cases): `retrieveMultiple({ select, filter, orderby,
top, query }, ctx)` with the OData text as before and `query`, the QueryExpression (Mirage's SDK JSON shape: the
authored columns followed by the primary key, one authored filter as the criteria and several as nested filters, the
authored orders, no `topCount` and a `pageInfo` of page 1 with the authored `count`, `$top` or 5,000), or `null` when
the read has no QueryExpression form here. `ctx.userId` and `ctx.initiatingUserId` are the site's application user
(observed `portalApplicationUserId`, else the local one once it exists). The provider's rows then stand as it
returned them: no local filter, order, `top`, paging or `$select` projection, a total record count of 0 (`$count`
answers `@odata.count` 0) and no more records. Table permissions, links, the Web API column settings and column
security still apply to those rows. With a scoped table permission the translated query also carries the permission's
predicate, as the portal adds it to its queries of ordinary tables; the recording's virtual table had a Global
permission, so that part is not captured, and Mirage removes rows outside the grant itself, so a provider that
ignores the predicate never widens it. Where available, `retrieve` answers direct primary-key reads, with the same
user, and its row is not projected by `$select` either.
A portal Web API read also loads the current rows of every table that its `$filter` reaches through navigation paths
(including the collection of an `any` or `all` lambda), that a `$filter` nested in `$expand` reaches, that an `$apply`
filter, `groupby` property or aggregate reaches, and of the counted table of a `/$count` route, when the visitor may read each table on the path. Column and table refusals are
made before any provider is read, and an `$orderby` through a navigation path answers 400 `UnsupportedQuery` without
reading a provider. The provider rows live for that read and leave the stored mirror intact. A declared
`fallback: 'local'` keeps reading local rows. A missing provider or operation, or a provider that fails, follows the
same provider error classifications as the organization API.

**SDK reads.** SDK `Retrieve`, `RetrieveMultiple` and FetchXML (a CLR plug-in's `IOrganizationService`, the flow
Dataverse connector) are synchronous and never read the mirror. A virtual table without a provider (and without the
local fallback) answers them with 501 `VirtualProviderMissing`. A table with a provider is served only through the
provider's optional synchronous operations; without them the read answers 501 `SdkVirtualReadUnsupported`, and a
FetchXML read of a provider-backed virtual table always does: "Virtual table '<table>' is read through its provider; no
provider operation takes FetchXML (retrieveMultipleSync takes { select, filter, orderby, top }), so read it with an SDK
RetrieveMultiple query instead." Provider-backed SDK reads execute the registered Retrieve/RetrieveMultiple
pre/main/post pipeline over the provider result, including query/result changes and declared backend grants.
`api.virtualProviders.status(table)` answers `{ virtual, provider, fallback }` (booleans) synchronously.

| Provider operation                | Called for                                                  | Arguments                                                                            | Answer                     |
| --------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------- |
| `retrieveSync` (optional)         | SDK `Retrieve`                                              | `(ctx, id)`                                                                          | the row, or `null` (404)   |
| `retrieveMultipleSync` (optional) | SDK `RetrieveMultiple` (QueryExpression)                    | `(ctx, { select, filter, orderby, top })`, the request shape `retrieveMultiple` gets | an array of rows           |
| `createSync` (optional)           | SDK `Create` (and a Web API create when `create` is absent) | `(row, ctx)`, as `create`                                                            | the created row            |
| `updateSync` (optional)           | SDK `Update` (and a Web API update when `update` is absent) | `(id, patch, ctx)`, as `update`                                                      | the updated row or nothing |
| `deleteSync` (optional)           | SDK `Delete` (and a Web API delete when `delete` is absent) | `(id, ctx)`, as `delete`                                                             | nothing                    |

A `*Sync` operation must return its answer, not a promise. An `async` function is refused when the providers are
validated (install or pack load) with a `TypeError`: "virtualTableProviders['<key>'].retrieveSync must be a synchronous
function that returns its answer, not an async function; use retrieve for an async operation." A plain function that
returns a promise passes validation and is refused when it answers an SDK call: a read answers 501
`SdkVirtualReadUnsupported` ("The retrieveSync operation of virtual table '<table>' answered a promise; a synchronous
SDK read cannot wait for it."), a write 400 `VirtualProviderFailed` ("... its createSync operation answered a promise")
after the provider has been called, so a provider without `begin`/`commit`/`rollback` keeps that external write while
the local row is not stored. A Web API write that falls back to a `*Sync` operation awaits a returned promise. Web API
reads never fall back: without `retrieve` or `retrieveMultiple` they answer 501 `VirtualProviderOperationMissing`
(inner code `0x80040216` in the response body).

The rows pass the profile's grants and the read projection (column security, masking) as local rows do. An SDK write to
a providerless virtual table answers 501 `VirtualProviderMissing` and stores nothing; an SDK write calls only the
provider's declared synchronous write operation; without it the write answers 501 `SdkAsyncPreOperationUnsupported`
before any provider call, and the local row stays unchanged.

**Without a provider.** A virtual table without a provider answers every read and write with 501
`VirtualProviderMissing`; the Web API body carries code `0x80040216` and "Virtual table '<table>' has no data
provider.". A project that wants local rows declares `virtualTables: { <table>: { fallback: 'local' } }`
(the `install` option or a pack's `virtualTables` export, validated when installed or loaded; the validator is not
exported): its rows are then stored and read locally, `VIRTUAL_PROVIDER_LOCAL_FALLBACK` (info) reports it once, and the
capability record lists the table under `LocalFallback`.

**Inventory / contract.** `OnExternalCreated`, `OnExternalUpdated` and `OnExternalDeleted` are listed in the capability
record at level `contract`; `dataverse-misc-messages.mjs` answers them and this module registers nothing for them.
`api.virtualProviders.for(table)` returns the provider's operations and `describe(table)` returns the provider's own
`describe()` result when it has one.

**Diagnostics.** Each is reported once per table and operation, then never again until reset.

- `VIRTUAL_PROVIDER_MISSING` (error): a virtual table has no provider and no declared fallback; its reads and writes
  answer 501 `VirtualProviderMissing`.
- `VIRTUAL_PROVIDER_LOCAL_FALLBACK` (info): a providerless virtual table uses its declared local fallback.
- `VIRTUAL_PROVIDER_FAILED`: a provider operation threw or returned a value that is not a row (or, for
  `retrieveMultiple`, not an array of rows; for `create`, a row without the primary key). The read or write fails with
  400 and the local write is rolled back.
- `VIRTUAL_PROVIDER_OPERATION_MISSING`: the provider lacks the operation a read or write needs. The request fails with
  501 and nothing is stored.

**Pack override.** Export `virtualTableProviders`, validated by `validateVirtualTableProviders(map)`. Keys are a data
source id or a table logical name. Each value is an object whose operations are optional and must be functions:
`retrieve`, `retrieveMultiple`, `retrieveSync`, `retrieveMultipleSync`, `create`, `update`, `delete`, `createSync`,
`updateSync`, `deleteSync`, `describe`, and the transaction operations `begin`, `commit` and `rollback` (all three or
none). An unknown operation name is refused, so a typo cannot pass silently. The `*Sync` operations must not be `async`
functions (see **SDK reads** above); the other operations may be async.
`install(api, { virtualTableProviders, virtualTables, diagnostic })`; `virtualTables` maps a table to
`{ dataSourceId?, fallback?: 'local' }` and declares it virtual; packs export the same map as `virtualTables`.

## Business process flows

Module: `mirage/lib/dataverse-bpf.mjs`. Capability record: level `contract`, requires `workflow:category=4`.

**Behaviour.** A business process flow is a workflow row of category 4, with `primaryentity` set to the table it runs on
and `uniquename` naming its instance table. `api.businessProcessFlows.list()`, `.for(table)` and `.diagnostics()` expose
the inventory (read only, computed from the store on each call).

Instances behave as recorded on 2026-12-23, in two runs, for a table with two flows:

| Write                                                       | Answer and result                                                                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A new row of the table                                      | It gets an instance of the first active flow, at the first stage. `traversedpath` holds that stage.                        |
| A move forward (`activestageid`)                            | `traversedpath` gets every stage up to the new one, skipped stages too.                                                    |
| A move back, or to the same stage                           | The path ends at that stage.                                                                                               |
| A move that also sends a `traversedpath`                    | The sent path is stored.                                                                                                   |
| An empty `activestageid`                                    | 204, nothing changes.                                                                                                      |
| A stage of another flow, or one that does not exist         | 400 `0x80060458`; the message lists the valid stages.                                                                      |
| A `traversedpath` that is wrong                             | 400 `0x80040216`: the last entry is not a GUID, a stage is not in the flow, or the path does not begin at the first stage. |
| Finish (`statecode` 1, `statuscode` 2)                      | At the last stage 204, and `completedon` is set. At an earlier stage 400 `0x80092002`.                                     |
| Abandon (`statecode` 1, `statuscode` 3)                     | 204, and `completedon` is set.                                                                                             |
| A move of a finished or abandoned instance                  | 400 `0x80060377`.                                                                                                          |
| Reactivate (`statecode` 0, `statuscode` 1)                  | 204, and `completedon` is empty.                                                                                           |
| A second instance of the flow for the same row              | 204 with the ID of the first one. No row is added or changed.                                                              |
| A new instance at a later stage, after the first is deleted | 204, and the path holds every stage up to it.                                                                              |
| `SetProcess` with a `NewProcess`                            | 204. The row gets an instance of that flow at its first stage. Instances of other flows stay.                              |

A second instance needs the same privileges as a first one. The PreValidation steps on the Create run before the stored
instance answers, and later steps do not. This order was not recorded. The bulk messages and an upsert were not recorded
either: they store the row they are sent, after the same checks of its stage and path.

A flow whose stages cannot be read (`BPF_DEFINITION_UNPARSED`, and no `processstage` rows) was not recorded. Its
instances can be finished at any time, and a sent `traversedpath` is stored without a check. A stage is refused.

`createInstance(api, workflowid, targetId)` (exported) does the same as `SetProcess`: it returns the stored instance of
the record or inserts one, with the platform's admin identity, in a nested transaction. Inside an open write it joins
that write and rolls back with it. The row goes through the records pipeline, so plug-in steps and write hooks run for
it.

`RetrieveProcessInstances`, `RetrieveActivePath` and `SetProcess` are answered by
`mirage/lib/dataverse-misc-messages.mjs`.

| Operation                      | Level       | Meaning                                                                                                                                                                                  |
| ------------------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BusinessProcessFlowInventory` | `inventory` | Lists category-4 workflow rows as `{ workflowid, name, uniquename, primaryentity, stages: [{ id, name, entity }] }`.                                                                     |
| `BusinessProcessFlowInstance`  | `contract`  | Instance rows `{ <pk>, businessprocessflowinstanceid, processid, activestageid, traversedpath, bpf_<primaryentity>id }`, made and checked as above. Only when the instance table exists. |

**Inventory / contract.**

- The stage list is read only when it is simple: clientdata JSON
  `{ "stages": [{ "stageid", "stagename", "entityname"? }] }`, or XAML with `stage` elements that carry `stageid` (or
  `id`) and `stagename` (or `name`). A stage without an entity takes the flow's primary entity. A flow without a simple
  list has `stages: []`.
- The stages of a flow are those of the simple stage list, then its other `processstage` rows. A flow without a simple
  stage list gets no instance by itself, because its first stage is not known.

These cases are not recorded, so the rules are local:

- With several active flows, the first is the one with the lowest `processorder`, then the first stored one. The
  recording did not look at the security roles of a flow, and Mirage does not either.
- A flow with branches: a move forward adds every stage of the list between the two, also those of another branch.
- `CreateMultiple` and an upsert do not look for a stored instance of the record.
- `SetProcess` was recorded as an administrator. Mirage asks for write on the row and create on the instance table.
- Rows that are in the store when Mirage starts get no instance.

Notes:

- `createInstance` does not create `processstage` rows. `RetrieveActivePath` reads those rows, so an instance whose
  stages are not in the store has an empty path.
- The store stamps `createdon` and `modifiedon` as for any created row.

**Diagnostics.** Each fires once per flow (per code and workflow id) until reset.

| Code                         | When                                                                                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `BPF_DEFINITION_UNPARSED`    | A category-4 flow has no primary entity or no simple stage list. Its `stages` is `[]`. Reported by the inventory and when an instance is made. |
| `BPF_DEFINITION_MISSING`     | `createInstance` names a workflow id that is not a category-4 row. Creates nothing.                                                            |
| `BPF_DEFINITION_NOT_ACTIVE`  | `createInstance` names a flow whose `statecode` is not activated. Creates nothing.                                                             |
| `BPF_INSTANCE_TABLE_MISSING` | No mapping exists for the flow's `uniquename`. `createInstance` returns `null` and creates nothing.                                            |

`createInstance` throws a `TypeError` when the target id is not a GUID (a programming error, not a Dataverse answer).

**Pack override.** None in this module. The existing `dataverseMessages` seam (`addonHandlers`) replaces the
`SetProcess` default.

**Messages.** `SetProcess` without a new process answers 204 and changes nothing. It answers `501 NotImplemented`, inner
code `0x80040216`, "SetProcess is for internal use only and is not simulated." when Mirage cannot start the flow: it is
not active, has no simple stage list or no instance table, runs on another table, or only `NewProcessInstance` is sent. A
pack `dataverseMessages.SetProcess` handler replaces the answer.

**Limits.** The instance primary key is `businessprocessflowinstanceid` unless the mapping names an `idColumn`, and the
lookup to the record is `bpf_<primaryentity>id`. A flow whose stage list has another layout has `stages: []` and reports
`BPF_DEFINITION_UNPARSED`.
