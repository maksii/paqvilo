// The sources of a start that has every phase: two portals, a Solution and a companion service.
import path from 'node:path';
import { loadConfig } from '../../../lense/config.mjs';
import { withoutToolkitEnvironment } from '../../../test/fixture.mjs';
import { sourceFixture } from '../fixtures/source-site.mjs';
import { ITEM_ENTITY } from './simulation-pack-fixture.mjs';

// The first request of the service tells the test that it runs. It never becomes ready when `never` is given.
const worker = `import http from 'node:http';
const [, , gate, never] = process.argv;
http.createServer((request, response) => {
  response.statusCode = never ? 503 : 200;
  response.end('invented');
}).listen(Number(process.env.PORT), '127.0.0.1', () => { if (gate) fetch(gate + '?pid=' + process.pid).catch(() => {}); });`;
export const service = (...args) => ({
  name: 'worker',
  command: [process.execPath, 'worker.mjs', ...args],
  port: 0,
  readinessPath: '/',
});
export const portal = (id) => ({
  [`portal-${id}/website.yml`]: `adx_name: Contoso ${id}\nadx_websiteid: ${id.repeat(8)}-1111-4111-8111-111111111111\n`,
  [`portal-${id}/web-pages/home/Home.webpage.yml`]: `adx_name: Home\nadx_partialurl: /\nadx_webpageid: ${id.repeat(8)}-2222-4222-8222-222222222222\n`,
});

/** Two portals, a Solution, a companion service and the configuration files that start them. */
export async function sources(t, services = [service()]) {
  withoutToolkitEnvironment(t);
  const { root } = await sourceFixture(t, {
    prefix: 'paqvilo-start-abort-',
    files: {
      ...portal('1'),
      ...portal('2'),
      'solution/Entities/x_item/Entity.xml': ITEM_ENTITY,
      'worker.mjs': worker,
      'temporary/.keep': '',
      'toolkit/.keep': '',
      'paqvilo.config.yml': JSON.stringify({
        sites: {
          contoso: {
            source: 'portal-1',
            environments: { local: 'http://127.0.0.1:8787' },
            mirage: {
              solutionRoots: ['./solution'],
              dataverse: { enabled: true, tls: false, tds: { enabled: false } },
              profiles: { full: { companionServices: services } },
            },
          },
        },
      }),
      'mirage.project.yml': JSON.stringify({
        version: 2,
        runtime: { kind: 'dataverse-api' },
        solutions: [{ id: 'core', path: './solution' }],
        dataverse: { enabled: true, tls: false, tds: { enabled: false } },
        companionServices: services,
      }),
    },
  });
  // Locks of companion ports and other temporary files go to a folder that only this test uses.
  const temporary = path.join(root, 'temporary');
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
    const before = process.env[name];
    process.env[name] = temporary;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const config = path.join(root, 'paqvilo.config.yml');
  return {
    root,
    temporary,
    site: { config, site: 'contoso', profile: 'full' },
    project: { projectFile: path.join(root, 'mirage.project.yml') },
    'shared organization': {
      sourceDir: path.join(root, 'portal-1'),
      projectRoot: root,
      startupProfile: (await loadConfig({ config, site: 'contoso' }, {})).mirageConfig.profiles.full,
      additionalPortals: [{ sourceDir: path.join(root, 'portal-2') }],
    },
  };
}
