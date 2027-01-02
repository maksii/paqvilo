# Compare a deployment profile with the hosted site

A [deployment profile](deployment-profiles.md) says what an environment should have. The hosted site can have something
else, because somebody changed a setting there or a value never reached the profile. Three steps show it and close the gap
locally:

1. `capture-configuration` reads what the hosted site has and stores it.
2. `compare-hosted` compares the stored values with the profile and the export.
3. `compare-hosted --draft` writes the differences as [corrections](corrections.md) for you to review.

Nothing here changes the hosted site, the export or a profile. For the rows of tables, and for a few named portal records,
see [rows from the hosted site](hosted-data.md).

```sh
npx --no-install paqvilo mirage capture-configuration --site sample --env dev --organisation https://contoso-dev.crm4.dynamics.com --cdp http://127.0.0.1:9222
npx --no-install paqvilo mirage compare-hosted --site sample --env dev
npx --no-install paqvilo mirage compare-hosted --site sample --env dev --draft corrections/dev-draft.yml --report reports/dev.md
```

## Capture the hosted values

The configuration of a site cannot be read through the site itself. It lies in the Dataverse organisation of the
environment, so the command asks the Web API of that organisation. `--organisation` is its address, and `--cdp` is the
debugging address of a browser in which you are signed in to it. The person needs read access to the tables of the site.

**What is sent.** `GET` requests to `/api/data/v9.2/` of that one address, and nothing else. No redirect and no address
elsewhere is followed. The browser's cookies are used in place and are not stored.

**What is read.** The website with the ID of the export (or `--website`), in the enhanced or the standard data model:

| Record           | Compared                                                                    |
| ---------------- | --------------------------------------------------------------------------- |
| Content snippet  | Value, state                                                                |
| Site setting     | Value, state, and the environment variable that gives the value             |
| Site marker      | Page, state                                                                 |
| Web file         | State                                                                       |
| Web template     | Source, state                                                               |
| Web page         | Copy, custom CSS, custom JavaScript, state                                  |
| Web role         | Whether it is for anonymous or authenticated users, state                   |
| Table permission | Table, scope, the six rights, web roles, state                              |
| Page rule        | Right, web roles, state                                                     |
| Website access   | The four rights, web roles, state                                           |
| Variable         | Value or default, for the names that a Solution, a profile or a setting has |

Any other field that a profile patches is read too, where the table can be read.

Of some records the capture also holds what a new one needs, so that the draft can add a record that only the hosted site
has. These fields are not compared, except by an entry that states them:

| Record           | Read for a new record                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Web page         | Root page, partial URL, parent, page template, publishing state, title, summary, order, hidden from the site map, form and list |
| Web file         | Partial URL, parent, MIME type, publishing state, order, hidden from the site map, release and expiration date                  |
| Table permission | Name, parent permission and its relationship, contact and account relationship, custom query                                    |
| Page rule        | Page, scope, publishing states                                                                                                  |

The web roles of a page rule and of a website access come from the relationships of the standard tables, and in the enhanced
data model from the content of the site component. Without the key there, or with an empty list, the record names nobody: a
Restrict Read rule then lets nobody in, and only another rule of the page can open it. A link between two components gives no role. A record whose content
cannot be read has unknown roles, which are `not readable`.

A standard record lists only the linked records that the signed-in person may read, and does not say that others are missing.
So when the person's read privilege for the table of web roles or publishing states is not `Global`, or cannot be read, the
capture marks these lists as incomplete. A role that is there is still compared; for one that is missing the comparison says
`not readable`, and the record gets no entry for a new record. A relationship that an organisation does not know is left out
in the same way.

