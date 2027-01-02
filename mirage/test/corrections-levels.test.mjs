// @test-kind contract: the files of the setting corrections add up over the levels of a catalogue, a project file and the personal files (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { deepMerge, mergedCorrections } from '../lib/merge-settings.mjs';
import { loadProjectConfig } from '../lib/project-config.mjs';
import { checkCorrections } from '../api.mjs';
import { correctionsSite, entry } from './support/corrections-site.mjs';

const own = { replace: 'own.yml' };

test('files add up once, and a replacement or null leaves out those below', () => {
  const cases = [
    [undefined, 'a.yml', 'a.yml'],
    ['a.yml', undefined, 'a.yml'],
    ['a.yml', 'b.yml', ['a.yml', 'b.yml']],
    [
      ['a.yml', 'b.yml'],
      ['./b.yml', 'c.yml'],
      ['a.yml', 'b.yml', 'c.yml'],
    ],
    ['a.yml', own, own],
    ['a.yml', null, null],
    [null, 'b.yml', { replace: 'b.yml' }],
    [own, 'b.yml', { replace: ['own.yml', 'b.yml'] }],
  ];
  for (const [below, over, wanted] of cases)
    assert.deepEqual(mergedCorrections(below, over), wanted, JSON.stringify([below, over]));
  assert.equal(mergedCorrections('a.yml', 7), 7, 'the check of the setting refuses it');
});

test('only the setting adds up, not another key of that name or another list', () => {
  const merged = (base, over) => deepMerge(base, over);
  assert.deepEqual(merged({ mirage: { corrections: 'a.yml' } }, { mirage: { corrections: 'b.yml' } }), {
    mirage: { corrections: ['a.yml', 'b.yml'] },
  });
  const profile = (value) => ({ sites: { web: { mirage: { profiles: { fast: { corrections: value } } } } } });
  assert.deepEqual(merged(profile('none'), profile('faithful')), profile('faithful'));
  assert.deepEqual(merged({ solutionRoots: ['a'] }, { solutionRoots: ['b'] }), { solutionRoots: ['b'] });
});

test('every level of a catalogue adds its files, and one shared file serves several sites', async (t) => {
  const site = await correctionsSite(t);
  const mode = (id, expect, set) => entry({ id, target: { sitesetting: 'Orders/Mode' }, expect, set });
  await site.writeCorrections([mode('shared', 'simple', 'full')], 'corrections/shared.yml');
  const title = (id, value) =>
    entry({ id, target: { contentsnippet: 'Site/SignIn/DialogEnabled' }, expect: 'false', set: value });
  await site.writeCorrections([title('own', 'mine')], 'corrections/own.local.yml');
  const web = (mirage) => ({
    source: 'portal',
    environments: { local: 'http://127.0.0.1:0' },
    mirage: { port: 0, ...mirage },
  });
  await site.write('paqvilo.config.yml', {
    defaults: { mirage: { corrections: 'corrections/shared.yml' } },
    sites: { orders: web({}), reports: web({}) },
  });
  await site.write('paqvilo.config.local.yml', {
    sites: { reports: { mirage: { corrections: 'corrections/own.local.yml' } } },
  });
  const ids = async (name) => {
    const report = await checkCorrections({ config: path.join(site.root, 'paqvilo.config.yml'), site: name });
    assert.equal(report.ok, true);
    return report.entries.map(({ id }) => id);
  };
  assert.deepEqual(await ids('orders'), ['shared']);
  assert.deepEqual(await ids('reports'), ['shared', 'own']);
  await site.write('paqvilo.config.local.yml', {
    sites: { reports: { mirage: { corrections: { replace: 'corrections/own.local.yml' } } } },
  });
  assert.deepEqual(await ids('reports'), ['own']);
});

test('a project file, its portal and its personal file add up', async (t) => {
  const site = await correctionsSite(t);
  for (const name of ['all', 'portal', 'own']) await site.writeCorrections([], `corrections/${name}.yml`);
  const file = await site.write('mirage.project.yml', {
    version: 2,
    corrections: 'corrections/all.yml',
    environmentVariables: { x_Region: 'south', x_ServiceUrl: 'http://shared' },
    portals: [{ id: 'main', source: 'portal', corrections: 'corrections/portal.yml' }],
  });
  await site.write('mirage.project.local.yml', {
    corrections: 'corrections/own.yml',
    environmentVariables: { x_region: 'north' },
  });
  const files = async () => {
    const project = await loadProjectConfig(file);
    return project.portals[0].corrections.files.map((item) => path.basename(item));
  };
  assert.deepEqual(await files(), ['all.yml', 'own.yml', 'portal.yml']);
  await site.write('mirage.project.local.yml', { corrections: { replace: ['corrections/own.yml'] } });
  assert.deepEqual(await files(), ['own.yml', 'portal.yml'], 'a level above still adds its own');
  await site.write('mirage.project.local.yml', { corrections: { replace: 7 } });
  await assert.rejects(files(), /corrections/);
});
