# Lense interaction review

The starting point is 8e45aff72 on 1.0.0. The scope is the in-page Lense experience.
Power Pages and model-driven apps each run against an online target and a local Mirage.
Online checks use the real overlay on invented loopback origins, including both local files and deployed responses.
No production environment, user data or deployment is involved. Setup and simulator administration are checked at
the handoff from Lense. Their separate applications and the CLI are outside this review.

## Scoring

Every row is a task. Score each criterion independently. Shared controls inherit their tested host behaviour.
A task has to reach 9 in every column. A high score elsewhere cannot compensate for a failure.
These are engineering review judgements based on the fixtures and tests below. They cannot establish native service
parity, accessibility certification, usability with every assistive technology or production response times.

| Area           | First criterion                                                                                                           | Second criterion                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Usability      | Findability. The entry point and available choices are identifiable.                                                      | Efficiency. The normal path avoids redundant steps and keeps useful state.                     |
| Comprehension  | Clarity. Labels describe the task and the actual source, mode or result.                                                  | Keyboard and focus. Reach, operate and leave the control with predictable focus.               |
| Accessibility  | Semantics and feedback. Names, state and pending or completed results are available to assistive technology.              | Legibility. Text, indicators and focus stay distinguishable in both themes.                    |
| Layout         | Reflow. The task stays reachable in narrow and short windows, including long values.                                      | Controls. Group related inputs, preserve usable targets and keep actions clear of content.     |
| Reliability    | Recovery. Prevent accidental changes, distinguish errors and empty results, allow cancellation or retry where applicable. | Consistency. Use shared patterns and avoid repeated controls, labels or results.               |
| Implementation | Responsiveness. Avoid wasted rendering and repeated requests, surface work in progress.                                   | Isolation. Preserve the host page, session and origin boundaries, including keyboard handling. |

Scores 1 to 3 mean blocked or unsafe, 4 to 6 mean substantial loss of information or control, 7 to 8 mean
repeatable friction, 9 means the checks passed with no material gap found, and 10 requires additional stress
evidence for that particular criterion.

## Results

Each round covers 57 tasks and 684 individual grades. Shared tasks have one grade per criterion across their applicable modes. The lowest observed result determines the grade. The three numbers in each cell show the baseline, first fixes and final retest in that order.

| Round        | Minimum | Grades below 9 | Tasks below 9 |
| ------------ | ------- | -------------- | ------------- |
| Baseline     | 4       | 436            | 57            |
| First fixes  | 4       | 147            | 44            |
| Final retest | 9       | 0              | 0             |

Test names below refer to the corresponding .test.mjs files in test-browser or test. The local timings are illustrative samples.

## Shared panel

