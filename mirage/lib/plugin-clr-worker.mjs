import { workerData } from 'node:worker_threads';
import { send } from './plugin-clr-worker-monitor.mjs';
import { startClrHost } from './plugin-clr-worker-host.mjs';

let timer;
const host = startClrHost({
  onMessage(message) {
    // The step's time starts when the host can serve it.
    if (message.kind === 'ready') timer ??= host.deadline(workerData.timeout);
    if (['result', 'failure'].includes(message.kind)) host.stop(message);
    else send(message);
  },
  onCommand(message) {
    if (message.kind === 'rpc-answer') host.answer(message);
    else if (message.kind === 'cancel')
      host.stop({ kind: 'failure', code: 'LocalPluginCancelled', message: 'CLR execution was cancelled.' });
  },
  onStop(message) {
    clearTimeout(timer);
    if (message) send(message);
  },
});
host.invoke(workerData.input);
