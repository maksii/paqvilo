# Lense interaction review

The starting point is 8e45aff72 on 1.0.0. The review follows Lense from target selection and setup into the browser.
Power Pages and model-driven apps each run against an online target and a local Mirage.
Online checks use the real overlay on invented loopback origins, including both local files and deployed responses.
No production environment, user data or deployment is involved. The inventory also covers terminal entry points, shared setup and local admin handoffs. Administration links are checked against their destinations. Runtime scores apply to the Lense controls.

## Scoring

Each workflow and individual control has its own row. Score each criterion independently. Shared controls inherit the tested host behaviour for the scenarios in which they appear.
Each task has to reach 9 in every column. A high score elsewhere cannot compensate for a failure.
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

## Scenario coverage

| Surface                                                        | Power Pages online | Power Pages Mirage | Model-driven online | Model-driven Mirage |
| -------------------------------------------------------------- | ------------------ | ------------------ | ------------------- | ------------------- |
| Panel, Overrides, Inspect, Issues, Activity, Explore and X-ray | Yes                | Yes                | Yes                 | Yes                 |
| Local and Online switch                                        | Yes                | Local sources      | Yes                 | Local simulation    |
| Live reload control                                            | Yes                | Managed by Mirage  | Yes                 | Yes                 |
| Request ledger and loader selection                            | Yes                | Yes                | No                  | No                  |
| Mirage and Tweaks                                              | No                 | Yes                | No                  | No                  |
| Actions and custom commands                                    | No                 | No                 | By capability       | By capability       |

Git, source comparisons, available targets, local identities, editor access and setup depend on the supplied configuration. Each shared workflow uses the weakest observed result across its applicable modes. A disabled action is reviewed for the reason shown and how to recover. A service that is unavailable on that host is never counted as a successful operation.

## Results

The four numbers in each cell show the starting point, initial fixes, retest and extended review in order. Each round covers 57 workflows and 684 grades. [Individual function grades](lense-ux-inventory.md) add 642 checks with 7,704 final grades, including conditional states and each registered action. These are two views of overlapping work. The last row is a separate inventory, so it is excluded from workflow trends.

| Review               | Minimum | Grades below 9 | Rows below 9 | Grades of 10 |
| -------------------- | ------- | -------------- | ------------ | ------------ |
| Baseline             | 4       | 436            | 57           | 6            |
| First fixes          | 4       | 147            | 44           | 6            |
| Retest               | 9       | 0              | 0            | 18           |
| Extended review      | 9       | 0              | 0            | 140          |
| Individual functions | 9       | 0              | 0            | 656          |

The first retest cleared the original scenarios. Challenging those results uncovered additional defects. Examples include an unreachable catalogue tail, clipped skipped-file lists, a second directory picker that ignored filtering, incorrect lookup labels, incomplete sample counts and a hidden X-ray title after rotation. The extended grades include the fixes. The evidence below records the relevant conditions and tests from test-browser and test.

## Shared panel

