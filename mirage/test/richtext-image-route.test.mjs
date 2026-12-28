// @test-kind security: the portal listener serves only the reads of a rich text image and of an attached file (GET, recorded 2026-12-24 in two runs: 200) on the Dataverse path (as the portal Web API read, with its table permissions); every other /api/data request from a page stays refused for the apps origin
import test from 'node:test';
import assert from 'node:assert/strict';
import { portalRichTextImagePath, portalVerdict, PORTAL_ROUTES } from '../lib/admin-origin.mjs';

const PORTAL = 'http://127.0.0.1:8080';
const OPTIONS = { adminOrigin: 'http://127.0.0.1:8081', appsOrigin: 'http://127.0.0.1:8082', routes: PORTAL_ROUTES };
const ID = '9aa58390-2ff0-f111-84eb-6045bd8846ef';
const IMAGE = `/api/data/v9.1/msdyn_richtextfiles(${ID})/msdyn_imageblob/$value`;
const FILE = `/api/data/v9.1/msdyn_richtextfiles(${ID})/msdyn_fileblob/$value`;
const verdict = (method, path) =>
  portalVerdict(
    { method, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'image' } },
    new URL(path, PORTAL),
    OPTIONS,
  );

test('a page reads a rich text image on the Dataverse path through the portal Web API read', () => {
  for (const method of ['GET', 'HEAD']) assert.equal(verdict(method, IMAGE + '?size=full'), null);
  assert.equal(portalRichTextImagePath(IMAGE), `/_api/msdyn_richtextfiles(${ID})/msdyn_imageblob/$value`);
  assert.equal(
    portalRichTextImagePath(IMAGE.replace('v9.1', 'v9.0')),
    `/_api/msdyn_richtextfiles(${ID})/msdyn_imageblob/$value`,
  );
});

test('a page reads an attached rich text file on the recorded Dataverse path', () => {
  assert.equal(verdict('GET', FILE + '?size=full'), null);
  assert.equal(portalRichTextImagePath(FILE), `/_api/msdyn_richtextfiles(${ID})/msdyn_fileblob/$value`);
});

test('other Dataverse paths, other methods and look-alike paths stay the apps origin', () => {
  for (const [method, path] of [
    ['POST', IMAGE],
    ['PATCH', IMAGE],
    ['DELETE', IMAGE],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${ID})`],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${ID})/msdyn_imageblob`],
    ['HEAD', FILE],
    ['PUT', FILE],
    ['DELETE', FILE],
    ['GET', FILE.replace('v9.1', 'v9.0')],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${ID})/msdyn_fileblob`],
    ['GET', `/api/data/v9.1/accounts(${ID})/msdyn_imageblob/$value`],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(${ID})/msdyn_imageblob/$value/extra`],
    ['GET', `/api/data/v9.1/msdyn_richtextfiles(not-a-guid)/msdyn_imageblob/$value`],
    ['GET', "/api/data/v9.1/EntityDefinitions(LogicalName='account')"],
  ]) {
    assert.deepEqual([method, path, verdict(method, path)?.code], [method, path, 'AppsOriginRequired']);
    if (method === 'GET' && path !== IMAGE) assert.equal(portalRichTextImagePath(path), null, path);
  }
});
