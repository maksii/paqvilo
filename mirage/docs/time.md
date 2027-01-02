# Server time and dates of records

A page, a rule or a schedule often depends on the date: "changed in the last hour", "overdue", "at year end". Mirage has
two independent tools for such cases:

- **[Server time](#server-time)** moves what Mirage takes as now. Use it for expiry, schedules, sessions and rules that
  compare a date with now.
- **[Dates of records](#dates-of-records)** moves the dates in the data. Use it to make old data look recent, overdue or
  spread over a window. An application with a clock of its own, for example a hosted application in front of the Web API,
  sees only this one.

Both need no setting. Without a setting or a command nothing changes.

```sh
paqvilo mirage time                                   # show the time and the active moves
paqvilo mirage time set 2026-12-31T22:00:00Z --freeze
paqvilo mirage time advance 2h
paqvilo mirage time records newest --table x_request --column modifiedon --ago 5m
paqvilo mirage time reset                             # back to the settings
```

The same is in `/_sim/` under **Runtime > Time**, in [`simulator.time`](#from-a-test) and in `POST /_sim/api/time`.
Every change takes `--dry-run`: it shows what would change and changes nothing. A change needs the administration token
and the [administration address](sim-administration.md#administration-origin), as every administration write does.

## Recipes

1. **Show me records of the last hour.** The newest record becomes 5 minutes old, and all others keep their distance:

   ```sh
   paqvilo mirage time records newest --table x_request --column createdon --ago 5m
   ```

2. **Fill a chart of the last 24 hours.** `even` gives every record the same distance, `scale` presses the present
   distances together. `--seed` mixes the order and repeats it for the same seed:

   ```sh
   paqvilo mirage time records spread --table x_error --last 24h --mode even --seed demo
   ```

3. **Keep a data pack fresh.** Say on which date the data was written. Each start moves its dates by the days that passed
   since. `apply: seed` does it once, when the data is stored, and `never` turns it off:

   ```yaml
   mirage:
     time:
       asOf: 2026-11-30 # or { date: 2026-11-30, apply: seed }
   ```

   A pack can say it for its own data with `time: { asOf: '2026-11-30' }`
   ([dates that stay fresh](data-packs.md#dates-that-stay-fresh)).

4. **Make one record overdue, or let it expire tomorrow.**

   ```sh
   paqvilo mirage time records at --table x_task --id 11111111-1111-4111-8111-111111111111 --column x_duedate --at -1d
   paqvilo mirage time records at --table x_task --filter "x_name eq 'Contoso'" --column x_duedate --at +1d
   ```

5. **Move some columns only.** `--column` moves only these, `--exclude` leaves these:

   ```sh
   paqvilo mirage time records shift +30d --table x_task --column x_duedate
   paqvilo mirage time records shift -1mo --table contact --exclude x_contractdate
   ```

6. **Move for a while and go back.** [Undo](#undo) also works after a restart:

   ```sh
   paqvilo mirage time records undo        # the last move; or its ID, or --all
   ```

7. **What happens next Monday, at year end or on a leap day?**

   ```sh
   paqvilo mirage time set next monday 08:30
   paqvilo mirage time set 2026-12-31T23:59:00Z
   paqvilo mirage time set 2028-02-29 --freeze
   ```

   For "when the clocks go back", set [`zone`](#settings) to a named time zone, because an organization has a fixed
   offset only.

8. **Jump forward.** `advance` runs the flows, waits and jobs that become due on the way, each at its own time:

   ```sh
   paqvilo mirage time advance 1y --max-runs 10
   ```

9. **Repeat a test exactly.** Freeze the time, then let it pass in steps:

   ```js
   await simulator.time.set('2026-12-31T22:00:00Z', { frozen: true });
   await simulator.time.advance('2h');
   ```

10. **Give a case a name.** A [situation](#situations) sets the time, moves records, or both:

    ```sh
    paqvilo mirage time apply outage
    ```

11. **Write data relative to now.** A preset or dataset can hold `{ $time: '-1h' }` where a date belongs. It is worked out
    when the row is stored: `{ $time: 'startOfDay' }`, `{ $time: '-3bd' }`, `{ $time: 'tomorrow 09:00' }`.

12. **Look before you change.** The dry run lists the tables, columns and counts with the oldest and newest date before
    and after:

    ```sh
    paqvilo mirage time records shift +30d --dry-run
    ```

## Writing a time

| Text                                                                     | Meaning                                                    |
| ------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `now`                                                                    | The real time                                              |
| `2026-12-31T22:00:00Z`, `…+01:00`                                        | That moment                                                |
| `2026-12-31T22:00`, `2026-12-31`                                         | That wall time, or the start of that day, in the zone      |
| `+3d`, `-1h`, `+1y2mo`                                                   | From now. The sign is needed                               |
| `today`, `tomorrow 09:00`, `yesterday`, `next monday 08:30`              | A day, with a time if you like                             |
| `startOfDay`, `endOfDay`, and the same with Week, Month, Quarter or Year | The first or last second. Add a duration: `startOfDay +9h` |

Durations are `90s 10m 2h 3d 2w 1mo 1y 3bd`, joined like `1d12h`, or ISO 8601 such as `P1DT12H`. `m` is minutes, `mo`
months and `bd` business days, Monday to Friday. Days, months and years follow the wall time of the zone: one month after
31 January is the last day of February.

## Server time

| Command                    | What it does                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `time set WHEN [--freeze]` | Sets the time. A relative time counts from the real time, so the same command gives the same result        |
| `time shift +1d`           | Moves it from where it stands now                                                                          |
| `time freeze`, `resume`    | Stops it, or lets it run on from there                                                                     |
| `time advance 2h`          | Lets the time pass at once                                                                                 |
| `time reset`               | Back to the time of the settings, and undoes the record moves. `--part server` or `records` takes only one |

The time is kept with the state. A restart goes on with it: a frozen time stays, and a moved one keeps its distance to the
real time. The start prints one line about it. A state reset or a changed `time` setting starts from the setting again,
and a copy of the state takes the time along. What a restart does with the moved dates is under [Situations](#situations).

### Jump or let time pass

`set` and `shift` jump. Work that became due runs once, at the new time. `advance` stops at each due task on the way. Of
one recurrence it runs at most `--max-runs` occurrences (default 100), skips the rest and runs it once more at the end.
The answer names the flows and jobs that were skipped. A dry run lists what is due until then, and of a recurrence only its
next occurrence: the later ones are planned when that one has run.

Nothing else replaces the state while an advance runs: a reset, an import, a preset and a dataset refresh answer
`TimeAdvancing`. When the runtime stops on the way, the state keeps the target, and what is left is due at the next start.
Changes that waited for the advance are then refused with `RuntimeClosing`. A task that takes longer than a minute goes on
beside the next ones.

Online, a Recurrence trigger also
[does not make up for missed runs](https://learn.microsoft.com/azure/logic-apps/concepts-schedule-automated-recurring-tasks-workflows).

You can go back in time. A recurring flow then waits for its next time from there. A wait that a flow already has, and
other dates in the data, stay as they are.

### What follows the server time

- Filters of Web API, FetchXML, SQL and Liquid that compare with now, Liquid `now`, Power Fx, flow expressions and
  JavaScript plug-ins.
- `createdon`, `modifiedon` and every other date that Mirage writes.
- Flow recurrences and waits, async and bulk jobs, and message queues.
- Portal sessions, invitations, codes, access and refresh tokens, and shared access signatures of the local storage.
- The lifetime of rows, such as the 28 days of flow run history. What expires in a jump ahead is deleted, and does not come
  back when you set the time back.
- The `Date` and `Expires` headers and the expiry of cookies. A browser counts both from the `Date` of the same answer.

### What keeps the real time

- Request time-outs, retry pauses, simulated delays and the `Retry-After` of
  [service protection limits](dataverse-api.md), because a client waits in real time.
- Logs and traces. While the time is moved they carry `serverTime` too.
- TLS certificates, file watching and evidence files.
- C# plug-ins, C# code of custom connectors and [Azure Functions](azure-functions.md): .NET has no supported way to change
  `DateTime.UtcNow` of a process from outside. The finding `SERVER_TIME_MOVED` reminds you. A plug-in finds the server
  time in `OperationCreatedOn` of its context.
- Service Bus client libraries and Azurite sign with the time of the computer, so their signatures are checked with it.
- The browser, unless you set [`pages: server`](#settings). In a Playwright test you can use `page.clock` instead.

A client library may refuse a token that its own clock finds expired or not yet valid. `tokens: real` keeps the dates of
tokens on the real time. Portal sessions follow the server time all the same.

### Several organizations

In a [tenant](toolkit-integration.md#several-organizations-behind-one-authority) every organization is a process with a
clock of its own, and it checks the authority's tokens with that clock. `mirage time` with `--config FILE` and without
`--site` therefore moves all running organizations together. The authority goes first, and the others get exactly its time.
Each organization runs its own due work in an `advance` and its own situation in an `apply`. The answer lists every
organization, and names those that do not run.

`--site NAME` changes one organization only, and so do its administration page, its HTTP route and `simulator.time`. When
its time is more than 5 minutes away from the authority, it refuses the authority's tokens. The finding
`AUTHORITY_TIME_DIFFERS` says so. Either move all together, or set `tokens: real` in every organization of the tenant.

Commands for the dates of records always change one organization, the default site or `--site`.
[Shared organizations](toolkit-integration.md#shared-organizations) are one runtime and have one time.

## Dates of records

A move changes the stored values in one transaction, as an operation of the platform: no plug-in, flow or audit row, and
`modifiedon` is not set by it. The rows get a new version, so ETags, change tracking, search and open pages notice.

| Move                                                   | Result                                                                      |
| ------------------------------------------------------ | --------------------------------------------------------------------------- |
| `records shift +3d`                                    | Every date moves by the duration. Without `--table`, in every table         |
| `records newest --column C --ago 10m` or `--at WHEN`   | The newest value of C lands there, and the others keep their distance       |
| `records at --column C --at WHEN` or `--ago 1h`        | Every chosen record gets that date. `--keep` moves its other dates along    |
| `records spread --last 24h` or `--from WHEN --to WHEN` | The records are spread over the window, by `--column` (default `createdon`) |

Choose records with `--table`, and for one table also with `--id` or `--filter` (OData or FetchXML).

**Columns.** A move takes every date column of the record, `createdon` and `modifiedon` included. It leaves birth dates
and other dates of a person's life, calculated columns and what `exclude` or `--exclude` names. A date of a person's
life moves when you name its column yourself; a column that the platform calculates is refused. Values that have only a
day move by whole days.

**Tables.** Without a name, a move leaves the tables of the platform, such as metadata, solutions, jobs and users.

**History.** Notes, activities, audit rows, queue items, posts, SLA instances and process stages move with their record when
its `createdon` moves. `--no-history` leaves them.

**Values.** Days, months and years keep the time of day in the zone, also when the clocks change. A date-only column moves by
whole days: `+36h` moves it by one day. A `scheduledstart` never passes its `scheduledend`. A date outside 1753 to 9999 is
refused with its table, record and column, and then nothing moves.

**No end date.** `9999-12-31`, with any time of day, stands for "never": every move leaves it, and the answer counts these dates
as `never`, without those in audit rows. Only `records at` for that column replaces it. A move that sets a date there, or in an
empty column, is refused when a `scheduledstart` would then be after its `scheduledend`.

**Alternate keys.** One month after 29, 30 and 31 January is always 28 February. When a move or an undo would give two records
the same alternate key, it is refused with the table, the key and the records (`DuplicateKey`), and nothing moves. A dry run
says so too. The daily move of `asOf` then leaves the dates as they are, and the finding `RECORD_DATES_NOT_MOVED` says why.

**Limits.** A move works in one step, and other requests wait: 200,000 records with three dates each took 7 seconds on a
developer machine and 29 MB in the state. A client with a delta link may have to start a full sync. Rows of an elastic table
expire by their `modifiedon`, so a move back can make them expire. Files and queued messages keep their times.

### Undo

Every step has an ID (`m1`, `m2`) and is kept with the state until you undo it or reset the state. Undo gives back the
exact dates from before. A value that somebody changed since stays as it is, and a deleted record stays deleted; the
answer counts both. Moves of different dates can be undone in any order. When a newer move changed the same dates, undo
that one first, or all with `--all`. An ID together with `--all` is refused. The moves are part of the state: a copy or an
export has them, and a preset or dataset that replaces records drops them for these records.

The daily move of `asOf` is not in this list. A moved record that `asOf` keeps fresh goes on with the days, and undo then gives
the date that `asOf` says for that day.

## Situations

```yaml
mirage:
  time:
    situations:
      quarter-end: { server: '2026-12-31T16:00:00Z' }
      outage:
        records:
          - { tables: [x_error], newest: { column: createdon, ago: 10m } }
          - { tables: [x_request], filter: 'statecode eq 0', spread: { last: 24h } }
    situation: outage # start a new state with it
```

`mirage time apply NAME` applies one. A state starts with the one that `time.situation` names, that a
[startup profile](data-packs.md) names as `timeSituation`, or that the startup preset names as `timeSituation`; the
settings win over the preset. A data pack can declare `time.situations` too. A situation of the project replaces a pack's
situation of the same name.

A situation moves the dates of a state once, when the state starts with it, and it is one move in `time records`:

- **The next starts** change nothing. That is also so with `presetMode: always`: the rows that the preset stores again get
  the dates that they had after the first start, without the moves that you made since. Rows that are new in a preset or a
  dataset get their move as if they had been there at the first start, and so does a date that the preset changed. A
  `{ $time: … }` date that the situation moves is worked out once, at the first start. Rows that people add later are not
  moved.
- **A DATA file that you put back**, for example with Git, keeps the dates in it, although `time records` still lists the
  move. Reset the state to move them again.
- **Another situation, changed moves in it, or none:** the start first takes back the moves of the one before and those that
  you made after it. Moves that you made before it stay.
- **When that is refused**, for example because of an [alternate key](#dates-of-records), the state keeps the earlier
  situation and its time. The finding `RECORD_DATES_NOT_MOVED` says why, and every start tries again. When the settings name
  the earlier situation again, the state goes on with it.
- **A table in a DATA file of a pack** gets its moved dates in that file too, unless the runtime is in dry run.
- **An import** settles the imported state in the same way, at once. A state that has the situation already keeps its dates.
- **A preset with a `timeSituation`** that you apply is applied with it or not at all. Other presets and dataset refreshes in
  a running runtime do not move the dates of their rows; the next start does it only for rows that it stores itself.
- **`time reset`** takes back your moves. When one of them lies under the move of the situation, it takes back both and
  applies the situation again. A dry run of that is refused inside a transaction of the store (`TransactionOpen`).

## Settings

`mirage.time` of a catalogue site has these keys, all optional. A project file has the same keys under a top-level `time:`.

| Key          | Meaning                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------- |
| `server`     | The time a new state starts with: a [time](#writing-a-time), or `{ at, frozen: true }`                          |
| `zone`       | The time zone for days, months and wall times, such as `Europe/Berlin`. Default: the offset of the organization |
| `tokens`     | `server` (default), or `real`: tokens keep the time of the computer                                             |
| `pages`      | `real` (default), or `server`: `Date` in the portal and model-driven pages gives the server time                |
| `asOf`       | The date the data was written for, or `{ date, apply }` with `start` (default), `seed` or `never`               |
| `exclude`    | Date columns that no move takes: `birthdate`, or `x_task.x_signedon` for one table                              |
| `situations` | Named [situations](#situations)                                                                                 |
| `situation`  | The one to start with                                                                                           |

With `pages: server`, an open page follows a change without a reload. Timers of the page run in real time. Pages of code
apps, canvas apps and your own web servers keep the time of the browser.

A program that passes its own `clock` to `createSimulator` keeps control of the time. `time.set` and the other changes of
the server time then answer `ClockOwnedByCaller`; record moves still work.

## From a test

For asynchronous plug-in steps with a start delay, see
[a test with its own clock](dataverse-plugins.md#test-asynchronous-steps-with-your-own-clock).

```js
const simulator = await createSimulator({ projectFile: './mirage.project.yml' });
await simulator.time.set('2026-12-31T22:00:00Z', { frozen: true });
await simulator.time.records({ tables: ['x_request'], newest: { column: 'createdon', ago: '5m' } });
const { change } = await simulator.time.advance('1mo', { maxRuns: 20 });
console.log(change.ran, change.skipped);
await simulator.time.reset();
```

| Method                                             | Same as                                 |
| -------------------------------------------------- | --------------------------------------- |
| `status()`                                         | `mirage time`                           |
| `set(at, { frozen })`, `shift(by)`                 | `time set`, `time shift`                |
| `freeze()`, `resume()`, `advance(by, { maxRuns })` | `time freeze`, `resume`, `advance`      |
| `records(moves, { label })`                        | `time records …`, with one move or more |
| `undo({ id })`, `undo({ all: true })`              | `time records undo`                     |
| `apply(name)`                                      | `time apply`                            |
| `reset({ server, records })`                       | `time reset`                            |
| `onChange(listener)`                               | Only here: called after each change     |

Every change takes `{ dryRun: true }` and answers `{ status, change }`. One request takes at most 100 moves and a `label` of
200 characters. `connectRuntime()` has the same methods without `onChange`. `GET /_sim/api/time` answers the status, and `POST /_sim/api/time` takes
`{ "action": "set", "at": "+3d", "frozen": true }` with the names above. An error has a `code`: `InvalidTime`,
`InvalidMove`, `TableNotFound`, `ColumnNotFound`, `RecordNotFound`, `SituationNotFound`, `MoveNotFound`,
`MoveOverlapped`, `NothingToUndo`, `DateOutOfRange`, `DuplicateKey`, `ClockOwnedByCaller`, or
`TimeAdvancing` while an advance runs.
