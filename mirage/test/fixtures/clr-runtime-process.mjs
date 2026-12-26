// A runtime of its own process with a warmed CLR plug-in host: node clr-runtime-process.mjs <GET URL>, with the options as
// JSON on standard input. Prints the URL-fetching plug-in's note, which ends with the process ID of the host.
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { registerRuntimeShutdown } from '../../lib/runtime-shutdown.mjs';
import { createSimulator } from '../../server.mjs';

const target = process.argv[2];
const options = await json(process.stdin);
const app = await createSimulator(options);
registerRuntimeShutdown({ close: () => app.close(), discovery: path.join(path.dirname(options.sourceDir), 'none.json') });
const response = await fetch(app.url + '/_api/fx_widgets', {
  method: 'POST',
  headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
  body: JSON.stringify({ fx_title: 'pid ' + target }),
});
console.log(response.ok ? app.store.snapshot().tables.fx_widget.at(-1).fx_note : await response.text());