| Task                                     | Applies to             | Find  | Steps | Clarity | Keys  | Feedback | Read  | Reflow | Controls | Recovery | Consistency | Speed  | Isolation | Evidence |
| ---------------------------------------- | ---------------------- | ----- | ----- | ------- | ----- | -------- | ----- | ------ | -------- | -------- | ----------- | ------ | --------- | -------- |
| Launcher, mode and safety badges         | all                    | 9/9/9 | 8/9/9 | 9/9/9   | 8/8/9 | 8/8/9    | 7/9/9 | 7/9/9  | 8/9/9    | 9/9/9    | 9/9/9       | 7/9/9  | 9/9/9     | P1       |
| Panel placement, size, collapse and hide | all                    | 8/8/9 | 8/8/9 | 9/9/9   | 7/7/9 | 8/8/9    | 7/9/9 | 4/9/9  | 6/9/9    | 8/9/9    | 9/9/9       | 7/9/9  | 6/9/9     | P1       |
| Source mode and live reload              | online + local overlay | 9/9/9 | 9/9/9 | 9/9/9   | 8/9/9 | 7/9/9    | 7/9/9 | 7/9/9  | 8/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | P2       |
| Targets and live-data confirmation       | configured             | 9/9/9 | 9/9/9 | 8/8/9   | 9/9/9 | 9/9/9    | 7/9/9 | 6/8/9  | 7/7/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/10    | P2       |
| Setup and admin links                    | when available         | 9/9/9 | 9/9/9 | 9/9/9   | 8/9/9 | 9/9/9    | 7/9/9 | 7/9/9  | 8/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | P2       |
| Tab switching and restoration            | all                    | 7/9/9 | 7/9/9 | 8/9/9   | 5/9/9 | 6/9/9    | 7/9/9 | 5/9/9  | 8/9/9    | 6/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | P3       |
| Search, clear and group disclosure       | all                    | 8/9/9 | 6/9/9 | 6/9/9   | 7/9/9 | 6/8/9    | 7/9/9 | 7/8/9  | 6/8/9    | 6/9/9    | 8/9/9       | 7/9/10 | 6/9/9     | P3       |
| Page sources, overrides and pause        | all                    | 6/9/9 | 8/9/9 | 5/9/9   | 8/9/9 | 8/9/9    | 7/9/9 | 4/9/9  | 4/9/9    | 9/9/9    | 9/9/9       | 7/9/10 | 9/9/9     | P4       |
| Scope and changed-file filters           | when available         | 9/9/9 | 8/9/9 | 8/9/9   | 8/9/9 | 8/9/9    | 7/9/9 | 6/9/9  | 7/9/9    | 7/9/9    | 9/9/9       | 8/9/9  | 9/9/9     | P4       |
| Git baseline and served versions         | when available         | 8/9/9 | 9/9/9 | 9/9/9   | 8/9/9 | 8/9/9    | 7/7/9 | 6/9/9  | 7/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | P4       |
| Page requests and loader selection       | Power Pages            | 8/9/9 | 8/9/9 | 8/9/9   | 8/9/9 | 8/8/9    | 7/9/9 | 6/9/9  | 7/9/9    | 9/9/9    | 9/9/9       | 8/9/9  | 9/9/9     | P4       |
| Compare, navigate lines and return       | when comparable        | 8/8/9 | 6/6/9 | 6/6/9   | 4/4/9 | 5/5/9    | 7/9/9 | 6/8/9  | 6/6/9    | 7/7/9    | 8/8/9       | 8/8/9  | 9/9/9     | P5       |
| Open editor and copy paths               | all                    | 8/9/9 | 9/9/9 | 8/9/9   | 8/9/9 | 8/9/9    | 7/9/9 | 5/9/9  | 5/9/9    | 9/9/9    | 9/9/9       | 8/9/9  | 9/9/9     | P5       |
| Inspect sections, locate, refresh, fold  | all                    | 8/9/9 | 7/9/9 | 8/9/9   | 7/9/9 | 7/8/9    | 7/9/9 | 6/8/9  | 6/8/9    | 8/9/9    | 9/9/9       | 8/9/9  | 9/9/9     | P6       |
| Identification coverage and samples      | when available         | 9/9/9 | 8/9/9 | 9/9/9   | 8/9/9 | 8/9/9    | 7/9/9 | 7/9/9  | 8/9/9    | 9/9/9    | 9/9/9       | 8/9/9  | 9/9/9     | P6       |
| Issues, local filter and clear           | all                    | 8/9/9 | 7/9/9 | 8/9/9   | 7/9/9 | 8/8/9    | 7/9/9 | 5/8/9  | 5/8/9    | 8/9/9    | 9/9/9       | 8/9/9  | 9/9/9     | P7       |
| Session activity and clear               | all                    | 9/9/9 | 7/9/9 | 5/9/9   | 8/9/9 | 8/8/9    | 7/9/9 | 7/9/9  | 8/9/9    | 5/9/9    | 9/9/9       | 8/9/9  | 9/9/9     | P7       |
| Explore, rank, navigate and retry        | all                    | 8/9/9 | 6/9/9 | 8/9/9   | 8/9/9 | 8/8/9    | 7/9/9 | 7/9/9  | 8/9/9    | 8/9/9    | 6/9/9       | 7/9/9  | 9/9/9     | P7       |

