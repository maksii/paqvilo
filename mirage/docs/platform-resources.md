# Platform resources

Mirage serves local equivalents of the platform clients, styles and resources a page kind needs, in their page-kind
order: compatibility modules for form and grid controls, Bootstrap plugins, date formatting, accessibility, portal
objects and service endpoints. They derive from reusable platform contracts; third-party packages and fonts keep their
upstream licenses. Capturing a signed-in reference's assets is a separate, explicit operation.

With `confinePortalPages: true`, Mirage maps script and stylesheet references under
`https://content.powerapps.com/resource/powerappsportal/dist/` to the same loopback paths when the platform manifest
recognizes the bundle. This preserves query strings and uses the existing local or captured provider. Other origins,
unknown bundles and URLs inside authored script text stay unchanged and remain subject to the page's content security
policy. Disable confinement to inspect the original tags under the site's own policy.

## Elements of the page shell

Pages that use the website header and footer get the platform's shell elements, whatever the data model:

| Element                                                     | Where                                                     | What a page script gets                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `form#liquid_form`                                          | Pages with a basic form, multistep form or code component | The form that native buttons post. A page with only a grid list has none, as online                  |
| `__VIEWSTATE`, `__VIEWSTATEGENERATOR`, `__EVENTVALIDATION`  | Inside that form                                          | Fields with local values. They are not ASP.NET state: a script can post them back, not read them     |
| `div#offlineNotificationBar`                                | Every page                                                | The hidden offline message                                                                           |
| `div#pp-native-controls-react-root`                         | Every page                                                | An empty element, as in the hosted response                                                          |
| `/_services/entity-subgrid-data.json/<website id>`          | Address in the subgrid's markup                           | Rows for a POST with the grid's signed configuration and the anti-forgery token                      |
| `/_services/entity-lookup-grid-data.json/<website id>`      | Address in the lookup dialog's markup                     | The same for the lookup dialog                                                                       |
| `/_portal/quickform-template-path/<website id>`             | Source of a quick view frame                              | The quick view document, with `form#content_form`                                                    |
| `/xrm-adx/js/crmentityformview.js`, `/js/jquery.blockUI.js` | Pages with `form#liquid_form`                             | Local equivalents of the platform scripts. `crmentityformview-datetime.js` is added for date columns |
| `dist/app.bundle-….js`                                      | Every page                                                | The page parts that the platform's script starts, listed below                                       |

