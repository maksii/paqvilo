// What a `mirage stop --port` leaves listening there. The selectors can name other sources, another catalogue or another
// repository than the start had; a runtime they do not confirm is never stopped, so the stop has to say that it runs.
import { identifyMirage } from './mirage-identity.mjs';
import { listenerPort } from './stop-command.mjs';

const ANSWER_TIMEOUT_MS = 5000;

const listensOn = (entry, port) =>
  [entry.url, ...(entry.portals ?? []).map((portal) => portal.url)].some((url) => url && listenerPort(url) === port);

/**
 * The toolkit runtime that still serves `port`, as a sentence with its address, sources and the way to stop it, or null.
 * `recorded` are the ownership records the stop read and did not remove as stale. A runtime recorded elsewhere, or a
 * foreground one, is found by asking the address; a server that is no Mirage is none of the toolkit's.
 */
export async function runtimeLeftOnPort(port, { recorded, alive, stopCommand, identify = identifyMirage }) {
  if (port === undefined || Number(port) === 0) return null;
  const wanted = String(Number(port));
  const address = `http://127.0.0.1:${wanted}`;
  const answer = await identify(address, { timeout: ANSWER_TIMEOUT_MS });
  const identity = answer.state === 'mirage' ? answer.identity : null;
  // A runtime that is starting, hung or shutting down does not identify itself: its record still says what it is. A record
  // says nothing once the port is free or another program answers there; its PID can then belong to anything.
  const silent = answer.state === 'no-answer' && answer.detail !== 'ECONNREFUSED';
  if (!identity && !silent && !answer.perhapsMirage) return null;
  const onPort = recorded.filter((entry) => listensOn(entry, wanted) && alive(entry.pid));
  const entry = identity ? onPort.find((item) => item.pid === identity.instance.pid) : onPort[0];
  if (entry) {
    const sources = entry.sourceDir ?? entry.project ?? 'no source folder';
    return `Mirage pid ${entry.pid} at ${address} still runs from ${sources} and was not stopped, because the options given do not select it. Stop it with ${stopCommand(entry)}`;
  }
  if (!identity) return null;
  const folder = identity.sources?.folder ?? identity.project?.folder;
  const from = folder ? ` from a source folder named ${folder}` : '';
  return `Mirage pid ${identity.instance.pid} at ${address} still runs${from} and was not stopped: this selection has no record of it. Stop it with the --config or --project of its start, from the folder of that start, or with Ctrl+C in the terminal of a foreground runtime.`;
}