| Task                                     | Applies to             | Find    | Steps    | Clarity  | Keys     | Feedback | Read    | Reflow   | Controls | Recovery | Consistency | Speed     | Isolation | Evidence |
| ---------------------------------------- | ---------------------- | ------- | -------- | -------- | -------- | -------- | ------- | -------- | -------- | -------- | ----------- | --------- | --------- | -------- |
| Launcher, mode and safety badges         | all                    | 9/9/9/9 | 8/9/9/9  | 9/9/9/9  | 8/8/9/9  | 8/8/9/9  | 7/9/9/9 | 7/9/9/10 | 8/9/9/9  | 9/9/9/9  | 9/9/9/9     | 7/9/9/9   | 9/9/9/9   | P1       |
| Panel placement, size, collapse and hide | all                    | 8/8/9/9 | 8/8/9/9  | 9/9/9/9  | 7/7/9/10 | 8/8/9/9  | 7/9/9/9 | 4/9/9/10 | 6/9/9/9  | 8/9/9/9  | 9/9/9/9     | 7/9/9/9   | 6/9/9/10  | P1       |
| Source mode and live reload              | online + local overlay | 9/9/9/9 | 9/9/9/9  | 9/9/9/9  | 8/9/9/9  | 7/9/9/9  | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/9   | 9/9/9/10  | P2       |
| Targets and live-data confirmation       | configured             | 9/9/9/9 | 9/9/9/9  | 8/8/9/9  | 9/9/9/10 | 9/9/9/9  | 7/9/9/9 | 6/8/9/9  | 7/7/9/9  | 9/9/9/10 | 9/9/9/9     | 9/9/9/9   | 9/9/10/10 | P2       |
| Setup and admin links                    | when available         | 9/9/9/9 | 9/9/9/9  | 9/9/9/9  | 8/9/9/9  | 9/9/9/9  | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/9   | 9/9/9/10  | P2       |
| Tab switching and restoration            | all                    | 7/9/9/9 | 7/9/9/10 | 8/9/9/9  | 5/9/9/10 | 6/9/9/9  | 7/9/9/9 | 5/9/9/10 | 8/9/9/9  | 6/9/9/10 | 9/9/9/9     | 9/9/9/9   | 9/9/9/9   | P3       |
| Search, clear and group disclosure       | all                    | 8/9/9/9 | 6/9/9/10 | 6/9/9/9  | 7/9/9/10 | 6/8/9/9  | 7/9/9/9 | 7/8/9/9  | 6/8/9/9  | 6/9/9/9  | 8/9/9/9     | 7/9/10/10 | 6/9/9/10  | P3       |
| Page sources, overrides and pause        | all                    | 6/9/9/9 | 8/9/9/9  | 5/9/9/9  | 8/9/9/9  | 8/9/9/10 | 7/9/9/9 | 4/9/9/10 | 4/9/9/9  | 9/9/9/9  | 9/9/9/9     | 7/9/10/10 | 9/9/9/9   | P4       |
| Scope and changed-file filters           | when available         | 9/9/9/9 | 8/9/9/9  | 8/9/9/9  | 8/9/9/9  | 8/9/9/9  | 7/9/9/9 | 6/9/9/9  | 7/9/9/9  | 7/9/9/10 | 9/9/9/9     | 8/9/9/9   | 9/9/9/9   | P4       |
| Git baseline and served versions         | when available         | 8/9/9/9 | 9/9/9/9  | 9/9/9/9  | 8/9/9/9  | 8/9/9/9  | 7/7/9/9 | 6/9/9/9  | 7/9/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/9   | 9/9/9/9   | P4       |
| Page requests and loader selection       | Power Pages            | 8/9/9/9 | 8/9/9/10 | 8/9/9/9  | 8/9/9/9  | 8/8/9/9  | 7/9/9/9 | 6/9/9/9  | 7/9/9/9  | 9/9/9/9  | 9/9/9/9     | 8/9/9/9   | 9/9/9/10  | P4       |
| Compare, navigate lines and return       | when comparable        | 8/8/9/9 | 6/6/9/10 | 6/6/9/9  | 4/4/9/10 | 5/5/9/9  | 7/9/9/9 | 6/8/9/9  | 6/6/9/9  | 7/7/9/10 | 8/8/9/9     | 8/8/9/9   | 9/9/9/9   | P5       |
| Open editor and copy paths               | all                    | 8/9/9/9 | 9/9/9/9  | 8/9/9/9  | 8/9/9/9  | 8/9/9/10 | 7/9/9/9 | 5/9/9/9  | 5/9/9/9  | 9/9/9/10 | 9/9/9/9     | 8/9/9/9   | 9/9/9/9   | P5       |
| Inspect sections, locate, refresh, fold  | all                    | 8/9/9/9 | 7/9/9/10 | 8/9/9/9  | 7/9/9/9  | 7/8/9/10 | 7/9/9/9 | 6/8/9/9  | 6/8/9/9  | 8/9/9/10 | 9/9/9/9     | 8/9/9/10  | 9/9/9/10  | P6       |
| Identification coverage and samples      | when available         | 9/9/9/9 | 8/9/9/9  | 9/9/9/10 | 8/9/9/9  | 8/9/9/10 | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 9/9/9/10 | 9/9/9/9     | 8/9/9/9   | 9/9/9/9   | P6       |
| Issues, local filter and clear           | all                    | 8/9/9/9 | 7/9/9/10 | 8/9/9/9  | 7/9/9/9  | 8/8/9/9  | 7/9/9/9 | 5/8/9/9  | 5/8/9/9  | 8/9/9/9  | 9/9/9/9     | 8/9/9/9   | 9/9/9/9   | P7       |
| Session activity and clear               | all                    | 9/9/9/9 | 7/9/9/9  | 5/9/9/9  | 8/9/9/9  | 8/8/9/9  | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 5/9/9/9  | 9/9/9/9     | 8/9/9/9   | 9/9/9/9   | P7       |
| Explore, rank, navigate and retry        | all                    | 8/9/9/9 | 6/9/9/10 | 8/9/9/9  | 8/9/9/10 | 8/8/9/9  | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 8/9/9/10 | 6/9/9/10    | 7/9/9/10  | 9/9/9/9   | P7       |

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

- Launcher, mode and safety badges. P1. The identity and real-data warning remain visible with long labels and narrow targets. Collision and hostile host probes supplement normal launch.
- Panel placement, size, collapse and hide. P1. Three engines exercise keyboard docking and recovery to a page button. A hidden panel releases the slash shortcut. Four modes include 320 px and landscape reflow.
- Source mode and live reload. P2. Both mode hints now describe their tab scope. Local runtimes reject mode shortcuts and the panel preserves the model simulation reload switch.
- Targets and live-data confirmation. P2. Changing to a live target requires a separate choice. Cancellation and rejected or retired sessions leave the selector recoverable even after a pending switch.
- Setup and admin links. P2. Fixture admin destinations use a separate local origin including hash links. Setup is only shown when supplied.
- Tab switching and restoration. P3. Compact tabs balance across lines. Search, invalid restore, Shift and arrows, Home and End share a single active tab stop.
- Search, clear and group disclosure. P3. File 999 is found without expansion. Escape clears the active filter, slash routes to Actions and hidden controls leave page typing alone.
- Page sources, overrides and pause. P4. Pause and Copy now identify the affected file. Filename, status and actions remain distinct in all four narrow layouts. Page files follow the query.
- Scope and changed-file filters. P4. Missing baselines and targets with comparison disabled cannot strand filtered rows behind a missing control.
- Git baseline and served versions. P4. This depends on the history available to the session. The banner distinguishes limited and unavailable searches from matches.
- Page requests and loader selection. P4. Searching for HTTP 404 script isolates one address. Matching counts and page totals stay separate. Loader tests include document changes, frames and unmatched URLs.
- Compare, navigate lines and return. P5. One tab stop for lines. Arrow keys, Home and End skip removed lines. Enter opens the correct local number and Escape returns to the same source in three engines.
- Open editor and copy paths. P5. Named file actions retain identity for repeated basenames. Editor failure and blocked clipboard paths surface feedback without losing the original row.
- Inspect sections, locate, refresh, fold. P6. Scoped folds and group filters preserve hidden content. Repeated Locate respects reduced motion and host style changes.
- Identification coverage and samples. P6. An unreadable sample counts as failed. The 41-sample fixture exposes its 40-sample limit and refresh invalidates stale evidence.
- Issues, local filter and clear. P7. A compound file and line query locates a script error and an HTTP status locates a denied request in three engines. Clear explicitly includes filtered events.
- Session activity and clear. P7. Search includes event type and clock. Empty history differs from a filtered result. The control describes the whole history it clears.
- Explore, rank, navigate and retry. P7. Instead of cutting off at 150, pages of 80 reach the final file and reset on search. In a local Edge run with 10,000 files, median synchronous search including layout across 25 edits fell from 10.6 ms to 6.4 ms. The last file was found at 320 px.

