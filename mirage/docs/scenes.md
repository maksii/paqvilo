# Scenes

A scene runs a script from a trusted [data pack](data-packs.md) while you keep using Mirage. A preset sets up the
data. A persona scenario selects a visitor and a starting page. A scene performs actions over time, each as the local
user selected by the script. You can edit a record in the browser while other users create or change records.

## Try it

In the [demo project](../../examples/project/README.md), try **One editor** (`solo`) with the default data.
For ten concurrent editors, apply **Team account workspace** (`example-team`) in a disposable workspace, then
start **Busy office** (`busy-office`). Applying the preset replaces the current data.
If you already have an older demo, use [a fresh demo folder](../../docs/demo.md#work-alongside-ten-editors)
to get the new pack without replacing your edits.

- In the Lense browser attached to local Mirage, open **Tweaks** and choose a scene under **Scenes**.
- On the local administration page, open **Data → Scenes** (`/_sim/#scenes`). Each card shows the pack, script
  description and most recent run. You can leave the page while a scene runs.
- From another terminal use the runtime's local address. Replace the example port with the port Mirage printed.

```sh
paqvilo mirage scene list --origin http://127.0.0.1:4100
paqvilo mirage scene start busy-office --origin http://127.0.0.1:4100
paqvilo mirage scene status busy-office --origin http://127.0.0.1:4100 --json
paqvilo mirage scene stop busy-office --origin http://127.0.0.1:4100
```

Stop requests cancellation. Completed changes remain and an in-flight request may already have committed. Restart
runs the script from the beginning on the current data. Use a fresh preset if you need the starting state again.
Separate scenes can run together. Starting the same scene twice while it is active returns 409.

## Write a scene

Add a `scenes` property to your [registered pack](data-packs.md#register-a-pack) and restart Mirage. The following
example uses an invented Power Pages table. Supply ten active contact IDs from your fixtures. Enable the table and
columns for the portal Web API and grant those contacts the permissions to create, associate and edit their own tasks.

```js
export function taskScenes(contactIds) {
  return {
    'task-shift': {
      name: 'Task shift',
      description: 'Each contact creates a task, then marks it as reviewed.',
      async run({ actor, wait, progress }) {
        let done = 0;
        const total = contactIds.length * 2;
        progress(0, total, 'Starting work');
        await Promise.all(
          contactIds.map(async (contactId, index) => {
            const user = actor(contactId);
            const created = await user.post('/_api/x_tasks', {
              x_name: 'Draft',
              'x_contact@odata.bind': `/contacts(${contactId})`,
            });
            const id = created.headers.get('entityid');
            progress(++done, total, 'Created a task');
            await wait(2000 + index * 500);
            await user.patch(`/_api/x_tasks(${id})`, { x_name: 'Reviewed' });
            progress(++done, total, 'Reviewed a task');
          }),
        );
      },
    },
  };
}
```

Set `scenes: taskScenes(contactIds)` in the pack. Scene IDs are unique across matching packs. Names and descriptions
are optional. A handler can read data, branch, loop and run actors concurrently. Await the work you start. The runtime
ends the actor sessions for that run when the handler finishes, fails or receives a stop.

- `actor(id)` opens an independent local user session. On Power Pages use a contact ID and paths under `/_api/`.
  Requests carry the local-only flag, so the portal bridge refuses forwarding even if the mode changes during a run.
  On standalone hosts enable Dataverse and use an active interactive system user ID and `/api/data/v9.2/` paths.
  Long-running scripts can open a new actor when a delegated Dataverse token expires.
- `get(path)`, `post(path, object)`, `patch(path, object)` and `delete(path)` return a Fetch response and throw on
  non-success status. Use `fetch(path, { method, headers, body })` to inspect an expected refusal or send an ETag.
  Supported methods are GET, POST, PUT, PATCH and DELETE. Headers may include Accept, Content-Type, If-Match,
  If-None-Match and Prefer. The runtime supplies authentication and rejects redirects.
- `progress(completed, total, message)` publishes whole counts and up to 500 characters of optional text. Pass
  `progress(0, 0, message)` for work of unknown size. Keep progress and descriptions free of personal information and secrets.
- `wait(ms)` waits in real time and rejects when stopped. Use the supplied `signal` with other asynchronous work.
  Stop is cooperative. A synchronous loop blocks the runtime. Pack modules execute as trusted Node.js code with
  the process's permissions. Use the supplied actors for local requests and register only code you trust.

## From a test or tool

```js
const { scene } = simulator.scenes.start('busy-office');
const snapshot = simulator.scenes.list();
simulator.scenes.stop(scene.id, scene.run.runId);
```

The [testing client](../../docs/public-api.md) exposes the same methods as promises. The
[administration API](sim-administration.md) exposes `GET /_sim/api/scenes` returning `{ scenes }` and two POSTs
returning `{ scene }`. Use the administration token in `x-sim-csrf` and a JSON body of `{}` for
`/_sim/api/scenes/<id>/start` or `{ "runId": "…" }` for `/_sim/api/scenes/<id>/stop`. Only registered IDs can run.
The CLI accepts `--run-id` to stop a specific run. A stop for a superseded run returns 409. For a conditional
start send `{ "expectedRunId": "…" }` with the last run ID you saw, or `null` for a scene that has never run.
If another run intervened, Mirage returns 409. Both interfaces in the browser use this check.

Each scene reports `id`, `packId`, `name`, `description` and `run`. Before the first start, `run` is null. After a
start it holds `runId`, `startedAt`, `finishedAt`, `completed`, `total`, `message` and a status of `running`,
`stopping`, `stopped`, `completed` or `failed`. Errors from pack code are kept out of the response. Check the local
Activity view for failed requests. Only the last run of each scene is held in memory. Runtime shutdown requests
cancellation and allows up to one second for cleanup. Restarting Mirage clears run status.
