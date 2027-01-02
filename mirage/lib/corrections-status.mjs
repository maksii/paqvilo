// Which corrections of a site still match its source, for every deployment profile: the command `paqvilo mirage corrections`
// and the public function `checkCorrections`. It reads local files only. What it needs of the importers loads with a call.
import { reportResult } from '../../lense/cli-contract.mjs';
import { assertKnownOptions } from './known-options.mjs';

/** The configured inputs with their profiles and corrections resolved, and the Solution's environment variables. */
export async function correctionInputs(values) {
  const [
    { resolveReportInputs },
    { resolveDeploymentProfiles },
    { importSolutionData },
    { scanSolutionSources },
    { withCorrectionSwitch },
  ] = await Promise.all([
    import('../bootstrap-report.mjs'),
    import('./deployment-profiles.mjs'),
    import('./solution-data.mjs'),
    import('./solution-schema.mjs'),
    import('./corrections-settings.mjs'),
  ]);
  const { 'deployment-profile': chosen, ...given } = values;
  const inputs = await resolveReportInputs(given);
  if (!inputs.corrections?.files.length)
    throw new Error(
      'This site has no corrections: name their file in mirage.corrections (corrections in a project file).',
    );
  const { solutionRoots, order, analysisLimits, lcid } = inputs;
  const definitionsOf = async (scan) =>
    solutionRoots.length
      ? (await importSolutionData(solutionRoots, { scan, lcid, allowUnreadableRoots: true })).environmentVariables
      : [];
  const scan = await scanSolutionSources(solutionRoots, { order, analysisLimits });
  const exported = await definitionsOf(scan);
  const deploymentProfiles = resolveDeploymentProfiles(inputs.deploymentProfiles, process.cwd(), {
    sourceDir: inputs.sourceDir,
  });
  // A site without mapped profiles can name one that its export holds.
  const mapped = Object.keys(deploymentProfiles.profiles).length > 0;
  return {
    ...inputs,
    deploymentProfile: mapped ? null : (chosen ?? inputs.deploymentProfile ?? inputs.configuredProfile ?? null),
    // Whether an entry still matches does not depend on what a runtime chose to apply.
    corrections: withCorrectionSwitch(inputs.corrections, 'all'),
    deploymentProfiles,
    scan,
    // The variables of the scan that the corrections of a profile leave; most profiles leave it as it is.
    definitions: async (corrected) => (corrected === scan ? exported : definitionsOf(corrected)),
  };
}

/** The profile a start of this site has: --deployment-profile, else the one pinned in its state, else the default. */
export async function activeProfileId(inputs, chosen) {
  if (inputs.deploymentProfile) return inputs.deploymentProfile;
  if (chosen) return chosen;
  const [{ readPackState }, { savedProfilePin }] = await Promise.all([
    import('./pack-state.mjs'),
    import('./preflight.mjs'),
  ]);
  const pin = await savedProfilePin(await readPackState(inputs.stateFile), inputs.sourceDir);
  return pin && Object.hasOwn(pin, 'profile') ? pin.profile : inputs.deploymentProfiles.default;
}

/** Every profile that --check reads; a start without one counts when no profile is the default. */
function checkedProfiles({ deploymentProfile, deploymentProfiles }) {
  if (deploymentProfile) return [deploymentProfile];
  const profiles = Object.keys(deploymentProfiles.profiles);
  return deploymentProfiles.default === null ? [null, ...profiles] : profiles;
}

/** The report of a run with `profile`, and its rows with the values they found and wanted. */
export async function profileRun(inputs, profile) {
  const [
    { loadPortalProfile, withCorrectedSolution, withCorrectedVariables },
    { importProfiledPortal },
    { correctionRows, correctionsReport, isStaleStatus },
    { evaluateConfiguredRoles },
  ] = await Promise.all([
    import('./deployment-profiles.mjs'),
    import('./profiled-portal.mjs'),
    import('./corrections-report.mjs'),
    import('./corrections-roles.mjs'),
  ]);
  const loaded = await loadPortalProfile(inputs, inputs.deploymentProfile ? null : { profile });
  const corrected = await withCorrectedSolution(loaded, inputs.scan);
  const active = evaluateConfiguredRoles(
    withCorrectedVariables(loaded, await inputs.definitions(corrected)),
    inputs.host?.dataverse,
  );
  const portal = inputs.sourceDir
    ? await importProfiledPortal(inputs.sourceDir, active, {
        lcid: inputs.lcid,
        profileName: inputs.deploymentProfile,
        ...inputs.facts,
      })
    : null;
  return {
    profile,
    isStaleStatus,
    stated: active.corrections.entries,
    report: correctionsReport(active, portal),
    rows: correctionRows(active.corrections, { portal, variables: active.variableCorrections }),
  };
}

