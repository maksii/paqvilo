// A runtime of its own process with a warmed CLR plug-in host: node clr-runtime-process.mjs <options file> <GET URL>.
// Prints the URL-fetching plug-in's note, which ends with the process ID of the host.
import fs from 'node:fs/promises';
import path from 'node:path';
import { registerRuntimeShutdown } from '../../lib/runtime-shutdown.mjs';
import { createSimulator } from '../../server.mjs';

const [file, target] = process.argv.slice(2);
const app = await createSimulator(JSON.parse(await fs.readFile(file, 'utf8')));
registerRuntimeShutdown({ close: () => app.close(), discovery: path.join(path.dirname(file), 'none.json') });
const response = await fetch(app.url + '/_api/fx_widgets', {
  method: 'POST',
  headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
  body: JSON.stringify({ fx_title: 'pid ' + target }),
});
console.log(response.ok ? app.store.snapshot().tables.fx_widget.at(-1).fx_note : await response.text());
