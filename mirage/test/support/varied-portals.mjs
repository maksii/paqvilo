// Invented portals of varied shape for comparing page access with a plain reading of its rules. The seed makes a portal
// repeatable: a failing comparison names it.
const DAY = 86_400_000;
export const NOW = Date.UTC(2026, 5, 15);

/** A repeatable sequence of numbers in [0, 1) (mulberry32). */
function sequence(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function chooser(seed) {
  const next = sequence(seed);
  const chance = (share) => next() < share;
  const pick = (values) => values[Math.floor(next() * values.length)];
  const some = (values, share) => values.filter(() => chance(share));
  return { chance, pick, some };
}

const ROLES = ['r1', 'r2', 'r3', 'r4', 'r5'];
const STATES = ['published', 'draft', 'unknown'];

function portalPages({ chance, pick }) {
  const pages = [{ id: 'p0', name: 'Home', title: 'Home', url: '/', parentId: null, metadata: {} }];
  for (let n = 1; n <= 14; n++) {
    let parentId = `p${Math.floor(n / 3)}`;
    if (chance(0.05)) parentId = 'absent';
    // A page whose ancestors lead back to it.
    if (chance(0.04)) parentId = `p${n}`;
    const page = { id: `p${n}`, name: `Page ${n}`, title: `Page ${n}`, url: `/page-${n}/`, parentId, metadata: {} };
    if (chance(0.3)) page.metadata.adx_publishingstateid = pick(STATES);
    if (chance(0.1)) page.metadata.adx_hiddenfromsitemap = true;
    if (chance(0.3)) page.translations = { de: { metadata: { adx_publishingstateid: pick(STATES) } } };
    pages.push(page);
  }
  return pages;
}

function portalRecords({ chance, pick, some }, pages, count) {
  const roles = ROLES.map((id) => ({
    kind: 'webrole',
    id,
    name: `Role ${id}`,
    adx_authenticatedusersrole: chance(0.2),
    adx_anonymoususersrole: chance(0.2),
    ...(chance(0.15) ? { statecode: 1 } : {}),
  }));
  const rules = Array.from({ length: count }, (_, n) => ({
    kind: 'webpageaccesscontrolrule',
    id: `rule-${n}`,
    [pick(['adx_webpageid', 'mspp_webpageid', 'webpageid'])]: pick(pages).id,
    adx_right: pick([1, 2, 2, 2, 7]),
    ...(chance(0.7) ? { adx_scope: pick([1, 1, 2, 5]) } : {}),
    adx_webpageaccesscontrolrule_webrole: some([...ROLES, 'absent-role'], 0.35),
    ...(chance(0.2) ? { adx_accesscontrolrule_publishingstate: some(STATES, 0.5) } : {}),
    ...(chance(0.15) ? { adx_statecode: 1 } : {}),
  }));
  // Roles and rules lie between records of other kinds, as in an export.
  return [...roles, ...rules].flatMap((record, n) => [{ kind: 'contentsnippet', id: `s${n}`, name: `s${n}` }, record]);
}

function portalFiles({ chance, pick }, pages) {
  return Array.from({ length: 8 }, (_, n) => ({
    id: `f${n}`,
    name: `file-${n}.css`,
    metadata: {
      kind: 'webfile',
      ...(chance(0.85) ? { adx_parentpageid: pick(pages).id } : {}),
      ...(chance(0.2) ? { adx_publishingstateid: pick(STATES) } : {}),
      ...(chance(0.2) ? { adx_releasedate: new Date(NOW + pick([-DAY, DAY])).toISOString() } : {}),
      ...(chance(0.2) ? { adx_expirationdate: new Date(NOW + pick([-DAY, DAY])).toISOString() } : {}),
    },
  }));
}

export function variedPortal(seed) {
  const random = chooser(seed);
  const { chance, pick, some } = random;
  const pages = portalPages(random);
  const languages = [
    { id: 'en', name: 'English', code: 'en-US', lcid: 1033, isDefault: true, published: true },
    { id: 'de', name: 'German', code: 'de-DE', lcid: 1031, published: chance(0.6) },
  ];
  const shortcut = (n) => ({
    id: `c${n}`,
    title: `Shortcut ${n}`,
    parentId: pick(pages).id,
    disableTargetValidation: chance(0.3),
    ...pick([{ targetPageId: pick(pages).id }, { targetPageId: 'absent' }, { targetFileId: 'f1' }, {}]),
    url: chance(0.9) ? `/shortcut-${n}` : null,
  });
  return {
    website: { id: 'site', name: 'Contoso' },
    settings: {},
    snippets: {},
    templates: {},
    pages,
    records: portalRecords(random, pages, 12),
    webFiles: portalFiles(random, pages),
    shortcuts: Array.from({ length: 8 }, (_, n) => shortcut(n)),
    siteMarkers: chance(0.5) ? [{ name: 'Access Denied', pageId: pick(pages).id }] : [],
    publishingStates: [
      { id: 'published', name: 'Published', isVisible: true },
      { id: 'draft', name: 'Draft', isVisible: false },
    ],
    websiteAccess: chance(0.6) ? [{ previewUnpublishedEntities: true, roleIds: some(ROLES, 0.4) }] : [],
    websiteLanguages: languages,
    language: languages[0],
  };
}

/** Anonymous and signed-in visitors with roles by name, by id, as objects and as stored memberships. */
export const visitors = [
  null,
  {},
  { roles: ['Role r1'], roleIds: ['r1'] },
  { id: null, roles: ['Role r2'] },
  { id: 'c1', contactId: 'c1' },
  { id: 'c1', contactId: 'c1', roles: ['Role r1', 'Role r3'] },
  { id: 'c2', contactId: 'c2', roleIds: ['r2', '{R4}'] },
  { id: 'c3', contactId: 'c3', roles: [{ id: 'r5' }, { name: 'Role r2' }] },
  { id: 'c4', contactId: 'c4', roleSource: 'memberships', roles: ['Role r1'], roleIds: ['r3'] },
  { authenticated: true, roleSource: 'memberships', roleIds: ['{R1}', 'r2'] },
];
