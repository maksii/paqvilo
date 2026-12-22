# Evidence of the upstream-\* replay suites

Recorded on 2026-12-22 on an Enhanced, Bootstrap 5 Power Pages site with classic table permissions and on its Dataverse
organization (site version 9.8.9.29), as one signed-in contact and two application users, in two runs that agree. The
raw captures, the live fixture and the converter stay in the private project `upstream-feedback-parity`; every name, id
and account in the cases is invented. `upstream-fixture-site.mjs` rebuilds the site and `upstream-replay.mjs` sends each
recorded request to it.

| Suite                                                           | What it establishes                                                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `portal-dataverse-query/upstream-null-operators`                | Negative text conditions match a row whose column is null; a condition on a column hidden by column security matches no row, null included                                                  |
| `portal-dataverse-query/upstream-raw-markup`                    | A raw `<` in a FetchXML value is refused by Liquid, the portal Web API, the Dataverse Web API and the SDK                                                                                   |
| `portal-dataverse-query/upstream-distinct`                      | Rows reached through an N:N parent permission are answered once, whatever `distinct` the query asks for                                                                                     |
| `portal-dataverse-query/upstream-linked-tables`                 | A joined Web API query needs only the tables enabled whose columns it uses                                                                                                                  |
| `dataverse-webapi/upstream-bind`, `portal-webapi/upstream-bind` | `@odata.bind` ignores the name of an existing entity set and refuses an unknown one                                                                                                         |
| `dataverse-webapi/upstream-update-multiple`                     | A row listed twice in `UpdateMultiple` keeps the first entry's plain columns and the last entry's state                                                                                     |
| `liquid-render/upstream-request-encoding`, `-encoding-off`      | How request parameters are HTML-encoded when printed, assigned, split and written into FetchXML, with `Site/EnableDefaultHtmlEncoding` unset and `false`                                    |
| `liquid-render/upstream-request-filters`                        | Which text a filter or a comparison reads from an assigned or split request parameter                                                                                                       |
| `liquid-render/upstream-request-output`                         | What a request parameter becomes inside FetchXML, in a capture, as a filter's input or argument, in an include and in a comparison; a value with `<` before a letter is refused by the site |
| `portal-form-postback/upstream-required-fields`                 | The server refuses an empty required text, choice, date or number and saves an empty required lookup; the basic form and the first multistep step agree                                     |
| `flow-definition/upstream-escaped-expression`                   | `@@` in a Select mapping outputs the literal text with one `@`                                                                                                                              |

Not covered: a hidden column read through the portal (the recorded site's application user held the System Administrator
column security profile), DateOnly posts other than `2026-12-22T00:00:00.0000000Z` (accepted, stored as 2026-12-22) and
`2026-12-22` (refused), and browser validation, which the postback cases bypass.
