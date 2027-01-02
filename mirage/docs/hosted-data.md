# Take rows from the hosted site

An export has the source of a site, not its data. A project also needs some of the rows that exist only on the hosted
site: content snippets that somebody added there, and the rows of tables that it uses as configuration, such as switches,
texts and reference values. You declare what may be read, and the toolkit writes it into files that you review.

| What is missing locally                                           | Where it goes                          | Taken by                                     |
| ----------------------------------------------------------------- | -------------------------------------- | -------------------------------------------- |
| Content snippets, site settings, site markers, web templates      | A [corrections](corrections.md) file   | `capture-configuration`, then `compare-data` |
| Rows of a Dataverse table                                         | A dataset file, applied when you start | `capture-data`, then `compare-data`          |
| Variables, permissions, page copy and other changed configuration | A corrections file                     | [`compare-hosted`](hosted-comparison.md)     |

Portal records do not go into a dataset, however many there are: a site renders them from its source, and a row in a table
of Dataverse does not change that. One corrections file can hold any number of them.

Nothing here changes the hosted site or the export.

## Example

The site `sample` has three content snippets that its export lacks. Its pages also read the table `x_featureswitch`, whose
lookup `x_region` names a row of `x_region`, and `x_setting`, a table of names and values with the columns `x_key` and
`x_value`.

**1. Declare** what may be read, in the catalogue:

```yaml
sites:
  sample:
    source: portals/sample
    environments:
      dev: https://contoso-dev.example.invalid
    mirage:
      hostedData:
        switches:
          file: ./data/switches.json
          tables:
            x_featureswitch:
              columns: [x_name, x_enabled, x_region]
              filter: statecode eq 0
              limit: 200
            x_region:
              columns: [x_name]
            x_setting:
              columns: [x_key, x_value]
              reviewedColumns: [x_key]
        texts:
          records:
            contentsnippet: [Orders/Title, Orders/Hint, 'Footer/*']
```

The name `x_key` marks a secret, so the declaration needs `reviewedColumns`: somebody looked at the table and saw that the
column holds names such as `Orders/PageSize`. A row with the key `ApiKey` is still not taken with its value, and the capture
says so:

```text
  switches: x_setting: 14 rows
    x_value: 1 value not taken
    ApiKey: x_value not taken: looks like a secret
```

**2. Capture.** Sign in to the organisation in a browser with a debugging address. The second command is for `records`
only:

```sh
npx --no-install paqvilo mirage capture-data --site sample --env dev --organisation https://contoso-dev.crm4.dynamics.com --cdp http://127.0.0.1:9222
npx --no-install paqvilo mirage capture-configuration --site sample --env dev --organisation https://contoso-dev.crm4.dynamics.com --cdp http://127.0.0.1:9222
```

**3. Compare**, and write the files when the differences are what you expect:

```sh
npx --no-install paqvilo mirage compare-data --site sample --env dev
npx --no-install paqvilo mirage compare-data --site sample --env dev --draft --draft-corrections corrections/texts.yml
```

**4. Review** both files. Then name the corrections in the catalogue; the dataset needs no further setting:

```yaml
mirage:
  corrections: ./corrections/texts.yml
```

**5. Start.** The snippets render, and the tables have the rows:

```sh
npx --no-install paqvilo mirage start --site sample
```

## Declaration

