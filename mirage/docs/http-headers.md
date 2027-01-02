# HTTP transport and CORS

Power Pages answers on HTTPS behind its edge, and Mirage answers on http loopback. This page describes how Mirage
handles the headers that belong to that difference: `Strict-Transport-Security` and the CORS headers of the
`HTTP/Access-Control-*` site settings. The edge controls in front of the site (IP restrictions and WAF custom rules,
modelled from observations, and what stays out) are described at the end, with the Lense report that reads them on the
live site.

Mirage also marks its own answers: `x-sim-corrections` names the [local corrections](corrections.md#see-what-applied) that
apply. The hosted site never sends it.

## Strict-Transport-Security

Learn's Advanced settings page says that the HSTS header of a site cannot be modified. The hosted front end sends it on
every response, and the CORS check of a hosted root observed it in every probe. An exported
`HTTP/Strict-Transport-Security` setting is therefore not sent. It is reported as `PORTAL_HTTP_HSTS_UNSUPPORTED`.

A site records the header that it sends as an observation:

```yaml
observed:
  strictTransportSecurity: max-age=31536000; includeSubDomains; preload
```

The value must follow RFC 6797: one `max-age`, plus `includeSubDomains` and `preload` if the site sends them. The value
above is the one hosted sites sent on every response. Mirage sends it on every response of its
http loopback listener: pages, redirects, errors, web files and Web API answers.

Browsers ignore this header on loopback. RFC 6797 section 8.1 says that a user agent must ignore the header when it
arrives over a transport that is not secure, and Chromium and Firefox store HSTS only from a valid TLS connection. The
header is there so that header comparisons with the live site (Lense, parity captures) see the same value. Mirage never
sends it over TLS. HSTS is keyed by host, not by port, so a browser that stored it for `localhost` would force every
other local server on that host to HTTPS until `max-age` expires. The response headers helper sends the observed value
only when its transport is the http loopback listener (`loopback`, the default).

## CORS settings

Learn's HTTP headers page lists the CORS settings: `HTTP/Access-Control-Allow-Origin`, `-Allow-Methods`,
`-Allow-Headers`, `-Allow-Credentials`, `-Expose-Headers` and `-Max-Age`.

Hosted sites send each of these settings with its value as written, as a fixed header on every response. The header does
not depend on the request's `Origin` (none, the allowed origin or another one), on the method (`GET`, `HEAD`, `POST`,
`OPTIONS`), on the route or on the status (200, 302, 404). The platform does not echo the request's origin and sends no
`Vary: Origin`. An `OPTIONS` request gets no preflight answer: the route answers it as it answers any request, for
example `/_services/about` with 200 and its body, `/_layout/tokenhtml` with 404 and a page of a private site with the
sign-in redirect. A site without these settings sends no such header.

Mirage sends the settings the same way on every response of the portal listener that its origin boundary admits:
each value as written, with no origin logic and no `Vary: Origin`. It has no preflight answer either: an `OPTIONS`
request reaches its route, and the anti-forgery fragment answers `HEAD`, `POST` and `OPTIONS` with an empty 404, as
online. The boundary itself is unchanged. The local runtime
refuses a request from another origin (403, without any site header), so a page on another origin cannot read the
loopback runtime, whatever the settings allow. A site with CORS settings and no `corsPages` observation reports the
warning `PORTAL_HTTP_CORS_LOOPBACK_BOUNDARY` with the setting names. `HTTP/Access-Control-Allow-Origin: *` with
`HTTP/Access-Control-Allow-Credentials: true` is never sent as a pair: the Fetch standard refuses it and Learn's
security best practices say not to combine them, and no hosted site was captured with it. Mirage sends the origin
without the credentials header and reports `PORTAL_HTTP_CORS_WILDCARD_CREDENTIALS`.

The cross-origin answer of a public site was not observed (the hosted sites observed were private, where every
cross-origin request fails at the sign-in redirect). Mirage therefore refuses cross-origin requests by default and
admits only the authored pages a public site was observed sharing:

