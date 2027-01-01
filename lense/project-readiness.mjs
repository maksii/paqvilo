import path from 'node:path';
import { checkProject, inspectProjectAdoption, inspectProjectPaths } from './project-check.mjs';

// Only standalone Mirage reports have a runtime kind instead of portal counts.
const hasRequiredPages = (item) => Boolean(item.runtime) || (item.counts?.pages ?? 0) > 0;

/** Offline configured-project gate. Adoption/path inspection never imports registered packs.
 * Doctor may create its normal ignored state/cache probes, but launches no browser or portal request.
 * Deliberately project only status/path metadata: neither arbitrary error text nor runtime/profile values.
 */
export async function readyProject(directory, { config, processEnv = process.env } = {}) {
  const target = path.resolve(directory),
    configFile = path.resolve(target, config ?? 'paqvilo.config.yml');
  let checked;
  try {
    checked = checkProject(target, { config, processEnv });
  } catch {
    checked = { ok: false, todo: [{ kind: 'project-unreadable', file: '.', line: 1 }] };
  }
  const completion = {
    ok: checked.ok,
    diagnostics: checked.todo.map((item) => ({
      code: `COMPLETION_${item.kind.toUpperCase().replaceAll('-', '_')}`,
      file: item.file,
      line: item.line,
      severity: item.severity ?? 'error',
    })),
  };
  const adoption = inspectProjectAdoption(target, { config, processEnv });
  const paths = await inspectProjectPaths(target, { config, processEnv });
  let doctor;
  try {
    const { baselineError, collectDoctor } = await import('./commands/doctor.mjs');
    const { report } = await collectDoctor({ config: configFile, all: true, mirage: true }, { processEnv });
    doctor = {
      ok: report.ready,
      sites: report.reports.map((item) => ({
        site: item.site,
        ...(item.sourceSelection && { environment: item.environment }),
        ready: item.ready && hasRequiredPages(item),
        lenseReady: item.lenseReady ?? false,
        sourcesReady: (item.sourcesReady ?? false) && hasRequiredPages(item),
        mirageReady: item.mirage?.ready ?? false,
        source: item.source,
        diagnostics: [
          ...(item.errors ?? []).map((error) => {
            const baseline = item.baseline?.unavailable && baselineError(item.baseline);
            if (baseline && error === baseline.message)
              return { code: 'BASELINE_UNAVAILABLE', reason: item.baseline.unavailable, action: baseline.action };
            return { code: typeof error === 'object' ? error.code : 'LENSE_CHECK_FAILED' };
          }),
          ...(item.mirage?.errors ?? []).map(() => ({ code: 'MIRAGE_CHECK_FAILED' })),
          ...(item.counts?.pages === 0 ? [{ code: 'PORTAL_PAGES_MISSING' }] : []),
        ],
        profiles: (item.mirage?.deploymentProfiles?.profiles ?? []).map((profile) => ({
          id: profile.id,
          valid: profile.valid,
          files: profile.files,
          ...(!profile.valid ? { code: 'PROFILE_INVALID' } : {}),
        })),
      })),
    };
    // Doctor intentionally gates only its default profile. Require every profile in each
    // site's effective runtime mapping; dormant project mappings receive path-only checks.
    for (const site of doctor.sites) site.ready &&= site.profiles.every((profile) => profile.valid);
    doctor.ok &&= doctor.sites.every((site) => site.ready && site.profiles.every((profile) => profile.valid));
  } catch {
    doctor = { ok: false, sites: [], diagnostics: [{ code: 'DOCTOR_CONFIGURATION_FAILED' }] };
  }
  return {
    schemaVersion: 1,
    ok: completion.ok && adoption.ok && paths.ok && doctor.ok,
    offline: true,
    directory: target,
    checks: ['completion', 'adoption', 'paths', 'lense', 'sources', 'mirage'],
    completion,
    adoption,
    paths,
    doctor,
  };
}