## Power Pages Mirage

| Task                                      | Applies to         | Find    | Steps    | Clarity | Keys     | Feedback | Read    | Reflow   | Controls | Recovery  | Consistency | Speed     | Isolation | Evidence |
| ----------------------------------------- | ------------------ | ------- | -------- | ------- | -------- | -------- | ------- | -------- | -------- | --------- | ----------- | --------- | --------- | -------- |
| Runtime, revision, reload and confinement | Power Pages Mirage | 9/9/9/9 | 9/9/9/9  | 8/8/9/9 | 8/9/9/9  | 8/8/9/10 | 7/9/9/9 | 7/8/9/9  | 8/9/9/9  | 6/6/9/9   | 8/9/9/9     | 9/9/9/9   | 9/9/9/9   | M P      |
| Diagnostics and requests for this page    | Power Pages Mirage | 9/9/9/9 | 7/9/9/9  | 9/9/9/9 | 7/9/9/10 | 8/8/9/9  | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 8/8/9/9   | 6/9/9/9     | 9/9/9/9   | 9/9/9/10  | M P      |
| Access, portal settings and admin links   | Power Pages Mirage | 9/9/9/9 | 7/9/9/9  | 9/9/9/9 | 7/9/9/10 | 8/8/9/9  | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 8/8/9/9   | 6/9/9/10    | 9/9/9/9   | 9/9/9/9   | M        |
| Local address and copy                    | Power Pages Mirage | 9/9/9/9 | 9/9/9/9  | 9/9/9/9 | 9/9/9/9  | 9/9/9/9  | 7/9/9/9 | 8/9/9/9  | 8/9/9/9  | 9/9/9/9   | 9/9/9/9     | 9/9/9/9   | 9/9/9/9   | M        |
| Table records and current record link     | Power Pages Mirage | 8/8/9/9 | 7/9/9/9  | 8/8/9/9 | 7/9/9/9  | 8/8/9/9  | 7/9/9/9 | 7/9/9/9  | 8/9/9/9  | 6/6/9/10  | 6/9/9/9     | 6/6/9/9   | 9/9/9/9   | M L      |
| Session identity, sign-in and sign-out    | Power Pages Mirage | 9/9/9/9 | 9/9/9/9  | 9/9/9/9 | 8/9/9/9  | 9/9/9/9  | 7/9/9/9 | 6/6/9/9  | 8/9/9/9  | 9/9/9/9   | 9/9/9/9     | 9/9/9/9   | 9/9/10/10 | P M T    |
| Persona search, filters and reset         | Power Pages Mirage | 9/9/9/9 | 7/9/9/9  | 8/9/9/9 | 6/8/9/10 | 7/9/9/9  | 7/9/9/9 | 5/5/9/9  | 8/9/9/9  | 8/9/9/10  | 8/9/9/9     | 6/9/10/10 | 9/9/9/9   | M C A T  |
| Favorites, recent and default personas    | Power Pages Mirage | 9/9/9/9 | 7/8/9/9  | 8/8/9/9 | 7/9/9/9  | 8/9/9/9  | 7/9/9/9 | 7/8/9/9  | 8/9/9/9  | 8/9/9/9   | 5/8/10/10   | 8/9/9/9   | 9/9/9/9   | M C      |
| Group selection and catalogue paging      | Power Pages Mirage | 6/9/9/9 | 5/9/9/10 | 5/8/9/9 | 6/9/9/9  | 6/8/9/9  | 7/9/9/9 | 7/8/9/9  | 5/9/9/9  | 8/9/9/9   | 5/8/10/10   | 8/9/9/10  | 9/9/9/9   | C A      |
| Publishing preview                        | Power Pages Mirage | 6/6/9/9 | 6/6/9/9  | 7/7/9/9 | 6/6/9/9  | 9/9/9/9  | 7/9/9/9 | 8/9/9/9  | 7/7/9/9  | 8/8/9/9   | 9/9/9/9     | 9/9/9/9   | 9/9/9/10  | V C      |
| Permission enforcement                    | Power Pages Mirage | 6/6/9/9 | 6/6/9/9  | 6/6/9/9 | 6/6/9/10 | 8/8/9/9  | 7/9/9/9 | 8/9/9/9  | 7/7/9/9  | 7/7/9/9   | 9/9/9/9     | 9/9/9/9   | 9/9/9/9   | P C T    |
| Scenario selection and isolated setups    | Power Pages Mirage | 6/6/9/9 | 6/6/9/9  | 8/9/9/9 | 6/8/9/9  | 7/9/9/9  | 7/9/9/9 | 6/8/9/10 | 7/7/9/9  | 6/7/9/9   | 9/9/9/10    | 9/9/9/9   | 9/9/10/10 | P C T    |
| Preset selection, replacement and cancel  | Power Pages Mirage | 6/6/9/9 | 5/6/9/9  | 7/9/9/9 | 6/8/9/10 | 7/9/9/9  | 7/9/9/9 | 5/8/9/9  | 7/7/9/9  | 5/5/10/10 | 9/9/9/10    | 9/9/9/9   | 9/9/9/9   | T A      |

M panel-mirage-tab.test.mjs covers links, failed runtime detail reads and retry, focus, native input retention, facets, favorites, session markers and copy control presence. The address row uses the shared copy handler. P panel-mirage.test.mjs and panel-mirage-enhanced.test.mjs exercise actual local portal sessions, local provider callbacks, permissions, scenario changes and admin navigation. V panel-publishing-preview.test.mjs exercises authorized and unavailable preview with page status and cookie checks. L panel-text-lint.test.mjs checks record identity hints and icon consistency. C panel-persona-catalog.test.mjs traverses all ten pages, checks 500 distinct contacts including promoted shortcuts, tests the settings jump and runs a catalogue scenario. T panel-tweaks-refresh.test.mjs covers 320 × 568 long labels, Escape, cancellation focus, runtime refresh during confirmation, removed options and changed-preset protection. A audit-panel.test.mjs exercises paging and keyboard focus over 112 active personas.

