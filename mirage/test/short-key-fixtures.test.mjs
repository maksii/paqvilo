// @test-kind unproven: the checks in this file exercise short key fixtures with local fixtures; no native capture establishes the behaviour they assert.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importPortal } from '../lib/importer.mjs';
import { componentEnvelope, componentIdentity, PortalModel } from '../../lense/portal-model.mjs';
import { enhancedPortalRecords, enhancedSiteLookup } from '../lib/portal-solution.mjs';
import { serializeXml } from '../lib/solution-xml.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

// Optional public ecosystem checkouts. The synthetic code-site fixture always runs;
// these additional checks run only when PAQ_TEST_ECOSYSTEM_FIXTURES is supplied (ci:prepare provides
// pinned copies). PAQVILO_* names are reserved: the toolkit rejects unknown PAQVILO_ settings.
// The checks assert what the pinned commits hold (the number of code sites), so no other folder stands in for the
// named one: a clone of a developer's own is at whatever commit it was made.
const SUPPLIED = process.env.PAQ_TEST_ECOSYSTEM_FIXTURES;
// Without the setting every check skips, and none of the paths below is read.
const R2 = SUPPLIED ? path.resolve(SUPPLIED) : '';
const SAMPLES = path.join(R2, 'microsoft__power-pages-samples');
const CORE_PORTAL = path.join(R2, 'microsoft__gov-apptemplates', 'portals', 'core-portal');
const missing = (dir) => {
  if (!SUPPLIED) return 'PAQ_TEST_ECOSYSTEM_FIXTURES is not set; npm run ci:verify sets it to the pinned copies';
  return fs.existsSync(dir) ? false : `${path.relative(path.resolve(R2, '..', '..', '..'), dir)} is not present`;
};

const codeSites = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.name === '.powerpages-site') out.push(full);
    else codeSites(full, out);
  }
  return out;
};