A script ahead of the site's header defines the globals that the hosted layout defines there, before any script of the
site runs: `isPortalUserLoggedIn`, `DisableCkEditor`, `enableOmniChannelWidgetWithSiteCopilot`, `isPvaBotAuthenticated`,
`CSPSettings` (with the page's script nonce) and `FabricConfig`. `isPortalUserLoggedIn` is the text `'True'` or `'False'`,
so compare it with a text: `if (isPortalUserLoggedIn)` is always true, also online. Both values are
recorded. The globals of the site's chat bot (`botConfig`, `botTitle` and others) and of the
platform's telemetry are not defined: no bot and no telemetry runs locally.

The local equivalent of the app bundle starts these parts on a page that has their markup: the filter of the search form
(`.btn-select`, `.dropdown-submenu`, `data-query`), the active entries of a menu (`data-state="sitemap"`), dates in `time`
and `.vevent` elements, the message of the cookie `adx-notification`, the boxes of an address field, `data-badge`,
`.shopping-cart-status` and `.collapsible_panel`. Escape closes tooltips, then dialogs; a closed dialog returns the focus.

`/js/jquery.blockUI.js` answers 406 without content to a request that accepts only `text/html`, as both recorded sites did.
A script element accepts every type and gets the file.

Not simulated: the ASP.NET AJAX page request manager (`Sys.WebForms`), so a postback reloads the page.

A page template with **Use Website Header and Footer** turned off renders only its web template: no shell element, no
`form#liquid_form` and no form script. Microsoft Learn names that setting for read-only pages
[without lists or forms](https://learn.microsoft.com/power-pages/configure/embed-website#step-3-handle-headers-and-footers).
Turn it on for a page with a form.

## Web files without content

An export can list a web file without its content (`webfile-missing`), or have its file with 0 bytes. `capture-web-files`
copies such files from the reference site of the selected environment. `--list` shows the first as `missing` and the second
as `empty`:

```sh
npx --no-install paqvilo mirage capture-web-files --config ./paqvilo.config.yml --site portal --env test --list
npx --no-install paqvilo mirage capture-web-files --config ./paqvilo.config.yml --site portal --env test
```

- A web file that a [correction](corrections.md#records-that-the-export-lacks) of the active deployment profile creates without
  content is listed too, such as one that only the hosted site has.
- It requests only the listed missing files of that site, with GET. `--path /PATH` (repeatable) selects some of them.
- Requests are anonymous. For files that need a sign-in, `--cdp URL` uses the signed-in browser that you opened with a
  loopback debugging port. No cookie or token is stored.
- The address of an environment with `caution: true` is refused, whichever site or environment of the catalogue names it.
- A project file (`--project`) has no caution setting. The command then looks its address up in the catalogue of
  `--config`, or else in `paqvilo.config.yml` beside the project file and in the current folder. Without a catalogue its
  first line of output says that nothing tells whether the address holds real data (`notice` with `--json`).
- For a file that is empty in the export, an empty answer confirms it: the status is `unchanged`, and nothing is stored.
- Any other empty answer, a redirect, a sign-in or HTML page and a file above 128 MiB are refused and reported as failed; the
  exit code is then 1.
- Files go to `captured-web-files` beside the runtime's state file, under the ignored `.paqvilo/`, never into the export.
  The manifest there records path, size, SHA-256 and content type, without query values. Each address has files of its own,
  an `http` and an `https` one of the same host too. A file that no longer has the recorded SHA-256 counts as missing.
  A link inside that folder is not followed: the capture of such a file fails, and a copy behind a link is not served.
- A file that was captured is kept; `--refresh` reads it again.
- A file whose content a [correction](corrections.md) supplies stays in the list as `supplied`, with the ID and the file of
  that correction. Only `--refresh` reads it, to compare: `unchanged`, or `differs` when the hosted content is another one
  (line ends count only in a file that is no text, by its extension or else its `mimetype`). Both sizes and hashes are shown, the exit code stays 0, and nothing is stored: the run keeps the
  content of the correction until you change it.

Mirage serves a captured file as the web file's content after the next start or reload, with the information
`WEB_FILE_CONTENT_CAPTURED` in place of `webfile-missing`. Content in the export always wins over a capture (0 bytes are no
content), and so does a file that a deployment profile or a correction gives. A capture applies only
to the site it was read from.

## Replace external resources

`confinePortalPages` blocks every external script, style sheet and frame. `localResources` (`mirage` settings of a
catalogue site, or a Mirage project) loads local files in their place. It works with and without confinement and never
relaxes the policy.

Without `localResources`, confinement answers the known services with `standIn: telemetry` and `standIn: report-embed`
by itself, because a page can wait for a blocked script. One `LOCAL_RESOURCE_STAND_IN` finding names those services: the
page shows a stand-in, not the service. Which stand-ins answer follows from the list:

| `localResources`                  | Stand-ins                                         |
| --------------------------------- | ------------------------------------------------- |
| not stated                        | both, while confinement is on                     |
| `url` and `file` entries only     | both, while confinement is on, after the mappings |
| any `standIn` entry               | exactly the listed ones, confined or not          |
| `url` and `file`, `standIn: none` | none; the mappings apply                          |
| `[]`                              | none, and nothing is mapped                       |

A mapped file wins over a derived stand-in of the same address. `standIn: none` cannot be listed with another stand-in.
No derived stand-in answers while `externalAssets: true` admits external content, and none answers Power BI frames
while `externalFrameOrigins` lists `https://app.powerbi.com`.

```yaml
mirage:
  confinePortalPages: true
  localResources:
    - url: https://cdn.example.test/library.js
      file: ./local/library.js
    - url: https://reports.example.test/embed
      file: ./local/report.html
      contentType: text/html
    - standIn: telemetry
    - standIn: report-embed
```

- `url` is an absolute external URL. Without a query it matches any query, and `http`, `https` and `//` references are
  treated alike, with or without the default port. `file` is relative to the configuration file and stays inside its folder; use an absolute path for a
  file elsewhere. `contentType` is derived from the file extension when absent.
- Mirage rewrites `<script src>`, `<link href>` and `<iframe src>` in the page to `/_sim-local/resources/…`, keeps the
  query, and removes `integrity`, because the local file has other bytes. Elements that a page script creates and gives
  a `src` or `href` are mapped too, and so is markup that a script inserts: `innerHTML`, `outerHTML`,
  `insertAdjacentHTML`, `setHTMLUnsafe`, `createContextualFragment`, `document.write`, and nodes from `DOMParser` or a
  template when they enter the page. All other markup stays as the script wrote it.
- Not mapped, so confinement blocks them: a tag that is split over several `document.write` calls, the `srcdoc` of a
  frame, and markup that a script writes into the document of a frame.
- A framed HTML file gets the page's confinement policy, and its own external references are mapped the same way. Files
  that it references relatively are not served: map them or put them in the file.
- `standIn: telemetry` answers the script URLs of the services below with a script that sends nothing and gives the
  page what it expects after the load. `standIn: report-embed` answers Power BI embed URLs with a short placeholder
  page; a page only frames them.
- Files are read on each request, so an edit shows after a page refresh.

### Find and download blocked resources

While confinement is on, each page tells the runtime which external URLs the browser blocked. Open the pages you need in
a browser, then list them:

```sh
npx --no-install paqvilo mirage local-resources list --config ./paqvilo.config.yml --site portal
```

```yaml
localResources:
  # requested by /, /orders; no file yet
  - url: 'https://cdn.example.test/lib@1.2.3/lib.min.js'
    file: './local-resources/cdn.example.test/lib@1.2.3/lib.min.js'
# localResources maps scripts, style sheets and frames only. Also blocked:
# font-src: https://fonts.example.test/a.woff2
```

Paste the entries under `mirage`, and put your own file at each `file`. Or download one, as a step of its own:

```sh
npx --no-install paqvilo mirage local-resources fetch https://cdn.example.test/lib@1.2.3/lib.min.js --config ./paqvilo.config.yml --site portal
```

**A downloaded file is third-party code that your project chooses to trust.** It runs in your local pages like your own
scripts. Read it or compare its hash with the publisher's, and check its license before you commit it.

- `fetch` accepts only `https` URLs that a page of the running runtime requested, that were downloaded before, or that
  the configuration [maps to a missing file](#fetch-mapped-files-after-a-clone). It sends no cookies, follows no redirect, and refuses an empty answer, an HTML page for a script or style sheet, and more
  than 32 MiB. It stores the file and never runs it.
- When the page's element has `integrity`, the file must have that hash.
- Files go to `local-resources/` beside the configuration file, or to `--out DIR`. `local-resources.json` there records
  the URL, size and SHA-256 of each file. The folder must lie outside the portal source and the Solution folders of the
  runtime, in a shared organization those of every portal, and `fetch` writes no file through a link that leads out of it.
- A file name is the path of the URL. It gets a short hash of the URL when that path has a query, upper-case letters,
  other special characters or a very long name, so two URLs never share a file. A file that belongs to another URL is
  never replaced.
- A file that is there already is kept and not requested again; `--refresh` downloads it again when
  `local-resources.json` records it. A file without a record can be your own: delete it to download it. The command never
  edits your configuration.
- Prefer an address with a fixed version. `fetch` notes an address without one, and a style sheet that loads other files,
  which it does not download.
- The runtime records addresses without the values of a query, at most 200 per run, and forgets them when it stops. When
  a query matters, give `fetch` the whole URL in quotes; the printed entry then contains the query.
- `localResources: []` leaves pages unchanged, so they report nothing. Leave the setting out while you list.
- Only the browser knows what was blocked: a page that no browser opened, such as in a render sweep, is not in the list.

#### Fetch mapped files after a clone

A committed `localResources` entry can name a file in an ignored folder. After a clone the file is missing, and pages get
404 for it. One call downloads all such files to the paths that the entries name:

```sh
npx --no-install paqvilo mirage local-resources fetch --missing --config ./paqvilo.config.yml --site portal
```

- It reads the configuration, so no runtime has to run. `fetch URL` does the same for one mapped address.
- The rules above apply: `https` only, no redirect, the size limit, and never a path in the source of any portal or Solution
  of the configuration. A refused address fails, and the others are still fetched.
- A file that is there is kept, also with `--refresh`: it can be your own replacement. Delete it to download it again. A
  file that `fetch` stored under `local-resources/` is still replaced by `--refresh`.
- The report prints the SHA-256 of each file. When a committed `local-resources.json` has a record of the address, its
  `integrity` is checked, and a file with another SHA-256 than the recorded one gets a note.
- `list` names the mapped files that are missing.

`GET /_sim/api/local-resources` answers `{ entries, recording, blocked }`; `runtime.localResources()` of the
[testing client](../../docs/public-api.md) reads it.

### Stand-ins and findings

`GET /_sim/api/status` lists the map in `localResources`. Diagnostics report each replacement once
(`LOCAL_RESOURCE_REPLACED`, `LOCAL_RESOURCE_STAND_IN`). A missing file is a `LOCAL_RESOURCE_MISSING` warning at startup
and answers 404; Mirage never falls back to the external URL.

The telemetry stand-in:

| Service                                                                        | What the page gets                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Application Insights JavaScript SDK (`js.monitor.azure.com` and its other CDN) | The instance of the published loader (`window.appInsights`, or its `name`) counts as loaded: queued calls and `onInit` run, `config` and `core` are set, and later calls do nothing. `Microsoft.ApplicationInsights` has the SDK and its plug-ins as no-ops. |
| Google tag and Tag Manager (`www.googletagmanager.com`)                        | `event_callback`, `eventCallback`, `gtag('get', …)` and functions in the data layer are called; no tag of a container runs.                                                                                                                                  |
| Google Analytics (`www.google-analytics.com`)                                  | `ga.loaded` is true; ready functions and `hitCallback` are called.                                                                                                                                                                                           |
| Microsoft Clarity (`www.clarity.ms`)                                           | `clarity()` does nothing.                                                                                                                                                                                                                                    |

`fetch` and `XMLHttpRequest` calls to these addresses get an empty JSON object, so the integrity check of the Application
Insights loader works. `navigator.sendBeacon` returns true for them and sends nothing. To test telemetry itself, map the SDK with `url` and `file` instead.

## Scripts of the platform bundles

Mirage serves local libraries and toolkit code at the platform bundle addresses. The scripts follow the bundles recorded
on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site on 2027-01-01 and 2027-01-02.

On both sites, `preform` loads Underscore 1.13.8 before page content, so inline scripts can call `_.template` and
`_.forEach`. The `postpreform` bundle loads jQuery Form after the footer. In a ready handler, `$(fields).enable(false)`
disables the selected fields and `$(fields).enable()` enables them.

- **Bootstrap 3 site.** The jQuery plugins of Bootstrap 3.4.1, with `carousel`, `scrollspy`, `affix` and
  `emulateTransitionEnd`, and the `data-*` markup.
- **Bootstrap 5 site.** The global `bootstrap` with its twelve classes, the same components as jQuery plugins, and the
  `data-bs-*` markup. Events also reach `addEventListener`. As online, `data-toggle`, `data-dismiss` and `data-target` do nothing, and
  `$(element).modal()` without a command prepares the modal and does not show it.
- **Both.** The Datejs calls on `Date` and `Number`, `Date.CultureInfo`, `jQuery.cookie`, `$.fn.pagination`, jQuery Form
  (`ajaxSubmit`, `ajaxForm` and the field helpers), `jQuery.timeago`, `$.blockUI`, `Array.prototype.first`, and a
  `ClientLogWrapper` that sends nothing.

Not included: Handlebars, the code highlighter `prettyPrint`, the Datejs grammar objects (`Date.Grammar`, `Date.Parsing`,
`Date.Translator`), React, Fluent UI, `requirejs`, `CustomControls`, the telemetry client and the chat widget.

## Fallback styles

Until you capture a site's shell, toolkit-authored structural rules stand in for platform styles. The icon symbols and
banner layout are partial and reported as `local-platform-partial`; they do not reproduce native fonts or every
platform style. Of the PCF styles only the general rules that reach the markup of a page are there. Doctor, Mirage status and administration name the provider, and
entity-form pages keep their style diagnostics. Captured styles replace every fallback, and exported column widths and
styles still control the authored layout. None of this establishes visual parity with a deployed site.

- **Icons.** A Bootstrap 3 site draws the `.fa` classes with the Glyphicons Halflings font that Mirage serves under
  `/fonts/`, as a hosted site does (recorded 2026-12-31). Every icon name of
  the platform's Bootstrap 3 stylesheet has its character. A Bootstrap 5 site has toolkit-authored symbols for common
  names; the Font Awesome 6 font is not included. Sizes, lists, turns, frames and stacks work on both.
- **Dialogs and the calendar.** The grid of a lookup dialog, its selected row, its selection boxes, its close button, the
  quick view and the calendar of a date field have the measures recorded on a hosted Bootstrap 3 site (2026-12-31 and
  2027-01-01). A Bootstrap 5 site gets the same rules, without a recording, except for the space in the cells of the
  calendar, which its own stylesheet gives (recorded 2027-01-01).
- **Modals and quick views.** Full-width, borderless frames 700px high, taken from the structural rule of the public
  preform stylesheet. Both documents include exported root styles, native container wrappers and local head
  additions; captured stylesheet links win over duplicate exported links. Quick view frames follow lookup changes, and
  clearing one blanks its frame and removes it from the tab order.
- **Forms.** Fields stack below 768px, and top and side multistep progress layouts work with Bootstrap 3 and 5.
  Read-only values stay borderless. How strong a later rule of the site must be to restyle one depends on its markup:
  - Two classes, such as `.form-readonly .form-control`, for a control of a read-only form and for a `readonly` text box of
    `.entity-form`, when the control does not have the class `readonly`.
  - Three classes, such as `.crmEntityFormView .form-control.readonly`, for a control with the class `readonly` in
    `.crmEntityFormView`. A field that is read-only by itself has it, and so does the disabled `select` of a lookup.
  - Two classes and two attributes, such as `.crmEntityFormView .form-control[readonly][disabled]`, for one that is both.

  The actions row clears its floated button column with the preform stylesheet's
  `.crmEntityFormView .actions:after` clearfix, so it keeps its height above a footer.
  Sections keep the 20px below them that the preform stylesheet gives each `fieldset`, also after a section that holds only
  a grid. A check box stands on the line of its label, and radio buttons stand beside their own labels.

- **Calendar.** Month, week and year layouts of the platform client's markup, including event spans, date badges and
  narrow viewports. A captured native calendar stylesheet wins; the fallback does not repair invalid event data.
- **Label markup.** Mirage keeps sanitized presentation markup in authored field, section and subgrid labels (scripts,
  event handlers and inline styles removed; record values stay encoded), a local model of how Power Pages renders them.
  A site observed to encode subgrid labels sets
  `mirage.observed: { subgridLabelMarkup: encoded }`.
- **Bootstrap stylesheet.** A `Head/Bootstrap` content snippet wins. Otherwise the layout links the site's
  `bootstrap.min.css` web file when the home page has one, else the platform's own: `/css/BootstrapV5/bootstrap.min.css` on a
  Bootstrap 5 site (`Site/BootstrapV5Enabled` is `true`), `/css/bootstrap.min.css` on a Bootstrap 3 site. `bootstrapVersion`
  declares the version when the export has no such setting. A site observed to differ sets `observed.bootstrapStylesheet: platform | web-file`.
  - Mirage includes Bootstrap 5.2.2 and serves it at the Bootstrap 5 address without a capture. The Bootstrap 3 address
    needs a capture; without one it answers an empty file and the finding `PLATFORM_BUNDLE_PLACEHOLDER`.
  - An active `bootstrap.min.css` without content on a Bootstrap 5 site is linked all the same. Its address answers 404
    and the page loads no Bootstrap. The finding `BOOTSTRAP_WEB_FILE_EMPTY` says so: upload the content, or deactivate the
    web file to use the platform's stylesheet.
  - Recorded on a Bootstrap 5 site, two runs: the web file with content, without content and made inactive. One run: the
    snippet replaces the link in each of these states. Recorded on the same site with Bootstrap 3, two runs each: with
    `Site/BootstrapV5Enabled` missing or `false`, and Bootstrap 3 or 5 as the content, every page links the web file. All
    these recordings have the enhanced data model.
  - One Bootstrap 3 site with the standard data model links the platform's file although its export has the web file.
    On the hosted site that web file is inactive (read from its Dataverse row, 2026-12-31) and the export does not
    record the state: the site and the export differ, not the rule. Such a site needs the setting, or a new export.
    Also not recorded: an empty or inactive web file on a Bootstrap 3 site, a deleted web file (treated as an inactive
    one) and the documents of modal forms and quick views.
- **Hosting-platform paths.** The host answers some paths before the site, as hosted sites did. An observed setting
  selects the other answer:
  - `/scripts`, `/css`, `/content`, `/xrm-adx`, `/js` and `/areas` (any case) answer before any portal page: 301 to the
    folder with `/` without it; with it, the sign-in redirect for an anonymous visitor and 403 for a signed-in one.
    `/bin/` answers an empty 404. With `observed.hostDirectories: portal` the site answers these paths as any other.
  - `/_services/about` answers the platform's fixed status page. With `observed.servicesAbout: not-served` the site
    answers it as any other path. A private site answers it without admission to a few visitors
    ([private site](sim-administration.md)).
  - `/xrm-adx/js/jquery-ui[-<version>][.min].js` answers 200 with an empty body and no content type, and a document
    without the platform bundles gets the dialog adapter instead. A name the platform serves as a file is left out:
    `jquery-ui-1.13.2.min.js` is answered as with `dialog-adapter`, and a captured platform file of such a name that
    has a body is served from the capture. With `observed.legacyJqueryUiScript: dialog-adapter` the path serves the
    dialog adapter when the sources open dialogs.
- **CRM MDL2 font.** `AssetCache.capturePublicAlias()` can supply the observed CRM MDL2 font URLs from Microsoft's
  public WOFF asset after verifying its family, PostScript name and glyph coverage. A `.woff2` target served this way
  still sends the WOFF bytes as `font/woff` with the source format recorded. Captured native bytes win; ordinary font
  requests never fetch a fallback.

## Capture the shell

```sh
paqvilo mirage capture-shell --config ./paqvilo.config.yml --site my-site --env dev --path /
# A signed-in page through an explicitly prepared loopback browser:
paqvilo mirage capture-shell --config ./paqvilo.config.yml --site my-site --cdp http://127.0.0.1:9222 --path /
```

- **Browser.** Without `--cdp`, capture launches an anonymous headless browser on the configured channel with a
  temporary profile and removes the profile afterwards. On Windows it disables Edge's implicit sign-in
  (`msImplicitSignin`), which otherwise signs even a fresh profile into the operating-system account ([implicit sign-in
  policy](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-policies/implicitsigninenabled)). A private site
  therefore needs `--cdp`: anonymously, its sign-in redirect fails the capture with `Local runtime request failed (401):
The connected browser must complete portal sign-in.` Non-loopback CDP (`CDP must be a loopback URL without
credentials, path or query`), external paths and caution environments are refused; a `caution` environment stops with
  `Shell capture refuses caution environments` before anything is read, with or without `--cdp`. When nothing answers
  at `--cdp`, capture fails with `Could not connect to the loopback browser debugging endpoint`.
- **Several sites.** `--all` (not combinable with `--env`) captures every site with a configured Mirage port, or only
  `--site`, once per state file, using each safe default environment or the one a matching runtime already uses; other
  environments sharing that state are listed as skipped. A site's failure keeps its sanitized message, HTTP status and
  cause code while the others continue.
- **Runtime.** A matching running runtime receives the capture through its CSRF-protected admin API; mismatched
  runtimes and existing live connections are refused. Otherwise capture runs a temporary local simulator and closes it
  after saving the site's state and cache. Disconnect is attempted after success, timeout and failure; a failed
  cleanup is reported as `disconnectFailed` without replacing the capture's cause.
- **Time.** Capture waits without a client deadline and prints progress every 15 seconds. `--timeout <ms>` stops
  waiting (`0` disables it) but does not guarantee server cancellation.
- **Rich text.** Rich-text schema discovery is cycle-safe and bounded to 20,000 objects or 100,000 properties;
  `RICHTEXT_SCHEMA_TRUNCATED` leaves the remaining fields unverified without blocking. `--no-rich-text` skips rich-text
  capture; `--only-rich-text` takes the editor's files alone and leaves the captured shell as it is. The editor's library
  files are public, so an anonymous capture is enough to show the real editor in local forms (`richText.editorReady`);
  `nativeReady` also needs the hosted control of a signed-in page. When a settled native editor is already open, capture checks its toolbar and reads static resource timings
  from its same-origin frames. A font family that the initialized editor did not request is optional for readiness. If
  the native editor renders with a missing CRM icon font, an observed HTTP 404 is preserved in the local native profile.
  An enabled qualified profile loads its verified PCF framework in order, and the editor loads its own assets inside
  its frame. Native telemetry stays local.
- **Safety.** No credentials, inline page data or bearer tokens are saved. Excluded resources show only their host and
  reason (credentials, unsupported scheme, disallowed origin). Never commit cached live bundles, cookies or capture data
  to the toolkit.

## Read the result

Capture prints a JSON report with one `reports` entry per captured site and the `skipped` environments. Each entry
holds the applied shell profile (its `platformStyles` record the capture date, origin and missing directly referenced
head stylesheets), captured resources, failure codes and paths, diagnostics, and `applied`, `ready` and `complete`.
Blocking failures come first (in JSON and in the human summary on stderr, which `--json` suppresses).

- Exit zero means every selected shell is `applied` and `ready` without blocking failures. `complete` is stricter and
  informational; `--strict` requires it. An empty selection is not a success.
- A confirmed native HTTP error (`NATIVE_ASSET_HTTP`) or a stylesheet served with a non-CSS content type
  (`NATIVE_ASSET_CONTENT_TYPE`) carries `nativeOriginFailed: true` and does not block; the unusable reference is left
  out of the applied profile and its body is not cached. Literal percent-encoded quotes in CSS URLs are requested
  unchanged, so a native 404 is distinguishable from a path-validation failure. Timeouts, unsafe resources and other
  failures stay failures.
- External jQuery, font and image references in exported CSS are recorded as external dependencies: capture neither
  fetches nor proves them. Missing required local or platform styles and credential-bearing references block
  application.
- jQuery: a captured Bootstrap 3 or 5 preform bundle that assigns the global jQuery, or an exported provider, satisfies
  the shell; the profile records its path, origin and hash in `jquery`. With the target page already open in the
  connected browser, passive inspection can add `SHELL_JQUERY_OBSERVED`. Without an observed provider,
  `SHELL_JQUERY_MISSING` blocks application; stylesheet bytes alone do not prove script execution.

## Single observations

Two narrower read-only captures use the same connected browser (`--cdp`, required) on a `--site`/`--env` whose origin is
HTTPS, and print a JSON report; exit 1 when the capture fails. Both refuse `--preset`, and both stop with "Could not
connect to the loopback browser debugging endpoint" when nothing answers at `--cdp`. The state file keeps the
reference origin it was created with; a capture whose origin differs stops with `<command>: the state file <file>
routes live requests to <saved origin>, not <origin>; pass --state with a state file for this portal.`

- `mirage capture-stylesheets --stylesheet <path>` (repeatable, 1–32 paths; more stop with `capture-stylesheets
accepts one to 32 --stylesheet paths.` before the runtime starts) records the native bytes of an exported
  static `.css` web file. Each path must map to exactly one exported stylesheet, without query or fragment, and the
  native response must be HTTP 200 with a CSS content type; failures use `OBSERVED_STYLESHEET_*` codes.
- `mirage capture-snippet-composition --path <page> --parent-snippet <name> --child-snippet <name>` records how the
  native page composes two exported content snippets. Both snippets must be static (no Liquid); the parent has one
  root element, and the child is one `<button>` with an `id` that the native page renders as the last element of that
  root. A missing or Liquid snippet fails with `SnippetCompositionInvalid` before the page is read. The page must
  answer HTTP 200 HTML (at most 5 MB) and contain exactly one matching composition; a sign-in redirect stops with
  `LiveBridge` (`The connected browser must complete portal sign-in.`), a served sign-in page with
  `Composition observation reached the portal sign-in page; choose the page that shows both snippets.`, any other
  status with `Composition observation requires an HTTP 200 HTML page.` On success the report's `profile` names both
  snippets, their source hashes, the origin and the page, `observation.provider` is `native-page-html` (or
  `native-browser-dom` when the composition appeared only in the connected browser, see below) and
  `applied: true` means the profile was saved to the site's state. Page HTML is not stored.
  The report and saved profile include the page path. Keep secrets and personal data out of its query string.
  The CLI counts one snippet pair per request. In the capture response, `counts.captured` is 1 for a saved
  profile and `counts.failures` is 1 for a rejected pair. A pair whose child is not such a button fails with
  `SnippetCompositionInvalid`, for example `Observed action must be an existing exported button.` When the served HTML
  holds no match, capture opens the page in the connected browser (GET and HEAD only) and waits up to 10 seconds for
  the child under the parent root; without it, the capture fails with `SnippetCompositionInvalid`
  (`The page did not render the parent snippet with the exported action within 10 seconds; …`), followed by the
  reasons the served HTML did not match.

A source web file can differ from a managed or deployed platform resource: choose the behaviour through exported
settings or a per-site observation, and use version and source fingerprints to tell implementation
changes from cached state.
