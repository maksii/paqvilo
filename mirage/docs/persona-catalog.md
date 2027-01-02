# Persona catalogues and isolated setups

A catalogue describes **which contact to test and why**. Contacts, parent accounts and exported web-role memberships
remain the identity source: catalogue metadata never creates records or grants permissions. A pack's `personas` array is
a separate, older field and keeps its meaning. Web-role memberships come from data, through a preset's or a dataset
fragment's `personaRoles` (see [data packs](data-packs.md)), never from the catalogue.

## Version 1 contract

`personaCatalog` is a data property on a registered pack, a preset body, or a `dataset()` fragment. All use the same
schema. `validatePersonaCatalog(value, 'Data pack my-pack')` from `paqvilo/mirage/packs` returns a detached value or
throws an error with code `InvalidPersonaCatalog` whose message names the source and field. Version 1 and these helpers
are part of the [public API](../../docs/public-api.md#persona-catalogues).

```js
const personaCatalog = {
  version: 1,
  groups: [{ id: 'review', label: 'Review', order: 10, subgroups: [{ id: 'own', label: 'Own records' }] }],
  personas: [
    {
      key: 'reviewer-own',
      contactId: '11111111-1111-4111-8111-111111111111',
      label: 'Reviewer with own records',
      group: 'review',
      subgroup: 'own',
      tags: ['reviewer', 'own'],
      description: 'Reviews own synthetic records.',
      order: 10,
      startPath: '/reviews/',
      context: 'alternate',
      extensions: { 'my-pack:fixture': { revision: 2 } },
    },
  ],
  contexts: [
    {
      id: 'alternate',
      label: 'Alternate configuration',
      deploymentProfile: { profile: 'test', enabled: { pages: true } },
      environmentVariables: { sample_Enabled: true },
      portalOverrides: { snippets: { 'Home/Welcome': 'Local fixture' }, settings: { 'Feature/Preview': 'true' } },
      browser: {
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        viewport: { width: 1280, height: 800 },
        colorScheme: 'light',
      },
    },
  ],
  scenarios: [
    {
      id: 'review-own',
      label: 'Review own records',
      group: 'review',
      persona: 'reviewer-own',
      context: 'alternate',
      startPath: '/reviews/',
    },
  ],
};
export default {
  id: 'my-pack',
  name: 'Synthetic fixtures',
  description: 'Project fixtures',
  matches: ({ portal }) => portal?.website?.name === 'Synthetic site',
  personaCatalog,
  presets: () => ({}),
};
```

| Field              | Rules                                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top level          | `version: 1`, required `groups`, `personas` arrays; optional `contexts`, `scenarios`. Empty arrays are valid. Unknown fields fail.                                                                                  |
| IDs and keys       | Lowercase letters, digits, dots, underscores, hyphens; start with a letter/digit. Unique within each collection; subgroup IDs unique within a group.                                                                |
| Groups             | Groups and subgroups require `id` and `label` (1–60 characters). Both accept an optional `hint` (1–160 characters) and integer `order`. Only groups can contain `subgroups`.                                        |
| Personas           | Required `key`, GUID `contactId`, declared `group`; optional `label` (1–80), declared `subgroup`, `tags`, `description`, `order`, `startPath`, declared `context`, `extensions`. GUID matching ignores case/braces. |
| Tags / description | Up to 20 lowercase alphanumeric/hyphen tags, each 1–40 characters. Plain-text description up to 500; card shows its first line. HTML is escaped.                                                                    |
| Ordering           | Integer `order`, default 1000; then label and stable ID/key. Other contacts follow catalogue groups.                                                                                                                |
| Navigation         | `startPath` starts with `/`; external URLs, protocol-relative paths, backslashes and control characters fail, also when percent-encoded. Query/fragment supported.                                                  |
| Scenarios          | Required `id`, `label`, declared `group`, `persona`; optional `description`, `order`, declared `subgroup`, `context`, `preset`, `startPath`.                                                                        |
| Extensions         | Personas/contexts accept namespaced keys (`my-pack:fixture`) containing finite, acyclic JSON up to 32 levels deep. Mirage returns this metadata without executing it.                                               |

Contexts accept `id`, `label`, `description`, `order`, `deploymentProfile`, `environmentVariables`, `portalOverrides`,
`preset`, `startPath`, `browser`, `extensions`. Profile selection references an **already configured** profile ID, with
optional boolean `pages`, `environmentVariables`, `connectionReferences` flags under `enabled`. Omit it to inherit;
`{profile:null}` disables selection, subject to required sections. It cannot supply arbitrary file paths.

Variables map names to typed JSON. Snippet/settings overrides map names to strings or `null` (remove). Contexts cannot
override roles/access rules. Browser options accept valid locale/time zone, viewport width/height 1–16384, and `light`,
`dark`, `no-preference` colour scheme. The browser testing helper applies these options; ordinary tab navigation cannot
change browser locale or viewport.

## Storage and precedence

- A preset supplying a catalogue replaces state metadata. One without it preserves the existing catalogue. Dataset
  fragments add entries by key/ID and existing state wins by default. Group subgroups merge by ID. An
  [additive dataset fragment](data-packs.md#additive-dataset-fragments) can set `groupMetadata: 'slice'` to update
  the labels and supplied hints of matching groups and subgroups.
- Matching pack catalogues apply to every state. State entries win; among packs, the first registered definition wins.
  Conflicting contact IDs for a pack key produce `PERSONA_CATALOG_KEY_CONFLICT`.
- Missing pack contacts increment `skipped` silently. Each missing/inactive state contact produces
  `PERSONA_CATALOG_CONTACT_MISSING`.
- Active uncatalogued contacts appear under **Other contacts**. One contact may have several keys for different
  configurations/scenarios.

Each authored catalogue declares its referenced groups/personas/contexts. `mergePersonaCatalogs(primary, fallback)`
merges without mutating inputs. Pass `{ groupMetadata: 'slice' }` as a third argument to prefer display text from
the second catalogue. State catalogues survive restart and state export.

## Picking and management

Sign-in renders groups/subgroups and submit buttons on the server and works without JavaScript. With a catalogue,
`/_sim/#access` uses the same picker for browser identity and a chooser dialog for **Contact personas**. Without one,
the existing list/select UI remains.

**Save contact roles** changes only the selected contact. Choosing another contact in the list discards the previous
contact's unsaved role choices. If another tab changes the same contact's roles, select **Refresh** to review your
draft. Note your intended changes, select **Use saved roles**, then reapply your edits and save. If the contact was
deleted, choose another contact before editing roles.

Search ignores accents/case and AND-matches terms across label, contact name, key, email, account, roles, group/subgroup
labels and hints, tags and full description. Facet values combine with OR within a facet and AND between facets. Counts exclude
duplicated Default/Pinned/Recent cards. **Has web roles** hides entries without effective roles. Share filters as
`#access?q=reviewer&tag=own&role=Reviewer`.

Pin cards with the star. Five recent choices are remembered per browser/source. Open tabs keep each other's pins. The configured default appears first in
a Default row and in its own group. Selecting a browser persona does not change another visitor's session.

Expand **Persona catalogue & local runtimes** to edit personas, groups/subgroups, contexts and scenarios. Editors offer
profiles, typed variable maps, snippet/setting maps and browser options. Customizing pack metadata copies the entry and
required references into state. Removing an override reveals the pack entry beneath it. Invalid references fail
validation. Import replaces state metadata; Export writes the effective catalogue. Reset removes only state metadata.
Saves use a catalogue digest; concurrent edits require a reload before saving.

On the portal address, `/_sim/sign-in?persona=reviewer-own&returnUrl=/reviews/` presents one persona and a sign-in
button protected by the portal token. GET never establishes a session; without `persona` it answers 400
(`The persona parameter is required.`), and an unknown key answers 404. This shortcut works even
when the source site disables native local login.

An unknown persona is refused with the closest keys and up to 20 of the available ones. This applies to
`defaultPersona` of a startup profile, the sign-in link, the administration API and `createPersonaSession`. A persona
that a catalogue declares, while its contact row is missing or inactive, is not called unknown: the refusal names the
catalogue and the contact ID. Add or activate the contact with a startup preset or a dataset of the profile.

`paqvilo mirage inspect` checks the `defaultPersona` of every startup profile of a Power Pages site against the personas
that the data packs, the saved state and the profile's preset and datasets declare. An unknown one fails with the same
message and the code `configuration_error`. When one of those cannot be read offline, such as a preset that only a start
can build, the report has the warning `STARTUP_PERSONA_UNCHECKED` instead. A persona also needs its contact row, which
only a start checks.

In a project with several portals, inspect refuses a persona only when none of the selected portals (`--portal`, else
all of them) declares it. When only some of them lack it, the report names each one in the warning
`STARTUP_PERSONA_UNKNOWN_IN_PORTAL`, because a start of the profile that runs that portal is refused.

## Isolated contexts and scenarios

A context, or a scenario with a preset, starts a local runtime from a consistent snapshot of the parent and applies
preset, profile and overrides to that copy. The snapshot includes the parent's record pages, file bytes, keys and
caches ([copy a state](state-storage.md#copy-a-state)). It has its own cookie, state and loopback origin; live forwarding/writes are
disabled on launch. Parent state/source files stay intact. If the preset removes the selected contact, launch fails and
the new copy is disposed.

A copy keeps the [simulation level](simulation-levels.md) of its parent, with the same refusals. It opens with the parent's
current records and never reads or writes a pack DATA file: in `simulation` and `deep` its edits go to its own state
file, in `dry-run` they stay in memory and no file is made for it. Therefore the preset of a context also replaces the
rows of tables that a DATA file owns, in the copy only. File bytes and keys that a parent without a state file holds in
memory are not copied.

The same context definition and `instanceKey` reuse a runtime and its edits, even when the persona or scenario start
page differs. Scenarios without a context keep their own copies. Different keys/setups use separate copies. Definition
edits produce a new copy on next launch. Use unique keys for independent tests; share a setup among cookie-isolated
visitors. Context resolves scenario → persona; preset resolves scenario → context; start page resolves explicit return
URL → scenario → persona → context → `/`.

The default maximum is four copies. Configure `sites.<id>.mirage.personaContexts: {maxInstances:2}` (also under
defaults), or `createSimulator({personaContexts:{maxInstances:2}})`. Range 0–32; zero disables launches. A Mirage
project file has no `personaContexts` key (a version 1 file ignores one). `paqvilo mirage dev` or `mirage start` with
`--project` takes the setting from the catalogue site that `--site` selects, else from the catalogue's default site when
its `mirage.project` is that project file, else from the one site whose `mirage.project` is that file; `--config` alone
selects no site, and without a site the default of four applies. When several sites map the project and none is
selected, the command fails with `Sites <a>, <b> all map the project <file>; choose one with --site <id>.` A direct
`mirage serve --project` takes the setting only from the site that `--site` selects (in `--config` or
`./paqvilo.config.yml`), for every portal of the project. **Stop and discard** resets a copy; relaunch snapshots the
current parent. Children cannot start nested copies. Return to the parent to switch setup. Parent shutdown removes owned
copies. Temporary copies do not survive parent restart. If stopping a child fails, its status remains `stopping`; retry
Stop to finish cleanup. It cannot be reused while stopping. Other owned children still close if one fails. Their files
stay under the project's ignored `.paqvilo/persona-runtimes/` folder. Children follow the parent's source-watch setting;
source refreshes preserve each copy's local data and configuration overrides.

Copies share the Node process: configuration/data are isolated, CPU/heap are shared. Startup scales with dataset size
and each copy has rows, settings and sources of its own. Only text is shared, which no write can change: what a copy
adds to the heap is a fraction of its state ([sizes](runtime-performance.md#table-sizes-and-heap)). For millions of rows, share setups, keep the instance limit low, and run
separate Mirage processes/state files for independent CPU workers. Ordinary visitor sessions do not copy data. Snapshot
writing streams without one whole-state JSON string.

## API and testing

`GET /__sim/api/personas` preserves identity/permission/web-role/membership fields. With a catalogue it adds
version/enabled, joined personas, groups/subgroup counts, other/total/skipped/diagnostics, contexts/scenarios, effective
`catalog`, `stateCatalog`, `catalogDigest`, source `scope`, session and owned runtimes. Without one, `personas` keeps
the legacy shape. Under a [startup profile](data-packs.md#startup-profiles) with `personaGroups`, the report lists only
those groups, and `groupFilter: { showingAll, hidden }` counts the hidden personas; `?personaGroups=all` lists all of
them (`sim.personas({ allGroups: true })`). A key or scenario works whether or not its group is listed. Catalogue values are local admin data; do not put secrets in fixture catalogues.

| API                                       | Operation                                                                                                                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /__sim/api/persona-catalog`          | `{catalog,expectedDigest}` validates/saves state metadata.                                                                                          |
| `DELETE /__sim/api/persona-catalog`       | `{expectedDigest}` resets state metadata.                                                                                                           |
| `POST /__sim/api/personas/launch`         | `{personaKey}` or `{scenario}`, optional `instanceKey`, `returnUrl`; returns actual origin/path/identity/browser options and sets the local cookie. |
| `GET /__sim/api/persona-runtimes`         | Lists owned copies and the limit.                                                                                                                   |
| `DELETE /__sim/api/persona-runtimes/<id>` | Stops/discards an owned copy.                                                                                                                       |

Writes require the administration token in `x-sim-csrf` (`csrf` of `/_sim/api/status`, or `simulator.csrf`); without it
they answer 403. `connectRuntime` handles it:

```js
import { connectRuntime, createPersonaSession, createPersonaBrowserContext } from 'paqvilo/mirage/testing';
const sim = await connectRuntime({ config: './paqvilo.config.yml', site: 'demo' });
const report = await sim.personas();
// sim.savePersonaCatalog(catalog, {expectedDigest:report.catalogDigest});
const visitor = await sim.createSession({ personaKey: 'reviewer-own', instanceKey: 'run-42' });
try {
  await visitor.request(visitor.persona.path);
} finally {
  await visitor.close();
}

const opened = await createPersonaBrowserContext(browser, {
  origin: sim.origin,
  scenario: 'review-own',
  instanceKey: 'browser-run-42',
});
try {
  const page = await opened.context.newPage();
  await page.goto(opened.url);
} finally {
  await opened.context.close();
}
```

`createPersonaSession` accepts `{config,site}` or `{origin}` directly. The `connectRuntime` client also has
`launchPersona`, `personaRuntimes`, `stopPersonaRuntime`, `savePersonaCatalog` and `resetPersonaCatalog`; a stale
`expectedDigest` fails with `PersonaCatalogConflict` (409). Closing a visitor/browser context leaves shared copies
running; stop owned test instances through the parent or close the parent. Testing descriptions exclude identity cookies
and expose persona extensions as `visitor.persona.extensions` for project automation.

## Identity-provider and Lense pickers

The local external identity provider reads the owning runtime's effective catalogue. It shows labels, contact names,
descriptions, role/tag/account facets, ordered groups/subgroups, Default, Other contacts, and browser-local
pinned/recent choices. GET search works without JavaScript; JavaScript updates results and the URL while preserving the
search input. Search is case/accent insensitive, folds ø/æ/œ/ß/đ/ł, and ANDs terms and facets while ORing values inside
one facet. Supported parameters: `q`, `group`, `subgroup`, `role`, `tag`, `account`, `hasRoles`; repeated values select
multiple options.

Responses show 50 matching personas per page; Show more/Previous preserve filters and the authorization request. A group
that the page cuts says how many of its personas it lists (`16 of 26`) and links to all of them, as does a group whose
personas are all on another page. With JavaScript, opening such a group loads its first 50 personas in place. A group
counts and lists its personas without the ones shown above as Default, Pinned or Recent, and is left out when none
remain.

Filter menus start collapsed, and GET responses with active facets expand them. Without an active search or facet,
groups above 25 matches start collapsed.

One POST form owns existing-persona buttons; a separate form owns registration so Enter creates the entered identity.
Protocol fields are never repeated per persona. Each identity card explains the session effect. Contexts remain explicit
isolated setups in the full picker; selecting an identity at the provider does not silently apply its configuration.

New user follows the site's registration and provider switches. `prompt=create` exposes a forced registration test;
`newUser: never` still suppresses it. Forced choices name the settings that may reject the callback. Forged creation
POSTs are checked server-side.

Configure the local chooser in catalogue site or default Mirage settings; a runtime started with `--project` applies
them under the same conditions as [`personaContexts`](#isolated-contexts-and-scenarios). Only these keys are accepted;
`title` and `description` are at most 500 characters, `accentColor` is a six-digit hex colour, and the defaults are
`newUser: auto` and `presentation: page`:

```yaml
mirage:
  identityProvider:
    newUser: auto # auto | always | never
    presentation: dialog # page | dialog (same-origin presentation)
    title: Choose a test operator
    description: Select the identity for this browser session.
    accentColor: '#315bd5'
    head:
      stylesheets: [./local/identity.css]
      scripts: [./local/identity.js]
```

Head assets resolve relative to the catalogue/project root, must remain inside it even through symlinks, and are served
on the local provider under reserved paths. CSS custom properties `--persona-accent`, `--persona-surface`,
`--persona-border`, `--persona-muted` and stable `chooser-*` classes support branding and layout. Scripts are explicitly
trusted project code. These settings/assets stay local and never change exports or a connected provider. Dialog
presentation retains the provider's separate origin and frame protection. The display button switches between a bounded
dialog layout and a full page. Credential/MFA simulation is outside this chooser.

Lense Tweaks uses the same catalogue and indexed search rules, renders 50 results at a time, lists pinned, recent and
default personas once before the catalogue groups (pinned and recent choices are kept per browser), signs in from each
persona row, and links to the full management picker. Catalogue scenario choices name the persona, start page
and isolated-setup effect. Opening one prepares the local setup and completes the portal's own sign-in flow before the
start page. Uncatalogued contacts retain a searchable fallback.