/** Each entry with its status under every checked profile. It is stale when none of those it is for applies it. */
export async function evaluatedCorrections(inputs) {
  const runs = [];
  for (const profile of checkedProfiles(inputs)) runs.push(await profileRun(inputs, profile));
  const [{ isStaleStatus, stated }] = runs;
  const entries = runs[0].rows.map((first, index) => {
    const results = runs.map(({ profile, rows }) => ({ profile, row: rows[index] }));
    const selected = results.filter(({ row }) => row.status !== 'not-selected');
    const applied = selected.filter(({ row }) => row.status === 'applied');
    return {
      id: first.id,
      ...(first.group === undefined ? {} : { group: first.group }),
      purpose: first.purpose,
      file: first.file,
      stale: !applied.length && selected.some(({ row }) => isStaleStatus(row.status)),
      ...(selected.some(({ row }) => row.status === 'pending') ? { pending: true } : {}),
      appliedFor: applied.map(({ profile }) => profile),
      statuses: results.map(({ profile, row }) => ({
        profile,
        status: row.status,
        ...(row.message ? { message: row.message } : {}),
      })),
      applied: applied[0]?.row ?? null,
    };
  });
  const findings = stated.flatMap((entry, index) => entryFindings(entry, entries[index]));
  return { profiles: runs.map(({ profile }) => profile), entries, findings };
}

/** What is wrong with an entry whatever its status says: a guard that guards nothing, or a file that is not there. */
function entryFindings({ id, file, profiles, expect, missingFile }, { statuses }) {
  const finding = (code, severity, message) => ({ code, severity, correction: id, file, message });
  return [
    ...(expect?.profile !== undefined && profiles?.includes(expect.profile)
      ? [
          finding(
            'CORRECTION_EXPECTS_OWN_PROFILE',
            'error',
            `Correction ${id} is for the profile ${expect.profile} and expects what that profile gives, so its guard always holds. State the value, or use expect: any for a local-only entry.`,
          ),
        ]
      : []),
    ...(missingFile && statuses.some(({ status }) => status === 'file-missing')
      ? [
          finding(
            'CORRECTION_FILE_MISSING',
            'warning',
            `Correction ${id} is not applied: the file ${missingFile.name} does not exist. Add the file, or delete the entry when nobody needs it.`,
          ),
        ]
      : []),
  ];
}

/** The report of `paqvilo mirage corrections --check` for these inputs. */
export async function correctionsCheck(inputs) {
  const { profiles, entries, findings } = await evaluatedCorrections(inputs);
  const stale = entries.filter((entry) => entry.stale).map(({ id }) => id);
  const report = {
    command: 'corrections',
    profiles,
    stale,
    findings,
    entries: entries.map(({ applied: _applied, ...entry }) => entry),
  };
  return reportResult(report, !stale.length && !findings.some(({ severity }) => severity === 'error'));
}

const CHECK_OPTIONS = {
  config: 'config',
  site: 'site',
  env: 'env',
  repo: 'repo',
  sourceProfile: 'source-profile',
  projectFile: 'project',
  portalId: 'portal',
  sourceDir: 'source',
  solutionRoots: 'solution-root',
};

/**
 * What `paqvilo mirage corrections --check --json` answers for a configuration, without a runtime: which corrections still
 * match the source, for every deployment profile. It reads local files only. `ok` is false where the command exits 1.
 */
export async function checkCorrections(options = {}) {
  assertKnownOptions('checkCorrections(options)', options, Object.keys(CHECK_OPTIONS));
  const given = Object.entries(CHECK_OPTIONS).filter(([name]) => options[name] !== undefined);
  return correctionsCheck(
    await correctionInputs(Object.fromEntries(given.map(([name, flag]) => [flag, options[name]]))),
  );
}