- P1. A 667 × 320 window left just 12 px for results. Short windows now scroll as one panel. The first pass
  fixed overlap. The retest added keyboard placement and checked drag, resize, hide, scroll and pill collision
  handling in panel-chrome and panel-placement.
- P2. The first 320 px pass stranded Go below its selector. The final layout groups them and names the app or
  portal. Panel-chrome, panel-targets and model-driven-targets exercise mode availability, real-data confirmation,
  cancellation, rejected choices and retired sessions. The setup and admin links keep their original destinations.
- P3. A restored local-only tab could leave no active tab. A hidden panel captured slash. Search leaked into
  other tabs and prevented folding. The first pass separated tab state and temporary folds. The final pass
  announced counts, added a visible clear control and tested focus and keyboard recovery in panel-chrome.
- P4. A busy row gave its filename zero width. Rows now wrap status and controls. A missing baseline no longer
  leaves an invisible Edited filter active. A later contrast check caught amber text on white. Panel-chrome,
  panel-page-requests and model-driven-panel-parity cover counts, filters, loaders, baseline and comparisons.
  In one Edge run across the four configurations with 1,000 invented files, initial synchronous rendering including
  layout fell from 84–89 ms to 11–15 ms and highlighting all matches from 59–67 ms to 5–7 ms. Groups draw 80
  rows initially. The test finds file 999 before expansion and checks all 1,000 after Show all.
- P5. Comparisons had clickable lines without keyboard actions. The retest verifies Enter opens the local line,
  removed lines stay inert, and Escape returns to the invoking row. Panel-chrome, inspection-source-open and
  panel-loading-feedback cover editor results, copy feedback, unavailable comparisons and pending requests.
- P6. Panel-live-inspect, panel-mirage and xray-audit exercise sections, forms, fields, components, data access,
  sample identification, refresh and selection. The fold command now targets the displayed section. A repeated
  owner name appears once while expanded, with the accessible summary preserved.
- P7. Issues lost its clear control at 320 px and Activity mislabeled filtered results as an empty history.
  The revised controls wrap and report filter state. Explore keeps one navigation action for pages and separate
  open and visit actions for files. Panel-chrome and panel-loading-feedback cover empty, loading and retry states.

## Power Pages Mirage

