// The portal export as the static inventories (webapi-, liquid- and query-inventory) read it: as a start of the site
// would, with its default deployment profile and its corrections, or the export alone. Every report says which of the
// two it counted, and which corrections changed what.
import { withCorrectionSwitch } from './corrections-settings.mjs';
import { targetText } from './corrections-report.mjs';
import { loadPortalProfile, requestedProfile } from './deployment-profiles.mjs';
import { importProfiledPortal } from './profiled-portal.mjs';

/**
 * Imports the export for an inventory. `requested` is the profile to read it with instead of the default one of
 * `profiles`, `corrections` the site's corrections, `apply` the switch for them, and `bare` leaves both out. The result
 * holds what the report says: `deploymentProfile` ({ read, siteDefault, bare }) and `corrections`, null without any.
 */
export async function importForInventory(
  sourceDir,
  { requested, bare = false, profiles, corrections: configured, apply } = {},
) {
  if (bare && (requested !== undefined || apply !== undefined))
    throw new Error('--bare reads the export as it is, so it takes no --deployment-profile and no --corrections.');
  const { pin, deploymentProfile: profileName } = requestedProfile(profiles, requested);
  const corrections = apply === undefined ? configured : withCorrectionSwitch(configured, apply);
  const active = bare
    ? null
    : await loadPortalProfile({ deploymentProfiles: profiles, corrections, deploymentProfile: profileName }, pin);
  const portal = await importProfiledPortal(sourceDir, active, { profileName });
  return {
    portal,
    deploymentProfile: {
      read: active?.profile ?? requested ?? null,
      siteDefault: profiles?.default ?? null,
      ...(bare ? { bare } : {}),
    },
    corrections: corrections?.files.length
      ? correctionsRead(active?.corrections, portal.corrections?.rows ?? [])
      : null,
  };
}

/** What the entries for portal records did, and how many change something that no inventory reads. */
function correctionsRead(plan, rows) {
  const selected = rows.filter(({ status }) => status !== 'not-selected');
  return {
    apply: plan?.apply ?? 'none',
    applied: selected.filter(({ status }) => status === 'applied').map(({ id }) => id),
    entries: selected.map(({ id, status, target, field, record }) => ({
      id,
      status,
      target,
      ...(field ? { field } : {}),
      record,
    })),
    notRead: plan ? plan.entries.length - rows.length : 0,
  };
}

/** The id of the correction that changed this field of a record, as a member of a report; nothing for any other. */
export function correctedField(record, field) {
  const id = record?._corrections?.[field]?.id;
  return id === undefined ? {} : { correctedBy: id };
}
/** Whether the profile or a correction gives the field its text, so that the file beside the record is not read. */
export const isProfiledField = (record, field) => Object.hasOwn(record?._profileFields ?? {}, field);

/** The end of a text line about a corrected item. */
export const correctedNote = ({ correctedBy }) => (correctedBy === undefined ? '' : ` (corrected by ${correctedBy})`);

function profileText({ read, siteDefault, bare }) {
  if (read !== null) return `Deployment profile: ${read}${read === siteDefault ? ", the site's default" : ''}`;
  const other = siteDefault === null ? '' : `; the site's default is ${siteDefault}`;
  const hint = bare ? '' : ' (--deployment-profile reads it with one)';
  return `Deployment profile: none, the export as it is${other}${hint}`;
}

function correctionLines(corrections, { bare }) {
  if (!corrections) return [];
  const { apply, entries, notRead } = corrections;
  if (bare || apply === 'none') return ['Corrections: none applied, although the site has some'];
  const named = (list) => list.map(({ id, target, field }) => `${id} (${targetText(target, field)})`).join('; ');
  const applied = entries.filter(({ status }) => status === 'applied');
  const others = entries.filter(({ status }) => status !== 'applied');
  const faithful = apply === 'all' ? '' : ` (${apply})`;
  return [
    `Corrections${faithful}: ${applied.length} applied${applied.length ? ': ' + named(applied) : ''}`,
    ...(others.length ? [`Corrections that change nothing: ${named(others)}`] : []),
    ...(notRead
      ? [`Corrections of variables, Solutions and roles: ${notRead}. This inventory does not read what they change`]
      : []),
  ];
}

/** The lines of a text report about the state that was read. */
export const inventoryStateLines = ({ deploymentProfile, corrections }) => [
  profileText(deploymentProfile),
  ...correctionLines(corrections, deploymentProfile),
];

/** The same as one sentence for the report. */
export function inventoryStateNote({ deploymentProfile, corrections }) {
  if (deploymentProfile.read === null && !corrections?.applied.length)
    return 'Read from the export as it is. The deployment profiles and corrections of the project are not applied.';
  const parts = [
    ...(deploymentProfile.read === null ? [] : [`the deployment profile ${deploymentProfile.read}`]),
    ...(corrections?.applied.length ? ['the corrections of the site'] : []),
  ];
  return `Read from the export with ${parts.join(' and ')}, as a start with them reads it. --bare reads the export as it is.`;
}