```yaml
observed:
  corsPages:
    - /identity-layout/
  siteVisibility: public
```

`corsPages` needs `siteVisibility: public` in the same observation, because a private site cannot be read across
origins. Each entry is a page path that ends in `/`, and the root is not allowed. A listed page is shared only when
all of these hold:

- It is one exported page. Its page template renders a web template with the website header and footer turned off,
  as in the B2C recipe.
- The web template source contains no Liquid. The page renderer writes the toolkit's request tokens into a page, so
  Mirage never renders a page for another origin. The answer is the literal web template source.
- The anonymous visitor may read the page (page permissions and publishing state).
- The runtime is in local mode and does not gate the site as private (`privateSiteContactIds`).

A request is answered only when it comes from an allowed origin and carries no credentials:

- `Origin` is one serialized origin. `null`, a list of origins and an origin with a path are refused.
- `HTTP/Access-Control-Allow-Origin` holds one or more exact origins, separated by commas or spaces, or `*` alone.
  Mirage returns the request's origin only when it is listed. For `*` it returns `*`, never the request's origin.
  `*` together with `HTTP/Access-Control-Allow-Credentials: true` is refused for every request, as the Fetch standard
  and Learn's security best practices require.
- The request carries no `Cookie` and no `Authorization`, and no query string.
- A preflight (`OPTIONS` with `Access-Control-Request-Method`) asks for `GET` or `HEAD`. The method must be listed in
  `-Allow-Methods` when that setting exists, and every requested header must be listed in `-Allow-Headers`. A
  preflight that asks for private or local network access is refused. The answer is 204 with the origin, the granted
  methods, the requested headers, `-Max-Age` when it is a number, `Access-Control-Allow-Credentials: true` when it is
  configured for an exact origin, and `Vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers`.
