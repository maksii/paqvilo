// @test-kind contract+security: missing enhanced payloads remain incomplete without syntax advice or disclosed setting values.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDirSync } from './fixture.mjs';
import { analyzeProject } from '../lense/analysis/index.mjs';

test('enhanced component diagnostics distinguish XML syntax from absent and invalid record payloads', (t) => {
  const root = tempDirSync('paq-component-payload-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'powerpagecomponent.xml');
  const envelope = (content, type = 9) =>
    `<powerpagecomponent powerpagecomponentid="11111111-1111-4111-8111-111111111111"><name>Authentication/Invented/ClientSecret</name><powerpagecomponenttype>${type}</powerpagecomponenttype><statecode>0</statecode>${content}</powerpagecomponent>`;
  for (const content of [
    '',
    '<content/>',
    '<content></content>',
    '<content><![CDATA[]]></content>',
    '<content><![CDATA[[]]]></content>',
    '<content><![CDATA[null]]></content>',
    '<content><![CDATA["bad-secret-value"]]></content>',
  ]) {
    fs.writeFileSync(file, envelope(content));
    const report = analyzeProject(root);
    assert.equal(report.complete, false);
    assert.equal(report.ready, false);
    assert.ok(!report.findings.some((finding) => finding.ruleId === 'PAQ-SOURCE-001'));
    assert.ok(report.findings.some((finding) => finding.ruleId === 'PAQ-SOURCE-002'));
    assert.doesNotMatch(JSON.stringify(report), /bad-secret-value|Correct source syntax|ClientSecret/);
  }
  fs.writeFileSync(file, envelope('<content><![CDATA[{bad-secret-value]]></content>'));
  const invalid = analyzeProject(root);
  assert.ok(invalid.findings.some((finding) => finding.ruleId === 'PAQ-SOURCE-001'));
  assert.doesNotMatch(JSON.stringify(invalid), /bad-secret-value/);
  for (const payload of [{}, { value: '' }, { value: null }]) {
    fs.writeFileSync(file, envelope(`<content><![CDATA[${JSON.stringify(payload)}]]></content>`));
    assert.equal(analyzeProject(root).complete, true);
  }
  fs.writeFileSync(file, envelope('<content><![CDATA[{}]]></content>', 999));
  assert.ok(analyzeProject(root).coverage.skipped.some((item) => item.reason === 'unsupported-component-type'));
  fs.writeFileSync(file, envelope('').replace('</powerpagecomponent>', '</wrong>'));
  assert.ok(analyzeProject(root).findings.some((finding) => finding.ruleId === 'PAQ-SOURCE-001'));
});

test('empty enhanced export envelopes are counted without accepting malformed XML or JSON', async (t) => {
  const { PortalModel } = await import('../lense/portal-model.mjs');
  const { importPortal } = await import('../mirage/lib/importer.mjs');
  const root = tempDirSync('paq-component-placeholder-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '11111111-1111-4111-8111-111111111111';
  const file = path.join(root, 'powerpagecomponents', id, 'powerpagecomponent.xml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const envelope = (content) =>
    `<powerpagecomponent powerpagecomponentid="${id}"><name>Placeholder</name><powerpagecomponenttype>8</powerpagecomponenttype><content>${content}</content></powerpagecomponent>`;
  fs.writeFileSync(file, envelope(''));
  const report = analyzeProject(root);
  assert.equal(report.complete, true, JSON.stringify(report.coverage.skipped));
  assert.equal(report.coverage.emptyComponents, 1);
  assert.deepEqual(new PortalModel(root).warnings, []);
  assert.ok(!(await importPortal(root)).diagnostics.some((d) => d.code === 'invalid-enhanced-content'));
  for (const bad of ['{broken', '<bad>']) {
    fs.writeFileSync(file, envelope(bad));
    const malformed = analyzeProject(root);
    assert.equal(malformed.complete, false);
    assert.ok(malformed.findings.some((f) => f.ruleId === 'PAQ-SOURCE-001'));
    assert.ok(new PortalModel(root).warnings.length > 0);
    assert.ok((await importPortal(root)).diagnostics.some((d) => d.code === 'invalid-enhanced-content'));
  }
});

test('an exported site setting without a value is read as a setting without a value', (t) => {
  const root = tempDirSync('paq-component-no-value-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '11111111-1111-4111-8111-111111111111';
  const file = path.join(root, 'powerpagecomponents', id, 'powerpagecomponent.xml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (name, content, type = 9, identity = id) =>
    fs.writeFileSync(
      file,
      `<powerpagecomponent powerpagecomponentid="${identity}">\n  <name>${name}</name>\n  <powerpagecomponenttype>${type}</powerpagecomponenttype>\n  ${content}\n  <statecode>0</statecode>\n</powerpagecomponent>`,
    );
  for (const content of ['', '<content/>', '<content />']) {
    write('Authentication/Invented/ClientSecret', content);
    const report = analyzeProject(root);
    assert.equal(report.complete, true, JSON.stringify(report.coverage.skipped));
    assert.equal(report.coverage.records, 1);
    assert.deepEqual(report.findings, []);
    // The rules see the setting: a switch without a value is reported as unresolved, as with a null value.
    write('Webapi/x_item/enabled', content);
    assert.deepEqual(
      analyzeProject(root).findings.map((finding) => finding.ruleId),
      ['PP-CONFIG-002'],
    );
  }
  // Only a setting, and only in its own export folder.
  for (const [type, identity] of [
    [8, id],
    [9, '22222222-2222-4222-8222-222222222222'],
  ]) {
    write('Invented', '', type, identity);
    const report = analyzeProject(root);
    assert.equal(report.complete, false);
    assert.ok(report.findings.some((finding) => finding.ruleId === 'PAQ-SOURCE-002'));
  }
});