A 320 × 568 dark Edge sample used 27 synthetic search inputs over 500 invented personas, including a forced body layout after each input. Median synchronous input work went from 2.7 ms at 8e45aff72 to 0.8 ms after the fixes in one local run. Production latency can vary. The same native editor survived all 27 edits after the fix. At 1400 × 1000 a light-mode screenshot confirmed readable scenario text, sign-out, role, permission state and safe Cancel placement.

- Runtime, revision, reload and confinement. M checks overlapping reloads, revision, blocked assets and two allowed embed origins.
- Diagnostics and requests for this page. M checks one keyboard destination per row. P follows requests and findings on the separate local admin origin.
- Access, portal settings and admin links. M verifies all seven route actions, names, new-tab descriptions and removal of redundant keyboard stops.
- Local address and copy. M checks one copy action. The shared clipboard handler reports denied writes.
- Table records and current record link. M exercises a failed read and successful retry with links intact. L checks the record-specific hint.
- Session identity, sign-in and sign-out. P exercises browser-specific sign-in, role override and sign-out through the local identity provider.
- Persona search, filters and reset. M tests the native editor, saved folds, empty-filter recovery and accountless contacts. C and A exercise paging under load.
- Favorites, recent and default personas. C checks 500 distinct contacts over ten pages, including a promoted default. M verifies unique pinned rows.
- Group selection and catalogue paging. C checks sibling exclusion, ten pages and a keyboard jump past the expanded filters. Group counts now take one pass.
- Publishing preview. V checks both cookie states, draft responses and role-specific absence. T checks the linked reload explanation.
- Permission enforcement. C reaches the active mode from an open 500-person picker before any filter chips. P checks the runtime mode after reload.
- Scenario selection and isolated setups. T checks long escaped descriptions at 320 pixels. C verifies a new runtime and signed-in session. Presets and scenarios share one renderer.
- Preset selection, replacement and cancel. T covers retired and changed choices, keyboard dismissal, focus through refresh and return on failure. A verifies cancellation sends no change.

With 5,000 synthetic personas in 200 groups and two subgroups each, median synchronous search and layout work across 27 edits fell from 10.7 ms to 6.3 ms on local Edge at 320 × 568. The search field stayed connected. This sample compares the first reviewed version against the additional grouping changes. It measures browser work on an invented catalogue, excluding network time.

Existing native selection, local-provider navigation and host clipboard behavior are retained. More complex alternatives such as virtualizing every row would introduce new keyboard and scrolling behavior without evidence of a remaining delay. No external provider, native assistive technology or real tenant was tested. Grades are engineering judgments for the covered cases.

## Model-driven Actions

| Task                                                                     | Applies to              | Find     | Steps    | Clarity  | Keys     | Feedback | Read    | Reflow   | Controls | Recovery | Consistency | Speed     | Isolation   | Evidence |
| ------------------------------------------------------------------------ | ----------------------- | -------- | -------- | -------- | -------- | -------- | ------- | -------- | -------- | -------- | ----------- | --------- | ----------- | -------- |
| Find an action and understand why it is unavailable                      | Both model-driven modes | 7/9/9/10 | 7/9/9/10 | 6/9/9/9  | 8/8/9/10 | 7/9/9/9  | 7/9/9/9 | 5/9/9/9  | 8/9/9/9  | 7/9/9/9  | 7/7/9/9     | 9/9/9/9   | 9/9/9/9     | A1       |
| Fold groups and change Favorites, Recent and Hidden                      | Both model-driven modes | 8/9/9/9  | 9/9/9/9  | 7/9/9/9  | 8/8/9/10 | 7/9/9/9  | 8/9/9/9 | 8/9/9/9  | 9/9/9/9  | 7/9/9/9  | 9/9/9/9     | 9/9/9/9   | 9/9/9/9     | A1       |
| Run Inspect reads for records, fields, processes and environment         | Both model-driven modes | 9/9/9/9  | 9/9/9/10 | 8/9/9/9  | 7/7/9/10 | 9/9/9/9  | 8/9/9/9 | 7/9/9/9  | 9/9/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/9   | 9/9/9/9     | A1, A2   |
| Open records and tools, validate table names and record IDs              | Both model-driven modes | 9/9/9/9  | 8/8/9/9  | 7/8/9/9  | 7/7/9/10 | 7/7/9/9  | 8/9/9/9 | 7/9/9/9  | 7/7/9/9  | 8/8/9/10 | 9/9/9/9     | 9/9/9/9   | 9/9/9/9     | A1, A2   |
| Run workflows, restore page changes and reset diagnostics                | Both model-driven modes | 8/9/9/9  | 9/9/9/9  | 7/9/9/9  | 7/7/9/10 | 8/9/9/9  | 8/9/9/9 | 7/9/9/9  | 9/9/9/9  | 9/9/9/9  | 9/9/9/10    | 9/9/9/9   | 9/9/9/9     | A2       |
| Wait for a result, change filters or stop waiting                        | Both model-driven modes | 5/5/9/9  | 6/6/9/9  | 6/6/9/9  | 6/6/9/10 | 6/6/9/9  | 8/9/9/9 | 8/9/9/9  | 5/5/9/9  | 5/5/9/10 | 7/7/9/9     | 9/9/9/9   | 9/9/9/9     | A2       |
| Read, filter, copy and close results, reveal empty values and open links | Both model-driven modes | 9/9/9/9  | 8/9/9/9  | 7/9/9/9  | 7/8/9/10 | 6/9/9/9  | 8/9/9/9 | 8/9/9/9  | 8/9/9/9  | 8/9/9/9  | 9/9/9/9     | 8/9/10/10 | 10/10/10/10 | A3       |
| Search directory users, review a selection and start acting as a user    | Both model-driven modes | 9/9/9/9  | 8/9/9/10 | 8/9/9/10 | 5/9/9/10 | 7/9/9/9  | 8/9/9/9 | 7/9/9/9  | 8/9/9/10 | 9/9/9/10 | 8/9/9/10    | 9/9/9/10  | 9/9/9/9     | A4       |
| Check the current identity and stop acting as a user                     | Both model-driven modes | 7/7/9/9  | 8/8/9/9  | 7/9/9/9  | 8/8/9/9  | 7/9/9/9  | 8/9/9/9 | 5/5/9/10 | 6/6/9/9  | 7/7/9/9  | 5/9/9/10    | 9/9/9/9   | 9/9/9/10    | A4       |
| Choose, edit, save and explicitly run a custom command                   | Both model-driven modes | 8/9/9/9  | 6/9/9/9  | 6/9/9/9  | 6/8/9/9  | 6/9/9/9  | 8/9/9/9 | 7/8/9/9  | 7/8/9/9  | 6/9/9/10 | 8/9/9/9     | 9/9/9/9   | 9/9/9/9     | A5       |
| Confirm deletion, import replacements and export commands                | Both model-driven modes | 9/9/9/9  | 8/9/9/9  | 7/8/9/9  | 8/8/9/9  | 6/9/9/9  | 8/9/9/9 | 8/8/9/9  | 8/8/9/9  | 6/8/9/10 | 9/9/9/9     | 9/9/9/9   | 9/9/9/9     | A5       |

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

