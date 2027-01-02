// @test-kind contract: Lense applies no correction on a hosted site and says so; in front of Mirage it shows corrected pages and opens the correction instead of the export (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { hostedCorrections, hostedCorrectionsText } from '../lense/hosted-corrections.mjs';
import { createSourceInspector, inspectionSources } from '../lense/source-inspection.mjs';
import { resolveCorrections } from '../mirage/lib/corrections-settings.mjs';
import { correctionsSite, DEFECT, entry, REPAIRED } from '../mirage/test/support/corrections-site.mjs';

const quotes = entry({
  id: 'quotes',
  target: { webtemplate: 'Orders - Reports' },
  replace: [{ find: DEFECT, with: REPAIRED }],
});

async function site(t, entries = [quotes]) {
  const fixture = await correctionsSite(t);
  await fixture.writeCorrections(entries);
  const cfg = (extra) => ({
    sourceDir: fixture.sourceDir,
    mirageConfig: { solutionRoots: [], corrections: resolveCorrections('corrections/site.yml', fixture.root) },
    ...extra,
  });
  const template = async (extra) => {
    const inspector = createSourceInspector(cfg(extra));
    const index = await inspector.sourceIndexFor('/');
    const source = [...index.sources.values()].find((item) => item.name === 'Orders - Reports');
    return { inspector, source };
  };
  return { ...fixture, cfg, template };
}

// @test-kind security: a corrected script could save records on a hosted site that the deployed script cannot
test('a hosted site is compared with the export without corrections', async (t) => {
  const { cfg, template } = await site(t);
  assert.equal((await inspectionSources(cfg())).corrections, undefined);
  const { source, inspector } = await template();
  assert.ok(source.text.includes(DEFECT));
  assert.equal(source.correction, undefined);
  const { report } = await inspector.inspect('/');
  const found = report.portalSources.find((item) => item.name === 'Orders - Reports');
  const target = await inspector.lookupSource({
    sourceKey: found.key,
    sourceRevision: found.sourceRevision,
    contentRevision: found.contentRevision,
    region: { start: 0, end: 1 },
  });
  assert.match(target.editorTarget.file, /source\.html$/);
  assert.equal(target.reason, undefined);
});

test('in front of Mirage a corrected field opens its correction instead of the export', async (t) => {
  const { template, root } = await site(t);
  const { source, inspector } = await template({ mirage: true });
  assert.ok(source.text.includes(REPAIRED));
  assert.equal(source.correction.id, 'quotes');
  const { report } = await inspector.inspect('/');
  const found = report.portalSources.find((item) => item.name === 'Orders - Reports');
  const target = await inspector.lookupSource({
    sourceKey: found.key,
    sourceRevision: found.sourceRevision,
    contentRevision: found.contentRevision,
    region: { start: 0, end: 1 },
  });
  assert.equal(target.state, 'exact');
  assert.equal(target.reason, 'field-corrected');
  assert.equal(target.editorTarget.file, path.join(root, 'corrections/site.yml'));
});

test('the session of a hosted site says how many corrections it has and that they are for Mirage only', async (t) => {
  const { cfg, write } = await site(t);
  assert.deepEqual(await hostedCorrections(cfg()), {
    configured: 1,
    applied: 0,
    message: '1 local correction is configured. They are for Mirage only: Lense applies none on a hosted site',
  });
  assert.match(hostedCorrectionsText(3), /^3 local corrections are configured/);
  assert.equal(await hostedCorrections(cfg({ mirage: true })), null, 'Mirage applies them');
  assert.equal(await hostedCorrections({ mirageConfig: {} }), null);
  await write('corrections/site.yml', 'corrections: [');
  const broken = await hostedCorrections(cfg());
  assert.equal(broken.configured, null);
  assert.match(broken.message, /cannot be read/);
});
