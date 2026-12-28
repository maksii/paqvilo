// The cloud flow cases of the upstream-* suites: a recorded definition with an HTTP request trigger, called through the
// callback URL the simulator issues, on a clock that moves only when a case waits. The recorded flow held every case in one
// Switch; each case has the actions of its own branch. The capture converter uses the projections below, so both sides
// read an answer the same way.
//   { lane: 'response', definition, body }           the HTTP answer: status, content type and text
//   { lane: 'actions', definition, body, served }    the values the Response lists; `served` is the content type and text the
//                                                    Http action's address answers, or one of them for each path
//   { lane: 'child', definition, body, children }    the same for a flow that calls child flows (`children`, by workflow id)
//                                                    or reads their answers with Http actions (`served`)
//   { lane: 'delay', definition, body, now }         the status of the HTTP answer, the Delay until action `D` and the seconds
//                                                    it took; `now` is the time of the request
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createSimulator } from '../../server.mjs';
import { createScheduler, fixedClock } from '../../lib/runtime-clock.mjs';
import { makeTemporaryDirectory, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { upstreamId } from './upstream-fixture-site.mjs';

const FLOW = upstreamId(9101);
/** The ids the child flows of a case have. */
export const CHILD_FLOWS = [upstreamId(9102), upstreamId(9103)];
/** The address the recorded Http actions read, answered by a local server. */
export const SERVED_ORIGIN = 'https://contoso.example/';

/**
 * What actions() says about one action. Its times, tracking ids, inputs and the copies of its status and message (`code`,
 * `messageTemplate`, `failureCause`) belong to the run history, which is not compared.
 */
export const projectAction = ({ status, outputs, error }) => ({
  status,
  outputs: outputs ?? null,
  error: error ? { code: error.code, message: error.message } : null,
});
/** What result() says about a loop: for each action in it the result of every turn. */
const projectTurns = (entries) =>
  Object.fromEntries(entries.map((entry) => [entry.name, entry.outputs.map(projectAction)]));
function projectValue(source, value) {
  if (source.startsWith('@actions(')) return projectAction(value);
  return source.startsWith('@result(') ? projectTurns(value) : value;
}
/** The values a Response lists, where actions('…') is an action result and result('…') those of the actions in a loop. */
export function projectValues(definition, body) {
  const [response] = Object.values(definition.actions).filter((action) => action.type === 'Response');
  return Object.fromEntries(
    Object.entries(response.inputs.body).map(([name, source]) => [name, projectValue(source, body[name])]),
  );
}
/**
 * The same values, with the headers of a child flow's answer cut down to their content type: the others are its length and
 * the ids of the child's run. Headers are the object that has a content type, whatever its letter case.
 */
export function projectChildValues(definition, body) {
  const cut = (value) => {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(cut);
    const entries = Object.entries(value),
      type = entries.filter(([name]) => name.toLowerCase() === 'content-type');
    return Object.fromEntries(type.length ? type : entries.map(([name, member]) => [name, cut(member)]));
  };
  return cut(projectValues(definition, body));
}

const lanes = {
  async response(host, input) {
    const { status, contentType, text } = await host.call(input);
    return { status, contentType, text };
  },
  async actions(host, input) {
    const { status, text } = await host.call(input);
    return { status, values: status === 200 ? projectValues(input.definition, JSON.parse(text)) : null };
  },
  async child(host, input) {
    const { status, text } = await host.call(input);
    return { status, values: status === 200 ? projectChildValues(input.definition, JSON.parse(text)) : null };
  },
  async delay(host, input) {
    const { status, text } = await host.duringWaits(host.call(input));
    let answer = JSON.parse(text);
    // An answer that came before the run ended names the run, and its history has the action.
    if (status === 202) answer = (await host.finished(answer.runId)).journal.D;
    return { status, action: projectAction(answer), waited: (host.now() - Date.parse(input.now)) / 1000 };
  },
};

async function openFlowHost() {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-replay-flow-'));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await fs.writeFile(path.join(directory, name), text);
  };
  let served;
  const server = http.createServer((request, response) => {
    const { contentType, text } = served[request.url] ?? served;
    response.writeHead(200, { 'Content-Type': contentType });
    response.end(text);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const clock = fixedClock(),
    scheduler = createScheduler({ clock, manual: true });
  let app;
  const close = async () => {
    await app?.close();
    scheduler.close();
    await new Promise((resolve) => server.close(resolve));
    await removeFixtureDirectory(directory);
  };
  const flows = [FLOW, ...CHILD_FLOWS];
  const flow = (id, definition) => {
    if (!flows.includes(id)) throw new Error(`The replay has no flow ${id}`);
    return write(`Workflows/${id}.json`, JSON.stringify({ properties: { definition } }));
  };
  try {
    await write(
      'Other/Solution.xml',
      '<ImportExportXml><SolutionManifest><UniqueName>InventedFlows</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    );
    for (const id of flows) {
      await write(
        `Workflows/${id}.json.data.xml`,
        `<Workflow WorkflowId="${id}" Name="Invented flow"><StateCode>1</StateCode></Workflow>`,
      );
      await flow(id, { triggers: {}, actions: {} });
    }
    app = await createSimulator({
      runtime: { kind: 'dataverse-api' },
      solutionRoots: [directory],
      projectRoot: directory,
      port: 0,
      watch: false,
      clock,
      scheduler,
      initial: {
        version: 1,
        simulator: { operations: Object.fromEntries(flows.map((id) => [`cloud-flow:${id}`, { mode: 'exported' }])) },
      },
      connections: {
        http: {
          connector: 'http',
          provider: 'http',
          settings: { rewrites: { [SERVED_ORIGIN]: `http://127.0.0.1:${server.address().port}/` } },
        },
      },
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    });
  } catch (error) {
    await close();
    throw error;
  }
  const administer = async (method, target) => {
    const response = await fetch(`${app.url}/_sim/api/${target}`, { method, headers: { 'x-sim-csrf': app.csrf } });
    return response.json();
  };
  const runs = async (id = '') => administer('GET', `flow-runs${id && `/${id}`}`);
  // The clock goes to the moment the run waits for and not past it.
  const passWait = ({ wait }) => scheduler.advance(Math.max(0, Date.parse(wait.until) - clock.now()));
  return {
    close,
    now: clock.now,
    /** The answer of a call whose caller may have to wait for the run: a wait of the run passes while the call is open. */
    async duringWaits(call) {
      let open = true;
      const answer = call.finally(() => {
        open = false;
      });
      while (open) {
        const waiting = (await runs()).find((run) => run.status === 'Waiting');
        if (open && waiting) await passWait(waiting);
        await Promise.race([answer.catch(() => {}), setImmediate()]);
      }
      return answer;
    },
    async call(input) {
      served = input.served;
      if (input.now) clock.set(Date.parse(input.now));
      await flow(FLOW, input.definition);
      for (const [id, definition] of Object.entries(input.children ?? {})) await flow(id, definition);
      await app.reload();
      const { url } = await administer('POST', `flow-triggers/${FLOW}/callback-url`);
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input.body),
      });
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        text: await response.text(),
      };
    },
    /** The run once its wait is over. */
    async finished(runId) {
      const run = await runs(runId);
      if (run.wait) await passWait(run);
      return runs(runId);
    },
  };
}

/** One session for a case file: one simulator whose flow is the definition of the case. */
export async function openUpstreamFlowReplay() {
  const host = await openFlowHost();
  return { run: (input) => lanes[input.lane](host, input), close: host.close };
}
