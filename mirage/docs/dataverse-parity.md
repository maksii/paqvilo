# Dataverse queries and portal permissions

How Mirage answers FetchXML, the portal Web API (`/_api/`), Liquid and list OData over local state, and how portal table
permissions shape those queries. The organization's own Web API, SOAP and TDS endpoints are in [Dataverse
API](dataverse-api.md); plug-ins in [plug-ins](dataverse-plugins.md).

Queries use imported mappings, relationship metadata, column types and permission scopes, and answer platform-shaped
choice and lookup values, paging, counts, expansion and error envelopes. Unsupported constructs and unresolved mappings
fail with diagnostics instead of querying unrelated tables. In FetchXML, `count` is the page length, capped at the
page-size limit of 5,000 by default. `returntotalrecordcount="true"` reports the matching total independently of the
page, capped at 5,000 with `total_record_count_limit_exceeded` true beyond it.
FetchXML queries that cannot produce a paging cookie, such as the local linked-column sort path, page over at most
50,000 rows, following the [Dataverse simple-paging limit](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/fetchxml/page-results#simple-paging).
Mirage ends the series at that boundary. The total count and cookie-capable query paths retain their own limits.

Power Pages Liquid `{% fetchxml %}` accepts `count="0"` and uses the default page size. The executed XML retains the
authored zero. Other FetchXML endpoints use their own count validation. `results.total_record_count` is the number of
matching rows only when the query has `returntotalrecordcount="true"`. Without it the value is `-1`, and `0` for a table
that the visitor may not read, as recorded on hosted sites.

Local identities come from request sessions. Exported table permissions, web roles and parent, contact, account and self
relationships control queries and writes when enforcement is on. Page access and table access are separate; metadata
discovery never grants a persona access to business rows. Use `webapi-inventory`, `bootstrap-report` and `portal-matrix`
to find source calls, unresolved table identities and schema gaps.

The replay surfaces `portal-dataverse-query` (portal FetchXML, date conditions and virtual rows), `portal-webapi`,
`portal-webrole-refs` and `portal-file-range` compare parts of this page with recorded hosted answers ([test
kinds](../../docs/test-kinds.md)). Observation tests hold other recorded defaults; the rest are local models of
Microsoft's documentation. Each `observed.*` setting below changes one behaviour for a site that shows another one.
Confirm it on your own site before you select it.

## One write pipeline

Every organization write runs one pipeline: Web API and SOAP writes through the records layer, and SDK calls from CLR
plug-ins, flow Dataverse actions, portal `/_api` and form writes, activity messages and note, attachment and SharePoint
rows through its internal entries. They share state defaults, record hooks, audit and version columns and alternate-key
errors (`0x80060892` for a duplicate alternate key). A value for a [calculated
column](dataverse-contract-modules.md#calculated-columns) or a [formula
column](dataverse-contract-modules.md#formula-columns) is ignored and the write succeeds. `Merge` and the
`CalculateRollupField` store write (which keeps `modifiedon`) use it too. The portal keeps its own table permissions and
value rules and wraps an organization error in its CDS envelope (`9004010D`) with the organization's code and message as
`innererror`.

A few internal writers write system-owned rows directly, because no user-facing rule applies to them:
`dataverse-duplicates.mjs` (publishing duplicate rules), `dataverse-addon-d365.mjs` (`asyncoperation` cancel) and
`dataverse-predefined.mjs` (`appnotification` rows of `SendAppNotification`). Their user-table writes (goal rollup, bulk
e-mail drafts, business process flow instances, `GenerateSocialProfile`) use the pipeline.

## Navigation binding

The navigation of a single-table lookup decides which table an `@odata.bind` ID is read in. The entity set in the link only
has to exist: `"x_region@odata.bind": "/accounts(<region id>)"` links the region. This was recorded on the Dataverse Web
API (create, update, update in a change set), the portal Web API (create, update) and a portal `$ref` of a single-valued
navigation. A `$ref` with an ID the lookup's table does not have answers 404 `9004010D`, and one with an entity set that does
not exist 400 `9004010D`. Mirage reports a bind through another set as
`BIND_ENTITY_SET_UNEXPECTED` in the diagnostics list, because it is usually a mistake. An entity set that does not exist
answers 400 `0x80060888` on the Dataverse Web API and 500 `9004010A` on the portal, and nothing is written.

An `@odata.bind` names a navigation property, case-sensitively. A name no relationship declares (a column name, another
casing) answers 400 `0x80048d19` "An undeclared property … which only has property annotations in the payload …" on
every surface and stores nothing; the portal `/_api` answers it in its generic 400 `9004010A` envelope. The system
lookups every table carries (`ownerid`, `owninguser`, `owningteam`, `owningbusinessunit`, `createdby`, `modifiedby`,
`createdonbehalfby`, `modifiedonbehalfby`, `transactioncurrencyid`) also bind on their column name. A role-less
multi-table relationship gets the documented `<lookup>_<table>` navigation name (`objectid_<table>` for notes,
`regardingobjectid_<table>` for document locations); a single-table custom lookup keeps its schema name.

A bare ID never sets a lookup or the owner, and nothing of the request is written, its other columns included. POST and
PATCH answer the same (recorded on both services). `x_parent` and `x_Region` are navigation properties here, `x_region` is
the logical name of the second:

| Sent with an ID   | Dataverse Web API                                                          | Portal `/_api`, name listed in `Webapi/<table>/fields`                |
| ----------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `x_parent`        | 400 `0x80048d19` "A 'PrimitiveValue' node with non-null value was found …" | 400 `9004010D`, cdscode `0x80048d19`                                  |
| `x_Region`        | as above                                                                   | as above                                                              |
| `x_region`        | 400 `0x80048d19` "Invalid property 'x_region' was found in entity …"       | as above                                                              |
| `_x_parent_value` | 400 `0x80060888` "CRM do not support direct update of Entity Reference …"  | 400 `9004010D`, cdscode `0x80060888`; the same for `_ownerid_value`   |
| `ownerid`         | as `x_parent`                                                              | 400 `90040100` "Attribute ownerid cannot be found for table x_order." |

A portal write is first checked against `Webapi/<table>/fields`, case-sensitively and with the name as sent: a name the
list does not hold answers 403 `90040101` "Attribute `<name>` in table `<table>` is not enabled for Web Api.". A bind asks for
its [table permissions](#rights-and-order-of-a-bind) and looks up its row before that. With only `x_region` listed, a correct
`x_Region@odata.bind` is refused too, so list
the navigation property (`x_Region`, `x_party_contact`) beside the column. The path of a `$ref` and columns taken from a view (`UseFieldsFromView`) were not
recorded; there a lookup column enables only the navigation of the same name, so list a navigation with
another name too. `ownerid@odata.bind` is an association with the user or team it
names: without Append on that table, or Append To on the written one, it answers 403 `90040106`.

## Token failures

A portal Web API write that the anti-forgery check refuses answers 401 `90040107` with `Request validation failed : `
and the reason, as a hosted site answered each case:

| Token                                                             | Message after `Request validation failed : `                                                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| None                                                              | The required anti-forgery form field `"__RequestVerificationToken"` is not present.                |
| Not a token the runtime issued (garbage, truncated, a tool token) | The anti-forgery token could not be decrypted. If this application is hosted by a Web Farm …       |
| Issued to another browser                                         | The anti-forgery cookie token and form field token do not match.                                   |
| Issued to this browser before sign-in or LogOff                   | The provided anti-forgery token was meant for a different claims-based user than the current user. |

A request without Fetch Metadata is checked against `simulator.portalToken`, so any other token is one the runtime did
not issue. `observed.webApiAntiForgery: cookie-mismatch-403` keeps the former local answer: a missing token 401 with
the bare message, any other refused token 403 "The anti-forgery cookie token and form field token do not match."
Reads need no token, and a stale token or bearer header does not change a read. `MissingPortalSessionCookie` (401
`90040109`) is mapped but no local path raises it. `Webapi/<table>/disableodatafilter` changes neither rows nor errors.

## Fiscal calendar

The fiscal FetchXML operators, the matching Web API query functions and fiscal-period and fiscal-year groupings read
`FiscalCalendarStart` and `FiscalPeriodType` from settings, else the organization row. Period types 2000 to 2004 split
the year into 1, 2, 4 or 12 periods, or 28-day periods; a fiscal year is numbered by the calendar year it starts in, and
bounds are half-open. The period model follows SQL 4 CDS (MIT, see `licenses/sql4cds.txt`) with these deliberate
differences:

- A date on a period's first day belongs to that period.
- This, last and next fiscal year follow the fiscal year that contains today.
- Period boundaries count from the fiscal year's start date, so a start on the 29th to 31st does not drift, and moving
  by periods steps across years by period index.
- `last-x-` and `next-x-fiscal-periods` (and `-years`) cover the X whole periods before or after the current one and
  leave the current one out.
- `in-fiscal-period` with a period outside the year (period 5 of a quarterly year) matches nothing; the period-and-year
  operators roll such a period into the following fiscal years.
- `in-fiscal-period` is evaluated per value.
- The last days of a 28-day-period year stay in period 13; a 29 February start falls on 28 February in other years.

A Dataverse query grouped by `fiscal-period` answers text such as `2026-01` with the label "Quarter 1 FY2026", and one
grouped by `fiscal-year` a number with the label "FY2026", over the Web API and SOAP and in plug-ins, as recorded. A
group without a date has no value for the alias.

## Platform changes

Source bootstrap reports Power Pages platform changes as portal diagnostics (bootstrap report, inspect and the panel);
persona resolution reports the last row:

| Code                                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ENHANCED_AUTHORIZATION`             | The site record names a migration state (standard model) or 3 ([enhanced authorization](#enhanced-authorization)); requirement `portal:enhanced-authorization` is satisfied at `behaviour`.                                                                                                                                                                                                                                                                        |
| `WEBAPI_WEBROLE_HOSTED_EXPOSURE`     | `Webapi/mspp_webrole/enabled` is on: a hosted site answers `/_api/mspp_webroles` with every site's web roles and unlisted columns; Mirage serves this export's roles.                                                                                                                                                                                                                                                                                              |
| `LIST_ODATA_FEED_REMOVED`            | Lists with their OData feed enabled; the message cites Microsoft's announced removal of list OData feeds.                                                                                                                                                                                                                                                                                                                                                          |
| `TABLE_PERMISSIONS_ALWAYS_ENFORCED`  | Lists, basic forms and advanced form steps with Enable Table Permissions off. Mirage enforces table permissions on every form and list regardless of that setting.                                                                                                                                                                                                                                                                                                 |
| `MODERN_LIST_LOCAL_MARKUP`           | A modern list include (`isModern: 'true'`): the hosted container and routes, with the local adapter's grid in place of the hosted data_grid control.                                                                                                                                                                                                                                                                                                               |
| `MODERN_LIST_RENDERED_CLASSIC`       | At render time, a page control asks for the modern list; it renders classic. Calendar and code component lists included as modern render the modern grid, as hosted.                                                                                                                                                                                                                                                                                               |
| `MODERN_LIST_FEATURES_UNSERVED`      | A served modern list configures other action types; those actions are absent locally.                                                                                                                                                                                                                                                                                                                                                                              |
| `EXECUTE_WORKFLOW_HOSTED_ACCESS`     | A post to `/_services/execute-workflow` under the default access: a hosted site runs any on-demand workflow posted with a token, as its application user; Mirage runs only an action of a list, subgrid or basic form (`observed.executeWorkflowAccess`). For a refused run (403) the finding names the workflow and a criterion that the row does not meet: a hosted site uses it only to show the action, so the visitor can run the workflow there for any row. |
| `LIST_WORKFLOW_ID_MISSING`           | A list's workflow action names its workflow in `Workflow` and has no `WorkflowId`: no link is drawn, as on a hosted site.                                                                                                                                                                                                                                                                                                                                          |
| `LIST_WORKFLOW_TEXTS_IGNORED`        | A list without a `WorkflowDialog` has a workflow action with a dialog title or button text. No dialog shows them, as on a hosted site.                                                                                                                                                                                                                                                                                                                             |
| `FORM_ACTION_CRITERION_NOT_ENFORCED` | A Delete, Deactivate or Activate action of a basic form has a `FilterCriteria`: it hides a button only, and table permissions decide who may send the request.                                                                                                                                                                                                                                                                                                     |
| `FORM_ASSOCIATE_REFUSED`             | A plug-in step refused the Update inside the Associate that a basic form sends for a new row. The row is saved and the page shows the success, as on a live site; the finding names the step and the relationship ([parent in the address of a basic form](forms-lists-parity.md#submission)).                                                                                                                                                                     |
| `FORM_TIMELINE_KEY_WITHOUT_EFFECT`   | The Timeline metadata of a basic form or multistep form step uses a name that a live site does not read; without `AttachFileAccept` and `AttachFileAcceptExtensions` every file of a comment is refused. The finding names the key to use ([files of a timeline comment](forms-lists-parity.md#notes-and-the-activity-timeline)).                                                                                                                                  |
| `CMS_CONTENT_EDITOR_REMOVED`         | Pages and web templates whose Liquid uses `{% editable %}` or an `.editable` check, once each: the portal content editor is removed. Rendering is unchanged.                                                                                                                                                                                                                                                                                                       |
| `PERSONA_ACCOUNT_ROLES_NOT_APPLIED`  | Web roles of a persona's parent account are reported, not applied: a hosted site did not apply an account-linked role.                                                                                                                                                                                                                                                                                                                                             |

See [capabilities and preflight](capabilities-and-preflight.md#report-shape). An exported server-logic endpoint that
Mirage does not support answers 501 with the camelCase fields `requestId`, `success` (false), `serverLogicName` and
`error`, a text with the reason.

## SQL LIKE

The read-only SQL evaluator's `LIKE` folds literal characters and character sets under the configured `CI_AI` or `CI_AS`
collation. `ESCAPE` takes one character; a pattern ending in an unmatched escape never matches; null operands keep SQL
unknown semantics ([LIKE](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/like-transact-sql), [Dataverse
collations](https://learn.microsoft.com/en-us/power-platform/admin/language-collations)). This is not full linguistic
collation parity.

## Access-team membership

`AddUserToRecordTeam` reuses the system-managed access team for a record/template while it has members. Removing its
final member deletes the team and its record share in the same local transaction; adding a member afterward creates a
fresh team identity from the runtime's ID source. Other members, independent user shares and manually managed teams keep
their existing access. This follows the lifecycle in Microsoft's [Access Teams
whitepaper](https://www.microsoft.com/en-us/download/details.aspx?id=41190).

`RemoveUserFromRecordTeam` returns 204 with no body; it does not return the `AccessTeamId` declared by Microsoft's
[action
contract](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/reference/removeuserfromrecordteam?view=dataverse-latest).

## Choosing a read-only reference

Organization-user results (an SDK, the [Dataverse
CLI](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/cli/) or the [Web API
recorder](dataverse-api.md#record-and-compare-web-api-responses)) say nothing about Power Pages portal-session
authorization, query rewriting or portal errors: the [portal Web
API](https://learn.microsoft.com/en-us/power-pages/configure/web-api-overview) applies its own table and field settings,
permissions and session rules. Keep separate portal-persona captures for those claims. A CLI's JSON output does not
preserve raw OData, status, headers, annotations or continuation; qualify it against a signed-in browser capture before
using it as evidence. The Dataverse CLI is not a Paqvilo dependency. Keep identities, record ids, query values and
evidence in the owning project.

## Permission queries and recording

Portal FetchXML reads (Liquid `{% fetchxml %}` and the portal Web API `fetchXml` option) compile the root table's
effective grants into outer relationship joins and an OR permission filter before RetrieveMultiple observers execute.
The compiler retains separate relationship paths, compiles equal permissions once, traverses imported N:N intersections, and
applies the configured Dataverse link-entity budget to the expanded query. The returned `xml` is the query used for
local execution. `permissionQuery` reports authored/generated join counts, diagnostics and `qualification: "modeled"`:
the XML comes from the local compiler and need not equal the hosted Power Pages rewrite byte for byte. Microsoft's
[Liquid FetchXML
documentation](https://learn.microsoft.com/en-us/power-pages/configure/liquid/template-tags#xml-attribute) describes the
resultant query exposed by Liquid.

### Default query shape

Liquid query serialization supplies `mapping="logical"` and places order elements before filters and permission filters
before links. Generated XML uses CRLF and two-space indentation. A query of the `fetchxml` tag that a permission grants
gets three more changes, which `q.xml` shows:

- `count="5000"` and `page="1"` when the query has no `count`, `page` or `top`.
- `distinct="true"` when no Global permission applies. Under a Global permission the query keeps what it says, and omission
  means false: a join then returns the root row once per joined row. Add `distinct="true"` where a page needs each row once.
- The operator `neq` becomes `ne`, which means the same.

The scope of a joined table applies whatever permission the queried table has. A Global permission on the queried table
does not open the tables it joins. `q.xml` shows the permissions of a joined table as a filter in the join, unless one of
them is Global. The filter stands before the joins nested in that join, and each nested join has its own:

| Permission of the joined table                       | Filter in the join                                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Contact                                              | A `link-type="any"` link to `contact`                                                        |
| Account                                              | A `link-type="any"` link to `account`                                                        |
| Self                                                 | A filter with a condition on the key of the table                                            |
| Custom Access                                        | The filter of the permission                                                                 |
| Parent                                               | A `link-type="any"` link to the parent table, with the filter of the parent permission in it |
| Several permissions, for example Contact and Account | All of them, joined with `or`; `Parent` ones stand before `Contact` ones                     |

A `Self` permission on `contact` is the one case that depends on the data model of the site (recorded 2027-01-01 on a
standard and on an enhanced site, two runs each, signed in, standard authorization, contacts joined by a lookup of a
listed table under a `Global` permission):

| Permissions on the joined `contact` | Standard data model                                   | Enhanced data model                                                                                   |
| ----------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `Self`                              | The visitor's own contact only                        | **Every joined contact**: no filter. `PERMISSION_JOIN_SELF_UNFILTERED` names the table                |
| `Self` and `Parent`                 | The own contact and those of the `Parent` permission  | Those of the `Parent` permission only. When it does not reach the own contact, that one is hidden too |
| `Self` and `Global`                 | Every joined contact, no filter                       | Every joined contact, no filter                                                                       |
| None with Read                      | Every joined contact (`PERMISSION_JOIN_WITHOUT_READ`) | The same, also without a sign-in                                                                      |

This concerns the `fetchxml` tag only. A query on `contact` itself, `$expand` and the list of contacts in the portal Web API
apply `Self` on both data models and answer 403 `90040120` without a permission with Read. Lists, subgrids and `entityview`
[do not filter the joined contacts](#joined-tables-of-lists-subgrids-and-entityview) on either. Mirage keeps the `Self` filter
in every other join, and in a Web API `fetchXml` of a signed-in visitor, on both data models. On the standard data model this is
recorded for contacts behind another join too; on the enhanced one these were not recorded.

A `Contact` or `Account` permission that names no relationship makes the `fetchxml` tag fail when it gives Read to a web role
of the visitor and its table is listed or joined, outer or inner (recorded 2027-01-01, two runs on each data model). The page
shows `Liquid error: Entity Permission <name> <id> Contact Relationship Name field is null.` in place of the tag, with the
word "Contact" for both scopes, and goes on. The variable of the tag keeps its earlier value, and the other queries work. A
`Global` permission beside it prevents the error; a `Parent` one does not. A list, a subgrid and an `entityview` that join the
table show all its rows without an error. Where such a permission is the visitor's only one on the table that they list
themselves, they fail too (recorded 2027-01-01, two runs on each data model, signed in):

| Read of the table with the permission | Answer                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data of a list or a subgrid           | 500 `{"InternalServerError":500,"Message":"Entity Permission <name> <id> Contact Relationship Name field is null."}`                                       |
| `entityview`                          | Each use of `records` and `total_records` prints `Liquid error: Exception has been thrown by the target of an invocation.`; `columns` works                |
| Web API list                          | 500 `9004010A`, also beside a `Parent` permission. On the standard data model an `$expand` of a table without Read answers its 403 first                   |
| Web API `fetchXml`                    | Enhanced data model: 500 `9004010A`, also for a joined table and beside a `Parent` permission. Standard: a joined table without Read answers its 403 first |

The finding `PERMISSION_RELATIONSHIP_MISSING` names the permission behind a failed list, subgrid or `entityview`. Choose the
relationship in the permission to repair all of them. The other reads were not recorded and stay refused as for a visitor
without a permission: downloads, dialogs, calendars, code components, a visitor who is not signed in, a list beside a `Parent`
permission (it shows the rows of that one), and on the standard data model a `fetchXml` whose other tables are all readable.

A web role that the contact does not hold has no such effect, also when it has the name of one that they hold.

The join then returns only rows in the scope of a permission: an inner join drops the other rows, and an outer join leaves
their columns empty. A visitor who meets no permission, for example an Account permission without an account, gets no row
of the joined table: an inner join has no rows then and a count is 0. This is Mirage's rule in Liquid and in the default
profile of the portal Web API. With `tablePermissionQueryPipeline: "native-classic"` the Web API answers 403 `90040120`. For a
signed-in visitor without an account one case is recorded: a `fetchxml` tag on the standard data model over contacts under a
`Parent` permission below an `Account` one (2027-01-01, two runs). The filter compares with the empty id and reaches no row, and
a `Self` permission beside it still shows the own contact. The enhanced data model, the Web API query and an `Account`
permission of the table itself are not recorded. The filter is the same
for a visitor who owns no parent: such a join has no rows and its count is 0.

The portal Web API applies the same scopes to joins and to `$expand`, and writes the same filters into a `fetchXml` query.
Through a many-to-many relationship the filter stands in the link of the target table; the link of the intersect table has
none, so an outer join keeps the row of a pair whose target the visitor may not read. The `@odata.nextLink` of an expanded
collection has the filter of the permissions too, for example `$filter=(_x_visitor_value  eq <contact id>)`.

The filter ends at the visitor's contact or account row. When the local data has no such row, the default profile leaves the
filter out of `q.xml` and checks the rows; the native-classic profile compares the column with the ID. In the Liquid tag a
visitor who is not signed in needs no such row: `q.xml` has the whole filter of the link with the empty id, in both profiles
(recorded 2026-12-25, two runs, `Contact` and `Account` permissions).

#### Reads that no table permission checks

The hosted site leaves some reads open (recorded 2026-12-23, two runs, standard permission model). Mirage does the same and
warns, because a visitor then sees or can test rows that they may not read. The finding is listed once for each table and page
address, with a [`count`](sim-administration.md#activity-and-trace-routes), and its message says what to do:

| Query                                                                                                            | Answer                                                                                                                                                                                                                                    | Finding                         |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| A Liquid `fetchxml` join to a table that no permission lets the visitor read                                     | All rows of the joined table. The portal Web API refuses the join with 403 `90040120`                                                                                                                                                     | `PERMISSION_JOIN_WITHOUT_READ`  |
| A link with `link-type="any"` in a `<filter>` in Liquid and in a Web API `fetchXml`                              | The condition is tested on all rows of the linked table, also without a permission                                                                                                                                                        | `PERMISSION_ANY_LINK_UNCHECKED` |
| `any` or `all` in the `$filter` of a portal Web API list, alone or joined with `and`, for a table that is scoped | The permission and the condition are tested on separate rows: `x_cases/any(o:o/x_name eq 'X3')` finds an item with the foreign X3 when the visitor may read any other case of the item. Without a permission the answer is 403 `90040120` | `PERMISSION_LAMBDA_UNCHECKED`   |

`PERMISSION_JOIN_WITHOUT_READ` does not name the intersect table of a many-to-many join when the metadata proves the
relationship and the link goes on to the other table. That table needs no permission, in Liquid as in the Web API. The
finding does name it when its link returns a column of its own or goes on to no other table. The other table of the
relationship is named like any joined table.

Each of these was recorded for a signed-in contact. In Liquid the visitor's web roles then have no permission with Read on
the joined table.

A Custom Access permission gives nothing under standard authorization, and it does not protect a joined table either. Liquid
shows every row of a table with only such a permission, or with only a Parent permission directly below one (recorded
2026-12-24, two runs, signed in, with an outer and an inner join by a lookup of a listed table with a Global permission). With
a Contact permission beside it, the join returns the rows of that permission. Mirage keeps the join closed in the cases that
are not recorded: a second level below the Custom Access permission, two permissions that give nothing, another form of join,
another scope on the listed table, and a permission whose parent is inactive or missing.

For a visitor who is not signed in, these links in Liquid were recorded (2026-12-24, two runs), from a listed table with a
Global permission to a table without a permission of the visitor's web role:

- An outer and an inner join by a lookup of the listed table, and inside the outer one another outer join by a lookup.
- An outer join, and a link with `link-type="any"` in the filter of the listed table, that compare two text columns.

A permission that only another web role has does not close such a join (recorded 2026-12-24, two runs, for the joins by a
lookup, not signed in and signed in). The scopes Contact, Global and Parent were recorded, a Parent one below a Contact
permission of the same web role or of none. An active permission without a web role does not close or filter it either, with
or without Read (recorded 2026-12-25, two runs, not signed in and signed in, for Global, Contact, Account and a Parent one
below such a Global one). The join shows every joined
row. To limit them, give the visitor's own web role a permission on the table. The portal Web API refuses the same query
with 403 `90040120`.

For this visitor, these were recorded too (2026-12-25, two runs):

- A switched-off permission (also an inactive one of the export) that names no web role of the visitor counts as if it
  did not exist. So does a Parent permission without a web role of its own below it, and a Parent permission of another
  web role directly below a switched-off `Global` permission of that role.
- A join inside an open join is open too, at every depth: outer and inner, by a lookup and to child rows, also an outer
  lookup join inside child rows. A permission of the visitor's own web role filters its link there as well: with a
  `Contact` or `Account` permission the link has the filter with the empty id and returns no row, and
  `permission_granted` stays `true`.
- The portal Web API refuses each of these queries with 403 `90040120` and names the outermost joined table that the visitor
  has no permission for. A plain read of a joined table without a permission names that table.

A larger recording (2026-12-31, two runs, 420 equal answers, not signed in and signed in, enhanced data model) shows the rule
behind these:

- **Only the listed table needs a permission with Read.** Without one the query returns no row and `permission_granted` is
  `false`, whatever it joins.
- **A joined table without a permission of the visitor is not filtered**, also below a table that has one.
- **A permission of the visitor's own web role on a joined table filters the link of that table only.** An outer join keeps the
  row, one for each pair of a many-to-many join, with empty values. The joins inside that link stay open for the rows that
  pass. Without a sign-in a `Contact` or `Account` permission compares with the empty id, so no row passes.

A second recording on the same site (2026-12-31, two runs, 360 equal answers, enhanced data model, standard authorization) holds
the rule for joins up to four tables deep, and adds:

- **A `Contact` or `Account` permission on the listed table filters the listed table only.** What a row that passes joins is
  not filtered.
- **A `Parent` permission on a joined table filters its link by the path of the permission**, also when the query reaches the
  table by another lookup. With `x_part` below `x_order`, a query that joins the parts of an `x_case` shows only the parts
  that name an order. An outer join keeps the case with empty values, an inner join drops it.
- Notes follow the same rule. A `Parent` permission on `annotation` below the table that the notes belong to shows them; one
  below another table hides them.

For a visitor who is not signed in, Mirage applies the rule to these joins to a table without a permission. Every join is by a
lookup, to child rows, or many-to-many, the last also of a table with itself:

| Permission on the listed table | Open joins                                                                                                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Global`                       | Inner and outer, at every depth, through tables without a permission or under a `Global` one. The two links of a many-to-many join may have different types only directly inside an inner join |
| `Contact`                      | The same behind a lookup or child rows of the listed table, through tables without a permission, and its own many-to-many join with links of one type and nothing behind it                    |
| `Account`                      | The same as `Contact`, without the many-to-many join of the listed table itself                                                                                                                |

The same joins are open behind a lookup of a `Global` listed table to a table under the visitor's own `Contact`, `Account`, `Parent`
or `Self` permission (2027-01-01, two runs, 204 equal answers, same site). That permission filters the link of its own table only:

- `Contact` and `Account`: without a sign-in no row passes, so the branch behind it is empty. An outer join keeps the listed row, unless
  a join further inside is inner.
- `Parent`: the rows that pass show everything that they join. Below a `Global` permission, every row with a parent passes, for
  each visitor.
- `Self` on `contact`: the portal adds **no condition** to such a join for a visitor who is not signed in. Liquid, and a Web API
  `fetchXml` whose other tables are permitted, return every joined contact (recorded on the enhanced data model; Mirage does the
  same on the standard one). `PERMISSION_JOIN_SELF_UNFILTERED` names it. Do not give the Anonymous Users web role a `Self`
  permission on `contact`. For a signed-in contact the [data model decides](#default-query-shape).

The intersect table needs no permission, also when the query returns its column.

This is wider than the recording in four points: Mirage opens every depth, where four tables were recorded, and two
behind a joined table under a scoped permission; it opens each kind of join behind each other kind, where
only some orders were recorded; it passes through more than one joined table under a `Global` permission; and it takes a `Parent`
permission on the first joined table below any other permission, where one below a `Global` permission was recorded.

An outer join to `mspp_webrole`, the virtual table of web roles, returns the rows with an empty `mspp_name`, for an
administrator too (the recording of 420 answers). Join `powerpagecomponent` and read `name` instead.

The portal Web API is stricter in both recordings. It asks for a permission on the listed table and on every joined one, and
answers 403 `90040120` with the name of the first table that has none. For an intersect table it asks for the other table of the
relationship. A joined table that does not exist answers 500 `9004010A`, before any permission is asked.

Mirage asks the permission in every other case, because it was not recorded: another link type, a join by other columns that is
not an outer join of the listed table, an `any` link inside a join, a many-to-many join with two link types outside an inner join,
any join behind a table under the visitor's own scoped permission that is not a lookup of the listed table, a many-to-many join
directly behind a table under an `Account` permission, a table under a `Global` permission between a listed table under `Contact` or `Account`
and the join, any join from a listed table under a `Parent` or `Self` permission, a Parent permission with a web role of its own
below a switched-off one of another scope or without that role, and enhanced authorization. The hosted site may show more rows there.

One read of a hosted site on the standard data model (2026-12-31, not signed in) showed the columns of joined notes although the
visitor's web role has a Parent permission on notes, below a `Global` one on another table. The recording above, on the enhanced
data model, showed no notes for such a permission. Mirage leaves the columns empty: which part of the other setup opens the join is
not known.

Where Mirage keeps such a Liquid join closed, the finding `PERMISSION_JOIN_NOT_RECORDED` names the joined table. Give the
visitor's web role a permission with Read on it, or remove the join.

An inner link directly inside a `link-type="any"` link gets no permission filter either, in Liquid and in a Web API
`fetchXml`, when a signed-in contact reads its table by `Contact` permissions only or holds no permission for it
(recorded 2026-12-23 and 2026-12-24, behind a many-to-many pair and behind a lookup).
`PERMISSION_ANY_LINK_UNCHECKED` names that table too. Every other link inside an `any` link keeps its permission: an
outer link, a deeper one, a table under another scope. The intersect table of a many-to-many join needs none.

Do not put a secret into a table that a page joins this way, and give the joined table a permission. With enhanced
authorization, the default pipeline keeps every check, because these reads were not recorded there.

An `any` or `all` over a child table that a Contact permission opens also works inside `or` and `not` (recorded 2026-12-24, two
runs, from a table with a Global permission). The whole `$filter` then reads every child, and each row also needs a child that
the visitor may read. So `x_cases/any(o:o/x_name eq 'X3') or x_num eq 4` leaves out a row with the number 4 that has no such
child. Two related queries behave differently (same recording):

- **In the `$filter` of an `$expand`** in a list, `any` and `all` ask no permission of the child table at all: the answer shows
  that a child with the value exists, also when the visitor may read none. The expanded rows themselves keep their permission,
  and here both the listed and the expanded table had a Global one. `PERMISSION_LAMBDA_UNCHECKED` reports this too.
- **An `any` or `all` directly around another one** over such a table is refused with 400 `9004010D`, cdscode `0x80060888`.
  Around one over a table with a Global permission it works.

An `any` over the rows that point at a row of the **same table** can miss rows (recorded 2026-12-24, two runs, a table with a
Contact permission and a lookup `x_next` to itself). The portal keeps a row only when its own `x_next` leads to a row that the
visitor may read. So `x_next_x_item_x_item/any(o:o/x_name eq 'I1')` leaves out the row that I1 points at when that row itself
points at a foreign row or at none. `PERMISSION_LAMBDA_OWN_TABLE` names the table. Read the matching rows themselves instead,
with `$filter=x_name eq 'I1'`, and take `x_next` from the answer. Two things about this query are not recorded:

- Whether a row also matches through a foreign row that points at it. Mirage tests the condition only on rows that the visitor
  may read. The hosted site may show such a row, so do not rely on this.
- The same `any` beside other conditions with `and`. Mirage follows the same rule there.

Over a many-to-many relationship, `any` and `not any` are recorded. These cases are not, and there Mirage tests only the rows
that the visitor may read:

- `or`, and `not` around anything but one `any`, when the listed table has no Global permission or the relationship is
  many-to-many; `not` around an `any` when the listed table has neither a Global nor a Contact permission.
- `or` and `not` over a table with another scope than Contact, over the listed table itself, or over two relationships.
- `not` around an `all` in an `$expand`, and any `$expand` in a read by id.

##### Joined tables of lists, subgrids and entityview

The hosted site reads some tables that the view of a grid joins without a permission filter (recorded 2026-12-24, two
runs; `Parent`, `Self` and the inner joins of a list, a subgrid and an `entityview` 2027-01-01, two runs on each of two
sites). Mirage does so only for the joins that were recorded, and asks the permission of the joined table for every other
join:

| Grid                                              | Outer join of the listed table                                                  | Inner join of the listed table                                       | A join inside outer joins                 |
| ------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------- |
| List, subgrid, `entityview`                       | `Contact`, `Account`, `Parent`, `Self`, `Contact` or `Self` with `Parent`, none | `Contact`, `Parent`, `Self`, `Contact` or `Self` with `Parent`, none | `Contact`, `Contact` with `Account`, none |
| Lookup dialog of a basic form, insert mode        | `Contact`, `Account`, none                                                      | `Contact`, none                                                      | Checked                                   |
| Lookup dialog of an edit form, of a step          | `Contact`                                                                       | none                                                                 | Checked                                   |
| Calendar of a list, its iCalendar address         | `Contact`                                                                       | `Contact`                                                            | `Contact`, none                           |
| Excel download of a list                          | `Contact`, none                                                                 | `Contact`                                                            | `Contact`, none                           |
| Excel download of a subgrid                       | `Contact`                                                                       | `Contact`                                                            | `Contact`, none                           |
| Dialog that associates rows, many-to-many subgrid | `Contact`                                                                       | Checked                                                              | none                                      |
| Dialog that associates rows, one-to-many subgrid  | `Contact`                                                                       | Checked                                                              | Checked                                   |
| CSV download of a list                            | `Contact`, none                                                                 | `Contact`, none                                                      | With an inner join, see below             |
| CSV download of a subgrid                         | Checked                                                                         | `Contact`                                                            | `Contact`, none                           |
| Dataset code component of a list                  | `Contact`, none                                                                 | `Contact`, none                                                      | Checked                                   |

The downloads of a subgrid were recorded with an inner join that has no join below it and no filter. An inner join of the
listed table with one of these keeps the permission there, unless the visitor reads its table by a Global permission.

A join inside a join is in this column only where it and every join around it are outer joins. A chain of two joins with an
inner join among them is open in three cases, and only where no join has a filter (recorded 2026-12-24, two runs):

- the CSV download of a list, where the visitor reads the first joined table by a Global permission and the second is under
  `Contact` scope;
- a list, a subgrid, an `entityview` and the dataset code component of a list, where both joined tables are under `Contact`
  scope. Rows without the innermost row are dropped unless both joins are outer ones;
- a subgrid and its CSV and Excel downloads, where the visitor reads the first joined table by a Global permission, the
  second is under `Contact` scope and the view joins nothing below the second.

The CSV download of a subgrid shows the values of a join inside a join only where the visitor reads the first joined table
by a Global permission.

A classic list and subgrid are also open for these, for a signed-in visitor (recorded 2026-12-24, two runs). Every
other grid keeps the permissions there:

- a join of the listed table to itself, outer or inner, where the visitor reads that table under `Contact` scope;
- a many-to-many join whose two links have one link type, to a table under `Contact` scope or without any permission;
- a link with `link-type="any"` in a filter of the listed table, without links of its own, to such a table.

The data request of a classic list or subgrid whose view has a link with `link-type="not any"` in a filter answers 502
with the page of the web server (recorded 2026-12-24, two runs). The finding `PORTAL_VIEW_LINK_REFUSED` names the view.
Use another condition in that view. What a visitor who is not signed in gets there is not recorded.

A join is open for a signed-in visitor only when the visitor holds on the joined table what its cell names: `Contact`,
`Account`, `Parent` or `Self` mean that every permission by which the visitor reads that table has that scope (a `Parent`
permission below the listed table or below another one, a `Self` one on `contact`), two scopes mean that the visitor has
both, and none means that the visitor's web roles have no table permission for it at all: a permission without Read, a
Custom Access permission that does not apply, and one below an inactive or missing permission are not none. A Global
permission reads every row in any case. The lookup dialog was recorded without any permission with a join on a text
column. A missing `link-type` is an inner join. The third row is the lookup dialog of a basic form that edits and of a
step of an advanced (multi-step) form that inserts. A step that edits, a form that only shows and a create dialog are
not recorded and keep the permission.

In a list, a subgrid and an `entityview`, `Parent`, `Self`, `Contact` or `Self` with `Parent`, none over an inner join, and a
`Contact` or `Account` permission that names no relationship (2027-01-01, two runs on each data model) were recorded for a join through a
lookup of the listed table, without a join below it or a filter of its own. Mirage keeps
the permission there for every other join, for example one to child rows or to an intersect table.

For a visitor who is not signed in, only these reads of a join of the listed table are open (recorded 2026-12-24, two
runs); every other join keeps its permission:

- the lookup dialog of a basic form in insert mode: an outer join to a table that no permission of theirs covers;
- a list, a subgrid, an `entityview` and the dataset code component of a list: an outer or an inner join to a table
  without a permission of any web role, without links or a filter of its own, in a request without a search, a sort by a
  joined column or a condition on the joined table, whether the view or the code component adds it;
- the CSV and Excel downloads of a list: an outer join only, to such a table, under the same conditions.

The save does not look at the joins of the view: an insert form saves a row that its dialog offers only through an open
inner join, and a row of an outer join without a joined row (recorded 2026-12-24, two runs). Saving a chosen row of an edit
form or of a step was not recorded; Mirage checks there the same as on an insert form, the permission of the chosen row.

A permission on the joined table does not help where a join is open, unlike in Liquid `fetchxml` and the portal Web API:
the joined column shows the values of rows that the visitor may not read, also when the visitor has no permission on that
table. A view that only filters on the joined table, or joins it with an inner join, lists rows by such values. The finding
`PERMISSION_VIEW_JOIN_UNCHECKED` names the view and the table, unless the visitor holds a Global permission on it. It is
listed once for each view, table and address. To hide the values, remove the join and its column from the view.

A join inside a join is otherwise open only when it and every join around it are outer joins; such a join can follow a
lookup or the children of a row, at any depth. With an inner join among them, only the case above is open. In Liquid `fetchxml` such a join gets the filter of its permissions, and a table without any permission has
no filter and shows all its rows. The portal Web API refuses that table with 403 `90040120`.

- The permission of the listed table holds. Its filter is the only one in the query, and **Enable table permissions** off on
  the list changes neither the rows nor the query.
- The search looks at columns of the listed table only. A sort by a joined column is accepted, but the query has no order.
  This also holds for the dialog that associates rows (recorded 2026-12-24, two runs, for each kind of subgrid). The
  search is an `or` filter inside an `and` filter. The dialog of a one-to-many subgrid offers every row that the visitor
  may read, also those that belong to the parent record already; its query has no condition on the parent.
  A sort by a column of a join inside a join orders the listed table by its own column of that name. When the listed table
  has no such column, the order of the view stays (recorded 2026-12-24, two runs).
- The dataset code component of a list posts to the same service. A filter on the alias of the join (`entityname`) finds
  the rows of that joined value, also foreign ones. A filter whose attribute reads `alias.column` answers 500, and a sort
  by a joined column sends no order (recorded 2026-12-24, two runs). Its search is not recorded and follows the list.
- When the requested page of a list or a subgrid has no rows but the grid has some, the site asks once for the page before
  it and answers those rows with the requested page number. So the page after the last one shows the last page again, and a
  later one stays empty.
- An Excel or CSV download holds all rows of the view, up to 5000 or `Grid/Download/MaximumResults`, and not only those of
  the page. That of a subgrid holds the rows of the parent record. In a workbook an empty cell is left out, and the others
  keep their column. In a CSV file [later values move](forms-lists-parity.md#actions-lookups-and-modals).
- An Excel download shows only values that the rows of its grid hold. A column that the request adds stays empty. A masked
  column shows what the grid shows. This is a safeguard of Mirage; what a hosted site answers to such a request is not
  recorded.
- A CSV or Excel download of a subgrid checks the row of the form as the subgrid does, and refuses a visitor who may not read
  that row. The answer of a hosted site to such a download is not recorded.
- A calendar over an outer join shows each row of the listed table. Over an inner join it shows the rows with a joined row, also
  one that the visitor may not read, and one event for each pair. The iCalendar address has the same events, with one `UID`
  for all pairs of a row. Without a range it asks for ten years before to ten years after now (recorded 2026-12-24, two runs).
- A record names the columns of the listed table first, its ID and state included, then those of the joined tables.
- A form shows a signed-in visitor the names and IDs of the rows in its lookup controls, also of rows that they may not
  read. A visitor who is not signed in gets the name of a row only if they may read it; the control keeps the ID. The quick
  view form of such a lookup is checked.

The default pipeline keeps the permissions of the joined table where nothing was recorded: every join that the table and the
list above do not name, the portal search, the dataset code component of a
subgrid, the joins inside a join that the list names, and enhanced authorization.

The `native-classic` pipeline does not check the joined tables of any view. This is Mirage's behaviour: what a hosted site
shows in the cases above is not recorded. `PERMISSION_VIEW_JOIN_UNCHECKED` names the view and each joined table that is
read without a check, also a table joined inside a join or in a `<filter>`, and also in lookups shown as a list of
choices, the portal search, CSV downloads of a subgrid, list OData feeds and dataset code components. It does not name:

- a table that the visitor reads by a Global permission;
- a link that the grid adds itself, for example to the parent row of a subgrid;
- the tables of a proven many-to-many join whose pairs are checked: such a join shows only the pairs whose other row the
  visitor may read.

The other link types do not work as in Dataverse. `exists`, `in` and `matchfirstrowusingcrossapply` lose their link type and
become inner joins: a row comes once for each joined row, and a count counts each. Add `distinct="true"` where a page needs
each row once. For `matchfirstrowusingcrossapply` in the Web API, the finding `WEBAPI_LINK_TYPE_IGNORED` names the joined
table. `not any`, `all` and `not all` lose their link type inside the filter, which Dataverse then refuses: the Web
API answers 400 `9004010D` with `cdscode` `0x8004111c`, and Liquid prints `Liquid error: Exception has been thrown by the
target of an invocation.` where the page uses `q.results` ([when a Liquid query runs](#when-a-liquid-query-runs)). For a site
that keeps the documented link types, set [`webApiFetchXmlLinkTypes` and `liquidFetchXmlLinkTypes`](#observed-query-settings)
to `dataverse`.

A `$filter`, `$orderby` or lambda through a relationship needs a permission to read the table it reaches (403 `90040120`).
`any()` without a condition needs the field setting `*` on that table (403 `90040101`, "Attribute All Columns"). An
`$orderby=x_parent/x_name` sorts by the own `x_name` of the listed table when it has a listed column of that name.

#### Column names of a join without an alias

A joined column gets the name of the table and the number of the link in the query that the site sends, in document order.
The links that permissions add count too. With a join to `x_case`, whose Contact permission adds one link, and then a join to
`x_part`, the columns are `x_case1.x_name` and `x_part3.x_name` (recorded 2026-12-23, two runs). A change of permissions can so rename
the columns: give each join an alias.

#### Joins that permissions add

When the child is the root table of the query, `q.xml` has a condition on `generated_alias_<parent>_0` in a filter with
`hint="union"`, and an outer link to the parent at the end.

The permission joins follow the joins of the query. Their aliases are `generated_alias_<table>_0`, `_1` and so on; a join
of the query that names an alias for the same table takes a number first, so the permission join is then `_1`.

The portal does not merge equal joins. Two Parent permissions that use the same lookup, with parent permissions on two
Contact columns, add two joins to a Liquid query and to a Web API `fetchXml` query. The Web API answer then has one
`@generated_alias_<table>_<n>.OData.Community.Display.V1.CurrentEntityField` annotation for each join. An OData list has one
`link-type="any"` filter for each permission and no joins. Each join and each filter counts toward the
[join budget](#join-budgets).

Two permission records with the same path, that is the same parent permission and the same relationship, are not merged either:
each adds its joins and its condition, and the rows are not doubled. With four Parent permissions, Liquid, `fetchXml`, reads by
ID and the entity list send one flat `hint="union"` filter and four joins; an OData list nests its filters as
`or(or(or(1, 2), 3), 4)` (recorded 2026-12-24, two runs).

A `$filter` never widens an OData list: it stands in a filter of its own before the filter of the permissions, inside one outer
`<filter type="and">`. So a row that the visitor may not read stays out, also when an `or` names it. The nesting is that
of the `$filter`, with the conditions before the inner filters (recorded 2026-12-24, two runs; P is the filter of the permissions):

| `$filter`                                                   | Inside the outer `and`                    |
| ----------------------------------------------------------- | ----------------------------------------- |
| `x_name eq 'A'`                                             | `A`, `P`: one condition has no own filter |
| `x_name eq 'A' or x_name eq 'B' or x_name eq 'C'`           | `or(C, or(A, B))`, `P`                    |
| `startswith(x_name,'R') and x_name ne 'A'`                  | `and(like 'R%', ne A)`, `P`               |
| `x_name eq 'A' or x_name eq 'B' and startswith(x_name,'R')` | `or(A, and(B, like 'R%'))`, `P`           |

Mirage writes this query for plug-in steps on the read. `contains` and `endswith` become `like` in the same way, which was not
recorded. A `$filter` with `not`, a path through a lookup or a lambda keeps a query of Mirage's own.

With more than 15 joins, the reads of a visitor differ (recorded 2026-12-23, two runs, with 16 Parent permissions):

| Read                                                 | Answer                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OData list, also with `$count`, `$filter`, `$expand` | 200 with every row that the visitor may read                                                                                                                 |
| Web API read by ID                                   | 500 `9004010A` for every row, also a row that the visitor may read                                                                                           |
| Web API `fetchXml`, rows and aggregates              | 400 `9004010D` with `cdscode` `0x8004430d`                                                                                                                   |
| Liquid `fetchxml`                                    | The page is 200. Each use of `q.results` prints `Liquid error: Exception has been thrown by the target of an invocation.`; `q.xml` still has the whole query |
| Liquid `entities['x_child'][id]`                     | Nothing, as for a record that does not exist                                                                                                                 |

A refusal of a long query has another answer. Mirage models it only for `fetchXml`, with
[`observed.webApiFetchXmlTransport`](#observed-query-settings); without that setting it answers 400 with `0x8004430d`.
The length that decides is that of the query which the portal sends to Dataverse, encoded. Mirage does not build that
query byte for byte, and the recordings do not give the limit. Recorded 2026-12-24 in two runs:

- `fetchXml`, beside 13 permissions and two joins of the query, only the text of a condition growing: with letters,
  `cdscode` is `0x8004430d` up to 1,300 and `9004010D` from 1,350 (tested to 3,200); with `+`, sent as `%2B`, it is
  `0x8004430d` up to 265, `9004010D` from 298 to 993, and the status is 414 from 1,026. Both series fit a text that is
  encoded twice, with the border between 1,325 and 1,350 encoded characters of text. This is a calculation on a range,
  and the length of the rest of the query is not recorded.
- A list with a nested `$expand` of a lookup and of the path's own table, k deep, beside two permissions: k = 3 answers
  200 and k = 4 to 10 answers 400 with `0x8004430d`, as Mirage does. k = 11 to 13 answered 414 with `cdscode`
  `9004010D`. Mirage answers 400 there, with `0x8004430d` at k = 11 and, from k = 12, `9004010A` for its own bound of 11
  levels of `$expand`. At k = 10 a longer condition also gave `9004010D`; where that starts differed between the runs.

An OData list has its own limit, because its permissions are filter links: with 28 Parent permissions of one step the list
answers 400 `9004010D` with `cdscode` `0x8004430d`, also with `$count` or `$filter` (recorded 2026-12-23, two runs). A path of two
steps adds three filter links, so 9 such permissions fit and 10 do not (recorded 2026-12-23, two runs). A many-to-many path
adds two: beside two of them 23 permissions of one step fit and 24 do not (recorded 2026-12-24, two runs), and alone 13 fit and
14 do not (recorded 2026-12-24, two runs). By ID, in `fetchXml` and in Liquid a path of two steps costs two joins: 7 fit and 8
do not (recorded 2026-12-23, two runs). A many-to-many path costs two joins there too, and in an entity list: 7 fit and 8 do
not (recorded 2026-12-24, two runs). An aggregate counts each pair of these joins, so a row with two of the teams counts more
than once, while the rows and the count of a list hold it once.

A lookup in `$expand` is one join more, with the filter links of the permissions of its table inside, and all count against
the 27. So 26 permissions of one step on the expanded table work and 27 fail (recorded 2026-12-24, two runs). With 7
permissions of two steps, each over a permission of the expanded table, the list with `$expand` fails (1 + 21 + 7 = 29;
recorded 2026-12-23, three runs), while the list without it answers (two runs). With 6 it answers, also with `$count`
(1 + 18 + 6 = 25; recorded 2026-12-24, two runs).

The rows of a one-to-many `$expand` of a list are read with a query of their own. It has one join to the parent rows and the
filter links of the child table's permissions, so 26 Parent permissions of one step work and 27 fail. A many-to-many
`$expand` of a list has two joins, to the intersect table and to the listed table: 25 work and 26 fail. The permissions of
the listed table do not count in these queries (both recorded 2026-12-23, two runs).

By ID, the filters travel in the read of the parent row, without a join. A one-to-many `$expand` works with 27 and fails with
28 (recorded 2026-12-23, two runs). A many-to-many `$expand` and a lookup in `$expand` have the same limit: 27 paths of one
step work and 28 fail (recorded 2026-12-24, two runs), so of the paths of two steps 9 work and 10 fail. The permissions of
the row's own table do not count there. They have a check of their own, which fails first with 500 `9004010A` when they need
more than 15 joins, for example with 9 paths of two steps (both recorded 2026-12-24, two runs).

Three levels of `$expand` in a list count a table once at each place that another navigation reaches from inside: in
`x_children($expand=x_lines($expand=x_child))` the paths of `x_child` count once at the first level and once at the third
(recorded 2026-12-24, two runs). A read by ID refuses three levels that begin with a one-to-many `$expand` with 400
`9004010D` and `cdscode` `0x80060888`, whatever the paths are. Three levels of lookups answer.

A list whose `$expand` has another `$expand` inside is one query: each `$expand` is an outer join in it, also a one-to-many
one. The filters of a table then stand in each of its places as often as `$expand` names the table, so naming it twice counts
its paths four times, and three times nine times. By ID, each `$expand` of the first level has a query of its own, and a lookup
inside it is a join there. The table of the list or row does not count as named. With `n` permissions of one step on
`x_child`, whose parent table has the lookups `x_down` to `x_child` and `x_up` to its own table, and Global permissions on the
other tables (recorded 2026-12-24, two runs):

| `$expand`                                                                         | List: links, works / fails | By ID: links, works / fails        |
| --------------------------------------------------------------------------------- | -------------------------- | ---------------------------------- |
| `x_down,x_children`: a lookup and a one-to-many side by side                      | two of 1 + n, 26 / 27      | two of n, 27 works                 |
| `x_up($expand=x_down)`                                                            | 2 + n, 25 / 26             | 1 + n, 26 / 27                     |
| `x_up($expand=x_children)`, `x_children($expand=x_lines)`                         | 2 + n, 25 / 26             | the inner one is not asked for     |
| `x_down,x_up($expand=x_down)`: `x_child` twice                                    | 3 + 4n, 6 / 7              | 1 + 2n in the larger, 13 / 14      |
| `x_down,x_up($expand=x_down,x_up($expand=x_down))`: three times                   | 5 + 9n, 2 / 6              | 3 + 6n in the larger, 2 / 6        |
| `x_child` read, with `x_parent($expand=x_down)` or `x_parent($expand=x_children)` | 2 + 2n, 7 / 13             | 14 works, then the row's own check |

Mirage counts the links, so what is between the recorded numbers follows from the count: the list named three times fails from
3 permissions, for example, and the last one from 13. Two lookups to one table without an inner `$expand` follow the same rule,
which was not recorded for them. Beside an `$expand` with another one inside, a one-to-many `$expand` is a join of the same
query too (its answer is recorded 2026-12-15, its limit is inferred).

**By ID, a one-to-many `$expand` inside another `$expand` is always an empty array**, although related rows exist. The list
shows these rows. The finding `WEBAPI_NESTED_EXPAND_EMPTY` names the `$expand` (`expand`) and the list to use, when the visitor
could read such rows. In the list, the rows that come from joins have no `@odata.etag`, such an `$expand` has no
`@odata.nextLink`, and `@Microsoft.Dynamics.CRM.totalrecordcount` is 0 instead of -1 when a one-to-many `$expand` is joined.
A row that the visitor may not read is `null` in a lookup and missing from an array.

A plug-in step on the list receives this query with its joins as a `FetchExpression`, and a step on the read of a row has the
queries in `RelatedEntitiesQuery`. An `$expand` with `$filter`, `$orderby` or `$top`, or without `$select`, keeps a query
without the joins: its text is not recorded. A step can change the request's own columns, conditions and order. When it changes
a join or a filter of the permissions, Mirage answers 501. The second query of a list, for the rows of a one-to-many `$expand`
of its own, runs no step in Mirage.

Mirage counts these permission paths of an OData list and of its `$expand`:

| Path                                                                                 | Filter links                                        |
| ------------------------------------------------------------------------------------ | --------------------------------------------------- |
| Contact, Account or Self permission                                                  | 0                                                   |
| Parent permission through one lookup, or two lookups in a row, over one of the above | 1 for one step, 3 for two                           |
| Parent permission through a many-to-many relationship over one of the above          | 2                                                   |
| Parent permission of one step whose parent table points at its children              | 1                                                   |
| Parent permission of one step on the same table                                      | 1; 0 with `odataSameTableParentAnchor: shared-root` |

The last two are recorded 2026-12-24, two runs: 27 such permissions answer a list and 28 do not. In the other reads each is one
join. The query of the list is the recorded one, also for a plug-in step: a parent that points at its children has its filter
link on the ID of the child, with `anyallalias="<parent>1"` and a `not-null` condition on the ID of the parent inside. A
permission on the same table has the filter of a lookup. Liquid and the entity list were not recorded for it, nor were 15 and
16 joins of either form.

It does not count these, because the filter that the portal sends for them is not recorded:

- a path of more than one step with a parent table that points at its children (the parent holds the lookup), or with a
  permission on the same table;
- a path of more than two lookups, or one that mixes a lookup with a many-to-many relationship;
- a path that ends in a Global or Custom Access permission;
- the tables of an `$expand` inside another `$expand`, when the request has a many-to-many `$expand`.

The other permissions of the table are still counted, and the list fails when they alone pass the limit. When some are not
counted, Mirage estimates their filter links as those of a recorded path with as many steps: 1 for one lookup, otherwise one
more than the steps. The info finding `PERMISSION_LIST_LIMIT_UNCHECKED` appears when the list has more than 15 permission
paths, or when the joins, the counted links and the estimate pass the limit together (`estimatedLinks`). It names the table,
the permissions and the reason (`uncounted`), once for each table of a request. The estimate never refuses a list. Such a list
can fail on the hosted site although it works in Mirage: replace several permissions by one, or test the list there. The rows
of `$apply` are not checked.

A permission of a joined table costs two links in the join of the query. With 15 Parent permissions on the joined table the
`fetchXml` and Liquid reads fail, with 14 too, and 13 work (recorded 2026-12-23, two runs). An `$expand` of the same lookup works.

The data request of an entity list answers 500 with the text of Dataverse, `Number of link entity: 16 exceed limit 15.
isReport=False.`, and the page still shows its grid (recorded 2026-12-23, two runs).

A Parent permission counts the same when its parent permission grants no Read, only Write (recorded 2026-12-23, two runs).

An authored join counts too: 15 Parent permissions and one authored join give the same `fetchXml` and Liquid errors, while
an `$expand` of that lookup works. The answers do not tell the cause. Mirage reports it to the developer, once for each read
that fails, as the finding `PERMISSION_LINK_BUDGET_EXCEEDED` with the table, the number of joins, the limit that was passed
(`setting` and `limit`) and the permissions that add the same join (`repeatedJoins`). To need fewer joins, replace
permissions through the same lookup by one permission that covers them, or read the table with an OData list. When the
joins and filter links of the query itself already pass a limit, the finding says so instead: remove joins from the query.

An authored join to the parent table also holds the filters of that table's permissions, and they count with the joins. With 13
Parent permissions one such join works (14 joins and 13 filter links) and two fail; with 14 permissions one fails (recorded
2026-12-24, two runs). With 2 permissions one and two such joins work, and each row shows its joined parent. The `any` links that a
query writes itself count in the same way: beside 5 permissions 22 work and 23 fail in Liquid (both recorded 2026-12-24, two
runs). In the address of `/_api/<set>?fetchXml=` such a long query fails earlier on the hosted site: an address of 6,050
characters answered 404 with an empty body, one of 3,710 was served (two runs). So does Mirage: see
[long portal Web API addresses](#long-portal-web-api-addresses).

Every portal read gives this finding: Liquid `fetchxml`, `entities`, the relation of a record, `entityview`, forms, lists,
subgrids, lookup dialogs, downloads and the Web API.

The other reads fail like this (recorded 2026-12-24, two runs, with 16 Parent permissions through one lookup). "The text of
Dataverse" is `Number of link entity: 16 exceed limit 15. isReport=False.`

| Read                                         | What the visitor sees                                                                                                                                                                                            |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One-to-many relation of a Liquid record      | The page is 200. `{% assign %}` with the relation or a loop over it prints `Liquid error: ` and the text of Dataverse once. The assigned variable stays empty, and the record itself reads normally              |
| `entityview`, alone or inside `entitylist`   | The page is 200. `records.size`, `total_records`, `total_pages` and a loop over `records` each print `Liquid error: Exception has been thrown by the target of an invocation.` `entityview.error` prints nothing |
| Basic form in Edit mode, ID from the address | The whole page is the error page of the portal with status 500 and an error ID, for every row                                                                                                                    |
| Subgrid                                      | The form is shown. The data request answers 500 `{"InternalServerError":500,"Message":"<the text of Dataverse>"}`, and the grid shows the text in its red box                                                    |
| Lookup dialog                                | The dialog opens. Its data request gives the same answer, and the text is in the same red box                                                                                                                    |

With 15 such permissions the relation, the `entityview` and the form work, and the form of a row that no path allows says "You
don't have the appropriate permissions." (recorded 2026-12-24, two runs). A subgrid has a join of its own to the parent row, so it
works with 14 and fails with 15. A lookup dialog has no such join and works with 15 (both recorded 2026-12-24, two runs).

These cases over the limit were not recorded:

- Multistep forms, Read-only forms and a form in a dialog answer the error page, as a basic form in Edit mode does.
- The dialog that associates rows, and a download, answer as a subgrid does.
- The members `pages`, `first_page`, `last_page` and `next_page` of an `entityview` print the error as `total_pages` does. Its
  members that need no rows, such as `columns`, keep their values.
- A relation prints its error also for a record without related rows. A many-to-many relation has a join of its own in Mirage,
  so it fails with 15 permissions.
- A calendar and a chart answer with Mirage's own error.

A scoped read (every grant that applies is something other than Global) returns each row once. Subgrids, Liquid and the
portal Web API `fetchXml` option send `distinct="true"`, whatever the query says, so overlapping permission paths add no
duplicate rows. The row count, the page count and `MoreRecords` follow. A query that says `distinct="false"` reports
`PERMISSION_QUERY_DISTINCT_FORCED`. Aggregates get the attribute too, but still count every
joined row and one row per combination of permission paths: a row that two of the visitor's teams reach counts twice in `count`,
`countcolumn`, `sum`, `avg` and each group, although the list shows it once. Only `countcolumn` with `distinct="true"`
counts it once. `$count=true` of a portal OData read counts each row once. A Web API read under a Global
grant keeps the authored value, and omission there means false, so an authored join can return the root row once per
joined row.

| Case                                                                                   | Basis                         |
| -------------------------------------------------------------------------------------- | ----------------------------- |
| Parent scope through a many-to-many relationship, with a contact scope above it        | Recorded 2026-12-22, two runs |
| The same with an Account or a Global scope above it, Read, signed in, lists and counts | Recorded 2026-12-24, two runs |
| Authored `distinct="false"`, aggregates and Global grants, in Liquid and Web API       | Recorded 2026-10-16           |
| `count`, `page`, `distinct` and `ne` in `q.xml` of a query without an aggregate        | Recorded 2026-12-22, two runs |
| `count`, `page` and `distinct` in `q.xml` of an aggregate Liquid query                 | Recorded 2026-12-22, two runs |
| A join under Global, Contact and Parent permissions, with and without `distinct`       | Recorded 2026-12-22, two runs |
| The Parent permission of a joined table or of the root table in `q.xml`                | Recorded 2026-12-22           |
| The Contact permission of a table joined to its child table in `q.xml`                 | Recorded 2026-12-22, two runs |
| The same Contact permission in any other join                                          | Recorded 2026-12-23, two runs |
| A join from a Global table to a table with a Contact permission                        | Recorded 2026-12-22, two runs |
| A join from a Global table to a table with a Parent permission under a Contact one     | Recorded 2026-12-22, two runs |
| A join to a table with an Account permission, or a Parent one under it                 | Recorded 2026-12-23, two runs |
| A join to a table with a Contact and an Account permission                             | Recorded 2026-12-23, two runs |
| A join through a many-to-many relationship to a table with a Contact permission        | Recorded 2026-12-23, two runs |
| A lookup join to contacts with a Self permission, signed in, on each data model        | Recorded 2027-01-01, two runs |
| A join to a table with a Self permission in another position, or a Parent one under it | Inferred: the same filter     |
| A lookup join to contacts with a Self permission, without a sign-in                    | No filter: 2027-01-01, 2 runs |
| A join to a table with several permissions, one of them Global                         | Recorded 2026-12-23, two runs |
| A join to a table with a Custom Access permission                                      | Inferred: the same filter     |
| A join to a table without a permission, or without Read on it                          | Recorded 2026-12-23, two runs |
| A join by a visitor whose permission of the joined table reaches no row                | Recorded 2026-12-23, two runs |
| A joined column of a list, for a table with a Contact permission                       | Recorded 2026-12-23, two runs |
| The other joins of lists, all joins of subgrids and `entityview`                       | Recorded 2026-12-23, two runs |
| Search, sort by a joined column and pages of a list with a join                        | Recorded 2026-12-23, two runs |
| Joined tables of a many-to-many associate dialog, a list's Excel download and calendar | Recorded 2026-12-24, two runs |
| The names in the lookup controls of a form, and its quick view form                    | Recorded 2026-12-23, two runs |
| Link types and lambdas, as described above                                             | Recorded 2026-12-23, two runs |
| `any` and `all` inside `or`, `not`, another lambda and `$expand`                       | Recorded 2026-12-24, two runs |
| Column names of joins without an alias                                                 | Recorded 2026-12-23, two runs |
| An aggregate ordered by a column, over a table that the visitor may not read           | Recorded 2026-12-23, two runs |
| An aggregate over rows that two many-to-many permission paths reach                    | Recorded 2026-12-22, two runs |
| Contact, account and self scopes without a parent                                      | Inferred: no join adds a row  |
| Two Parent permissions that add the same join, in Liquid and the Web API               | Recorded 2026-12-23, two runs |
| Four Parent permissions, two of them with the same join or the same path, in each read | Recorded 2026-12-24, two runs |
| The query of an OData list with `$filter` under four Parent permissions                | Recorded 2026-12-24, two runs |
| 23 and 24 Parent permissions of one step beside two many-to-many ones, in each read    | Recorded 2026-12-24, two runs |
| 6 Parent permissions of two steps and a lookup in `$expand`                            | Recorded 2026-12-24, two runs |
| A lookup in `$expand` of a list, 26 and 27 paths of one step on the expanded table     | Recorded 2026-12-24, two runs |
| The `@odata.nextLink` of an expanded list, as given and without its `$filter`          | Recorded 2026-12-24, two runs |
| 27 and 28 paths of one step in a many-to-many `$expand` by ID, 28 in one of a lookup   | Recorded 2026-12-24, two runs |
| 9 and 10 paths of two steps in a one-to-many `$expand` by ID, and on the row's table   | Recorded 2026-12-24, two runs |
| 27 and 28 paths of one step to a table that points at its children, or on one table    | Recorded 2026-12-24, two runs |
| 7, 8, 13 and 14 many-to-many paths of one table, in each read                          | Recorded 2026-12-24, two runs |
| Several `$expand`s and an `$expand` inside another one: limits, answers and queries    | Recorded 2026-12-24, two runs |
| 15 and 16 Parent permissions through one lookup, in every read above                   | Recorded 2026-12-23, two runs |
| Two Parent permissions through a relationship with many parents, rows and counts       | Recorded 2026-12-23, two runs |
| 16 Parent permissions through 16 lookups                                               | Recorded 2026-12-23, two runs |
| 27 and 28 Parent permissions in an OData list, 15 on a joined table                    | Recorded 2026-12-23, two runs |
| 13 and 14 Parent permissions beside one and two own joins to the parent table          | Recorded 2026-12-24, two runs |
| 2 Parent permissions beside own joins, 5 beside 22 and 23 own `any` links in Liquid    | Recorded 2026-12-24, two runs |
| 13 and 14 Parent permissions on a joined table, one web role per path                  | Recorded 2026-12-23, two runs |
| 7 to 10 Parent permissions of two steps, and a list of them with a lookup in `$expand` | Recorded 2026-12-23, two runs |
| 26 to 28 Parent permissions on the children of a one-to-many `$expand`                 | Recorded 2026-12-23, two runs |
| 25 and 26 Parent permissions on the table of a many-to-many `$expand`, list and by ID  | Recorded 2026-12-23, two runs |
| Permissions of the listed table beside those of a one-to-many `$expand`                | Recorded 2026-12-23, two runs |
| A lookup in the `$expand` of one row, 27 paths of one step or 7 of two                 | Recorded 2026-12-23, two runs |
| Other counts of permission paths with `$expand`                                        | Inferred: the same limit      |
| Two Parent permissions whose paths begin with the same join                            | Recorded 2026-12-23, two runs |
| Two Parent permissions over one many-to-many relationship, rows and counts             | Recorded 2026-12-23, two runs |

The replay suites hold these recordings as case sets (`mirage/test/parity/cases/`):

- `portal-dataverse-query/upstream-distinct`: a scoped read through a many-to-many parent permission that reaches one row on
  two paths, in a subgrid, in Liquid (with `q.xml`) and in the portal Web API, as OData and as `fetchXml` with
  `distinct="false"` and `"true"`. Each read answers the row once.
- `portal-dataverse-query/upstream-null-operators`: `q.xml` under a Global permission, with `count`, `page` and `ne` for an
  authored `neq`, and without `distinct`.

The recordings of 2026-10-16 are no case set. The observation tests in `permission-query-diagnostics.test.mjs`,
`permission-query-multiplicity.test.mjs` and `permission-cardinality.test.mjs` (`mirage/test/`) hold their results.

A synchronous plug-in step on the read receives the query with the permission joins. For a subgrid that is a
`FetchExpression` with the page, the view's columns and then `statecode` and `statuscode`. A portal OData read arrives
as a `FetchExpression` too: `distinct="false"`, with the permission joins as `link-type="any"` inside the filter.

A one-to-many subgrid restricts to its parent row through a `link-entity` to the parent table, before the permission joins
(recorded 2026-12-22, two runs). Its alias is `generated_alias_<table>_0`; its filter compares the parent's key. The link
counts as one of the joins a query may have. It asks for no permission on the parent table, and the rows are those whose
lookup holds the parent.

These subgrids keep a condition on the lookup: one whose listed or parent table is a virtual table, an elastic table or the
SharePoint document table, and one that reads a live site. The query of a many-to-many subgrid was not recorded.

A distinct query returns the primary key only when it selects it explicitly; select it when the caller needs
the identity. Unqualified compiler callers retain explicit DISTINCT. For distinct nonaggregate queries, compiler-owned
principal paths can be pruned during local evaluation to avoid Cartesian intermediate rows; the recorded XML and
Dataverse join budget stay unchanged. Observer changes to principal predicates or additional conditions on generated
ancestors disable that optimization. Structural link changes require a separate mutation adapter and fail explicitly.

The local evaluator applies necessary root-only expressions along AND paths before expanding authored and permission
joins. Each OR group retains its alternatives, and alias-dependent filters evaluate against joined rows. The
intermediate row limit applies to the remaining join work. The paths of several permissions do not multiply it: a list
needs one row of each path and counts its own rows once, whatever the number of permissions. An aggregate counts each
combination of the joined rows, as recorded, but computes the number instead of joining them.

The portal Web API validates enabled fields, column permissions and authored linked-table access before executing
FetchXML. Generated permission links inspect relationship rows without exposing their columns. Default execution retains
authored-table row checks. An inactive exported parent permission opens the table of its child
permission ([inactive parents](#inactive-parents)).

#### When a Liquid query runs

A `fetchxml` tag only writes the query. It runs once, when the page first reads `q.results`: on every recorded site an error of
Dataverse stands there, and not at the tag. In Mirage a query whose results no page reads never runs, so it gives no finding and
calls no plug-in step. A page cannot show whether a hosted site runs such a query, so that is not recorded.

| Fault                                                                                            | What the page prints                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The text is no valid XML, or `count` or `top` is no number                                       | The tag prints the error. `q.results` and `q.xml` are empty (recorded in two runs)                                                                                                     |
| Dataverse refuses the query, for example an `attribute` order in an aggregate, or too many joins | The tag prints nothing. Each use of `q.results` prints `Liquid error: Exception has been thrown by the target of an invocation.` `q.xml` has the whole query (recorded on three sites) |
| No table permission lets the visitor read the table                                              | No error: `q.results.entities` is empty                                                                                                                                                |

The page does not tell the cause. Mirage reports it to the developer as the finding `liquid-fetchxml-error`: the reason in
`message`, its code in `reason` and `innerCode`, the `table`, the `variable` of the tag, and the `template`, `file` and `line`
where the tag stands, when they are known. A tag of a shared template is one entry for all pages. `render-sweep` and
`portal-matrix` print the reason beside the page. A query over a limit of joins and filter links has another finding
instead: `PERMISSION_LINK_BUDGET_EXCEEDED` when [table permissions add the links](#joins-that-permissions-add),
`PortalQueryAdmissionFailure` when it passes the limit [by itself](#join-budgets).

A page connected to a live site also runs its query when it reads the results. There `q.xml` is the query as you wrote it, and
`q.permission_granted` runs the query, because only the site knows the answer.

No recorded site prints anything else, so there is no setting for it.

### Parent permissions without Read

A Parent permission directly below a Contact permission reads its child rows whatever that permission allows: Write only,
Create only or no right at all. The Contact permission must be active and apply to the visitor's web role. Its scope still
filters the child rows. To hide the child rows, change the child permission or the scope, not Read on the parent permission.

The same holds directly below a Global or an Account permission that has every right except Read (recorded 2026-12-24, two
runs). Below the Global one the visitor reads each child row that has a parent, below the Account one the child rows of the
visitor's account. A parent permission without any web role closes the child table: 403 `90040120` in the portal Web API, and
no rows with a `total_record_count` of 0 in Liquid (recorded for a Global one).

Two more cases do without Read, when the parent permission has every other right (recorded 2026-12-24 and 2026-12-25, two
runs each, standard authorization, a signed-in visitor, lookups):

- **A chain of three permissions** from a Contact one, with Read missing on the first, the middle one or both. The visitor
  reads, changes, deletes and creates the rows at its end.
- **Writes of a child row** below a Contact permission or in that chain: update, delete, create under an own parent, moving
  the row with its lookup or a `$ref`, and emptying the lookup. The same holds for notes.

The scope of the first permission still decides which rows these are. A table whose permission lacks Read stays closed itself.

These are the answers without Read on a Contact permission above (recorded 2026-12-22, two runs, standard authorization, a
signed-in visitor, the child table with a lookup to the parent table):

| Read                                                                                           | Answer                                          |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Child table: portal OData, `fetchXml`, Liquid `fetchxml` and `entities`                        | The child rows in the parent permission's scope |
| One child row outside that scope, by id                                                        | 403 `90040120` naming the child table           |
| Parent table in the portal Web API: as a list, by id, as `fetchXml`, in `$expand` or in a join | 403 `90040120` naming the parent table          |
| Liquid `fetchxml` on the child table with a join to the parent table                           | The child rows with the columns of their parent |
| Liquid `fetchxml` and `entities` on the parent table                                           | No rows and no error                            |

These cases were not recorded. Mirage asks for Read on the parent permission in each of them, and shows no child row
without it. The hosted site may show the rows, so do not rely on a missing Read to hide them:

- A parent permission with the Self scope, and a Global or Account one that lacks more rights than Read.
- A parent permission in a chain, or for a write of a child row, that lacks more rights than Read; a chain that starts at a
  Global, Account or Self permission, or has more than three permissions; a write below a Global or an Account one. The
  writes through the [collection of the parent row](#parent-scope-create) have their own recorded rules.
- A many-to-many relationship between two tables of the chain, or a chain or a write over a lookup to the same table.
- A visitor who is not signed in.

A site with enhanced authorization has [rules of its own](#rows-below-a-parent-permission-under-enhanced-authorization).

Also not recorded: the Liquid join returns only parent rows in the scope of the parent permission, and only when the visitor
has no Read on the parent table through another permission. With such a permission, that one decides.

### Web roles from the parent permission

A table permission can name a parent permission and still have another scope than Parent. Without a web role of its own it
applies to the web roles of the parent permission, and keeps its own scope and its own rights. Recorded on 2026-12-31 for a
Global permission with Read, Create and Append To below a Global one that has the web role (two runs, enhanced data model,
standard authorization, a signed-in visitor), with and without the name of a relationship:

- Liquid, portal Web API lists, `?fetchXml=` and entity lists show every row of the child table, also one without a parent.
  The query has no join and no `distinct`, as for any Global permission.
- A `POST` creates the row. One that also sets the lookup to the parent table answers 403 `90040106`, because the parent
  permission gives only Read: the child permission opens nothing on the parent table.
- A visitor without that web role reads nothing (403 `90040120`) and creates nothing (403 `90040103`).
- With the Parent scope the child shows only the rows with a parent. Liquid then sends `distinct="true"` and a `not-null`
  condition on the lookup to the parent table, without a join: that is the query for one lookup below a Global permission.
  In a joined table (`link-entity`) Liquid links the parent table with `link-type="any"` and a `not-null` condition on its key
  (recorded 2027-01-01 for contacts of accounts, two runs on each data model).

Mirage follows the chain of parent permissions up to the first one with a web role, for every scope and in both data models;
only the Global and the Parent scope below one Global permission, with standard authorization, are recorded.
Enhanced authorization, longer
chains and the Contact, Account, Self and Custom Access scopes are not, so check there that the hosted site also shows what
Mirage opens. A permission with a web role of its own keeps it. When no
permission of the chain has a web role, or the parent permission is inactive or missing, the permission stays closed with
`PERMISSION_ROOT_ROLE_MISSING`, which names the parent permissions that were followed. `/_sim/` shows the web roles as
inherited and names the parent permission.

#### A saved scope drops the parent link

On a site with the standard data model, a write of a table permission can empty its parent permission and its relationship. It
answers 204 and gives no warning. A permission without a web role of its own then gives nothing. Recorded on 2027-01-01 on one
site, the creates and the first update twice, the other updates once:

| Write of the table permission                                                                | Parent permission and relationship |
| -------------------------------------------------------------------------------------------- | ---------------------------------- |
| Create with the scope Parent                                                                 | Kept                               |
| Create with the scope Global or Contact                                                      | Emptied                            |
| Update that sends the parent and the relationship without the scope, also on a Global one    | Kept                               |
| Update of the name or a right only, and deactivating and activating                          | Kept                               |
| Update that sends the scope Global, also when it was Global before or the parent is sent too | Emptied                            |

Mirage does the same when its Dataverse API writes a row of `adx_entitypermission`. The scopes Account and Self, an update to
Contact and an import were not recorded, and Mirage keeps the link there. The enhanced data model keeps it (recorded).

The finding `PERMISSION_ROLES_FROM_PARENT_LINK` (info) of `mirage inspect` and `mirage preflight` names the permissions of a
standard data model source that have another scope than Parent and take their web roles from a parent permission. Add the web roles to such a permission
itself, so that its access does not depend on the link.

### Columns and joins the Web API does not enable

A `link-entity` to a table that is not enabled for the Web API is accepted at any depth while the query uses none of its
columns. Such a link only connects two tables. A selected column of that table, or a condition on one, answers 403
`90040101` "Attribute `<column>` in table `<table>` is not enabled for Web Api."; a column missing from the fields setting
of an enabled table answers the same text. Table permissions still apply to the table in the middle. An order, an
aggregate, a grouping and `<all-attributes/>` ("Attribute All Columns in table …") are refused the same way. An `exists` link
and a count over the enabled table are accepted. The key and the join column of a table that is not enabled serve only
the join: as a selected, ordered, aggregated or filtered column they answer the same 403. So does a condition that names the
link with `entityname`, also a `null` test on an outer link (all recorded).

An outer link directly under the enabled root table may join on two text columns when the root column is in the fields
setting; an unlisted root column answers the same 403. The link may hold one inner link by a relationship. That inner link
drops the root rows without a match, also when its own table is not enabled, and returns its listed columns (all recorded).
So a visitor can test whether a value is stored in the table that is not enabled: do not rely on the enabled setting to hide
its values.

For a signed-in contact with Global Read on every table of the query, more joins on two text columns were recorded
(2026-12-24, two runs). The query uses no column of the table that is not enabled, and has one such join:

| Join on two text columns                                                                                                                                          | Answer                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `inner`, `exists`, `in`, `matchfirstrowusingcrossapply` or `outer`, directly under the root or below one inner link by a relationship                             | 200; all but `outer` give the rows of an inner join, with duplicates |
| `any` in a filter, in the same two places                                                                                                                         | 200                                                                  |
| `not any`, `all`, `not all` in a filter                                                                                                                           | 400 `9004010D`, `cdscode` `0x8004111c`                               |
| `inner`, `exists`, `in`, `matchfirstrowusingcrossapply` or `outer` in a filter                                                                                    | 500 `9004010A`                                                       |
| `outer` that holds two inner links, an inner link in an inner link, or an inner link with a filter or an order on its listed columns                              | 200                                                                  |
| `outer` that holds one `outer`, `exists`, `in` or `matchfirstrowusingcrossapply` link to an enabled table, or one `any` link to it in a filter                    | 200                                                                  |
| `count` over an `inner`, `exists` or `outer` join, or over an `outer` one with one inner link; `countcolumn` and a grouping by a root column over an `outer` join | 200; `exists` counts as an inner join                                |

Mirage refuses every other join on a column no relationship uses with the same 403, because it was not recorded. Examples are
a permission with another scope, a visitor who is not signed in, two such joins, a filter or an order on a second table that is
not enabled, a grouping by a joined column, and a condition or an order that names a link of the join. Liquid `fetchxml` does not
read the enabled and fields settings.

A column that the query uses only in an `<order>` of its root table is part of the answer, in every row that has a value
(recorded 2026-12-22, two runs). That includes a query with `top`, because [the portal drops `top`](#top-and-order-in-portal-fetchxml).
A `distinct` query and an order inside a `link-entity` add no column, and an aggregate query that orders by `attribute` fails.
Mirage lists the column in `@odata.context` when the first row has it. This follows a direct Dataverse read; for the portal it
was not recorded.

Two access rules have no recording: Power Pages column permissions, and a column hidden by column security from a visitor under
[enhanced authorization](#enhanced-authorization). The second one follows the rule recorded for Dataverse callers. Check both
on your site before you rely on them.

Mirage checks a Power Pages column permission in the portal Web API only. For a lookup it checks a request that names the
lookup of the row itself. It does not check it when the link is written from the parent (`parent(id)/children/$ref`, a new
child inside a new parent), nor in forms and subgrid actions. This is not recorded either.

### Join budgets

Backend retrieval and FetchXmlToQueryExpression controls distinguish two budgets: 15 ordinary joins and 27 ordinary
joins plus existential filter links. A filter's `any`, `not any`, `all` or `not all` root does not consume an ordinary
join; its ordinary descendants do. Every node remains in the query and combined count. Thus some 17-node trees succeed
while a sixteenth ordinary join or twenty-eighth combined node fails with CDS `0x8004430d`. The platform settings
`QueryLinkEntityLimit` and the simulator experiment `FetchLinkAndFilterLimit` configure those separate limits
([configuration experiments](configuration-experiments.md)). Raising the first does not raise the second: with
`QueryLinkEntityLimit: 50` alone a query still stops at 27 joins and filter links together. Only the defaults, 15 and 27, are
recorded; the combined number of an organization with a raised join limit is not. The default error text is the documented generic message
"Number of link entities in query exceeded maximum limit."; `observed.fetchLinkBudgetError: "reported-counts"` selects
the backend's count-specific text (`Number of link entity: 16 exceed limit 15. isReport=False.`). Its counts stop at the first
link over the limit. The joins outside every filter come first, so 20 joins and 20 filter links give the same text (recorded
2026-12-23, two runs). The filter links and the joins inside them follow in the order of the query: 14 `any` links with one
join each stop at `Number of link entity: 14, Number of link filter: 14 exceed limit 27.` (measured twice in one session). The
`details` of the error have the full counts. The setting applies on every path that
checks the budget: portal Web API queries (including an authored query that exceeds the budget on its own, which is
refused before permission expansion), Liquid `fetchxml` and plug-in query conversion.

The portal Web API answers a `fetchXml` query that passes a limit by itself, with more than 15 joins or more than 27
joins and filter links of its own, with the generic 500 `9004010A` ("An unexpected error occurred while processing the
request", no `innererror`) in either mode. The finding of the failed request names the limit as the reason. A query that
only the joins and filters of the permissions push over a limit keeps the 400 `9004010D` with the selected text in
`innererror`. Both are recorded 2026-12-24 in two runs, with 14 Parent permissions, and the 500 also on a table that a
Global permission opens. Liquid `{% fetchxml %}` makes no difference between the two, rows and aggregates alike: the tag
prints nothing, and each use of `q.results` prints `Liquid error: Exception has been thrown by the target of an
invocation.` (an `if` prints it once and takes neither branch, a `for` prints it once and makes no pass), while `q.xml`
still has the query. Recorded 2026-12-24 in two runs, on a table that a Global permission opens: 15 joins, 27 `any`
filters, or 10 joins with 17 such filters answer, and one more fails; beside 14 one-step Parent permissions a query without
own links answers and each of those six fails ([default query shape](#default-query-shape)). For a query over a limit by itself, the
finding `PortalQueryAdmissionFailure` names the reason.

`paqvilo mirage query-inventory (--site <id> | --portal <dir>) [--deployment-profile <name>] [--bare] [--json]` counts the literal `{% fetchxml %}` blocks in exported web
templates (root tables, the most link-entities and the deepest nesting per block, and the unresolved or dynamic blocks
it cannot count) so you can see how close authored queries are to these budgets before permission joins are added.

### Observed query settings

Each setting below is set under the site's [`observed`](../../docs/configuration.md#observed-platform-behaviour) block;
the configuration is refused with a value outside the listed ones. Without a setting Mirage takes its first value,
unless the row says what it does then; a setting with a single value is off. On how many sites each was recorded, and what
to check before you set it, is in [the table of every setting](../../docs/configuration.md#which-settings-does-your-project-need).

| Setting                                    | Values                                                                                    | Local effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Evidence to collect                                                                                                                                                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tablePermissionQueryPipeline`             | `row-filtered`, `native-classic`                                                          | The captured lane admission contract ([native-classic profile](#native-classic-profile)): Web API reads check authored linked-table grants (403 `90040120` for an unreadable one) and expanded budgets before plug-ins; Liquid executes its compiled root query against backend relationship rows, authored joins included, and a denied root returns an empty result and normalized authored XML without a Dataverse invocation.                                                                                                                                                                                                                                                                                                                                                              | The site's classic authorization behaviour, including joined columns its Liquid query exposes.                                                                                                                                                             |
| `webApiFetchJoinFields`                    | `listed`, `structural`                                                                    | Default `structural`: portal Web API FetchXML link-entity `from`/`to` keys need no `Webapi/<table>/fields` listing (the native-classic lane always admits them). Projected, filtered and ordered columns are still checked. `listed` checks the keys as columns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | A native query joining through an unlisted lookup answering 200 while selecting or filtering that lookup answers 403 `90040101`.                                                                                                                           |
| `parentScopeUnboundCreate`                 | `parent-required`, `global-chain`                                                         | A portal create (Web API or form) whose row leaves a Parent-scope grant's lookup empty. By default the grant admits it in the recorded cases; `global-chain` admits it at any level below a Global root and not under an Account, Contact or Self root, and `parent-required` never admits it ([Parent-scope create](#parent-scope-create)).                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The answer of a native create of an unbound child row where the only Create grants are Parent-scope children of an active permission.                                                                                                                      |
| `contactScopeUnboundCreate`                | `admit`                                                                                   | A portal create whose row leaves a Contact-scope grant's contact lookup empty. By default the grant admits the recorded create only ([Contact-scope create](#contact-scope-create)); for a signed-in visitor `admit` admits every such create (Web API or form). The scope still limits later reads and writes of the row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | A native create answering 204 for a row with no contact bound where the only Create grant is Contact-scope, while a later Update or Delete of that row is refused.                                                                                         |
| `webApiManyToManyParentChain`              | `unexpected-error`                                                                        | A portal Web API OData collection read of a table with a read grant whose Parent-scope chain passes a many-to-many relationship answers 400 `9004010D` "Common Data Service error occurred." with cdscode `0x80040216`; FetchXML reads of the table still answer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | A native OData list, count or `$apply` of such a table answering 400 `9004010D` / `0x80040216` while the FetchXML read of the same table answers 200.                                                                                                      |
| `webApiPagingCursor`                       | `keyset`                                                                                  | A portal Web API `@odata.nextLink` resumes after the previous page's last row and its order values: a write between pages normally preserves its position. For order values too long for the cursor, it uses the row ID alone and falls back to the offset if that row disappears. It is read under the `$select`, `$filter`, `$orderby` and `$top` it is sent with and pages by its own `odata.maxpagesize` (5000 without one); it stays bound to the path (another table's token answers 400 `0x80041103`) and the persona. The default cursor and expanded child links bind the full request and data revision.                                                                                                                                                                             | A native next page after a create answering the rows after the first page's last row, or a `$skiptoken` reused with another `$select` answering 200.                                                                                                       |
| `webApiGlobalPaging`                       | `maxpagesize`                                                                             | A Global portal Web API read with neither `$filter` nor `$top` is paged by `Prefer: odata.maxpagesize`, with the whole `@odata.count` on every page. By default the preference is ignored for such a read, as a code component host's Global read answered every row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | A native unfiltered Global read with `odata.maxpagesize` answering a page and an `@odata.nextLink`.                                                                                                                                                        |
| `webApiUpdatePermissionQuery`              | `native-classic`                                                                          | A portal Web API Update builds its complete source-derived Update permission query before checking the addressed row. Above the Dataverse join budget it answers 500 `9004010A` before any record hook or write, also for a foreign row that would otherwise answer 403 `90040102`; an admitted query uses the ordinary row permissions. The compiler counts the actual Update grant paths; it does not select outcomes by table name. Independent of the read profile; no effect on SDK writes, Create or Delete.                                                                                                                                                                                                                                                                             | That the 500 comes from permission admission and not from a business plug-in.                                                                                                                                                                              |
| `webApiFetchXmlLinkTypes`                  | `portal-classic`, `dataverse`                                                             | Portal Web API FetchXML turns authored `exists`, `in` and `matchfirstrowusingcrossapply` links into ordinary inner-join results (one row per joined row) and rejects `not any`, `all` and `not all` filter links with 400 `9004010D`, inner `0x8004111c` "Invalid link type in a FetchXML filter." The conversion runs before permission expansion; never rewrites compiler-generated permission subqueries, Liquid or SDK queries. With `dataverse` the documented Dataverse link semantics apply.                                                                                                                                                                                                                                                                                            | Queries on the site whose duplicate rows show the difference.                                                                                                                                                                                              |
| `liquidFetchXmlLinkTypes`                  | `portal-classic`, `dataverse`                                                             | The same implicit-inner fallback for those three authored Liquid link types, keeping their projections and link-budget cost. Authored filter links using `not any`, `all` or `not all` also lose `link-type`; they stay visible in the rewritten XML and fail during backend execution, after PreOperation, unlike the Web API's earlier rejection. Deferred XML preview uses the same authoring conversion, DISTINCT rule and alias allocation as execution. Compiler-owned permission subqueries and SDK/backend reads are unchanged.                                                                                                                                                                                                                                                        | As above, through Liquid.                                                                                                                                                                                                                                  |
| `webApiFetchXmlTransport`                  | `{encoding: "double-rfc3986", maxHeaderXmlBytes, maxUrlXmlBytes, maxConstructedXmlBytes}` | Applies only with `tablePermissionQueryPipeline: "native-classic"`. Measures the double-escaped size of the complete permission-expanded portal Web API FetchXML: above `maxConstructedXmlBytes` the generic 500 `9004010A`; above `maxUrlXmlBytes` CDS 414; above `maxHeaderXmlBytes` CDS 400; the 414 and 400 carry the HTTP.sys error page as inner message. Precedes backend admission and observers and never removes links. Liquid and SDK reads keep their own execution contracts.                                                                                                                                                                                                                                                                                                     | Each limit measured on the site just below and just above its boundary: effective byte budgets after the deployment's fixed backend URI/header overhead, ordered integers from 1 to 4,000,000. No token or header values or per-table outcomes are inputs. |
| `fetchLinkBudgetError`                     | `documented`, `reported-counts`                                                           | The budget error text ([join budgets](#join-budgets)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The backend's error text.                                                                                                                                                                                                                                  |
| `fetchPreOperationSerialization`           | `{ <logical table>: "compact" }`, at most 100 tables                                      | Stage 10 (PreValidation) observers receive the initial expanded bytes; later stages receive compact XML. In the native Liquid profile `xml` keeps the exposed Liquid query and `executedXml` names the backend query. Nothing is inferred for other tables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Captures showing the serialization change between PreValidation and PreOperation; neither field substitutes for a plug-in capture.                                                                                                                         |
| `portalFetchIdentityOperators`             | `application-user`                                                                        | Portal `eq-userid`, `ne-userid`, `eq-businessid` and `ne-businessid` compare with the principal portal queries run as: the site's application user (observed `portalApplicationUserId`, else the local one once it exists; before that, no user and the root business unit). Without it `eq-businessid` and `ne-businessid` are refused locally, after the Web API column checks. The team and user-hierarchy operators stay refused.                                                                                                                                                                                                                                                                                                                                                          | Native queries over rows owned by another user in the application user's business unit.                                                                                                                                                                    |
| `portalQueryTimeZone`                      | an IANA zone name, or `runtime`                                                           | Portal queries (Liquid and the portal Web API) evaluate conditions on UserLocal date and time columns in this zone, with its daylight-saving rules: `on`, `today`, `last-x-days` and the other calendar operators, and zone-less datetime literals. A form reads a posted time without `Z` in the time zone of its own visitor. DateOnly and TimeZoneIndependent columns, and direct Dataverse queries, keep `settings.timeZoneOffsetMinutes`. `runtime` is the zone this local runtime is configured for. The hosted portal evaluated in the visitor browser's zone, but where it takes the zone from is not identified (overriding its time-zone cookies changed nothing), so name the zone the site was observed in. Recorded as the `portal-dataverse-query/hosted-f1-dates` replay cases. | Native date conditions over rows near midnight in the visitor's zone, in summer and in winter.                                                                                                                                                             |
| `liquidFetchRights`                        | `read-only`, `native-classic`                                                             | The `right` of a `fetchxml` tag ([Liquid rights](#liquid-rights)). Without the setting Mirage does what every recorded site does. `read-only` ignores the right. `native-classic` applies it in every case, also where nothing is recorded, and requires `tablePermissionQueryPipeline: "native-classic"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | For `read-only`: `right:'write'` returns rows that the visitor can read but not write. For `native-classic`: the rows of the case that you need, such as `right:'delete'`.                                                                                 |
| `sharePointIntegration`                    | `storage`, `off`                                                                          | `off`: the SharePoint integration is off although a `sharepointDocuments` storage route exists: `sharepointdocument` reads with a regarding condition answer 400 `0x80071017` ([SharePoint](sharepoint.md)). `storage` (default) turns it on with the route.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The environment's SharePoint integration setting (admin center), which no export carries.                                                                                                                                                                  |
| `tablePermissionGrantOrder`                | `{ normalizedGraphHash, tables: { <logical table>: [[permissionGuid], ...] } }`           | Orders permission alternatives the export does not order ([grant order](#grant-order)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | An order captured for the current permission graph; an order captured with all roles is not guaranteed to hold for every subset of roles.                                                                                                                  |
| `tablePermissionOrphans`                   | `closed`, `unrestricted`                                                                  | What a child permission does whose parent permission is inactive. By default its rights reach the recorded rows, also for writes and deletes, and every case that is not recorded stays closed. `closed` keeps the table closed; `unrestricted` also opens cases that are not recorded ([inactive parents](#inactive-parents)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                | For `closed`, why the project wants the table closed. For `unrestricted`, the site's inactive-parent case.                                                                                                                                                 |
| `tablePermissionParentWithoutRelationship` | `unfiltered-collections`                                                                  | Replays a captured defect: an exported Parent-scope permission that names an enabled parent permission but no relationship filters no rows. Collection reads (lists, `$expand` from the parent) read every row of the table; a keyed read, an update (a lookup bind included) or a delete through it fails with 500 `9004010A`. By default such a permission is disabled and grants nothing.                                                                                                                                                                                                                                                                                                                                                                                                   | The site's Parent-scope permission without a relationship: a list returning rows outside any parent while the keyed read of the same rows answers 500. It reproduces a platform defect; do not use it as a permission design.                              |
| `odataPermissionQueryPipeline`             | `modeled`, `native-classic`                                                               | The captured compact FetchExpression for scalar portal OData reads ([OData permission queries](#odata-permission-queries)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Captured OData backend queries.                                                                                                                                                                                                                            |
| `odataPermissionGrantOrder`                | Same shape as `tablePermissionGrantOrder`                                                 | Orders the OData profile's permission alternatives, separately from the Liquid ordering.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | As for `tablePermissionGrantOrder`.                                                                                                                                                                                                                        |
| `odataSameTableParentAnchor`               | `shared-root`                                                                             | The captured same-table Parent anchor of the OData profile.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Captured OData backend queries.                                                                                                                                                                                                                            |
| `odataGlobalGrantParentPaths`              | `unbound`, `nested-lookup-error`                                                          | `nested-lookup-error`: under a Global Read permission the visitor's [Parent paths of four or more lookups](#long-parent-paths-in-a-web-api-list) still answer 501 `0x8006088a`; by default a Global grant reads unfiltered. Without a Global grant the setting has no effect.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | A native collection read answering 501 `0x8006088a` for a visitor holding a Global read grant and a Parent path of four or more lookups.                                                                                                                   |

Literal FetchXML `ne` (`neq`) also matches stored nulls for declared integer, Boolean and choice columns. Read-only
portal Web API FetchXML probes returned the same permitted null row for each of these types and for memo text. A
`null` filter matched the same row, and a `not-null` filter excluded it. Direct Dataverse FetchXML queries also
returned nulls for decimal, floating-point and money columns. Mirage applies this numeric rule to its generic
`number` field type. A sparse mapping can identify a primary name or a many-to-one lookup without a separate
field declaration. Portal OData retains its own null comparison behavior.

`not-like`, `not-begin-with`, `not-end-with` and `not-in` match a row without a value as `ne` does. This was recorded for a
text column in Liquid `fetchxml`, the portal Web API, the Dataverse Web API and plug-in queries (`FetchExpression` and
`QueryExpression`). Add a `not-null` condition to leave these rows out. `DoesNotContain` in a `QueryExpression` fails with
`0x80041120`.

In a `$filter` of the Dataverse and the portal Web API, what `startswith`, `endswith` or `contains` is compared with is
ignored, as recorded: `startswith(name,'A') eq false` answers the rows that do start with `A`. Write
`not startswith(name,'A')` for the others; it includes the rows without a value. Mirage reads the `$filter` of List rows
in a cloud flow, of server logic and of the `activitypointer` view in the same way.

The filter rows of a Dataverse flow trigger follow other rules, recorded on 2026-12-23 and 2026-12-24 for text columns:

- `eq false` and `ne true` count: `startswith(x_name,'A') eq false` starts the flow for the rows that do not start with `A`,
  as `not startswith(x_name,'A')` does.
- Letter case matters, also for `eq`: `x_name eq 'ALPHA'` does not take `Alpha`.
- A row without the value meets neither a text function nor its negation. `x_name eq null` and `x_name ne 'Alpha'` take it.
- For a modified row they read the row after the change.

A FetchXML query that is not well-formed XML fails in every lane. Examples are a `<` in an attribute value (write `&lt;`), a
quote that ends the value early, and an `&` that starts no entity:

| Lane                           | Answer                                                                     |
| ------------------------------ | -------------------------------------------------------------------------- |
| Liquid                         | `Liquid error:` with the text of the XML reader, its line and its position |
| Portal Web API                 | 500 `9004010A`                                                             |
| Dataverse Web API and plug-ins | 400 `0x80040201` "Invalid XML."                                            |

All three texts were recorded in every lane.

#### Recorded behaviour without a setting

No recorded site shows a second behaviour here, so Mirage always answers like this.

| What Mirage does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Recorded                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A literal FetchXML `ne` (`neq`) on a declared text column, a declared lookup or a lookup's name column also matches a row whose column is null, nulled explicitly or never set, in Liquid, the portal Web API and SDK queries; a portal Web API `$filter` comparing a text column with a text literal by `ne` matches the same rows. A null from a computed column or from Dataverse field security does not match, and stored empty text keeps the ordinary FetchXML comparison. Other operators, column comparisons and SQL keep their null semantics.                                                                                                                                                                | Dataverse Web API FetchXML queries and portal Web API FetchXML and `$filter` queries returning the rows with a null column for a text, lookup and lookup-name inequality. |
| An `all` link with no own filter fails with the witnessed backend `0x80044150` execution failure (the portal Web API answers its generic 500, and the finding names the link). Filtered quantifiers keep their documented semantics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | The witnessed backend failure.                                                                                                                                            |
| The portal object model re-serialises authored FetchXML on Liquid `{% fetchxml %}` and the Web API `fetchXml` parameter before Dataverse sees it: `rowaggregate` is removed from its attribute (the attribute and its alias stay) and `datasource` is removed (`bin` reads the ordinary rows). A valid `top` is removed too. Runs before the Web API column checks and permission compilation; malformed `top` still fails validation. Direct Dataverse FetchXML keeps its own refusals. The `top` removal and the link-type fallbacks are recorded as the `portal-dataverse-query/hosted-f1-fetchxml` replay cases; `rowaggregate` and `datasource` (whose recorded rows differed between runs) are observation tests. | Native Liquid and Web API queries with `rowaggregate` and `datasource`, showing the returned rows.                                                                        |
| A `$ref` of a single-valued navigation named otherwise than its lookup column (one target's navigation of a polymorphic lookup, `<customer>_contact`) is enabled for Web API writes only when `Webapi/<table>/fields` names the navigation itself. A property of a request body, `<navigation>@odata.bind` included, needs its own name in the list too.                                                                                                                                                                                                                                                                                                                                                                | A native `<navigation>/$ref` write answering 403 `90040101` "Attribute <navigation> in table <table> is not enabled for Web Api." while the lookup column is listed.      |
| A `$ref` write naming a navigation in another case than its relationship declares, and not listed in that case, answers 403 `90040101` "Attribute <name> in table <table> is not enabled for Web Api.", also while the lookup is listed; the declared name (`x_Owner` with `x_owner` listed) stays enabled. A property of a request body is compared with the list exactly too.                                                                                                                                                                                                                                                                                                                                         | A wrong-case `$ref` answering 403 `90040101` while its lookup is listed.                                                                                                  |
| Every portal Web API `$apply` of `groupby` or `aggregate` steps, after an optional `filter`, answers one empty object per matching row under the select-less context URL, as a filter followed by an aggregation does on every site. The warning `WEBAPI_APPLY_VALUES_DROPPED` says so and names the aggregate FetchXML query that sends the values. A `filter` then a `groupby` by columns of related tables only answers the groups instead, without an aggregate value.                                                                                                                                                                                                                                              | A native `$apply=groupby((<column>))` or `$apply=aggregate($count as n)` answering `[{}, {}, …]`, one per row.                                                            |
| The portal Web API reads [month-first dates](#observed-portal-culture-parsed-dates) in a write of an instant column.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | One site, 170 cases                                                                                                                                                       |
| `/$count` of a table with a column list answers 400 `9004010D`, `0x80060888`: the portal applies the list to the scalar route. Use the query option `$count=true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Two sites                                                                                                                                                                 |
| A portal Web API FetchXML `<all-attributes/>`, or a query without any attribute, on a table with a column list answers 403 `90040101` "Attribute All Columns in table <table> is not enabled for Web Api." A list that comes from a view (`UseFieldsFromView`) is refused the same way, which is not recorded.                                                                                                                                                                                                                                                                                                                                                                                                          | At least two sites                                                                                                                                                        |
| A portal Web API FetchXML `<attribute>` of the queried table naming a virtual display column (`<lookup>name`, `statecodename`) needs no listing, returns no value and is not named in the context URL, whether or not `Webapi/<table>/fields` lists the name. A condition or an order on it is still checked. Not recorded: with an `alias`, a name must be listed; in a `link-entity` a lookup's must, a choice's not.                                                                                                                                                                                                                                                                                                 | Two sites                                                                                                                                                                 |
| A refusal reads "You don’t have permission to update contact table." or "… delete contact table.", and "You don’t have permission to create records for contact table." (typographic apostrophe).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | At least two sites                                                                                                                                                        |
| [The modal route without a form](forms-lists-parity.md) answers 200 with an empty document, signed in, and signed out without a query.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Signed out on one site, signed in on more                                                                                                                                 |
| The modal route accepts any text as its website segment and answers 404 without one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Two sites                                                                                                                                                                 |
| An entity write through the portal Web API ignores `Prefer: return=representation`, `If-Match` and `If-None-Match`: a stale update is written. The warning `WEBAPI_WRITE_HEADER_IGNORED` names the header. Direct Dataverse requests are unaffected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Three sites                                                                                                                                                               |
| The download of a file column through the portal Web API sends no ETag and no Accept-Ranges, treats `bytes=-N` as `bytes=0-N` and sends `cache-control: no-cache`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Three sites                                                                                                                                                               |

#### Native-classic profile

In the `tablePermissionQueryPipeline: "native-classic"` profile, Web API reads check authored table grants and expanded
query budgets before invoking plug-ins. Liquid encounters execution budgets after PreOperation, so its failed read can
still have recorded incoming queries. The profile reproduces the selected site's classic authorization behaviour,
including joined columns that its Liquid query exposes.

Authored linked tables in Web API queries receive their own existential permission paths: the first relationship uses
`link-type="any"`, later relationships use inner joins, and the terminal principal condition is applied inside the
linked table's filter. Paths are compiled from the selected source grants. Only metadata-verified structural N:N
intersections bypass independent table admission; an authored `intersect="true"` flag alone grants no access.
Microsoft's [FetchXML filter
documentation](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/fetchxml/filter-rows) defines the
existential operator.

In native-classic authored Liquid, a structural N:N traversal reuses the verified endpoint link's backend context.
The endpoint's authored filters and projections still apply, as do the compiled permissions on the root and the filter
that scoped permissions write into the endpoint's link ([default query shape](#default-query-shape)). An intersect
without an explicit endpoint uses the usual endpoint row checks.

The profile compiles scoped Liquid and Web API FetchXML with `distinct="true"`, including when the author supplied
`false`. This removes repeated projected tuples from overlapping permission paths; selected linked columns remain part
of the tuple. Aggregate input rows still include permission-join multiplicity: a root collection and `count` need not
have the same cardinality. Permission paths and their link-budget cost remain intact. A Global root grant retains
authored DISTINCT, with omission meaning false for Web API and Liquid tag queries. SDK/backend reads retain their separate authored
query contract. The default profile does the same ([default query shape](#default-query-shape)), so native-classic is not
needed for that; it changes additional authorization and admission behaviour.

The profile reserves explicitly aliased authored occurrences of each table when allocating generated permission aliases,
including an authored link with a different alias. An unaliased authored link does not advance that permission-alias
counter.

Backend subquery joins validate unsupported projections/orders with `0x80041121`. Cross-apply selects a qualifying
candidate after evaluating its unprojected descendants.

#### Liquid rights

A `fetchxml` tag can name a right: `{% fetchxml q right:'write' %}`. It needs the colon; the portal ignores `right="write"`.
Two sites were recorded with two runs each: a signed-in contact, a query of one table without a join, and permissions with
Contact scope for Read, for Read and Write, and for Create alone. Mirage does the same without a setting:

| Right                              | Rows                                                                                                            | `permission_granted` |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------- |
| None, `read` or an unknown word    | The rows that the visitor may read                                                                              | `true`               |
| `write`                            | Only the rows that a permission with Write reaches                                                              | `true`               |
| `create`, no permission for it     | None                                                                                                            | `false`              |
| `create`, with a permission for it | **Every row of the table**, also rows that the visitor may not read: no permission and no `distinct` is applied | `true`               |

**Do not use `right:'create'` to show rows.** Mirage reports such a page with the warning
`LIQUID_FETCH_CREATE_OPENS_TABLE`. The names are not case-sensitive.

Not recorded: `delete`, `append` and `appendto`, any other scope, a right together with a join, Create together with another
right in one permission, Create for a visitor without a permission for Read, Create in an aggregate query, a permission for
Write without Read, a visitor who is not signed in, and enhanced authorization.
There Mirage returns the rows that the visitor may read and reports `LIQUID_FETCH_RIGHT_UNRECORDED`.

`liquidFetchRights: "read-only"` is for a site that ignores the right. `liquidFetchRights: "native-classic"` applies every
right in every case, also where nothing is recorded; only Create opens no table to a visitor who is not signed in. It
requires `tablePermissionQueryPipeline: "native-classic"`; without it the runtime does not start and `mirage preflight` exits
2 with the same configuration error
(`observed.liquidFetchRights native-classic requires tablePermissionQueryPipeline native-classic; set both or neither`).
Delete, Append and AppendTo then use their own grants; `append_to` is no valid name and uses Read. A denied right gives an
empty collection without a backend invocation. Web API and SDK reads have no right and keep their own operations.

#### Grant order

`tablePermissionGrantOrder` records an otherwise unexported ordering of permission alternatives. Each group contains
source grants with the same qualified ordering position. Both root grants and permission alternatives inside authored
linked tables follow their table's groups; their full paths and principal predicates still come from source permissions.
`normalizedGraphHash` is a SHA256 over the complete normalized permission graph, including names, activation, roles,
operations and relationships: `permissionOrderGraphFingerprint(permissions)` from
`paqvilo/mirage/lib/permission-query.mjs` computes it from the runtime's permissions (`GET /_sim/api/permissions`). A
changed graph, a selected grant missing from the mapping, or a table with several scoped grants and no Global grant that
the mapping does not list fails with `PermissionGrantOrderUnqualified` (501; the portal Web API answers 501
`NotImplemented`) rather than silently using stale ordering.

#### Inactive parents

Switching a parent permission off does not close its child permissions, it can open them: delete the child permission or
remove its web role. The conditions of the chain end at the inactive permission.

Recorded on 2026-12-23 for a chain of an Account permission and two Parent permissions below it, with Liquid, `fetchXml`,
portal OData lists and reads by id:

| Chain                                                                         | What the visitor reads                                                                                                                                                |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every permission is active                                                    | Only the rows of the visitor's own chain. A permission without a web role of its own works through its parent                                                         |
| The direct parent is inactive, the child has its own web role                 | **All rows**, also those of other accounts and rows with an empty parent lookup                                                                                       |
| The direct parent is inactive, the child has no web role of its own           | Nothing: 403 `90040120`, and no rows in Liquid. A permission below that child, also with a web role of its own, reads nothing either, not even the visitor's own rows |
| The parent of the parent is inactive, the two permissions below it are active | All rows whose parent lookup is filled, also those of other accounts. A row with an empty lookup is refused                                                           |

Mirage does the same by default. Two runs with different rows agree on the last three lines. `$count`, aggregates and joins
were recorded for the second line only. The inactive permission of the recordings has the Account scope, or it has the Parent
scope directly below an active Account permission. Below an inactive permission with the Global scope the second line is
recorded for its direct child, with and without a sign-in, through Liquid and `/_api`: lists, reads by id, `PATCH`,
`DELETE` and `POST`. Mirage opens only these. Below any other inactive permission nothing is recorded, with one
exception, and [Mirage keeps the table closed](#not-recorded-below-an-inactive-permission).

Over a many-to-many relationship the second line is recorded too (2026-12-24, two runs): directly below an inactive Account
permission, for a child permission that gives only Read and a visitor who is signed in, `/_api` and Liquid show every row,
also one without a link, and the query has no join and no `distinct`. Mirage opens only that.

Read, write and delete reach the same rows: a visitor who may change or delete the child table can do so with the rows of
other accounts. This was recorded on 2026-12-24, in two runs that agree. The portal checks a write with the filter of a read
plus the id. Creates and associations differ:

- A new row without a parent is always admitted ([Parent-scope create](#parent-scope-create)).
- The right on the parent row comes only from an active permission on the parent table. Any active one serves, for the rows
  that it reaches: with a second Global permission that gives only Append, every association is open. Without one,
  nothing grants the right directly below the inactive permission, so every request that sets or removes the parent lookup
  answers 403 `90040106`. One level further down, the permission on the parent table is active and covers all of its rows,
  so a row can be moved to any of them. A row with an empty lookup is still refused with 403 `90040102`.

A permission in the middle of the chain without a web role of its own matters only when its own parent is inactive. With an
active parent the visitor still reads the own rows of the lowest table. This also holds with `childPermissionRoles:
intersect`, which only narrows a permission that has web roles of its own.

- Directly below the inactive permission the query has no `distinct`, no join and no condition: `fetchXml` and Liquid send
  `<filter type="and"><filter type="or" hint="union" /></filter>`, and an OData list sends no filter.
- One level further down, `fetchXml` and Liquid send `distinct="true"` and a `not-null` condition on the parent lookup in the
  same filter, without a join. A read by id checks the row with the same filter. An OData list sends only
  `<filter type="and"><condition attribute="x_step" operator="not-null" /></filter>` with `distinct="false"`.

The rows are better proven than the queries. One level further down, two runs saw the query of Liquid and of the OData list,
and one run that of `fetchXml`. Directly below the inactive permission, one run of this chain saw the OData list query.

A permission directly below the inactive one shows every row only when the visitor holds no other permission with Read on the
table. It adds no condition to the filter, and an empty filter means every row. Beside another permission only the rows of
that one are left, and the query is the one that the other permission gives alone. This was recorded on 2026-12-24, in two
runs, for a second permission with the Contact scope and one with a Parent scope, with Liquid, `fetchXml`, an OData list and
reads by id.

The portal makes this filter for each right, only from the permissions that give that right. So a second permission closes
only the rights that it gives itself (recorded 2026-12-24, two runs, with a second permission of the Contact scope):

| Second permission | Rows that the visitor reads    | Rows that the visitor changes  | Rows that the visitor deletes |
| ----------------- | ------------------------------ | ------------------------------ | ----------------------------- |
| Read              | Those of the second permission | **All rows**                   | **All rows**                  |
| Read and Write    | Those of the second permission | Those of the second permission | **All rows**                  |

**Warning:** a second permission with Read hides rows, but it does not protect them against `PATCH` and `DELETE` through
`/_api`. A read of a hidden row answers 403 `90040120`, while a `PATCH` or `DELETE` of the same row answers 204. To protect the
rows, switch the permission below the inactive one off, or take its Write and Delete rights away. The finding below names each
such second permission of the export.

One level further down, the permission has a condition of its own, the filled lookup, and both permissions count for a read.
Mirage applies the same rule to Append and Append To, which is not recorded. A second permission with Create is not recorded
either; each of the two then admits new rows.

**Warning:** when the permission directly below the inactive one has the web role for anonymous users, it gives its rights to
everyone. This is recorded for an inactive Parent permission below an active Account one and for an inactive Global one,
through `/_api` and Liquid. Below the inactive Parent permission it is also recorded through a list, a subgrid, basic
forms and the Delete and Deactivate of a list and a subgrid (2026-12-24, two runs), for a visitor with no other permission
on the table. Mirage opens those only in that case, and only for the table of that list or form: a list of another table
that joins it, or a lookup of another table's form, stays closed.
Visitors who are not signed in can then read, **change and delete every row** of the table and create new ones, as
far as the permission has these rights. A second permission with Read hides the rows from them, but does not protect the rows.
Switch the permission off, or remove that web role from it. The finding below names these rights
([visitors who are not signed in](#visitors-who-are-not-signed-in)).

A permission directly below the inactive one adds nothing to the
[limit of joins and filter links](#joins-that-permissions-add). The other permissions of the table count as usual.

To close the tables, switch the permissions below off too, or switch the parent permission on. `mirage inspect` lists each
such permission with its file, and the running portal shows the same finding:

| Finding                                   | Meaning                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `PERMISSION_OBSERVED_ORPHAN_UNRESTRICTED` | A permission above is inactive, and the table is open. The text says whether for all rows or for those with a filled parent lookup   |
| `PERMISSION_PARENT_MISSING`               | The direct parent permission is inactive or missing, and the child is closed, or open for an insert form only. The text says why     |
| `PERMISSION_PARENT_DISABLED`              | The parent permission is closed itself, or an inactive permission is further up. The text says whether the live site opens the table |

`observed.tablePermissionOrphans` changes this:

- Without it, the rights of the child permission reach the rows above. This is the recorded behaviour.
- `closed` keeps the tables closed in Mirage. The live site still opens them, and the finding says so. Write in a
  YAML comment why the project wants the tables closed.
- `unrestricted` also opens most of the cases below that are not recorded, for every visitor, and the finding says so. Use it
  only when you have seen on your own site that they are open. A many-to-many relationship or a lookup on the parent table
  opens only further down in the chain.

##### Not recorded below an inactive permission

These cases are not recorded. Mirage keeps them closed by default, for reads and writes, and the finding says so:

- The inactive permission has the Global scope, in every other case than the one above: lists, forms, and two levels below.
- The inactive permission has the Contact, Self or Custom Access scope, or it has the Parent scope and the permission
  above it is inactive too or has another scope than Account. One exception is recorded (2026-12-24, two runs): directly
  below an inactive **Contact** permission, an insert form creates a row for a visitor who is signed in when the parent lookup
  stays empty. Mirage opens only that form.
- A chain of more than three permissions.
- A permission further down that has no web role of its own, below an active parent with a role.
- A visitor who is not signed in, in every other case than the ones of the warning above: directly below an inactive Account
  permission, two levels below an inactive permission, and, directly below an inactive Parent one, through a list or a form
  beside a second permission on the table, a multistep form, a download, a calendar, a lookup or associate dialog and
  Activate.
- The relationship to the parent table is many-to-many, in every other case than the one above: a child permission that gives
  more than Read, another scope of the inactive permission, lists, forms, a visitor who is not signed in, and two levels
  below. Or its lookup is on the parent table. Directly below the inactive permission the other rights, the other scopes and
  the lookup on the parent table stay closed with `unrestricted` too.
- The permission does not give Read.
- The site uses enhanced authorization.

In these cases Mirage applies the recorded rule, but no recording confirms it:

- A visitor who is signed in and uses a list, an edit form or their services: `/_api`, Liquid and an insert form are recorded.
- A visitor who is not signed in and reads through a join, `$expand` or `entities` in Liquid.
- A visitor who also holds another permission on the same table, one level further down. Mirage shows all rows that one of
  them opens.

Only an inactive parent permission in the portal export counts. A parent permission that the export lacks, a relationship
that no selected Solution defines and a cycle keep the child permission closed. So does a parent permission that you delete
in `/_sim/`. The local copies of the exported permissions follow the same rule as the export, and a child permission that you
switch off in `/_sim/` stays off.

#### Visitors who are not signed in

For table permissions, a visitor who is not signed in is a visitor with the empty id. A Contact, Account or Self permission
with the web role for anonymous users, or a Parent permission below one, still counts for a read, and its condition matches
nothing (recorded 2026-12-24, two runs). A `fetchxml` join to contacts under a Self permission is the exception: it gets no condition.

The answers by permission:

| Permissions with the role                                                            | List, `fetchXml` and Liquid           | Read by id      |
| ------------------------------------------------------------------------------------ | ------------------------------------- | --------------- |
| None                                                                                 | 403 `90040120`, and no rows in Liquid | 403 `90040120`  |
| Contact, Account, Self, or Parent below one of them                                  | 200 without rows                      | 403 `90040120`  |
| Only one directly below an [inactive Parent or Global permission](#inactive-parents) | **All rows**                          | 200 for any row |
| That one and a Contact permission                                                    | 200 without rows                      | 403 `90040120`  |

The query compares with `00000000-0000-0000-0000-000000000000`, in an OData list with the same id in braces. A row with an empty
lookup does not match. Below a Self permission, an OData list compares the lookup itself and joins no contact, also
for a signed-in visitor (recorded 2026-12-24, two runs, one level below a Self permission). A `fetchXml` query joins the contact.

A permission directly below an inactive Parent or Global one also gives such a visitor its Create, Write and Delete rights,
on every row (recorded 2026-12-24 through `/_api`, two runs for each line below both):

| Permissions with the role                                  | `PATCH`                                     | `DELETE`                                    | `POST` without a parent |
| ---------------------------------------------------------- | ------------------------------------------- | ------------------------------------------- | ----------------------- |
| The one below the inactive permission                      | 204 for **every row**                       | 204 for **every row**                       | 204, row created        |
| That one and a Contact permission with Read                | 204 for **every row**, also the hidden ones | 204 for **every row**, also the hidden ones | 204, row created        |
| That one and a Contact permission with Read and Write      | 403 `90040102` for every row                | 204 for **every row**, also the hidden ones | 204, row created        |
| That one and a Contact permission with Read, Write, Delete | 403 `90040102` for every row                | 403 `90040104` for every row                | 204, row created        |

Each right has its own filter, made only from the permissions that give that right. The Contact permission matches no row for
this visitor, so it closes the rights that it gives itself and no other one.

As for every visitor, a write without the anti-forgery token answers 401 `90040107` and changes nothing. The Delete and
Deactivate services and forms are not recorded for this visitor, and Mirage refuses them.

Below an active Account permission (one and two levels) and one level below an active Self permission, a Parent permission
gives such a visitor the create of a row **without** a parent (recorded 2026-12-24 through `/_api`, two runs, with all six
rights on every permission of the chain): 204, and the row exists with an empty lookup. A `POST` that names a parent answers
403 `90040106`. The visitor reaches no row afterwards, the new one included: 403 `90040120` for a read by ID, `90040102` for a
`PATCH` and `90040104` for a `DELETE`.

To close such a table to these visitors, switch the permission off or remove the web role for anonymous users from it.
`observed.tablePermissionOrphans: closed` closes it in Mirage only.

These cases are not recorded:

- A row that really holds the empty id: Mirage keeps it closed.
- [The other cases below an inactive permission](#not-recorded-below-an-inactive-permission): Mirage keeps them closed.
- `PUT` below an inactive permission, and a second permission there with the Account or Self scope or with Create: Mirage
  applies the rule above.
- Changes through a Contact, Account, Self or Parent permission of an active chain, except those named below: Mirage refuses
  them.
- `$expand`, and joins except a Liquid join with a `Contact` or `Account` permission
  ([recorded](#reads-that-no-table-permission-checks), no row): Mirage shows no row of a table that only Contact, Account or
  Self permissions, or Parent ones below them, cover.

#### Contact-scope create

A visitor creates a row and leaves its contact column empty, and their only permission with Create on the table has Contact
scope. Such a create needs Create only. These cases are recorded under standard authorization, in two runs each:

| Visitor       | Rights of the permission                              | Request          | Row without a contact | Row bound to the visitor's contact |
| ------------- | ----------------------------------------------------- | ---------------- | --------------------- | ---------------------------------- |
| signed in     | all six (two sites)                                   | Web API          | 204                   | 204                                |
| signed in     | Create, Read, Write, Append, Append To                | Web API          | 204                   | 204                                |
| signed in     | Create, Read, Write, Append, Append To                | basic form, page | saved                 | not recorded                       |
| signed in     | Create, or Create and Read, or Create, Read and Write | Web API          | 204                   | 403 `90040106`, no row             |
| not signed in | all six, in Contact or in Account scope               | Web API          | 204                   | 403 `90040106`, no row             |

The signed-in visitors held Self scope with Read, Append and Append To on contact. A row bound to another contact answers 403
`90040106`.

The visitor cannot reach the row afterwards: a `GET` by ID answers 403 `90040120`, a `PATCH` 403 `90040102`, a `DELETE` 403
`90040104`, and a list leaves it out. The portal compares an empty lookup with the contact, or with an empty ID when the
visitor is not signed in.

This is the default. The warning `WEBAPI_CREATED_ROW_HIDDEN`, once for each table, says that the visitor cannot see the new
row and names the column. Bind it to the contact of the visitor; the permission needs Append and Append To for that.

Every other case is not recorded, and Mirage refuses it: another set of rights, a signed-in visitor with Account scope, a
row that also names a row of another lookup (except with all six rights and a sign-in), a basic form with other rights or in
a create dialog, a multistep form, and enhanced authorization. The hosted site may accept it. The finding
`TABLE_PERMISSION_DENIED` of that refusal says which part is not recorded, names the column to bind and, for a signed-in
visitor with Contact scope, the setting `observed.contactScopeUnboundCreate: admit`.

With Self scope on contact, Mirage refuses a `POST` to `/_api/contacts` of a visitor who is not signed in with 403 `90040103`.
One hosted site was seen to answer 400 `9004010D` for the ID of an existing contact. That may come from the business logic of
its own environment.

#### Parent-scope create

A Parent-scope grant admits a portal create (Web API or form) whose new row names no parent. The scope then limits later
reads and writes, so the visitor may not be able to read the new row back. This was recorded for a signed-in visitor
(2026-12-24, two runs each):

- One and two levels below an Account or a Self permission, and below an inactive permission of a [recorded chain](#inactive-parents).
- One level below a Contact or a Global permission.

For a visitor who is not signed in it was recorded through `/_api` directly below an inactive Parent permission, one and two
levels below an Account permission and one level below a Self one, the last three with all six rights on
[every permission of the chain](#visitors-who-are-not-signed-in). Mirage refuses the create where it is not recorded: in a
longer chain, in a form or below another permission for a visitor who is not signed in, under a Custom Access root and with
enhanced authorization. The row must name a parent there. A permission that `observed.tablePermissionOrphans: unrestricted`
opens admits the create in every chain below an inactive permission and for every visitor.

An insert form follows the same rule (recorded 2026-12-24, two runs, with a Contact, an Account, a Self and a Global root and
below an inactive permission): a save with an empty parent lookup creates the row, and a save that names a parent out of
reach (not recorded in a form under a Self root), or any parent below an inactive permission,
[brings the form back](forms-lists-parity.md#submission).
Two levels below a permission no form was recorded; Mirage treats it as the Web API there.
`parentScopeUnboundCreate` (an [observed query setting](#observed-query-settings)) changes this: `parent-required` always
asks for a parent. `global-chain` admits such a row at any level below a Global root, for every visitor, and not under an
Account, Contact or Self root.

A row that names a parent needs that parent through the chain. For a parent out of reach the portal refuses the
association, 403 `90040106`, not the create.

An update is checked against the row before the change. The association rights then guard the new parent row. So a visitor
may empty the lookup of an own row with `DELETE <navigation>/$ref` or a `PATCH` with `{"<lookup>": null}`, and can no
longer reach that row. A `PATCH` with `"<navigation>@odata.bind": null` answers 500 `9004010A` and changes nothing.

An association needs a right on each side: **Append** on the table that the lookup names, and **Append To** on the table that
holds the lookup. The other way round it answers 403 `90040106`. Append may come from any active permission on the
referenced table, for the rows that this permission reaches. A row that the visitor may not write answers 403 `90040102` to
a `PATCH` and to a `PUT` of its `$ref`, and 403 `90040106` to a `DELETE` of its `$ref` and as the target of another row's
lookup (recorded 2026-12-24, two runs). A move between two parents with different rights is not recorded.

A `PUT` of a lookup's `$ref` is not checked against the row that it names. It answers 204 and moves an own row to a parent
out of reach, where a `PATCH` with `"<navigation>@odata.bind"` answers 403 `90040106` (recorded 2026-12-24, two runs, for a
signed-in visitor and a Parent permission directly below a Contact one). It was recorded with these two sets of rights:

| On the parent (Contact scope) | On the child (Parent scope) |
| ----------------------------- | --------------------------- |
| every right                   | every right                 |
| Read, Append                  | Read, Write, Append To      |

Without Append on the parent the `PUT` answers 403 `90040106`.

- The visitor must reach the row itself with that Parent permission. The visitor can no longer reach it afterwards.
- The finding `WEBAPI_REFERENCE_TARGET_UNCHECKED` (warning) reports such a move, once for each lookup. A table permission on
  the parent table does not keep these rows away from its other rows: check which web roles have Write and Append To on the
  child table.
- A `POST` of the same `$ref` checks the named row. Everything else is not recorded, and Mirage checks the named row there:
  other sets of rights, another scope of the parent and a visitor who is not signed in.
- With [enhanced authorization](#rows-below-a-parent-permission-under-enhanced-authorization) Dataverse refuses such a move.

A `DELETE` of the `$ref` of a lookup or of a one-to-many link asks `Webapi/<table>/fields` for no name, from the parent or
from the child (recorded 2026-12-24, two runs). A `PUT` asks for the lookup in the fields of the child, and a `POST` for the
navigation in the fields of the parent. The `DELETE` of a many-to-many link asks for no name either.
That of a web role membership was not recorded and asks for the navigation.

Writes through the one-to-many collection of a row, with a Parent scope on the child table below a Contact scope (recorded
2026-12-24, two runs):

| Request                                                              | Parent row in reach          | Parent row out of reach                         |
| -------------------------------------------------------------------- | ---------------------------- | ----------------------------------------------- |
| `POST <set>(<id>)/<navigation>` without a lookup                     | 204, the row has this parent | 403 `90040103`, the text names the parent table |
| `DELETE <set>(<id>)/<navigation>(<child id>)/$ref`                   | 204, the lookup is empty     | 403 `90040106`, child table "to" parent table   |
| `DELETE <set>(<id>)/<navigation>/$ref?$id=<encoded or relative row>` | 400 `9004010D`, `0x80060888` | 403 `90040106`, the same text                   |

- The `POST` asks for Write on the parent row first. Its answer has no `entityid` header. Plug-in steps see an Update of the
  parent, then a Create and an Update of the child.
- `$id` works as the absolute address of the row on the portal without percent-encoding, as `$pages.webAPI` sends it (recorded
  on another site). `encodeURIComponent` around it, or `<child set>(<child id>)`, gives the 400. The form with the key of the
  child has no such limit.
- The `DELETE` needs Append To on the parent row and Append on the child row. Without either it answers 403 `90040106`. It asks
  for neither Write on one of the rows nor Read on the parent row (recorded 2026-12-24, two runs).
- The `POST` checks the table permission on the parent, and not the one on the child table. A visitor without Create on the
  child table, or without any permission on it, gets 204 and the row is created (recorded 2026-12-24, two runs). The same
  visitor gets 403 `90040103` for a `POST` to the child's own set. Without any permission on the child table the `DELETE`
  answers 403 `90040106`. Of the rights on the parent row the `POST` needs Write. It asks for none of Read, Append
  and Append To (the same recording). No answer shows anything of the parent row, and a parent that does not exist answers
  404 `9004010D`.
- The finding `WEBAPI_COLLECTION_CREATE_UNCHECKED` (warning) reports such a create, once for each relationship. Check which web
  roles have Write on the parent table.
- All of this was recorded for a signed-in visitor whose permission on the parent table has the Contact scope, under standard
  authorization. For a parent under a Global permission only this was recorded (2026-12-24, two runs), signed in and not
  signed in: with **all rights** on the parent table, the `POST` answers 204 and creates the linked row, without any permission on the
  child table and with a Parent permission there that has every right except Create. The `POST` to the child's own set answers
  403 `90040103` in both states. The `DELETE` answers 403 `90040106` without a permission on the child table and 204 with the
  Parent one. Mirage takes a Parent permission with Create for the same.
- Under an Account permission the `POST` answers 204 too with a Parent permission on the child table, whether Create is
  missing on the parent table, on the child table, on both or on neither, with every other right on both (recorded
  2026-12-24 and 2026-12-25, two runs each, signed in). A `POST` to the child table with the lookup in its body asks for
  Create on the child table: 403 `90040103`. With no Parent permission
  on the child table a 204 was recorded only beside another permission of the visitor on that table, and Mirage asks for
  the rights on both tables there.
- The rest is not recorded: a Self or Parent scope of the parent, fewer rights under a Global or an Account permission, and
  enhanced authorization. There Mirage asks for more: the `POST` needs Read, Write and Append To on the parent and Create, Write and
  Append on the child, and the `DELETE` the same without Create. With enhanced authorization
  [Dataverse refuses the `DELETE`](#rows-below-a-parent-permission-under-enhanced-authorization) also with every right. The
  new row gets its parent after the create, so a Parent permission must also admit [a create without a parent](#parent-scope-create).

#### Long Parent paths in a Web API list

The portal sends a Web API list with a `$filter` that follows the lookups of each Parent permission of the visitor up to its
top permission. Dataverse limits that filter, so the length of the path decides about the list (recorded 2026-12-31, two
runs, standard authorization, on an ordinary table and on notes, signed in and not). Count the lookups from the listed table
up to the top permission, and one more when that is a Contact permission:

| Lookups counted                        | List `/_api/<set>`, also with `$select`, `$filter`, `$orderby` or `$top`                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| up to 2                                | the permitted rows                                                                                            |
| 3 with a Contact permission at the top | the permitted rows; none for a visitor who is not signed in                                                   |
| 3 with a Global permission at the top  | 200 with an empty `value`                                                                                     |
| 4 or more                              | 501 `9004010D`, inner error `0x8006088a`: `$filter clauses with more than 1 nested lookup are not supported.` |

A Global Read permission on the listed table that reaches the visitor lifts the rule: the list then has every row. For notes
the lookup to the row they belong to is the first one. A read by id and `?fetchXml=` do not follow the rule and answer the
permitted rows (`?fetchXml=` over three lookups and more was recorded in one run). With standard authorization Mirage does the same in both pipelines, without a setting. The findings
`PERMISSION_LIST_PATH_TOO_LONG` and `PERMISSION_LIST_PATH_EMPTY` name the table and the permissions. To repair such a list,
shorten the chain, give the visitor a Global Read permission or read the table with `?fetchXml=`.

One signed-in observation on 2026-12-31 also gave 501 for three lookups ending at an active Contact permission
with every right except Read. The Contact lookup still counts toward the limit. This check can refuse a list.
It grants no access to individual rows.

`$expand` does not change the answer of the listed table. Each table in `$expand` follows the rule by its own path, whatever
permission the listed table has (recorded 2027-01-01, two runs on each of two sites, signed in and not, for a lookup and a
one-to-many `$expand`). This holds in a list and also in a read by id, although a read by id of the table itself does not
follow the rule:

| Lookups counted for the table in `$expand` | Answer                                                       |
| ------------------------------------------ | ------------------------------------------------------------ |
| 3 with a Global permission at the top      | 200; the lookup is `null` and the collection is `[]`         |
| 4 or more                                  | 501 as above for the whole request, also where no row is set |

A table in `$expand` without a Read permission still answers 403 `90040120`. In a read by id of a visitor who is not signed in,
the 403 names the table of the row when that one has no Read permission either.

Not recorded, so Mirage does this:

- with enhanced authorization the default pipeline does not follow the rule and lists the permitted rows. Under
  `native-classic` such a site also answers 501;
- a path to an Account or a Self permission does not follow the rule: the list has the permitted rows. Under
  `native-classic` it answers 501 from three lookups on;
- a path over a many-to-many relationship, to child rows or within one table does not count;
- an empty path beside another permission of the visitor on the table gives every permitted row, with the finding;
- an `$expand` inside another one, a many-to-many `$expand` and an `$expand` of a list without rows do not follow the rule:
  the permitted rows are there;
- `/$count`, `$apply` and the rows of a navigation property do not follow the rule.

`odataGlobalGrantParentPaths: "nested-lookup-error"` keeps the 501 under a Global Read permission. One other site answered so,
on notes; the recorded site above did not.

#### OData permission queries

Leave the default `modeled` for ordinary reads of the permitted rows. This choice does not determine which privileges
an enhanced security role holds. A missing Read can refuse a request before the OData query runs.

Supported scalar portal OData reads can pass through a local query-to-FetchXML adapter for observation. The
`odataPermissionQueryPipeline: "native-classic"` profile constructs the bounded captured compact FetchExpression
contract from the authored scalar OData AST and source permissions. It preserves the observed authored boolean writer
order, independently ordered permission alternatives (`odataPermissionGrantOrder`), uppercase braced identity GUIDs and
scoped any/inner joins; a same-table Parent permission of more than one step requires `odataSameTableParentAnchor: "shared-root"`, the captured anchor.
Compiler-owned `anyallalias` annotations carry exact filter-position sidecars; they do not relax authored FetchXML
grammar. Initial default Web API pages execute this query through the actual RetrieveMultiple pipeline.

No recording shows the query of the following lists. The `modeled` pipeline answers them, with the rows that the table
permissions allow, and the finding `ODATA_PERMISSION_QUERY_MODELED` names the table and the reason:

- a table with several permissions, none of them Global, without `odataPermissionGrantOrder`. Several Self permissions need no
  order for a signed-in visitor: the list compares the key once for each of them (recorded 2026-12-24, two runs);
- a Parent path of up to three lookups that ends at a Global permission, except over one many-to-many relationship for a signed-in visitor, or at
  another one than Contact, Account or Self;
- a Parent path with a parent permission on the same table further up, or on the same table itself without
  `odataSameTableParentAnchor` when it has more than one step;
- a Parent path with a parent table that points at its children further up, or with a lookup after a many-to-many
  relationship, also when a lookup stands before that relationship too, which is not recorded;
- a `$filter` with more than comparisons of a column with a value, such as `not (...)` or `Microsoft.Dynamics.CRM.In`.

These reads stay refused under `native-classic`:

- a Parent path of three or more lookups to a Contact, Account or Self permission, or of four or more to a Global one, 501
  `0x8006088a`, and a many-to-many relationship after a lookup, 400
  `0x80040216`: the hosted site refuses them;
- an `odataPermissionGrantOrder` that does not match the permissions or does not list one of them, 501
  `PermissionGrantOrderUnqualified`;
- a list under an Account permission, or under a Parent path that ends at one, for a signed-in visitor without an account,
  which is not recorded, 501 `ODataPermissionQueryUnsupported`;
- any other `$filter`, `$select` or `$orderby` that the profile cannot convert, for example a path over a relationship that
  no source describes, 501 `ODataPermissionQueryUnsupported`.

The error of the last three names the setting. Set `odataPermissionQueryPipeline` to `modeled`, the default, to have every
list answered by the local pipeline.

Cross-table lookup Parent paths preserve the captured nullable guards: two lookups produce three links, including a `not
any` null guard and the terminal nested `any` traversal. Source-derived navigation binding failures precede
RetrieveMultiple admission: an N:N lambda beneath a lookup produces CDS `0x80040216` (400), while excessive generated
scalar lookup depth produces `0x8006088a` (501). Binding visits OR alternatives in their independently qualified writer
order, checking scalar null guards before the collection lambda within each path. Reversing alternatives can change the
first error from 400 to 501. A Global read grant reads unfiltered and binds no other grant; with
`odataGlobalGrantParentPaths: "nested-lookup-error"` its holder's Parent paths are still checked for the 501.
No links are removed to meet the query budget. The profile does not model further
navigation, continuation, permission deduplication that depends on authored links, Custom Access filters, enhanced
authorization or other graph combinations. [Permission access
types](https://learn.microsoft.com/en-us/power-pages/security/table-permissions) and [Web API
capabilities](https://learn.microsoft.com/en-us/power-pages/configure/web-api-overview) depend on the deployed platform
version as well as the exported graph.

## Enhanced authorization

A site record whose `enhancedauthorization` is 3 (Enabled) runs the enhanced authorization model locally ([unify
Power Pages security with
Dataverse](https://learn.microsoft.com/en-us/power-pages/security/unify-pages-security-with-dataverse)); 0, no value, 1
(Migration in progress) and 2 (Migration Failed) run the standard model. A hosted site kept the standard model while its
migration ran and with 2 written directly: it queried as its application user with the standard permission FetchXML and
ignored Custom Access. Each start records `PORTAL_AUTHORIZATION_MODEL` (info) naming the state and the model, and a
denied request's `TABLE_PERMISSION_DENIED` diagnostic names the model. An export whose site record has no such value can
declare the model with [`authorizationModel`](../../docs/configuration.md#declare-the-facts-of-each-site-first).

In the enhanced model every web role maps to a Dataverse security role whose privileges are derived from the role's
table permissions (one privilege per operation and table), and every visitor runs as a mapped Dataverse user: one per
contact and site, one per site for anonymous visitors, with `systemmanagedusertype` 1 and the security roles of the
visitor's web roles. A signed-in visitor also gets a `powerpagesusermapping` row naming its contact, its mapped user
and its parent account. A table permission grants only while the mapped user holds that privilege through the security role
of one of the permission's web roles, so removing the privilege from the role in Dataverse revokes the grant; the
records a grant reaches are those its scope selects. Dataverse column security profiles assigned to the mapped user (or
to the site's anonymous user) apply to every read (Liquid, lists, forms, search, the portal Web API) and to every portal
write, and the Web API column permissions are not evaluated. Every portal write (the Web API, forms, list and subgrid
actions, notes and server logic's Dataverse connector) runs as the mapped user called by the site's application user, so
`createdby`/`modifiedby` name the mapped user. Server logic's `InvokeCustomApi` runs as the mapped user. A table
permission without a web role, its own or [one of its parent permission](#web-roles-from-the-parent-permission), grants
nothing in the enhanced model; a wildcard (`*`) table permission expands to every
mapped table when the roles are derived.

The mapped security roles are platform-managed: they mirror the current web roles (the role of a removed web role is
deleted), and a table-permission change rewrites a role from the permissions. A change made to a mapped role in
Dataverse holds until that rewrite; a rewrite that replaces such a change records `PORTAL_AUTHORIZATION_ROLE_RESYNCED`
once. When mapping a visitor fails (`PORTAL_AUTHORIZATION_SYNC_FAILED`), that visitor is denied everything until a
mapping succeeds. Any other `enhancedauthorization` value runs the standard model, with the label "Unknown (n)" and the
warning `PORTAL_AUTHORIZATION_STATE_UNKNOWN`.

### Recorded Read privileges

The export describes table permissions. It does not prove which privileges and valid record filters the site generated.
After changes have propagated, compare the mapped security role with its source web role. Keep the capture reference
in the project and record just the checked pairs under that site's `observed` settings. Use the **web role** GUID
and Dataverse privilege name, both case insensitive. For example:

```yaml
observed:
  enhancedReadGrants:
    - webRoleId: 11111111-1111-4111-8111-111111111111
      privilege: prvReadx_detail
      state: missing
    - webRoleId: 11111111-1111-4111-8111-111111111111
      privilege: prvReadx_sibling
      state: granted
```

Use `missing` for an absent privilege and `invalid-filter` when the capture confirms there is no usable Read filter.
Either suppresses that role's inferred privilege and its generated filter. This applies to every permission sharing
the privilege, including shared activity privileges. Other roles and operations keep their grants. A `granted` entry
confirms an inferred grant without adding one or changing its scope. Unlisted pairs continue to use inference.
Check `PORTAL_AUTHORIZATION_READ_GRANT_MISMATCH` in diagnostics for differences or a missing source role.

`PERMISSION_REPEATED_WEB_ROLE_LINKS` flags explicit child Read links to roles already inherited from a parent.
Check the generated role and its linked record filters for duplicate paths. A role on the root alone can grant
access through eight levels. Mirage applies no fixed depth cutoff. A signed-in visitor can still read a descendant
through a Contact-rooted chain of distinct tables when the descendant has its own grant and an intermediate Parent permission
has a recorded missing Read. The lookup must still lead to the visitor's own contact.

With no other Read grant, the portal Web API returns 403 (`90040120`) and Liquid FetchXML returns no rows.
An empty result, a query error or the number of parent links alone cannot establish a missing grant. Recheck
observations after permission changes. Standard authorization ignores this list.

A hosted site writes the roles and record filters some minutes after a table permission or web role changes. Until then a
new permission reaches no row, and the filter of a deleted or narrowed permission still admits its former rows. Mirage
applies a change with the next request. To test an application against the delay, set `observed.recordFilterDelaySeconds` (up
to 86400) for the site: the roles keep their former state for that time after the first change, and
`PORTAL_AUTHORIZATION_ROLES_DELAYED` reports it. The time is the [server time](time.md), so `mirage time advance` ends the
delay without waiting. A start applies the current permissions at once.

Every privilege a table permission maps to has depth 16 (record filter) and a `recordfilter` row whose FetchXML
selects the rows it reaches, in the shapes a hosted site generated for one web role per scope:

| Scope         | Record filter                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| Global        | Unfiltered (`<entity name="x" />`)                                                                                    |
| Contact       | The contact the permission's lookup names, joined to the visitor's `powerpagesusermapping` (`systemuser` `eq-userid`) |
| Account       | The account the lookup names, joined to the mapping whose `parentcustomerid` is that account                          |
| Self          | The visitor's own mapping joined to the row                                                                           |
| Parent        | The parent table through the relationship, holding the parent permission's filter (none for a Global parent)          |
| Custom Access | The permission's root filter                                                                                          |

Only the outermost link of a branch is an `any` link; every link inside it is `inner`, at any depth. A many-to-many
relationship, to a parent table or to the contact or account of the scope, goes through its intersect table. Under a Global
parent the link is empty, so a row without a parent row is not reached. A contact or account that points at the row through
its own lookup is not recorded: such a permission reaches no row through Dataverse.

The permissions of one web role on one privilege are the branches of one filter; a Global one makes it unfiltered.
Activity tables, custom activity tables included, share the activity privileges (`prvReadActivity`, ...) and their
filters are rooted at `activitypointer`: a non-Global branch names the activity type, and Global on one activity table
reaches every activity type. Every generated role also reads the visitor's own contact and parent account (16), the user
mappings (16, every row) and, at Global (8), the table metadata and SharePoint privileges the organization defines. A
portal read still reaches the records its scope selects. Dataverse itself evaluates the record filters for the mapped
user (a Canvas app or a workflow run as that user, `RetrieveUserPrivileges` reports `RecordFilter`): a record-filter
grant reaches the rows its filter selects on every table, organization-owned ones included, and a grant whose filter is
missing reaches none. A part of a filter that Mirage cannot evaluate (an unknown operator or link type) never admits a
row, also inside `not any`; another branch of an `or` still can. A role of team privileges only reaches the rows of the
team that its filter admits. Mirage names a generated role after its web role; a hosted site names it
`PowerPages_<hash>`.

A Custom Access permission whose FetchXML joins other tables (`link-entity`) is disabled
(`PERMISSION_CUSTOM_ACCESS_FILTER_UNSUPPORTED`), and `PERMISSION_CUSTOM_ACCESS_HOSTED_JOIN_DROPPED` (warning) states
what the live site grants instead: a hosted site drops the joins and keeps only the root filter, and a permission
filtered only through joins grants every row (observed on a new site and on a partially migrated one). The
refusal is a security decision: Mirage does not reproduce that wider grant. `paqvilo analyze` reports the same
permissions as `PP-PERM-001`.

### Links under enhanced authorization

A link needs Append and Append To on both tables. The portal checks its [pair of rights](#portal-associations)
first, then Write and the listed columns as [for any link](#portal-associations). After that Dataverse checks the other pair for the mapped user:

| Request                                                     | Portal, 403 `90040106`                              | Dataverse as the mapped user, 403 `9004010D`        |
| ----------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------- |
| Set a lookup (create, `PATCH`, `PUT` of its `$ref`), a note | Append To on the written table, Append on the other | Append on the written table, Append To on the other |
| Empty a lookup (`DELETE` of its `$ref`)                     | the same                                            | nothing                                             |
| Add or remove a many-to-many link                           | Append To on the URL's table, Append on the other   | Append on the URL's table, Append To on the other   |

The Dataverse refusal says `Common Data Service error occurred.`; its inner error `0x80040220` names the missing privilege, for
example `prvAppendNote`. Nothing is written. Recorded 2026-12-25 through the Web API of a site with enhanced authorization off
and on, each right taken away alone. Basic forms, subgrids and server logic follow the same rule in Mirage, which is not
recorded. A link through the collection of a one-to-many relationship asks both checks for one and the same pair.

### Rows below a parent permission under enhanced authorization

Read on a parent permission is not needed here either (recorded 2026-12-26, two runs each, through the Web API, a signed-in
visitor, lookups). Its scope still decides which rows the visitor reaches: every request on a row of another contact is
refused and changes nothing.

| Parent permission                                       | Rows below it                                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Contact, Account or Global, every right except Read     | As with Read: list, by id, `fetchXml`, create, update, move, add with the parent's collection `$ref`, delete |
| Contact with Write only, Create only or no right at all | Read, update and delete. A link needs Append and Append To: 403 `90040106` without them                      |
| A chain of three from a Contact one, all but Read       | As with Read, with Read missing on the first, the middle one or both                                         |

Dataverse then checks the mapped user, and refuses these requests with 403 `9004010D`. Nothing is written. Standard
authorization accepts all of them:

| Request                                                                                  | Inner error                                                             |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| List of notes, also as `fetchXml`, without Read on the Contact permission above them     | `0x80040220`, the missing `prvRead` of the parent table                 |
| Create or update of a row whose own table permission lacks Read                          | `0x80040220`, the missing `prvRead` of the table                        |
| Take a row from its parent: `DELETE` of the `$ref`, from either side, or an empty lookup | `0x80048306`, no `ReadAccess`: the visitor could not read it afterwards |
| `PUT` of the lookup's `$ref` that names a parent row of another contact                  | `0x80048306`, no `AppendToAccess` to that row                           |

So a permission with Create only, as many contact forms have it, saves nothing on such a site, also for a visitor who is
not signed in: add Read to it. An insert form shows itself again with the text of Dataverse, "Read Privilege Check For Owner
failed with exception: …". A delete does not need Read. Recorded with a Global and a Parent permission on the table; Mirage
follows the same rule for the other scopes and for updates by a form.

One note by its id is read without Read on the parent permission. The list is read too when the parent permission or a
second permission on notes is Global, and always by a Liquid `fetchxml`.

The read of the row after an update is asked only when the update changes the lookup to the parent row. Activity tables,
custom ones included, are checked with the activity privileges (`prvReadActivity`). The permissive mode of Mirage asks a
mapped user for nothing.

Not recorded, so Mirage asks for Read on the parent permission or refuses: the Self scope, a many-to-many relationship
in the chain, more than three permissions, a `fetchXml` read of another table that joins notes, a Global or Account
permission or one in a chain that lacks more than Read, a list of notes below an Account permission, and rows below a
parent permission for a visitor who is not signed in. When Read is added by hand to the security role that the site
generated, the hosted site also opens the parent table. Mirage keeps it closed: give the table permission Read.

When the only permission of a table was switched off, the hosted site left its privileges in the generated role, and
visitors, signed in or not, kept every right of it. That was measured for up to 12 minutes. Mirage takes it away at once.
Check on the hosted site that it is gone.

## Column security on portal reads

Every portal read answers secured columns the same way: forms and advanced form steps, lists and subgrids, portal
search, Liquid `fetchxml` and `entities`, and the portal Web API, including `$expand` and `fetchXml` reads. Portal reads
mask secured columns with the same column security and masking rules as a Dataverse Web API read by the reading
principal: in the standard authorization model the site's application user, in the enhanced model the visitor's mapped
Dataverse user. A secured column that principal cannot read is empty (FetchXML results omit it), and a readable secured
column with a masking rule shows its masked value, because a portal read never asks for unmasked data; a column security
profile's Read unmasked setting does not change a portal read. Reads made outside a portal request, such as the
Dataverse Web API or server-side store reads, are unchanged. Column security resolves a table's masking rule, profile
grants and metadata by the table's logical name even when the stored mapping does not carry `logicalName`
(project-declared tables), so masking rules apply on every read that goes through it. The columns that describe a
secured file or image column's file (`<column>_name`; `<column>id`, `<column>_url` and `<column>_timestamp`) follow its
column security, and so does the base amount (`<column>_base`) of a secured money column.

A basic form in the standard model saves as the application user too, so an insert form with a secured column can never
save until that user has the create permission of a column security profile, and an edit form refuses a typed secured
value with all other changes (recorded, columns without a masking rule; `FORM_SECURED_COLUMN_REFUSED` names the form and
the column). Multistep forms, lists, subgrids, code components, a profile that grants read only and columns with a
masking rule are not recorded.

A portal read that filters, orders, groups, aggregates or asks distinct rows over a secured column the reading principal
reads masked is refused with the Dataverse error `0x80041155` (filtering on masked attributes). This applies to the portal
Web API (`$filter`, `$orderby`, `$apply`, `$expand` options and `fetchXml`), Liquid `fetchxml`, lists and search, also for
a masked column of a linked table. The portal Web API answers 400 `9004010D` with the Dataverse code in `cdscode`, and in
`innererror` when `Webapi/error/innererror` is on. A `{% fetchxml %}` tag does not fail the page: it prints `Liquid error:
Filtering on masked attributes without the read unmasked column permission is not allowed.` where its results are read. A
column security profile's Read unmasked setting does not lift the refusal, because a portal read never asks for unmasked
data. The Dataverse Web API itself refuses only some conditions
([masked columns](#masked-columns-in-the-dataverse-web-api)).

> **Mirage is stricter than the hosted site here, on purpose.** One hosted site was recorded, in two runs (2026-12-24). The
> application user of that site may read the column unmasked. The site prints the mask too, but it answers a `$filter`, an
> `$orderby`, a FetchXML condition and a FetchXML order on the masked column with 200, and compares and sorts the **stored**
> values. A visitor can therefore find the hidden value with a few conditions. Do not rely on a masking rule to hide a value
> from a portal visitor who can filter by the column: leave the column out of `Webapi/<table>/fields`, and do not put a value
> from the request into a condition on it in Liquid. A site whose application user has no unmasked read was not recorded.

A condition or an order on a secured column that the principal cannot read is not refused: the condition matches no row,
as described below.

In the standard model a visitor without a column security profile reads a secured column: its values are returned, `null`
finds the empty rows, and `ne` and `not-in` include them (recorded 2026-12-22, two runs). Column security profiles protect a
column from visitors only under enhanced authorization.

In the Dataverse Web API's `fetchXml` and in plug-in queries, a FetchXML or `QueryExpression` condition on a hidden column
matches no row, also with `null` and `not-null` and in a comparison of two columns (`valueof`). `$filter` of the Dataverse
Web API does the same, also with `eq null`, `ne` and `not contains`, and `$orderby` ignores the column. Another branch of an
`or` filter can still match (recorded). A visitor under enhanced authorization follows the same rule, in Liquid `fetchxml` and in
the portal Web API with `fetchXml`, `$filter`, `$apply` and the filter of an `$expand`. This case was not recorded; it
follows the Dataverse recording, because it tells the visitor nothing about the column. A hidden column has no value in an
order, a join or a `distinct` query either, and an aggregate or a group of it is refused, except in the Dataverse Web API,
SOAP and plug-in queries as follows.

### File names in the Dataverse Web API

A read that selects a file column `x_file` and not `x_file_name` still answers the name of the file. These are the answers
of the Dataverse Web API, the same for every caller who can read the column (recorded 2026-12-24, two runs):

- **The first row of a page decides.** If it has a file, every row has `x_file_name`, with `null` for a row without a
  file. If it has none, no row has the property, not even a later row with a file. `x_file` itself is always there.
- Each page of `odata.maxpagesize` decides anew.
- In an `$expand` of related rows, the first related row of the whole page decides for all of them. Rows without related
  rows are skipped, and an `$orderby` inside the `$expand` changes which row is first.
- A single row has the name, or no property without a file.
- With `x_file_name` in `$select`, or in an `$expand` without `$select`, the property is always there. Select it when your
  code needs the name.
- In `fetchXml`, each row with a file has `x_file` and `x_file_name`, whatever the first row has.
- In a `matchfirstrowusingcrossapply` link, the row has only the name, as `x_file_Name` with a capital N and without the
  alias of the link. With an alias on the attribute, the query answers 500 `0x80044150` (SQL error 207).

### Secured lookup columns

A lookup column can be secured. These are the answers of the Dataverse Web API to a caller who cannot read the lookup but
can read both tables (recorded 2026-12-24, two runs with different links). One rule explains them all: the lookup is null
in every join. A custom customer column behaves the same for both of its tables.

- The lookup value is null, without annotations. `child(id)/parent`, its `$ref` and the lookup property answer 204.
- `$expand` gives null from the child and an empty list from the parent. `parent(id)/children` is empty.
- An order on the lookup is ignored, and the next order counts.
- A condition on the lookup matches no row, `eq null` and `ne null` included. `parent/column eq`, `gt` and `eq null`
  match no row. `parent/column ne` and `not (...)` match every row. `children/any(...)` matches no row.
- In `$apply`, a group on a column of the parent is empty.
- In `fetchXml`, an `inner` link finds no row. An `outer` link returns every row without the columns of the parent, and a
  count, minimum, maximum or sum of a whole number over it is 0. A group on the lookup is one group. This holds from
  child to parent and from parent to child.

Which lookups can be secured (`CanBeSecuredForRead`, `CanBeSecuredForCreate`, `CanBeSecuredForUpdate`):

- Every custom lookup and custom customer column can.
- `account.primarycontactid`, `account.preferredsystemuserid`, `account.slaid`, `contact.preferredsystemuserid`,
  `task.regardingobjectid` and `to`, `from`, `cc` and `bcc` of `email` can.
- The owner columns, `createdby`, `modifiedby`, `createdonbehalfby`, `transactioncurrencyid`, `masterid`,
  `account.parentaccountid`, and `parentcustomerid`, `accountid` and `parentcontactid` of `contact` cannot.
- Mirage reports false for the other standard lookups. It hides a column by its `IsSecured`, whatever these flags say.

`IsSecured` in a `POST` to `RelationshipDefinitions` is ignored: the answer is 204 and the lookup stays unsecured. A `PUT`
of the whole column definition with `IsSecured` true secures it, also for a customer column.

Every write of the link needs the update permission on the lookup of the child, from the child, from the parent or by a
message. Only a lookup in the body of the child's own `POST` needs the create permission (recorded 2026-12-24, two runs).

| Write                                                                                     | Without the permission                 |
| ----------------------------------------------------------------------------------------- | -------------------------------------- |
| `PATCH` of the child with the lookup, null included                                       | 403 `0x8004f507`, no column is written |
| `PUT` and `DELETE` of `child(id)/parent/$ref`                                             | 403 `0x8004f507`                       |
| `POST` of `parent(id)/children/$ref`, `DELETE` of `parent(id)/children(id)/$ref`          | 403 `0x8004f507`                       |
| `Associate` and `Disassociate` over SOAP, from either side                                | HTTP 500 with the same code and text   |
| `POST` of the child with the lookup                                                       | 403 `0x8004f502` (create permission)   |
| A new child in a new parent or in `POST parent(id)/children`, a new parent in a new child | 404 `0x80040217`, no row is created    |
| `POST` of `child(id)/parent`, a new parent for a stored child                             | 404 `0x80040217`, no row is created    |
| `POST` of a new parent with `children@odata.bind`                                         | 403 `0x8004f507`, no row is created    |
| `Update` and `Associate` by a plug-in, as the calling user                                | 403 `0x8004f507`                       |
| `Create` with the lookup by a plug-in, as the calling user                                | 403 `0x8004f502` (create permission)   |
| A `PATCH` or `POST` to which a step adds the lookup                                       | as if the caller had sent it           |

- A refusal is the same whether the link exists or not, so it says nothing about the hidden value.
- A `POST` of the child with the lookup set to null, or without it, needs no permission on the lookup.
- A new child inside a new parent that also binds the lookup needs both permissions. It is linked to its new parent.
- `DELETE` of `parent(id)/children(id)/$ref` and `Disassociate` empty the lookup also when it names another parent.
- Deleting the parent empties the lookup for every caller.
- A new parent takes a child of another parent with `children@odata.bind`. With several children it takes all or none. An
  empty list answers 400 `0x80048d19` for every caller.
- The system service of a plug-in (`CreateOrganizationService(null)`) needs no permission.
- A refusal that leaves the plug-in reaches the caller with the same status, code and text. A plug-in that catches it and
  goes on ends the write with 400 `0x8009000c`.
- The text of the 403 names the column by its logical name. The recording does not show whether it names the table by its
  logical name or its display name. Mirage uses the logical name.

Not recorded:

- Reads by plug-ins and flows, SOAP, TDS and portals with enhanced authorization. Mirage applies the same rule there.
- Writes by the Dataverse actions of a flow. Recording them needs a connection signed in as the limited user. Mirage asks
  for the same permissions of the user of the connection.
- Writes by bulk messages, `Merge` and imports. Mirage asks for the permission of the create or update they hold.
- Writes by a portal with [enhanced authorization](#enhanced-authorization). Mirage applies the same rules to the mapped
  user: in forms, in subgrid actions and in the portal Web API. A portal without it writes as its application user, so
  the column security of a visitor does not count there.

### Hidden columns in the Dataverse Web API

These are the answers of the Dataverse Web API to a caller who cannot read the column (recorded 2026-12-23 and
2026-12-24, two runs each).
The portal Web API and the local organization service keep the rules above.

- A condition on the table's own hidden column matches no row, also under `not`. The other parts of the condition count
  as usual.
- A `$filter` condition through a lookup on a hidden column (`parent/column`) is met by no related row. `eq`, `gt` and
  `contains` return no row, `eq null` included. The negative forms (`ne`, `ne null`, `not contains`, `not (...)`) return
  every row, also one without that lookup.
- `any` on a hidden column is false for every row, so `not children/any(...)` returns every row, also one without
  related rows. `all` is true for every row that has related rows, whatever the condition, and `not children/all(...)`
  returns no row.
- `$apply` and an aggregate `fetchXml` read the column as null. A group on it is one group without the property.
  `min`, `max`, `sum`, `average` and `countdistinct` of a whole number answer 0. Those of a decimal or money column
  are left out, except `countdistinct` of a decimal, which is 0. In `fetchXml`, `count` is the number of rows and
  `countcolumn` is 0, also with `distinct="true"`.
- The base amount (`<column>_base`) of a hidden money column is hidden with it, although its metadata does not say so.
- A group through a lookup leaves out the rows without that lookup. In a `link-entity`, a group, a count, and `min`,
  `max`, `sum` and `avg` of a hidden column answer like those of the table itself: 0 for a whole number, nothing for a
  decimal or money column. This holds from child to parent and from parent to child, for `inner` and `outer` links,
  beside a visible group or count, and when no row matches.
- A condition on the hidden column in the `link-entity` counts no row, for a right value too.
- `$orderby=parent/column` with `$expand=parent(...)` returns every row with the value `null`. The order of the rows
  does not follow the hidden values.
- A field share reveals the column in the shared row only: its value counts there in reads, conditions, orders, groups
  and aggregates, and every other row counts as null.
- **An expansion reveals an order.** In a collection read, `$expand=children($orderby=column)` returns the related
  rows in the true order of the hidden values, one-to-many and many-to-many, also with `$top` and when `$select`
  leaves the column out. The values stay `null`, but a caller learns which row has the lower value. Dataverse does
  this, so do not rely on column security to keep the order of values secret. For a caller who can read the column,
  the related rows also carry it when `$select` leaves it out.
- A top-level `$orderby`, the expansion of a single row, a related collection and an `order` in `fetchXml` ignore the
  column.

These answers are the same for every caller and for a readable column:

- `$apply` with `$orderby` on a group column answers 400 `0x80041134`, and on the alias of an aggregate 501.
- `min` and `max` of a text column answer 400 `0x8004112f`. `countdistinct`, `count` and `countcolumn` of a money
  column answer 400 `0x80060888`. All of them do so in a `link-entity` too.
- In `fetchXml`, `min`, `max`, `sum` and `avg` of a whole number answer 0 when no row matches, and in a group whose
  `outer` link found no row. A decimal or money column has no property then. A group of the table's own rows that all
  have an empty number was not recorded; Mirage answers 0 there too.
- **An aggregate through a lookup can read another column than the one you name.** When the table and the table of the
  lookup both have a column of that name, `aggregate(parent/amount with sum as total)` sums the table's own `amount`
  over all its rows. This is Dataverse's own behaviour. Give the columns different names, or use `fetchXml` with a
  `link-entity`. Without a column of that name in the table itself, the aggregate answers 400 `0x80041103`, and
  `average` of a text column 400 `0x80060888`.
- `$orderby=parent/column` without `$expand=parent` answers 400 `0x80041108` when the table itself has no column of that
  name.
- `all` never returns a row without related rows, and neither does `not children/all(...)`.
- A related row with an empty column does not meet a comparison such as `gt`, so `any` ignores it and `all` is false.
  An empty column does meet `ne 'A'`. At the top level, `not (column gt 'A')` leaves out the rows with an empty column.
- `$orderby` in the expansion of a lookup or in a nested expansion answers 400 `0x80060888` in a collection read. In
  the read of one row it is accepted, and one-to-many collections below another expansion come back empty, with or
  without `$orderby`.

Not recorded, and refused with 403 `0x8004f508`:

- `min`, `max`, `sum` and `avg` in a `link-entity` of a hidden column of another type (a date or a choice, for example)
  and of the base amount of a hidden money column, and `sum` and `avg` of a hidden text column there.
- An aggregate through a lookup over a hidden column of another type that the table itself does not have.
- `$orderby` beside an aggregate over a hidden column of a lookup, or beside a group on one of another type.
- A group or aggregate over a hidden column that is no whole number and no text, in SOAP and plug-in queries.

### Masked columns in the Dataverse Web API

These are the answers for a secured column with a masking rule (recorded 2026-12-24, two runs, for a whole number and a
text). One rule explains them: only a condition written on a masked column of a table in the query is refused. Everything
else runs on the stored values, and the result is masked. SOAP and plug-in queries answer the same.

> **A mask does not keep a value secret.** A caller who reads a column masked can test its stored value through a
> relationship: `$filter=parent/salary eq 5000` and `children/any(c:c/salary gt 5000)` return the rows that match. With a few
> requests such a caller finds the value. Orders, groups and `distinct` also show which rows have equal or higher values.
> Dataverse does not stop this. To keep a value from someone, remove Read on the column from their column security
> profile, so that the column is hidden. All these queries then read it as null, except the
> [order of an expansion](#hidden-columns-in-the-dataverse-web-api).

Mirage reports such a filter as `MASKING_STORED_VALUE_TESTED` in the diagnostics, one entry with a `count` for each table
and column.

- **Conditions.** `$filter` on the table, `$apply=filter(...)`, the `$filter` of an `$expand` and a FetchXML condition on the
  table or a `link-entity` answer 400 `0x80041155`. This includes a caller with `CanReadUnmasked` One Record and a caller
  without any permission on the column. With All Records, and for a System Administrator, they compare the stored
  values, with or without `UnMaskedData`.
- **Orders** (`$orderby`, also in `$expand`, and `<order>`) follow the stored values.
- **Groups and `distinct`** have a row for each stored value, so two rows can show the same mask.
- **Aggregates** are masked as text without a formatted value: a maximum of 1234 is `"****"`. `countdistinct` in `$apply`, and
  `count` and `countcolumn` of the column in `fetchXml`, are masked too: `"*"`. `$count` stays a number. `min`, `max` and
  `sum` of a text answer 400 `0x8004112f`, as for any text column.
- **No permission on the column.** It reads as null, as without a masking rule, and an amount is 0. `count` and
  `countcolumn` in `fetchXml` still answer `"*"`.
- **A field share** counts in its row only. The result is masked: a maximum over a shared 99 is `"**"`.
- **`UnMaskedData=true`** gives clear values to a caller with All Records, also in `$apply` and for a parent in `$expand`. The
  rows of `$expand=children` in a collection read stay masked; in the read of one row they are clear. Beside `fetchXml` the
  option answers 400 `0x80060888`. SOAP and plug-ins accept it as a request parameter, also for FetchXML.

The paging cookie of a query ordered by a masked column is not recorded. Mirage leaves the values out and pages by number, also
when only a `RetrieveMultiple` plug-in step adds the order, and for the queries of a portal.

When the primary name column of a table is masked, the label of a lookup to that table shows the stored name in Mirage; what
Dataverse shows there is not recorded.

Notes and attachment listings read their annotation rows through the same masking. The SharePoint document listing returns only file and folder names, sizes, types and
dates.

### Portal associations

Portal associations follow the table permission definitions (Learn `mspp_entitypermission`: Append attaches another
record to the specified record, Append To appends the specified record to another record). A lookup bind on create or
update, a single- or collection-valued `$ref` and a many-to-many `$ref` need Append To on the table of the request (the
row holding the lookup, or the URL row of a `$ref`) and Append on the related table; the related table needs no Web API
settings and no Read. Either missing grant is 403 `90040106` "You don’t have permission to associate or disassociate
table <related> to <request table>". In one case a `PUT` of a lookup's `$ref` does not check the [row that it names](#parent-scope-create).
A `POST` of a collection-valued `$ref` then needs Write on its URL row (403 `90040103` "You
don’t have permission to create records for <table> table."), and a `$ref` navigation must be a listed Web API field
(403 `90040101`, checked after the permissions). A `DELETE` of a lookup, of a one-to-many link or of a many-to-many link
[asks for no name](#parent-scope-create), and that of a many-to-many link does without Write on the URL row too (recorded
2026-12-25, two runs, from both sides). With enhanced authorization [Dataverse checks more](#links-under-enhanced-authorization). These are the hosted answers,
observed through a site's `/_api`. A lookup that a create sets by a deep insert is checked like a
bind; that case was not observed on a hosted site. Grants imported from a portal export enforce these checks unless the
state sets `settings.associationPermissions: "compatibility"`. An associate or disassociate request of a lookup dialog or
subgrid changes all its rows or none on local data; the live bridge changes them in order and stops at the first
refusal. Metadata-declared intersect rows do not require a separate Create/Delete grant for an association operation.
Direct intersect-table writes and manually configured edge mappings retain their own CRUD checks. Export bootstrap preserves explicit Append and AppendTo flags, including false
values.

A `POST /_api/emails` with `email_activity_parties` is an association of `activityparty` too. Without a table permission on
`activityparty` it answers 403 `90040106` and creates no email; the Web API settings of that table do not change this. With a
Global permission that has Create, Read, Write, Append and Append To it answers 204 and stores the parties. An email created
there also gets the Owner party of the platform. Recorded 2027-01-01, two runs, for a signed-in visitor of a portal with the
enhanced data model. A party that names a contact needs Append on `contact` in Mirage, as every bind does. Not recorded: a
permission on `activityparty` with fewer rights or another scope, for which Mirage creates the email without these parties; a
`PATCH` with parties; and other activities.

On the enhanced data model the web role memberships are the N:N `powerpagecomponent_mspp_webrole_contact`, which
Mirage derives from the export and the personas. A `$ref`
through it follows the checks above in the hosted order (observed with and without Web API settings; replay cases
`portal-webrole-refs`): a POST from the contact or the web role component is refused with
`90040106` without the association grants and with `90040103` without Write on its URL row, and a DELETE checks the
association grants and answers 204 without a change when the contact does not hold the role. A `$ref` through
`mspp_webrole_contact` or `adx_webrole_contact` answers 400 `9004010A`, whatever the settings. With
`Webapi/mspp_webrole` enabled, `/_api/mspp_webroles` lists the export's web roles (`mspp_webroleid`, `mspp_name`,
`statecode`, `statuscode`) under the usual permissions and column list. A hosted site answers that read with the web
roles of every site in the Dataverse environment and with columns outside the fields list; Mirage does not, and
reports `WEBAPI_WEBROLE_HOSTED_EXPOSURE` (warning) for the setting, as `paqvilo analyze` does with `PP-SEC-004`. A
`$ref` the permissions allow (the association grants, Write on the URL row and the navigation listed in the URL table's
`Webapi/<table>/fields`) changes the membership: the first change stores the derived memberships as local data, so the
visitor's web roles, Liquid `user.roles`, table permissions and the Web API read it, and it persists with the rest of the
local state. The hosted observations did not reach a permitted association; the stored change is Mirage's model of it.

A collection-valued navigation read (`/_api/<set>(<id>)/<navigation>`) checks Read on the related table first (403
`90040120`, before the related table's Web API settings), then refuses a navigation that is not a listed field of the
URL table as an all-columns read of that table (403 `90040101` "Attribute All Columns in table <table> is not enabled for
Web Api."), as a hosted site answered the read through a contact's web role memberships.

`observed.webApiSelfNnPermissionErrors: { x_relationship: "native-classic" }` qualifies the captured portal denial
envelope for specific imported self-referencing N:N relationships: a missing endpoint Append or AppendTo grant returns
the witnessed `90040106` message with the `EntityPermissionAppendToIsMissingDuringAssociationChange` inner error type
for those schemas. The profile requires site evidence; other relationships and unqualified sites answer `90040106` with
the generic inner error, and SDK errors keep their independent contract.

#### Rights and order of a bind

A `POST` or `PATCH` with an `@odata.bind` runs these checks, and the first that fails decides the answer. A refused request
writes nothing. Recorded on 2026-12-31 and 2027-01-01 in two runs on a site with the standard and a site with the enhanced data
model, standard authorization, for a signed-in visitor (replay suite `portal-webapi/upstream-bind-rights`):

| Check                                                         | Refusal                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------ |
| 1. Create (`POST`) or Write (`PATCH`) on the written table    | 403 `90040103` or 403 `90040102`                             |
| 2. Append To on the written table                             | 403 `90040106`, also when the row in the bind does not exist |
| 3. The row in the bind exists                                 | 404 `9004010D` without a code                                |
| 4. `Webapi/<table>/fields` names the lookup                   | 403 `90040101`                                               |
| 5. Append on the row in the bind, within its permission scope | 403 `90040106`                                               |

- Read on the table of the bound row is not needed. A write without a bind needs neither Append nor Append To.
- The scope of the permission that gives Append counts. With Contact scope, or Parent scope below a Contact permission, the
  visitor can bind only rows within that scope.
- A visitor with Append To on the written table can find out whether a row of the other table exists: a missing one answers 404,
  an existing one without Append 403. The hosted site does the same.

Not recorded: the order of checks 4 and 5; Append To with a narrower scope than Write, for which Mirage refuses a missing row
with 403 when the stored row is out of that scope; and a bind inside a nested new row, for which Mirage asks Create on the
outer row first. When only Parent scope permissions give Create and none gives Append To, Mirage runs the steps of the create
before it refuses an existing row, and the column list comes before check 2.

## Select-less portal Web API reads

Live sites differ from the documentation here. Microsoft Learn (Power Pages read operations) says a read without
`$select` returns an error unless `Webapi/<table>/fields` is `*`. Hosted Power Pages sites (portal 9.8.9.29, signed in
and anonymous) answer a collection read without `$select` with 200 when the list enables every listed column: the
context URL names the listed columns in list order (a lookup once, as `_x_value`; its logical name and navigation name
dropped), also for an empty result, and each row carries only those properties plus the usual annotations, never an
unlisted system lookup such as `_ownerid_value`. The keyed read answers the same columns with the context
`#<set>(<listed columns>)/$entity`. A list that names a lookup only by its logical name is still refused with 403
`90040101` naming `_x_value`. Mirage serves select-less collection and keyed reads that way; a listed column the
caller's column permission cannot read is left out of the row, and an explicit `$select` of it stays refused. Mirage
follows the live sites rather than the documentation. Code that must also work if the platform starts answering as
documented should send `$select`.

On the same sites, `$select=*` on a table with a column list answers 403 `90040101` "Attribute All Columns in table
<table> is not enabled for Web Api."; `$select=<column>,<lookup logical name>` answers 200 without the lookup's value
and names both in the context URL.

That holds for a lookup whose single-valued navigation property is spelled exactly like its logical name. The spelling
decides, in upper and lower case too (recorded 2026-12-31 in two runs, signed in and signed out, over a list and over one
row: replay cases `portal-webapi/upstream-lookup-selects`; a site on the standard data model answered the names alone in
the same way):

| `$select`      | Navigation property `x_cat`    | Navigation property `x_Cat`                   |
| -------------- | ------------------------------ | --------------------------------------------- |
| `x_cat`        | 403 `90040101`, All Columns    | 400 `9004010A`, as a name that does not exist |
| `x_Cat`        | 400 `9004010A`                 | 403 `90040101`, All Columns                   |
| `x_name,x_cat` | 200 without the lookup's value | 400 `9004010A`                                |
| `x_name,x_Cat` | 400 `9004010A` (not recorded)  | 200 without the lookup's value                |
| `_x_cat_value` | 200 when that name is listed   | 200 when that name is listed                  |

With the navigation property `x_cat` its two answers are the same whether `Webapi/<table>/fields` names the column, its
`_x_cat_value` or both; `x_Cat` was recorded with a list that names both. The answer marked as not recorded follows from
the recorded 400 for `x_Cat` alone and for an unknown name beside a listed column. Also not recorded: a list that itself
holds the capital spelling `x_Cat`; Mirage answers `$select` then as for the other lists.

A customer column has a navigation property for each of its tables, so its own name answers 400, also to a visitor who may
not read the table; `parentcustomerid_account` answers that visitor 403 `90040120` and a visitor who may read the table 403
`90040101`, All Columns.

Mirage takes the spelling from the key of the table's `relationships` entry, the name `$expand` and `@odata.bind` use:

- A Solution relationship gives its `NavigationPropertyName`. Without one, Mirage uses the lookup's schema name as the
  relationship spells it.
- A hand-written mapping gives the key you write, so write it as the environment's metadata does.
- `ownerid`, `createdby` and the other platform lookups are spelled like their columns.
- Without a relationship for the column the spelling is unknown. Mirage then answers as if it were the logical name (403
  alone, 200 beside a listed column), because a guess would refuse selections that work on the site.

Select `_<name>_value` to read a lookup: that name does not depend on the spelling.

Not modelled, because the Solution metadata Mirage reads cannot express them: a hosted `account` row carried
`address1_composite` when address parts were listed, and `$select=name,address1_composite` answered 403 `90040101`
(Mirage has no composite-column metadata, so the name is unknown: 400 `9004010A`); a hosted `annotation` row carried
`objecttypecode` with its formatted value and no formatted value on `_objectid_value`.

## Portal Web API file and image columns

A read of a file column through `/_api` also returns its stored name when column permissions allow it. This does not
grant direct access to the name column. The names below were recorded on 2026-12-22 in two agreeing runs, here for a
column `x_file`:

| Read                                         | Property of the name        | Without a file |
| -------------------------------------------- | --------------------------- | -------------- |
| `$select` on a list                          | `x_file_name`               | See below      |
| `$select` on a single row                    | `x_file_name`               | Absent         |
| `fetchXml`                                   | `x_file_name`               | Absent         |
| `fetchXml`, column of a link with alias `d`  | `d.x_file_x_file_name`      | Absent         |
| `fetchXml`, link to `x_doc` without an alias | `x_doc1.x_file_x_file_name` | Absent         |
| `fetchXml`, attribute with the alias `doc`   | `x_file_name`               | Absent         |
| `fetchXml`, the same attribute in a link     | `doc_x_file_name`           | Absent         |

A link with `link-type="matchfirstrowusingcrossapply"` answers the same names, with and without an alias (recorded 2026-12-24,
two runs), because the portal drops that link type. The Dataverse Web API answers only `x_file_Name` there.

**The first row decides, as in the [Dataverse Web API](#file-names-in-the-dataverse-web-api)** (recorded 2026-12-24, two
runs, for a visitor with a Global table permission):

- **A list with `$select=x_name,x_file`:** if the first row has a file, every row has `x_file_name`, with `null` for a row
  without a file. If it has none, no row has the property, not even a later row with a file.
- **Related rows in an `$expand` with `$select`:** the first related row of the whole answer decides for all of them, in a
  list and in the read of a single row.
- **`fetchXml`:** every row with a file has `x_file` and `x_file_name`. A row without a file has neither.

Do not take a missing name for a missing file: check `x_file`, which is always there with `$select`.

Not recorded for the portal, and what Mirage does:

- The first row of a second page decides for that page.
- An `$expand` of a lookup names the file when there is one.
- A list without `$select`, and the rows of a many-to-many relationship in the `$expand` of a list, always have
  `x_file_name`, with `null` for a row without a file.
- A visitor who is not signed in gets the same answers. `$apply` names no file.

The context URL of a `fetchXml` read lists the requested columns, the primary key, a column that is only ordered by, and
the name of the file last. A file column read under an alias follows the name, as `x_file`. Columns of a link are not
listed. The same runs recorded this for the portal and for the Dataverse Web API, with and without `Prefer`:

| Query                                             | Columns in the context URL          |
| ------------------------------------------------- | ----------------------------------- |
| Attributes `x_name` and `x_file`                  | `x_name,x_file,x_docid,x_file_name` |
| Attribute `x_file`, order on `x_name`             | `x_file,x_docid,x_name,x_file_name` |
| Attributes `x_name` and `x_file` with alias `doc` | `x_name,x_docid,x_file_name,x_file` |
| Attributes `x_name` and `x_file_name`             | `x_name,x_docid,x_file_name`        |
| Attribute `x_name`, and `x_file` in a link        | `x_name,x_caseid`                   |

When the first row has no file, the context URL lists the file column last and leaves out a name that the query did not
select: `x_name,x_docid,x_file` for the first query (recorded 2026-12-24, two runs, for both).

A file column in a `matchfirstrowusingcrossapply` link of a portal read names its file as in an ordinary link, for every
related row (same runs), because the site sends the link [without its type](#joined-tables-of-lists-subgrids-and-entityview).

`Webapi/<table>/fields` can name the file column alone. A read by id, an `$expand` with `$select=x_file` and a `fetchXml`
attribute, also in a link, then answer the file, its name and the key of the row. Two reads answer 403 `90040101` (recorded 2026-12-24, two runs):

- `<all-attributes/>`, also in a link: "Attribute All Columns in table `<table>` is not enabled for Web Api." Name the
  attribute instead. A query without any attribute answers the same. That was recorded for a list of other columns
  (2026-12-22), not for this one. Mirage also treats a list of several file columns and nothing else like this; not
  recorded.
- A `$filter` or a `fetchXml` condition on the primary key: "Attribute `<key>` in table `<table>` is not enabled for Web
  Api." Read the row by its id, or list the key.

A value for a file column in the body of a `PATCH` or `POST` is ignored, `null` included: the answer is 204 and the row
keeps its file (recorded on 2026-12-22, two agreeing runs). The column must still be listed in `Webapi/<table>/fields`,
and under enhanced authorization column security still refuses a secured column that the visitor may not write. Use the
routes below to upload or delete a file.

- `PUT` or `PATCH /_api/<set>(<id>)/<column>` uploads the request body, with the file name in the `x-ms-file-name`
  header or, for a name outside ASCII, the `x-ms-file-name` query parameter; it answers 204. An upload without a file
  name keeps the stored file's name, else `Untitled.txt` for an image (as the hosted portal names it) and `<column>.bin`
  for a file. A file name with `/`, `\`, NUL, or `.`/`..` alone answers 400
  `9004010D` (inner `0x80040203`, "The file name must not contain a path.") before anything is stored.
- A `PUT` of a file column takes `application/octet-stream`. Another `Content-Type` answers 400 `9004010D` with `cdscode`
  `0x80048d19` and stores nothing (recorded 2026-12-24, two runs). A request without the header, a `PATCH` and an image
  column were not recorded.
- `GET /_api/<set>(<id>)/<column>/$value` answers 200 with the bytes as `application/octet-stream`. As on a hosted
  site, a file or `size=full` read carries `Content-Disposition: inline; filename=<name>` and
  `x-ms-file-name` (an image uploaded without a name is `Untitled.txt`), an image thumbnail carries neither, and no
  `mimetype` or `x-ms-file-size` header is sent. `size=thumbnail` answers 400
  `{"error":{"code":"9004010D","message":"Common Data Service error occurred.","cdscode":"0x80060888"}}`.
  **Deliberate difference:** Mirage also sends `X-Content-Type-Options: nosniff`, which hosted does not, so a
  browser never sniffs an uploaded page out of the octet-stream body on the portal origin. `/api/data` keeps its
  documented headers. Image bytes default to
  the thumbnail; `size=full` requests the full image when its column stores one, else answers 204. A thumbnail read
  ignores `Range` and answers the whole thumbnail, as the hosted portal does; a file or `size=full` read allows a
  single `Range: bytes=start-end` download with status 206 and `Content-Range`. The answer has no ETag, so a client
  cannot tell that the file changed between two ranges.
- `DELETE /_api/<set>(<id>)/<column>` clears the column and answers 204. An empty image column answers 204 too, runs the
  `Update` steps and gives the row a new version; an empty file column does neither. An image put over another one runs no
  step and keeps the row version (recorded 2026-12-24, two runs, on an image column that keeps the thumbnail only). See
  [the steps of each request](dataverse-api.md#files-and-images).

The column must be listed in `Webapi/<table>/fields` (403 `90040101` otherwise; its column permission applies), and the
visitor needs the table permission Read on the row to download and Write to upload or delete (403 `90040102` otherwise,
nothing stored). The bytes then go through the organization's file column entry, as on `/api/data`: the column's
`MaxSizeInKB` (from the project mapping, a metadata POST or PUT, or the Solution export; an image without one is
limited to 10,240 KB), image checks, storage routing, 404 for an empty file column and 204 for an empty image. A file
over the limit, bytes that are not an image, and an 11 MB PNG on an image column without a limit each answer 400
`9004010D`. Upload transfers carry the whole file in one request and are bounded at 128 MiB; a chunked upload is
refused with 500 `9004010A` ([input and rendering contracts](#input-and-rendering-contracts)).

Image values in entity, collection, FetchXML, navigation and expanded JSON responses resolve to stored base64 data,
including write representations. Hydration preserves the portal reader's field-security mask; binary downloads cannot
bypass a masked storage identifier. The raw route's default thumbnail contract follows [Power Pages image
columns](https://learn.microsoft.com/en-us/power-pages/configure/image-column) and [Dataverse image
data](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/image-column-data).

The stored image is the upload byte for byte, Exif or `eXIf` included: `size=full` and the internal file seam answer it
unchanged. The thumbnail, which the default read, the record projection and the organization `$value` read share, is a
centered square of the shorter side, at most 144 pixels (400x200 gives 144x144, 91x130 gives 91x91, 200x120 gives
120x120), in the source format, as hosted sites returned it:

- PNG: 8-bit RGBA with `sRGB`, `gAMA` (1/2.2) and `pHYs` (3779 pixels per meter) chunks. Interlaced images keep their
  bytes.
- JPEG: baseline JFIF 1.1 at 96 dpi with the IJG quality 75 tables, 4:2:0 (one component for grayscale) and four DHT
  segments, without Exif and shown upright for an Exif orientation; a progressive source gives a baseline thumbnail.
- GIF: a GIF89a frame on the 256-entry 6x7x6 halftone color table (four black entries last) with a graphic control
  extension that declares a transparent index; each pixel takes the nearest halftone color, a pixel under half opacity
  the transparent index (index 255; the hosted index value was not recoverable from the capture).
- BMP: a bottom-up 32-bit BI_RGB bitmap with a BITMAPINFOHEADER, its fourth byte the pixel's alpha; a bitmap reader shows
  it opaque.

An image that already is that square is re-encoded too, so no thumbnail carries Exif, `eXIf` or other source metadata
(an orientation is applied); `size=full` stays the upload byte for byte. The organization file seam names the stored
type; the portal sends no `mimetype` header.

The bounded JPEG codec (`lib/portal-jpeg-codec.mjs`) decodes baseline, extended sequential and progressive Huffman JPEG
(SOF0, SOF1 and SOF2 with spectral selection and successive approximation, at most 64 progressive scans; 8-bit,
grayscale or YCbCr/RGB, any integral sampling, restart intervals, 8- or 16-bit quantization tables) up to 8192 pixels a
side and 8M pixels. Lossless, arithmetic-coded, 12-bit and CMYK JPEGs keep their original bytes.

The GIF and BMP decoders (`lib/portal-image-formats.mjs`) read GIF87a and GIF89a (global and local color tables, the
graphic control transparency index, interlaced rows and LZW codes up to 12 bits, including a deferred clear), drawing the
first frame on a transparent logical screen; parts of the frame outside the screen are cut off, and indices past the
color table stay transparent. The BMP decoder reads BITMAPINFOHEADER and its V2 to V5 extensions: 1-, 4- and 8-bit color
tables, 16-bit 5-5-5 and BI_BITFIELDS (for example 5-6-5), 24-bit, and 32-bit BI_RGB, BI_BITFIELDS and
BI_ALPHABITFIELDS, bottom-up or top-down, plus BI_RLE8 and BI_RLE4. As Chromium decodes them, 32-bit BI_RGB with a
40-byte header is opaque, an alpha mask applies as it stands, and pixels that runs skip or that use an index past the
color table are black. OS/2 headers, embedded JPEG or PNG, other compressions, top-down RLE, and for every format
malformed or truncated files and images over 8192 pixels a side or 8M pixels keep their original bytes.

The file control's link, `GET /File/download.aspx?Entity=<table>&Attribute=<file column>&Id=<record id>`, answers 200
with the bytes, `Cache-Control: private`, `Content-Type: application/octet-stream`, `Content-Disposition: attachment;
filename=<name>` and `Content-Length`, without a redirect to a storage URL, when the visitor has the table permission
Read on the record and may read the column under column security, as `/_api/<set>(<id>)/<column>/$value` reads it
(`lib/portal-file-download.mjs`). **Deliberate difference:** Mirage adds `X-Content-Type-Options: nosniff`, which
hosted does not send. A missing record, a record or secured column the visitor cannot read, an empty column, a column
that is not a file column or malformed parameters all answer the same 404 `Not Found` as plain text with one
`X-Sim-Error-Code` (`FileDownloadNotFound`), so the answer does not reveal whether the record exists.

## Input and rendering contracts

Native date controls use exported date/time formats, column behaviour and the browser timezone. Their hidden round-trip
values contain seven fractional digits; `UserLocal` values carry UTC `Z`. Native hidden lookup values require both a
record identity and its entity name. Malformed or incomplete references become empty values, including clearing a
previously selected lookup on edit. Standalone code-component pages receive the platform WebForms wrapper, preserving
the browser's handling of authored nested forms.

Configured native-form association with the current portal contact is a server-owned stamp. It does not require the
visitor's source Append To or Contact Append grants. The internal exception is consumed by the root form create before
plug-ins and deep inserts; it cannot authorize another lookup, an ordinary Web API binding, a missing target or a denied
row Create. A lookup a plug-in sets or changes is not a visitor binding and is not checked (native Create and Update). Other on-save lookup metadata retains ordinary relationship permission checks.

A terminal native multistep POST redirects to the same page with `msg=success` and its final `stepid`. The GET renders
success only for the same owner's completed form and final committed step history; start-new sessions also require their
exact session ID. A hidden completed form confirms its write without reading or exposing row fields, while a visible
form retains ordinary Read checks. Reloading that success URL does not repeat the write. A query alone cannot
manufacture success, and ordinary reload/resume access rules still apply when the success marker is absent.
Transport-neutral JSON submissions retain their message outcome.

Column metadata controls numeric coercion, ranges, choice membership, string limits, email normalization and date
validation. Integer, choice and floating-point columns accept supported numeric strings; decimal and money JSON values
require numbers. User-local datetime values use ISO timestamps in API responses. Native forms retain invalid submitted
text, report all server validation messages, and reject the entire write. Custom format and range validators do not
silently turn invalid input into null.

Strings remain data through create, update, property reads, read-only forms and lists, including HTML, XML, JSON,
quotes, Unicode, entities and line breaks. Search follows Dataverse literal and SQL LIKE rules: OData scalar strings use
single quotes; percent, underscore and bracket expressions retain their pattern semantics. A literal opening bracket
uses `[[]`; a closing bracket outside a class is literal.

A server-side failure on the portal Web API keeps its status: 501 answers code `NotImplemented` with the local reason
(a `POST /_api/cloudflow/...` outside `/<version>/trigger/<id>`, which the [flow API](operations.md#power-pages-flow-api)
answers, with no simulator endpoint: "Cloud flow triggers are not run locally; configure a simulator endpoint for
<path> to answer this request."), any other 5xx answers `9004010A` "An unexpected error
occurred while processing the request" (for one, an `all` link without a filter), and a local state conflict answers 409 `StateConflict` with the local reason (a
write while another writer holds the state file's lock). A JSON body over 8 MiB and a file upload over 128 MiB both
answer 413 `0x8004418a` "Request message length is too large.".

The portal Web API runs `$apply` (`groupby`, `aggregate` and `filter` transformations). `$skip`, `$search`, `$compute`,
`savedQuery` and `userQuery` are not portal Web API options: the first one in the URL answers 400 `9004010B` "The
`<option>` query parameter is not supported" on every read route, whatever its value (inner error type
`QueryParamNotSupported`). The portal answers so for any parameter that it does not read, on a read of a table or
a row, and also on a `DELETE` of a row, before it looks for the row (the `DELETE` recorded 2026-12-24, two runs). A create
in a table and a change of a row (`POST <set>`, `PATCH <set>(<id>)`) are refused in the same way and write nothing, whatever
the value of the parameter; `$select` and `$filter` are read there (recorded 2026-12-24, two runs). A `PUT` and a write
through a navigation were not recorded.

A create or an update with `?tag=x` answers the same for `tag` and writes nothing. The headers `tag` and `MSCRM.tag` are
ignored: no plug-in finds a `tag` in its `SharedVariables` after a portal write. Only `?tag=x` straight to Dataverse sets
it (recorded 2026-12-24, two runs).

An empty `$select=` counts as no `$select`. A blank one (`$select=%20`) answers 403 `90040101` "Attribute All Columns in
table `<table>` is not enabled for Web Api."

A read without `$select` reads the table's `Webapi/<table>/fields` columns in list order, a lookup as its `_<name>_value`
property, and answers 403 `90040101` naming the first one the list does not enable. This applies to a collection, a
keyed read, the row of a single-valued navigation, `/$count` and `$apply` (a data summary's `$apply` keeps its own
checks). A listed logical lookup alone does not enable its `_<name>_value` (below), so such a read is refused at the
first listed lookup; list both names to read a lookup's value. A collection read of a table other than a custom activity
is then still refused at the first table column outside the list. Column permissions apply to these reads as to any
other.

`GET .../<navigation>/$ref` answers 400 `9004010A`. Of the routes below an entity a GET serves `/<column>/$value` and a
single-valued navigation to a row of the same table: `/<column>`, a single-valued navigation to another table and a
collection-valued navigation to another table answer 403 `90040101` "Attribute All Columns in table `<table>` is not
enabled for Web Api.", and a collection-valued navigation to the same table answers 403 naming the navigation. A
navigation to a table the caller cannot read answers 403 `90040120` naming that table first. These refusals come before
any read, a provider's included. One hosted site made no backend query, another read the parent row by its ID first
(recorded 2026-12-24, two runs); Mirage makes none. A navigation's `/$count`, collection or
single-valued, to an ordinary or a provider-backed table, answers 400 `9004010A` whatever the caller can read. `observed.webApiMemberReads: "served"` keeps
the former local model, which serves them. Read a column with `$select` or `/$value`, and related rows with `$expand`.
Keyed reads accept and
ignore `$filter`, `$orderby` and `$top`. A missing row answers 404 `9004010D` "Common Data Service error occurred."
without `cdscode` or inner error. An `any` or `all` lambda needs no listing of its collection; `all` over an empty
collection is false. A collection read's collection-valued `$expand` without another `$expand` in it or beside
it carries, in each child row, the parent lookup with its formatted value, navigation and table annotations, and `<navigation>@odata.nextLink`. That link cannot be followed, as
given or without its `$filter`: it is a collection-valued navigation, so it answers the 403 above (recorded 2026-12-24, two
runs). The finding `WEBAPI_COLLECTION_ADDRESS_REFUSED` names what to use instead, once for each relationship: a list of the
child table with a `$filter` on its lookup. When the fields setting of the listed table is `*`, the list itself and the
address of the link answer 403 `90040122`, so there is no link (recorded 2026-12-24, two runs). In a keyed read, the row of a
single-valued `$expand` carries its `@odata.etag`; in a collection read, and below the first level, it does not.

### `top` and order in portal FetchXML

Recorded on 2026-12-22 and 2026-12-23 in two equal runs each, for Liquid `{% fetchxml %}` and the Web API `fetchXml`
parameter:

- `top` is never applied: every matching row returns, with and without an order, `distinct`, links or aggregates. Use
  `count` to limit the rows. An OData `$top` still limits them, and so does `top` in a query sent to Dataverse.
- The Web API answers 500 `9004010A` to a `top` that Dataverse refuses: one outside 0 to 5000, a text that is no whole
  number, or a `top` beside `count`, `page` or `returntotalrecordcount`. Liquid ignores any whole number in `top`, also
  beside those attributes, and applies them. Another text prints "Liquid error: Input string was not in a correct format."
- `count` and `page` apply on both. `count="0"` returns the default page. A `count` that is no whole number fails like
  such a `top`.
- A column that the query uses only for ordering is returned with the row. A `distinct` query and an order inside a
  `link-entity` add no column.
- Groups without an order come back sorted by their value.
- An aggregate query that orders by `attribute` instead of `alias` fails: 500 `9004010A` from the Web API, a Liquid error
  in a template.

### Batch requests on the portal Web API

`POST /_api/$batch` answers 404 `9004010C`, as recorded: send each request on its own. The Dataverse Web API has
[`$batch`](dataverse-api.md#batch).

### Portal Web API paging

An OData collection returns at most 5,000 rows per response, with an absolute `@odata.nextLink` carrying
`$skiptoken` when more rows follow. `Prefer: odata.maxpagesize=N` pages a query with `$top`, a nonempty `$filter`
or a permission predicate. A Global-scope read without `$top` or `$filter` ignores the preference by default.
When the preference applies, each page holds at most N rows. For example, a recorded read filtered by two IDs
returned one row per page without `$top`. The next link preserves the query, including `$top` when present.
Mirage applies `$top` across pages of a top-level collection. In an expanded child collection, `$top` limits
each page separately. The portal sends no `Preference-Applied` header.

Follow the link as returned, with the same visitor. By default, changing the query, switching visitor or committing
a data change invalidates the signed cursor. Restart the query after a 400 for an invalid cursor. Permission checks
still apply. A link that carries a permission filter on a lookup can return 403 `90040101` naming `_<lookup>_value`
if only the logical lookup is listed.

If your portal behaves differently, use [observed query settings](#observed-query-settings).
`webApiGlobalPaging: maxpagesize` applies the page size to unfiltered Global reads and repeats the total on each
page for `$count=true`. With `webApiPagingCursor: keyset`, a collection can continue across writes. The next
request uses its own query options and page size, so repeat `Prefer: odata.maxpagesize=N` to keep the same size.
The cursor still requires the same path and visitor. Expanded child links keep the original query and data revision.
If you enable `webApiReadCache`, repeating a URL with a different page size can return the cached page.

For `fetchXml` queries, check `@Microsoft.Dynamics.CRM.morerecords` and
`@Microsoft.Dynamics.CRM.fetchxmlpagingcookie` instead of waiting for `@odata.nextLink`. To include the total,
use `<fetch count="2" page="1" returntotalrecordcount="true">` and read `@odata.count`. Combining `$count=true`
with `Prefer: odata.maxpagesize=2` on a FetchXML query without `count` can return 500 `9004010A`.

With an active wildcard exemption, a valid cursor can continue using a readable permission column from the local
grant even when the Solution does not list that column. Caller-authored query fields still require schema validation.

### Long portal Web API addresses

A hosted site answers a `/_api` request with 404, without a content type and a body, when the path has more than 4,096
characters or the query string (without `?`) has more than 4,096. Each is counted as sent: `%2B` is three characters, and
a browser sends `'` as `%27`. At 4,096 characters the answer is the ordinary one. The two limits are separate. Recorded
2026-12-24, two runs, signed in: `GET` of lists, also with `$filter`, of a row by ID with an unknown parameter, of
`fetchXml` and of the path of an unknown table, and `HEAD` and `DELETE` with a long query string. A `HEAD` within the
limit answers 406, as every `HEAD` of a table address.

The 404 has `cache-control: no-cache, no-store, must-revalidate`, `pragma: no-cache`, `expires: -1`, `content-length: 0`
and `server-timing: response-code; desc=404`, to which a `GET` adds a `correlationId` with an empty ID. It has no
`x-ms-request-id` and no header of the site, such as `content-security-policy` or `strict-transport-security`.

Mirage answers the same and reports `WEBAPI_ADDRESS_TOO_LONG`, with `pathLength`, `queryLength` and `limit`, once for each
path (`<id>` stands for the ID of a row). It refuses every method, before the sign-in and the request token are checked.
`PATCH`, `POST` and `PUT` were not sent to the hosted site, so their refusal is not recorded. A request of a code component
is refused too. Two requests are not:

- a request that live mode sends to the connected site: the site answers it, and Mirage only reports it;
- the request of the local [`pcf.liquidDatasetBinding: view`](code-components.md#datasets-in-the-liquid-tag) binding,
  which a hosted site does not have.

To make an address shorter:

- select fewer columns, or show the rows of a saved view with a list or an `entityview`;
- send several requests, for example with a part of the IDs of a long `$filter` each.

Other addresses of a site, such as pages and `/_services`, were not recorded, and Mirage has no such limit for them. An
address over about 16,000 characters does not reach Mirage: Node.js refuses it with 431.

### Portal Web API response headers

Look for `x-ms-request-id` on portal Web API responses. The portal omits `OData-Version`. A JSON GET response,
including an error, normally carries `Server-Timing: response-code; desc=<status>, correlationId; desc=<request id>`.
Writes carry only `Server-Timing: response-code; desc=<status>`. Text and binary downloads omit `Server-Timing`,
as can a refused range request. An invalid `Range` such as `bytes=abc` can return an HTML 400 before the portal
handles the request.

Upload a file column in one request. Sending `x-ms-transfer-mode: chunked` returns 500 `9004010A`.

### Provider-backed tables on the portal Web API

What a hosted site answered for a custom-provider virtual table, with the provider healthy and with the provider
throwing:

- A `$filter` path into the virtual table (`<lookup>/<column>`, `any`, `all`), on a collection read or `/$count`,
  answers 500 `9004010D` "Common Data Service error occurred." with `cdscode` `0x80044150`, and the provider is never
  called, in both permission pipelines. A column the list does not enable (403 `90040101`), a table the caller cannot
  read (403 `90040120`) and a select-less read are refused first. A `$apply` with such a path in its `filter` answers the
  same 500 without a provider call (recorded 2026-11-27, two runs). A path that ends at the lookup (`<lookup> eq null`) was
  not captured and keeps the local model. A `groupby` or `aggregate` path into the virtual table was not captured either;
  Mirage refuses it like the `filter`.
- A single-valued `$expand` into the virtual table reads `null` and calls no provider. A collection-valued `$expand`
  and the table's own collection read are served from the provider.
- `$filter`, `$orderby` and `$top` inside a collection-valued `$expand` go to the provider. The portal applies none of them
  itself, so a provider that ignores the query returns every row, in its own order (recorded 2026-11-27, two runs). The
  hosted query also joins the parent table, and its page size counts for all parents together. Mirage also sends one query
  for all parents, with the page size but without that join.
- A provider that throws: a collection read or a collection `$expand` answers 400 `9004010D` with `cdscode`
  `0x80040265` and none of the provider's message; a keyed read of the virtual table answers 500 `9004010A` "An
  unexpected error occurred while processing the request".
- Column exposure: the hosted site returned every column the provider answered, columns outside
  `Webapi/<table>/fields` and outside `$select` included (the test provider ignored the ColumnSet). Mirage keeps the column
  list on provider rows, a security decision, and reports `WEBAPI_PROVIDER_COLUMNS_HOSTED_EXPOSED` (warning) naming the
  columns the live site would expose. Return only listed columns from the provider (honour the ColumnSet) or list them.
- Read cache: the hosted site answered repeated identical successful reads, provider-backed ones included, from a cache
  without calling the provider, for at least 3 min 15 s and under 6 min 55 s; errors were not cached and a read with a
  changed `$filter` was read afresh. In a separate portal recording, the same query still returned a row 266 seconds
  after a direct Dataverse delete. Changing the order of the selected fields returned 404. The original query first
  returned 404 at 305 seconds. The cache key, lifetime and invalidation rules can vary. Check the stored row directly
  in Dataverse when verifying a change.
  Mirage does not cache by default. `observed.webApiReadCache: { seconds }` (195 to 414) enables a cache
  keyed conservatively by the visitor (identity, roles and web role ids), the exact request (path, query, `Prefer`
  without `odata.include-annotations` and `odata.maxpagesize`, `Accept` and the code component header
  `pcf-entity-logical-name`) and the local data revision: a hosted site answered a repeated URL with the annotations and
  the page of its first read whatever the later `Prefer` asked; it keeps only 200 JSON
  answers, never answers a conditional request, and a local write or permission change (both move the data revision)
  reads afresh by default. A cache hit opens no provider trace span and raises no provider-column diagnostic.
  To test stale data after an external update, use `webApiReadCache: { seconds: 210, externalUpdates: stale }`.
  A keyed GET with only `$select` can then return the original flat projection until expiry. A different URL reads
  current values. After an external update Mirage rechecks access and the result shape before serving old values.
  A portal write, policy edit or site reload invalidates these entries. Collection queries and expansions still
  follow the data revision. This option does not cache the Liquid `user` object.

A request that names a column needs that column in `Webapi/<table>/fields`, the primary key included. An unlisted one
answers 403 `90040101` "Attribute `<column>` in table `<table>` is not enabled for Web Api.", with the table the column
belongs to (recorded 2026-12-23, two runs). A missing table permission is reported first. For the primary key:

- **Refused:** `$select`, `$filter` and `$orderby`, a lambda, a path through a lookup and the options of an `$expand`; a
  FetchXML attribute, condition, order or aggregate, also in a `link-entity`; `/<key>/$value`; a POST body with the key.
- **Not checked:** `from` and `to` of a `link-entity`. Every row still carries its key when the request does not name it,
  so a page can read the ID without listing it.
- `/_api/<set>(<id>)/<column>` and `/_api/<set>(<id>)/<children>` ask for All Columns, so they are refused whatever the
  list names. Use `$select` or `$expand` instead, or `/<column>/$value`.

A lookup has two names, and the list treats them as two columns. OData requests need `_x_parent_value`. FetchXML needs
`x_parent` in an attribute and a condition; Mirage applies the same to an order, an aggregate and `valueof`, which are not
recorded. List both names when both kinds of request read the lookup.

A column that a request only orders by is part of the row, except a lookup: `$select=x_name&$orderby=_x_parent_value`
answers no lookup and no annotations of one. Add it to `$select` to read it.

A `*` in `Webapi/<table>/fields` is a wildcard only as the whole value. Beside a comma it is ignored: `x_name,*` and
`*,x_name` answer every request as `x_name` does, and `*,` lists no column. A list that is only `*` refuses each read with 403 `90040122` ("You are unauthorized to process this request."),
after an unknown column (400 `9004010A`), a missing row (404) and a missing table permission (403 `90040120`). It refuses
no write: every column can be written, and an unknown one fails in Dataverse (400 `9004010D`). With any list, a missing
row and then a missing table permission are reported before a column that the list does not name. A table that is read
through `$expand` keeps the wildcard: its list `*` answers every column. An unknown column in `$select` is reported before
an unlisted one that stands before it, and an unknown FetchXML attribute (500 `9004010A`) before a missing table permission.
A list that names no column of the table refuses a read without `$select` as All Columns.

For a table exported as a custom activity, each inherited `activitypointer` column (`activityid`, `subject`,
`description` and the others) a request names is checked against `Webapi/activitypointer/fields`, whatever the table's
own list says, and `Webapi/activitypointer/enabled` is not needed; a refusal names `activitypointer`. A selection, or a
select-less read's list, that holds only inherited columns then answers 403 "Attribute All Columns in table `<table>` is
not enabled for Web Api."; include a column defined directly on the custom activity table. A select-less read that
passes returns the listed columns. The table's own list may name only inherited columns, as on a hosted site; a list
with any other entry that is no column of the table's own (a navigation, an unknown name, the `_x_value` alias of a
column that is no lookup), or a `UseFieldsFromView` view without such a column, still refuses every request for the
table (403 `90040122`, `X-Sim-Error-Code: WebApiWildcardDeprecated`), as no capture shows a hosted site accepting it.
The existing wildcard exemption represents a site observation. Set `observed.webApiWildcardExpiresAt`
to the observed ISO UTC expiration instant to enforce the response change on the Mirage clock. Exemptions without a
timestamp retain the legacy site observation.

The site setting `Webapi/error/innererror` decides whether refusals carry `innererror`, as on every recorded site. With
`true` each refusal has one: it repeats the outer code and message with the error's `type`, and a Dataverse failure
(`9004010D`) has the Dataverse code and message without a type. Without the setting no refusal has one. No `observed`
setting is needed. The 404 of a missing row has none in either case.

Other portal-specific error text and anti-forgery behaviour have `observed` settings (default first):

- `webApiInnerError`: `all-errors` (default), or `dataverse-errors`, which limits `innererror` to Dataverse failures while
  the site setting is `true`. An early note names one such site; its recording is not kept. Before you set it, read the site
  setting and compare a refused column with a failed write on your site.
- `webApiCdsErrorMessage`: the outer message of a `9004010D` CDS error, `Common Data Service error occurred.` (every
  hosted capture) or `CDS error occurred.`.
- `webApiAntiForgery`: `decryption-401` (the default) or `cookie-mismatch-403` (see [token failures](#token-failures)).

A bind that is no readable reference answers 500 `9004010A`, and one to a missing row 404 `9004010D`, both without
`innererror`. A bind to another origin answers 400 `9004010D` with an inner message that names both addresses. The finding
has the reason in each case.

When more than one thing is wrong in a relationship write, the first of these checks that fails decides the answer. Recorded
2026-12-31 and 2027-01-01 in two runs, for a signed-in visitor with every right on the tables (replay suite
`portal-webapi/upstream-refusal-order`). One run on a site with the standard data model answered the same:

| Request                                 | First                                     | Then                             | Then                                        | Last                                 |
| --------------------------------------- | ----------------------------------------- | -------------------------------- | ------------------------------------------- | ------------------------------------ |
| `POST` to the `$ref` of a collection    | Unknown navigation: 400 `9004010A`        | No row in the address: plain 404 | No row in `@odata.id`: plain 404            | Navigation not listed: 403           |
| `PUT` of the `$ref` of a lookup         | Unknown navigation: 400 `9004010A`        | No row in the address: plain 404 | Lookup not listed: 403                      | No row in `@odata.id`: 404 with code |
| `DELETE` of a `$ref`                    | Unknown navigation: 400 `9004010A`        | No row in the address: plain 404 | No linked row in the address: 404 with code | The list is not asked                |
| `PATCH` or `POST` with an `@odata.bind` | `PATCH`: no row in the address: plain 404 | Unknown navigation: 403          | No row in the bind: plain 404               | Lookup not listed: 403               |

A visitor without every right gets the refusals of a bind in [this order](#rights-and-order-of-a-bind).

- "Plain" is the 404 `9004010D` without `cdscode` and `innererror`. "With code" has `cdscode` `0x80040217`, because Dataverse
  refused the request. Each 403 is `90040101` and names the navigation as sent.
- "Listed" means named in `Webapi/<table>/fields`. A list that holds only `_x_value` refuses a write like a list without the
  lookup.
- A `DELETE` of a pair of existing rows that are not linked answers 204 and changes nothing.
- A `POST` to a collection's `$ref` looks up the row in the address before it reads the body, and the row in `@odata.id` also
  under another host (one hosted site, 2026-12-31). With the body inside a JSON string
  (`webApiRequestBody: portal-classic`) the list comes before the row in `@odata.id`, whose 404 then has the code.

Not recorded: an unknown navigation together with a missing row in the address; a `$ref`, or an unknown navigation in a bind,
by a visitor without the rights; a `PATCH` or `DELETE` of a missing row by such a visitor, which Mirage answers with 404; a
`$ref` that names a column, or a navigation
in another letter case, for which Mirage asks the list; a `POST` to the `$ref` of a lookup, which Mirage checks like the
`PUT`; `ownerid@odata.bind` with a missing row, for which the list comes first; and an existing row under another host in a
`$ref`, which Mirage refuses with 400 `9004010D`.

Set API response headers through `observed.headers.webApi`. When a site uses different headers for successful primitive
`/$value` text reads, set the differing headers under `observed.headers.webApiValue`. These reads inherit all other Web
API headers. Counts, file downloads, empty responses and errors keep their existing headers. Permission checks, origin confinement and rejected-write atomicity are unchanged.
Deployment-specific plug-in behaviour belongs in explicitly registered external data packs and handlers.

When the platform provides a code, Mirage normally includes it in `error.cdscode` even with inner errors disabled.
A `$filter` literal of the wrong type, for example, returns 400 with `0x80060888`. Handle missing details as well.
Recorded 404 responses for missing rows and repeated deletes included `9004010D` without either `cdscode` or
`innererror`. The setting `observed.webApiCdsErrorCode: "innererror"` puts the code only in the optional inner error.
It requires site evidence and does not enable error details or change non-CDS errors.

An observed `webApiGlobalMetadataVersion` preserves the frozen organization's opaque numeric version string in API
responses. Without that evidence, Mirage derives a synthetic version from local mappings. Recapture this observation
after the site's metadata changes. Frozen row `versionnumber` values supply entity ETags independently.

A column list must name `_lookup_value` for OData selection, filtering and ordering of a lookup's value, and for reads
without `$select`, `/$count` and `$apply` of a table that lists the lookup (the default `"explicit-wire"`, as a hosted
site refused it on a Contact- and a Parent-scope table before any backend query). A logical lookup remains usable in
FetchXML, `$expand`, navigation paths and permitted navigation bindings; listing a wire read property alone does not
authorize writes. Imported eligible system-view lookup columns continue to enable their metadata-derived read
properties. `observed.webApiLookupFields: "logical-aliases"` keeps the former local model, which derives `_lookup_value`
from a listed logical name.

Liquid and portal Web API FetchXML resolve a generated `<lookup>name` column from the referenced row's current primary
name. A null lookup or a missing target leaves the column empty. The portal Web API applies its configured field list
to the display-name column and treats it as read-only.

On sites that filter by a generated lookup name but omit it from selected scalar results, set
`observed.portalFetchLookupDisplayProjection: omit-scalars`. Qualify this with an authored Liquid and portal Web API
query that selects the generated column directly and by alias. Use a known nonempty lookup name and confirm that
matching and nonmatching filters still give the expected rows. The lookup value and its own display annotation are
separate from the generated scalar. This setting applies to authored portal FetchXML.

Supported JSON-reader failures are formatted from the submitted
value and imported Edm column type. It preserves the stable OData exception and nested conversion cause while omitting
generated CLR stacks. Non-Web-API errors keep their
own diagnostics, and the finding always has the reason. Inner errors
still require the source setting; IEEE754-compatible Decimal strings and unobserved JSON grammar retain diagnostics
rather than assuming a hosted parser contract.

An explicitly registered trusted pack can supply evidenced reader-specific error suffixes (its `webApiErrorTemplates`;
see [captured error templates](data-packs.md#captured-error-templates)) under `observed.webApiErrorStacks:
response-template`. The suffix is appended to the inner message when the method and descriptor match
a trusted template. Payload errors use `POST` or `PATCH`. The scalar `/$count` selection error uses `GET` and
`{ kind: "count-select" }`, so it also needs `Webapi/error/innererror`. This is captured response emulation, separate from original CLR execution. It requires
immutable source and fresh-variation hashes and preserves exact CRLF bytes. Defaults, unsupported branches, SDK/flow
errors and write behaviour remain unchanged.

Forms post back to the page by default, with an optional local JSON transport. Mirage does not reproduce opaque ASP.NET
view-state or event-validation blobs. See [forms and lists](forms-lists-parity.md) for transport, validation and
persistence behaviour. Compare saved values and rendered results separately from transport details.

### Observed portal culture-parsed dates

The portal Web API takes month-first text for an instant column, as recorded: a write of `7/7/2025` answers 204. It accepts
`M/D/YYYY`, `MM/DD/YYYY`, English full or
abbreviated month names (`July 7, 2025`, `Jul 7 2025 3:04 pm`) and two-digit years, optionally followed by a 24-hour
time or AM/PM, beside ISO date-times, in a create and an update of instant columns. Two-digit years use a 2049 cutoff (`49` is
2049, `50` is 1950); `observed.webApiTwoDigitYearMax` (99 to 9999) moves it when the site's
culture or calendar differs. Calendar and clock components and the supported date range remain validated: day-first and
impossible dates (`2/30/2025`) remain errors. Direct datastore and SDK writes, query literals and native form parsing
keep their contracts. This is a bounded English month-first parser; it does not implement every .NET culture or infer one
from the browser locale. How a site in another language reads such text is not recorded.

A failed conversion answers "DateTime is less than minumum value supported by CrmDateTime. Actual value: …" (spelled as
captured) with the minimum .NET date (`01/01/0001 00:00:00`) , and a date below Dataverse's 1753 minimum the same
sentence with the parsed value.

Behaviour and display format are independent. UserLocal and TimeZoneIndependent columns return UTC instants even with
`Format: DateOnly`; the latter changes their formatted annotation only. Solution XML's `Format: date` and `DateOnly`
both select date-only presentation, while explicit UserLocal or TimeZoneIndependent behaviour still controls instant
storage. True DateOnly columns use the Edm.Date reader: ISO calendar dates (including unpadded month and day) are
accepted, whereas slash dates, timestamps, surrounding whitespace and impossible dates are rejected before persistence.
Fractions truncate to the platform's stored second precision without rounding into the next second.

These rules cover Web API input only. They do not implement the native date picker or form submission, or full error
text; the time zone of Liquid and portal query conditions is `observed.portalQueryTimeZone`
([observed query settings](#observed-query-settings)).

UserLocal formatted annotations can use project-owned `settings.formattedValueTimeZone: { evidence, rules }`, where
`rules` contains the Dataverse `timezonerule` bias, transition and effective-date fields. This explicitly configured
profile supports daylight saving and historical rule changes; the request formatter compiles it once and caches
transition boundaries by year. Without it, `timeZoneOffsetMinutes` remains the fixed-offset setting. TimeZoneIndependent
annotations and true DateOnly values never apply the UserLocal offset. The profile applies to formatted Web API
annotations only; it does not infer or change browser controls or query calendars. Rule fields follow Microsoft's
[timezonerule
reference](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/reference/timezonerule?view=dataverse-latest)
and [Windows transition/bias
definition](https://learn.microsoft.com/en-us/windows/win32/api/timezoneapi/ns-timezoneapi-dynamic_time_zone_information).

## Compare compiled portal grants

`comparePermissionModels(before, after)` from `paqvilo/mirage/fixtures` compares two full `buildPermissionModel`
results. Load each local source revision with its own selected metadata, settings and observed profile before compiling
it. The admin permission tree alone is insufficient: it omits resolved relationship descriptors and some role identities
used by the comparison.

```js
import { comparePermissionModels } from 'paqvilo/mirage/fixtures';

const report = comparePermissionModels(beforeModel, afterModel);
if (report.status !== 'unchanged') {
  // The external project decides whether these changes satisfy its policy.
  console.log(report.summary, report.changes, report.diagnostics);
}
```

The versioned JSON report has `domain: 'compiled-portal-table-grants'`, a `status`, counts by classification, changed
grant cells and diagnostics. A cell is an exact role ID, logical table and operation. Evidence lists contributing
permission IDs, source paths and resolved predicates; display names, record values and unrelated input properties are
omitted. Inputs are never changed.

Comparison ignores ordering, display-label changes, source-file moves and equivalent splits of the same grants. Parent
paths are compared structurally, including the inherited role association and the Read on the parent permission that
every right except Read needs. A global grant covers
the same cell's scoped grants. Adding a predicate to a union cannot reduce that union; removing it cannot expand it.
These provable inclusion directions are reported as `wider` or `narrower`. Independent directions produce `mixed`. This
describes potential grant coverage; no row is read, so the report does not assert that a newly reachable record actually
exists.

Different contact/account/parent predicates are not ranked by a guessed scope ordering. They produce `indeterminate`
unless exact predicate inclusion or a global grant proves the direction. Missing/ambiguous roles, unknown scopes,
unresolved relationships, disabled compilation errors, cycles and observed orphan profiles also prevent qualification.
Source-mode, association-policy, default-role, membership and persona/account changes are explicit diagnostics: the same
declared grant can reach different people under those changes.

This is a configuration comparison, not another authorization evaluator. It does not determine live/deployed access,
execute queries, combine page access rules or Web API enabled-column policy, or reproduce enhanced authorization's
additional Dataverse role checks. Use the existing runtime APIs and project acceptance fixtures for those layers. A
report with `status: 'indeterminate'` must not be treated as a successful no-widening assertion.

Inputs must be complete compiled models with known source mode, permission, role, membership, persona and diagnostic
arrays and a settings object. The helper bounds models to 10,000 permissions, arrays/grant cells to 100,000 entries and
parent paths to 64 levels. Both models share a 1,000,000-unit work budget, precharged for array sorting and nested role
lists before expanding grants; repeated references do not bypass it. Invalid shapes or excess bounds fail explicitly.
Projects own requirements such as which roles may access which tables.
