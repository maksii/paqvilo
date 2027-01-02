# Forms and lists

Mirage builds native basic and multistep forms, lists, lookups, subgrids and notes from the exported portal
configuration and Solution form and view metadata. Standard and enhanced records normalize into one model. Missing
managed metadata is reported and may use an explicit local fallback; it is never inferred from a customer name. Client
adapters supply platform-shaped form events, validators, date and picklist controls, lookup dialogs, grids, paging,
actions, notes and attachments, and session-sensitive requests; permissions are checked by the local data layer.
Generated fields and unsupported controls keep diagnostics.

Replay cases ([test kinds](../../docs/test-kinds.md#replay-cases)) record some native form behaviour: form postbacks
and forms with code components. The other rules below rest on Microsoft's documentation and site observations. A locally
passing flow shows that the simulated scenario works. Compare the reference DOM and network behaviour before calling it
platform parity ([reference parity evidence](parity-evidence.md)); project tests should assert their own labels,
relationships, actions and saved results against an explicitly registered dataset.

## Form selection and metadata

- **System forms.** Selection keeps both the enclosing FormXml group (`formType`; without a declared group, the
  `FormXml/<group>/` directory) and an explicit numeric `<type>` (`systemFormType`), which wins: Main is `2`, Card `11`
  ([SystemForm](https://learn.microsoft.com/en-us/power-apps/developer/data-platform/reference/entities/systemform)). A
  named portal form selects an eligible Main over an earlier same-name Card. If the matching forms all have known
  non-Main types, Mirage reports `SYSTEMFORM_INELIGIBLE_TYPE` instead of approximating a layout. Microsoft documents a
  [duplicate-name issue across form types](https://learn.microsoft.com/en-us/power-pages/known-issues), so the hosted
  choice can differ when names collide.
- **Labels.** The selected metadata LCID applies to form names, field labels, tabs, sections, nested quick forms and the
  label fallback after tab-name matching; without a label in that LCID the first exported label is used. A quick view
  document uses the language of its host page.
- **Inline Bootstrap 3 forms.** An authored `{% webform %}` lays out its progress indicator and form content at the
  enclosing template's inset, without a grid row, at every position of the indicator; page-attached forms have the row.
  Below 992px an indicator at the side stands above the panel.
- **Layout settings of a form.** `data-form-layout` holds the empty GUID in `Id` on both Bootstrap versions, never the ID
  of the form (recorded 2027-01-01 and 02, two runs each, for basic and multistep forms). The ID of the form is in the
  `id` of its wrapper.
- **Progress indicator.** A title list, a numeric indicator and a bar have the recorded markup at the top, bottom, left
  and right on both Bootstrap versions: Bootstrap 5 wraps the indicator and the panel in a `row`, and the title list at the
  left alone has `div-left order-0` (recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5
  site, two runs each, on a form of two steps). The page's script adds the title of the active step after the title list,
  as a hidden live region, in the same recording. Not recorded: the numeric total of a Bootstrap 3 form that has redirect or
  condition steps; Mirage counts its form steps.
- **Display-only lookups.** A stock display-only lookup from FormXml in an inline
  basic edit form renders a read-only name box with no picker launcher or `readonly` CSS class. The HTML `readonly` attribute, accessible name and submission field restrictions still apply.
- **Record sources.** An associated-record source checks authorized related rows first; several matches produce the
  observed server error. An attribute-query source binds the first authorized result, and no match leaves the lookup
  blank; use an exported unique key when one row must be identified.
- **Defaults.** Radio-style picklists on existing records show the exported default for a null column unless the form
  ignores defaults; stored values and prepopulation win, and the stored row is unchanged. DateOnly controls filled from
  the clock keep the observed UTC suffix in their hidden postback value; the submitter accepts it and the zone-free
  edited value.
- **Changing a date picker.** Get the picker of a bound field named `effectiveon` with
  `$('#effectiveon').next('.datetimepicker').data('DateTimePicker')` and call its setters, such as
  `picker.format('DD/MM/YYYY')`, or `picker.options({ format: 'DD/MM/YYYY' })`. A repeated
  `$(group).datetimepicker({ format: 'DD/MM/YYYY' })` changes nothing, as on a site: the picker exists already. To make a
  new one call `picker.destroy()` first. All options and methods of the platform's picker work, and an unknown option
  throws `option … is not recognized!`. `options()` applies every option again, as the platform's picker does: one made
  with `disabledDates` or `disabledHours` therefore refuses a later `options()` call, and its setters do not.
- **What a date field stores.** The bound box has the full timestamp, `2027-01-12T00:00:00.0000000` for a date without a
  time, also for a typed date. UserLocal values use UTC. The format with which the page opened decides what is stored: a
  later `format('DD/MM/YYYY HH:mm:ss')` shows seconds, and the bound box still has none. Change
  `event.config.format` in the init event to store them.
- **Text that is no date.** It stays in the visible box and the bound box gets `Invalid date`, which the server refuses.
  Typing the date that the picker had before raises no event and leaves `Invalid date` there; another date, or clearing
  the box first, repairs it.
- **Dates outside the limits.** After a visitor has typed a date, `picker.date(…)` with a date that the limits refuse
  leaves the visible box and the picker alone and still raises `dp.change` and `dp.error`: the bound box gets the refused
  date and the form posts it, as on a site. Before any typed date it raises `dp.error` only. With `useCurrent`, a picker
  that is made while today lies outside its limits starts at the nearest limit, even over an allowed date in an authored
  box; give `useCurrent: false` to keep it.
- **Events of a date field.** The bound box raises no `change` event. Through jQuery it raises
  `adx:datetimepicker:init` before its picker is made, with `event.element` and the picker options in `event.config`, and
  `adx:datetimepicker:change` before its value changes, with `event.element` and a `Date` or `null` in `event.date`. Both
  reach the document, and `preventDefault()` cancels the picker or the new value. A date that a page writes to
  `event.date` is the one that the bound box gets, while the visible box keeps the chosen one. The change event works the
  same when a field falls back to the browser's own date box because the page has no picker library. Setting the bound box from a script does
  not move the calendar: call `picker.date(…)`.
- **The calendar of a date field.** Its button opens a calendar below the field with the markup, the classes, the views
  (days, months, years, decades), the focus and the values recorded on 2027-01-01 on a hosted Bootstrap 3 site, so styles
  that a site has for it apply. What the keys, the limits, the clock and typed text do follows the platform's own
  picker and field script, which were given the same steps, those of a Bootstrap 3 page and those of a Bootstrap 5 page
  (recorded 2027-01-01). A chosen day closes the calendar; Today and Clear leave it open. On a Bootstrap 5 page the
  calendar has the classes of the platform's picker for it: `table-sm` in place of `table-condensed`, `show` in place of
  `in` on the open part of a calendar with a clock, and Font Awesome in place of Glyphicons.
- **Clicks and an open calendar.** A click elsewhere closes the calendar of a form field. What counts is the class of the
  clicked element itself: with `input-group-addon` or `icon-calendar` in it the calendar stays, so the button of a second
  field leaves the first calendar open. With two calendars open an arrow key acts on both, as on a site.
- **Symbols of a date field.** `data-datetimepicker-date-icon` and `data-datetimepicker-time-icon` on an element around the
  field give the classes of its button. With a date icon without `icon-calendar` a click on the symbol itself opens the
  calendar and closes it at once, as on a site; a click beside the symbol opens it.
- **A page with Bootstrap's collapse.** The switch between days and clock calls `$.fn.collapse` when the page has it, so
  its `show.bs.collapse` and `hide.bs.collapse` events reach the page.
- **The last allowed day.** A day chosen in an empty date field has the time of day at which the page made the picker.
  With `maxDate` at midnight the platform therefore refuses the last day: the box stays empty, the calendar closes and
  `dp.error` is raised. Here too. Set the limit to the end of the day, `maxDate(day.endOf('day'))`. A field that has a
  value takes the day.
- **Typed dates.** A date field takes its own format only. Other text stays in the box and the form does not submit. In a
  picker that a page script makes on a box without a `DateFormatValidator`, the platform's script throws on a typed date:
  a `ReferenceError` on a page without `Page_Validators`, else a `TypeError`. No `dp.change` is raised until the calendar
  opens, `change` handlers that the page bound to the box after the picker do not run, and a script that calls
  `.val(…).trigger('change')` stops there. Here too, after a warning in the browser console. Use `picker.date(…)` in
  scripts, or bind your handler before you make the picker.
- **Global choices.** A native choice or choices (multi-select) field whose column is bound to a global choice lists
  the published options in the page language; an explicit authored options array keeps its own. A posted choice value
  outside the list fails event validation; a posted choices value outside it is refused as Dataverse refuses it
  (`PicklistValueOutOfRange`) and nothing is written.
- **List filters on a choices column.** A dynamic filter group on a choices (multi-select) column removes the whole filter
  panel of the list, with the groups of all other columns, the text and lookup groups and the Apply button. Use a fixed
  filter set with the operator `eq`, or filter another column. The list shows its rows unfiltered (recorded 2026-12-24,
  two runs, as the rest of this entry). The address parameter still filters such a list: `?mf=0%3D771200001` and
  `?mf=0=771200001` choose the value 771200001 of group 0. The request compares it with `eq`: only a row that holds
  exactly this one choice is found, not a row that holds it beside another. Two values are two `eq` conditions of an `or`
  (one run). A fixed filter set on such a column is drawn. With `contain-values` or `not-contain-values` its request
  answers 500 `{"InternalServerError":500,"Message":"The value passed for ConditionOperator.ContainValues is empty. …"}`
  (`DoesNotContainValues` for the second).
- **Lookup filter through a many-to-many relationship.** The exported definition keeps the name, the view and the condition
  of such a filter on the link inside the link to the intersect table, and Mirage reads them there: the name and the boxes
  are recorded (2027-01-02, a Bootstrap 3 site, one run). The rows are matched through the intersect table, as the links
  of the definition say; the hosted rows and query are not recorded.
- **Date ranges in a FetchXML filter.** With `adx:uiinputtype="date"` the list shows a date input for each condition.
  Page scripts can find it by `dp-id="dp_<group ID>_<condition ID>"`. The inputs share the group name and submit their
  dates in definition order. For example, `0=&0=2028-02-29` leaves the first bound open and applies the second. The Liquid
  filter `metafilters` gives each option type `date` and its own text. This is a local model without a hosted recording.
- **Fixed joins below a linked filter.** Choosing an option or entering text on a linked table keeps the nested joins
  and their fixed conditions. Leaving the group empty omits the whole join. This is a local model without a hosted recording.
- **Typed conditions of a FetchXML filter.** A condition with `adx:uiinputtype="text"` is a text box in the filter panel
  and has the option type `text` in the Liquid filter `metafilters`; the group's other conditions stay check boxes, or
  radio buttons with `adx:uiselectionmode="Single"`. The typed text replaces the value of the condition and keeps its
  operator. With `like`, `*` is the wildcard, and one wildcard follows the text, so `Con` finds what starts with `Con`, `*Con`
  finds it anywhere, and a space at the end counts. A plain text filter of a classic list reads its text in the same way.
  A blank box filters nothing. The conditions of a group are joined by the filter's own `type`. Text and options share the
  key of the group, so a chosen option is also read as typed text: with `type="and"`, the option with the ID 1 finds only
  rows that also start with `1`. Rows, markup and request of a classic list are recorded (2027-01-01, a Bootstrap 3 and a
  Bootstrap 5 site, two runs each), the query is not. Not recorded, so unchanged: a modern list and an `entityview` find a
  plain text filter anywhere in the value and ignore spaces around a text, as a typed condition of a linked table or with
  another operator than `like` does. With `eq`, Mirage compares the whole value literally on the list table and on a
  linked table. This is a local rule without a hosted recording. Microsoft documents the filter without the attributes
  ([list filters](https://learn.microsoft.com/power-pages/configure/list-filter-configuration)). A condition with
  `adx:uiinputtype="dynamic"` lists the choices of its column or the rows of its view, in both places.
- **Distinct rows of a filtered list.** A list's query has `distinct="true"` only when the filter definition says
  `"distinct": true` and the visitor has chosen a filter (recorded 2026-12-24, two runs).
- **A refused grid request.** The grid shows the message of the answer in `div.alert.alert-block.alert-danger`, keeps its
  head and has no rows. The pager is hidden with `style="display: none;"`, and its old pages stay inside (recorded
  2026-12-24, two runs, on a Bootstrap 5 list; subgrids, lookup grids and Bootstrap 3 do the same here, not recorded).
- **Read security.** A form or advanced form step reads its record as Dataverse answers the reading principal: the
  site's application user under standard authorization, the visitor's mapped Dataverse user under enhanced authorization
  ([enhanced authorization](dataverse-parity.md#enhanced-authorization)). Unreadable secured columns are empty, masked
  columns show their mask (for example `***7003`), calculated and formula columns show computed values, lookups the
  related primary name. Lists, search, Liquid and the portal Web API follow the same rules ([column security on portal
  reads](dataverse-parity.md#column-security-on-portal-reads)). A secured column posted back unchanged in its masked or
  empty form is not written.

### Layered forms

A Solution exported from an environment where the form is managed holds a
[differential FormXml](https://learn.microsoft.com/power-platform/alm/form-alm#full-and-differential-form-xml): only its
changes, marked `solutionaction="Added"`, `"Removed"` or `"Modified"`. Mirage merges the layers in the order of
`solutionRoots`, and portal forms, steps, quick views, model-driven apps, the `systemform` records and Solution imports all
use the merged form. A later full FormXml replaces everything below it. The merge of two managed layers equals the form that
Dataverse returned (recorded 2027-01-01 and 02, two runs, on one enhanced environment).

| Case                                                       | Result                                                                  | Basis                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------- |
| Added, Removed, unmentioned                                | It comes, goes from that place only, or stays                           | Microsoft Learn                             |
| Modified                                                   | It takes the attributes of the layer; content without a mark stays      | Exported layers and the saved copy of forms |
| `ordinalvalue` of a tab or section                         | Its place among its siblings, 0 for the first                           | Exported layers and the saved copy of forms |
| `ordinalvalue` of a cell                                   | Its column times 10000 plus its place among the cells of the section    | Exported layers and the saved copy of forms |
| No ordinal                                                 | After the others                                                        | Not recorded                                |
| Two layers that add at one ordinal                         | The later layer's stands first; the platform can make a `Conflicts Tab` | Not recorded                                |
| A Modified section without `columns`                       | It keeps its number of columns                                          | Not recorded                                |
| An added tab column, or a column after another was removed | The `id` of the column is its place in the lowest layer                 | Not recorded                                |

**A layer that goes or is replaced.** Each imported Solution keeps its own changes. After an uninstall, or an import of the
same Solution again, the form is merged from the layers that are there now, so nothing of the former one stays. A form that
somebody changed by hand keeps that change, as
[every component does](dataverse-api.md#uninstalling-a-managed-solution). This is Mirage's own rule; the recording has no
uninstall. Changes that give the form no name keep the name of the layer below.

**The base is missing.** If no selected Solution holds the whole form, the page shows what the changes add or modify, never
what they remove, and `SOLUTION_FORM_BASE_MISSING` names the form, its table and file. Two things complete the form:

- The Solution that holds the whole form, in `solutionRoots` before the ones that change it.
- The merged FormXml of the environment, as the last root. Read it with
  `GET /api/data/v9.2/systemforms(<form id>)?$select=name,type,formxml` and save it in a folder of its own as
  `Entities/<table>/FormXml/main/{<form id>}.xml`:

```xml
<forms type="main">
  <systemform>
    <formid>{00000000-0000-4000-8000-000000000001}</formid>
    <!-- the value of formxml: <form>...</form> -->
    <LocalizedNames><LocalizedName description="Ticket" languagecode="1033" /></LocalizedNames>
  </systemform>
</forms>
```

A section that names no number of columns gets a table without column widths, as the hosted profile form has.

## Submission

A Power Pages export is a WebForms portal, so native forms post the page back by default: URL-encoded (multipart with
an attach-file, file or image control) successful controls to the form action, including modal documents and auto-generated steps.
`observed.nativeFormTransport: json` selects the local JSON form endpoint instead.
Number boxes show and parse the page culture's marks for en-US and de-DE (captured); another page language keeps
invariant numbers and reports `FORM_NUMBER_CULTURE_UNCAPTURED` unless `observed.nativeNumberCultures: locale-data`
takes its marks from the locale data (uncaptured).

- Mirage resolves the page's forms, actor, record and advanced-form session before decoding the WebForms target;
  posted record or session controls cannot replace that context. ASP.NET view state and event validation are not
  emulated. The postback keeps exact decimal and Int64 tokens, repeated and omitted controls, and converts textarea line
  endings to LF. URL-encoded file submission is rejected. File selections do not survive a reload, nor a move to
  another tab of an auto-generated step form (`FORM_TAB_FILE_NOT_KEPT`).
- **File and image columns.** An edit form or step stores, replaces and deletes the file of its editable file and image
  columns in the same unit as the record: a refused file keeps the whole record unchanged, and a refused record stores no
  file. The column's maximum size, the blocked extensions and the image format are checked as for a Web API upload, and
  the refusal is a message at the form. An insert form has no file input: it shows that a file can be added after the
  record is created. Other file inputs of the page, and those of a read-only column, are ignored. One form post takes at
  most 128 MiB with all its files.

  **A file over the column's size limit removes the stored file** (recorded 2026-12-24, two runs, on a basic edit form
  whose column has a file). The page shows the size message and `No file selected`, hides the link and Delete, and sets
  `<column>hidden_file_change` to `delete`. Submit then saves the form and removes the file that the column had. Mirage's
  page does the same. The visitor gets no second warning. A post that sends such a file anyway answers a message at the
  form in Mirage and changes nothing; the hosted site answers its error page. The recorded form script does the same for
  an empty file, and for a file with which the chosen files of the page together exceed 122,880,000 bytes
  (`sizeOfFiles` and `maxAllowedRequestSize`, which a page script can read), so Mirage does too. Not recorded: a column
  without a file, a refused image. There Mirage keeps what is stored.

  **Scripts can use the dialog and the parts of these controls.** Every page with the platform's
  scripts has `SubmitModal()` and `postBackOnSubmit` (`null` without a submit button), as the recorded app bundle defines them: `SubmitModal()` opens the `.modal-submit` dialog that the
  page has beside its submit button, and the dialog's `button.primary` submits the form. Mirage renders no such dialog
  itself. The image helpers of the recorded form script (`createInputElement`, `renderInlineImage`,
  `renderErrorMessage` and the others) are there as well.

  **The file is stored before the record** (recorded 2026-12-24, two runs, on a basic edit form with a file column). The
  file comes with the one post of the form. A step on the row's `Update` can so read the new file, but its `Target` has no
  file column. An unchanged name is not in that `Target` either. Mirage leaves out every unchanged single line of text and
  every unchanged lookup. For the file itself Mirage runs the steps of a
  [file request](dataverse-api.md#files-and-images); the recording could not show those.

  The page's hidden field `<column>hidden_file_id` holds the id of the file. The save uses it for a deletion alone and
  ignores any other value without an error (recorded 2026-12-24, two runs, on an own row). A deletion with the text `null`
  removes nothing.

  **The hosted form deletes the file whose id the page posts, not the file of the edited row.** With the file id of a second
  row of the same table, on which the visitor has every right, that row loses its file and the edited row keeps its own
  (same runs). Mirage does so on a basic form, for a signed-in visitor whose table permissions give every right on the other
  row, and reports `FORM_FILE_OF_ANOTHER_ROW_DELETED`. A visitor can change the posted id: give Write and Delete only on rows
  whose files the visitor may delete. With fewer rights, no right, a row of another table, or a visitor who is not signed in,
  Mirage removes neither file; what the hosted site does then is not recorded.

  Not recorded: a multistep form, a file that the column refuses, a required file column, an image column of a form and a
  visitor who is not signed in. Mirage uses the same order there. The live bridge sends the file before the record update, so
  a refused record leaves the new file there.

- A URL-encoded POST to a page that names no form control (`__EVENTTARGET`) submits no form. It answers the page, with the
  posted values in `request.params` (recorded 2026-12-22, two runs). A JSON or multipart body without a control was not
  recorded and answers 400 on a page with header and footer.
- **Attachments.** Both save transports validate the required-file setting and the remaining slots on the target
  record. A Dataverse attachment location saves the file in a note. An Azure Blob Storage location uses the configured
  `portalCloudAttachments` provider route. A form without an exported location uses the site-level storage setting.
  As on a hosted site, with the same results at `enhancedauthorization` 3 and on the standard data model:
  - The count covers every note of the record whose file name does not end in `.azure.txt`, read as the system. A
    note the visitor cannot read, a text-only note and an orphan staged note each use a slot.
    `AttachFile_HiddenField_MaxFile` holds the remaining count. The hint reads "You can upload a maximum of N files,
    each up to …MB." when several files are allowed. With one file allowed it reads "You can upload a maximum of 1
    file, up to …MB." while MaxFile is 0. The hint then names the accepted types ("Supported files include image."), but
    not for `*/*`. A form without accepted types has `*/*` (recorded 2026-12-24, two runs).
  - The record's existing notes do not satisfy the required-file setting. A save without a new file answers
    "<label> is a required field.", and the control stays `aria-required`.
  - `POST /_api/file/InitializeFileUpload/note` with the form (`formType`, `formId`) and a regarding record the visitor
    can read refuses a file beyond the count with 400 `{"ErrorCode":"AU00039","ErrorMessage":null}`. Otherwise it
    creates the staged note on the record at once. The note is subject "Note created on … UTC by <name>
    [contact:<id>]", notetext `*WEB*`, not private and not a document. It answers that note's id.
  - `PUT /_api/file/UploadFileBlock/note` needs annotation Write on the staged note. Without it, it answers 403
    `{"ErrorCode":"AU0005","ErrorMessage":"User does not have required permissions to {0} attachments."}` (the `{0}`
    as sent, content type `UPLOAD; charset=utf-8`), and the staged note stays.
  - `DELETE /_api/file/delete/note?noteId=` removes the visitor's own staged upload. Without annotation Delete it
    answers 403 `AU0005` "…to DELETE attachments." and the note stays. With it, it answers 204 and deletes the note.
  - The last upload block writes the file into the staged note when the form stores files in Dataverse, so an
    upload that is never submitted leaves its note with the file. An Azure location stores its placeholder there when the
    form is saved. No second note is created.
  - A plug-in step on the note sees no `documentbody` in any `Target` (recorded 2026-12-24, two runs, on an edit form with one
    file, all at depth 1):

    | Request                       | Message and stages                                    | `Target`                                                                                                        |
    | ----------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
    | `InitializeFileUpload`        | `Create` 10, 20, 40                                   | `objectid`, `objecttypecode`, `subject`, `notetext`, `isdocument` false, from 20 on `filesize` 0; no `filename` |
    | `UploadFileBlock`, last block | `Update` 20, 40, under `CommitAnnotationBlocksUpload` | `filename`, `mimetype`, `filesize`, `isdocument` true, `filepointer`, `storagepointer`, `prefix`                |
    | Submit                        | `Update` 10, 20, 40                                   | `annotationid`, `objectid`, `objecttypecode`                                                                    |

    A step that checks the content or the name of a file in the `Create` finds neither. Check the name at `PreOperation` of the
    `Update`. Mirage leaves `filepointer`, `storagepointer` and `prefix`
    null, because their values were not recorded. Its `Create` also carries `isprivate` and `iscompressed`, both false. They
    are defaults of the table, which a recorded `Create` of an account shows too; the recording of the note does not list
    them. Not recorded either: an insert form, several files, uploads of the
    timeline and of a subgrid, and `POST /_api/annotations`.

  - A postback re-render keeps the posted `AttachFile_HiddenField_MaxFile`, as an ASP.NET hidden field does, while the
    hint states the current count.
  - A basic form renders `AttachFile_HiddenField_InstanceId` without a value, so `x-ms-form-session-id` is empty.
    The note's content type is `x-ms-file-type`. For a file whose type the browser does not know, the page sends
    `application/octet-stream` there (recorded 2026-12-24, two runs).
  - **The control needs AppendTo on the record** (recorded 2026-12-24, two runs, on a basic edit form). Without it there
    is no file control and the form saves with no note; no refusal text shows. Append on the record is not needed.
  - Without annotation Create on the record (Read only, observed on the standard data model) the edit form renders no
    attach-file control, Required does not apply and the form saves with no file. An upload request sent anyway creates
    no staged note. A recording of 2026-12-24 kept the control, and stored the note, when the note permission had every
    other right but not Create. Which right then shows the control is not known, so Mirage asks for Create.
  - An upload without a resolvable form or regarding record, such as on an insert form, stays staged in memory until
    the form saves it as a new note.
  - Files go up when they are chosen; Submit posts only the ids of their notes. **Submit does not wait for an upload**
    (recorded 2026-12-24, two runs, on a basic edit form). Pressed before the answer of `InitializeFileUpload`, it saves
    the form without the file: with no note when the request has not reached the server, with one empty note when only
    the answer is late. A browser test must wait for the upload before it submits, for example until
    `AttachFile_HiddenField_AnnotationIds` holds the id. A save that leaves such a file out writes
    `FORM_ATTACHMENT_UPLOAD_PENDING` as a warning to the browser console. A refused file leaves the list with a
    message that names it, its place is free again, and the other files go on. These cases were recorded 2026-12-24, two
    runs, on an edit form with several files:

    | Refused file                      | Request and answer                                                                                      | Message                                                                                          |
    | --------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
    | Over the form's size              | none; a request sent anyway: 400 `AU00038`, message null                                                | size dialog, or the form's own message in it                                                     |
    | Type outside the form's           | none, also without Restrict Files To Accept; a request sent anyway with it: 400 `AU00029`, message null | type dialog, or the form's own message in it; both dialogs can be open                           |
    | Extension the organization blocks | `InitializeFileUpload` 400 `AU00029`, message null                                                      | type dialog                                                                                      |
    | Empty                             | `InitializeFileUpload` 400 `{"ErrorCode":"AU00010","ErrorMessage":"File is missing in the request."}`   | red line `<file> could not be uploaded because it has null size.`                                |
    | No annotation permission          | `InitializeFileUpload` 403 `AU0005` with a message, which the page does not show                        | red line `<file> could not be uploaded because it doesn’t match the file storage configuration.` |
    | More than the record takes        | `InitializeFileUpload` 400 `AU00039`, message null                                                      | dialog "File upload limit reached"; the Upload button stays disabled                             |
    | Block with another upload token   | `UploadFileBlock` 400 `AU00036`, message null                                                           | red line `<file> could not be uploaded because it doesn’t match the file storage configuration.` |

    For the rows with `AU0005` and `AU00039` the recording answered the page's request in the browser. They show what the
    page does with the answer, not when a hosted site sends it. Not recorded: another answer with `AU00039`.

  - **A request that fails without an answer shows nothing** (recorded 2026-12-24, on the same kind of form; the answers
    were made in the browser). The file stays in the list with a cancel icon:

    | Failed request                                                     | Submit         | Cancel icon                                                           |
    | ------------------------------------------------------------------ | -------------- | --------------------------------------------------------------------- |
    | `InitializeFileUpload`: an empty 500, a network error, an HTML 403 | stays free     | removes the file without a request                                    |
    | `UploadFileBlock`: an empty 500, a network error                   | stays disabled | sends `DELETE /_api/file/delete/note`, removes the file, frees Submit |

    The cancel after a network error of a block was read in one run only. Not recorded: an HTML 403 for a block, a
    request that is never answered, a failed `DELETE`. The markup of Mirage's cancel icon is its own.

  - **Restrict Files To Accept acts on the server only.** The page always refuses a type outside the form's. Without the
    setting, the server takes such a file when a request is sent without the page's check, so set it when the type matters.
    A file passes when its type **or** its extension is in the lists. The type `*/*` lets every file pass but one with an
    extension that the organization blocks (recorded 2026-12-24, two runs, on a basic form).
    A form save that carries the file itself, without the upload requests, uses the same check in Mirage. For `*/*` that was
    not recorded.
  - `InitializeFileUpload` checks in this order: empty (`AU00010`), type (`AU00029`), size (`AU00038`), extension the
    organization blocks (`AU00029`). A file of exactly the maximum size is accepted. The refusal of a type has no text: the
    finding `FORM_ATTACHMENT_TYPE_REFUSED` names the types that the form accepts. Not recorded: a multistep form, which
    sends the same request and gets the same order; and an invalid name with another problem, which answers `AU0009`.
  - Several files of one selection with the same problem share one text, with their names separated by `,`: one size
    dialog, one type dialog, and one red line for empty files, which grows with each answer. A file that is over the size
    and of another type opens both dialogs (recorded 2026-12-24, two runs). The hosted page sends its requests at once, so
    the red line names the files in the order of the answers. Mirage sends one after the other.
  - Submit is disabled from the first opened file until every opened file is complete. **A refused block leaves Submit
    disabled until the page is loaded again**, and its staged note stays on the record without a file and keeps a slot: the
    page sends no `DELETE`. Remove such notes yourself. A file that is refused before it is opened does neither.
  - Without a configured `BlockedAttachments` the upload blocks the default extensions of a Dataverse organization, such as
    `.bat`, `.js` and `.svg`.
  - The page sends the file name percent-encoded in `x-ms-file-name`. With `exe` blocked, these names were recorded
    2026-12-24, two runs. None of them stores the content, no block is sent, and Submit stays enabled:

    | File name                               | `InitializeFileUpload`                                                       | Message                     | Note on the record                         |
    | --------------------------------------- | ---------------------------------------------------------------------------- | --------------------------- | ------------------------------------------ |
    | `x.exe`, `.exe`                         | 400 `AU00029`, message null                                                  | type dialog                 | none                                       |
    | `x.exe::$DATA`, `x.exe..`               | 400 `AU0009` "… x-ms-file-name contains an invalid file name"                | the line of an empty file   | none                                       |
    | `x.exe.`, `x.exe` with one blank behind | 500 `{"ErrorCode":"AU00016","ErrorMessage":"Failed to create note record."}` | the line of a refused block | **an empty note stays**, also after Submit |

    Remove such empty notes yourself. Not recorded: other names that end with
    `::$DATA` or with several dots and blanks, which answer like `x.exe..`; and `x.txt.`, whose type is allowed and which is
    stored. A note that is written through Dataverse [has other rules](dataverse-api.md#files-and-images).

  - More files than the remaining count upload none. `observed.nativeFormTransport: json` saves the same uploaded files.
  - Not recorded, and local choices: other failures of an upload show the text of the refused block; several failures of
    other kinds share one red line. An upload of another visitor answers 404 like an unknown one.
- **Required columns.** The page's own validators check every required column, and a form that fails them sends no post.
  When page script hides a column and removes its entries from `Page_Validators`, the server decides, by column kind, as
  captured on a hosted site (basic form and multistep form):

  | Column kind                                                             | Empty value in the post                                          | Evidence                   |
  | ----------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------- |
  | Single-line text                                                        | refused: summary "<label> is a required field.", no row is saved | hosted capture, both forms |
  | Choice, date, whole number                                              | refused like text, one line per column in form order             | hosted capture, both forms |
  | Lookup chosen in a dialog                                               | saved without the lookup; the summary never names it             | hosted capture, both forms |
  | File                                                                    | saved empty; the page has no validator for it either             | hosted capture, basic form |
  | Yes/no                                                                  | the control posts its preselected No, which is saved as false    | hosted capture, basic form |
  | Multiline text, email, decimal, float, money, choices, drop-down lookup | refused like text                                                | hosted capture, basic form |
  | Rich text in its plain box                                              | refused like text, blanks too; `<p></p>` is saved                | hosted capture, both forms |
  | Rich text editor                                                        | refused like text                                                | hosted capture, basic form |
  | Image                                                                   | saved without an image; the page has no validator for it either  | hosted capture, basic form |

  The captures used columns that are business required, and "Field is Required" in form metadata for text, rich text and
  image columns. Mirage applies the same rule to every column that form metadata makes required ("Field is Required",
  "Force All Fields Required"). Dataverse has no business-required image column: only form metadata can mark one, and that
  adds the class `required` to its label and nothing else. To enforce a file, an image, or a lookup that page script may
  hide, check it on the server, for example in a plug-in.

- **Radio buttons in Insert mode** (recorded 2027-01-01). A choice list of a column without a default checks nothing
  and has no empty choice: the post leaves the column out and the row holds no value. With a default, that radio is
  checked. A two-option list always has one radio checked, so it is always posted; a required one passes with "No",
  while a required choice list without a value stops the post in the page.

- **Lookup values.** The save checks the record a changed lookup names, not the lookup's view, as recorded on a hosted
  basic form (insert and edit alike):

  | Posted record                  | Lookup with a dialog                                                                 | Drop-down lookup     |
  | ------------------------------ | ------------------------------------------------------------------------------------ | -------------------- |
  | Readable, listed by the view   | saved                                                                                | saved                |
  | Readable, left out by the view | saved                                                                                | error page, HTTP 500 |
  | The visitor may not read it    | the form again, summary "You don't have the appropriate permissions.", nothing saved | error page, HTTP 500 |
  | An id without a row            | error page, HTTP 500, nothing saved                                                  | error page, HTTP 500 |

  A view is therefore no protection: restrict the parents a visitor can choose with table permissions or a plug-in. The
  returned form keeps every posted value, the lookup's name and table as posted included, and the summary entry has no
  link to a field. A drop-down list offers only the rows of its view, so any other value fails like a choice outside its
  column's options (`FormEventValidationInvalid`); the record the form itself shows (stored, prepopulated or named by the
  page URL) is an option too. Append and Append To are checked with the write as before. The same rule applies locally to
  multistep and modal forms, to hidden lookups, which post like a dialog, and to polymorphic lookups, where the
  permissions of the posted table count. An unchanged lookup of an edit form is not checked. None of these local cases is
  recorded. With live data, a record the portal's Web API answers with 404 is left to the portal's own save.

- **A drop-down list over an inner join.** When the view of a drop-down lookup has an inner join to a table that the
  visitor reads by a Contact scope permission, and the visitor has neither Append nor Append To, the list holds only
  `Select` and no query of the view is sent (recorded 2026-12-24, two runs, a basic form in insert mode). Mirage reports
  `LOOKUP_CHOICES_DENIED`, which names the joined table. A post that names a row there is refused like any value that the
  list does not offer; that post is not recorded. Give Append on the looked-up table or Append To on the table of the
  form, draw the lookup with its dialog, or remove the join. Account and Parent scopes are treated like the Contact scope.
  Other views, one of the two rights alone, an edit form and both rights are not recorded and keep their rows.

- **Unreadable dates.** A date the server cannot read is refused with "<label> must have a valid date format. Example:
  {1}". The platform leaves that placeholder unfilled, so the text shows `{1}` as it is.
- **Posted dates.** Every kind of date column takes only a round-trip time with seven decimals:
  `2026-12-22T10:00:00.0000000`, alone or with `Z` or an offset such as `+02:00`. `2026-12-22` alone, and a time with 0
  to 6, 8 or 9 decimals, are refused. A refused post shows the form again with one line per column, in form order. An
  offset is turned into the UTC time first. A DateOnly column saves the date of that time, and a time-zone independent
  column the time. A user-local column takes a time with `Z` as UTC and reads every other one, also after an offset, as
  local time of the visitor's zone, with the summer time of the posted date.
  The answer to a post keeps the posted text, saved or refused, and a new page shows the saved date: with a `Z` only in a
  user-local column. This was recorded for basic forms that create and edit a row, and for a multistep form that creates
  one. 9 decimals, and other digits than zeros outside seven decimals, were recorded on basic forms only.
- **The visitor's zone.** A page's script writes the browser's zone to the cookies `timezoneoffset`, `isDSTSupport` and
  `isDSTObserved`, and the server answers them once with `timeZoneCode`, a Dataverse time zone code such as 130. The
  redirect of a private site to its sign-in carries it too. A form post uses the zone of that cookie. A script that posts
  without these cookies gets UTC, so a time with an offset saves the right instant. The server never replaces a code that
  the browser has; it chooses one only when the cookie is missing or empty. Its choice is recorded for every quarter hour
  from -840 to 720 (2026-12-24, two runs). These offsets get a code, some only with or only without summer time: 720,
  660, 600, 570, 540, 480, 420, 360, 300, 240, 210, 180, 150, 120, 60, 0, -60, -120, -180, -210, -240, -270, -300, -330,
  -345, -360, -390, -420, -480, -525, -540, -570, -600, -630, -660, -690, -720, -765, -780, -825 and -840. Every other
  quarter hour gets none, and its dates are read as UTC. What the site does with a value that is no such offset, such as
  other minutes or text, is not recorded: Mirage gives it no code. A code that is no number also reads as UTC. With a
  number that names no zone no date is saved, not even one with a `Z`: Mirage answers with a form message, while the site
  sometimes answers 500.
- **Number fields.** Every stock number box of a basic form or multistep form step (insert, edit, read-only and modal
  forms) shows and parses numbers in the page language, for example `1.234,5` in German; values that auto-generated
  steps carry in `__VIEWSTATE` are parsed the same way. Format and range messages are in the page language. A range
  bound the exported metadata omits beside a configured one is the column type's supported limit. A field whose code
  component mounts posts JSON instead, and the JSON transport keeps invariant numbers. The en-US and de-DE behaviour
  was observed on the platform; the other form modes are a local model.
- **Associate Current Portal User.** With **Is Activity Party**, the configured column must be a party list column of
  the form's table that accepts a contact. The save writes the contact as an `activityparty` row with the record, in
  the participation type that Learn's
  [activity party types](https://learn.microsoft.com/power-apps/developer/data-platform/activityparty-entity) table
  gives the column (`from` is Sender, `to` ToRecipient, `requiredattendees` RequiredAttendee, and so on), and
  `partners` Chat Participant (12), as a hosted form records it; a posted value for the column is replaced. Another
  column without a party type fails with 501 `FormUserAssociationUnresolved` before any write. As on the hosted site,
  the record create carries the column in its plug-in Target as activityparty entities that name only the contact,
  writes the party rows with the record (no activityparty Create of their own) and adds the activity owner's party
  (Owner, 9) when the record has an owner. A provider that writes through the Web API (the live bridge) sends the
  contact's party as a deep insert of the record create.
- **Set Value On Save.** A date for a date-only column is stored as its written calendar day, whatever the time zone. For
  another date column a date without a zone is read as UTC, and a written zone or offset counts. An empty
  column of the current contact clears the target; a column the contact table does not have still fails with 501.
- **Parent record.** The parent of `refentity`, `refid` and `refrel`, or of Set Entity Reference, is the only value of
  its lookup column on an insert: a posted value for the same column is replaced.
- **Parent in the address of a basic form.** A basic insert form opened with `refentity`, `refid` and `refrel` of a
  one-to-many relationship behaves the same in the create dialog of a subgrid and on an ordinary page. Its lookup opens
  empty and names only the table. A parent that the visitor chooses is checked with the visitor's rights and then replaced
  by the record of the address. The Create already carries that record. Then the portal sends an Associate of the record
  and the new row, with its own correlation and operation id. The Associate runs an Update of the new row at depth 2, whose
  Target names the lookup: every step runs, also one filtered on the lookup, although the value stays the same. All three
  messages are portal calls of the visitor and run as the portal's application user. When the visitor may not use the
  chosen record, or the record of the address, the form shows "You don't have the appropriate permissions." in its
  validation summary and saves nothing: no Create is sent and no step runs (recorded 2026-12-24, two runs, for a signed-in
  visitor).
- **A step that refuses that Update.** When a synchronous plug-in step refuses only the Update inside the Associate, the
  Associate and its Update are undone. The row stays with its parent, and the visitor sees the normal success (recorded
  2026-12-24, two runs). Nothing on the page shows the failure, so Mirage reports the finding `FORM_ASSOCIATE_REFUSED`,
  which names the step and the relationship.
- **Many-to-many relationship in the address.** The create dialog of a many-to-many subgrid keeps the lookup as the visitor
  posted it, also empty. The form sends the Create and then an Associate, without an Update (recorded 2026-12-24, two
  runs). A Parent permission over that relationship lets the new row be linked when its parent permission has Contact
  scope.
- **Not recorded for a parent in the address.** A visitor who is not signed in, a multistep form, a dialog whose address
  names a record that the visitor may not use, and a step that refuses the Associate itself (Mirage saves nothing then).
  For a many-to-many relationship also an ordinary page, and a parent permission with another scope: Mirage refuses a new
  row there that no other permission allows to be linked. A lookup that is required, hidden, read-only or a drop-down shows
  the record of the address in Mirage. With enhanced authorization, or with Set Entity Reference beside a one-to-many
  parameter, Mirage sends no Associate.
- **Lookups of an insert.** The hosted form reads the record that a lookup names by its id, and once more with the filter of
  the table permission unless a Global one applies; then it sends the Create. An empty lookup sends no query, and the
  Create names it with null. A basic form in insert mode does the same here (recorded 2026-12-24, two runs). A hosted edit
  form or multistep form sends these queries too, also for a lookup that did not change (two runs); Mirage does not. A
  plug-in step that fails one of these reads fails the save. A hosted site then answers its error page with status 500
  (two runs); Mirage shows the form again with the message.
- **Metadata validators.** The multiple choice and rank order groups of basic form metadata are checked on the server:
  `FormMultipleChoiceInvalid` and `FormRankOrderTie` (one message for each tied field) re-render the form with the posted
  values, together with the messages of other fields. A constant sum is checked by the page's script only: a basic form of
  a signed-in contact saves a post with another total, and `FORM_CONSTANT_SUM_NOT_CHECKED` says so. For a multistep form
  and a visitor who is not signed in, which is not recorded, the server checks the sum (`FormConstantSumInvalid`). A
  Geolocation Lookup Validator needs the hosted map service and reports
  `FORM_GEOLOCATION_VALIDATOR_HOSTED`.
- **Checkboxes** follow ASP.NET successful-control rules: a non-empty posted value (including a script's custom value)
  saves `true`, empty or omitted saves `false`. Only editable checkboxes rendered by the selected form participate.
  Boolean radio and select controls decode `1`/`0` and reject other text; the JSON API requires typed Booleans.
- **Success.** Source success settings choose an inline HTML response or the redirect target. A redirect's appended
  record-ID parameter must be configured explicitly: Mirage keeps the exported name and query settings and never
  supplies a missing `id` ([on-success
  settings](https://learn.microsoft.com/en-us/power-pages/configure/basic-forms#on-success-settings)). Redirect
  responses carry `Content-Type: text/html; charset=utf-8`. Check the resulting page and saved record, not only the
  submit response.
- **Validation and write errors.** Required, format, range and length errors re-render the form as HTML with HTTP
  status 200. The posted values win over the column defaults and prepopulated values, and a lookup keeps its posted name
  and table. The answer has the summary with `role="alert"`, and each item of a field links to
  it (`referencecontrolid`). Once the page has loaded, its script makes the summary focusable (`tabindex="0"`) and sets
  `role="none"` on its header and `role="presentation"` on its list. A clicked save that the page refuses itself shows the
  same lines and sets `aria-live` and `aria-atomic`. A failed atomic basic-form write also re-renders with escaped posted
  values and `#MessagePanel.alert-danger`; the original error stays in diagnostics. The panel has a close button and the
  text in `<p class="text-danger">` inside `#MessageLabel`. The markup is the same with Bootstrap 3 and 5, except for the
  button: `class="close" data-dismiss="alert"` or `class="btn-close" data-bs-dismiss="alert"` (recorded 2026-12-24 on
  insert and edit forms, two passes with each version; not recorded on multistep forms). A lookup that names a record the visitor may not
  read is refused in the summary instead, without `#MessagePanel`: "You don't have the appropriate permissions." (recorded
  2026-12-22 and 2026-12-24, two runs each). The create dialog of a list or a subgrid stays open and shows the same
  summary (recorded 2026-12-24, two runs). Another missing right, such as Append, is not recorded: on a page it shows the
  message panel, in the create dialog the summary. A site that sets `observed.formSubmissionErrorMarkup` or
  `observed.formSubmissionErrorMessage` keeps the panel in the dialog too; neither changes the summary of a refused
  lookup. CSRF failures, malformed or forged controls,
  inaccessible pages and errors before the write keep their error status. The JSON endpoint keeps its status and the
  browser reloads the document with the posted values and error panel. Advanced forms keep their inline save-error
  contract.
- **Choices.** When the validators pass, a choices value outside the column's options (its own or its bound global
  choice's) shows Dataverse's own message ("A validation error occurred. The value … is outside the valid range.
  Accepted Values: …") whatever `Site/EnableCustomPluginError` says, and sends no message to the plug-in pipeline. The
  choices control posts its selection as a JSON array of the selected options' metadata: the form stores the option
  values, `[]` clears the column and text that is not such an array answers 500. The control's option metadata lists
  every exported language label of an option, the site's base language first.
- **Chosen items of a choices control.** They are shown in rising order of their values; the option list keeps its own
  order. Shift+Tab from the search box goes to them, the arrow keys move the active item, and Delete or Backspace removes
  it: the next item becomes active, else the one before it, and the search box gets the focus when none is left. A press
  on an item's cross does the same, and the page gets no `click`. After a click on an item itself the keys do nothing
  (recorded 2027-01-01 and 02 on a Bootstrap 3 and a Bootstrap 5 site, two runs each).
- **Request validation.** Every basic and multistep form post is checked before the form handles it, every posted text
  and repeated value included; a post to a form missing from the sources is checked as a whole. A refused post
  re-renders the form with HTTP 200, saves nothing and shows "Request validation has detected potentially dangerous
  input value(s) such as HTML, or script. Please review the input value(s) and try again." in `#MessagePanel` (classes
  `message alert error alert alert-danger`). The panel is above the form, which keeps the posted text, and the message is
  in a `p.text-danger` with a warning icon. The panel of a multistep form has no close button. By
  default (`Site/DisableFormDataSafeHtmlValidation` absent or true, as
  [Learn](https://learn.microsoft.com/power-pages/configure/basic-forms#request-validation) documents) only a script
  block is refused, on a basic form and on a multistep step alike; other markup, event handlers, `javascript:` links and
  frames included, is stored as posted, as a hosted site on the standard data model stores it. On the enhanced data
  model a plain or rich text multiline column of a basic form, and a plain one of a multistep form, answer the same
  (recorded 2026-12-24, two runs each, 29 values). A page that prints such a column must encode it, for example with the
  Liquid filter `escape`. Forms and list cells of Mirage show it as text. **The calendar of a list does not:** it shows
  the markup of an event's title, description and location as it is, so a stored handler runs there. A live site's
  calendar does the same (recorded 2026-12-24, two runs). The rich text editor posts its HTML as one JSON string, a hosted site stores the
  decoded HTML exactly, and a refusal keeps the posted string in the hidden input. A script element that an author types
  is text and is saved; a pasted one is dropped (recorded 2026-12-24, two runs). With `DisableValidationWebTemplate`
  true nothing is refused. The JSON endpoint does not apply request validation.

  - With the setting false the posted text is read as markup (recorded 2026-12-24, two runs, 29 values on a basic form, a
    multistep form and the rich text input). Saved: plain text, entities, a stray `<`, an address as bare text, and the
    elements `a`, `b`, `p` and `strong`, with an `https` link in `href` and a `title` on `b`. Refused: script blocks, event
    attributes, `iframe`, `object`, `embed`, `frame`, `frameset`, an unknown element, links with a `javascript:`, `vbscript:`
    or `data:text/html` address, and the element that the rich text editor writes around its text.
  - The rich text input answers the same, but such links are saved there. The editor itself cannot save a changed value
    while the setting is false: Mirage reports `RICHTEXT_REFUSED_BY_SAFE_HTML` for each such column from the start.
  - Not recorded, so refused with the setting false: every other element, attribute and address, for example lists, `i`,
    `br`, images without a handler, `http` links and attribute values that are not in double quotes.

- **Rich text columns.** A rich text column renders the rich text editor only when its attribute metadata sets
  Control Style to Code Component; with the editor bound in FormXml alone it renders and posts the plain textarea of
  its column, with the column's maximum length, as on the hosted site, and shell capture asks for no editor assets for
  it. A Web API update stores rich text markup as sent. Differences from the hosted site:
  - With the code component style the hosted portal hosts `MscrmControls.RichTextEditorV2.RichTextEditorControlV2`
    from `/_pcfwebresource`. That bundle is platform code that no export carries, so Mirage renders its local editor
    in its place (native CKEditor when captured, otherwise the compatibility editor) and reports
    `RICHTEXT_HOSTED_V2_CONTROL`. The compatibility toolbar stays within the form control and shows a focus outline
    for each formatting button during keyboard navigation. Where the control is too narrow for one row of hosted
    buttons (839 pixels), it shows one row, as recorded on a standard and an enhanced site at 342 pixels: the buttons
    that fit and "More items", which opens the others in place. Whether the hosted toolbar folds again was not recorded.
  - The configuration that the FormXml names (`configUrl`, `/WebResources/<name>`) is a Dataverse web resource, as on the
    hosted site: Mirage reads it from the last selected Solution that carries it and serves it at
    `/_webresource/<name>`. A web file of the same name is read only when no selected Solution has the resource.
  - A captured CKEditor gets what the hosted `RichTextEditorControl` adds to that configuration: the shared plugins
    together with the column's own, the placeholder, the icons of its skin and the page style. It stands in the page and
    not in a frame, so its toolbar wraps on a narrow form, where the hosted one folds.
  - The compatibility editor stands in the page, without a frame, as recorded on a hosted site in two runs: inside
    `PcfControl_<hex>`, `<column>_Container` and `<column>_ControlView` come `#RichTextEditorControlV2`,
    `.fui-FluentProvider`, the toolbar (`role="toolbar"`, "Editor") and the text box, a
    `div.ck.ck-content.ck-editor__editable.ck-editor__editable_inline` with `role="textbox"`, the label
    "Rich Text Editor Control <table> value" and a height of 200 pixels. The hidden input follows the host. CSS and
    scripts of the page therefore reach the text, as on the hosted site. How these elements nest inside the view was not
    recorded. The "Compatibility editor" label, the hidden `<column>_editor` textarea and `CKEDITOR.instances` are
    Mirage's own.
  - The toolbar offers these hosted commands: Bold, Italic, Underline, Strikethrough, Remove Format, Bulleted List,
    Numbered List, Block Quote, Subscript, Superscript, File Attachment, and Create or modify a link. Not offered: Undo (its key
    works), Format Painter, Font Family, Font Size, the two color commands, Outdent, Indent, alignment, Text direction,
    Insert Table and Accessibility Instructions. The hosted toolbar has no Image command, and neither has
    Mirage's.
  - Stored, pasted and script-set markup is sanitized before it is in the page. The text box also leaves out `<style>` and
    form controls, so a changed text loses them. It holds `id`, `name`, `for` and `data-*` attributes under another name
    while the text is shown and writes them back with the value, so the text cannot replace an element of the page. A
    fixed or absolute position stays inside the text box.
  - The hidden input holds the HTML as one JSON string, the form posts that text and the decoded HTML is stored exactly
    (recorded in two runs). What the input holds depends on the author:

    | Author does                                   | Posted text                                                            | Stored    |
    | --------------------------------------------- | ---------------------------------------------------------------------- | --------- |
    | nothing, in an empty column                   | an empty string; the input has no `value`                              | null      |
    | types text and deletes it, or empties a value | `""` (two quotation marks)                                             | null      |
    | nothing, in a column with a value             | the stored HTML as it is, without a wrapper                            | unchanged |
    | changes the text                              | the HTML in `<div class="ck-content" data-wrapper="true" dir="ltr" …>` | the same  |

    In the wrapper each paragraph has `style="margin: 0;"`, a bulleted or numbered list has
    `style="list-style-position: inside;"` and each list item has a random `data-list-item-id`. Bold that the author sets is `<strong>`; a stored
    `<b>` stays `<b>`. The other marks are `<i>`, `<u>`, `<s>`, `<sub>` and `<sup>`, and a list item whose whole text is
    italic has the class `ck-list-marker-italic` (recorded in two runs). A script that calls `updateElement`, or sets
    the text that `getData` returned, does not change a value either. Only a stored value with markup that the sanitizer
    removes, such as a script or an event handler, is then written without that markup.
    `observed.richTextEmptyValue: json-string` writes `""` for an untouched empty column too.

  - Not recorded, so a local choice: a block quote holds its text without a paragraph, a list item that is bold as a
    whole has no class, a value that already has the wrapper gets no second one, other markup keeps its own styles, and
    a value that page script sets with `setData` or `$pages` is taken without a wrapper. The note dialogs and a captured
    native editor write no wrapper either.
  - A page script that gives the hosted editor HTML with a script element (`setData`) gets the script's text as a paragraph
    inside the wrapper (recorded in two runs). Mirage drops the script element with its text and writes no wrapper.
  - Every line sits in a block: text or inline markup beside a block becomes a paragraph, so a changed value always starts
    with a tag, as the hosted editor's does.
  - The hosted editor did not send `rteEditorReady` in 16 recorded page loads, so Mirage does not send it. A site where you
    observed the event sets `observed.richTextReadyEvent: sent`. The editor then dispatches it on
    `window.top` with `detail.parentEntity` naming `typeName` (table) and `fieldName` (column), as
    [Learn](https://learn.microsoft.com/power-apps/maker/model-driven-apps/rich-text-editor-control#frequently-asked-questions)
    documents.
  - Images, as recorded in two runs: an author pastes or drops an image file, or takes File Attachment > "Upload from this
    device". It works on a form that creates its row, too. The editor sends `POST /_api/msdyn_richtextfiles` with
    `msdyn_parententityname`, `msdyn_parententity_fieldname` and, on an edit form, the row ID in `msdyn_parentid`, then
    `PUT /_api/msdyn_richtextfiles(<id>)/msdyn_imageblob` with the bytes and `x-ms-file-name`. The text gets a block of
    its own: `<figure class="image" …><img … src="/api/data/v9.1/msdyn_richtextfiles(<id>)/msdyn_imageblob/$value?size=full">`
    with the image's width, height and aspect ratio. The portal address answers that read, and only that path with GET or
    HEAD, as the `/_api` read with the visitor's table permissions.
  - Text and PDF files, as recorded in two runs: File Attachment takes a `.txt` or `.pdf` file, and a `.txt` file can be
    pasted. The requests are the same, with the column `msdyn_fileblob`. At the caret the text gets
    `<a class="rte_attachment_txt" href="/api/data/v9.1/msdyn_richtextfiles(<id>)/msdyn_fileblob/$value?size=full" data-value="…">`
    with the file name (`rte_attachment_pdf` for a PDF) and a no-break space. The portal address answers that GET with the
    visitor's table permissions as `application/octet-stream`. Mirage adds `nosniff`, so a browser downloads the file and
    never runs it.
  - Set up the site as the
    [tutorial on Learn](https://learn.microsoft.com/power-pages/configure/component-rte-tutorial) describes. Without
    `Webapi/msdyn_richtextfile/enabled` the first request answers 404 `9004010C`, without the Create permission 403
    `90040103`. The command stays, nothing more is sent, the text does not change and the editor shows
    "File upload failed. Please try again" with Dismiss. Declare the columns of `msdyn_richtextfile` in the project,
    because the standard table catalogue does not carry them. The image column must store full images
    (`CanStoreFullImage`), else the read is empty (204).
    An `imageEntity` with another table or column is not supported: Mirage reports `RICHTEXT_IMAGE_ENTITY_UNSUPPORTED` from
    the start, and the editor of that column refuses images and stores nothing.
  - Not recorded, so a local choice: a refused drop without the permission and a refused File Attachment behave like a
    refused paste; an image goes after the line of the caret and replaces an empty line; characters outside ASCII in the
    file name are percent-encoded. Any other file, SVG and HTML included, a dropped text or PDF file and a pasted PDF are
    refused with a text that names the limit. The hosted editor's note while a file goes up is not shown. "Upload image with web address" is not offered. A configuration
    with `disableImages` has no File Attachment.
  - The hosted control reads `/api/data/v9.1/EntityDefinitions(...)` from the page and gets 403 with an empty body.
    Mirage answers the same status from its apps-origin gate, whose body is its JSON refusal (`AppsOriginRequired`);
    that gate is a security boundary of the local runtime and keeps its body.
- **Form reads.** Form pages and saves send the Dataverse reads the hosted form sends, each a portal call of the
  contact with the site's host application user as caller. An edit page sends Retrieve, a RetrieveMultiple of every
  attribute and a one-row RetrieveMultiple; its update save sends a RetrieveMultiple naming the record id before the
  Update and the re-render's Retrieve and RetrieveMultiple; a subgrid's data request sends its rows' RetrieveMultiple.
  A multistep page sends the contact's active session read and three RetrieveMultiple reads of a saved step's record;
  a step save reads the record by id (and Retrieves it) before its Update and reads the session before the session
  Update. The first render of a postback reads nothing, and the form renders the record Mirage reads for it. Before
  the first session row adds the `adx_webformsession` table to local data, a multistep page sends no session read.
  A list's chart data and AI summary stream services answer 400 with no body, as on a hosted Customer Self-Service
  site (the hosted body was not recorded), and a timeline's activity read sends only its tables' RetrieveMultiple.
  Two hosted reads are not reproduced because their queries were not recorded: that site's list sends two
  RetrieveMultiple per grid request where Mirage sends one, and its Edit Case form reads the case with RetrieveMultiple
  only where Mirage sends the edit form's Retrieve. The platform's depth-2 Retrieve after a case Update (a Dynamics 365
  Customer Service plug-in running as SYSTEM) is not sent.
- **Plug-in refusals.** When a plug-in refuses a basic form save with `InvalidPluginExecutionException` (a declarative
  rule, a step handler's `reject(message)`, a plug-in type's throw or a CLR plug-in), the form re-renders with HTTP
  status 200 and its error panel. On a page of a signed-in contact the panel shows the plug-in's message as escaped
  text, whatever the site setting `Site/EnableCustomPluginError` says (recorded 2026-12-24 on insert and edit forms
  with a synchronous step, two passes each: absent on two sites, `false` and `true` on one). Do not rely on `false` to
  hide a plug-in's text: Microsoft Learn describes a generic text for it, but a hosted site showed a signed-in contact
  the plug-in's own text on a basic form when a PreOperation step refused the insert or the update. A recording of
  2026-11-15 showed the generic text without the setting; it no longer reproduces on the same site, table and step. A
  form in a dialog and a visitor without a sign-in are not recorded: there Mirage shows the plug-in's message only
  with `true` (any case), else `An unknown failure has occurred. Error ID # [<id>]`. `<id>` is a new GUID, also sent
  as `x-ms-request-id` and recorded as the diagnostic's `errorId`. The trace and diagnostic always keep the message.
  Multistep steps answer the simulator's request error page with the error's status, and lists keep their grid error
  message, even though Microsoft documents the setting for them.
- **Other write failures**, including an ordinary plug-in exception (0x80040224), show "An error occurred while
  processing your request. Please try again." unless the site sets `observed.formSubmissionErrorMessage`; that
  setting never changes a plug-in refusal. A permission failure inside the write uses the portal
  access-denied wording unless that setting is set, which replaces it too.

## Actions, lookups and modals

- Basic form Activate and Deactivate buttons follow exported `Actions` settings. Mirage resolves the record again from
  the configured query, current user or related record, checks read and update permissions, and changes only state and
  status in one atomic write. Status values need exported state/status metadata; unsupported actions and unresolved
  metadata keep diagnostics. Confirmation, labels and redirects come from the source.
- The `FilterCriteria` of a Delete or Deactivate action hides the button only when the portal asks the criterion and gets
  no row (recorded 2026-12-24, two runs). A full fetch on the form table is asked without its columns and with the row as
  its last filter; `aggregate="true"` stays, so an aggregate works as a plain
  filter. Two actions with the same criterion send one query. A bare `<filter>`, text that is not valid XML and a fetch on
  another table are not asked, and a query that fails hides nothing: the button is shown for every row, with the finding
  `FORM_ACTION_FILTER_UNRESOLVED`. A hidden button is in the page with the class `hidden` and `style="display: none;"`.
  The page script does that: the served HTML holds the button without them, and `data-form-layout` holds
  `DeleteActionLink` or `DeactivateActionLink` with `"Enabled": false` and the `FilterCriteria` in clear text (recorded
  2026-12-24, two runs). So every visitor of the form can read the criterion: put no secret in it.
  Activate follows the same rule (recorded 2026-12-24, two runs); on an active row its button is hidden whatever the
  criterion answers. This rule is for Delete, Deactivate and Activate only. The button of a table-specific action, Close
  Case for example, is not recorded: it is drawn only when its request would accept the record (see below), and a criterion
  that cannot be evaluated hides it with that finding.
- **A row action of a list or subgrid with a `FilterCriteria` is on a row only when the criterion finds that row**
  (recorded 2026-12-24, two runs, for Delete and Deactivate; other row actions are taken to follow them). The criterion is
  asked once for all rows of the page, with their ids as the last filter and without a permission filter; two actions
  with the same criterion send one query. A bare `<filter>`, text that is not valid XML and a fetch on another table are
  not asked. For these, and for a query that fails, **every row has Delete and Deactivate** (two runs; plain text was
  recorded on a list), with the finding `GRID_ACTION_FILTER_UNRESOLVED`. No other row action was recorded with such a
  criterion: Mirage puts it on no row. Unlike on a form, a criterion with `aggregate="true"` takes the action from
  every row (two runs). The grid data answer names the rows without an action in `DisabledItemActionLinks`. It also holds one entry with
  the id of the signed-in contact for the Deactivate action. A delete from a subgrid asks no criterion either: the
  Delete right of the table permission decides, with the answers of the delete service below (recorded for the buttons of
  a form, not from a subgrid).
- **The query of a criterion is not limited by the visitor's table permissions**, on forms, lists and subgrids (recorded
  2026-12-24, two runs, for a form and a list). The permission is checked before, when the form or the grid reads its rows,
  so only rows in reach are asked. A criterion with a join finds rows of a table that the visitor may not read. The visitor
  learns only whether the button is offered, never a row or a value: do not write a criterion whose answer is itself a
  secret. A column that column security hides from the visitor matches no row (not recorded). A form also
  sends the query for a row that the visitor may not read, as a hosted site does (two runs): the form is not shown and the
  answer is dropped. Mirage does so in the recorded case only: a signed-in contact with a Contact permission on the table,
  for Delete and Deactivate. The
  request of a list's workflow action asks no criterion in the recorded case below; otherwise it asks it with the permission
  (not recorded).
- **A `FilterCriteria` only hides a button. It protects no row.** Whoever holds the table right can send the Delete,
  Deactivate or Activate request for any row in its reach, whether the button is shown or hidden. The request names no
  form, asks no criterion and answers 204 (recorded 2026-12-24, two runs). Protect the rows with table permissions. The start reports
  such forms with the warning `FORM_ACTION_CRITERION_NOT_ENFORCED`.
- **Both requests work on every table for which the contact holds Delete (Delete) or Write (Deactivate), also when no
  form or list of the site offers the action.** With these rights on Anonymous Users they work for a visitor who is not
  signed in (recorded 2026-12-24, two runs). Give these rights only to roles that may delete or change the rows.
- Delete, Deactivate and Activate ask for `X-Requested-With: XMLHttpRequest`, in this exact form, and for the
  anti-forgery token in the header `__RequestVerificationToken` before everything else. Without one of them the answer is
  500 with the error page and nothing is done, also with all rights (recorded 2026-12-24, two runs).
- Then the table right decides. Without it, or for a row outside the scope, the row stays as it is and the answer depends
  on the sign-in (recorded 2026-12-24, two runs). A signed-in contact gets 403. A visitor who is not signed in gets
  **200**, and `X-Responded-JSON` holds the 403 and the sign-in address: a client must read this header, because the 200
  is a refusal. Both get the `Message` `Permission Denied. You do not have the appropriate Table Permissions to delete
this record.` for Delete and `You don't have the appropriate permissions.` for the other two, with the apostrophe as
  `\u0027`.
- After a refused click on a form or a list the page is not loaded again: the dialog closes, an alert in `.notifications`
  shows the message, and the buttons and the row stay. The page of a visitor who is not signed in leaves for the sign-in
  address without a message (both recorded 2026-12-24, two runs). A modern list shows a
  [message bar](#modern-lists-and-the-client-api) to a signed-in contact, and its error view to a visitor who is not signed
  in; the latter is not recorded.
- For a signed-in contact a token that the site did not issue gets the same 500 as a missing one, and nothing is done:
  an invented text, a real token with one character changed, or an empty header (recorded 2026-12-24, two runs).
- Not recorded, and answered by Mirage in its own way: such a token of a visitor who is not signed in and a token that
  was issued to another browser or sign-in (both 403), the `/_services/` addresses of the table-specific actions without
  these headers, and a Delete that a subgrid refuses by its own configuration.
- The button and the request of the table-specific actions under a criterion are not recorded. Mirage
  checks it again in the write: a record that does not match, also a bare `<filter>`, answers 403
  `FormActionNotEnabled`, and an aggregate or grouped criterion, one on another table and one that is not valid FetchXML
  answer 403 `FormActionFilterUnsupported`. It asks a table-specific criterion for the button in the same way, with the
  visitor's table permissions. Mirage's own endpoint for Activate refuses the same criteria although the button is shown;
  the button of a hosted site posts to the service, which asks nothing. Live mode asks a criterion through the connected
  portal's Web API, with the key as its only column.
  Repeated button IDs across forms dispatch through the button's full WebForms name.
- A basic form `WorkflowAction` shows its **Run workflow** button (label, tooltip and dialog texts from the action and
  the form's `WorkflowDialog` settings) when its filter matches the record. Confirming runs the workflow on the record
  when it is an exported, published, on-demand real-time workflow of the form's table with a trusted local `workflows`
  handler ([Dataverse API](dataverse-api.md)); otherwise the button is absent and `FORM_WORKFLOW_UNRESOLVED` reports
  it. A local runtime with live data or a virtual table never shows it.
- **The workflow button of a basic edit form posts the request of a list's workflow link (see below) and then
  loads the page again once, without a message** (recorded 2026-12-24 with Bootstrap 5 for a signed-in contact with all
  rights in Global scope, two runs). With `WorkflowId` alone it runs at once. With `ShowModal` 1, a `Confirmation` and all
  three dialog texts it asks the `Confirmation` first, with its markup, in a dialog titled **Run workflow** with
  **Proceed** and **Cancel**; the own title and button texts are not shown. An action that names its workflow only in
  `Workflow` has no button. The request names the row and no form, so protect the row by table permissions: Mirage asks
  for Read and Write. A `FilterCriteria` decides only whether the button shows. The service runs the workflow also for a row
  that the criterion does not find (recorded 2026-12-24, two runs, for a signed-in contact with Read and Write in Global
  scope, on a basic and a multistep edit form, without a question). For every other visitor Mirage checks it (not recorded).
  Check the condition again in the workflow. Not recorded, and as in the entry above with Mirage's own dialog and request:
  other combinations of `ShowModal` and texts, a question under a `FilterCriteria`, a `WorkflowDialog` of the form, and
  Bootstrap 3.
- The table-specific basic form actions Microsoft Learn lists run locally on their own table: Close Case
  (`CloseIncidentAction`, with the action's `DefaultResolution` texts, else "Case Closed" and "Case Closed via Web
  Portal"), Resolve Case (`ResolveCaseAction`: its dialog asks for the resolution and its description, both required),
  Reopen Case, Cancel Case, Close as Won, Close as Lost and Set On Hold, plus the legacy portal's Activate Quote
  (`ActivateQuoteAction`: a draft quote becomes state 1, status 2) and Reopen (`ReopenOpportunityAction`: a closed
  opportunity becomes state 0 with the partner portal's Accepted status 100000003, or status 1 when
  `adx_partnercreated` is true; a table without that status refuses with `FormActionStateUnresolved`). Each button posts to the form's own action
  endpoint, which resolves the exported action, the record and the update permission again, and writes the close
  activity (`incidentresolution`, `opportunityclose`) and the state and status reason in one write. Cancel Case first
  cancels the case's open and scheduled activities (each table's Canceled state with its default status). The values
  come from the open-source legacy portal (Resolve and Close: state 1, status 5; Cancel: state 2; Reopen: state 0;
  Won: state 1, status 3; Lost: state 2, status 4; On Hold: state 0, status 2) and need the table's exported state and
  status metadata; the hosted wire and markup are not captured. An action on another table reports
  `FORM_ACTION_TABLE_MISMATCH`. Every table action, on forms and grids, first requires the record state the grid link
  shows for: an active case for Close, Resolve and Cancel, a closed one for Reopen, an open opportunity for Win, Lose
  and Generate Quote (Set On Hold: open and not on hold), a draft or active quote for Create Order and an order that is
  not canceled for Create Invoice; another state is refused with 400 `InvalidStateTransition` (inner code
  `0x8004F00E`, Mirage's state-transition refusal; the native code is not captured) before any write, and checked again
  inside the write.
- Calculate Value (`CalculateOpportunityAction`), Create Order (`ConvertQuoteToOrderAction`), Create Invoice
  (`ConvertOrderToInvoiceAction`) and Generate Quote (`GenerateQuoteFromOpportunityAction`) check Update on the record
  and Create on the new record's table, then run the Dynamics 365 messages of the local organization as the site's
  application user, as the legacy service does: `CalculateActualValueOpportunity`; for an order, activating a quote
  that is not active and `WinQuote` on one that is not won, then `ConvertQuoteToSalesOrder`;
  `ConvertSalesOrderToInvoice`; `GenerateQuoteFromOpportunity`. The conversions copy every column both tables have and
  the line items (`opportunityproduct`, `quotedetail`, `salesorderdetail`, `invoicedetail`) and link the new record to
  its source; Calculate Value sums the products' extended amounts of a won opportunity (else its estimated value) into
  `actualvalue`. These message semantics are a local model of the documented messages ([Dataverse API](dataverse-api.md)).
- Qualify (`QualifyLeadAction`, an open lead) checks Update on the lead and Create on contact, account and
  opportunity, then runs `QualifyLead` as the legacy service does: with every record created, the "US Dollar"
  currency (else the first transaction currency) and the Qualified status 3.
- Update Pipeline Phase (`UpdatePipelinePhaseAction`, an open opportunity) opens a dialog listing the opportunity's
  Sales Stage (`salesstage`) options and a description (labels from the action's `StepNameLabel` and
  `DescriptionLabel`, texts from `UpdatePipelinePhaseDialog`). Its save writes `salesstage` and `stepname` (the
  option's label) and a note on the opportunity, "Updated Pipeline Phase: <step name>" with the description as its
  text, in one write; a missing, empty or non-integer stage, one that is not an option, and a missing, blank or longer
  than 100,000 characters description (the note text limit; the dialog marks it required) are refused (400
  `FormActionPipelinePhaseInvalid`) before any write, and a table
  without Sales Stage options reports `FORM_ACTION_PIPELINE_PHASES_ABSENT`. The dialog and the writes follow the
  legacy portal (local model).
- Lists and subgrids offer the same table-specific actions as row actions (legacy link types 9 to 16 and 19 to 23
  and 25: Close Case, Qualify, Create Order, Create Invoice, Calculate Value, Resolve Case, Reopen Case, Cancel Case,
  Activate Quote, Set On Hold, Close as Won, Close as Lost, Generate Quote, Reopen), shown by the record's state as the
  legacy grid shows them (Resolve and Cancel on an active case, Reopen Case on a closed one, Qualify on an open lead,
  Activate Quote on a draft quote, Create Order on an active quote, Reopen on a closed opportunity, ...). Each posts the
  record reference to the legacy route `/_services/action-<name>/<website>` (Reopen: `/_services/reopen-opportunity/`),
  which checks Write on the record (and Create on the new records' tables) as the legacy service does and runs the same
  write as the form action. Resolve Case asks for the resolution in the grid's resolve dialog; Close Case sends the
  link's default resolution; a Qualify action with `ShowModal` 1 confirms in the grid's qualify dialog
  (`QualifyLeadDialog` texts, else "Qualify Lead" and the legacy confirmation), as does the form's Qualify button.
  Update Pipeline Phase is a form action only: the legacy grid builds its link (ViewConfiguration) but entity-grid.js
  draws no row link for type 24.
- A list or subgrid's record actions are its `ItemActions` followed by its `ExtendedItemActions`, ordered by
  `ActionIndex` (an equal index keeps that order, a missing one comes first), for rendering, row privileges, delete and
  workflow admission. A workflow action (`WorkflowAction` in a PAC export, `CrmEntityFormView-WorkflowAction`) of a
  classic Bootstrap 5 list draws a row link when it holds `WorkflowId`. An action that names its workflow only in
  `Workflow` draws nothing, and a list without another action has no action column then (recorded 2026-12-24, two runs); the
  finding `LIST_WORKFLOW_ID_MISSING` names it. A list always holds the default **Run workflow** dialog with its body HTML-escaped; the grid
  `WorkflowDialog` and the actions' titles and button texts are not drawn in the page, as on a hosted site. When the dialog
  opens it can show the texts of the action, see below.
- **The workflow link of a list needs no Write** (recorded 2026-12-24 for a signed-in contact with Read alone in Global
  scope and a real-time workflow, two runs). Pressing it opens no dialog; the exception is below. The request goes out at once with the workflow
  and the row, and with nothing that names the list. The answer is 204, the page shows no message and asks for the data
  again. A row that a full `<fetch>` in `FilterCriteria` does not find has no link. A hosted site writes the text of the
  criterion into the page, which Mirage leaves out for every row action: put nothing secret into it, and remember that it
  decides only what is shown. Offer in a list only a workflow that
  every reader of the table may start.
- The default `observed.executeWorkflowAccess: list-action` runs only a workflow that a list offers, or one of the
  subgrids and basic forms described here. Mirage finds the list by the table and `WorkflowId` and asks that the row is in one of its views. Only Read in Global scope is
  recorded for this request. In every other scope, and for a visitor who is not signed in, Mirage asks for Write on the row
  too (403 without it), as for a request with the signed configuration (not recorded). A background workflow
  answers 501 (not recorded).
- **The `FilterCriteria` of a workflow link decides only what is shown; the server does not check it** (recorded 2026-12-24
  for a signed-in contact with all rights in Global scope, two runs). A row that stopped to match after the page was loaded
  runs, and so does a request for a row that never matched. Protect the row by table permissions, or check the condition in
  the workflow. With fewer rights Mirage asks for Write and checks the criterion (not recorded). Not recorded and without
  a link: Bootstrap 3 lists.
- **A subgrid of a basic edit form draws the same link and sends the same request** (recorded 2026-12-24 with Bootstrap 5,
  one workflow action below a one-to-many relationship, for a signed-in contact with all rights in Global scope, two
  runs). The page shows no message and is not loaded again. `ShowModal` 1 with a `Confirmation` and all three dialog texts
  opens a dialog of its own, titled **Run workflow** with **Proceed** and **Cancel**. It shows only the `Confirmation`,
  with its markup. The page leaves the null values of the link out.
  Not recorded and without a link: a `WorkflowDialog` in the subgrid's settings, an action with a `FilterCriteria`, a row
  without Write, Bootstrap 3, a many-to-many relationship, and the subgrids of read-only and multistep forms. For the
  request Mirage asks for Write on the row and Read on its parent record (403 without them).
- **The dialog comes with `ShowModal` 1 together with a `WorkflowDialogTitle` or one of the two dialog button texts**
  (recorded 2026-12-24, two runs: each text alone, and all three with a `Confirmation`). It asks the `Confirmation` of the
  action, with its markup. Without one it asks the platform's question and shows its tags:
  `<p>Are you sure you want to run this workflow?</p>`.
- **The own title and button texts are shown only when the list has a `WorkflowDialog`**, whose title and button texts then
  fill the gaps (recorded 2026-12-24, two runs: a title alone, and all three texts with a `Confirmation`). Its size, classes
  and dismiss text are not drawn. Without a `WorkflowDialog` the dialog says **Run workflow**, **Run workflow** and
  **Cancel**, and the finding `LIST_WORKFLOW_TEXTS_IGNORED` names the list.
- **Set a `Confirmation` on every action with a dialog.** The actions of a list share one dialog, and an action without a
  `Confirmation` leaves the question as it is: after another action was opened and canceled, or run, the dialog asks the
  question of that action (recorded 2026-12-24 for a list with a `WorkflowDialog`, two runs; not recorded without one).
- The page holds the grid's `WorkflowDialog` in the action's `Modal`, with the own title and button texts in their place. The
  link holds `data-modal` and `data-modal-confirmation`, and with a `WorkflowDialog` also `data-modal-title`,
  `data-modal-primary-action` and `data-modal-cancel-action`. Mirage draws the markup of these texts and runs no script in
  it. This is a safeguard of Mirage; what a hosted site does with a script is not recorded.
- `ShowModal` 1 alone or with a `Confirmation` alone opens no dialog: **the workflow runs at once, and nobody reads the
  question**. Nor does the list's `WorkflowDialog` alone, or any of these settings while `ShowModal` is not set (recorded
  2026-12-24, two runs; all texts together with the list's dialog and no `ShowModal`: one run). Only for a `Confirmation`
  alone on a list with a `WorkflowDialog` Mirage opens the dialog first (not recorded).
- The texts are HTML: `&amp;` in a `Confirmation` is read as `&`, and a lone `<` stays a character. A missing `ButtonLabel`
  gives **Run workflow**, and `WorkflowId` wins over another id in `Workflow` (recorded 2026-12-24, two runs).
- The Delete link of a classic Bootstrap 5 list holds the grid's `DeleteDialog` in its `Modal`, except its `Body`, and the
  platform's question in `Confirmation` when the action sets none (recorded 2026-12-24, two runs). The Delete dialog
  itself has no question, closed or open, when neither the action nor the `DeleteDialog` sets one: its body is empty, with
  the title **Delete** and the buttons **Delete** and **Cancel**. Blank texts in the dialog settings and no dialog
  settings at all give the same. Deactivate posts at once, without a dialog (recorded 2027-01-01 and 02 on a Bootstrap 3
  and a Bootstrap 5 site, two runs each, for an action without a setting about a confirmation).
- A request with the list's signed configuration runs the list's own action, also one that draws no link, on a row that
  the visitor can read and write. A request to the service reports `EXECUTE_WORKFLOW_HOSTED_ACCESS`
  (for a refused run with the workflow and the criterion of the action),
  because a hosted site runs any on-demand workflow posted with an anti-forgery token, as its application user, without
  these checks. `observed.executeWorkflowAccess: any-on-demand` reproduces the hosted service. It does not check the page or
  list the caller is on: a hosted site also ran the workflow posted from a page without any list. In both modes a post
  without a token runs nothing and answers 200 with an empty body, and a workflow of another table answers 500 with the
  Dataverse message (`Entity '<table>' With Id = <id> Does Not Exist`).
- A Bootstrap 3 list renders the list template of a Bootstrap 5 list with Bootstrap 3 tokens: div dialogs whose close
  button (`close`, `data-dismiss`, `sr-only`) comes before the title, its own create and delete icons and a
  `form-horizontal` resolve form, as on a hosted site. A page control keeps the legacy grid with section dialogs, and an
  authored `{% entitylist id: ..., pp_page_control: true %}{% endentitylist %}` renders nothing, as hosted.
  Bootstrap 3 page control lists expose `#EntityListFilterControl` to list scripts. The group labels include a hidden
  “Filter: ” prefix and point to `textfilter_<id>` or `dropdownfilter_<id>`. Checkbox groups have no `for` attribute
  (labels recorded 2027-01-02 on four public lists). The controls still submit the group id in `mf`.
  In a narrow window a Bootstrap 3 page control list scrolls sideways by default. The site setting
  `Grid/MobileView/EnableHorizontalScroll` set to `false` folds its rows (read on one hosted list). Without the setting,
  the same list scrolled in one environment and folded in another (recorded 2027-01-02). If the hosted grid has
  `data-mobile-view-enabled="true"`, set `observed.pageControlListMobileView: fold` for that deployment profile.
  An explicit site setting takes precedence. Neither setting affects lookup dialogs, subgrids, other lists or Bootstrap 5.
- **Subgrids of connections, activities and notes.** Exports often omit the relationships of these system tables. Mirage
  adds `<table>_connections1` and `<table>_connections2` (the connection table's `record1id` and `record2id`) for a table
  with `IsConnectionsEnabled` and for the standard tables whose reference lists them, when the sources hold the connection
  table. A subgrid also resolves a relationship that the Dataverse table reference documents (`Account_Tasks`) and those of
  the activity tables (`<table>_Tasks`, `<table>_Emails`). The subgrid is the ordinary one-to-many subgrid; how a hosted
  portal renders a subgrid of connections is not recorded.
- A basic form with geolocation (`geolocation_enabled`) draws its hidden mapping fields in its map section, the first
  section named `section_map` or ending with `section_map` (the name the form engine looks for, Learn add-geolocation):
  latitude, longitude, address line, neighbourhood with the platform default `adx_location_neighorhood`, city, county,
  state, country, `geolocation_portalcodefieldname` for the postal code, formatted location, and the Bing Maps REST URL
  and key from `Bingmaps/restURL` (default `https://dev.virtualearth.net/REST/v1/Locations/`) and
  `Bingmaps/credentials`. The page loads the Bing Maps control and `/xrm-adx/js/bingmap.js`. The platform's Content Security
  Policy blocks the control, so a post saves the address without latitude and longitude, as on a hosted site.
  The fields' names keep the form view's naming container without the platform's `ctl<n>` index.
- Action filters of forms and lists match the record by its primary key, which the query selects even when the filter
  lists only other columns.
- The page of a list with form dialogs holds four frames in this order: `modal-form-insert`, `modal-form-edit`,
  `modal-form-details` and `modal-form-createrecord`, as recorded on 2026-12-24 (two runs, Bootstrap 5). An open one has
  the address of its form without the origin. The details and edit frames have the text of the pressed link as `title`:
  the name of the row for its name link, `View` or `Edit` for a menu item with that text, never the `title` attribute of
  the link. The create frame has none. The frames of the form follow inside: the three closed dialogs of a subgrid, a quick
  view and a web resource, in the order of the form. A quick view without a record is `about:blank` with `tabindex="-1"`.
- A quick view has the same frame on Bootstrap 3 (recorded 2026-12-31). There its document marks a required column with
  `required` although it is read-only, and the description of a column is the `title` of its label.
- The server writes a bound quick view's address with `isprofilepage` and `lang`; the platform's script gives that load
  up and sets its own address, with an empty `entityprimarykeyname` (recorded 2027-01-01, two runs on a hosted Bootstrap
  3 and a hosted Bootstrap 5 site). A page script that changes `src` before that loses to the record of the lookup; a
  later `src` or a change of the lookup wins, and a removed frame loads nothing more.
- Every frame of these dialogs is served with `src="about:blank"` and without a `title` (recorded 2026-12-24, two runs, as
  the rest of this entry). Only the details frame has `aria-hidden`, served as `"true"`. It becomes `"false"` when its
  form has loaded, not when the dialog opens, and never `"true"` again. After closing, the details and edit frames keep
  `src` and `title`, so the closed form stays in the page; the create frame gets an empty `src`. Subgrids and Bootstrap 3
  lists keep and empty the address the same way here, which is not recorded.
- Tooltips (`data-toggle="tooltip"`, on a Bootstrap 5 site `data-bs-toggle`) start without a script of the page and open
  on the right of their element, whatever side it asks for; popovers wait for a script of the page (recorded 2027-01-01
  on a standard Bootstrap 3 and an enhanced Bootstrap 5 site, one reading each). On Bootstrap 5 both stand at the end of
  the body with the recorded classes and inline styles. A popover with the side `auto` opens on the right where that side
  has the most room; its side elsewhere, and a fixed side at the edge of the window, were not recorded.
- Choosing a row in a lookup dialog enables **Select** and **Remove value** (recorded on the same sites).
- A lookup dialog restores the current selection only when both record ID and table match a row of the authorized grid
  query. Selecting a row updates the control; the record changes only after a successful save.
  **New** is available when the selected view has an enabled insert action for a configured insert form on its table
  and the visitor has Create permission. Switching views updates the action.
- List and subgrid headers for linked columns use the target field and the lookup that leads to it, for example
  `Serial Number (Parent Widget)`. Mirage resolves the FetchXML link's `to` field on its immediate parent table.
  The suffix appears in the layout column's `Name` and the rendered header. The target attribute's metadata keeps
  its own label. A column override's `DisplayName` replaces the entire heading, followed in precedence by an explicit
  cell label. Joins without a known lookup label keep the target label alone.
- A list, its Excel download, a subgrid, an `entityview` and the dialogs that look up rows or associate those of a
  subgrid show the joined columns of a view for rows that the visitor may not read, for the
  [joins that were recorded](dataverse-parity.md#joined-tables-of-lists-subgrids-and-entityview), and the
  finding `PERMISSION_VIEW_JOIN_UNCHECKED` names the joined table. The search uses columns of the listed table only, and
  a sort by a joined column sends no order. The dialog that associates rows searches and sorts in the same way, and it
  offers rows that are associated already, also those of a one-to-many subgrid that belong to the parent record
  (recorded 2026-12-24, two runs). For that dialog the click on **Add existing** is not recorded: its grid was asked with
  the configuration that the page holds. The dataset code component of a list shows these values too, filters by
  them and sorts by none of them ([code components](code-components.md#data-transport)). See
  [joined tables of lists](dataverse-parity.md#joined-tables-of-lists-subgrids-and-entityview).
- A calendar shows columns of the listed table only. When a calendar field of the list names a joined column, such as
  `a_case.x_name`, the feed answers `{"success": 0, "error": "There was a problem loading data for this calendar."}` and the
  iCalendar address the site's error page with status 500 (recorded 2026-12-24, two runs). The finding `CALENDAR_JOINED_COLUMN` names the column.
  The iCalendar file has a `LOCATION` line with the location of the event, markup included (recorded 2026-12-24, two runs).
- **CSV downloads.** `POST /_services/download-as-csv/<website id>` takes the body of the Excel
  download and answers a `sessionKey`; `GET` with `?key=` answers the file as `text/csv` with the name of the view, and
  without a key the site's error page with status 500 (recorded 2026-12-24, two runs, for a list). Every field is quoted and
  followed by a comma, the last one too. An empty value is left out with its place, as in the row `"F3",`, so later values of a row
  stand under the header of an earlier column. The finding `CSV_DOWNLOAD_COLUMNS_MOVED` names the view and says how many
  rows its latest download has this way; it is listed once for each view. Use the Excel download when columns can be empty. Every line ends with CR/LF, the last one too, and the CSV file of
  a subgrid has the same form (recorded 2026-12-24, two runs). Mirage writes a byte order mark (not recorded) and puts `'` before text
  that a spreadsheet would read as a formula. A hosted site was seen to write such a joined value without it (two runs):
  the `'` is a safeguard of Mirage.
- **A list without a download action** has no button and no download link, but both download services answer for the
  configuration that the page delivers, with the rows of the view and its joined values (recorded 2026-12-24, three
  runs). The action only shows the button, so protect the rows with table permissions. In one of these runs the hosted
  site answered the `GET` of two workbooks with 204 and no body, for an unknown cause; Mirage always gives the file.
- A list with its OData feed switched on has no feed: `/_odata`, `/_odata/$metadata` and `/_odata/<entity set>` answer 404 with
  the page "Page Not Found" (recorded 2026-12-24, two runs). For a site that still serves the feeds, set
  `observed.listODataFeeds: served`.
- A view cell with `disableSorting="1"` cannot sort: its grid header is not a sort link and the grid services ignore an
  order on it, as a live Contact form ActionCards subgrid showed. A site observed sorting such columns (three views
  in hosted basic-form subgrids did) sets `observed.gridDisableSorting: ignored`; those headers then sort through
  the grid service like any other column of the listed table. Not known: whether the site or the kind of view makes
  the difference. A view of a custom table with such a column, in a subgrid of a basic form, recorded on a site with the
  enhanced and on one with the standard data model, would show it.
- Native subgrid quick-find visibility follows the exported FormXml flag. Native PCF fields need explicit portal
  attribute enablement and a desktop binding. Standard dataset controls can use qualified list and subgrid view
  bindings. See [code components](code-components.md) for supported bindings and fallback.
- `/_portal/modal-form-template-path/<website-id>/` without a form answers 200 with an empty document, signed in, and
  signed out for an address without a query, as recorded. Signed out with a query is not recorded and answers 404. A page can open it in its own frame. The document provides the platform assets and
  `#content-container` for the host's controls, and no record. Its query cannot include `entityformid` or `entityform` in
  any case; an unknown form answers 404. A non-empty `pageid` still requires access to the exported page and uses the exact
  lowercase key. GET query values are validated before rendering the document
  ([refused page addresses](liquid-parity.md#refused-page-addresses)). It needs pages and data served locally.
  URLs that supply a form continue through the usual exported Basic Form lookup and permission checks.
  The website segment can be any text, for forms and for the empty document, as recorded; the route without a segment
  answers 404.
- Modal and quick-view documents hold the browser's `load` event with a pending image until jQuery's ready promise and
  one more macrotask (DOMContentLoaded without jQuery); a throwing ready callback does not block others. A marker script
  at the end of the body requests the image once every parser-blocking script before it has arrived and run, so
  delivery time does not count: the hold fails open 5 s after that request with `FRAME_READY_TIMEOUT`, and
  `FRAME_LOAD_ORDERING` records the release order. If `connect-src` blocks the ready notification, a same-origin image
  request releases the hold. A page whose inline script is blocked (a site
  `Content-Security-Policy` without `'unsafe-inline'` or the `'nonce'` placeholder, whose nonce the document's own
  scripts carry) is not held; after 60 s `FRAME_READY_TIMEOUT` with ordering
  `never-requested` reports it. Set
  `observed.modalLoadOrdering: immediate` to opt out. This stabilizes local timing only.
- Ordinary portal pages use the browser's own load timing by default. Over loopback, `load` may fire before jQuery 3
  runs ready callbacks. Set [`mirage.compat.jqueryReadyBeforeLoad: true`](../../docs/configuration.md#local-assets-and-compatibility)
  to hold the browser's single `load` event until queued ready callbacks have run. This lets a Basic Form load handler
  read DOM nodes synchronously appended by a web file's ready callback. Mirage checks for jQuery's asynchronous ready
  queue at `DOMContentLoaded`, including when the template omits `</body>`. Without that queue there is no blocker
  request. The same image and timeout limits apply as for frames. A Web API read started in a callback can still be in
  progress at `load`. This option leaves modal and quick-view ordering unchanged.
- A form subgrid on Document Locations renders the local document control
  ([SharePoint](sharepoint.md#adapter-a-dataverse-document-integration)).

### Legacy action type coverage

Every action type of the legacy portal's JSON configuration (Adxstudio `ActionSerializationBinder.cs`: the form actions
of `FormActionMetadata.cs` and the grid item and view actions of `GridMetadata.cs`, with the `LinkActionType` codes of
`IViewActionLink.cs`), and where Mirage handles it. Every row's test is a local model (`unproven` or `contract`) unless
it names a hosted capture.

| Legacy type (link code)                                                                                                                            | Where it applies                                     | Mirage handling                                                                                                  | Test                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `SubmitAction` (26)                                                                                                                                | form                                                 | `lib/platform.mjs` (button), `lib/form-service.mjs` (refused when not configured)                                | `test/native-form-actions.test.mjs` "native action requests re-resolve …" (`FormSubmitNotEnabled`)                          |
| `NextAction` (27), `PreviousAction` (28)                                                                                                           | multistep step; form with auto-generated steps       | `lib/platform.mjs` (step buttons), `lib/platform.mjs` (an action's label and class on auto-generated steps)      | `test/multistep-markup.test.mjs`, `test/auto-steps-http.test.mjs`, `test/form-step-actions.test.mjs`                        |
| `DeleteAction` (4)                                                                                                                                 | form, grid item                                      | `lib/platform.mjs` (form), `lib/native-services.mjs` (grid)                                                      | `test/list-bootstrap5-markup.test.mjs`, `test-browser/bootstrap5-list.test.mjs`                                             |
| `ActivateAction` (18), `DeactivateAction` (17)                                                                                                     | form, grid item                                      | `lib/native-form-actions.mjs`, `lib/platform.mjs`, `lib/native-services.mjs`                                     | `test/native-form-actions.test.mjs`                                                                                         |
| `WorkflowAction` (7)                                                                                                                               | form, grid item                                      | `lib/platform.mjs` (form), `lib/native-services.mjs` (execute-workflow); row link on Bootstrap 5 lists           | `test/basic-form-workflow.test.mjs`, `test/list-workflow-link.test.mjs` (observation)                                       |
| `CreateRelatedRecordAction` (29)                                                                                                                   | form, grid item                                      | `lib/platform.mjs`, `lib/native-services.mjs`                                                                    | `test-browser/form-create-related.test.mjs`                                                                                 |
| `CloseIncidentAction` (9), `ResolveCaseAction` (14), `ReopenCaseAction` (15), `CancelCaseAction` (16)                                              | form, grid item                                      | `lib/native-form-actions.mjs`, `lib/native-services.mjs`                                                         | `test/native-form-table-actions.test.mjs`, `test/grid-record-actions.test.mjs`                                              |
| `QualifyLeadAction` (10)                                                                                                                           | form, grid item                                      | `lib/native-form-actions.mjs` (`QualifyLead` message, `lib/dataverse-addon-d365.mjs`), `lib/native-services.mjs` | `test/native-form-message-actions.test.mjs`, `test/grid-sales-actions.test.mjs`, `test-browser/grid-sales-actions.test.mjs` |
| `ConvertQuoteToOrderAction` (11), `ConvertOrderToInvoiceAction` (12), `CalculateOpportunityAction` (13), `GenerateQuoteFromOpportunityAction` (23) | form, grid item                                      | `lib/native-form-actions.mjs`, `lib/native-services.mjs`                                                         | `test/native-form-message-actions.test.mjs`                                                                                 |
| `ActivateQuoteAction` (19), `ReopenOpportunityAction` (25)                                                                                         | form, grid item                                      | `lib/native-form-actions.mjs`, `lib/native-services.mjs`                                                         | `test/native-form-table-actions.test.mjs`, `test/grid-sales-actions.test.mjs`                                               |
| `SetOpportunityOnHoldAction` (20), `WinOpportunityAction` (21), `LoseOpportunityAction` (22)                                                       | form, grid item                                      | `lib/native-form-actions.mjs`, `lib/native-services.mjs`                                                         | `test/native-form-table-actions.test.mjs`                                                                                   |
| `UpdatePipelinePhaseAction` (24)                                                                                                                   | form only (the legacy grid draws no row link for 24) | `lib/native-form-actions.mjs`, `lib/platform.mjs` `pipelinePhaseDialog`                                          | `test/native-form-message-actions.test.mjs`, `test/native-form-table-actions.test.mjs`                                      |
| `DetailsAction` (1), `EditAction` (2)                                                                                                              | grid item                                            | `lib/native-services.mjs` (link types), `lib/platform.mjs` grid modals                                           | `test/list-bootstrap5-markup.test.mjs`, `test-browser/bootstrap5-list.test.mjs`                                             |
| `CreateAction` (3)                                                                                                                                 | grid view                                            | `lib/native-services.mjs` (view action links)                                                                    | `test/platform.test.mjs`, `test/list-bootstrap5-markup.test.mjs`                                                            |
| `AssociateAction` (5)                                                                                                                              | subgrid view                                         | `lib/native-services.mjs`                                                                                        | `test/form-dialogs-notes.test.mjs`, `test/portal-host-surfaces.test.mjs`                                                    |
| `DisassociateAction` (6)                                                                                                                           | subgrid item                                         | `lib/native-services.mjs`                                                                                        | `test/platform-services.test.mjs`                                                                                           |
| `DownloadAction` (8)                                                                                                                               | grid view                                            | `lib/native-services.mjs`                                                                                        | `test-browser/grid-download.test.mjs`                                                                                       |
| `SearchAction`                                                                                                                                     | grid view                                            | `lib/platform.mjs` (its tooltip, button label and placeholder replace the search box texts)                      | `test/grid-view-search.test.mjs`                                                                                            |
| `NotSupportedAction` and any other type                                                                                                            | —                                                    | `lib/platform.mjs` (`FORM_ACTION_UNSUPPORTED` diagnostic, no button)                                             | `test/native-form-actions.test.mjs` "native rendering keeps state action-only forms …"                                      |

## Notes and the activity timeline

- **Listed notes.** As on a hosted site, the notes service (`/_services/entity-notes`) lists only notes whose text
  starts with the `KnowledgeManagement/NotesFilter` prefix (default `*WEB*`). A note without the prefix is not listed,
  also for its author. A `*PRIVATE*` subject is listed only for the contact its subject names. Notes the visitor adds
  through the control (`*WEB*<text>`, subject "Note created on … by <name> [contact:<id>]") are listed with that name,
  the text without the prefix and Edit and Delete; another note shows its creator's name and no toolbar. The service
  reads every page of the record's notes, with only the columns it shows (no attachment bodies), up to 50,000 notes of
  one record (the rows are held to order and count them): a record with more answers 503 `NotesRowLimitExceeded` with a
  diagnostic (the activity timeline likewise, `TimelineRowLimitExceeded`). The portal Web API applies no notes filter:
  `$expand` of a record's notes and a single read return plain and `*PRIVATE*` notes alike. A note download
  (`/_entity/annotation/<id>`) names the file as `attachment;filename*=UTF-8''<name>`, and `inline` for an image. A
  space of the name is `%20`, and the note's type ends with `; charset=utf-8` (recorded 2026-12-24, two runs). A
  signed-in reader's download is cached with `private, max-age=3600` and carries the note's `Last-Modified`.
- **Rich text notes.** With the site setting `Timeline/RTEEnabled` set to `true`
  ([Learn](https://learn.microsoft.com/power-pages/configure/configure-notes#enable-rich-text-editor)), the add and
  edit note dialogs use the rich text editor that rich text columns use (native CKEditor, or the compatibility editor).
  The control is marked `data-rte-enabled="True"`. The notes service sanitizes the note HTML before it stores it, and
  again on every read, because another author, the model-driven app or an import can store any markup. Scripts, event
  handlers, styles, frames and `javascript:` links are removed. The notes client rebuilds the HTML it shows from an
  allowlist of elements, so it never renders markup straight from the service. A note whose HTML has no visible text
  and no image is empty (HTTP 417). Without the setting, notes are plain text. Mirage does not reproduce
  the platform's request-validation error for HTML posted while the setting is off.
- **Timeline.** A form's `notescontrol` whose `DefaultTabId` parameter is `ActivitiesTab` is the activity timeline
  ([Learn](https://learn.microsoft.com/power-pages/configure/view-all-activities-in-portal-timeline), "Default tab").
  It lists the record's activities instead of its notes and posts to `/_portal/<website-id>/EntityActivity/GetActivities`.
  The diagnostic `PORTAL_TIMELINE_ACTIVITIES` reports it. On a custom (publisher-prefixed) table,
  `PORTAL_TIMELINE_CUSTOM_TABLE_NOTES` warns that notes and activities cannot both be shown on one form for a custom
  table (Learn, configure-notes). Its Add control posts to `EntityActivity/AddPortalComment`. The visitor needs Create and Append on
  `adx_portalcomment` and AppendTo on the record, otherwise the control is hidden and the service answers 403. The
  service creates the comment (text in `description`, no subject, direction Incoming, regarding the record, owned by
  the record's owner) with the contact as Sender, the owner as To Recipient (not for a team) and the Owner and
  Regarding parties, then updates it to Completed / Received; both writes are portal calls of the contact. The messages
  and parties are as a hosted Customer Self-Service site records them; the permission checks follow the open-sourced
  portal code. A later read of the comment by a platform step is not simulated, and the timeline does not list activity
  attachments.
- **Files of a timeline comment.** The settings are in the form metadata of type Timeline (`timeline_settings`), on a basic
  form and on a multistep form step alike. The keys are `CreateEnabled`, `AddNoteButtonLabel`, `CreateDialog` (`Title`,
  `NoteFieldLabel`, `DisplayAttachFile`, `AttachFileLabel`, `PrimaryButtonText`, `CloseButtonText`), `AttachFileAccept`,
  `AttachFileAcceptExtensions`, `AttachFileRestrictAccept`, `AttachFileRestrictErrorMessage`, `AttachFileMaximumSize`
  (KB) and `AttachFileMaximumSizeErrorMessage`. Without this metadata, or with `CreateEnabled` false, there is no Add
  button. The page sends every chosen file unchecked and `AddPortalComment` decides. A file passes if its stated type or
  its extension is accepted, and becomes a note on the comment. The recorded answers (2026-12-24, two runs):

  | Files, in the order of the request                                     | Answer                                                            | Stored                                                   |
  | ---------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------- |
  | none, or all accepted                                                  | 201, empty body                                                   | the comment and its files                                |
  | one with neither type nor extension                                    | 400 `The uploaded file does not match the required MIME type(s).` | nothing                                                  |
  | the first one above the limit, alone or with others                    | 400 `The uploaded file size exceeds the maximum allowed size.`    | nothing                                                  |
  | a good one, then one above the limit, with or without another good one | 500 `We're sorry, but something went wrong. …`                    | the comment and the files before the one that is too big |

  The form's own messages replace the texts of both 400 answers. The dialog stays open with the text and the chosen files.
  **Two surprises:** settings under other names, such as `AcceptMimeTypes` or `MaximumFileSize`, have no effect and the
  timeline then refuses every file; the start names such a form with `FORM_TIMELINE_KEY_WITHOUT_EFFECT`. And a good file
  before one that is too big stores the comment although the answer is 500, so sending it again stores it twice. The finding
  `TIMELINE_COMMENT_PARTLY_STORED` says so: check the size of every file in the page before sending.

  The files need no permission on `annotation`. Without Create on `adx_portalcomment` there is no Add button and the request
  answers 400 `{"Message":null}`.

  The page sends its `attachmentSettings` with each comment. Changed settings answer the 500 of the table above and store
  nothing, also without a file. The usual local reason is a page that was opened before Mirage was restarted: load it again.
  The finding `TIMELINE_ATTACHMENT_SETTINGS_CHANGED` says so.

  **Do not rely on the file rules of the form alone.** A live site stores a comment whose `attachmentSettings` are missing or
  empty with 201 and checks no file (recorded 2026-12-24, two runs), so a visitor can skip the rules. Mirage refuses such a
  file with 403 on purpose, and the finding `TIMELINE_ATTACHMENT_SETTINGS_MISSING` says so. Check the files in a plug-in as
  well. A comment without a file needs no settings, here and on a live site.

  **The settings that the request sends decide, not the form of the page.** The settings of another basic form of the same
  table, or of another record, are taken with the file rules and the texts of their form, and the comment is stored on the
  record that the request names (recorded 2026-12-24, two runs each). So a visitor can choose the most generous settings of
  the site's forms for a table. Give these forms the same rules, or check the files in a plug-in. The finding
  `TIMELINE_ATTACHMENT_SETTINGS_OTHER_RECORD` warns when the record differs. The request does not name the form, so the
  settings of another form for the same record give no finding. A file with the settings of another table or site, or with
  those of another record from a multistep form, answers 403 (not recorded).

  **An open page keeps its file rules.** When the Timeline metadata of a basic form changes, a page that was opened before
  still uses the rules and texts it was written with, and it can still add after `CreateEnabled` became false (recorded
  2026-12-24, two runs). The visitor's rights are always those of now. The finding `TIMELINE_ATTACHMENT_SETTINGS_OLDER`
  says when older rules were used: load the page again to test the new ones. Mirage's own limits: after a restart the
  settings of an older page answer 500, as above; a step of a multistep form follows the changed metadata; and a form
  whose Timeline metadata was removed takes no file (403). These last two, and how long a live site takes older settings,
  are not recorded.

  **A timeline reads metadata of type Timeline only.** With metadata of type Notes alone there is no Add button and no
  dialog, as without any metadata (recorded in two runs on a basic form). The finding `PORTAL_TIMELINE_METADATA_MISSING`
  names such a form: add metadata of type Timeline with `CreateEnabled`.

  Not recorded: `AttachFileRestrictAccept` false, a file that is too big before one of a wrong type (400 with the
  message about the type here), Bootstrap 3, `attachmentSettings` of another table, site or visitor, a visitor who is
  not signed in, and a visitor without Append on the comment or Append to on the record (403 here).

- **Activities.** The timeline admits the activity tables named by the activitytypecode conditions of the **Portal
  Timeline View** (the activitypointer view `620cdb5e-d7c9-e511-80d1-00155d20b011`, or that name in the Solutions). The
  view's first order sets the order; the default is newest first by `createdon`. Each admitted table is read through
  the visitor's table permissions on that table, for activities regarding the record only, so a table without Read
  adds no rows. When the view is not in the configured Solutions, every activity table is admitted and
  `PORTAL_TIMELINE_VIEW_ABSENT` says so. When the view has other conditions, `PORTAL_TIMELINE_VIEW_FILTER_PARTIAL`
  names them, because they are not applied. Descriptions are sanitized and shown without inline images, as Learn
  states. Plain-text descriptions keep their line breaks. The page size is 10 by default and at most 25.
- **CustomerSupport/DisplayAllUserActivitiesOnTimeline.** Unless this setting is `true`, a case (`incident`) timeline
  shows only portal comments (`adx_portalcomment`), and `PORTAL_TIMELINE_PORTAL_COMMENTS_ONLY` says so. Other tables
  are not restricted.
- The shape of the activity list service, the page size limits and the portal-comment rule come from the open-sourced
  portal code (xRM Portals Community Edition: `EntityActivityController`, `ActivityDataAdapter`,
  `ViewDataAdapter`, `FormXmlCellMetadata`). No live capture confirms them, and the activity card markup and its pager are local. The
  `DefaultTabId` rule was recorded on 2026-12-24 (two runs): a `notescontrol` without it is the notes control, which
  ignores the Timeline metadata.

## Liquid form tags

`entityform` and `webform` tags follow the page template: a web-template page renders its first tag and reports each
later one; a Rewrite page renders no tag from its copy and keeps its attached basic or multistep form.

## Multistep forms

- Imports keep the exported Start Step, every owned step and explicit next and condition-failure references. A
  reference to another form's step keeps that record with an informational ownership diagnostic. Condition and
  redirect steps keep their raw settings, localized values, scripts and references. Missing or inactive referenced
  records stay explicit dependencies; a missing start step never selects an unrelated layout.
- A Condition start step is reported unsupported, as
  [documented](https://learn.microsoft.com/en-us/power-pages/configure/multistep-form-properties). During submission a
  missing next step cannot become success and a repeated condition chain cannot become a load step. Direct references
  are checked before writes; branch checks use the saved row inside the provider's write unit, before session and
  history updates, so a failed check rolls back (a provider without transactions may already have committed).
- The progress indicator and the Previous button follow the path that leads to the rendered step, the step a condition
  leads to otherwise included. A `stepid` that names a Condition step renders the first step, as an unknown one does
  (`ADVANCEDFORM_STEP_UNRESOLVED`).
- An Edit step with a Query String source reads the record its own parameter names. Loaded directly, the start step
  without that parameter, or with one that names no row, answers a 302 to the same page with
  `msg=source-invalid&stepid=<step>` and then shows only the record-not-found message, whatever the page's `id` names
  (`ADVANCEDFORM_SOURCE_INVALID`). A step reached through the session whose own parameter is absent binds the page's
  `id` and renders an empty editable form when no row of its table has that id.
- **Which row a step shows and saves.** Recorded on a standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two
  runs each, for forms of two and three steps whose first step inserts a row:
  - Next answers a 302 to the same page with `stepid` and `sessionid`, and the last submit one with `msg=success`. They
    keep what the address already had and never add the row's ID, also when the first step is set to append it
    (`adx_redirecturlappendentityidquerystring`).
  - "Query String" edits the row whose ID is in the address of that step. Without an ID it edits the row of the **first**
    step, at every position: not the row that the step before it showed. The letter case of the parameter name does not
    matter.
  - "Result From Previous Step" edits the row that its source step saved, whatever the address says.
  - A second insert step on the table of the first step shows and updates the first step's row. On another table it makes
    a row of its own. A first insert step ignores an ID in the address.
  - When the first step's row is in another table than the "Query String" step, the step shows that row and can be
    edited, but its submit answers 500 with the error page and saves nothing. This also happens when a step between them
    made a row in the step's own table. `FORM_STEP_ROW_OF_ANOTHER_TABLE` explains the page: put the ID in the address,
    or use "Result From Previous Step".
  - An ID that names no row of the step's table gives an empty form control: no fields, no buttons and no message. The
    first step has saved its row by then. On a table that the visitor has no permission for, the step shows the
    permission message with the Previous button. For a visitor with Manage Content Snippets the wrapper of the default
    message has the attributes that `{% editable %}` gives a missing snippet (`data-default`, `data-encoded`,
    `data-languageContext`, `data-liquid`).
  - Previous opens the first step with its row, and Next updates that row. An ID that was added at the second step stays in
    the address and is used there again.
  - A read-only last step shows the row with the Previous button only.
  - Not recorded, so Mirage follows the rule above or keeps what it did: Previous from a third step, a step after a
    read-only step, a second insert step without Edit Existing Record Permitted or after a first edit step (it inserts),
    a "Result From Previous Step" step without a source step, a read-only step whose ID names no row, and what the append
    setting does on the last step or with a redirect address.
- The forward path rejects an already visited load step. Previous opens an earlier step and allows a new forward path
  from it. Each condition can read its named earlier step, query record, current contact, or associated contact
  record. The preceding step provides the default record.
- Committed progress is stored alongside local records and survives a restart with the same state file. Signed-in
  contacts resume after signing back in. Anonymous visitors need their browser-session cookie on the same listener
  port. A signed-in contact's session backed by its `adx_webformsession` row is kept until an explicit data reset, as
  the hosted site keeps the rows; anonymous sessions, also those with a row, and sessions without a row are bounded to
  1,000, oldest first. A stale concurrent save must reload before it can continue.
- A signed-in contact's session is also an `adx_webformsession` row, as on the hosted site. The first saved step
  creates the row after the step's record and moves it to the next step in the same request (Create, then Update);
  each later step updates it after its record, and completion deactivates it (`statecode` 1) with the SetState
  message's own Update, which has no PreValidation stage. The row carries the contact, the user identity name (the
  portal user's `userName`), the visitor's address, `adx_currentstepindex`, the `adx_stephistory` JSON and the
  primary record; in the enhanced data model it also names the form and current step components.
- An anonymous visitor's session is a row too, as a hosted private site recorded it: from its first
  saved step it carries a GUID in `adx_anonymousidentification`, the visitor's address, the step index, the step
  history and the record, with no contact and no user identity name, and completion deactivates it. The GUID is
  derived one way from the browser's visitor cookie, which its first page load received, so creating the session sets
  no cookie and the row never holds the cookie's value. The same browser resumes; another browser starts at the first
  step and creates no row until it saves one. A request without the visitor cookie, whose save starts a new visitor,
  gets a bounded session and no row, so cookieless clients cannot grow the table.
- Conditions compare Int64 and Decimal values and literals with exact arithmetic. Unquoted multiword values
  (`new_name = Jane Doe`, as in the
  [conditional step documentation](https://learn.microsoft.com/en-us/power-pages/configure/add-conditional-step)) run to
  the next logical operator or group boundary. Missing values, unbalanced groups, bad quotes and adjoining quoted and
  unquoted values are explicit unsupported-expression errors.
- Auto-generated steps render one tab per page: Next and Previous post back, the tab index and earlier values travel in
  `__VIEWSTATE`, and the last tab's Insert saves everything. A step with `adx_referenceentityshowreadonlyform` renders
  the referenced record's read-only form (`ReadOnlyFormView_<table>`) first. A control the platform cannot render (an
  inline web resource, a quick view on a postback step, a control whose ID the read-only form already rendered) stops
  the form at its cell with the platform's error alert. This undocumented behaviour is a local model; no replay case
  records it.

## Modern lists and the client API

A list include with `isModern: 'true'` renders what a hosted page holds, `pages-native-container` with a
`pages-grid` naming the list (`list-id`), and the grid makes the hosted grid's calls: `GET
/_services/portal/GetListViewConfiguration/<list>` (`filterenabled`, `getDataUrl`, `getAiInsightsUrl`, `layouts`,
`defaultViewId`, `modalFormTemplateUrl`; the layouts without their FetchXML, layout XML and view name, indented with
CRLF), then the `entity-grid-data` pages with `odataFilterQuery` and `nlSearchFilter`, loading the next page (the
list's page size) as it scrolls, as on a hosted site. The hosted page draws the grid with Microsoft's
data_grid control from `content.powerapps.com/resource/powerappsportal/controls/data_grid/<build>/` (its
`locales/en-US/GridTranslation.json` among the page's requests), which Mirage does not serve: a local adapter
(`data-mirage-component="modern-list"`) draws the grid inside the container; it posts only to a `/_services/` route
of the portal and opens forms only from the portal's modal form route, refusing other URLs in the configuration. The
configuration route answers for every list whose table the visitor may read, whether or not a page includes it as a
modern list. A visitor or signed-in contact who may not read the table gets 500 with `{"message":"You don\u0027t have the
appropriate permissions."}`, which the grid shows as access denied. An unknown id, or words in its place, answers 404 with
`{"message":"The requested record was not found."}`. The id of a basic form answers the configuration with empty
`layouts` and no default view, under the same permission check (recorded 2026-12-24, two runs). Views and view selector,
search,
filters, sorting and the details, edit, create, delete and download actions come from the classic grid engine; a URL
target opens its page and a basic form opens in a dialog over the modal form route. The import diagnostic
`MODERN_LIST_LOCAL_MARKUP` names these includes. Other configured actions
(associate, disassociate, activate, deactivate, create related record) are absent and report
`MODERN_LIST_FEATURES_UNSERVED` with the blocking row `portal:modern-list/<list>`. A map list renders the modern grid
of its view, as hosted, and so does a calendar or dataset code component list: the page shows no calendar and mounts no
code component.

Delete in a modern list (recorded 2026-12-24 for a signed-in contact, two runs):

- Every row that the contact may read offers the action, also one that the contact may not delete. Nothing marks it.
- Delete **sends at once, without a confirmation**: `POST /_services/entity-grid-delete/<website>` with
  `{"EntityReference":{"Id":"<id>","LogicalName":"<table>"}}`. The page shows `Deleting record ...` while it waits.
- Without the right the answer is 403, the row stays, and the page shows `Record deletion failed`
  (`ms-MessageBar--error`), not the message of the server.
- With the right the answer is 204. The page shows `Record deleted successfully` (`ms-MessageBar--success`) and asks for
  the data again.
- Not recorded, and answered by Mirage in its own way: the page of a visitor who is not signed in, another failure than
  the 403 (the same bar), the place of the bar (above the table) and how long it stays (until the next Delete). The site
  opens the actions from an `Action Menu` button of the row; the local list draws one button for each action.

A workflow action in a modern list (recorded 2026-12-24 for a signed-in contact with a real-time workflow in
`WorkflowId`, two runs each):

- It sends the request of a classic list's link at once: 204, `Workflow Initiated Successfully`
  (`ms-MessageBar--success`), and the list asks for the data again. **Read alone in Global scope is enough**, so offer only
  a workflow that every reader of the table may start.
- A row that the `FilterCriteria` does not find has the action disabled. An action that names its workflow only in
  `Workflow` draws nothing (`LIST_WORKFLOW_ID_MISSING`).
- `ShowModal` 1 with a `Confirmation` and all three dialog texts opens a dialog titled **Workflow** with **Confirm** and
  **Cancel**. The visitor reads the tags of the `Confirmation`; the own title and button texts are not shown.
- Not recorded, so the action is absent and `MODERN_LIST_FEATURES_UNSERVED` names it: other combinations of `ShowModal` and
  texts, a `WorkflowDialog` of the list, and Bootstrap 3. The page after a refused request is not recorded either: the
  list shows its error view.

Every page runs the local [`$pages` client API](https://learn.microsoft.com/en-us/power-pages/configure/client-api)
(`mirage/lib/pages-client-api.js`), loaded right after the page runtime script: inline on pages that load the
platform bundles, otherwise from `/__sim-static/pages-client-api.js`.

| Member                                                     | Behaviour                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Microsoft.PowerPages.onPagesClientApiReady(callback)`     | Calls back, and resolves with `$pages`, once the document is parsed. The deprecated `Microsoft.Dynamic365.Portal.onPagesClientApiReady` warns once. `isClientApiEnabled` is `"True"`                                                                                        |
| `currentPage.lists`                                        | `getAll`, `getListById`; per list `id`, `isModern`, `rows`, `columns`, `getColumn`, `getVisible`, `setVisible`, `getHtmlElement`, `on`/`off` with `loaded`, `rowclick` and `cellclick`. A classic list answers empty rows and columns and ignores `on`/`off`, as documented |
| `currentPage.forms`                                        | `getAll`, `getFormById`, `getFormByName` over rendered basic and multistep forms; see below                                                                                                                                                                                 |
| `ajax.request`, `webAPI`, `user.signIn`, `user.signOut`    | Work; `webAPI` record methods use `/_api` with the platform library's headers (`Accept`, the OData version headers, the token only on writes) and reject with the answer's `error` object, as recorded                                                                      |
| `webAPI.uploadFileToColumn(set, id, column, file)`         | PUTs the whole file in one request with the `x-ms-file-name` header (no 4 MB chunks); a name outside printable ASCII goes in the query parameter                                                                                                                            |
| `webAPI.downloadFileFromColumn(set, id, column, { size })` | Combines 4 MiB ranges into a Blob typed from the `mimetype` header. `size` is `full` (default) or `thumbnail` for images. A replaced file fails the download. Errors are the answer's `error` object, or an `AjaxError` when the answer has none                            |
| `languages.getAll()`, `languages.setActive(code)`          | The site's published languages (else the page language). `setActive` loads the page under `/<code>` like the language picker; an unknown code throws `TypeError` without navigating                                                                                         |

`getAll` lists every basic form wrapper (`EntityFormControl_…`), then every multistep form wrapper
(`WebFormControl_…`) that holds one form view, as the platform's client API does. A wrapper that shows only a message
(record not found, a success message that hides the form) is a form without controls or name; modal and quick view
documents have no such wrapper and list no form.

Forms: `id` is the part of the wrapper element ID after `EntityFormControl_` or `WebFormControl_` (the form's ID
without hyphens, as a live portal answers; `getFormById` takes this value, not the element ID) and `name` the form
name; `controls`,
`tabs` (with `sections`, `getName`, `getVisible`, `setVisible`), sections (`controls`, `getName`, `getVisible`,
`setVisible`), `isMultiStep`, `getVisible`, `setVisible`, `getHtmlElement` and `getControlByLogicalName`. A multistep
form adds `nextButton`/`previousButton` (jQuery, empty when absent), `hasNextStep` and `hasPreviousStep` (the Next, or
the last step's Submit, and Previous button is present and visible, as on the platform), `goToNextStep` and
`goToPreviousStep` (click that button, or throw "No next step available in the multi-step form." or "No previous step
available in the multi-step form."). Forms and controls have no events.

Controls have `getName`, `getLogicalName`, `getType`, `getValue`, `setValue`, `getVisible`, `setVisible`, `getDisabled`,
`setDisabled`, `getRequired`, `setRequired`, `addValidator`, `removeValidator` and `clearValidators`, plus the members
of their type: String, Memo, Integer, Decimal, Double, Money, Email, URL, TickerSymbol, DateTime, Boolean (value is the
option label), MultipleChoice, Picklist (`subType`), MultiSelectPicklist, Lookup (`isDropdown`, or `isModal` with
`clearValue`), File and Image (`maxFileSizeInByte`, `removeFile`), Status and StatusReason (read-only), FormattedInteger
and AddressComposite.

- `setRequired` and `addValidator` validators run on submit and report in the validation summary; a server-required
  column stays required. A read-only control refuses `setValue`.
- A full-name control reads and writes `{ firstName, middleName, lastName }` and throws when the form has none of its
  boxes. Rich text reads and writes the editor HTML; its `getType()` is `undefined`.
- A form field hosted by a code component is a generic control, as on Power Pages: `getValue` and `setValue` throw
  `Method not implemented.`, `getType` returns `undefined`, `getVisible` returns true, `getDisabled` returns false and
  `setDisabled` changes nothing. Opaque control markup without a known field type reports `PagesClientApiUnsupported`
  for `getValue` and `setValue`.
- `$pages.agent.SendActivity(schema, activity, onResponse, onError)` makes the requests a hosted site makes. It reads
  `GET /_services/agent/BotConfiguration`, which lists the agents whose Bot Consumer grants one of the visitor's web
  roles; when it lists none named `schema`, the error callback receives "Invalid bot schema name or access denied.
  Please check the bot schema name and try again". For a listed agent it posts `/_services/auth/portalusertoken`
  (200 `application/jwt`, [its claims](sim-administration.md#implicit-grant-tokens)) and requests the agent's Direct Line token at
  `/powervirtualagents/botsbyschema/<schema>/directline/token`. A missing or failed token gives "Something went wrong
  while creating direct line connection: Please try again". `POST /_api/agents/<schema>/activities` answers 400
  `9004010A`, as on a hosted site.
- Mirage holds no Copilot Studio agent: the agent's environment, tenant and template live in Copilot Studio, not in
  the export, so `BotConfiguration` answers `[]`. A simulator endpoint mock or a trusted pack endpoint stands in for
  the agent. It answers `/_services/agent/BotConfiguration` with the configuration (each entry has `botSchemaName`),
  the token path with `{ token, conversationId }`, and `POST /v3/directline/conversations/<conversationId>/activities`
  with the reply activity or an array of them. The client sends every request to the page's own origin, with the
  verification token, and passes each reply to the response callback. The hosted site gets its token from the
  environment's `environment.api.powerplatform.com` host and talks to Direct Line; Mirage never contacts either.
