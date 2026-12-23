# Model-driven Lense Actions

[Model-driven Lense](../mirage/docs/model-driven-customizations.md#preview-the-same-code-with-lense) overlays selected
Solution sources on a native model-driven app with the same panel, source rows, Inspect view, X-ray picker and keyboard
controls as Power Pages Lense, plus an **Actions** tab.

## Shared panel capabilities

| Feature                      | Model-driven behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local / Online               | Local overlays exact declared resource mappings; Online passes native requests through. Switching reloads the owned app tab with GET. Nothing is deployed.                                                                                                                                                                                                                                                                                                                                                    |
| Live reload                  | Sources are watched while reload is paused; enabling Live reloads the owned tab on later saves. `--no-reload` starts paused: a save is read again but the tab is not reloaded, and the start-up line says so.                                                                                                                                                                                                                                                                                                 |
| Overrides, counts and search | Applied counts belong to the current source revision; unobserved and paused resources stay distinct. Explore searches declared resources, forms and command sources.                                                                                                                                                                                                                                                                                                                                          |
| Diff, Git baseline and scope | Edited markers and changed scope use the pinned Git HEAD of each source root; Pin HEAD updates it. Edited means what Git reports as changed (modified, added or untracked), as in portal Lense; a source Git ignores is marked **Git ignores this file**, is not counted as edited and cannot use changed scope. Diff reads only the selected native script or stylesheet (including a `text/jscript` answer) through the signed-in owned frame and compares the original local bytes, without debugger maps. |
| Native comparison limits     | Decoded native reads stop at 3 MiB (compressed responses included) and are abandoned after 30 seconds without an answer. Comparison bytes stay in memory within a 16 MiB session budget. Non-text resources and API, authentication and shell routes are refused. Equality is unknown until observed, and a navigation or source revision invalidates an in-flight result. The line diff normalizes BOM and newlines; raw-byte differences are reported separately.                                           |
| Inspect and X-ray            | See [selection evidence](lense.md#selection-evidence). DOM `data-id`, table-only and duplicate command matches do not establish ownership. Passive inspection does not read record IDs or field values.                                                                                                                                                                                                                                                                                                       |
| Issues and Activity          | Owned-page errors, failed requests, source diagnostics, saves and mode switches use the shared views. Clearing a list does not repair its cause.                                                                                                                                                                                                                                                                                                                                                              |
| Panel controls               | Shared drag, resize, collapse, search and progress controls; **Alt+Shift+L** hides, **Alt+Shift+P** opens, **Alt+Shift+O** switches source mode.                                                                                                                                                                                                                                                                                                                                                              |
| Portal-specific content      | Liquid, portal snippets, page languages and portal personas have no model-driven equivalent. Deployment requirements stay diagnostics; Lense does not upload or publish.                                                                                                                                                                                                                                                                                                                                      |

Ownership in a native app: a documented native API association with a control's outer frame can establish its owner; DOM
`data-id` matches, navigation context and a sole exported form remain candidates and do not identify the children of
that frame. Mirage can establish exact ownership through its own bindings to the rendered node. Local source is checked
independently and updates when the relevant metadata loads. PCF details separate exported configuration from an observed
constructor and mount; a loaded bundle proves neither. Configured mappings do not prove a resource executed.

### Targets and agent sessions

The environment selector offers only declared model-driven targets; selecting does not navigate, and REAL DATA targets
ask for confirmation. Switching to another target origin retires the previous agent identity (its token is refused and
its discovery file removed) and opens a new one with its own id, token and printed discovery path. Baselines, mode, Live
and panel preferences are kept per target; native comparison bytes are released and equality becomes unknown again.

Authentication redirects are intermediate states and are never intercepted. Leaving the target origin (for example for
sign-in) suspends the agent session with its id, token and discovery file unchanged: `agent status` reports
`inspection.suspended: true` with no pages, page routes answer `409 session_suspended`, and Stop still ends the session.
Returning to the same origin resumes it and records `page-entered-origin`; requests the page makes before the inspector
reattaches are not listed.

The browser is chosen as in [which browser profile](lense.md#which-browser-profile). With `--project` and no catalogue,
the default toolkit profile belongs to the project: it sits under `.paqvilo/profiles` beside the project file
(`mirage.project-local` for `mirage.project.yml`), apart from any portal catalogue profile. `model-driven dev` prints it
on its `browser` line (`msedge; toolkit profile mirage.project-local`). A new profile stops on the Microsoft
Entra sign-in page (`agent status` reports `inspection.suspended: true` with reason `non-target-origin`): sign in in the
headed window; as for portals, Lense keeps the app host's cookies in the profile's session file. Microsoft Entra can ask
again depending on the tenant's session settings: without a persistent browser session a new browser session gets a
sign-in prompt, and a Conditional Access sign-in frequency policy can require reauthentication
([Microsoft Entra session lifetime](https://learn.microsoft.com/entra/identity/authentication/concepts-azure-multi-factor-authentication-prompts-session-lifetime)).
A signed-in project profile stays signed in across `model-driven dev` runs.

Actions use the signed-in native environment. Results stay in the panel until dismissed, the native page or target
changes, or the session ends. Favorites and recent action names contain no record values; agent status, events and
snapshots never include action results, command code or the selected request identity.

## Declared environments

Targets are declared in a Mirage project file (`version: 2`, `runtime.kind: model-driven`, with its `solutions`; see the
[complete project file](../mirage/docs/model-driven-customizations.md)). Reuse project references for environment names
and origins, then opt each model-driven target in:

```yaml
version: 2
runtime:
  kind: model-driven
solutions:
  - id: app
    path: ./solutions/Example
references:
  - id: development
    name: Example app
    environment: Development
    origin: https://development.example.invalid
    default: true
  - id: review
    name: Example app
    environment: Review
    origin: https://review.example.invalid
modelDriven:
  trustedExtensions: true
  targets:
    - reference: development
      startPath: /main.aspx
      resourceMap: ./mappings/development.json
    - reference: review
      startPath: /main.aspx
      resourceMap: ./mappings/review.json
      caution: true
```

```sh
paqvilo lense model-driven dev --project project.yml --env development
```

`dev` is the default action, so `paqvilo lense model-driven --project project.yml` runs it. `inspect` reads the same
sources offline and prints a summary: resource counts, the selected target, client event registrations, the resources
that need a resource mapping and any diagnostics; `--json` prints the full report.

Without `--env` the default reference is selected. A reference is not a model-driven target unless listed under
`targets`. Each target's resource map (relative to the project file) binds only exact paths on its own origin; no
origin, app URL or native cache path is guessed. Only the selected target is activated or observed. `--url` targets one
explicitly supplied origin; `--path` and `--resource-map` override only the initial target. An HTTP origin is accepted
only on loopback (`localhost`, `127.0.0.1`, `[::1]`), from `--url` or for a reference listed under `targets`. These
declarations authorize local overlays, not deployment or live record writes; after a switch, confirm sign-in and the
account (a login page is not application proof).

## Available actions

Open **Actions > Built-in** to see what the current page supports. Expand **Not available here** to learn why
an action is missing. For example, a record action may require a saved form. Search includes unavailable actions.
Use the star to keep favorites, **Recent** to revisit a run and **Hidden** to restore actions you hid in this browser.
Open tabs keep each other's changes to these lists.

1. Select **Run**. If inputs appear under the row, fill them in and select **Run** again.
2. Read the result in the view that ran it (Built-in, Identity or Custom). In **Saved record fields**, choose
   **Show empty** to include fields with no saved value. **Environment and user** lists only values the app reports.
3. **Close** folds the result. **Reset** reverses changes made by **Logical names**, **Form overrides**,
   **Autosave guard** or **Pin to side pane**. Its tooltip names the change. **Activity** records runs and resets.

**Stop waiting** stops the panel waiting for a result. The action can still finish in the app. Check its effect
before you run it again.

**Logical names** replaces field labels with their logical names. Point at a name to see the display name,
or click to copy it. With X-ray active, picking a name selects the field it labels.

| Group     | Actions                                                                                                                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect   | Logical names (clickable, removable), changed fields, choice values, record ID and URL, saved record fields, table processes (workflows, business rules, flows, actions, bound custom APIs), environment and user, identity and acting-as privilege  |
| Open      | Record by ID, new record, table list, record Web API, form editor, security, solutions, solution history, system jobs, processes, mailboxes, app home, Advanced Find, legacy mobile client, environment administration (Power Platform admin center) |
| Workflows | Form overrides and restore, refresh subgrids, prepare clone, discard and refresh, autosave guard, pin to side pane and close it, find users                                                                                                          |
| Diagnose  | Forms monitor, command checker, performance center, disable form handlers, business rules or form libraries, dark theme, reset diagnostics; each reloads; on a dirty form a browser confirm asks first                                               |
| Identity  | Act as another user for this tab's Web API requests ([request identity](#request-identity))                                                                                                                                                          |
| Custom    | Your own JavaScript commands ([custom commands](#custom-commands))                                                                                                                                                                                   |

Results are limited to 200 rows with bounded values; native reads stream and cancel above 2 MiB, and server pagination
may hold more records. External maker/admin destinations use the environment ID from the native context; unsupported
cloud endpoints stay unavailable.

## Form workflows

**Form overrides** snapshots visible, disabled and required states before changing them. **Reset** reverses this session's
changes. A control the app refuses to change (Mirage does not render header and footer controls) is skipped and named in
the result by its display name, for example "3 header fields can't be changed here: Status, Budget, Remaining". An action that fails part way reverts the changes it had made. Navigating to another record or form, or
stopping Lense, removes owned labels and save handlers and restores owned adjustments. Server permissions still apply.

**Prepare clone** checks create eligibility, copies supported scalar, choice, date and single-lookup values from the
draft (keeping zero and false, excluding primary IDs and system-managed values) and opens an unsaved native create form
in a new window. Native main forms give no opening-success callback, so Lense reports the request and shows a late
failure only while its result is current. The user saves through the app. In a local Mirage simulation Prepare clone is
unavailable (Mirage opens no prefilled form), and **Open by ID** and **New record** open in the same tab.

**Refresh subgrids** is available only on a form with a subgrid that a script can refresh.

**Discard and refresh** refreshes without Save. On a dirty draft the native app shows its own **Unsaved changes** prompt
(Lense adds none): **Discard changes** discards the draft, **Save and continue** saves it first, and closing the prompt
keeps the draft. The refresh is a native page change, so the panel then reports that previous results were cleared.
While that prompt is open, form autosave can still save the draft; use **Autosave guard** to block it. Browser
confirm and before-unload dialogs in an interactive app tab wait for your answer. In a headless browser launched by
Lense, a confirmation is dismissed but a before-unload dialog is accepted, so navigation can discard a draft.
Lense records an agent `dialog` event. **Autosave guard** blocks only save mode 70. Save and Save & Close stay available.

## Request identity

**Find users** reads enabled Dataverse users that have a Microsoft Entra object ID, application users
included, so an existing application user with a limited security role can stand in for another person without a new
tenant account. Starting requires that object ID, a fresh eligibility read and the signed-in user's
`prvActOnBehalfOfAnotherUser` privilege (a role name never substitutes). While the **Acting as** banner is active, later
`/api/data/v<major>.<minor>/` requests from the owned tab, including the app's own `Xrm.WebApi` calls, carry
`CallerObjectId`; explicit caller headers are kept, and other tabs, origins, assets and authentication requests are
untouched. Full navigation, **Stop** or stopping Lense clears it for future requests only; refresh native data to see
the change.

This is Web API impersonation, not a sign-in: the native shell and cached UI keep the signed-in account, and Dataverse
enforces the intersection of both users' permissions
([Microsoft's impersonation contract](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/impersonate-another-user-web-api)).
A request the acting user lacks a privilege for is refused with the native missing-privilege error. `WhoAmI` keeps
returning the signed-in user while the identity is active, so it does not show who a request ran as; a record created
under the identity names the acting user in `createdby` and the signed-in user in `createdonbehalfby`.
**Identity and acting-as privilege** reports the signed-in user's privilege, not the acting user.

## Custom commands

Commands are stored in this browser for the current origin. Choose **New command**, enter a label and JavaScript,
then **Save**. **Run** passes native `Xrm` and a cooperative `signal` to your code. A command can return a value
or a Promise. The result keeps the label of the command you ran, even if you switch commands while waiting.
**Delete** asks you to **Confirm delete**. Press **Escape** to cancel the deletion and keep editing.
**Export** includes saved commands. Save edits first to include them in the file.

Saving in another tab keeps changes to other commands. If both tabs change the same command, your draft stays
open. Choose **Save a copy** to keep both versions, or **Load saved version** to replace your draft. If the other
tab deleted the command, you can save a copy or discard the draft. This also holds when both tabs save at the same
moment. For that, the last save is kept a second time in the browser's Cache storage. To remove all saved commands,
delete them here or clear the site data of the origin, not only its local storage.

**Import replaces saved commands and discards drafts.** Save any drafts you want to keep and use **Export**
before importing. Import validates the entire version 1 JSON document (up to 4 MiB and 50 commands) without
executing the code. If the saved list has changed in another tab, import stops so you can review the list first.

If browser storage is unavailable or contains invalid command data, changes stay in the current panel.
Invalid data is left untouched. Use **Export** to keep a copy before you reload or leave the page.

Commands are trusted JavaScript in the live app and can write data. The wait limit stops Lense waiting and signals
abort; it cannot cancel page JavaScript or a request already sent. Reloading the document retires remaining page code,
and late output is suppressed.

## Implementation boundaries

A fixed registry validates actions and parameters. Dispatch checks the owned main frame, exact origin, session token and
request identifier and returns acknowledgements only. Record and form identity is read in the browser after an explicit
action, and asynchronous results are rejected when the target or session changes. Passive inspection never calls
attribute-value or record-ID getters.