| Task                                      | Applies to         | Find  | Steps | Clarity | Keys  | Feedback | Read  | Reflow | Controls | Recovery | Consistency | Speed  | Isolation | Evidence |
| ----------------------------------------- | ------------------ | ----- | ----- | ------- | ----- | -------- | ----- | ------ | -------- | -------- | ----------- | ------ | --------- | -------- |
| Runtime, revision, reload and confinement | Power Pages Mirage | 9/9/9 | 9/9/9 | 8/8/9   | 8/9/9 | 8/8/9    | 7/9/9 | 7/8/9  | 8/9/9    | 6/6/9    | 8/9/9       | 9/9/9  | 9/9/9     | M P      |
| Diagnostics and requests for this page    | Power Pages Mirage | 9/9/9 | 7/9/9 | 9/9/9   | 7/9/9 | 8/8/9    | 7/9/9 | 7/9/9  | 8/9/9    | 8/8/9    | 6/9/9       | 9/9/9  | 9/9/9     | M P      |
| Access, portal settings and admin links   | Power Pages Mirage | 9/9/9 | 7/9/9 | 9/9/9   | 7/9/9 | 8/8/9    | 7/9/9 | 7/9/9  | 8/9/9    | 8/8/9    | 6/9/9       | 9/9/9  | 9/9/9     | M        |
| Local address and copy                    | Power Pages Mirage | 9/9/9 | 9/9/9 | 9/9/9   | 9/9/9 | 9/9/9    | 7/9/9 | 8/9/9  | 8/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | M        |
| Table records and current record link     | Power Pages Mirage | 8/8/9 | 7/9/9 | 8/8/9   | 7/9/9 | 8/8/9    | 7/9/9 | 7/9/9  | 8/9/9    | 6/6/9    | 6/9/9       | 6/6/9  | 9/9/9     | M L      |
| Session identity, sign-in and sign-out    | Power Pages Mirage | 9/9/9 | 9/9/9 | 9/9/9   | 8/9/9 | 9/9/9    | 7/9/9 | 6/6/9  | 8/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/10    | P M T    |
| Persona search, filters and reset         | Power Pages Mirage | 9/9/9 | 7/9/9 | 8/9/9   | 6/8/9 | 7/9/9    | 7/9/9 | 5/5/9  | 8/9/9    | 8/9/9    | 8/9/9       | 6/9/10 | 9/9/9     | M C A T  |
| Favorites, recent and default personas    | Power Pages Mirage | 9/9/9 | 7/8/9 | 8/8/9   | 7/9/9 | 8/9/9    | 7/9/9 | 7/8/9  | 8/9/9    | 8/9/9    | 5/8/10      | 8/9/9  | 9/9/9     | M C      |
| Group selection and catalogue paging      | Power Pages Mirage | 6/9/9 | 5/9/9 | 5/8/9   | 6/9/9 | 6/8/9    | 7/9/9 | 7/8/9  | 5/9/9    | 8/9/9    | 5/8/10      | 8/9/9  | 9/9/9     | C A      |
| Publishing preview                        | Power Pages Mirage | 6/6/9 | 6/6/9 | 7/7/9   | 6/6/9 | 9/9/9    | 7/9/9 | 8/9/9  | 7/7/9    | 8/8/9    | 9/9/9       | 9/9/9  | 9/9/9     | V C      |
| Permission enforcement                    | Power Pages Mirage | 6/6/9 | 6/6/9 | 6/6/9   | 6/6/9 | 8/8/9    | 7/9/9 | 8/9/9  | 7/7/9    | 7/7/9    | 9/9/9       | 9/9/9  | 9/9/9     | P C T    |
| Scenario selection and isolated setups    | Power Pages Mirage | 6/6/9 | 6/6/9 | 8/9/9   | 6/8/9 | 7/9/9    | 7/9/9 | 6/8/9  | 7/7/9    | 6/7/9    | 9/9/9       | 9/9/9  | 9/9/10    | P C T    |
| Preset selection, replacement and cancel  | Power Pages Mirage | 6/6/9 | 5/6/9 | 7/9/9   | 6/8/9 | 7/9/9    | 7/9/9 | 5/8/9  | 7/7/9    | 5/5/10   | 9/9/9       | 9/9/9  | 9/9/9     | T A      |

M panel-mirage-tab.test.mjs covers links, failed runtime detail reads and retry, focus, native input retention, facets, favorites, session markers and copy control presence. The address row uses the shared copy handler. P panel-mirage.test.mjs and panel-mirage-enhanced.test.mjs exercise actual local portal sessions, local provider callbacks, permissions, scenario changes and admin navigation. V panel-publishing-preview.test.mjs exercises authorized and unavailable preview with page status and cookie checks. L panel-text-lint.test.mjs checks record identity hints and icon consistency. C panel-persona-catalog.test.mjs traverses all ten pages, checks 500 distinct contacts including promoted shortcuts, tests the settings jump and runs a catalogue scenario. T panel-tweaks-refresh.test.mjs covers 320 × 568 long labels, Escape, cancellation focus, runtime refresh during confirmation, removed options and changed-preset protection. A audit-panel.test.mjs exercises paging and keyboard focus over 112 active personas.

A 320 × 568 dark Edge sample used 27 synthetic search inputs over 500 invented personas, including a forced body layout after each input. Median synchronous input work went from 2.7 ms at 8e45aff72 to 0.8 ms after the fixes in one local run. Production latency can vary. The same native editor survived all 27 edits after the fix. At 1400 × 1000 a light-mode screenshot confirmed readable scenario text, sign-out, role, permission state and safe Cancel placement.

