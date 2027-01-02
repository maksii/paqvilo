// What the corrections of a site make of one deployment profile, for the comparisons: a difference that a correction
// already closes is no open one. It applies the corrections as a start does and changes nothing.
import { correctionRows } from './corrections-report.mjs';
import { notSelected } from './corrections-apply.mjs';
import { createdIdOf, selectsProfile } from './corrections.mjs';
import { correctionStage } from './corrections-targets.mjs';
import { loadPortalProfile, withCorrectedSolution, withDefinedVariables } from './deployment-profiles.mjs';
import { importProfiledPortal } from './profiled-portal.mjs';

/**
 * The profile `profile` (null: the export alone) of `config` with the corrections of `inputs`: `{ records, variables,
 * entries }`, null without a corrections file. `records` are the corrected ones of the portal, or null when no entry
 * changes one, `variables` maps the lower-cased name of a corrected variable to `{ value, id }`, and `entries` has a
 * row with its `status` for each entry that is for this profile. `error` says why the corrections cannot be used.
 */
export async function correctedProfile(config, profile, { inputs, sources, solutions }) {
  const { corrections, sourceDir, facts } = inputs;
  if (!corrections?.files.length) return null;
  try {
    const active = await loadPortalProfile({ deploymentProfiles: config, corrections }, { profile });
    const plan = active.corrections;
    const stages = new Set(
      plan.entries.filter((entry) => !notSelected(entry, plan)).map((entry) => correctionStage(entry)),
    );
    const corrected = await withSolution(active, solutions, stages);
    const portal =
      sourceDir && stages.has('portal')
        ? await importProfiledPortal(sourceDir, corrected, { ...facts, sources })
        : null;
    const forProfile = new Map(
      plan.entries.filter((entry) => selectsProfile(entry, config, profile)).map((entry) => [entry.id, entry]),
    );
    const entries = correctionRows(plan, { portal, variables: corrected.variableCorrections })
      .filter(({ id }) => forProfile.has(id))
      .map((row) => ({ ...row, ...createdIdOf(forProfile.get(row.id)) }));
    const applied = entries.filter(({ status }) => status === 'applied');
    return {
      records: portal?.records ?? null,
      variables: correctedVariables(applied, corrected),
      entries,
    };
  } catch (error) {
    return { records: null, variables: new Map(), entries: [], error: error.message };
  }
}

/** The active profile with the corrections of variables, and in `definitions` the variables that then exist. */
async function withSolution(active, solutions, stages) {
  if (!solutions || !(stages.has('variables') || stages.has('solution'))) return active;
  const { scan, environmentVariables } = solutions;
  const corrected = stages.has('solution') ? await withCorrectedSolution(active, scan) : scan;
  if (corrected === scan)
    return { ...withDefinedVariables(active, environmentVariables), definitions: environmentVariables };
  const { buildSolutionSchema } = await import('./solution-schema.mjs');
  const definitions = buildSolutionSchema(corrected, {}).environmentVariables;
  return { ...withDefinedVariables(active, definitions), definitions };
}

function correctedVariables(applied, { environmentVariables, definitions = [] }) {
  const values = new Map(Object.entries(environmentVariables).map(([name, value]) => [name.toLowerCase(), value]));
  return new Map(
    applied
      .filter(({ target }) => target.table === 'environmentVariable')
      .map(({ id, target }) => {
        const name = target.record.toLowerCase();
        const defined = definitions.find(({ schemaName }) => schemaName.toLowerCase() === name);
        return [name, { id, value: values.get(name) ?? defined?.value ?? defined?.defaultValue ?? null }];
      }),
  );
}