- `GET` and `HEAD` answer 200 with the literal source, `text/html; charset=utf-8`, `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, `Vary: Origin`, the origin and the `-Expose-Headers` names. The answer sets no
  cookie, and it carries no other site header.

Everything else keeps the ordinary cross-origin refusal. A refusal of a listed page reports `PORTAL_HTTP_CORS_REFUSED`
with the path and the reason. The info diagnostic `PORTAL_HTTP_CORS_PAGES` lists the shared pages.
`PORTAL_HTTP_CORS_PAGE_REFUSED` lists each listed page that cannot be shared, with its reason (`liquid`,
`website-header-footer`, `page-not-found`, `wildcard-credentials`, and so on). Same-origin requests to these pages
are rendered as usual, with the settings as fixed headers as above.

The positive cross-origin answer for an authored public page is a local model: it has not been compared with a hosted
site. A value that a header cannot carry (a line break, a control character or a character outside Latin-1,
such as `€`) is not sent, for any `HTTP/*` setting, and `PORTAL_HTTP_HEADER_INVALID` names the setting. An
`HTTP/X-Frame-Options` value like that leaves the default header, `SAMEORIGIN`.

## Headers that no site setting names

A proxy, a gateway or a service that is switched on in the admin center can add response headers that the export does not
show. State them for each kind of response in `observed.headers`: `page`, `webFile`, `webApi` or `webApiValue`.

```yaml
observed:
  headers:
    webFile:
      access-control-allow-origin: https://app.powerbi.com
```

This header was seen on one site with Power BI integration. The integration is a switch in the admin center (**Power BI
Visualization**), not a site setting, so Mirage cannot derive the header. No answer of six recorded template sites had an
`Access-Control-Allow-Origin`; whether the integration was on there is not recorded.

On the site that sent it (recorded 2026-12-31, signed out), every probed answer had the header with the same fixed value:
a page, a page that answers JSON, a web file, and Web API answers with 403 and 404. It did not depend on the `Origin` of
the request: the value was the same without an `Origin` header, with `Origin: https://app.powerbi.com` and with another
origin, and no answer had `Vary: Origin`. Another environment of the same site sent the header on no answer, so this is a
property of one environment and not of the platform. A successful Web API answer for a signed-in visitor was not recorded.

To check your site, request a page, a web file and a Web API address without an `Origin` header, with
`Origin: https://app.powerbi.com` and with another origin. State only the kinds that have the header without an `Origin`
too: Mirage sends an observed header on every response of its kind. The header changes nothing for a page that you open in
Mirage, because the local runtime refuses requests from another origin.

On a page and a web file, a site setting or a default for the same header wins. `OBSERVED_VALUE_REDUNDANT` then names the
entry that you can delete.

## Web file caching

Mirage caches web files as a hosted site does: `Cache-Control: public, max-age=3600` with `Expires` and an ETag. An
ordinary browser can therefore keep showing the old file for up to an hour after you edit it. `webFileCaching:
revalidate` sends `no-cache` instead. The browser then asks on every reload and still gets 304 for an unchanged file.

The ETag is the base64 SHA-256 of the file, sent without quotes. `Content-Disposition` is `inline` or `attachment` as the
web file record says, with `filename*=UTF-8''<name>`. A stylesheet is `text/css; charset=utf-8`. The other files have the type
of their attachment. With a declared Standard data model (`dataModel: standard`) every type has `; charset=utf-8`, images
and binary files included: `observed.webFileMimeCharset` is `utf8` there and `source` everywhere else
([evidence](../../docs/configuration.md#what-the-platform-facts-select)).
`Vary: Accept-Encoding` is sent except for images and `application/octet-stream`. The headers, not the conditional request,
were compared with 97 stylesheets, images and binary files of six hosted sites (Enhanced data model, Bootstrap 5).

### Last-Modified and conditional requests

Recorded sites differ here. The default of `observed.webFileLastModified` is `none`, and `content` for a portal whose
Standard [data model](../../docs/configuration.md#which-data-model-does-your-site-use) is declared:

| Request                                          | `content`, the default with a declared Standard data model | `none`, the default otherwise |
| ------------------------------------------------ | ---------------------------------------------------------- | ----------------------------- |
| Any answer with the file                         | `Last-Modified`                                            | No `Last-Modified`            |
| `If-None-Match` with the ETag as sent, no quotes | 304                                                        | 304                           |
| `If-None-Match` with quotes, `W/` or `*`         | No match                                                   | 304                           |
| `If-Modified-Since` at or after `Last-Modified`  | 304, also beside an `If-None-Match` without match          | Ignored                       |
| `If-Modified-Since` before it, or not a date     | Ignored                                                    | Ignored                       |
| `If-None-Match` with the ETag of other content   | 200, whatever the date (local rule)                        | 200                           |

- `content` follows a recording of 31 December 2026 on one organisation with the Standard data model. `Last-Modified` was the
  `modifiedon` of the note that holds the content for 17 of 17 files on two websites, never a date of the web file row.
  The conditional requests were recorded on one of the two; the other one is behind Azure Front Door, whose own
  conditional and range answers Mirage does not model.
- `none` follows 498 web file answers of six sites with the Enhanced data model. No conditional request was recorded there:
  its 304 rules are a local model.
- That the data model is the reason is inferred from these recordings, not proven. Compare one web file of your site.
- An export names the note but not its dates, so Mirage sends the modification time of the exported file. A file that a
  [profile](deployment-profiles.md) holds as text or base64 and a file from cloud storage have no `Last-Modified`.
- The local rule in the last row, a request that no recording has, keeps an edited file from being answered 304: a local file can be saved twice in one second
  or be replaced by an older copy, while the date of a note only grows. A client that sends only `If-Modified-Since`
  can miss such an edit; browsers send both headers.

PAC writes `adx_` keys for both data models, so an export with these keys does not select `content`. Set
`dataModel: standard` for a site with the Standard data model.

### Ranges and caching during development

A `Range` header on a web file is ignored, as recorded for signed-in and signed-out visitors: the answer is 200 with the whole file, and
no `Accept-Ranges` or `Content-Range`. The download of a file column through `/_api` does take a range.

`webFileCaching` belongs to the `settings` section of the local state. It is not a `mirage` configuration key or a site
setting. Set it in one of these ways:

- In the **Workspace state** panel of `/_sim/`, choose **Export state JSON**, add `"webFileCaching": "revalidate"` to
  `settings` in the file, then choose **Import state JSON**. Scripts use `GET /_sim/api/state/export` and
  `POST /_sim/api/state/import`.
- Give a [data preset](data-packs.md#presets) a `settings` section: `settings: { webFileCaching: 'revalidate' }`.
  Applying the preset replaces the whole `settings` section, so name every state setting you need there.

## Edge controls

The hosted edge applies these controls before a request reaches the site. They are not in the export:

| Control                       | Local runtime                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| Site visibility               | `observed.siteVisibility`: the private-site banner, and admission with `privateSiteContactIds`    |
| IP restrictions               | `observed.ipRestrictions`: a visitor address outside the allow list gets the hosted 403 page      |
| WAF custom rules, rate limits | `observed.firewall`: a local model of the rules; an undecidable rule fails closed                 |
| WAF managed rule sets         | Not emulated: the rule content and anomaly thresholds are not published.                          |
| HSTS on an HTTPS loopback     | Not emulated: HSTS is keyed by host, so it would pin `localhost` to HTTPS for every local server. |
| TLS versions and ciphers      | Not applicable: the listener is plain http.                                                       |

`readPowerPagesEdge` from `paqvilo/dataverse` reads these controls on a live site with read-only PAC commands, and its
`local` section names the observation and the value that models each one. See
[Lense](../../docs/lense.md#edge-controls-of-the-live-site).

```yaml
observed:
  ipRestrictions: [203.0.113.7/32, 2001:db8::/32]
  firewall:
    mode: Prevention
    customRules:
      - name: BlockPrivateArea
        priority: 10
        action: Block
        matchConditions:
          - { matchVariable: RequestUri, operator: StartsWith, values: [/private] }
```

### IP restrictions

`ipRestrictions` lists the allowed addresses and CIDR ranges (`{ ipAddress, type }` entries are accepted as well), or
takes `{ allowed, withheld }` as `readPowerPagesEdge` reports it in `local.ipRestrictions.value`: `withheld` counts the
rows the read could not report. A list without rows restricts nothing. With withheld rows, a visitor address that the
known entries do not admit might be on one of them: Mirage refuses it, failing closed, logs why and reports
`PORTAL_EDGE_IP_RESTRICTION_WITHHELD`. On a hosted
site, with an allow list that does not hold the caller, every path answers
403 with the Azure "Web App - Unavailable" page, `content-type: text/html`, an `x-ms-forbidden-ip` header naming the
caller and no site header. Mirage answers the same way, with a shortened page of the same title and text, on every
method, before any site header, sign-in, cookie or cross-origin page answer (`observed.corsPages`). The visitor address
is the loopback connection's (`127.0.0.1` or `::1`), so a recorded list without a loopback entry refuses every portal
request, as a visitor outside the list is refused online; `PORTAL_EDGE_IP_RESTRICTION` says so (a warning). The
custom rules below run at the same point. Both apply to the portal-facing simulator routes as well (native form posts
under `/_sim/forms/`, the local sign-in page, the scripts portal pages load); only the administration surface (the
`/_sim/` console, its assets and the admin API) is outside them and stays reachable.

### WAF custom rules

`firewall.customRules` takes the rules as `readPowerPagesEdge` reports them in `firewall.customRules.rules`, or in the
Power Platform API's shape (`matchValue` for `values`): `name`, `priority`, `enabledState`, `action` (`Allow`, `Block`,
`Log`), `ruleType` (`MatchRule`, `RateLimitRule` with `rateLimitThreshold` and `rateLimitDurationInMinutes`, 1 to 5)
and `matchConditions` (`matchVariable`, `operator` `Contains`, `EndsWith`, `Equals`, `GeoMatch` or `StartsWith`,
`negateCondition`, `selector`, `transforms`, `values`). `mode` is the policy mode, `Prevention` or `Detection`.

Hosted enforcement of a custom rule was not observed: the firewall of the hosted site reached `Created` once, and no rule
was tested then. So the evaluation is a local model of Azure Front Door's custom rules, reported as
`PORTAL_EDGE_FIREWALL_LOCAL_MODEL`: enabled rules run in priority order, the conditions of a rule must all match and any
value of a condition matches; `Allow` admits the request without the later rules, `Block` answers 403 before the site,
`Log` writes a `request` log line with `kind: edge` and goes on, and a rate-limit rule acts once one client address sent
more than its threshold in its window. In `Detection` mode a `Block` rule is logged, not enforced. `RemoteAddr` and
`SocketAddr` default to the connection's address (`Equals` matches an address or a range that holds it), `RequestUri` is the
path and query string, and `QueryString`, `RequestHeader` and `Cookies` (by `selector`) and `RequestMethod` are read
from the request.

Where the local runtime cannot know the answer, the rule fails closed: a `Block` rule acts and an `Allow` rule does not,
and the log line names the reason. That includes a `GeoMatch` condition without a matching country observation,
values the read withheld (`values: null`: Lense reports only the count for headers, cookies, query strings and bodies),
`PostArgs` and `RequestBody` of a request that has a body (the local gate does not read it before the site), and a
comparison whose result depends on letter case. `PORTAL_EDGE_FIREWALL_RULE_UNDECIDED` lists the rules with conditions
that can never be decided, and `PORTAL_EDGE_FIREWALL_MODE_UNRECORDED` warns that a rule set without `mode` is enforced.
The hosted block response was not observed; Mirage answers 403 with a short "The request is blocked." page. The managed
rule set stays out: exact parity would need its tuned rule content and anomaly thresholds, which are not published.

#### Replay a country or proxy decision

For a local [Power Pages custom rule](https://learn.microsoft.com/en-us/power-pages/security/web-application-firewall-custom-rule-sets)
test, supply an exact socket address in `observed.firewall.addressFacts`. This optional Mirage setting represents one
original client per socket address. Use synthetic addresses or redacted equivalents and keep site evidence in your
private project. The following fixture models a US client connecting through a GB proxy. The first rule admits that
client and the second blocks other requests, following the [Power Pages example](https://learn.microsoft.com/en-us/power-pages/security/waf-faq).

```yaml
observed:
  firewall:
    mode: Prevention
    addressFacts:
      - socketAddr: 127.0.0.1
        socketCountry: GB
        remoteAddr: 192.0.2.4
        remoteCountry: US
    customRules:
      - name: USVisitors
        priority: 10
        action: Allow
        matchConditions:
          - { matchVariable: RemoteAddr, operator: GeoMatch, values: [US] }
      - name: OtherRequests
        priority: 20
        action: Block
        matchConditions:
          - { matchVariable: RequestUri, operator: StartsWith, values: [/] }
```

Mirage uses the connection's IP for `SocketAddr` and the separate IP allow list. Only these configured facts can
supply an original client address or country. Forwarding headers cannot supply either. For a direct connection,
omit `remoteAddr` and set `socketCountry`. For distinct addresses, each needs its own country observation. As in
[Front Door geo-filtering](https://learn.microsoft.com/en-us/azure/web-application-firewall/afds/waf-front-door-geo-filtering),
`ZZ` explicitly represents an unmapped IP. Missing observations remain undecided.

The request log reports matching rules, including successful `Allow` decisions. The local model applies rate-rule
actions only above the threshold. These events add `rateLimit.count`, `threshold` and `durationInMinutes` in the
same object. Counts use the socket address in one local window. Distributed
[Front Door counters](https://learn.microsoft.com/en-us/azure/web-application-firewall/afds/waf-front-door-rate-limit)
and hosted enforcement remain unverified.