An additional mixed-membership regression verifies that choosing a subgroup returns its 15 members, including those beyond the initial page.

## Model-driven Actions

The registry has 42 operations. The 39 visible actions share controls, with three reversals available through Reset. The review scores each interaction pattern.

| Task                                                                     | Applies to              | Find  | Steps | Clarity | Keys  | Feedback | Read  | Reflow | Controls | Recovery | Consistency | Speed  | Isolation | Evidence |
| ------------------------------------------------------------------------ | ----------------------- | ----- | ----- | ------- | ----- | -------- | ----- | ------ | -------- | -------- | ----------- | ------ | --------- | -------- |
| Find an action and understand why it is unavailable                      | Both model-driven modes | 7/9/9 | 7/9/9 | 6/9/9   | 8/8/9 | 7/9/9    | 7/9/9 | 5/9/9  | 8/9/9    | 7/9/9    | 7/7/9       | 9/9/9  | 9/9/9     | A1       |
| Fold groups and change Favorites, Recent and Hidden                      | Both model-driven modes | 8/9/9 | 9/9/9 | 7/9/9   | 8/8/9 | 7/9/9    | 8/9/9 | 8/9/9  | 9/9/9    | 7/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | A1       |
| Run Inspect reads for records, fields, processes and environment         | Both model-driven modes | 9/9/9 | 9/9/9 | 8/9/9   | 7/7/9 | 9/9/9    | 8/9/9 | 7/9/9  | 9/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | A1, A2   |
| Open records and tools, validate table names and record IDs              | Both model-driven modes | 9/9/9 | 8/8/9 | 7/8/9   | 7/7/9 | 7/7/9    | 8/9/9 | 7/9/9  | 7/7/9    | 8/8/9    | 9/9/9       | 9/9/9  | 9/9/9     | A1, A2   |
| Run workflows, restore page changes and reset diagnostics                | Both model-driven modes | 8/9/9 | 9/9/9 | 7/9/9   | 7/7/9 | 8/9/9    | 8/9/9 | 7/9/9  | 9/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | A2       |
| Wait for a result, change filters or stop waiting                        | Both model-driven modes | 5/5/9 | 6/6/9 | 6/6/9   | 6/6/9 | 6/6/9    | 8/9/9 | 8/9/9  | 5/5/9    | 5/5/9    | 7/7/9       | 9/9/9  | 9/9/9     | A2       |
| Read, filter, copy and close results, reveal empty values and open links | Both model-driven modes | 9/9/9 | 8/9/9 | 7/9/9   | 7/8/9 | 6/9/9    | 8/9/9 | 8/9/9  | 8/9/9    | 8/9/9    | 9/9/9       | 8/9/10 | 10/10/10  | A3       |
| Search directory users, review a selection and start acting as a user    | Both model-driven modes | 9/9/9 | 8/9/9 | 8/9/9   | 5/9/9 | 7/9/9    | 8/9/9 | 7/9/9  | 8/9/9    | 9/9/9    | 8/9/9       | 9/9/9  | 9/9/9     | A4       |
| Check the current identity and stop acting as a user                     | Both model-driven modes | 7/7/9 | 8/8/9 | 7/9/9   | 8/8/9 | 7/9/9    | 8/9/9 | 5/5/9  | 6/6/9    | 7/7/9    | 5/9/9       | 9/9/9  | 9/9/9     | A4       |
| Choose, edit, save and explicitly run a custom command                   | Both model-driven modes | 8/9/9 | 6/9/9 | 6/9/9   | 6/8/9 | 6/9/9    | 8/9/9 | 7/8/9  | 7/8/9    | 6/9/9    | 8/9/9       | 9/9/9  | 9/9/9     | A5       |
| Confirm deletion, import replacements and export commands                | Both model-driven modes | 9/9/9 | 8/9/9 | 7/8/9   | 8/8/9 | 6/9/9    | 8/9/9 | 8/8/9  | 8/8/9    | 6/8/9    | 9/9/9       | 9/9/9  | 9/9/9     | A5       |

