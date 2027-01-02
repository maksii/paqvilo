# Liquid and portal rendering

Mirage parses and renders Liquid with Power Pages' DotLiquid-based engine as its target, not Shopify Liquid: platform
tags and filters, portal objects, snippets and settings, page and template relationships, FetchXML result drops,
permissions, errors and whitespace. Only the cases recorded in the `liquid-render` replay surface
(`mirage/test/parity/cases/liquid-render`, see [test kinds](../../docs/test-kinds.md#replay-cases)) are proven against
native Power Pages output; other behaviour is a model of DotLiquid, the Adxstudio Liquid layer and Microsoft's
documentation. Where a deployment is known to differ from the DotLiquid default, a site can select the observed
behaviour with [`observed` settings](#site-observations). A local fallback for an unsupported service is a diagnostic,
not proof that the service behaves the same online.

## Check sources

```sh
paqvilo mirage liquid-inventory --portal <export> --json
paqvilo mirage render-sweep --site <site> --persona all --out .paqvilo/sweep
paqvilo mirage render-sweep --site <site> --published-only --cases cases.yml --expectations expected.yml
paqvilo mirage inspect --source <export> --json
```

- `liquid-inventory`, `webapi-inventory` and `query-inventory` read a `--site` with its default deployment profile and its
  [corrections](corrections.md#see-what-applied), as a start does, and a `--portal` folder as it is. Each report says which state it
  read. `--deployment-profile <name>` reads another profile, and `--bare` the export alone.
- `liquid-inventory` lists Liquid constructs and diagnostics in the export (static coverage). `--include-inactive`
  also scans inactive records; `--sources` adds a per-source list (`sourceList`) with each source's tag and output
  counts. The text lists syntax errors, unknown tags and unsupported constructs first; `--summary` prints only the counts
  and those errors ([findings](../../docs/cli.md#findings)).
- `render-sweep` renders the local pages for each persona (local rendering coverage). It works on a [copy of the state](state-storage.md#copy-a-state) and may run beside the Mirage that holds it; a state that keeps changing for several seconds ends the sweep with `StateFileInUse`, which names that Mirage. With `--site`, only an HTTPS
  environment URL is passed to the runtime as the site's live origin; a loopback `http` environment URL is not.
- `inspect` (or `--project`) reports `liquidSyntax`: syntax diagnostics for active templates, page HTML, JavaScript and
  CSS, snippets, basic form and list JavaScript and advanced form step JavaScript, including language variants.
  `templateCount`/`parsePassed` count templates; `sourceCount`/`sourceParsePassed` count nonempty source fields. It
  does not run scripts or prove include resolution, data coverage or browser behaviour.

None of these establishes live parity; compare with a reference as described in
[reference parity evidence](parity-evidence.md).

## Render sweep cases and baseline

`render-sweep` requests every page as exported, and the first local record for a page that reads `?id=`. Three options
narrow and extend that:

- `--published-only` leaves out the pages that visitors cannot read because of their publishing state or an
  unpublished website language, the rule the runtime applies. The Access Denied and Page Not Found pages stay. The
  report lists the skipped pages (`skippedUnpublished`).
- `--cases FILE` adds declared requests, in a run of their own (`persona: cases`) on its own copy of the state.
- `--expectations FILE` is a baseline of known failures and of what each page answers.

Both files hold a JSON or YAML list.

```yaml
# cases.yml
- route: /orders/detail/ # a path; put the query in `query`
  query: { orderid: A-1, mode: review } # or "orderid=A-1&mode=review"
  role: Reviewers # a web role, a list of web roles or a persona; default anonymous
  expect: { status: 200, contains: Reviewing A-1 } # optional; `expect: 302` is a status
```

`role` takes a persona (`anonymous`, `authenticated`, `all-roles`, `configured`) or exported web role names, which a
synthetic contact holds together with the Authenticated Users role; an unknown name stops the sweep. `expect` takes
`status`, `contains` and `notContains` (text or a list) and `class`, one [answer class](#answer-classes) or a list. A case fails like a swept page does (Liquid error, 5xx,
request error, local injection, JSON that does not parse) and when `expect` is not met; a 5xx status that the case
expects is not a failure, and neither are the failures that belong to a class it expects. An unmet expectation exits 1, also without `--strict`. The list of cases must not be empty.

A response sent with a JSON type (`application/json`, `text/json` or a `+json` type) and a 2xx status must parse as
JSON; otherwise it is an `invalid-json` failure, which `--strict` and a baseline fail on. The report names the pages
with the parser's message (`invalidJsonResponses`).

```yaml
# expected.yml
- route: /broken/
  outcome: liquid-error # liquid-error, server-error, request-failed, injected, invalid-json, expectation, or a list
  reason: the hosted page shows the same error
- route: /orders/detail/
  query: '' # only the request without a query; leave `query` out for every query
  persona: anonymous # or a case's role; leave out for every persona that requests the page
  outcome: liquid-error
  message: divide by zero # optional: every Liquid error of the page must contain it
- route: /reports/* # "*" stands for any characters of the path
  outcome: invalid-json
- message: 'Value cannot be null. Parameter name: key' # no route: this Liquid error on any page
  outcome: liquid-error
- unsupported: sitemap # an entry of the report's Liquid inventory `unsupported`
- route: /* # every other page shows a document
  class: document
- route: /orders/detail/
  persona: authenticated
  class: needs-input # or a list
  reason: opened from the order list with ?orderid=
```

One entry can cover a failure that many pages share, such as an error of a header template: give a `route` with `*`,
or leave `route` out and give the `message`. An entry without `route` names Liquid errors only. A request with several
different errors needs an entry for each of them. Every
[failed `fetchxml` query](dataverse-parity.md#when-a-liquid-query-runs) prints the same text; its `message` can name that
text or the reason of the finding, for example `is not a valid date`.

The list may be empty (`[]`): then every failure is unexpected, and a portal without failures passes. A file that holds
only comments has no list and is refused.

With `--expectations`, the sweep compares both ways and `--strict` changes nothing else: it exits 1 for a failure that
no entry lists, and for a stale entry, one whose page no longer fails that way or is no longer requested. An entry that
the run's `--path`, `--limit`, `--published-only` or `--persona` selection cannot request is listed as not checked.
A shared entry is stale when no page it names fails that way; it is not checked in a run that leaves such a page out.
The report holds `baseline.file`, `known`, `unexpected`, `stale` and `notChecked`; `--ci` adds one line for them.
When an entry has a `class`, the report also holds `baseline.changed`.
A program runs the same sweep with [`renderSweep`](../../docs/public-api.md#sweeping-every-page-from-a-program).

### Answer classes

Each result of the sweep has one `class`, and each run counts them (`byClass`; `classes` in the summary and with `--ci`).
The text report lists the pages that need input, with the parameters, and the pages without content. A class follows
from facts of the answer, never from the words on a page. The first rule that fits decides:

| Class            | Rule                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| `request-failed` | The request got no answer                                                                                       |
| `server-error`   | Status 5xx                                                                                                      |
| `access-denied`  | Status 401 or 403                                                                                               |
| `not-found`      | Status 404 or 410                                                                                               |
| `http-error`     | Another 4xx status                                                                                              |
| `sign-in`        | A redirect that the runtime marks as its sign-in (`x-sim-route: sign-in`)                                       |
| `redirect`       | Another redirect                                                                                                |
| `needs-input`    | The request leaves out a parameter that the page reads, and the page then fails only for that, or shows nothing |
| `liquid-error`   | A Liquid error, as diagnostic or in the text                                                                    |
| `invalid-json`   | A JSON content type, and a body that does not parse                                                             |
| `empty`          | No body, or the page's own content has only containers without text                                             |
| `json`           | A body that is JSON: by its content type, or an HTML content type and a body that parses as an object or a list |
| `document`       | A whole HTML document                                                                                           |
| `fragment`       | Anything else, such as the part of a page that a script requests                                                |

- The parameters of `needs-input` are those that the page's own Liquid reads by a fixed name (`request.params.orderid`,
  `request.params['orderid']`), in its template, its copy and the templates they include, but not in the website header
  and footer. "Fails only for that" means: every Liquid error is `Value cannot be null. Parameter name: key`, the body is
  JSON that does not parse, or there is no content. `missingParameters` names every parameter that the page reads and the
  request leaves out; the page may need only some of them. Declare a [case](#render-sweep-cases-and-baseline) with
  the parameters to see the page itself.
- The page's own content is what its template and copy render, without the website header and footer. Text, images,
  controls, scripts and custom elements count as content. Mirage marks a page without any with the local response header
  `x-sim-content: empty`.
- The class adds a name. What counts as a failure, and so what `--strict` fails on, does not depend on it.

An `--expectations` entry with `class` pins what a page answers. It needs a `route` (`*` allowed) and takes `query`,
`persona` and `reason`, but no `outcome` or `message`. When several entries fit a request, the most specific decides:
one without `*` before one with `*`, then one with `query`, then one with `persona`, then the first in the file. The
failures that belong to the pinned class are known (Liquid errors for `liquid-error`, also for `needs-input`, and so on).
An answer of another class exits 1 and is listed with both classes:

```text
Changed answers: 1
  /orders/detail/ (anonymous): was needs-input, now liquid-error
```

An entry with `class` is stale when no request fits it any more.

## Filters and HTML

`strip_html` keeps the DotLiquid text-transform contract and is not a sanitizer. Use `escape` to show untrusted text,
or `html_safe_escape` to keep safe formatting in untrusted HTML: it parses against an explicit tag, attribute, style
and URI-scheme allowlist, removes executable markup and unsafe styles, and may normalize malformed markup and void-tag
spacing.

**Numbers in a culture.** `format`, `decimals` and `max_decimals` take a culture name, such as
`{{ 1234.5 | format: 'N2', 'de-DE' }}` (`1.234,50`). Separators, group sizes, patterns, symbols and default decimals are
those of the .NET Framework, recorded in the Dataverse plug-in sandbox. A portal recording of 2026-12-22 covers `P` and
`C` in de-DE and fr-FR. Without a culture, numbers use en-US, with the dollar sign, and `P` has no space: `50.00%`. An
unknown name gives `Culture is not supported.` `format` follows `decimal.ToString`: the standard formats `C`, `E`, `F`,
`G`, `N` and `P`, and custom formats with zero padding (`00000`), sections, `%`, scaling commas and literal text. `D`,
`X` and `R` are not formats of a decimal and give `Format specifier was invalid.`; write `000` instead of `D3`.
A precision has at most two digits: `N100` is a custom format, and `1.5` prints `N102`. `#` prints nothing for `0`, and
`0,` divides by 1000 and rounds: `12500` prints `13`.
`max_decimals` follows the published portal source, which removes zeros only when the text holds a `.`, the en-US
separator: in de-DE `1234.5` gives `1.234,5`, and `1.5` keeps `1,50`.

**Currency and percent**, recorded on 2026-12-22 and 2026-12-24:

- `currency` needs a record **and** the name of a money column: `{{ row.x_money | currency: row, 'x_money' }}`. With less,
  such as `currency`, `currency: row`, `currency: 'x_money'` or `currency: 'de-DE'`, it prints a `Liquid syntax error` that
  names the missing parameter. Write `{{ 5 | format: 'C', 'de-DE' }}` for a culture.
  - It formats the value before the `|` as Dataverse formats a value of the named column: English, a negative amount in
    parentheses, with the symbol of the record's currency: `€1,234.50`, `($1,234.56)`, and `1,234.50` for a record without
    a currency. The query need not select `transactioncurrencyid`.
  - The column decides the decimals. With `PrecisionSource` 0 they are the precision of the column: `€1,235` for 0 and
    `€1,234.5678` for 4. With 2 they are the precision of the record's currency: `¥1,235` for a currency without decimals.
    An empty value prints as 0 with the same decimals: `€0.00`, `¥0`.
  - `'x_money_base'` prints the symbol of the base currency, and its decimals where the column takes those of the
    currency. A third argument changes nothing. Upper and lower case of the column name do not matter.
  - It prints nothing for a missing record, and for a name that is no money column of the table. A text that is no number
    prints `Liquid error: Input string was not in a correct format.`
  - Not recorded: a column with `PrecisionSource` 1, the precision of the organization. Mirage prints it as in its own
    formatted value: with the precision of the record's currency, or of the column in the base currency.
- A list (`DisplayValue` and `FormattedValue` of the grid data) and the formatted value of `/_api` write the same texts:
  `(£1,234.56)` for an amount in the currency of the row and `(₴49,382.40)` for its `_base` column in the base currency.
  `{{ row.x_money }}` and the value of `/_api` stay plain numbers. This is one recording with two reads, for a column with
  `PrecisionSource` 2, currencies of two decimals, an English site and `negativecurrencyformatcode` 0. Not recorded: another
  code, `PrecisionSource` 0 or 1, another site language, and the downloads: CSV
  takes the text of the list, Excel the number.
- `base_currency` prints the symbol and the decimals of the organization's base currency in the English format,
  `€1,234.50` or `(€1,234.50)`. It ignores its argument.
- There is no `percent` filter: the number stays as it is. Write `{{ 0.5 | format: 'P0' }}`.

`url_escape` writes a space as `+` and the other special characters as `%XX`. A text that already looks exactly like its own
output stays as it is: `%22`, `a%2Bb` and `a+b` do not change, but `%20` becomes `%2520`, because the filter writes a space
as `+` (recorded 2026-12-31 and 2027-01-01). Not recorded: a text with an encoded and an unencoded part, and `%c3` in lower
case; Mirage encodes both as a whole. `url_encode` was not recorded with such texts and always encodes.

`group_by` and `uniq` compare as .NET `object.Equals` does: `5` and `5.0` are different values, `5.0` and `5.00` are not.

### The json filter

Power Pages has no `json` filter. Liquid hands on the input of a filter it does not know, so `{{ x | json }}` prints what
`{{ x }}` prints: a text without quotation marks or escapes, `[key, value]` for an entry, the members of a list without
commas, and nothing for a missing value. This was recorded on 2026-11-08 and 2026-12-22, for literals,
captures, numbers, booleans, lists, record columns and request text. No setting brings the quotation marks back.

A template that builds JSON or JavaScript has to write the marks and the escapes itself:

```liquid
{% if row.x_name %}"{{ row.x_name | replace: '\\', '\\' | replace: '"', '\"' }}"{% else %}null{% endif %}
```

The first text of `replace` is a regular expression, so `'\\'` finds one backslash there. A line break needs an escape too.
`paqvilo mirage liquid-inventory --portal <export>` lists the templates that use `json`, as an unknown filter, and a rendered page reports `liquid-unknown-filter`.

### Text from the request and the user

A hosted site changes the text of a template before it reads the template: it writes `| encode` into it, a filter that
HTML-encodes a text. Mirage does the same. This was recorded on 2026-12-22 with 354 templates, each two or three times with
equal results. The rule does not depend on `liquidRuntimeCompatibility`. With `Site/EnableDefaultHtmlEncoding` set to
`false` nothing is written, and every text prints as it was sent.

> **Warning.** Seven common forms print a visitor's text **without** encoding on the hosted site, markup included:
>
> - an output with a hyphen on the left: `{{- params.q }}`;
> - an `assign` with a hyphen on the left, when no `assign` without one stands before it on the line:
>   `{%- assign a = params.q -%}{{ a }}`;
> - a member in brackets of a variable that holds a whole object: `{% assign r = params %}{{ r['q'] }}`;
> - an `assign` with brackets directly behind `params` or `user`: `{% assign a = params['q'] %}{{ a }}`;
> - an output with brackets directly behind `request` or `user`: `{{ request['params'].q }}`, `{{ user['fullname'] }}`;
> - an object whose name is not in lower case: `{{ Params.q }}`, `{{ User.fullname }}`;
> - a tag that holds `| escape` in the name of another filter or in a text: `{{ params.q | escape_once }}`,
>   `{{ params.q | append: '| escape' }}`.
>
> Write `| escape` there: `{{- params.q | escape }}`, `{{ a | escape }}`, `{{ user['fullname'] | escape }}`. Or write a dot
> behind the object: `{% assign a = params.q %}`. More such forms are under "Raw visitor text" below.

`mirage inspect` [names these places](bootstrap-and-sources.md) with file and line, as far as it can be certain.

**The rule** works on each **line** of the source text apart, in the page and in every included template. A page copy and a
content snippet are templates of their own too. It was recorded again on 2026-12-24 with 105 more lines. What
stands directly behind the name of the object decides:

| Behind the name                                 | In an output `{{ … }}` | In an `assign` | In an output of `r`, a whole object |
| ----------------------------------------------- | ---------------------- | -------------- | ----------------------------------- |
| `params.q`, `request.params.q`, `user.fullname` | encoded                | encoded        | `r.q`, `r.params.q`: encoded        |
| `request.params['q']`                           | encoded                | encoded        | `r.params['q']`: encoded            |
| `params['q']`, `params["q"]`                    | encoded                | **as sent**    | `r['q']`: **as sent**               |
| `params[k]`                                     | encoded                | **as sent**    | `r[k]`: **as sent**                 |
| `user['fullname']`                              | **as sent**            | **as sent**    | `r['fullname']`: **as sent**        |
| `request['params'].q`                           | **as sent**            | **as sent**    | `r['params'].q`: **as sent**        |

The steps in full. A "member" has a dot behind the name of the object. The name of the object is in lower
case: `Params.q` is no member, `params.Q` and `request.Params.q` are. A tag "uses `escape`" when its text holds `|`, spaces and
a lower-case `escape`, anywhere: `| escape_once`, `| escapex` and a quoted `'| escape'` count. `| Escape`, `| h`, `| url_escape`
and `'escape'` without a `|` do not.

1. **The `assign` tags first.** For each of the three objects, only the **last** `assign` on the line that starts with a member
   of it (`params.q`) gets the filter. `{% assign a = params['q'] %}` does not count: an `assign` of `params.w` before it is
   still the last one. The name of the variable does not matter. It does not matter either whether that `assign` runs: one
   in a `comment`, `literal` or `raw` block counts for its line.
   - Without a filter in that `assign`, its value is encoded.
   - With a filter, `| encode` goes before the first `|` that follows the **first** `assign` on the line, whatever that `|`
     belongs to. If the line has one `assign`, that is its own first filter.
   - The first `assign` is the first one written `{% assign`. What stands before it does not count, and a line with
     `{%- assign` only gets nothing.
   - If the last `assign` uses `escape`, nothing is written for that object on the line. The earlier ones stay as sent.
2. **Then the outputs.** An output that starts with a member of `request`, `params` or `user`, or with `params[`, is encoded
   before its first filter, a second time if step 1 has written there. An output that uses `escape` or starts with `{{-` is
   left alone.
3. **A variable that holds a whole object.** After `{% assign r = params %}`, every `{{ r.q }}` of the template is encoded, on
   the lines above too. The `assign` has to be the first of its line, without a filter, and the only one there of that
   object. `{{ r['q'] }}` and `{{ r['params'].q }}` are left alone. `request.params` is no whole object: after
   `{% assign r = request.params %}`, `{{ r.q }}` prints the text as sent.
4. Everything else takes the text as sent.
5. **A `substitution` block goes through these steps twice.** `{% substitution %}{{ params.q }}{% endsubstitution %}` prints
   `a&amp;amp;b`. Write `{{ params.q | escape }}` there: it is encoded once.

A hyphen on the right changes nothing in the rule. But the site writes the filter behind it (`params.q - | encode %}`), so it is
no longer at the end of the tag, and the white space after the tag stays.

So a line break changes what a page prints. For `?q=a%26b`, whose text is `a&b`:

| Template on one line                                                     | Printed                   |
| ------------------------------------------------------------------------ | ------------------------- |
| `{{ params.q }}`, `{{ params.q \| strip }}`, `{{ params.q \| escape }}`  | `a&amp;b`                 |
| `{% assign a = params.q %}{{ a }}`                                       | `a&amp;b`                 |
| `{% assign a = params.q \| strip %}{{ a }}`                              | `a&amp;b`                 |
| `{% assign a = params.q %}{{ a \| escape }}`                             | `a&amp;amp;b`             |
| `{% assign a = params.q %}{% assign b = params.q %}{{ a }} {{ b }}`      | `a&b a&amp;b`             |
| `{% assign t = 'x' %}[m \| n] {% assign a = params.q \| strip %}{{ a }}` | `[m  \| encode \| n] a&b` |

With a line break between the two `assign` tags, both values of the last two rows are encoded, and the plain text stays as it
is. **Write each `assign` of a request or `user` value on a line of its own, as `{% assign`.** Minified templates need care: on one line, a
`||` in a script can get the filter, and `a` stays as sent.

**Recorded forms.** The middle column is for a line with one `assign` of that object. The right column is for a line on which a
later `assign` starts with the same object.

| Form                                                                                                   | One `assign`                                     | A later `assign` on the line                        |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | --------------------------------------------------- |
| A. `{% assign d = request.params.q \| default: '' %}{{ d }}`                                           | recorded: encoded once                           | recorded: **as sent**                               |
| B. `{% assign r = request.params.q \| replace: 'zz', '' %}{{ r }}`                                     | recorded: encoded once                           | recorded: **as sent**                               |
| C. `{% assign s = request.params.q \| split: '\|' %}{{ s[0] }}`                                        | recorded: encoded once                           | recorded: **as sent**                               |
| D. `{{ params.q \| url_decode }}`                                                                      | recorded: `%3Cb%3E&"` prints `<b>&amp;&quot;`    | recorded: the same                                  |
| E. `{% assign u = user.fullname %}{% if u contains "O'B" %}`                                           | recorded: false for `O'Brien`; `O&#39;B` is true | from the rule: true                                 |
| F. `{{ u \| json }}` after the same `assign`                                                           | recorded: `O&#39;Brien &lt;b&gt;`                | from the rule: **as stored**                        |
| G. A piece of an assigned text as a parameter: `{% include 'part' v: p[0] %}`, with `replace` in there | recorded: encoded once                           | from the rule: **as sent**                          |
| H. A loop over the pieces in a `capture`, with a second `split`                                        | recorded: encoded once                           | from the rule: **as sent**                          |
| I. `{{ d }}` of form A in a `fetchxml` condition                                                       | recorded: encoded; `a&b` finds the stored `a&b`  | recorded: **as sent**; a quote answers an XML error |

A text is encoded once, at its `assign`. After that, `split`, `include`, `cycle`, `capture` and loops hand it on as it
is. Filters work on the encoded text: `size` counts `&quot;` as six characters, and `contains 'a&b'` is false where
`contains 'a&amp;b'` is true. `json` [does nothing](#the-json-filter), so it follows the same rule.

**A `raw` block is no exception.** `{% raw %}{{ user.fullname }}{% endraw %}` prints `{{ user.fullname  | encode }}` on the
hosted site, and an `assign` in such a block counts for its line. In a template that runs in the browser, use a variable
with another name.

**Raw visitor text.** On the hosted site too, these forms print what the visitor sent:

- a filter argument: `{{ 'A' | append: params.q }}`;
- an `include` parameter: `{% include 'part' given: params.q %}`;
- `{% cycle params.q %}`, a loop over `user.roles` or another list of `user`, and `{{ user.roles | join: ',' }}`;
- every `assign` of `request`, `params` or `user` on a line except the last one of that object, and that one too on a line that
  has only `{%- assign`;
- `{% assign a = params['q'] %}{{ a }}`, also with a filter, and the same for `params[k]`, `request['params'].q` and
  `user['fullname']`;
- an object whose name is not in lower case, such as `{{ Params.q }}`, and `{{ r.q }}` after `{% assign r = Params %}`;
- a tag with `| escape` that is not the filter `escape`, such as `{{ params.q | escape_once }}`;
- `{{ request['params'].q }}` and `{{ user['fullname'] }}`;
- an output that starts with `{{-`, and `{{ r['q'] }}` or a second `r` of the same whole object on a line;
- an `assign` with a filter, if another `|` comes first after the first `assign` of the line;
- `url_decode`, for a text that was percent-encoded twice, such as `?q=%253Cb%253E`: the page gets a real `<b>`.

The site [refuses](#refused-page-addresses) a query value with markup such as `<b`, but quotes, `&` and a text that is
percent-encoded twice arrive, and `user` text can hold anything. So a visitor can add markup to such a page. Add
`escape` to the output, for example `{{ d | escape }}`. Do not add it to a text that is encoded already: it would be
encoded twice.

Inside `fetchxml` the same forms put raw text into the query. `a&b` or a quote then breaks it, and the page shows the XML
error. **A visitor can also change the query.** Add `escape` there too, or write `{{ params.q }}` directly into the
condition.

A page that sends the text percent-encoded twice and reads it with `url_decode` needs `escape` in the condition:
`{% assign a = params.q | url_decode %}`, then `value="%{{ a | escape }}%"`. Quotes, `&`, `<`, `>`, `+` and `#` then find the
stored text, `%` and `_` are wildcards, and an apostrophe finds nothing: `encodeURIComponent` leaves it alone, so it is
encoded twice. Send it as `%2527` (one hosted site, 2026-12-31).

**A request value in a FetchXML condition.** `value="%{{ request.params.q }}%"` is right as it stands. The site writes the value
HTML-encoded, and the query reads it back as the typed character, in an attribute with double or single quotation marks. This
was recorded on 2026-12-31 and 2027-01-01 in two runs, signed in and signed out, with 56 query values:

| In the condition                                                                      | `?q=%22`, the text `"`, searches for                                                            |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `{{ request.params.q }}`, also with `replace`                                         | `"`                                                                                             |
| `{{ request.params.q \| escape }}`                                                    | `"`                                                                                             |
| `{{ v }}` after `{% assign v = request.params.q %}`                                   | `"`                                                                                             |
| `{{ v \| escape }}`, `{{ request.params.q \| escape \| escape }}`, or `\| xml_escape` | the text `&quot;`                                                                               |
| `{{ request.params.q \| url_escape }}`                                                | the text `%26quot%3B`                                                                           |
| `{{ request.params.q \| escape_once }}`                                               | nothing: the raw `"` breaks the query (in Mirage with `observed.liquidEscapeOnce: passthrough`) |

- **A direct `escape` changes nothing.** The site leaves out its own encoding where a tag uses `escape`. On an assigned copy
  `escape` encodes a second time, and the query finds only rows that hold the text `&quot;`. So write `escape` directly behind
  the request value or not at all.
- **Filters see the encoded text.** `{{ request.params.q | size }}` prints 6 for `"`, and 6 for `é`, which is `&#233;`.
- **Wildcards in a visitor's value stay wildcards.** In a `like` condition `%` and `_` match other text, and `[` starts a set:
  `brack[et` is not found with `like`, but with `eq`. `escape` does not change that. Use `eq` for an exact text.
- **The comparison ignores accents.** `é` finds `e` too.
- **The address is decoded once,** and `+` in it is a space. `%2522` stays the text `%22`; send a plus sign as `%2B`.
- **A query that fails leaves its variable as it was.** The page prints the XML error, and `q.results` still holds the rows of
  an earlier `{% fetchxml q %}`.

A condition on a direct path reads the text as sent: `{% if params.q == 'a&b' %}` is true. After the `assign`, only
`a == 'a&amp;b'` is true.

**`escape_once`** hands its text on unchanged on the recorded site, so `{{ params.q | escape_once }}` prints what the visitor
sent. Mirage does the same with `observed.liquidEscapeOnce: passthrough`. By default it encodes the text there.

The hosted site prints the texts of a variable that holds `request.params` as sent. Mirage does so for a parameter that you read by
name. Where the whole collection is printed, Mirage encodes it, as a safeguard of its own.

**Addresses.** `request.url` holds `%22`, `%3C` and `%3E` decoded and keeps `%26` and `%27`. An output encodes the decoded
characters; a filter argument gets them as they are. `request.query`, `request.path_and_query` and `request.path` stay
percent-encoded as in the address. `{{ request.query | url_decode }}` decodes one level: `?q=%253Cb%253E` prints
`?q=%3Cb%3E`.

Items of `request.params` have no key and no value. Read a parameter by its name.

`{{ request.params }}`, with or without `json`, differs on purpose. A hosted site prints its server variables too, the
visitor's cookies among them. Mirage prints the query and form values only. No output of the whole collection, no loop and no count shows a cookie.
A page can read a cookie by its name, `{{ request.params.theme }}`, but never one of Mirage's own. Do not print the whole
collection on a page.

**A variable with a name of one letter cannot name a template** (recorded 2026-12-24, two runs).
`{% assign p = 'x_part' %}{% include p %}` prints `Liquid error: Length cannot be less than zero.` and a line
`Parameter name: length`, although the template exists. Two letters and more work.

**Error texts.** Some errors quote a value: `Template "…" not found.` of `include`, `… is an invalid culture identifier.` of
`format`, `decimals` and `max_decimals`, and, for a text that the filter `liquid` runs, `Unknown operator …` and
`Tag '…' was not properly terminated …`. An error in the syntax of such a text has no `Liquid error:` before it. The words are the recorded ones. The rest differs on purpose:

- The hosted site prints the value as it is. A visitor's `<b>` becomes a real tag of the page there.
- Mirage encodes the value in these texts, as a safeguard of its own.

> **Warning.** Never pass a visitor's text to `include`, or to `format` as the culture. Never run it with `liquid`. Compare it with the names you allow, and
> write the template name or the culture yourself.

The other recorded errors do not quote the value: `Parameter count mismatch.` for `5 | minus` with a text, `Input string was not in a correct format.` for `5 | take` with a text.
A date filter names a wrong date before a wrong number, `has_role` on anything but the user is an error, and
`base64_decode` hands on a text that is no base64.

**Quotes do not protect an end mark** (recorded 2026-12-24, two runs). A tag ends at its first `%}`, and an output at its first
`}}` or `%}`, also inside a quoted text. `X[{{ "a }} b" }}]` prints `X[ b" }}]`. An output that ends at `%}` stops the page:
status 200, and the whole page is `Variable '{{ "a %}' was not properly terminated with regexp: (?-mix:\}\})`.
`{% assign x = "a }} b" %}` and `{{ "a {{ b" }}` work.

### Refused page addresses

A hosted site refuses some addresses before a page renders, signed in or not (recorded 2026-12-22, two runs). Mirage answers
the same: status 500 with the site's own error page, titled "We're sorry, but something went wrong (500)".

| Part of a page request | Refused                                                               | Accepted                           |
| ---------------------- | --------------------------------------------------------------------- | ---------------------------------- |
| Query value            | `<` before a letter, `!`, `/` or `?`, and `&#`, anywhere in the value | `<` before anything else, `&`, `>` |
| Query parameter name   | nothing                                                               | everything                         |
| Path                   | every `<`, `>` and `&`                                                | everything else                    |
| Form post              | nothing by this rule; see [request validation](forms-lists-parity.md) | everything                         |

A FetchXML paging cookie starts with `<cookie`, so a page address cannot carry it as it is. Send it in a form post.

`%u003c` in a query value counts as `<`. A missing page answers a refused query with 500 instead of the 404 of the Page Not
Found page. The recorded site has that page, as Microsoft's site templates do; a site without one was not recorded and keeps
its 404. The query of a web file is not checked, but the path rule holds for it: a file `a&b.txt` cannot be opened. `HEAD`
answers the status of `GET` without a body, for a missing page too.

A private site sends a visitor without its cookie to the sign-in first, but answers a refused path with 500.

The path rule holds for the portal Web API too. It answers the same 500 page, not JSON, and changes nothing. `HEAD`
sends the headers of the page, with its length, and no body.

- A read (recorded 2026-12-22, two runs): `/_api/x_items/a%26b` and `/_api/x_items(x_code='a%26b')`. Read a row with such a
  key by its ID or with `$filter`.
- Every method with an HTML entity after the table name (recorded, two runs): `&lt;`, `&gt;` and `&amp;`, as
  written or percent-encoded, on a table, a row or a column.
- A write is refused before the request token is read, and also with the character before the table name (`<` recorded
  2026-12-24, two runs).

A `HEAD` with an entity before the table name was not recorded: it answers 406, as for any name. The query and the body are
not checked: `$filter=x_name eq '<b>'` works, and a row can hold markup. A write with a query parameter that the Web API
does not read is [refused for another reason](dataverse-parity.md), with 400 `9004010B`. The local routes under `/_sim/` do
not apply the rule.

The page has the recorded title, heading, error ID and time. It does not have the hosted script block: that is the
platform's telemetry script, with identifiers of the hosted site and request. Mirage has no telemetry service and no such
identifiers, and does not copy the platform's script. So the page is shorter than the hosted one (about 1.1 kB, not 3282
bytes) and sends nothing.

#### HEAD, OPTIONS and refused reads of the Web API

`HEAD` and `OPTIONS` of a table address answer 406 on every site, with no body, content type or `Allow`, and with
`Cache-Control: no-cache, no-store, must-revalidate` (recorded, two runs). It is the same for a set, a row and a selected
column, for a signed-in and an anonymous visitor, for a table that is enabled or not, and for a name that is no table.
A [server logic](operations.md#calls-that-a-hosted-site-refuses) address answers them the same way (recorded, two runs).
`$metadata`, `EntityDefinitions`, cloud flow, file and AI addresses under `/_api` were not recorded: they answer 406 too.

A `GET` that is refused answers JSON, whatever its `Accept` header (recorded, two runs):

| Table                                       | Status and code                                             |
| ------------------------------------------- | ----------------------------------------------------------- |
| Not enabled, by no setting or by `false`    | 404 `9004010C`, naming the logical name, not the entity set |
| No table of that name                       | 400 `9004010A`                                              |
| Enabled, the visitor has no read permission | 403 `90040120`                                              |

With `Webapi/error/innererror` `true` each of them has an `innererror`; without the setting none has one (both recorded).

The diagnostics list shows `PAGE_QUERY_REQUEST_VALIDATION` or `PAGE_PATH_REQUEST_VALIDATION` without the text.
[`observed.requestValidation: diagnostic`](../../docs/configuration.md) turns the rule off.

## Site observations

Set these in the site's [`observed`](../../docs/configuration.md#observed-platform-behaviour) block. Omitting a setting keeps the
default.

| Setting                      | Default      | Values and behaviour                                                                                                                                                                                                                                                           |
| ---------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `liquidEscapeOnce`           | `dotliquid`  | `passthrough`: `escape_once` returns its input unchanged                                                                                                                                                                                                                       |
| `liquidStripHtmlScriptText`  | `remove`     | `preserve`: `strip_html` keeps script element text                                                                                                                                                                                                                             |
| `liquidHtmlSafeInput`        | `excluded`   | `observed`: sanitized `input` elements keep `type`, `value` and `disabled`; executable attributes and unsafe schemes stay excluded                                                                                                                                             |
| `liquidRuntimeCompatibility` | `dotliquid`  | `observed`: string-array bounds errors, blank comparison and assignment, nil string-filter input, unsupported increment/decrement and for/else, parenthesized conditions, multiline parse errors, request-entry lookup restrictions                                            |
| `liquidObjectCompatibility`  | `dotliquid`  | `observed`: captured object member visibility and drop types; identity data and dynamic backend metadata errors are not synthesized                                                                                                                                            |
| `liquidMissingData`          | `diagnostic` | `empty`: captured empty FetchXML and nil entity for an unmapped root table; known-table query, permission, linked-table and infrastructure failures stay intact                                                                                                                |
| `liquidEditableMetadata`     | `minimal`    | `observed`: source-derived CMS metadata URLs for the current page with the captured working flag; no authoring endpoints. Without the setting the metadata still renders for a signed-in user whose web role is on an exported website access permission (`adx_websiteaccess`) |
| `webFileMimeCharset`         | `source`     | `utf8` (default with a declared Standard data model): every type gets a UTF-8 charset. `source`: web files keep the attachment MIME type; only a stylesheet gets the charset                                                                                                   |
| `webFileLastModified`        | `none`       | `content` (default with a declared Standard data model): web files have a `Last-Modified`, and `If-Modified-Since` can answer 304. `none`: neither. See [conditional requests](http-headers.md#last-modified-and-conditional-requests)                                         |
| `customErrors`               | `enabled`    | `disabled`: the error page's `RTGE01` server log entry names the exception (admin center **Disable custom errors**); see [error pages](#error-pages)                                                                                                                           |

Mirage answers as the recorded sites do in these cases, without a setting:

- **Numbers.** `times` converts a text, also a site setting, that it multiplies by a decimal, and a text that multiplies a
  decimal. A filter with a wrong number, text or list prints the short text of the site; the finding names the filter and
  the reason. A decimal divided by zero stays a number.
- **Filters.** There is no `sort_natural`: as with any unknown filter, its input comes back unchanged. Use `sort`.
- **HTML.** `html_safe_escape`, `newline_to_br` and `text_to_html` write `<br>` and `<img …>` without a slash.
- **Addresses.** `add_query` and `remove_query` resolve a relative path from the site root and drop its fragment.
  `path_and_query` adds the fragment to a query that is present.
- **Missing records.** A list or an advanced form that the export does not have prints a Liquid error, a view and a basic
  form print nothing, and server logic has the status 404. `COMPONENT_NOT_EXPORTED` names the missing component.
- **Redirect records.** A record of 301 answers 302; other codes and the redirect to the trailing slash stay. A record
  that names only a site marker answers 500. The finding `REDIRECT_SITE_MARKER_NULL_REFERENCE` names the redirect and the
  page of the marker: give the record that page or a URL.
- **Line end.** A page from a web template without the header and footer of the site ends with a CRLF, also text and JSON.

## Configuration records

- **Record status.** Enhanced component XML keeps the record's lifecycle `statuscode` in the component envelope;
  content fields are independent (a redirect's content `statuscode` is its HTTP status). Legacy sources without the
  envelope derive status from state.
- **Page template type.** An explicit Type selects Rewrite or Web Template even when both references are set. Rewrite
  uses the ASP.NET layout and its page copy; the web template header/footer switch applies only to web template
  responses, and resource inspection leaves an unselected web template out of the include chain. A populated portal
  route is not a physical rewrite target and answers a route-handler error. On the enhanced data model (as on a hosted
  site) `Page.aspx` and `Listing.aspx` answer 500 (`REWRITE_LAYOUT_TABLE_MISSING`: the model has no
  `adx_webpage` table), an `.aspx` page the runtime does not ship (`Home.aspx`, a missing file) answers the
  route-handler 500, and `Search.aspx` renders the header and footer around its content region as captured on a
  second site (identical bodies in both runs): `div#content-container` and `div#content` holding a native controls
  root, a script hiding `body > section.page_section` (it gets the page nonce like other platform scripts), the
  `pages-native-container` with `pages-search-summary` and its two raw attributes (`show-search-suggestions` false,
  `enable-streaming` true), and an empty `#searchErrorMessage`; there is no page heading, page copy or server form.
  No local script defines `pages-search-summary`, so the summary control stays empty locally. On the standard data model
  `Search.aspx` is [the keyword search page](#the-search-page).
  On the standard data model an unimplemented `.aspx` layout produces `REWRITE_LAYOUT_UNSUPPORTED` and falls back to
  page copy, and `Page.aspx` and `Listing.aspx` render their layouts; only the enhanced model was captured.
  The breadcrumb above a rewrite layout's title is the portal's own control, not the site's Breadcrumbs web template:
  one linked item per page of the path, hidden pages included, each with its whole title and no `title` attribute,
  written with the AntiXSS encoder, with the Bootstrap 5 item classes when `Site/BootstrapV5Enabled` is true. It is
  proven by the `page-layout` replay surface (`mirage/test/parity/cases/page-layout`) for `FullPage.aspx`,
  `WebForm.aspx` and `WebFormNoValidation.aspx`.
- **Children and associations.** Language children, component envelopes, binary attachments and role associations are
  imported as their own records. A successful association request alone does not create an effective relationship or
  permission.

## Pages and web links

**The page title** (recorded 2026-12-24, two runs, a page with the website header and footer):

- `<title>` holds the title HTML-encoded once more: `a & b` gives `a &amp; b`, and a stored `&amp;` gives `&amp;amp;`. A line
  feed, a tab, a no-break space and every character from U+0370 up are numeric references, which a browser shows as usual.
- Liquid in a title runs for `<title>` only: `Contoso {{ 1 | plus: 1 }}` gives `Contoso 2`. `page.title`, `page.adx_title` and
  `sitemap.current.title` print the source.
- The result is encoded as a whole, so a text of the visitor in a title never becomes markup. `{{ params.q }}` is encoded
  [by its own rule](#text-from-the-request-and-the-user) first: `?q=a%26b` gives `a&amp;amp;b`, and the browser shows
  `a&amp;b`. `{{ 'x' | append: params.q }}` has no second encoding.
- `{{ page.title }}` prints the title as it is stored, markup included. Write `{{ page.title | escape }}`.
- With an empty title, `<title>` is blank, `page.adx_title` is empty, and `page.title` and `sitemap.current.title` give the
  name of the page. A page without the title column shows its name in `<title>` too.
- With a [script nonce](content-security-policy.md), a `<script>` in a title gets the nonce, in the text of `<title>` as well.

Liquid `page.id` uses the exported language-content identity when there is one; host navigation keeps the root page
identity. Compare like authentication contexts: a synthetic signed-in persona gives the local authentication class,
not equal contact IDs or business data.

An explicit published language in the URL wins over `ContextLanguageCode`, then the signed-in contact's preferred
language, then the site default. Local requests that select a published language set the session language cookie.
The selected page variant supplies its template, form/list bindings and publishing state. The default document shell
uses its `adx_meta_description` or `mspp_meta_description` when an authored head snippet has no meta description.
The snippets that Mirage writes into a document itself (`Head/Bottom`, `Head/Bootstrap`, `Tracking Code`,
`Browser Title Suffix` and the `EntitySecurity/Record/*AccessDeniedMessage` texts of a refused form) are those of the
selected language, as `{{ snippets }}` answers them. A page shows a snippet's record in its own language, else in the
website's default language, else the one without a language, else any other; names that differ only in letter case are
one snippet. The page resources report and the source links name the same record. This order is a local model.
A shortcut without a title shows the title of its target page in the page's language.
The sign-in and invitation redemption pages follow the same language order: the header, footer, snippets, title and
page copy are those of the language, and a language without its own copy shows the default one. Mirage's own labels in
the sign-in content stay English; no localized hosted sign-in page has been captured.
Exported `robots.txt` and `sitemap.xml` web files follow ordinary web-file routing. Without an exported
`robots.txt`, a site observed as private (`siteVisibility: private`) answers `/robots.txt` in any letter case and with
any query as a hosted site answers it: 200 `text/plain`, `private, max-age=3600`, an inline disposition and the 26
bytes `User-agent: *\r\nDisallow: /`. A public site's platform body was not observed, so a public or unobserved site
keeps the Page Not Found answer. An exported page, code-site route, redirect or canonical match at `/robots.txt`
answers first. `/sitemap.xml` without an exported file is Page Not Found (404) on every site.

`page.parent` passes the same access check as the page: under a draft parent a published child renders for an
anonymous visitor with an empty `page.parent`, and an administrator who may preview unpublished content gets the
parent, as on a hosted site. `page.breadcrumbs` ends below the nearest ancestor that the visitor may not read: the pages
above it are missing too, Home included. Under `/x/p1/p2/p3/p4/` with an unreadable `p2`, `p3` has an empty list and no
parent, and `p4` has only `p3`. This was recorded on 2026-12-24 with a draft and with a Restrict Read rule on `p2`. A page
under a restricted page opens only with a Grant Change rule; a Restrict Read rule of its own does not open it.
`sitemap.current` and the other nodes of the site map end at the same page, `children` leaves an unreadable page out, and
`is_sitemap_ancestor` is false for `p2` and the pages above it.

`sitemap['/path/']` answers with the node that the visitor may read (recorded on 2026-12-24):

| Path                                 | Node                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| A page that the visitor may read     | The page. Below an unreadable page it has no `parent` and empty `breadcrumbs`  |
| A page that the visitor may not read | The page of the site marker `Access Denied`: its `title`, its `url`, and so on |
| No page                              | The page of the site marker `Page Not Found`                                   |

So `{% if sitemap[path] %}` does not tell whether a page exists. Compare the `url` of the node with the path. Not recorded:
a site without these two pages, a path with a query or a language code, and the path of a file. Mirage has no node there.
Nor is the name that a lookup column such as `page.adx_parentpageid` gives an unreadable page: Mirage leaves it empty.

Header and footer output caching follows `Header/OutputCache/Enabled` and `Footer/OutputCache/Enabled` (literally
`true`; the site template ships `True`, an upgraded site without the settings renders every request). A hosted site
was observed with one copy shared by every anonymous visitor whatever the path or query, a copy per signed-in
contact, an expiry 5:00 to 5:23 after the render that filled it that requests do not extend, `{% substitution %}`
rendered on every request, a Liquid error kept in the cached copy, and a template write visible after 10 to 25
seconds. Mirage keeps one copy per website, language and visitor (a contact with its web roles) for a fixed 5 minutes
from its render. A changed template source or source revision replaces the copy at once, and so does a change of the
contact's web roles (the hosted timing after a role removal differed between observations, so it is not modelled). A
cached copy is rendered again from the inputs of the request that filled it (page, URL, visitor, language and time):
request values outside `{% substitution %}` stay those of that request and every substitution block reads the current
request; data the template reads is read again. A form tag in the copy follows the page that filled it (a Rewrite page
renders none from its copy), and one inside `{% substitution %}` follows the page that is shown. A cached copy whose
template reads a request-dependent value outside `{% substitution %}` (the reads `paqvilo analyze` reports as
`PP-CACHE-001`, `website.sign_in_url` and its returnUrl included) reports `OUTPUT_CACHE_REQUEST_VALUE` (warning) each
time it is served, naming the reads. Templates that include each other through a `{% substitution %}` block count for the
same nesting limit as other includes (`Nesting too deep`).
[Output caching](https://learn.microsoft.com/power-pages/configure/enable-header-footer-output-caching).

A shortcut takes the first set target in the documented order: external URL, web page, survey, web file, event, forum.
The enhanced `mspp_shortcut` table has only the external URL, web page and web file columns. A standard export whose
shortcut selects a survey, event or forum reports `SHORTCUT_TARGET_UNSUPPORTED` with the target kind and ID. The shortcut
then has no URL, and a lower-priority web file does not take its place. Mirage does not host those targets.
[Shortcuts](https://learn.microsoft.com/power-pages/configure/place-child-nodes#manage-shortcuts) ·
[mspp_shortcut](https://learn.microsoft.com/power-apps/developer/data-platform/reference/entities/mspp_shortcut).

Authored `.webmanifest` files in an export use `application/manifest+json` when the source does not specify a media
type; a compiled code site serves them as `application/octet-stream`, as described below. Mirage preserves the authored manifest link and file bytes. The `PWAFeature` site
setting adds what a hosted site does: `{"status":"enable"}` (Studio's **Enable PWA**) puts
`<link rel="manifest" href="/PWAManifest.json">` in the head and registers `/js/sw.js?languageCode=/&version=v<id>` at
the end of the body, and `/js/sw.js` answers `application/x-javascript` with `Service-Worker-Allowed: /`;
`{"status":"disable"}`, as the site template ships it, adds the script that unregisters every service worker of the
origin. The hosted worker is Microsoft's 12,282-byte Workbox 5.1.2 build, which Mirage does not ship: the local worker
registers with the same URL, scope and headers and handles no request, so nothing is cached and no offline page is
served. The registration's version is a stable ID of the website and the language code is the captured single-language
`/`. On the hosted site the registration itself failed ("ServiceWorker script evaluation failed"). [Web App Manifest specification](https://www.w3.org/TR/appmanifest/) ·
[Power Pages SPA guide](https://learn.microsoft.com/en-us/power-pages/configure/create-code-sites).

An exported `CodeSite/Enabled` setting of `true` sets the browser's `isSpaSite` flag, including on a PAC download
without the original project. With a readable compiled landing page from `powerpages.config.json`, Mirage serves the
local build as hosted sites serve it after `pac pages upload-code-site`:

- The upload stores the landing page as the Home page copy. The root renders the Home page through the page pipeline,
  so the landing document sits inside the Home copy, with the portal scripts, the anti-forgery holder and the client
  context (`isSpaSite` `"True"`).
- An application route renders the site's Page Not Found page (the Home page when the site has none) with HTTP 200.
  The landing document takes the place of the page template's output, after the anti-forgery holder. Application
  routes are paths with no page, web file or build file, with or without a trailing slash, in any case and with a query
  string, whose extension is not a static file type (`/route.with.dot` and `/main.html` without such a file are
  routes).
- A missing file of a static file type (`.js`, `.css`, `.png`, `.json`, `.wasm` and the other types in
  `lib/code-site.mjs`) answers 404 with the platform's plain Page Not Found document. Online, some of these requests
  got an 86-byte body without a content type instead.
- Every build folder is a web page under its parent folder's page, with the Home page's template and an empty copy:
  `/assets` redirects to `/assets/`, which renders that page without the app. A build file follows the access rules of
  its folder's page, as a web file does.
- Build files, the landing page's own address and other HTML files are raw web files: no portal shell and no client
  context. Paths are case-insensitive.
- Every file is `inline` with its file name. `.js` and `.css` are `charset=utf-8` types; `.js`, `.css`, `.svg`,
  `.png`, `.ico` and `.woff2` (`application/font-woff2`) are `public, max-age=3600` with an ETag; `.json`, `.map`
  and `.txt` (both `text/plain`), `.wasm` and `.webmanifest` (both `application/octet-stream`) are
  `private, max-age=3600` without one. An HTML file is `text/html; charset=utf-8` with `no-cache, no-store,
must-revalidate`. A request that spells a path in another case gets the file with private caching and no ETag.
  `.js`, `.css`, `.json`, `.map`, `.txt` and HTML are gzip-compressed for a client that accepts it. Other types keep
  the headers of ordinary web files. [`webFileCaching: revalidate`](http-headers.md#web-file-caching) switches the caching to `no-cache`, as for other web
  files.
- `WebAssembly.instantiateStreaming` fails with a `TypeError` on the `application/octet-stream` type, as it does
  online.
- Mirage adds no `<base>` element: a relative asset URL in the landing page resolves against the route, as it does
  online, so builds use root-relative asset URLs.

The classic `adxPreviewUnpublishedEntities` cookie controls publishing preview for signed-in visitors with the exported
**Preview Unpublished Entities** website right. Preview defaults to enabled for an eligible visitor when the cookie is
absent. `false` and other values that cannot be read as `true` disable it. The
[local toggle](sim-administration.md#publishing-preview-toggle) sets or clears the cookie for an eligible browser. The
same request preference governs exported page and web-file access, filtered navigation to that content and Liquid ads.
A web file available only with preview uses `private, no-store`. See [publishing states](https://learn.microsoft.com/en-us/power-pages/configure/publishing-states)
and [classic preview permission](https://github.com/Adoxio/xRM-Portals-Community-Edition/blob/868decd55a6f/Framework/Adxstudio.Xrm/Web/Security/PreviewPermission.cs#L35-L94).

Web templates with Functional manifests still use ordinary Liquid `include` parameters. The manifest itself produces
no markup. A malformed manifest reports `WEB_TEMPLATE_MANIFEST_INVALID` without suppressing the template's body. Each
parameter is the value of its expression in the including template, so `count: 4`, `flag: false` or `items: list`
reach the component as a number, a Boolean or an array; the design studio passes strings, which the component converts
with filters such as `integer`.

Web link sets keep their exported title, copy and logical attributes by name or ID; standard exports can supply copy in
a separate file, and localized titles use the import LCID. Each set and link honors its own exported publishing state.
`Disable Page Validation` skips the target page check only. A name matches the first active set before its state is
checked, while a different readable set with the same name is still reachable by its ID. `is_sitemap_ancestor` follows
the linked page's place in the current page's ancestor chain. [Web links](https://learn.microsoft.com/en-us/power-pages/configure/manage-web-links) ·
[Liquid objects](https://learn.microsoft.com/en-us/power-pages/configure/liquid/liquid-objects) ·
[Classic publishing state source](https://github.com/Adoxio/xRM-Portals-Community-Edition/blob/868decd55a6f/Framework/Adxstudio.Xrm/Cms/PublishingStateAccessProvider.cs#L52-L87).

For users granted **Manage Web Link Sets**, `set.editable` is true on accessible sets, so the authored navigation
renders its editing branch for an eligible persona. The no-key `{% editable set %}` tag writes nothing, also for an
administrator, as on a hosted site.

`{% editable %}` wrappers follow a hosted site. The wrapper's class value is attribute-encoded
(`xrm-editable-html&#32;xrm-attribute`), `tag:` names both nested elements, and a content snippet carries
`data-languageContext` with the request language's name. A visitor with the editing right adds only `data-encoded` and
`data-liquid` (from `escape:` and `liquid:`), and a missing snippet with a default also gets `data-default` and the
language context, the attributes in ordinal order. `page.editable` follows the right on pages. `snippets.editable` is empty for
everybody, neither true nor false: `{% if snippets.editable %}` and `{% if snippets.editable == false %}` both do not hold.
An exported snippet named `editable` keeps its value there. The rights come from the export and fail closed: a content
snippet needs **Manage Content Snippets** website access, a web page a Grant Change page access rule on the page or an ancestor; **Preview Unpublished Entities** alone edits nothing.
This was recorded on 2026-12-24 for each right alone and for all of them together. The site's own
Administrators role is recorded too: `page.editable` and `editable` of a web link set are true, and both are false for a
visitor who is not signed in. Mirage reads the rights of that role from the export, not from its name. After a role change
the hosted site keeps its answer to "may this visitor edit the snippet" for some minutes, while `user.roles` follows within a minute. Mirage changes both at once. No CMS
service URLs, file browser links or editor scripts are written; `observed.liquidEditableMetadata: observed` still adds a
site's captured current-page metadata. The legacy CMS services answer as hosted: `/_services/cms` and
`/_services/portal/<website>/__templates/...` are Page Not Found, and `/_services/portal/<website>/elFinder/connector`
is a server exception ("The CMS inline editor file browser has been deprecated."). The `liquid-render` replay suite
`power-pages-hosted-f3-editable` holds the missing-snippet case. [Editable tag
contract](https://learn.microsoft.com/en-us/power-pages/configure/liquid/dataverse-liquid-tags#editable) · [Website
access permissions](https://learn.microsoft.com/en-us/power-pages/security/website-access-permission).

## Search

`{% searchindex %}` runs portal search (`mirage/lib/portal-search.mjs`).

- `Search/Enabled` false returns no results (`PORTAL_SEARCH_DISABLED`). A table is indexed when it has a view named by
  `Search/IndexQueryName` (default "Portal Search"); the view's filters apply and its first column is the title. Tables
  outside the default set also need `Search/EnableAdditionalEntities`.
- Rows come from the same secured view query as lists, so table permissions filter them. Knowledge articles must be
  published and not internal (both added to the view's FetchXML); a missing `isinternal` counts as not internal.
- Web pages are not filtered by table permissions: a page result needs the visitor to pass the page's web page access
  control rules and its ancestors', as a request for the page does, so a Restrict Read page is found only by its
  roles. A hosted site found web pages for anonymous visitors without an `adx_webpage` table permission. A site with the
  enhanced data model needs no view for them: its pages are searched by title and page copy.
- A web page in a non-visible publishing state is left out for a visitor who cannot preview unpublished content (its
  default-language content page's state decides, as page access reads it), and Dataverse search reports
  `PORTAL_SEARCH_UNPUBLISHED_PAGES_EXCLUDED`. A hosted site with Dataverse search lists such pages, with their title
  and indexed text, to every visitor, anonymous ones included; `observed.searchUnpublishedPages: listed` reproduces
  that for a site observed doing it.
- With `KnowledgeManagement/ContentAccessLevel/Enabled` true on an enhanced data model site, a hosted Customer
  Self-Service site returned no knowledge article through `knowledge.articles` or the `fetchxml` tag for any visitor
  (anonymous, signed in, with levels through roles, the contact or both), `entities.knowledgearticle[id]` still returned
  every article, and the Knowledge Article page answered 500: its server log entry RTDV01 says the entity
  `adx_webrolecontentaccesslevel` is not in the MetadataCache. The feature reads that standard-model table, which the
  enhanced model does not have, so which levels would grant is not observable there. Mirage does the same, and also
  shows no article in search (not observed: search was off on that site): `knowledge.articles`, `fetchxml` over
  `knowledgearticle` and search return none (`KNOWLEDGE_CONTENT_ACCESS_ENHANCED`), `entities` returns none either and
  reports `KNOWLEDGE_CONTENT_ACCESS_ENTITIES_UNFILTERED` (with `observed.knowledgeEntitiesContentAccess: unfiltered`
  it returns every article the table permissions admit, as the hosted site did), and the page the
  `Knowledge Article` site marker names answers 500 (`KNOWLEDGE_CONTENT_ACCESS_TABLE_MISSING`, with the RTDV01 entry on
  the generic error page when the site's error presentation is observed). Do not rely on the setting to hide articles
  read through `entities` on a hosted enhanced site: grant table permissions only to the visitors who may read them.
- On the standard data model, with `KnowledgeManagement/ContentAccessLevel/Enabled` true (default false), search
  results, totals, record-type facet counts, search summary sources, `knowledge.articles` and
  `entities.knowledgearticle` keep only the articles
  that share a content access level with
  the visitor (`mirage/lib/content-access-levels.mjs`). Levels come from the visitor's web roles (the Default level
  reaches visitors through the Anonymous Users and Authenticated Users roles), contact, parent contact and account. The
  `adx_contentaccesslevel` N:N relationships are read from the Solution metadata, and the links from local data. Only
  active levels, contacts, accounts and web roles grant. Without a level-to-article relationship every article is hidden
  (`KNOWLEDGE_CONTENT_ACCESS_UNRESOLVED`). With live data the same rule runs over the visitor's contact, parent contact and
  account, their levels and the articles of those levels, read through the live data path; when that read fails (for
  example the live Web API does not expose the level tables to the visitor), every article is hidden and
  `KNOWLEDGE_CONTENT_ACCESS_LIVE_HIDDEN` is reported once. Local model, not documented and not observed (the hosted
  site observed used the enhanced model): an article needs any one of its levels, and an article with no level is
  hidden. `entities`, the `fetchxml` tag and the Knowledge Article page's "Article Unavailable" response are not
  filtered. Levels and their links come from data only: a new article carries no level and a Default level linked to no
  web role reaches no visitor, as a hosted site creates and installs them.
  [Content access levels](https://learn.microsoft.com/en-us/power-pages/templates/dynamics-365-apps/manage-knowledge-articles-content-levels).
- Each result has `entity`, `fragment`, `id`, `logical_name`, `number`, `score`, `title` and `url`. The URL comes from
  the site marker `<logicalname>_SearchResultPage` (`Case` for incident, `Knowledge Article` for knowledgearticle) with
  `?id=`, and is empty without a marker. The fragment is up to 200 characters of the first matching value, with each
  matching word in `<em>` and escaped segment by segment. It is the start of the value, or a part around the first match
  when that match comes later; which part the hosted search shows then is not recorded.
- Parameters read: `query`, `filter` (`+column:value` and `-column:value` only; others answer 501
  `PORTAL_SEARCH_FILTER_UNSUPPORTED`), `logical_names`, `page` and `page_size` (default 10, at most 1000). Every page of
  each indexed view is read, so `approximate_total_hits` counts the matching rows the visitor may read.
- The local scan accepts ordinary terms, quoted phrases, `*` and `?` within terms, Boolean clauses and groups,
  positive `^` boosts, proximity `"a b"~N` and fuzzy `term~` / `term~N`. The Liquid tag treats a query as plain text
  when this parser detects malformed syntax (for example `term~1.5`); the default search page answers 400
  `PORTAL_SEARCH_QUERY_INVALID`. The local length and group-depth limits still apply, and a proximity phrase may take
  at most 2,000,000 steps (candidate positions times phrase words) per column.
- With Dataverse search (the default), a plain word or a phrase word matches the indexed words that share its stem
  (`mirage/lib/search-stemmer.mjs`: the Porter stemmer, with a British `-ogue` stem folded to `-og`). Hosted search
  was observed finding both pages for `lantern`, `lanterns`, `lantern AND lanterns`, `lantern*` and `"lantern"`,
  `running` for `run`, `catalogue` for `catalog`, and nothing for `runner`; the stemmer gives those results. Hosted
  search runs its own language analysis, so other word forms can match differently there. Wildcard, prefix and fuzzy
  words match the indexed words unstemmed, the `_logicalname` keyword is never stemmed, and legacy Lucene .NET search
  (`Search/EnableDataverseSearch` false) keeps exact words. `Search/Stemmer` is not read.
- Results are ordered by a local relevance model (`mirage/lib/portal-search-rank.mjs`) built from the factors the
  [search overview](https://learn.microsoft.com/en-us/power-pages/configure/search/overview#global-search) documents:
  the number of query words matched, their proximity, and the amount of text they are found in, with `^` boosts
  (below 1 too). A word scores in its best column, more by its count and less by the column's length; a fuzzy
  expansion counts half as much as an exact word; a wildcard or prefix word ignores its count; a sloppy phrase
  counts less for each position move it needs; matched words close together in one column add a bonus. Equal scores
  are ordered by title, then id (hosted ties are random). Not modelled: inverse document frequency and other index
  statistics, the hosted analysers and field weights, synonyms and natural-language interpretation. The `score`
  field is the local score, and a search whose results have different scores reports `PORTAL_SEARCH_RANKING_LOCAL`.
  - Proximity: the phrase words must fit within `N` position moves in one column (the Lucene sloppy phrase rule, so
    reversed words need `~2`). `"a b"~` is an exact phrase. A slop may precede a boost (`"a b"~3^2`).
  - Fuzzy, Dataverse search (the default): `N` is an edit distance, 2 when omitted and at most 2, with an adjacent
    transposition counting once; a value below 1 is a similarity converted to edits as the Lucene parser does, and a
    fractional value of 1 or more is a syntax error. Legacy Lucene .NET search (`Search/EnableDataverseSearch` false):
    `N` is a minimum similarity below 1 (default 0.5), kept when `1 - distance / shorter length` exceeds it; 1 or more
    is a syntax error. A wildcard term ignores `~`. Fuzzy matches are highlighted in fragments. Not modelled: the
    50-term expansion limit. [Lucene query syntax](https://lucene.apache.org/core/old_versioned_docs/versions/2_9_1/queryparsersyntax.html) ·
    [Dataverse search query syntax](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/search/query#parameters).
- `Search/Query` applies to the default search page only, never to the Liquid tag. `@Query` stands for the visitor
  query, parsed on its own (visitor text never changes the template's structure). The template supports the same
  syntax plus fields: `_logicalname:` (the table logical name as one keyword, so `-_logicalname:adx_webfile~0.9`
  excludes that table), `_title:` (the first indexed column) and any indexed column by logical name, each before a
  term, phrase or group. Membership: required and prohibited clauses, and one optional clause when none is required.
  Rank: the matched clauses add their scores with their boosts, an `@Query` clause scoring the visitor query over
  its field, so the default `_title:(@Query)` weighs a title match again and `_logicalname:adx_webpage~0.9^0.2` adds
  0.2 for web pages (`PORTAL_SEARCH_QUERY_WEIGHTS_LOCAL`).
  An invalid template is reported (`PORTAL_SEARCH_QUERY_TEMPLATE_INVALID`) and the visitor query runs alone.
- `Search/Filters` (`Label:logical,names;...`) adds a `logicalNames` drop-down to the default search page. An option
  shows the plural display name of its first table from the Solution metadata, else its label; the first option is
  the `Search/Default/FilterText` snippet (default All). A selected option restricts results like the record-type
  facet. Without the setting the page has no drop-down. The documented default value is not applied: Learn shows two
  different defaults.
- With `Search/IndexNotesAttachments` and `KnowledgeManagement/DisplayNotes` both true (both must be set: Learn gives
  conflicting defaults for `DisplayNotes`), the notes of the knowledge articles the visitor may find are searched as
  results with `logical_name` `annotation` and a `parent` (the article's id, title and url); group them with
  `Search/RecordTypeFacetsEntities` (`Downloads:annotation`). Only notes the visitor's annotation read returns, with
  the `KnowledgeManagement/NotesFilter` prefix (default `*WEB*`, removed from the indexed text) and outside another
  contact's private marker, are searched; subject, note text, file name and a text-typed body (`text/*`, JSON, XML, at
  most 1 MiB) are indexed when column security lets the visitor read them. Binary bodies are skipped
  (`PORTAL_SEARCH_ATTACHMENT_NOT_INDEXED`). The body of a cloud attachment note (an Azure file Web API `.azure.txt`
  note, or a form attachment stored in cloud storage) is a placeholder `{ Name, Type, Size, Url }` that names the
  file's storage key, so Mirage never indexes it; its subject, note text and file name are (Mirage-own). The Liquid tag
  and the default search page read a body inline on the note row or from the annotations storage route, as the
  visitor. A direct `portalSearch` caller without a body reader
  searches only inline bodies and reports `PORTAL_SEARCH_ATTACHMENT_BODY_UNAVAILABLE` for the others. A note with a
  file links to `/_entity/annotation/<id>/<website id>`, one without to its article. Web file notes are not searched:
  [Search within knowledge article attachment content](https://learn.microsoft.com/en-us/power-pages/configure/search/file-attachment)
  says they are not searchable, although the overview says otherwise.
- The default local page supports readable record-type counts and filters with `Search/FacetedView` and
  `Search/RecordTypeFacetsEntities`. It has no modified date, product and rating facets. The Liquid
  `searchindex` results contain no facets.
- With no indexed table, or Dataverse search off for the organization (`isexternalsearchindexenabled` or the platform setting
  `IsExternalSearchIndexEnabled` false), search
  prints the Liquid error of the recorded site, with the finding `PORTAL_SEARCH_UNAVAILABLE`. An export that selects legacy search (`Search/EnableDataverseSearch` false) still searches local data when
  the organization's index is off, because the local scan needs no index; with live data or live pages it does not.
  When the export has no `/search/` page, the default local page keeps the selected language, query and record type
  while paging. See [local portal routes](operations.md#local-portal-routes).

### The search page

A page whose page template rewrites to `~/Pages/Search.aspx` has one of two contents. The site setting
`Search/EnableGenerativeAI` with the value `false` gives `keyword`. Else `observed.searchPage` names the content; without
it, a site with the standard data model has `keyword` and a site with the enhanced data model has `summary`.

What follows was recorded on 2027-01-01 and 02, in two runs, on a hosted standard Bootstrap 3 site and on an enhanced
Bootstrap 5 site, unless it says otherwise.

- **`keyword`.** The breadcrumb, the page title and an empty `#searchErrorMessage`, inside the server form and without the
  page copy. The site's own web template `Faceted Search - Main Template` comes before `<!DOCTYPE html>`. The page script
  moves it behind the error message, posts the query to `/_services/search/<website id>` and fills the site's Handlebars
  templates with the answer. With `Search/FacetedView` false, or without that web template, the server draws the result
  list in the page and no search request is sent. Found results in that list were recorded on the enhanced site, page 1
  only.
- **`summary`.** The control of search with generative AI. It stays empty locally.

Both sites answer these requests to the search service alike:

| Request                                      | Answer                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| without the page token                       | 500, the platform's error page                                                        |
| with `Search/Enabled` false                  | 400, `Keyword search is disabled on site.`                                            |
| without a query                              | 200, no results and the number 0 as `itemCount`                                       |
| Dataverse search is off for the organization | 200, `There were no exact matches. Make sure search is enabled for this environment.` |

The suggestion service of both sites, a POST to `/_services/search/suggestion/<id>` with the page token, answers 200 with
no suggestions and the text `Auto suggest is disabled on site.`, and so does Mirage. No site with suggestions switched on
was recorded.

[Progressive search counts](https://learn.microsoft.com/power-pages/configure/search/progressive)
(`Search/EnableProgressiveSearchCounts`) are not simulated: the documentation describes the page, not the service's answer.

A query on an **enhanced** site:

- The search finds the web pages of the site by title and page copy, although the data model has no `adx_webpage` table to
  have a `Portal Search` view. The access rules of each page and its publishing state decide as described above. Pages that
  the visitor may not find count nowhere.
- A page is indexed twice, as the root page and as its content page. The service reads results until it has one more than
  the page of results ends with. Until they run out, `itemCount` is the count of the index, then the count of the results
  read: for 13 pages it is `"26"` in 3 pages on page 1, and `"13"` in 2 pages from page 2.
- There are two facets, the record type (`Site Components` for web pages) and the modified date. Their counts are those of
  the index, on every page. A selected record type or rating does not narrow web pages, and a sort option has no effect. A
  selected period narrows the results by the modified date, as
  [Faceted search](https://learn.microsoft.com/en-us/power-pages/configure/search/faceted) describes; this was not recorded.
  An export rarely holds the modified date of a page. Such a page counts under "All" only.

A query on a **standard** site failed on the recorded site, so its answer stays local: the keys are those that the
platform's page script reads, `itemCount` is the number of results, and the record type is the only facet. Another facet
answers 501 `PORTAL_SEARCH_FACET_UNSUPPORTED`. Without a `Search/Query` setting the standard main template sends `@(Query)`,
which has no place for the visitor's words. The enhanced site finds the same results with it. On a standard site Mirage also
searches the words, and reports `PORTAL_SEARCH_QUERY_SETTING_MISSING`.

The order of the results is local on both. The page script reads the part of Handlebars that the standard templates use
(values, `if`, `unless`, `each`, `with`, `else`, `../`, `ifvalue` and `stringFormat`); another helper is an error in the
browser console.

## Charts

`{% chart id: '<chart id>' viewid: '<view id>' %}` writes the platform's chart
markup, a `div.crm-chart` naming the chart, the view, the language and the chart service. The platform chart script
(on a page whose captured platform shell loads it) draws it from
`GET /_services/visualizations/get-chart-builder?chartId=&viewId=`, which Mirage answers from the exported system
chart (`Entities/<table>/Visualizations/`) and view (`mirage/lib/portal-chart-builder.mjs`), with the keys of the hosted
answer:

- `FetchXml` is the chart's aggregate fetch with the view's root filters added, written as the platform writes it (two
  spaces, CRLF, ` />`); `OuterQuery.Query` is the chart's own fetch. The linked tables of a view and its conditions on
  them are not added, so such a chart can count rows outside the view; `PORTAL_CHART_VIEW_LINKS_SKIPPED` names the chart
  and the view.
- `DataJson` is `for(;;);` and the aggregate rows the visitor may read: `RowId`, `RowType` (the table's object type
  code), each column alias with its text and `<alias>_Value` with its value; a measure's text has two decimals. The text
  of a group is the label of a choice or Yes/No column in the visitor's site language, or the name of a lookup's row; it
  is the value itself when there is no label. `Data` holds the same rows as platform entity records.
- `Query`, `ChartDefinition.Fetch` and `ChartDefinition.DataDescription` are the merged fetch as the platform's query
  object. Its mapped values are the captured ones and the `fetch.xsd` orders they belong to (aggregates `count`,
  `countcolumn`, `sum`, `avg`, `min`, `max`; filters `and`, `or`; condition `eq`); another operator is null and
  reported as `PORTAL_CHART_QUERY_MODEL_PARTIAL`.
- `AttributeMetadata`, `EntityMetadata` and `ChartDefinition.PrimaryEntityMetadata` come from the Solution metadata,
  the last one as Mirage's RetrieveEntity metadata of the table; `ViewDefinition` is the exported view.
  `ResourceManagerStringOverrides` (en-US) and the constant flags of `AttributeMetadata` are copied as captured.
- Without a table permission that grants read the answer is `{"ChartDefinition":"","EntityPermissionDenied":true}`,
  and the chart script shows "You don't have the appropriate permissions." An unknown chart or view answers 404
  `PORTAL_CHART_NOT_FOUND`.

## Error pages

Every HTTP 500 server exception of a GET page request answers the page that the recorded sites returned for each one. The page names no reason. Read it in the findings (`/_sim/`); the
response header `x-sim-error-code` has the code of the finding. These exceptions are: a rewrite layout or route handler
failure, a refused page address, a site-marker redirect's null
reference, the legacy CMS file browser and a failed page render. The page has the generic title and a dialog with the
heading, `Error ID # [<id>]` (a fresh local UUID) and the UTC time; no exception text is shown. Before the dialog a
script hands the server log to the Power Pages DevTools extension (`updateDevToolRuntime`), also for anonymous
visitors: `RTSS09` when `HTTP/X-Content-Type-Options` is not `nosniff`, `RTDV01` with the Dataverse message for a
Dataverse error, then `RTGE01` "Error occurred : ", which names the exception only with `observed.customErrors:
disabled` (the admin center's **Disable custom errors**). The hosted log's Dataverse request timings (`RTPMDV`), its
telemetry scripts and stylesheet are not produced. An exported `Portal Generic Error` snippet replaces the heading inside
the same dialog, after the same server log: Mirage chooses the localized snippet, honors its Text or HTML type and skips
Liquid. The hosted site observed had no such snippet, so its place in the dialog is inferred; another hosted site showed
the snippet with `Error ID: [<id>]`, date and portal ID lines, which the newer dialog replaces. Other methods, statuses
and API responses retain their normal response. One page has the error page of the site for every method: a page whose form
reads a table over [the limit of joins](dataverse-parity.md#joins-that-permissions-add). [Power
Pages error log](https://learn.microsoft.com/en-us/power-pages/admin/view-portal-error-log).

## Golden-liquid conformance

`paqvilo mirage liquid-conformance` runs a [golden-liquid](https://github.com/jg-rp/golden-liquid) suite file through
the renderer and classifies each case that differs from the Shopify Liquid expectation. The suite is not bundled:
download the version pinned in `mirage/lib/liquid-conformance-rules.json`.

```sh
paqvilo mirage liquid-conformance --suite <golden_liquid.json> --markdown --out .paqvilo/liquid-conformance.md
```

Options: `--rules FILE` (default `mirage/lib/liquid-conformance-rules.json`), `--json` or `--markdown` (default: a
plain-text summary; passing both is a usage error), `--out FILE` (default standard output; never the suite or rules
file; its parent folder is created), `--timeout MS` (per case, default 5000). The report is informational: the command
exits 0 when cases differ and exits 2 only for invalid options or when the suite, rules or output file cannot be read
or written.

A rules file has `suite` (the pinned source), `reasons` (key → evidence text) and `rules`, each
`{ match: { name } | { tag }, category, reason, dotliquid? }`: a name rule wins over a tag rule, `reason` is a key of
`reasons` or literal text, and `dotliquid` records the reference output per DotLiquid build (`master`, `2.0.385`,
`2.0.64`), as `{ output }` or `{ error }`.

| Category               | Meaning                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| `platform-unsupported` | A tag, filter or syntax that DotLiquid and Power Pages do not provide                                      |
| `dotliquid-divergence` | Mirage renders what DotLiquid (or the filter Power Pages registers over it) renders, unlike Shopify Liquid |
| `engine-gap`           | Mirage differs from DotLiquid; a differing case without a rule lands here too                              |

Name rules that match no differing case are listed as stale (`staleRules`), split into rules whose case now passes
(`passingRules`) and rules whose case is absent from the suite (`missingRules`); an unused tag rule is not reported. The
default rules compare the public suite with DotLiquid, not with a live site. Each case runs with its own data and
partials, empty portal settings and objects, and an invalid case passes when any Liquid error is raised. For portal
context or exact error text, write a renderer test or record a reference comparison; reduce an engine issue to a
synthetic test in `mirage/test/`.