The author of a page and the contacts of a web role are never read, nor is the content of a file. The rules for
[secrets](#secrets) hold for each of these fields too.

**What is stored.** One file for each site and environment, `.paqvilo/hosted-configuration/<site>/<environment>.json`,
with the time, the organisation, the website, the data model and the display name of the person. A new capture replaces it.
It is private to your account, and Git must keep ignoring `.paqvilo/`.

**Refused.**

- An environment marked `caution: true`, and any address that such an environment has. There is no option to allow it.
- When the site has an environment marked `caution: true`: a website whose primary domain name is not the address of the
  selected environment, or that has none. Nothing shows that it is another one. Without such an environment the capture is
  stored, and a note asks you to check the organisation. The website record states one address only. So for a site that
  answers at a custom domain and at its `powerappsportals.com` name, `url` of the environment must be the primary one; the
  message names it.
- A website named with `--website` that has neither the ID in the export nor the address of the environment: no comparison
  could use it.
- A sign-in page, a redirect or HTTP 401. Sign in, then capture again. Nothing is stored.
- A website that the organisation does not have. The message names those it has.

The website is read first and checked before anything else is asked.

**Used for one place only.** A capture belongs to its site, environment, portal address and website. When the address of the
environment changes in the catalogue, or the source becomes the export of another website, `compare-hosted`, `compare-data`
and `lense doctor` refuse the old capture (`unusable_capture`): take it again. On a disk that ignores letter case, two
environments such as `Dev` and `dev` share one file, so only the last one captured can be compared.

## Read the comparison

```text
dev and dev
  hosted values captured 2026-05-04T08:00:00.000Z (0 days old) from https://contoso-dev.crm4.dynamics.com, enhanced data model
  only here    contentsnippet Orders/LocalOnly: the hosted site has no such record
  differs      Search/Enabled: dev false, hosted true
  differs      x_ServiceUrl: dev A, hosted B
```

A record is found by its ID, else by its name and language when only one record on each side has them. Flags, numbers and
short options are printed, other values are letters, as in
[`compare-profiles`](deployment-profiles.md#compare-the-profiles). The comparison cannot know which side is right.

An environment is compared with the profile that its `deploymentProfile` names, else with the profile of its own name. A
profile of the site's `deploymentProfiles` needs no file in the export, and letter case does not matter.
A person without any right to a table gets HTTP 403, and its kind is `not readable`. A person with a right to some rows only
gets a list without the others, which can be empty, and nothing in the answer says so. So for each kind, and for the
environment variables, the capture asks how far the read privilege of the person for its table goes
(`RetrieveUserPrivilegeByPrivilegeName`, a `GET`):

- `Global`, which is every row of the organisation: a record that the list lacks is not on the hosted site, and the one
  here is `only here`.
- Any other depth, or no answer: a record here that the list lacks is `not readable`, and no draft switches it off. This
  also holds when the hosted site does not have it. The records that were read are compared as usual.

In the enhanced data model all kinds lie in one table. In the standard one each kind has its own, and so its own answer. The
capture names the kinds that it may not have in full; take it with an account that sees the whole site to compare those
too. In the same way a variable without a value row is compared with its default only when the person may read every value.

A field that links to another record, such as the page of a site marker, is equal when both sides name the same record, also
when that record has another ID on the hosted site. The output shows the ID that it has here.

A declared variable without any local value is only named (`no value here`, `undefinedVariables` in JSON).
[`compare-profiles`](deployment-profiles.md#compare-the-profiles) reports it, with what reads it.

`--env dev --profiles test` compares another pair. A site without profiles compares the export alone. The export is also
what is compared for a section that `deploymentProfiles.enabled` switches off: its profile file is then not read.

A site setting that the hosted site has without a value is equal to one that is empty or absent here. `true` and `True` are
equal in a setting that the platform itself reads, such as `Search/Enabled`, and wherever the export states the flag without
quotes, because YAML does not keep its letters. In any other setting they are two texts, as Liquid can compare them.

Below a text of several lines that differs, the output shows the changed lines with two lines around them, up to 60 lines
(`difference` in JSON). A text that is hidden has none.

A snippet, a setting, a marker, a template or a role that the hosted site has **twice** under one name and language is named
once, with the IDs of both. When neither ID is the exported one, the exported record is not compared. Pages and files can
share a name below different parents, and the name of a table permission or an access rule is only a label, so those are
never called twice.

A page shows the copy, the style sheet, the script and the summary of its **content page**, and its title. Where the export
has an active content page, a difference of these on the root page has no visible effect. It is listed as information.

| Finding                          | Severity         | Meaning                                                                             |
| -------------------------------- | ---------------- | ----------------------------------------------------------------------------------- |
| `HOSTED_VALUE_DIFFERS`           | warning          | Both sides have a value, and they are not the same                                  |
| `HOSTED_VALUE_MISSING`           | warning          | Only the profile or the export has a value                                          |
| `HOSTED_VALUE_ONLY_HOSTED`       | warning          | Only the hosted site has a value                                                    |
| `HOSTED_STATE_DIFFERS`           | warning          | The record is active on one side only; its values are not compared                  |
| `HOSTED_RECORD_MISSING`          | warning          | The hosted site has no such record                                                  |
| `HOSTED_RECORD_ONLY_HOSTED`      | warning          | Only the hosted site has the record                                                 |
| `HOSTED_RECORD_TWICE`            | warning          | The hosted site has two active records of one name and language                     |
| `HOSTED_CORRECTION_CONTRADICTED` | warning          | A correction with `purpose: matches-live` states what the hosted site does not have |
| `HOSTED_VALUE_NOT_SHOWN`         | info             | A text of a root page differs, and its content page is shown instead                |
| `HOSTED_WHITESPACE_DIFFERS`      | info             | Only white space at the end of lines differs                                        |
| `HOSTED_VALUE_NOT_READABLE`      | info             | Not captured, or the person may not read it. It is not counted as equal             |
| `HOSTED_CAPTURE_STALE`           | error            | The capture is older than `--max-age` days (default 7)                              |
| `HOSTED_CAPTURE_MISSING`         | warning or error | The environment was never captured; an error when you named it                      |
| `HOSTED_ENVIRONMENT_MISSING`     | info             | No environment belongs to the profile                                               |
| `HOSTED_PROFILE_NOT_READ`        | error            | The profile cannot be loaded                                                        |

A difference is marked `corrected locally by <id>`, and is information only, when a configured correction is applied for
that profile and gives the hosted value. A correction that is not applied, for example because the source has changed, or
that gives another value leaves the difference open: the finding names it in `unrepaired`, and the draft has an entry for
the difference. Delete the old entry when you take the new one. `target` in JSON is what a correction names, and the text
shows it where the name alone does not tell the record, such as `{ contentsnippet: Greeting, language: en-US }`.

The command exits 0 with differences, and 1 when nothing was compared or a finding is an error. With `--fail-on` it exits 1
only for findings of that severity or a higher one: `--fail-on warning` fails for each open difference and each
contradicted correction. It also exits 1 when nothing was compared, except with `--fail-on none`. `--fail-on-rule CODE[,CODE]` (repeatable) also exits 1 for each finding with one of these codes,
whatever `--fail-on` is, and when nothing was compared. An unknown code is refused. `failOnRules` in the JSON has the number
of findings by code. To fail only when a correction no longer matches the hosted site:

```sh
npx --no-install paqvilo mirage compare-hosted --site sample --env dev --fail-on-rule HOSTED_CORRECTION_CONTRADICTED
```

Such a claim that could not be checked, for example `not-readable`, is no finding; `corrections` in the JSON has it.

`paqvilo lense doctor --mirage` prints the age of each capture and the number of open differences, or that none was taken.
For a site that links a project it compares the portal of the project that a start of the site opens.

### Corrections that claim to match the hosted site

A correction with `purpose: matches-live` was true when somebody wrote it. Each comparison checks it against the capture,
in the field that the entry names, also when the profile never differed there. `corrections` in the JSON of a comparison has
one item for each such entry of the profile, `{ id, outcome, why, status, change, target, field, record }`:

| `outcome`      | Meaning                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `confirmed`    | The hosted site has what the entry states                                                      |
| `contradicted` | The hosted site has another value, or lacks the record. This is a finding, and a warning       |
| `not-readable` | The capture has the field without a value that can be compared, for example because of a right |
| `not-captured` | The capture does not hold the field or the record kind, or was taken without the variable      |
| `not-applied`  | The entry did not apply in this run, so nothing is claimed                                     |

A record that `create` adds is checked field by field, and a link to a record with another ID here counts as the same. Once
the record is gone from the hosted site, the entry is `contradicted`. This holds for the last record of a kind too, except
where [the person may not read every row](#read-the-comparison) or nothing tells it: then it is `not-readable`.

Only `confirmed` means that somebody looked and it was so. `why` says the reason of every other outcome and holds no
value. An entry with `replace`, `include` or `exclude` is checked for its own lines, roles or items; the rest of the field
is compared as usual. When a later entry replaces the lines of an earlier one, the earlier one is not confirmed by the
result: each entry claims what it writes itself. The text output names each entry that is not confirmed, and the numbers.

A deployment profile that only the export has is compared with the entries that name it in `profiles`, as a start with it
reads them. A corrections file can name it only while `deploymentProfiles` of the site has no `profiles`.

## Review the draft

`--draft FILE` writes one correction for each open difference, with `purpose: matches-live` and the capture as `evidence`.
Each one states the value it expects now, so it stops applying when the profile is repaired.

**Nothing applies the draft.** Read every entry, correct its `reason`, and delete those that you do not want. Then name the
file in [`corrections`](corrections.md) and run `paqvilo mirage corrections`. No option registers it for you.

- Entries that change who may read or write have `changesAccess: true` and a comment. The output lists them apart: decide
  about each one.
- A text of which a few lines differ becomes [`replace`](corrections.md) steps with those lines. Each step stops applying
  when its lines are no longer there. When the steps would hold half of the text or more, the entry has the whole text, and
  the hash of the present one in `expect`.
- A record that the hosted site has twice, one whose name the export has under another ID, and a text of a root page that no
  page shows get no entry. The top of the file names them.
- A variable that nothing here defines is declared with `create`.
- A web role that only one side assigns becomes `include` or `exclude`; the other roles of the record stay.
- A record that only the hosted site has becomes [`create`](corrections.md#records-that-the-export-lacks) with the ID that
  it has there: a snippet, setting, marker, template, web role, table permission, web page, web file, page rule or website
  access. It stands after the entries for the records that it names, and its `reason` lists those and what the record
  gives to a visitor. A web role that it creates is then also assigned to the exported records that have it there.
- A new web file has no content in the draft. Name the draft in `corrections`, then run
  [`capture-web-files`](platform-resources.md#web-files-without-content).
- The top of the file lists what no entry states, with the reason. Of a new record that is a page template, a language, a
  publishing state, a form or a list that the export does not have, a relationship that the scope of a permission needs
  and the hosted record lacks, links that the organisation did not give to the capture or not in full, or a secret in one of
  its fields. What names such a record is left out too.
- A link to a record that is not here gets no entry, unless the draft also creates that record.
- For a profile file that only the export has, the entries name it in `profiles`. When `deploymentProfiles.profiles` of the
  site names other profiles, a corrections file cannot name this one, and there is no draft: add it there first.
- An entry for a profile [also applies to the profiles that extend it](corrections.md). When the run compares such a profile
  and the entry would be wrong there, it is left out with the reason: give the value in the profile files. When both need
  the same change, one entry serves both. When the other profile was not compared, the entry has the comment
  `ALSO APPLIES TO`, and the output and `alsoFor` in the JSON name it.
- A stale capture gives no draft.

**Made again**, the draft keeps your work. The ID of an entry comes from its profile, environment, record and field. An
entry whose ID the file has already stays as it is, edited or not, and only new ones are added. An entry that you deleted
comes back while the difference exists. The output names the entries whose record and field this run compared and found
equal; delete them yourself. It does not name an entry of another profile, one that could not be read now, or one whose
difference only a correction in use closes: that one is still needed.

The output also names each kept entry whose change is not the one that this run would write (`changed` in JSON), because
you edited it or because a value changed since. Compare the two, or delete the entry and draft again.

**One environment for each profile.** A correction names a profile and no environment. So two environments that are compared
with the same profile, or with the export alone, give no common draft: make one with `--env` for each, in files of their
own, and name only one of them in `corrections`.

## Hand the differences to the owner of the profile

`--report FILE.md` or `.json` lists for each difference the record, the file, both values and what to change in the
profile. For a text of several lines it shows the changed lines. It leaves out secrets and, where the changed lines do not
say it all, texts of more than 2000 characters. Records that only the hosted site has are listed first, by kind, with what
each one gives: the rights, table, scope and web roles of a permission, or the address of a page (`grants` in JSON). It holds other hosted values: check it before you
send it.

`--report` and `--draft` cannot name a file that the command reads, such as a capture, a profile or a corrections file in
use, also not through a link. The command then writes nothing.

Both files leave out each value that the capture keeps as a hash, and each text that repeats such a value of 12 characters
or more of your export. They are ordinary files that others on the machine can read, unlike the capture.

## Secrets

A value counts as a secret when the toolkit masks it elsewhere: by the name of its setting or variable (such as a key, a
secret, a password, a token or a connection), by its text (such as a connection string, a generated key or an address with
a credential), by the Secret type of a variable, or because the local value is one.

The name of a snippet counts like that of a setting. The name of any other record, such as a page called `Reset password`, is
a label and makes no field of it a secret; its texts are still checked. Only a page text or a template source that is one
single word without markup is judged by that name too.

A value also counts as a secret because of its use, whatever its own name is: a variable that a site setting such as `.../ClientSecret`
reads, here or in the hosted site, or that a cloud flow, a plug-in step, server logic or a template puts into a field or a
code variable such as `apiKey`. So does any text that repeats a secret of 12 characters or more, and a variable that only a
hosted setting names and that cannot be read. `compare-profiles` masks values by their use too.

Of a secret, the capture holds only a hash made with a random key, `.paqvilo/hosted-configuration/hash.key`. That is enough
to say `equal` or `differs`. A capture names the key that it was made with. When the key file is gone, or the next capture of
another environment has made a new one, its secrets are `not readable` until you take it again. Reports say `secret`, and
the draft has a `FILL IN` line instead of an entry: take the value from your own vault, and put it in the
[`secrets` setting](../../docs/configuration.md#local-runtime-options) or an ignored profile file.

### Values that nothing proves harmless

A secret can have an ordinary name and text, and code can pass it on in ways that no reading of it follows. So the capture
keeps the value of an environment variable or a site setting as text only when something shows that it is no secret:

- **Its form:** yes or no, a number of up to three digits, the ID of a record of the site, or a plain address. A longer
  number can be a PIN, also in a variable of the number type.
- **The platform setting it fills**, when the value also has the form of that setting: column names in
  `Webapi/<table>/fields` (also a lookup as `_<name>_value`, and a name with capital letters such as the navigation
  property `x_Customer` when a source or a hosted page binds, expands or links it or a Solution declares it), labels with platform tables in `Search/Filters` and
  `Search/RecordTypeFacetsEntities`, `*WEB*` in `KnowledgeManagement/NotesFilter`, a header such as `HTTP/X-Frame-Options`, an ID in the
  `ClientId` of a sign-in provider, a time span such as `00:03:00` in
  `Authentication/LoginThrottling/MaxAttemptsTimeLimitTimeSpan`, a format such as `dd.MM.yyyy` in `DateTime/DateFormat`, or
  whole thousands in `Summarization/Data/ContentSizeLimit`. The same value in an ordinary setting is a hash.
- **A page that prints it:** a label or the path of a link writes the value with `{{ settings['...'] }}` for every visitor.
  The label has to be on the hosted site, in the copy of a page or in a web template or snippet that a page always includes.
  The export says which pages and page templates there are. A label in a template that no page includes, or in a file that
  only exists here, proves nothing. Nor does a page that a visitor who is not signed in cannot read: one that an access
  rule restricts, one below such a page, or a draft. The rules of the export and of the hosted site both count.
  A check such as `{% if settings['...'] != blank %}` prints nothing, so it proves nothing. Nor does a mention in a Liquid or
  HTML comment or in `raw` text. One other use is enough to leave the value open: a script, a header, a flow, a plug-in, a
  Liquid `assign`, or a label inside a loop or a check of anything but that this setting has a value. So is a source that
  cannot be searched in full, such as an archive, or code that computes the name that it asks for.
- **You:** the setting `mirage.plainValues` names it.

An address is **plain** when it has no credentials, query or fragment, and each label of its host and each part of its path
reads like a name. Such a part has up to 24 characters and three words, and two digits at most. Its words look like words: they
have vowels, no long run of consonants and few rare letters, and one can be a short form such as `crm`. So
`https://orders.example.test/api/v2` stays readable, and `https://eo1a2b3c4d5e6f7g8h.example.test/` is a hash: who knows
such an address can use it. This holds for an address that a page prints too. Some ordinary names do not pass; list those
in `mirage.plainValues`.

Every other value is stored as the same hash and reported as
`kept as a hash because its use could not be classified`. It is still compared. Reports show `hidden`, and the draft has a
`FILL IN` line with its name instead of an entry: supply the value yourself. Any text that repeats such a value of 12
characters or more is a hash too.

`capture-configuration` names these values. Review each one in the organisation, list those that are no secret, and capture
again:

```yaml
mirage:
  plainValues:
    - Orders/Region
    - x_SupportTeam
```

A value that is a secret by its name, type, text or use stays a hash, whether it is listed or not, and the capture says so.

The search reads the portal export, the configured Solution roots and the texts of the hosted site. Hosted flows, plug-ins
and server logic that differ from these sources are not read. Texts such as snippets and templates are kept as they are,
unless they hold a secret that is recognised: read a draft before you commit it. `compare-profiles` shows values of your own
files and masks only known secrets.

## Error codes

With `--json`, a failed `capture-configuration`, `compare-hosted` or `compare-profiles` exits 1 and prints
`{ "ok": false, "error": { "code", "message" } }`. Findings are no failures of the command: they are in `comparisons`.

| Code                       | Meaning                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `caution_environment`      | The environment is marked `caution: true`, or nothing shows that the website is another one |
| `sign_in_required`         | The organisation asked for a sign-in                                                        |
| `site_not_found`           | The organisation has no readable website with this ID                                       |
| `unexpected_address`       | The organisation named a next page outside its Web API                                      |
| `capture_failed`           | The organisation did not answer, or not as its Web API does                                 |
| `unusable_capture`         | The capture is damaged, or of another version, site, environment, address or website        |
| `stale_capture`            | `--draft` with a capture older than `--max-age`                                             |
| `invalid_argument`         | An option has a wrong value, or the draft cannot go into this file                          |
| `unsupported_option`       | The command has no such option                                                              |
| `CONFIG_NOT_FOUND`         | There is no catalogue                                                                       |
| `InvalidCorrections`       | A corrections file cannot be used                                                           |
| `InvalidDeploymentProfile` | A deployment profile cannot be used                                                         |
| `MIRAGE_FAILED`            | Any other failure without a code of its own: read the message                               |

An error of the operating system keeps the code of Node.js, such as `ENOENT`.

## Not compared

- The content of web files. [`capture-web-files`](platform-resources.md#web-files-without-content) reads files that the
  export lacks.
- The parent of a table permission and the address of a page, when both sides have the record.
- Who has a web role: the contacts of a role are personal data.
- Connection references, and variables that nothing here names.
- In the standard data model, records that do not name their website, such as single links and form steps.