- A1. The 320 × 568 loopback fixtures use the registry and the actual availability checks with both values of
  localSimulation. Long reasons were clipped. The first pass wrapped and indexed reasons and explained empty filters.
  The retest grouped record-only actions under one instruction and preserved focused controls through metadata refreshes.
- A2. The Actions UI and runner suites check validated parameters, explicit execution, undo, cancellation and late
  results. The first pass still lost Stop waiting when search removed a pending row. The final pass preserved that
  control through filtering, kept output on its original row and added visible input format hints.
- A3. Filter plus Show empty previously reported zero despite a matching visible row. Updated counts, a named keyboard
  scroll region, sticky headers and cached row text passed the retest. In Edge at 320 × 568, 20 alternating searches
  measured about 2.1 ms median for the 42-entry registry and 0.5 ms for a 200-row table including layout in both
  light and dark fixtures. These local timings exclude network and app execution. Tests include inert HTML, unsafe
  URLs and a strict host content security policy.
- A4. Three Stop controls became one. At 320 × 520 the first fix left Stop 128 pixels above the viewport after a result.
  A sticky banner and relocation when collapsed kept it reachable. Selecting a user moves focus to the selection before
  a separate Start action. Binding tests scope identity to the owned tab.
- A5. Simulated storage failure exposed a false save acknowledgement after a built-in result. Command feedback now
  survives that view change. A new draft opens empty after saving, and the chooser and Save retain focus. The mobile
  retest showed all command buttons at 320 × 568. Tests cover invalid import, inert replacements, explicit invocation,
  draft preservation and delete confirmation. A downloaded JSON export preserved the command despite the storage failure.

Evidence comes from test-browser/model-driven-actions-ui.test.mjs, model-driven-action-runner.test.mjs,
model-driven-tools.test.mjs, model-driven-strict-host.test.mjs and test/model-driven-actions.test.mjs.
All checks used invented applications or local bindings. No live directory, data or app was accessed.

An event-gated retest also verifies that Escape during a pending action keeps Stop waiting focused and the response on its original row.

## Selection evidence

| Task                                                                             | Applies to | Find  | Steps | Clarity | Keys  | Feedback | Read  | Reflow | Controls | Recovery | Consistency | Speed  | Isolation | Evidence                                                                                                                                                         |
| -------------------------------------------------------------------------------- | ---------- | ----- | ----- | ------- | ----- | -------- | ----- | ------ | -------- | -------- | ----------- | ------ | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identify the selected component and file in expanded and collapsed Inspect       | all        | 8/8/9 | 8/8/9 | 8/8/9   | 9/9/9 | 9/9/9    | 7/8/9 | 5/6/9  | 8/8/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | Long identifiers wrap. The file gets its own line on compact screens.                                                                                            |
| Interpret Exact, Likely, Conflict, Outdated and Not found                        | all        | 8/9/9 | 8/9/9 | 7/9/9   | 5/9/9 | 9/9/9    | 8/8/9 | 8/9/9  | 9/9/9    | 8/9/9    | 9/9/9       | 7/9/10 | 9/9/9     | A keyboard focus ring and readable explanation appear together. The X-ray header chip no longer builds a second list of source rows.                             |
| Follow enclosing components, alternatives and context to a template or call site | all        | 9/9/9 | 9/9/9 | 8/9/9   | 7/8/9 | 9/9/9    | 8/9/9 | 7/9/9  | 9/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | Kinds, relationships and names wrap. A stale update keeps focus on the context disclosure, even when a warning appears.                                          |
| Open a match at its recorded location or copy its path                           | all        | 9/9/9 | 8/9/9 | 7/9/9   | 9/9/9 | 6/9/9    | 9/9/9 | 8/9/9  | 9/9/9    | 8/9/9    | 7/9/9       | 9/9/9  | 9/9/10    | Repeated action names include the path and applicable line, field and locale. Thirty rows remain traversable without activating or scrolling the host page.      |
| Recover from stale or blocked source matches                                     | all        | 5/9/9 | 7/9/9 | 6/9/9   | 6/7/9 | 7/9/9    | 8/9/9 | 9/9/9  | 8/9/9    | 6/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | The file group gives a single recovery instruction when all matches are blocked and there is no other notice. Revision checks and disabled states remain intact. |
| Understand incomplete search results and skipped files                           | all        | 9/9/9 | 9/9/9 | 9/9/9   | 9/9/9 | 9/9/9    | 8/9/9 | 8/9/9  | 9/9/9    | 9/9/9    | 9/9/9       | 9/9/9  | 9/9/9     | Long reasons wrap, known limits explain omissions, raw codes stay hidden and empty groups stay absent.                                                           |

