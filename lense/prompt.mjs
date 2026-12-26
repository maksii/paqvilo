// Small terminal picker, used by `--pick` and `paqvilo use`.
import readline from 'node:readline/promises';

/**
 * @param {string} title
 * @param {Array<{value: string, hint?: string}>} items
 * @param {string} [current] value preselected by pressing Enter
 * @param {string} option the command-line option that names the value instead, e.g. --site
 * @returns {Promise<string>} the chosen value
 */
export async function choose(title, items, current, option) {
  if (!items.length) throw new Error(`${title}: nothing to choose from`);
  if (items.length === 1) return items[0].value;
  const fallback = items.some((i) => i.value === current) ? current : items[0].value;
  if (!process.stdin.isTTY) {
    throw new Error(`${title}: cannot ask here (no interactive terminal). Name it instead, e.g. ${option} ${fallback}`);
  }
  const width = Math.max(...items.map((i) => i.value.length));
  console.log(`\n${title}`);
  items.forEach((item, i) => {
    console.log(
      `  ${String(i + 1).padStart(2)}  ${item.value.padEnd(width)}  ${item.hint ?? ''}${item.value === current ? '   (current)' : ''}`,
    );
  });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question(`number or name [${fallback}]: `)).trim();
      if (!answer) return fallback;
      const byNumber = /^\d+$/.test(answer) ? items[Number(answer) - 1] : null;
      const byName = items.find((i) => i.value.toLowerCase() === answer.toLowerCase());
      if (byNumber || byName) return (byNumber ?? byName).value;
      console.log(`  "${answer}" is not in the list`);
    }
  } finally {
    rl.close();
  }
}

function environmentHint(environment) {
  const url = URL.parse(environment.url);
  const query = url?.search ? '?[redacted]' : '';
  const location = url ? `${url.origin}${url.pathname}${query}` : '[redacted URL]';
  return location + (environment.caution ? '   CAUTION: real data' : '');
}

/** Only an explicit --pick asks about profiles. Leave the normal no-profile flow alone. */
export async function pickSourceProfile(catalogue, selection) {
  if (selection.project || selection['source-profile'] !== undefined) return;
  const site = catalogue.sites[selection.site];
  const profiles = Object.entries(site.sourceProfiles ?? {});
  if (!profiles.length) return;
  const environment = selection.url ? null : site.environments[selection.env];
  const current = environment?.sourceProfile ?? site.sourceProfile ?? 'default';
  const items = profiles.map(([value, profile]) => ({
    value,
    hint: Object.entries(profile)
      .map(([component, spec]) => `${component}: ${spec.branch ?? spec.worktree ?? spec.repo}`)
      .join(', '),
  }));
  items.unshift({ value: 'default', hint: 'Use original paths' });
  selection['source-profile'] = await choose('Which sources for this launch?', items, current, '--source-profile');
}

/** Asks for site and environment; values already given (command line) are not asked again. */
export async function pickSiteAndEnv(catalogue, given = {}, current = {}, { allowStandalone = false } = {}) {
  const sites = Object.entries(catalogue.sites);
  const site =
    given.site ??
    (await choose(
      'Which site?',
      sites.map(([name, s]) => ({ value: name, hint: s.source ?? '' })),
      current.site,
      '--site',
    ));
  const chosen = catalogue.sites[site];
  if (!chosen) throw new Error(`Unknown site "${site}". Known sites: ${sites.map(([n]) => n).join(', ')}`);
  const { mirageOnlySite, noEnvironments } = await import('./config.mjs');
  if (allowStandalone && !given.env && mirageOnlySite(chosen)) return { site };
  if (!Object.keys(chosen.environments).length) throw new Error(noEnvironments(site, catalogue.configFile));
  const env =
    given.env ??
    (await choose(
      `Which environment of ${site}?`,
      Object.entries(chosen.environments).map(([name, e]) => ({
        value: name,
        hint: environmentHint(e),
      })),
      current.site === site && Object.hasOwn(chosen.environments, current.env) ? current.env : chosen.defaultEnv,
      '--env',
    ));
  if (!chosen.environments[env])
    throw new Error(
      `Unknown environment "${env}" for site "${site}". Known: ${Object.keys(chosen.environments).join(', ')}`,
    );
  return { site, env };
}
