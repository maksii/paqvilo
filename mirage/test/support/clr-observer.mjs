import { createOrganizationBackend } from '../../lib/organization-backend.mjs';
import { pluginCatalogue } from '../../lib/exported-plugins.mjs';
import { createScheduler } from '../../lib/runtime-clock.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';

// Every step runs the suite's compiled observer. Drain queued steps before the suite reads its observer log.
export async function startClrObserver(t, store, steps, runtime) {
  const scheduler = createScheduler({ clock: store.clock, manual: true });
  const runtimes = new Map(steps.map((entry) => [entry.id, runtime]));
  const descriptors = new Map(steps.map((entry) => [entry.id, runtime.descriptor]));
  const items = pluginCatalogue({
    plugins: { steps },
    runtimes,
    descriptors,
    overrides: Object.fromEntries(steps.map((entry) => ['plugin-step:' + entry.id, { mode: 'clr' }])),
  });
  const backend = await createOrganizationBackend({ store, items: () => items, runtimes, descriptors, scheduler });
  ownedFixture(t).add(() => backend.close());
  return async () => {
    await scheduler.runDue();
    await backend.asyncPluginRunner.drain();
  };
}