- M1. Previously Arrow Up stayed in Find actions. Now / enters search, a live status counts available and unavailable matches, and the arrow keys reach the nearest enabled Run or Reset across open groups. Arrow Up reached the last available command in one keypress. At 320 × 568 all 39 rows took focus sequentially in each model-driven fixture without invoking an action. Tab retains secondary controls.
- M2. A loopback probe dispatched all 42 action IDs through stub bindings in both online and local modes, including four Reset paths. The runner suite separately covered invalid identifiers, typed clone data, reversible states and navigation. The action inventory identifies the individual checks.
- M3. Escape clears populated action and table searches before closing results. A held response retained its destination through filtering and Escape on Stop waiting. Existing stress coverage includes 200 rows, inert HTML, cross-origin links, stale responses and selection changes.
- M4. Previously a filtered directory table left a second set of name-only buttons untouched. A single filter now narrows the selectable table itself. Among 100 identical names, a domain search returned exactly one choice, arrow navigation and selection made zero additional requests, and Start remained explicit. A subsequent empty lookup retired the old selection. Stop stayed reachable at 320 × 520 and on collapse. Origin, tab and navigation checks covered request identity.
- M5. A simulated storage failure kept the command recoverable through a verified JSON download. A failed import preserved the draft and a valid import ran nothing until explicit activation. A focused editor kept its selection through refresh and delete required confirmation.

Additional shortcuts for Run or Start could trigger app operations accidentally. Remaining 9s reflect ordinary contract coverage or lack of direct evidence from users and assistive technology. No production tenant was used.

## Selection evidence

| Task                                                                             | Applies to | Find     | Steps   | Clarity | Keys     | Feedback | Read    | Reflow   | Controls | Recovery | Consistency | Speed     | Isolation | Evidence                                                                                                                                                         |
| -------------------------------------------------------------------------------- | ---------- | -------- | ------- | ------- | -------- | -------- | ------- | -------- | -------- | -------- | ----------- | --------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identify the selected component and file in expanded and collapsed Inspect       | all        | 8/8/9/9  | 8/8/9/9 | 8/8/9/9 | 9/9/9/9  | 9/9/9/9  | 7/8/9/9 | 5/6/9/10 | 8/8/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/10  | 9/9/9/9   | Long identifiers wrap. The file gets its own line on compact screens.                                                                                            |
| Interpret Exact, Likely, Conflict, Outdated and Not found                        | all        | 8/9/9/9  | 8/9/9/9 | 7/9/9/9 | 5/9/9/10 | 9/9/9/9  | 8/8/9/9 | 8/9/9/9  | 9/9/9/9  | 8/9/9/9  | 9/9/9/9     | 7/9/10/10 | 9/9/9/9   | A keyboard focus ring and readable explanation appear together. The X-ray header chip no longer builds a second list of source rows.                             |
| Follow enclosing components, alternatives and context to a template or call site | all        | 9/9/9/9  | 9/9/9/9 | 8/9/9/9 | 7/8/9/9  | 9/9/9/10 | 8/9/9/9 | 7/9/9/9  | 9/9/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/9   | 9/9/9/9   | Kinds, relationships and names wrap. A stale update keeps focus on the context disclosure, even when a warning appears.                                          |
| Open a match at its recorded location or copy its path                           | all        | 9/9/9/9  | 8/9/9/9 | 7/9/9/9 | 9/9/9/9  | 6/9/9/10 | 9/9/9/9 | 8/9/9/10 | 9/9/9/9  | 8/9/9/9  | 7/9/9/9     | 9/9/9/9   | 9/9/10/10 | Repeated action names include the path and applicable line, field and locale. Thirty rows remain traversable without activating or scrolling the host page.      |
| Recover from stale or blocked source matches                                     | all        | 5/9/9/9  | 7/9/9/9 | 6/9/9/9 | 6/7/9/9  | 7/9/9/9  | 8/9/9/9 | 9/9/9/9  | 8/9/9/9  | 6/9/9/10 | 9/9/9/10    | 9/9/9/9   | 9/9/9/9   | The file group gives a single recovery instruction when all matches are blocked and there is no other notice. Revision checks and disabled states remain intact. |
| Understand incomplete search results and skipped files                           | all        | 9/9/9/10 | 9/9/9/9 | 9/9/9/9 | 9/9/9/9  | 9/9/9/10 | 8/9/9/9 | 8/9/9/10 | 9/9/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/9   | 9/9/9/9   | Long reasons wrap, known limits explain omissions, raw codes stay hidden and empty groups stay absent.                                                           |

