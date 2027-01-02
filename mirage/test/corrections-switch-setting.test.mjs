// @test-kind contract: the setting corrections of a configuration names files; a switch word there is refused with the places where the switch belongs (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig } from '../../lense/config.mjs';
import { loadProjectConfig } from '../lib/project-settings.mjs';
import { correctionsSite } from './support/corrections-site.mjs';

const refusal = (label, word) =>
  new RegExp(
    `${label.replaceAll('.', String.raw`\.`)} names the corrections files, not .*${word}.*--corrections ${word}.*startup profile`,
  );
const names = ({ files }) => files.map((file) => path.basename(file));

test('a switch word in mirage.corrections of the catalogue is refused', async (t) => {
  const site = await correctionsSite(t);
  for (const word of ['all', 'faithful', 'none']) {
    const config = await site.catalogue({ corrections: word });
    await assert.rejects(loadConfig({ config, site: 'contoso' }), refusal('mirage.corrections', word), word);
  }
  for (const given of ['corrections/site.yml', ['corrections/site.yml', 'corrections/own.yml']]) {
    const config = await site.catalogue({ corrections: given });
    const { corrections } = (await loadConfig({ config, site: 'contoso' })).mirageConfig;
    assert.deepEqual(
      names(corrections),
      [given].flat().map((file) => path.basename(file)),
    );
    assert.equal(corrections.apply, undefined);
  }
});

test('a switch word in the corrections of a project or a portal is refused', async (t) => {
  const site = await correctionsSite(t);
  const load = async (project, portal) => {
    const file = await site.write('mirage.project.yml', {
      version: 2,
      ...project,
      solutions: [{ id: 'contoso', path: 'solution' }],
      portals: [{ id: 'orders', path: 'portal', ...portal }],
    });
    return loadProjectConfig(file);
  };
  await assert.rejects(load({ corrections: 'faithful' }), refusal('corrections', 'faithful'));
  await assert.rejects(load({}, { corrections: 'none' }), refusal('portals.orders.corrections', 'none'));
  const project = await load({ corrections: 'corrections/site.yml' });
  assert.deepEqual(names(project.portals[0].corrections), ['site.yml']);
});
