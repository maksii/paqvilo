# Accepted findings

A strict check is worth most when it is always on. Some findings stay for a while all the same: a defect that its owner
has not repaired yet, or a file that the export really does not have. Do not weaken the gate or filter the report. List
the finding with its reason: the check still shows it, marked as accepted, and it no longer fails the command. When the
finding is gone, the entry itself fails the strict check, so the list never holds more than is needed.

## Example

Name the file in the settings of the site. A list of files is accepted too.

```yaml
# paqvilo.config.yml
sites:
  sample:
    source: portal
    environments: { dev: https://sample-dev.example.com }
    mirage:
      acceptedFindings: accepted-findings.yml
```

```yaml
# accepted-findings.yml
acceptedFindings:
  - id: orders-field-list
    code: PP-API-002
    file: sitesetting.yml
    resource: 00000000-0000-4000-8000-000000000001
    reason: The table has no columns to hide.
    defect: https://tracker.example.com/items/12
    expires: 2030-01-31
  - id: feature-checkout
    code: SOURCE_BRANCH_MISMATCH
    commands: [doctor, inspect, preflight]
    resource: portal
    reason: This branch prepares the next release.
```

```sh
npx --no-install paqvilo analyze --site sample
npx --no-install paqvilo lense doctor --site sample --strict
npx --no-install paqvilo mirage inspect --site sample --fail-on warning
npx --no-install paqvilo mirage preflight --site sample --strict
```

The setting stands where `corrections` stands: `mirage.acceptedFindings` of a catalogue site, or `acceptedFindings` of a
Mirage project file or of one of its portals. The site's setting is used before the portal's, and the portal's before the
project's; they are not merged. A project file that [extends a catalogue site](../../docs/configuration.md#standalone-mirage-projects)
without the setting uses that of the site, and `acceptedFindings: null` leaves it out. Paths are relative to the file that names them. A file is YAML or JSON.

## The entry

| Key                                 | Meaning                                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                | Required. Its name in the reports, unique in all files of the site.                                                                                                                                                 |
| `code`                              | Required. The rule or the code of the finding, as the report shows it. A preflight requirement has `<kind>-<status>`, such as `cloud-flow-missing`; an input that `analyze` could not read has the reason it gives. |
| `file`                              | The file of the finding, whole or its last folders and name.                                                                                                                                                        |
| `resource`                          | The record, requirement, operation, profile, portal, setting or checkout that the finding names.                                                                                                                    |
| `message`                           | A part of its text.                                                                                                                                                                                                 |
| `requests`                          | For `PP-API-006` only, with the site setting as `resource`: the requests that it accepts, see [below](#requests-to-the-web-api).                                                                                    |
| `reason`                            | Required. Why the finding may stay.                                                                                                                                                                                 |
| `defect`                            | Where the repair is tracked: a link, a number or a text.                                                                                                                                                            |
| `expires`                           | The last day on which it is accepted, such as `2030-01-31`.                                                                                                                                                         |
| `count`                             | How many findings it accepts (default 1), one for each record, field or flow. When there are more, it accepts none of them.                                                                                         |
| `commands`                          | Which of `analyze`, `doctor`, `preflight` and `inspect` report the finding. Without it an analysis rule belongs to `analyze` and `doctor`; every other code needs it.                                               |
| `sites`, `environments`, `profiles` | Only for these sites, environments or deployment profiles, for example when several sites share the file.                                                                                                           |

At least one of `file`, `resource` and `message` is required: an entry accepts one finding, not a rule.

### Requests to the Web API

[`PP-API-006`](../../docs/static-analysis.md#web-api-field-lists) has one finding for all requests of a table, so its entry
lists the requests that you reviewed. `requests` of the finding in `analyze --json` has the same keys:

```yaml
acceptedFindings:
  - id: orders-total
    code: PP-API-006
    resource: Webapi/x_order/fields
    requests:
      - { file: web-files/orders.js, methods: [GET], columns: [x_total] }
      - { file: web-files/orders.js, methods: [PATCH], columns: [x_total], relationships: [x_customer], count: 2 }
    reason: The owner adds the column with the next release.
    defect: https://tracker.example.com/items/14
```

- A call of `fetch`, `$.ajax` or `$.getJSON` that names no method has `GET`. `methods` is empty when the code does not
  show the method, such as in a call of your own function.
- The file, the methods, the columns and the relationships must be the same. Leave out a key whose list is empty in the
  finding. The line does not matter.
- `count` of a request says how often the file has it. `count` of the entry says how many findings have these requests,
  such as two portals with the same file.
- List a request once: one that could be the same as another listed one is refused. Write a longer path when two files
  have the same name.
- `reachable: false` accepts the request only while nothing uses its code.
- A request, column or relationship that is not listed opens the finding again. The report names it, and what the entry
  lists that the finding does not have. The same holds for an entry that fits none of the requests of its setting.
- An entry without `requests` accepts nothing, because it would also accept each later request of the table. The report
  shows the lines to write instead.

## What a check does with it

| Situation                                                                          | Without a gate                                                 | With `--strict` or `--fail-on` |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------ |
| The entry matches its finding                                                      | The finding is shown as accepted                               | It does not fail the command   |
| It matches nothing                                                                 | A warning `ACCEPTED_FINDING_STALE`                             | An error                       |
| `expires` has passed                                                               | A warning `ACCEPTED_FINDING_EXPIRED`                           | An error                       |
| It matches more findings than `count`                                              | A warning `ACCEPTED_FINDING_EXCEEDED`                          | An error                       |
| The `PP-API-006` finding for the setting has other requests than the entry lists   | A warning `ACCEPTED_FINDING_CHANGED`                           | An error                       |
| The entry lists a `PP-API-006` request that is gone                                | The finding stays accepted; a warning `ACCEPTED_FINDING_STALE` | An error                       |
| It is for `PP-API-006` and does not name the requests                              | A warning `ACCEPTED_FINDING_BROAD`                             | An error                       |
| It names a finding that says that the check could not be done                      | A warning `ACCEPTED_FINDING_REFUSED`                           | An error                       |
| It is for another site, environment or profile, or its check did not run this time | `not-checked`                                                  | `not-checked`                  |

`doctor` without `--lint-profiles` does not report syntax errors in `deployment-profiles`. An entry for such an error is
`not-checked` while the profile has it and stale once it is repaired, however the entry names the file.

`analyze` always has a gate (its default is `--fail-on error`), except with `--fail-on none`. A rule
that [`--fail-on-rule` or `analysis.failOnRules`](../../docs/static-analysis.md#findings-and-gates) names makes the run a gate at every `--fail-on`.

A missing source folder, a configuration or state that cannot be read, or an exceeded analysis limit is never accepted:
the check has not been done then. A file that was skipped because it has no content can be accepted, and an analysis whose
only gaps are accepted counts as complete for the gate.

With `--json`, an accepted finding has `accepted: { id, reason, defect?, expires?, file }`, and `acceptedFindings` lists
every entry with its `status`: `accepted`, `stale`, `expired`, `exceeded`, `changed`,
`repaired` (it lists requests that are gone), `broad`, `refused` or `not-checked`.

`paqvilo init --check` lists the steps that a new project still has to do. These are not findings, and nothing accepts
them.