Four initial regressions reproduced missing keyboard guidance, missing stale recovery, duplicate accessible action names and avoidable badge rendering. The first fixes exposed lost context focus and a collapsed file label with no space at 320 px. Keeping recovery inside its own source group preserved focus. Reserving a share of the summary and using a second line at 480 px and below let the full synthetic file reference fit. A screenshot showed the focus outline touching the path. Extra spacing separated the two.

102 checks passed in test/inspection-evidence-ui.test.mjs, test/inspection-context-rows.test.mjs, test/lense-ui-kit.test.mjs, and test-browser/{inspection-evidence-ux,inspection-source-open,inspection-freshness,xray-card-ux,xray-source-identity}.test.mjs. ESLint, Prettier and test-kind checks passed for changed files. Eight additional loopback samples used synthetic selection events in the actual panel at 320 × 740 across four modes and two themes with hostile page styles. Each retained six evidence groups, no horizontal body overflow, no clipped row names and no page errors. Exact chip contrast from computed colors was 5.57 to 1 in light mode and 6.35 to 1 in dark mode.

In a Node 26.13.1 renderer probe with 128 equally named source references, median time for the header alone fell from about 0.254 ms to 0.0014 ms. The full details render rose from 0.268 ms to 0.288 ms including accessible disambiguation. The combined pair took about 0.29 ms instead of 0.52 ms. These are medians of seven 100-call batches after warm-up, excluding browser response time. The regression asserts the badge never reads source data. No live tenant, human study or physical assistive device was exercised.

- Identify the selected component and file in expanded and collapsed Inspect. A 320 px panel retains the name and file. The 128-reference summary stopped after two status reads when the second match was exact, retaining the count of 127 others.
- Interpret Exact, Likely, Conflict, Outdated and Not found. A 30-row keyboard traversal reveals certainty and blocked-file guidance. The X-ray badge reads no source data.
- Follow enclosing components, alternatives and context to a template or call site. An exact enclosing form now announces a stale definition separately. Inclusion and caller rows preserve line, column and guarded actions.
- Open a match at its recorded location or copy its path. All 256 actions had distinct names for 128 repeated names. Numbers remain visible after GUID abbreviation. Tab exposes wrapped paths on the chip, Open and Copy without activating the host.
- Recover from stale or blocked source matches. A second unrelated notice cannot hide stale recovery. Repeated identical instructions appear only once. Missing revisions are explained on focus.
- Understand incomplete search results and skipped files. The renderer now lists all 64 retained paths, previously 32. The summary announces omitted matches and skipped files separately. All paths wrapped at 320 px.

The final snapshot passed 129 unit and loopback browser checks covering the renderer, context rows, UI kit, evidence lifecycle, source freshness and editor requests, live inspection fixtures, X-ray card, source identity, frames and evidence outlines. ESLint, Prettier and test-kind checks passed. Eight additional isolated renderer samples exercised panel and X-ray markup, light and dark themes, and normal and forced colors at 320 × 440. Each had 128 same-named files and 64 skipped paths. No horizontal page overflow occurred.

Further changes to matching, source retention or authorization would alter the evidence contract. The tested interface now presents the retained data, verifies keyboard access and preserves the guards. Remaining 9s reflect the limits of synthetic data, keyboard checks and source review. No live tenant or screen reader study was involved.

## X-ray

| Task                                                                        | Applies to | Find    | Steps    | Clarity  | Keys     | Feedback | Read    | Reflow   | Controls | Recovery | Consistency | Speed       | Isolation   | Evidence |
| --------------------------------------------------------------------------- | ---------- | ------- | -------- | -------- | -------- | -------- | ------- | -------- | -------- | -------- | ----------- | ----------- | ----------- | -------- |
| Start or exit X-ray, switch between Inspect and using the page              | all        | 9/9/9/9 | 9/9/9/9  | 9/9/9/9  | 9/9/9/10 | 9/9/9/9  | 8/9/9/9 | 7/8/9/9  | 8/8/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/9     | 10/10/10/10 | X1       |
| Choose a highlight layer, read the legend and recognize limits              | all        | 9/9/9/9 | 9/9/9/10 | 7/9/9/10 | 9/9/9/9  | 9/9/9/10 | 7/9/9/9 | 6/7/9/9  | 6/7/9/9  | 9/9/9/9  | 9/9/9/10    | 10/10/10/10 | 9/9/9/9     | X1, X2   |
| Hover, pick or cycle visible outlines without activating the page           | all        | 8/9/9/9 | 7/9/9/10 | 9/9/9/10 | 4/9/9/10 | 7/9/9/10 | 8/9/9/9 | 8/9/9/9  | 8/9/9/9  | 9/9/9/9  | 9/9/9/9     | 9/9/9/10    | 10/10/10/10 | X2       |
| Hide and reopen Details, clear a selection or recover after replacement     | all        | 9/9/9/9 | 8/9/9/9  | 6/9/9/9  | 7/9/9/10 | 5/9/9/9  | 8/9/9/9 | 8/9/9/9  | 8/9/9/9  | 8/9/9/10 | 7/9/9/9     | 9/9/9/9     | 9/9/9/9     | X3       |
| Move, dock and scroll the card, reveal the selected element                 | all        | 9/9/9/9 | 8/8/9/10 | 9/9/9/9  | 8/8/9/10 | 9/9/9/9  | 8/9/9/9 | 5/6/9/10 | 5/6/9/10 | 7/7/9/10 | 9/9/9/9     | 9/9/9/9     | 9/9/9/9     | X3       |
| Follow Parent, Child and overlapping elements, inspect ancestors            | all        | 9/9/9/9 | 7/9/9/10 | 8/8/9/9  | 6/9/9/10 | 8/9/9/9  | 8/9/9/9 | 7/7/9/9  | 7/7/9/9  | 8/9/9/9  | 7/7/9/10    | 9/9/9/9     | 9/9/9/10    | X2, X3   |
| Expand context and page through markup, scripts, components and permissions | all        | 9/9/9/9 | 8/9/9/10 | 9/9/9/10 | 6/8/9/10 | 8/9/9/10 | 8/9/9/9 | 8/8/9/9  | 8/8/9/9  | 9/9/9/9  | 9/9/9/10    | 10/10/10/10 | 9/9/9/9     | X4       |
| Inspect dialogs, embedded frames, shadow roots and dynamic content          | all        | 9/9/9/9 | 9/9/9/9  | 9/9/9/9  | 8/9/9/10 | 9/9/9/9  | 8/9/9/9 | 8/8/9/9  | 8/8/9/9  | 9/9/9/10 | 9/9/9/9     | 9/9/9/9     | 10/10/10/10 | X2, X4   |
| Refresh sources, monitor loading, read errors and retry                     | all        | 9/9/9/9 | 8/8/9/9  | 9/9/9/9  | 8/8/9/10 | 9/9/9/9  | 7/9/9/9 | 5/7/9/10 | 5/7/9/9  | 7/8/9/10 | 9/9/9/9     | 9/9/9/9     | 9/9/9/9     | X5       |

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

