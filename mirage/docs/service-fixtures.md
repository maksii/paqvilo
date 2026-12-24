# Service fixtures

Paqvilo never executes Power BI, AI Builder, Copilot or Dynamics app services. Each operation of such a service answers
a trusted pack's fixture, else a disabled answer (for Power BI in Liquid, a placeholder, or the public iframe of a
Publish to web report). Nothing is inferred or orchestrated.

## Disabled-by-default services

Each host resolves a service and operation to one answer, in this order:

| Level       | Source                                                 | Answer                                                               |
| ----------- | ------------------------------------------------------ | -------------------------------------------------------------------- |
| `fixture`   | a trusted pack's `serviceFixtures[service][operation]` | whatever the fixture returns (for example `{ html }` or `{ error }`) |
| `behaviour` | a handler registered in code (packs cannot)            | the handler's answer                                                 |
| `disabled`  | the default fallback                                   | `{ error: { code: 'ServiceDisabled', service, operation } }`         |

Built-in operations are `powerBi.embed`, `aiBuilder.predict` and `copilot.ask`, each with the fallback only; `dynamics`
and any other service exist only through packs. The first fallback answer for an operation reports
`SERVICE_FIXTURE_DISABLED` (warning) once. `{% powerbi %}` resolves `powerBi.embed`, and without a fixture it renders
its placeholder instead of the fallback. The local CAPTCHA of basic and multistep forms and local registration
resolves the pack-only `captcha.challenge`: a fixture called with `{ surface }` returns `{ prompt, answer }`, and it is
used only on a loopback runtime without live writes or live data. `aiBuilder.predict` and `copilot.ask` are listed but
no host calls them. `ServiceDisabled` and the diagnostic codes are local names, not Power Platform codes.

The Dataverse AI Builder, AI function and Copilot messages (`Predict` and others) are separate Web API messages. A
trusted pack's `dataverseMessages` handler replaces them ([data packs](data-packs.md)). Without one, Mirage uses no model
and answers what the platform answers before it needs one (recorded 2026-12-23, two runs, in an organization with AI
Builder):

| Call                                                                                                                  | Answer                                                                   |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `IsPaiEnabled`; `IsPmEnabled`; `IsCDS3Ready()`                                                                        | 200, `ispaienabled` true; `response` null; `IsReady` false               |
| `Predict`, `PredictByReference`, `PredictionSchema` on a model that was never published                               | 400 `0x80040265`, `UnPublishedModel`                                     |
| `BatchPrediction`, `SchedulePrediction`, `UnschedulePrediction` on such a model                                       | 400 `0x80048d0b`, "Active running AiConfiguration not found"             |
| `ScheduleRetrain` with an empty `recurrence`                                                                          | 400 `0x80040265`, "Missing input parameter 'recurrence'"                 |
| A message on an id without a row                                                                                      | 404 `0x80040217`                                                         |
| `AIModelPublish` with an empty `ModelName`                                                                            | 400 `0x80048d0b`, `InvalidModelName`                                     |
| `AddToFeedbackLoop` with an `expando` input                                                                           | 400 `0x80040224`                                                         |
| `AIReply`, `AISummarize`, `AISentiment`, `AIClassify`, `AIExtract`, `AITranslate` with an empty text                  | 200: a sentence that asks for the text, `Neutral`, `unclear`, `[]`, `""` |
| `AnalyzeSentiment`, `CategorizeText`, `DetectLanguage`, `ExtractKeyPhrases`, `ExtractTextEntities` with an empty text | 400 `0x80040265`, "Text can not be empty"                                |

A model counts as published when its `msdyn_activerunconfigurationid` has a value. The sentence of `AIReply` and
`AISummarize` differs per call on the platform; Mirage always answers the same one.

Two things are not recorded, and there Mirage keeps its own answers:

- A call that reaches a model, such as a real text or a published model, because it uses AI credits. It answers 403
  `0x80048d06`, the documented `Predict` error. `AIModelPublish` with a name answers 501 `0x80040216`.
- An organization without AI Builder, because the recorded one has it. Set `ispaienabled` of the `organization` row to
  false for one: `IsPaiEnabled` answers false, and the calls of the table that need a row or a text answer 403
  `0x80048d06`.