Four initial regressions reproduced missing keyboard guidance, missing stale recovery, duplicate accessible action names and avoidable badge rendering. The first fixes exposed lost context focus and a collapsed file label with no space at 320 px. Keeping recovery inside its own source group preserved focus. Reserving a share of the summary and using a second line at 480 px and below let the full synthetic file reference fit. A screenshot showed the focus outline touching the path. Extra spacing separated the two.

102 checks passed in test/inspection-evidence-ui.test.mjs, test/inspection-context-rows.test.mjs, test/lense-ui-kit.test.mjs, and test-browser/{inspection-evidence-ux,inspection-source-open,inspection-freshness,xray-card-ux,xray-source-identity}.test.mjs. ESLint, Prettier and test-kind checks passed for changed files. Eight additional loopback samples used synthetic selection events in the actual panel at 320 × 740 across four modes and two themes with hostile page styles. Each retained six evidence groups, no horizontal body overflow, no clipped row names and no page errors. Exact chip contrast from computed colors was 5.57 to 1 in light mode and 6.35 to 1 in dark mode.

In a Node 26.13.1 renderer probe with 128 equally named source references, median time for the header alone fell from about 0.254 ms to 0.0014 ms. The full details render rose from 0.268 ms to 0.288 ms including accessible disambiguation. The combined pair took about 0.29 ms instead of 0.52 ms. These are medians of seven 100-call batches after warm-up, excluding browser response time. The regression asserts the badge never reads source data. No live tenant, human study or physical assistive device was exercised.

An additional test covers two different Solution identifiers with the same abbreviated path. A file number distinguishes the two accessible actions.

## X-ray

