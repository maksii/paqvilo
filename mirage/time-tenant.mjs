// The server time of all organizations of a tenant (docs: toolkit-integration.md, several organizations behind one
// authority). Each is a process with a clock of its own, and an organization checks the authority's tokens with its own
// clock, so one command moves them all. `--site` names one organization and changes only that one.
import { connect } from './operations-command.mjs';

const ALL = new Set(['set', 'shift', 'freeze', 'resume', 'advance', 'apply', 'reset']);

/** Whether a request concerns the time of the whole tenant. The dates of records belong to one organization. */
export const movesTenant = (request) =>
  !request || (ALL.has(request.action) && !(request.action === 'reset' && request.server === false));

/** The tenant that these options stand for, or null: `--site`, `--origin` and `--project` name one runtime. */
export async function selectedTenant(selection) {
  if (selection.site || selection.origin || selection.project) return null;
  const { tenantOf } = await import('./lib/site-runtime.mjs');
  try {
    return tenantOf(selection);
  } catch (error) {
    // Without a catalogue here, connect() finds the runtime or says what is missing.
    if (selection.config) throw error;
    return null;
  }
}

async function members({ sites, authority }, selection) {
  const ordered = [authority, ...sites.filter((site) => site !== authority)];
  const found = await Promise.all(
    ordered.map(async (site) => {
      try {
        const client = await connect({ ...selection, site });
        return { site, origin: client.origin, client, before: await client.time.status() };
      } catch (error) {
        return { site, error };
      }
    }),
  );
  const running = found.filter(({ client }) => client);
  if (!running.length) throw found[0].error;
  return { running, stopped: found.filter(({ client }) => !client).map(({ site }) => site) };
}

const sameTime = (a, b) =>
  a.frozen === b.frozen && (a.frozen ? a.server === b.server : Math.abs(a.offsetMs - b.offsetMs) < 1000);
/** The request that gives a runtime exactly the time that `status` shows. */
const following = ({ frozen, server, offsetMs }, dryRun) => ({
  action: 'set',
  ...(frozen ? { at: server, frozen } : { offsetMs }),
  ...(dryRun ? { dryRun } : {}),
});

/** The members that carry out the request itself: each has its own situations, settings and due work. */
function makersOf(running, { action, situation }) {
  if (action === 'advance' || action === 'reset') return running;
  const declaring = action === 'apply' ? running.filter(({ before }) => before.situations.includes(situation)) : [];
  return declaring.length ? declaring : running.slice(0, 1);
}

function partlyDone(done, error) {
  if (!done.length) return error;
  const reason = error.response?.error?.message ?? error.message;
  return new Error(
    `Only ${done.join(', ')} changed the time; the others did not: ${reason} Run the command again, or paqvilo mirage time reset.`,
    { cause: error },
  );
}

/** One change for all: the first member makes it, and the others get the time that it has then. */
async function changeAll(running, request) {
  const { action, dryRun } = request;
  const makers = makersOf(running, request);
  // What a member refuses is known before the first one changes.
  for (const member of makers) await member.client.time.request({ ...request, dryRun: true });
  for (const { site, before } of running)
    if (!before.controlled)
      throw new Error(`Site ${site} has a clock of its own, which only the program that started it can change.`);

  const [first, ...rest] = [...makers, ...running.filter((member) => !makers.includes(member))];
  const done = [];
  try {
    Object.assign(first, await first.client.time.request(request));
    done.push(first.site);
    const moved = action !== 'reset' && !(action === 'apply' && sameTime(first.before, first.status));
    for (const member of rest) {
      if (makers.includes(member)) Object.assign(member, await member.client.time.request(request));
      member.status ??= member.before;
      if (moved && !sameTime(member.status, first.status)) {
        const { status, change } = await member.client.time.request(following(first.status, dryRun));
        Object.assign(member, { status, change: member.change ?? change });
      }
      done.push(member.site);
    }
  } catch (error) {
    throw partlyDone(done, error);
  }
}

/** `{ tenant, authority, sites: [{ site, origin, status, change? }], stopped, differ }` of one request, or of a look (null). */
export async function tenantTime(tenant, selection, request) {
  const { running, stopped } = await members(tenant, selection);
  if (request) await changeAll(running, request);
  const sites = running.map(({ site, origin, before, status = before, change }) => ({
    site,
    origin,
    status,
    ...(change ? { change } : {}),
  }));
  return {
    tenant: tenant.id,
    authority: tenant.authority,
    sites,
    stopped,
    differ: sites.filter(({ status }) => !sameTime(status, sites[0].status)).map(({ site }) => site),
  };
}
