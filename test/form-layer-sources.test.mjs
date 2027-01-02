// @test-kind contract: what Lense reports of a form whose layers Mirage merged
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createModelDrivenMetadataIndex } from '../lense/model-driven-metadata.mjs';
import { createSourceInspector } from '../lense/source-inspection.mjs';
import { importSolutionMetadata } from '../mirage/lib/solution-metadata.mjs';
import { inspectionFixture } from './source-inspection-fixture.mjs';

const FILE = 'Entities/fx_widget/FormXml/main/widget-form.xml';
const LAYER =
  '<systemform><formid>widget-form</formid><form><tabs><tab name="GENERAL" ordinalvalue="0"><columns><column id="0"><sections><section name="main" ordinalvalue="0"><rows><row><cell id="{2}" solutionaction="Added" ordinalvalue="10001"><control id="fx_added" datafieldname="fx_title"/></cell></row></rows></section></sections></column></columns></tab></tabs></form><LocalizedNames><LocalizedName description="Widget form" languagecode="1033"/></LocalizedNames></systemform>';

test('an element opens the layer that describes it: its own, or the one below a differential', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  const layer = path.join(fx.work, 'layer');
  fs.mkdirSync(path.dirname(path.join(layer, FILE)), { recursive: true });
  fs.writeFileSync(path.join(layer, FILE), LAYER);
  const metadata = await importSolutionMetadata([fx.solution, layer], { order: 'explicit' });
  const index = createModelDrivenMetadataIndex({ metadata, layers: [], assets: new Map() });
  const response = index.query({ active: { formId: 'widget-form' }, budget: { items: 100, bytes: 1024 * 1024 } });
  const { controls } = response.catalogue.forms.find(({ id }) => id === 'widget-form');
  const opened = controls.map(({ id, key }) => [
    id,
    index.sourceRefsFor([key]).map(({ ref }) => path.relative(fs.realpathSync(fx.work), ref).split(path.sep)[0]),
  ]);
  assert.deepEqual(opened, [
    ['fx_title', ['solution']],
    ['fx_added', ['layer']],
  ]);
});

test('the inspection of a page reports that the base of its form is missing', async (t) => {
  const fx = inspectionFixture();
  t.after(fx.cleanup);
  fs.writeFileSync(path.join(fx.solution, FILE), LAYER);
  const { report } = await createSourceInspector({
    sourceDir: fx.portal,
    mirageConfig: { project: fx.project },
  }).inspect('/');
  const [finding, ...others] = report.unresolved.filter(({ code }) => code === 'SOLUTION_FORM_BASE_MISSING');
  assert.deepEqual(others, []);
  assert.equal(finding.kind, 'solution-layer');
  assert.match(finding.reason, /'Widget form'/);
  assert.match(finding.sourceFile, /widget-form\.xml$/);
});
