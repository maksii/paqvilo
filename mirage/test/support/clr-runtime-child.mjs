// A runtime in its own process, for a test that kills it: starts with the options of the first message, creates one row and
// answers its x_name.
import { createSimulator } from '../../server.mjs';

process.once('message', async ({ row, ...options }) => {
  const app = await createSimulator(options);
  await app.store.create('x_item', row, { admin: true });
  process.send(app.store.tableRows('x_item').at(-1).x_name);
});