`hostedData` maps a dataset ID to what it holds. `capture-data` reads no row of a table that is not declared. `records` select
what `compare-data` shows and drafts: `capture-configuration` reads [all the configuration of the
site](hosted-comparison.md#capture-the-hosted-values), with its own rules for secrets.

| Key       | Meaning                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `tables`  | Tables by logical name                                                                                                     |
| `file`    | The `.json` file of their rows, relative to the catalogue. Required with `tables`                                          |
| `atStart` | `false`: a start applies the file only when its startup profile names the dataset. Default: `true`                         |
| `records` | Names of portal records by kind: `contentsnippet`, `sitemarker`, `sitesetting`, `webtemplate`. A name can end with one `*` |

Each table has:

| Key               | Meaning                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `columns`         | Logical names, each stated. There is no way to ask for all. The ID is always read               |
| `reviewedColumns` | Those of `columns` whose names mark a secret, after you looked at their values. See below       |
| `plainColumns`    | Those of `columns` whose values are plain text, whatever a name says. See below                 |
| `filter`          | An OData filter, as in the Web API: `statecode eq 0`. View names and FetchXML are not supported |
| `limit`           | The most rows, 1 to 50000 (default 500). A table with more is not captured, never cut           |
| `personalData`    | `true` states that rows about people are meant. See below                                       |

Names of tables and columns can have capitals, as in a schema name: `x_FeatureSwitch` is `x_featureswitch`.

**Refused in a declaration:**

- A column whose name marks a secret, such as `x_password`, `x_key` or `x_tokenlifetime`, unless `reviewedColumns` names it
  too. By that you confirm that you looked at its values in the organisation, and that it holds no password, key, token or
  other secret. Name each such column; there is no pattern. Never do it for a column that is meant for a secret. Nothing
  separates the words of a logical name, so this check is strict: a word for a secret counts anywhere in the name, except in
  common words such as `x_secretariat` and `x_keyword`.
- A table about people (`contact`, `account`, `systemuser`, `team`, `lead`, `incident`, activities and the like), and the
  columns `ownerid`, `createdby`, `modifiedby` and their relatives, without `personalData: true`. The rows end in a file
  that a team commits and copies, outside the access rules of Dataverse. Invented [personas](data-packs.md) are
  nearly always the better choice.
- Tables with the configuration of sites or of the platform. They can hold credentials, and a dataset cannot supply them.

## What capture-data does

It sends `GET` requests to the Web API of the one address in `--organisation`, in the browser of `--cdp`. Cookies are used
in place and not stored. It refuses an environment marked `caution: true`, and an organisation whose website can be that of
one, before it reads anything else; there is no option to allow it. These are [the rules of
`capture-configuration`](hosted-comparison.md#capture-the-hosted-values).

Besides the declared rows it reads the record of the website, who is signed in, and the definitions of the declared tables.
From those it refuses, before it reads a row, a column that does not exist, has column security or has a type that a dataset
cannot hold (files, images). Without `personalData: true` it also refuses a lookup that can name a person, and a text column
with the format for e-mail addresses or phone numbers.

A lookup is stored as the ID, table and name of its row.

The link table of a many-to-many relationship is declared like any other table, with its two ID columns. Its definition can
write the name of its set with capitals, while the Web API knows it in lower case only. After a 404 for a name with capitals,
`capture-data` asks for the same name in lower case, for every table.

**A value that looks like a secret is not taken.** It is neither stored nor shown, also not as a hash. The report counts such
values by table and column and lists their rows, and the dataset has the row without that column. With `--json` the counts are
in `withheldColumns`. This holds for a text or number

1. that has the form of a credential: a connection string with a key or password, an address with a signature, key or
   password, a web token, a `Bearer` or `Basic` credential, a private key,
2. that resembles one: a generated text of 20 or more mixed characters, or a text that a log would mask, such as
   `Password: …`,
3. in a table or a row whose name says that it is a credential, such as `ApiKey` or `Payment client secret`. The name of a row
   is its primary name, and the value of each reviewed column. The primary name is read for this also when you do not declare
   it; it is then not stored.

Whole words decide about a name, as in the [finding `DV-ENV-001`](../../docs/static-analysis.md): "Turkey", "Secretion",
"Fish (salt water)" and "Organisation system key" are ordinary rows. A name of several words without a space is the name of a
setting. It is judged more strictly, by its last word: `LicenseKey` and `Smtp/Pass` count. The name of a row says nothing
about a lookup, which holds an ID: only the text of the lookup itself counts.

**When such a value is plain text**, name its column in `plainColumns`, after you looked at the values:

```yaml
mirage:
  hostedData:
    terms:
      file: ./data/terms.json
      tables:
        x_term:
          columns: [x_name, x_code]
          plainColumns: [x_code]
```

Values of the second and third kind are then taken, and the report says how many, or that the setting was not needed
(`plainColumns` with `--json`). A value that has the form of a credential is never taken. A column in `plainColumns` needs no
entry in `reviewedColumns`. A review alone covers the name of a column only: it takes no value that looks like a secret, as
[`plainValues`](hosted-comparison.md#values-that-nothing-proves-harmless) does not. Dates, choices and yes or no are always
taken.

A table that the person may not read is reported, and the other tables are captured. Dataverse also gives an empty or
shorter list to a person who may read only some rows, and says nothing about it: capture as a person who can read all.

**A table above its `limit`** is not captured, and the others are. The report names it with its size, and the command
ends with exit code 1; with `--json`, `ok` is `false` and `tooLarge` has `{ limit, rows, more }` by dataset and table. Raise
the `limit`, or give the table a `filter`, and capture again. Until then `compare-data` does not compare this table, and
`--draft` keeps the rows that the file has.

Dataverse counts 5,000 rows with a first page (500 in an elastic table), and up to 50,000 in a second request, which is
sent only for a higher `limit`. So the report can say `more than 5000`: then `more` is `true`, and nobody counted the rest.
An organisation that does not answer the second request is read page by page until the limit is passed.

50,000 invented rows with ten columns made a file of 33 MB. Capturing them took 1.3 seconds without the network and 405 MB of
memory; the first start with the file took 1.5 seconds instead of 0.5 with 5,000 rows, and 535 MB instead of 301 MB. Such a
file is hard to review and large for Git, so take the rows that the site needs.

The rows are stored in `.paqvilo/hosted-data/<site>/<environment>.json`, which Git must keep ignoring. A new capture
replaces it.

**What the toolkit cannot know.** Personal data or a credential in a column with a harmless name, such as `x_note`, is
captured when you declare the column and nothing in its text shows what it is; so is a generated key that looks like an
ordinary ID, in a column that you reviewed. In a table of names and values whose names are neither the primary name nor a
reviewed column, the name of a row warns nobody. Look at the data before you declare a free text, and read the file before you
commit it.

## What compare-data does

It reads local files only. Rows are matched by their ID, and the declared columns are compared. Each difference is a
warning: a value that differs, a row that only the dataset has, a row that only the hosted site has. It also says which
[columns of other datasets](#rows-that-a-later-dataset-has-too) the files hide.

| Option                     | Effect                                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--draft`                  | Writes the file of each dataset from the capture                                                         |
| `--draft-corrections FILE` | Writes the differences of the declared `records` as [corrections](hosted-comparison.md#review-the-draft) |
| `--report FILE`            | Writes the differences for the owner of the data, as `.md` or `.json`                                    |
| `--max-age DAYS`           | The age after which a capture is stale (default 7). A stale capture gives no draft                       |
| `--fail-on SEVERITY`       | Exits with 1 only for findings of this severity or a higher one, or when nothing was compared            |
| `--fail-on-rule CODE`      | Also exits with 1 for findings with this [code](#error-codes), or when nothing was compared; repeatable  |

Without `--fail-on`, the exit code is 0 with differences, and 1 for a missing or stale capture, also when only one
dataset is missing in it. Nothing was compared when no declared table and no declared kind of record could be read, for
example for want of a right: the command then exits with 1. Only `--fail-on none` without `--fail-on-rule` exits with 0.

A declared column that a row of the file does not have is a difference, also when the hosted value is empty: the draft
writes `null`, which hides the value of a later dataset. The text says `dataset without this column`, and the row in JSON
has no `local`.

`--draft-corrections` also creates the new records that a declared one needs, such as the page of a new site marker. The
comparison and the report do not name them.

**The dataset file** has a header (`provenance`) with the site, environment, time, toolkit version and, for each table, its
columns, filter and number of rows. Rows are ordered by ID and columns as declared, so a second capture changes only the
lines that differ. When no row changed, the file is not written again and keeps its time.

- A dataset that the capture does not have, such as one declared later, is an error (`HOSTED_CAPTURE_MISSING`), and the
  command ends with exit code 1. Its file is neither written nor changed, also when you renamed the dataset or dropped a
  table from its declaration; the other files are. Run `capture-data` again.
- The command names the tables that it did not compare, and then does not call the file up to date. With `--json`, each
  draft has them in `notCompared`, and `captured` is `false` when nothing of the dataset was captured.
- A table that could not be read, or came back empty while the file has rows, keeps the rows of the file.
- A file that was edited by hand is refused, whichever part was edited: a row, a mapping or the header, whose `fingerprint`
  covers the whole file. Put your own rows into another dataset or a [data pack](data-packs.md).
- Every file that the options ask for is checked before the first one is written. When one is refused, none is written.
  `--report` and `--draft-corrections` cannot name a file that the command reads, such as a capture or a dataset file, also
  not through a link.
- A lookup to a row that the dataset does not hold is named. Declare that table too, or leave the column out: a start
  refuses a lookup that leads nowhere.

## Loading

A dataset file is a [startup dataset](data-packs.md#startup-profiles). A start merges its rows by ID without running
create rules, because the hosted site has applied its rules to them already. Table permissions apply to them as to any row.

- **A row of the file belongs to the file.** When a start applies the dataset, it writes the columns of the file, also into a
  row that a preset has under the same ID. Other columns of that row stay.
- **Your local edits stay until you refresh.** When the file has changed, the start and `mirage status` say so; take the new
  rows with `mirage start --refresh-dataset switches`. A refresh writes the columns of the file again and removes rows
  and columns that the file no longer has. A column that the file drops gets back the value that the file had covered, such
  as the one of a preset; without one it is removed. The row then has a new version, so an older `ETag` no longer matches.
  Columns that only the project added stay, and so does a value that a later dataset wrote over the one of the file.
- A site with a `preset`, no startup profile and `presetMode: always` (the default) gives up its local state at each start,
  as it does without datasets. It then always has the rows of the file.
- A start without a startup profile, and one with any profile, applies each file that exists. Before the first draft there is
  none, and the start goes on without it.
- With `atStart: false`, name the dataset in the profiles that need it: `datasets: [switches]`. A profile that names a
  dataset without a file is refused.

### Add to a row of the hosted site

Do not put the same column of the same row into a preset and a dataset file: the preset then has no effect there. The
start, `inspect`, `preflight` and `compare-data` report it as `DATASET_ROW_COLLISION` (warning), with the preset, the
dataset, the table and the columns. For a preset that generates its rows, this is known once it was applied to the
local state, which `compare-data` does not read. Two places are meant for what the project adds, and a refresh keeps both:

- **A row of the preset** with the ID and only columns that the dataset does not declare.
- **A later dataset of a data pack.** It [fills the columns](#rows-that-a-later-dataset-has-too) that the file does not have.
  With [`patchRows: true`](data-packs.md#additive-dataset-fragments) it can also replace a column of the file, and a refresh
  of the file leaves that value.

Web roles of a person are not a column: give them in [personas or `personaRoles`](data-packs.md).

### Rows that a later dataset has too

A file of `hostedData` that the profile does not name comes before the datasets of the profile. When a later dataset, such as
one of a [data pack](data-packs.md), has a row that a file added, it writes the columns that the file does **not** have. So
the file can have few columns, and the row is still complete:

| File                           | Later dataset                              | Row in the local state                       |
| ------------------------------ | ------------------------------------------ | -------------------------------------------- |
| `x_name: Hosted`               | `x_name: Sample, x_code: P1, x_kind: town` | `x_name: Hosted, x_code: P1, x_kind: town`   |
| `x_name: Hosted, x_code: null` | the same                                   | `x_name: Hosted, x_code: null, x_kind: town` |

- The columns of the file win. A `null` in the file says that the value is empty on the hosted site, and it stays empty.
- When the file drops a column or the row, the value or the row of the later dataset is there instead. When the later dataset
  changes, `--refresh-dataset` replaces what it filled in.
- The order of the datasets in the profile decides who wins, not the order in which they were added or refreshed. After each
  start and refresh the row is as in a [new local state](data-packs.md#changed-packs-and-kept-state) of the same datasets.
- Your own edits of other columns stay, as they do for any refresh of a file.
- A row that a preset supplied is left as it is, also when the file wrote into it. The same holds for a row that another
  pack dataset supplied or filled before.

Who wins when a file and another source have the same row:

| Order and options                                                      | Columns of both | Columns of one only                   |
| ---------------------------------------------------------------------- | --------------- | ------------------------------------- |
| Preset, then the file                                                  | File            | Both stay                             |
| Pack dataset, then the file                                            | File            | Both stay                             |
| File, then a pack dataset                                              | File            | Both stay                             |
| File, then a pack dataset with `patchRows: true`                       | Pack dataset    | Both stay                             |
| File, then another file                                                | Later file      | Both stay                             |
| Anything, then a file with `patchRows: false` or `temporary: true`     | What was there  | Those of this file are missing        |
| File with `patchRows: false` or `temporary: true`, then a pack dataset | File            | Those of the pack dataset are missing |
| File, then a pack dataset with `temporary: true`                       | File            | Those of the pack dataset are missing |

In the last two cases the row of the later dataset is left out whole, because taking a temporary dataset back could not restore
the row, and `patchRows: false` keeps the file apart from other data. When a column is then without a value, this is reported
as `DATASET_COLUMNS_LOST` (warning), with both datasets, the table, the number of rows, the columns and the ID of one row, but
no values. Remove the option, or add the columns to the file: to `columns` of the table in `hostedData`, then capture and
draft again. After you removed `patchRows: false`, refresh the file. The local state keeps what a hidden row has, so the later
dataset needs no refresh.

`compare-data` checks the preset and the datasets of a start without a profile and of every startup profile, after `--draft` with the rows that it wrote. Where a row can be
hidden, it runs the functions of a data pack that make rows. `preflight` checks the profile that `--profile` names and
`inspect` every profile; both run none of these functions. For generated rows they repeat what the last start recorded in the
local state.

### A file of your own

A profile can also name a JSON file that you write yourself, without a data pack:

```yaml
profiles:
  team:
    datasets:
      - id: regions
        file: ./data/regions.json
```

```json
{
  "mappings": { "x_region": { "entitySet": "x_regions", "idColumn": "x_regionid", "nameColumn": "x_name" } },
  "tables": { "x_region": [{ "x_regionid": "00000000-0000-4000-8000-000000000001", "x_name": "North" }] }
}
```

## Error codes

With `--json`, a refused command has one of these codes, besides
[those of the comparison commands](hosted-comparison.md#error-codes):

| Code               | Meaning                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| `nothing_declared` | `hostedData` declares nothing that the command could read                      |
| `column_refused`   | The organisation has no such column, protects it, or it cannot be in a dataset |
| `nothing_compared` | A draft was asked for, and there is no capture to take it from                 |
| `edited_dataset`   | `--draft` would replace a file that was written or changed by hand             |

Findings have the codes of [`compare-hosted`](hosted-comparison.md), and these:

| Code                       | Severity | Meaning                                                                                                                               |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `HOSTED_CAPTURE_MISSING`   | error    | The environment was never captured, or the capture lacks the dataset                                                                  |
| `HOSTED_VALUE_WITHHELD`    | info     | Values that were left out                                                                                                             |
| `DATASET_ROW_COLLISION`    | warning  | A preset supplies columns of a row that a dataset file has                                                                            |
| `DATASET_COLUMNS_LOST`     | warning  | A row of a later dataset could not fill the one of a dataset file, and a column has no value                                          |
| `DATASET_ROWS_NOT_CHECKED` | info     | The data packs could not be loaded or could not make their rows, so nobody knows whether a preset or another dataset has the same row |
