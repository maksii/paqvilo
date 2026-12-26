// @test-kind security: a trace, its export and its persisted file never hold a credential that a request or an endpoint carries
// The Dataverse listener with persisted traces: a SOAP body and a service endpoint URL, each with a credential.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { entityValue, envelope, execute, pair, str } from './support/soap-requests.mjs';
import { startListener } from './support/trace-listener.mjs';

const SECRET = 'invented-hook-credential';

async function tracedListener(t, level) {
  const owner = ownedFixture(t);
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'trace-credentials-'));
  owner.remove(() => fs.rm(directory, { recursive: true, force: true }));
  const listener = await startListener({ level, stateDirectory: directory });
  owner.add(() => listener.close());
  // Everything the trace store keeps or writes, once every trace has ended.
  const kept = async () => {
    await listener.traces.flush();
    const folder = path.join(directory, 'traces');
    const files = await Promise.all(
      (await fs.readdir(folder)).map((name) => fs.readFile(path.join(folder, name), 'utf8')),
    );
    return { export: JSON.stringify(listener.traces.export()), file: files.join('') };
  };
  return { listener, kept };
}

test('a SOAP Create at full keeps the request readable and masks its credentials', async (t) => {
  const { listener, kept } = await tracedListener(t, 'full');
  const soap = (body) =>
    listener.request('POST', '/XRMServices/2011/Organization.svc/web', {
      body,
      headers: { 'content-type': 'text/xml; charset=utf-8' },
    });
  const created = await soap(
    execute('CreateRequest', 'Create', [
      pair(
        'Target',
        entityValue('serviceendpoint', [pair('name', str('Invented hook')), pair('authvalue', str(SECRET))]),
      ),
    ]),
  );
  await listener.tree(created.traceId);
  const refused = await soap(envelope(`<Unknown><password>${SECRET}</password></Unknown>`));
  await listener.tree(refused.traceId);
  for (const [place, text] of Object.entries(await kept())) {
    assert.match(text, /Invented hook/, `${place} holds the request body`);
    assert.match(text, /<b:key>authvalue<\/b:key><b:value [^>]*>\[redacted\]<\/b:value>/, place);
    assert.match(text, /<password>\[redacted\]<\/password>/, place);
    assert.ok(!text.includes(SECRET), `${place} holds no credential`);
  }
});

test('the failed check of an endpoint whose URL holds a password masks it at the default level', async (t) => {
  const { listener, kept } = await tracedListener(t, 'summary');
  const api = '/api/data/v9.2/serviceendpoints';
  const created = await listener.request('POST', api, {
    body: { name: 'Invented hook', contract: 8, authtype: 4, url: `http://user:it's-${SECRET}@127.0.0.1:9/hook` },
    headers: { prefer: 'return=representation' },
  });
  assert.equal(created.status, 201, created.text);
  const id = created.json.serviceendpointid;
  const checked = await listener.request('POST', `${api}(${id})/Microsoft.Dynamics.CRM.TriggerServiceEndpointCheck`, {
    body: {},
  });
  await listener.tree(checked.traceId);
  assert.ok(!checked.text.includes(SECRET));
  for (const [place, text] of Object.entries(await kept())) {
    assert.match(text, /http:\/\/\[redacted\]@127\.0\.0\.1:9\/hook/, `${place} names the address that failed`);
    assert.ok(!text.includes(SECRET), `${place} holds no credential`);
  }
});