- X6. The browser tests cover Ctrl taps versus shortcuts, tab order through collapsed sections, Enter after a fresh pick, same-origin shortcuts, closed roots and cross-origin focus recovery. The one-task cross-origin browser focus boundary remains documented. The keyboard checks do not establish screen-reader speech.
- X7. In a 100-input grid, a single hover removed 100 stationary background outlines and added 100 replacements. The same hover now causes zero changes in that subtree, while a moved field updates its outline. Left wraps to outline 100 of 100 and Right returns to 1 of 100. The live position and visible colour keys follow the layer. Empty results and Selection only are distinguished. The checks cover Edge, Firefox and WebKit.
- X8. Resizing from 1280 × 900 to 320 × 420 left the docked card at y=420 and its bottom at y=819. The retest keeps it between toolbar and legend, with Reveal returning to the original field. A 229-character source name left only 12 px for evidence at 320 × 440 and clipped the footer. A scrollable heading now keeps the complete name keyboard-readable with at least 40 px of evidence and the footer in view.
- X9. Pressing Up in a long error previously selected the parent. Arrow and End keys now scroll the focused error or title. Tab reaches Retry. The retest also checks that clearing a card restores focus and that Enter does not reactivate a command from the last selection.
- X10. In a 300-call, 1,000-rule fixture, eight calls on a single page repeated each of eight permission rows eight times. One list per table now shows eight permission rows instead of 64. Each pager identifies its own collection. A user can advance permissions to rows 9 through 16 and keep that position while moving to the next API page.

Further shortcuts would compete with page and browser commands. Additional caching across source revisions would require evidence that it preserves attribution during DOM replacement. The demonstrated gains above retain fresh geometry, existing inspection limits and origin checks. Further scoring depends on observed usage with assistive technology, a broader set of devices and authorized host environments.

## Independent recheck

Additional cases challenged five individual grades after the extended pass. Each cell shows the newly observed score followed by its retest. The current inventory includes the corrected results. The keyboard checks hold the editor response open and send real key events so a locator cannot refocus a lost control.

| Case                                    | Find | Steps | Clarity | Keys | Feedback | Read | Reflow | Controls | Recovery | Consistency | Speed | Isolation | Regression and correction                                                                                                                                                                           |
| --------------------------------------- | ---- | ----- | ------- | ---- | -------- | ---- | ------ | -------- | -------- | ----------- | ----- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read logical names on form captions     | 9/9  | 9/9   | 9/9     | 9/9  | 9/9      | 9/9  | 6/10   | 6/9      | 9/9      | 9/9         | 9/9   | 6/10      | A new validation message moved six captions by 48 px while the badges stayed put. Sibling anchors now follow insertion and removal in Chromium, WebKit and Firefox without polling.                 |
| Open local line in editor               | 9/9  | 8/9   | 9/9     | 5/10 | 8/9      | 9/9  | 9/9    | 9/9      | 6/10     | 9/9         | 9/9   | 7/10      | A held editor request lost focus. Real keyboard events now open the local line once, move during the wait and return with Escape. Completion respects the new selection in three engines.           |
| Clear session activity                  | 9/9  | 8/9   | 9/9     | 5/10 | 8/9      | 9/9  | 9/9    | 9/9      | 7/9      | 9/9         | 9/9   | 8/9       | Emptying a list disabled its focused Clear button. Focus now returns to the active tab in three engines. The control names the whole list, including filtered entries.                              |
| Expand and combine long persona filters | 5/9  | 5/9   | 5/9     | 4/10 | 6/9      | 9/9  | 9/9    | 7/9      | 5/10     | 9/9         | 9/9   | 9/9       | With 26 roles together, search alone left Role25 unreachable. The disclosure accepts Enter, Tab and Space. Role25 combines with Role2, stays selectable on collapse and resets on Clear.            |
| Handle an unverified source revision    | 6/9  | 7/9   | 6/9     | 5/9  | 6/9      | 9/9  | 9/9    | 9/9      | 6/10     | 8/10        | 9/9   | 9/9       | A compact X-ray owner lacked a visible refresh instruction. With an incomplete exact reference injected into a 320 px card, Copy now describes recovery and Open stays disabled until verification. |

## Additional findings from the inventory

| Additional check              | Criterion  | Before | After | Regression                                                      |
| ----------------------------- | ---------- | ------ | ----- | --------------------------------------------------------------- |
| Add an environment            | Keyboard   | 7      | 10    | Focus enters the new ID field.                                  |
| Remove an environment         | Keyboard   | 6      | 10    | Focus returns to the adjacent row or Add.                       |
| Reject an invalid environment | Keyboard   | 6      | 10    | The affected field is identified.                               |
| Explain real-data inclusion   | Clarity    | 5      | 10    | The warning reflects the project setting and explicit targets.  |
| Save untouched settings       | Efficiency | 7      | 9     | The default environment survives without an edit.               |
| Show logical names            | Isolation  | 6      | 10    | The injected badge preserves the host label and outline target. |
| Copy a logical name           | Reflow     | 5      | 9     | Feedback fits a narrow caption and leaves the input clear.      |
| Reset inactive diagnostics    | Recovery   | 6      | 10    | A clean diagnostic state avoids prompting to discard a draft.   |