async function componentTypeSources(t, source) {
  const assets = path.join(source, 'Assets');
  const websiteFile = path.join(assets, 'powerpagesites.xml');
  const sites = enhancedPortalRecords(fs.readFileSync(websiteFile, 'utf8'), 'powerpagesite');
  if (sites.length <= 1) return [{ dir: source }];

  // The public package can contain several complete sites. A runtime must refuse that whole
  // package. This mapping test exercises every component through a one-site fixture.
  await assert.rejects(importPortal(source), { code: 'AMBIGUOUS_PORTAL_SITE' });
  assert.throws(() => new PortalModel(source), { code: 'AMBIGUOUS_PORTAL_SITE' });
  const work = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-ecosystem-sites-'));
  t.after(() => fs.promises.rm(work, { recursive: true, force: true }));
  const partition = new Map(
    sites.map((site, index) => [
      site.attrs.powerpagesiteid,
      {
        site,
        dir: path.join(work, `site-${index}`),
        componentIds: [],
      },
    ]),
  );
  assert.equal(partition.size, sites.length, 'the package lists each site identity once');
  const languages = enhancedPortalRecords(
    fs.readFileSync(path.join(assets, 'powerpagesitelanguages.xml'), 'utf8'),
    'powerpagesitelanguage',
  );
  for (const [owner, selected] of partition) {
    const target = path.join(selected.dir, 'Assets');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(
      path.join(target, 'powerpagesites.xml'),
      `<powerpagesites>${serializeXml(selected.site)}</powerpagesites>`,
    );
    const owned = languages.filter((language) => enhancedSiteLookup(language) === owner);
    fs.writeFileSync(
      path.join(target, 'powerpagesitelanguages.xml'),
      `<powerpagesitelanguages>${owned.map(serializeXml).join('')}</powerpagesitelanguages>`,
    );
    fs.mkdirSync(path.join(selected.dir, 'powerpagecomponents'));
  }

  const components = path.join(source, 'powerpagecomponents');
  for (const entry of fs.readdirSync(components, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(components, entry.name);
    const xml = fs.readFileSync(path.join(dir, 'powerpagecomponent.xml'), 'utf8');
    const envelope = componentEnvelope(xml);
    const selected = partition.get(envelope?.powerpagesiteid || envelope?.websiteid);
    assert.ok(selected, `component ${entry.name} has one owner in the public fixture`);
    selected.componentIds.push(componentIdentity(xml) ?? entry.name);
    fs.cpSync(dir, path.join(selected.dir, 'powerpagecomponents', entry.name), { recursive: true });
  }
  return [...partition].map(([websiteId, selected]) => ({ ...selected, websiteId }));
}

test(
  'every power-pages-samples code site imports with IDs, pages and web files, in the Mirage and the toolkit',
  { skip: missing(SAMPLES) },
  async () => {
    const sites = codeSites(SAMPLES).sort();
    assert.equal(sites.length, 16);
    assert.ok(
      sites.includes(path.join(SAMPLES, 'samples', 'power-pages-sdk', '311-mobile-app', 'site', '.powerpages-site')),
    );
    for (const site of sites) {
      const label = path.relative(SAMPLES, site);
      const portal = await importPortal(site);
      assert.equal(portal.source.dialect, 'short-key-yaml', label);
      assert.equal(portal.records.filter((record) => !record.id).length, 0, label);
      assert.equal(portal.dataModel, 'enhanced', label);
      // Every root page is a page unless its parent chain is missing from the export (reported).
      const roots = portal.records.filter((record) => record.kind === 'webpage' && record.isroot !== false).length;
      const hierarchy = portal.diagnostics.filter((item) => item.code === 'page-hierarchy').length;
      assert.equal(portal.pages.length + hierarchy, roots, label);
      const files = portal.records.filter((record) => record.kind === 'webfile').length;
      const missingFiles = portal.diagnostics.filter((item) => item.code === 'webfile-missing').length;
      assert.equal(portal.webFiles.length + missingFiles, files, label);
      if (!hierarchy) assert.equal(missingFiles, 0, label);
      assert.ok(portal.language?.code, label);
      const model = new PortalModel(site);
      assert.deepEqual([model.format, model.shortKey], ['classic', true], label);
      if (!hierarchy)
        assert.deepEqual(
          [model.pages.size, model.webFiles.filter((file) => !file.problem).length, model.warnings],
          [portal.pages.length, portal.webFiles.length, []],
          label,
        );
    }
  },
);

test(
  'gov-apptemplates core-portal imports the same records from PAC YAML (site/) and the unpacked Solution (src/)',
  { skip: missing(CORE_PORTAL) },
  async () => {
    const yaml = await importPortal(path.join(CORE_PORTAL, 'site'));
    const solution = await importPortal(path.join(CORE_PORTAL, 'src'));
    assert.deepEqual([yaml.source.dialect, solution.source.dialect], ['standard-yaml', 'enhanced-solution']);
    const ids = (portal) => {
      const byKind = {};
      for (const record of portal.records)
        if (record.id && record.kind !== 'website') (byKind[record.kind] ??= []).push(record.id);
      return Object.fromEntries(
        Object.entries(byKind)
          .map(([kind, list]) => [kind, list.sort()])
          .sort(([a], [b]) => a.localeCompare(b)),
      );
    };
    assert.deepEqual(ids(yaml), ids(solution));
    assert.deepEqual(yaml.pages.map((page) => page.url).sort(), solution.pages.map((page) => page.url).sort());
    assert.deepEqual(yaml.webFiles.map((file) => file.url).sort(), solution.webFiles.map((file) => file.url).sort());
    // Site setting values differ only in the case of booleans (true / True).
    const differences = Object.keys(yaml.settings).filter((name) => yaml.settings[name] !== solution.settings[name]);
    assert.ok(
      differences.every((name) => yaml.settings[name].toLowerCase() === String(solution.settings[name]).toLowerCase()),
      differences.join(', '),
    );
  },
);

test(
  'public unpacked Solutions import component types 24, 26, 27, 33 and 34 without unmapped types',
  { skip: missing(R2) },
  async (t) => {
    const sources = [
      [
        path.join(
          R2,
          'microsoft__contoso-real-estate-power-platform',
          'src',
          'portal',
          'solution',
          'ContosoRealEstatePortal',
          'src',
        ),
        [27, 33],
      ],
      [path.join(R2, '365Evergreen__WorkmateProSWA', 'dataverse', 'hired-schemas', 'HiRedAUstartersolution'), [27, 34]],
      [path.join(R2, 'tonipohl__PowerPagesCodeMagazine', 'ContosoCoursesRegistrationSite_1_0_0_0'), [24, 26]],
    ].filter(([dir]) => fs.existsSync(dir));
    assert.ok(sources.length, 'Supply at least one supported public Solution checkout.');
    for (const [dir, types] of sources) {
      const records = [];
      for (const source of await componentTypeSources(t, dir)) {
        const portal = await importPortal(source.dir);
        if (source.websiteId) {
          assert.equal(portal.website.id, source.websiteId);
          const components = portal.records.filter((record) => Number.isInteger(record.powerpagecomponenttype));
          assert.deepEqual(components.map((record) => record.id).toSorted(), source.componentIds.toSorted());
          assert.ok(new PortalModel(source.dir).pages.size > 0);
        }
        records.push(...portal.records);
      }
      assert.deepEqual(
        records.filter((record) => /^component:/.test(record.kind)).map((record) => record.kind),
        [],
        dir,
      );
      for (const type of types)
        assert.ok(
          records.some((record) => record.powerpagecomponenttype === type && !/^component:/.test(record.kind)),
          `${dir} type ${type}`,
        );
    }
  },
);