Each service is a capability record `service:<name>` (kind `service`; level `inventory` while it has only the fallback),
so it appears in the [capability registry and preflight](capabilities-and-preflight.md).

## Pack fixtures

Export `serviceFixtures` as `{ <service>: { <operation>: (ctx) => result } }`. Mirage requires objects and synchronous
functions (an `async` function is refused); unknown service names are allowed. Two packs that register the same
`service.operation` fail with `Ambiguous serviceFixtures registration for <service>.<operation> in packs <a> and <b>`.
See [data packs](data-packs.md) for the export contract and trust rules.

## Power BI in Liquid

`{% powerbi %}` resolves `powerBi.embed` with `{ args, context, portal }`, where `args` holds the evaluated tag inputs.
No remote report request is made.

- A synchronous `{ html: string }` answer (an empty string included) is trusted local markup; fixture HTML is
  executable authored content under the pack trust contract. An answer without `html` reports
  `LIQUID_POWERBI_FIXTURE_UNAVAILABLE` and falls back to the observation below or the placeholder; a non-string `html`
  or a promise renders the Liquid error "powerBi.embed must synchronously return { html: string } or { error }." in
  place of the tag.
- Without a fixture, an `Anonymous` tag renders the report's iframe. `Anonymous` is the default authentication type,
  and Learn's Dataverse Liquid tags page says it embeds a Publish to web report. The path must be the Publish to web URL
  `https://app.powerbi.com/view?r=<embed key>`, and the iframe takes the shape of Power BI's embed code
  (`<iframe class="powerbi" title="Power BI report" src="…" frameborder="0" allowfullscreen="true">`). The browser loads
  the public report from Power BI; Mirage makes no request. Learn says that an anonymous report does not support
  filtering, so `filter`, `roles` and `tileid` are not applied. The info diagnostic `LIQUID_POWERBI_ANONYMOUS_EMBED`
  reports it. The markup of a site with the Power BI integration switched on is not recorded: this iframe and the
  placeholder below are a local drawing. A site whose `frame-src`, or the loopback confinement policy, does not allow
  `https://app.powerbi.com` blocks the frame in the browser.
- Any other tag renders a labelled `.powerbi.portal-pbi-embedded.paqvilo-powerbi-placeholder` container (its inputs as
  `data-powerbi-*` attributes, with URL user names, passwords and query values redacted) and reports
  `LIQUID_POWERBI_PLACEHOLDER`. This covers an anonymous path in another shape (another scheme, host, port or route, or
  credentials in the URL), so a value never becomes a script URL or a frame of another origin. `AAD` and
  `powerbiembedded` reports need an embed token that the platform's own Microsoft Entra application or Power BI Embedded
  service principal issues. A local runtime cannot obtain that token for the site, so the diagnostic names the missing
  token and points to Lense on the live site.
- A hosted site with the Power BI integration switched off printed nothing for every form of the tag: `Anonymous` with
  a Publish to web URL, also without the authentication type, with a page name, a `filter`, `roles` and `tileid` or a
  path in a variable, another host, text that is no URL, no path, and `AAD` (recorded 2026-12-24, two runs; "Power BI
  Visualization" and "Power BI Embedded Service" were off on all three recorded sites). For such a site set
  `observed: { powerBiOutput: empty, evidence: <path to capture> }` to render nothing
  (`LIQUID_POWERBI_OBSERVED_EMPTY`). A trusted fixture that answers `html` takes precedence over the setting.
- A tag that does not exist is an error: a page whose template holds one answers `Unknown tag '<name>'`.

On a page with a built-in placeholder, `window.powerbi.get(container)` returns a stable local handle for that element.
Subscribe with `on('loaded', handler)` and `on('rendered', handler)` immediately after the first `get`. The two events
fire in that order on the next microtask. Use `off(event, handler)` to remove one handler or `off(event)` to remove
all handlers for the event. The following methods return promises.

- `setFilters(filters)` stores a copy on this handle and emits `rendered`. `getFilters()` returns a copy.
- `reload()` clears the filters and repeats the load and render events.
- `print()` resolves without opening a print dialog.

This client makes no network requests and renders no report data. It leaves an existing client alone. A trusted pack
that returns its own HTML can provide its own client. Neither fixture markup nor a public iframe alone installs the
local client.