The terminal review also caught a picker that could default to the wrong environment and logs that included URL parameters. Synthetic tests exercise the selected site default, display redaction and help for the supported options.

## Setup recheck

Setup tests cover the script and canvas folder lists, deployment profiles, services and code apps. Existing relative paths survive saving, shared and private rows retain their ownership, and removing a default is explicit. The regressions use invented projects at 1280 × 900 and 320 × 568. A standalone project with existing paths exposed a loss of information that the original folder test missed. The scores below compare that additional review against the corrected behaviour. The final inventory includes the updated script-folder row and 22 additional tasks. The score order is the same as in the inventory. See test-browser/setup-journey.test.mjs.

| Function                                                      | Before                  | After                     |
| ------------------------------------------------------------- | ----------------------- | ------------------------- |
| Add model-driven script folders                               | 9 7 5 9 9 9 9 8 5 5 9 4 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Append standalone canvas app folders                          | 6 7 5 9 9 9 9 7 3 6 9 4 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Keep Solution paths and IDs while editing adjacent sources    | 9 9 9 9 9 9 9 9 9 9 9 9 | 9 9 9 9 9 9 9 9 9 9 9 10  |
| Edit personal script folders with inherited Solution settings | 9 9 9 9 9 9 9 9 9 9 9 9 | 9 9 9 9 9 9 9 9 9 9 9 10  |
| List and add standalone deployment profiles                   | 4 6 5 6 5 9 6 6 3 5 9 4 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Preserve a default profile that uses multiple files           | 5 6 5 6 5 9 9 5 3 6 8 5 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Name a new profile and avoid accidental deletion              | 9 7 7 6 5 9 9 7 3 7 9 5 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Add discovered profiles from a website export                 | 9 6 8 5 7 9 7 7 6 7 9 9 | 9 9 9 9 9 9 9 9 9 9 9 9   |
| Remove a deployment profile and clear its default             | 9 7 6 5 6 9 7 7 6 7 9 9 | 9 9 9 9 9 9 9 9 9 9 9 9   |
| Add or remove local code apps                                 | 9 6 9 5 7 9 6 6 8 7 9 9 | 9 9 9 10 9 9 9 9 9 9 9 9  |
| Correct invalid code app dev server settings                  | 8 6 7 5 7 9 6 7 7 7 9 9 | 9 9 9 9 9 9 9 9 10 9 9 9  |
| Correct a server-rejected code app URL                        | 9 7 8 5 7 9 7 7 7 7 9 9 | 9 9 9 9 9 9 9 9 9 9 9 9   |
| Add and remove local services                                 | 9 6 9 5 7 9 6 6 8 7 9 9 | 9 9 9 10 9 9 9 9 9 9 9 9  |
| Switch between an HTTP address and a Service Bus variable     | 9 6 5 7 7 9 9 6 6 6 9 9 | 9 9 9 9 9 9 9 9 10 9 9 9  |
| Correct service validation failures                           | 9 7 8 5 7 9 7 7 7 7 9 9 | 9 9 9 9 9 9 9 9 10 9 9 9  |
| Revert file or service edits without a false discard prompt   | 9 6 5 8 6 9 9 8 6 6 8 9 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Rename a discovered profile and use its file picker           | 9 7 7 8 5 9 9 5 5 7 9 4 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Preserve a project's required profile settings                | 8 8 6 7 6 9 9 7 3 7 9 4 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Rename an existing service                                    | 9 8 7 9 7 9 9 9 4 7 9 5 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Edit shared deployment profiles without moving private values | 9 8 6 9 6 9 9 7 4 6 8 3 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Edit shared service settings without moving private values    | 9 8 6 9 6 9 9 7 4 6 8 3 | 9 9 9 9 9 9 9 9 10 9 9 10 |
| Remove Solution folders in Quick setup                        | 9 7 9 5 7 9 6 6 8 7 9 9 | 9 9 9 9 9 9 10 9 9 9 9 9  |
| Cancel a folder selection after editing a list                | 9 9 9 9 9 9 9 9 9 9 9 9 | 9 9 9 9 9 9 9 9 9 9 9 9   |

### Hosted keyboard recheck

Linux Chromium exposed another failure in the profile picker. A queued close event could move focus from
Remove back to Choose file, so pressing Enter reopened the dialog. The keyboard score for that sequence
fell to 5. A controlled close followed immediately by a focus change now leaves Remove active. Enter removes
the profile and exposes Add profile in the viewport. Reopening the dialog before the old event arrives keeps
the new folder request intact. The picker row above retains a final keyboard score of 9. Both cases are in
`test-browser/setup-journey.test.mjs`.

WebKit also left focus on an earlier control after a pointer opened the folder picker and Escape closed it.
This dropped keyboard recovery to 5. Setup now focuses the opener before showing the dialog, so native focus
restoration returns there. The original Escape check and a second activation with focus on Refresh status
in `test-browser/setup-quick.test.mjs` bring that score back to 9.

In WebKit, both hosts could show Clear filter alongside the shortcut hint on an empty search. This lowered
control placement and input to 7. The panel now uses the restored input value for both controls and hides
the toolbar during comparisons and on tabs with their own controls. The recheck scored 9. It covers an
empty field, whitespace, typed and restored filters, keyboard clearing, Escape and returning from a comparison
in `test-browser/panel-chrome.test.mjs`. The full comparison against hostile page styles remains in place.

## Why some grades remain at 9

Beyond the measured improvements, additional caches could show stale sources and more single-key commands could collide with the host. Virtualizing already paged results would increase keyboard and scrolling complexity. Improving confidence in the remaining 9s now depends mainly on observing real workflows with assistive technology, other devices and authorized tenant configurations. These grades only describe the reviewed fixtures.