| Task                                                                        | Applies to | Find  | Steps | Clarity | Keys  | Feedback | Read  | Reflow | Controls | Recovery | Consistency | Speed    | Isolation | Evidence |
| --------------------------------------------------------------------------- | ---------- | ----- | ----- | ------- | ----- | -------- | ----- | ------ | -------- | -------- | ----------- | -------- | --------- | -------- |
| Start or exit X-ray, switch between Inspect and using the page              | all        | 9/9/9 | 9/9/9 | 9/9/9   | 9/9/9 | 9/9/9    | 8/9/9 | 7/8/9  | 8/8/9    | 9/9/9    | 9/9/9       | 9/9/9    | 10/10/10  | X1       |
| Choose a highlight layer, read the legend and recognize limits              | all        | 9/9/9 | 9/9/9 | 7/9/9   | 9/9/9 | 9/9/9    | 7/9/9 | 6/7/9  | 6/7/9    | 9/9/9    | 9/9/9       | 10/10/10 | 9/9/9     | X1, X2   |
| Hover, pick or cycle visible outlines without activating the page           | all        | 8/9/9 | 7/9/9 | 9/9/9   | 4/9/9 | 7/9/9    | 8/9/9 | 8/9/9  | 8/9/9    | 9/9/9    | 9/9/9       | 9/9/9    | 10/10/10  | X2       |
| Hide and reopen Details, clear a selection or recover after replacement     | all        | 9/9/9 | 8/9/9 | 6/9/9   | 7/9/9 | 5/9/9    | 8/9/9 | 8/9/9  | 8/9/9    | 8/9/9    | 7/9/9       | 9/9/9    | 9/9/9     | X3       |
| Move, dock and scroll the card, reveal the selected element                 | all        | 9/9/9 | 8/8/9 | 9/9/9   | 8/8/9 | 9/9/9    | 8/9/9 | 5/6/9  | 5/6/9    | 7/7/9    | 9/9/9       | 9/9/9    | 9/9/9     | X3       |
| Follow Parent, Child and overlapping elements, inspect ancestors            | all        | 9/9/9 | 7/9/9 | 8/8/9   | 6/9/9 | 8/9/9    | 8/9/9 | 7/7/9  | 7/7/9    | 8/9/9    | 7/7/9       | 9/9/9    | 9/9/9     | X2, X3   |
| Expand context and page through markup, scripts, components and permissions | all        | 9/9/9 | 8/9/9 | 9/9/9   | 6/8/9 | 8/9/9    | 8/9/9 | 8/8/9  | 8/8/9    | 9/9/9    | 9/9/9       | 10/10/10 | 9/9/9     | X4       |
| Inspect dialogs, embedded frames, shadow roots and dynamic content          | all        | 9/9/9 | 9/9/9 | 9/9/9   | 8/9/9 | 9/9/9    | 8/9/9 | 8/8/9  | 8/8/9    | 9/9/9    | 9/9/9       | 9/9/9    | 10/10/10  | X2, X4   |
| Refresh sources, monitor loading, read errors and retry                     | all        | 9/9/9 | 8/8/9 | 9/9/9   | 8/8/9 | 9/9/9    | 7/9/9 | 5/7/9  | 5/7/9    | 7/8/9    | 9/9/9       | 9/9/9    | 9/9/9     | X5       |

- X1. The layer selector clipped labels at 620 and 1080 pixels. The first pass restored intrinsic sizing.
  At 360 pixels the exit button still wrapped alone. The final compact toolbar keeps refresh and exit together.
  The placement suite checks selected label width and control bounds in Edge, Firefox and WebKit.
- X2. Left and Right arrows now traverse the current painted outlines without activating a page control. A live
  region announces the selection. The selector retains its native keys, and Interact mode leaves page controls alone.
  The existing 250-outline drawing cap also bounds keyboard traversal. The large DOM audit observed 29.7 ms to
  startup paint readiness and 64.7 ms from a padding mutation through two paints, including browser scheduling.
- X3. At 320 × 520 the footer originally ended at y=475 under a legend starting at y=428. Docking placed the card
  at x=-4. After the first pass, Details correctly showed pressed on a fresh pick, but the overlap remained.
  Final bounds put the footer above the legend with an 8 px gap. The card docks vertically on narrow screens.
  Parent and Child keep focus, and the selected element is no longer repeated as its own ancestor.
- X4. Redraws previously sent focus from a disclosure to the first card button. On the first pass a fresh selection
  could also retain an old result's scroll offset. The retest preserves focus on refresh and starts a new pick at
  the top without arming a command on Enter. Tests cover 1,000 context entries, nested dialogs, reused frame IDs,
  cross-origin boundaries, shadow roots and rebuilt markup.
- X5. A long error covered toolbar controls. Moving progress into the open card exposed a second issue in short
  windows where Retry competed with the footer. The final error area scrolls separately. Tests cover a 200-character
  unbroken error, reduced motion, one admitted retry and a late response after exit.

Evidence comes from test-browser/xray-card-placement.test.mjs, xray-card-ux.test.mjs, xray-audit.test.mjs,
xray-feedback.test.mjs, xray-frames.test.mjs, xray-source-identity.test.mjs, xray.test.mjs and
panel-loading-feedback.test.mjs. The timings describe one synthetic run. Keyboard checks cover browser focus and
announcements in the DOM. Screen reader speech, physical touch and live tenant data were outside the fixtures.
