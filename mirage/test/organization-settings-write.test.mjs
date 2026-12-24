// @test-kind unproven: that a write merges is recorded; how live reads and stores these forms of the XML is not
// A write of orgdborgsettings is read as XML: comments, CDATA sections, entities, attributes and prefixes. Loopback only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';
import { entity, faultText, soapSession, text } from './support/soap-session.mjs';

const root = (text) => `<OrgSettings>${text}</OrgSettings>`;

async function settings(t) {
  const client = await signedInDataverse(t, {
    app: '93000000-0000-4000-8000-000000000050',
    secret: 'PAQVILO_ORG_SETTINGS_SECRET',
    state: emptyState(),
    extensions: EXTENSIONS,
  });
  const send = jsonRequests(client);
  const [{ organizationid }] = (await send('GET', 'organizations')).json.value;
  const route = `organizations(${organizationid})`;
  const read = async () => (await send('GET', `${route}?$select=orgdborgsettings`)).json.orgdborgsettings;
  // Writes the text, and answers the stored text and the value of each setting in it.
  const write = async (orgdborgsettings) => {
    assert.equal((await send('PATCH', route, { orgdborgsettings })).status, 204, orgdborgsettings);
    const text = await read();
    const { attrs, children } = text ? parseXmlDocument(text, { root: 'OrgSettings' }) : { children: [] };
    return { text, attrs, values: Object.fromEntries(children.map((node) => [node.name, node.text])), children };
  };
  return Object.assign(write, { store: client.store });
}

test('a setting in a comment is no setting, in the first write and in a later one', async (t) => {
  const write = await settings(t);
  assert.deepEqual((await write(root('<A>4</A><!-- <A>9</A> -->'))).values, { A: '4' });
  const { values, text } = await write(root('\n <!-- <A>9</A><C>1</C> -->\n <B>1</B>'));
  assert.deepEqual(values, { A: '4', B: '1' });
  assert.doesNotMatch(text, /<!--/);
});

test('a setting keeps its text, whether written with CDATA, entities or an empty element', async (t) => {
  const write = await settings(t);
  await write(root('<A>1</A>'));
  await write(root('<E><![CDATA[x<y & z]]></E>'));
  await write(root('<F>a &lt;b&gt; &amp;amp; &#233;</F>'));
  await write(root('<G/><H></H>'));
  const expected = { A: '1', E: 'x<y & z', F: 'a <b> &amp; é', G: '', H: '' };
  assert.deepEqual((await write(root('<A>1</A>'))).values, expected);
  assert.deepEqual((await write(root('<E/>'))).values, { ...expected, E: '' });
});

test('attributes and nested elements stay with their setting, and a prefix does not make another setting', async (t) => {
  const write = await settings(t);
  await write(
    '<?xml version="1.0"?><OrgSettings xmlns:p="urn:x"><A kind="a &gt; b">1</A><N><A>7</A></N></OrgSettings>',
  );
  const kept = await write(root('<B>2</B>'));
  assert.equal(kept.attrs['xmlns:p'], 'urn:x');
  const [first, nested] = kept.children;
  assert.deepEqual([first.name, first.text, first.attrs.kind], ['A', '1', 'a > b']);
  assert.deepEqual([nested.name, nested.children[0].text], ['N', '7']);
  const { values } = await write(root('<p:A>3</p:A>'));
  assert.deepEqual(values, { 'p:A': '3', N: '', B: '2' });
});

// Each text with what the refusal says is wrong.
const FAULTS = [
  ['no xml', 'Unexpected text outside XML'],
  ['   ', 'XML must contain one complete root element'],
  ['<A>2</A>', 'The root element is <A>, not <OrgSettings>'],
  ['<OrgSettings><A>2</OrgSettings>', 'Malformed XML closing tag'],
  [root('<A>2</A><B>x & y</B>'), 'An error occurred while parsing EntityName'],
  [`<!DOCTYPE x [<!ENTITY e "2">]>${root('<A>&e;</A>')}`, 'XML declarations and external entities are not supported'],
];
function assertRefusal(message, fault) {
  assert.ok(message.startsWith(`orgdborgsettings must be a well-formed <OrgSettings> document. ${fault}.`), message);
  assert.match(message, / Nothing was stored\. /);
}

test('a text that is no settings document is refused and stores nothing, over the Web API and SOAP', async (t) => {
  const session = await soapSession();
  t.after(() => session.close());
  const [{ organizationid: id }] = (await session.call('organizations')).body.value;
  const route = `organizations(${id})`;
  const patch = (orgdborgsettings) => session.call(route, { method: 'PATCH', body: { orgdborgsettings } });
  const stored = async () => (await session.call(`${route}?$select=orgdborgsettings`)).body.orgdborgsettings;
  const update = (written) => {
    const value = text(written.replaceAll('&', '&amp;').replaceAll('<', '&lt;'));
    return session.execute('Update', { Target: entity('organization', { orgdborgsettings: value }, { id }) });
  };
  const refusesAll = async (before) => {
    for (const [written, fault] of FAULTS) {
      const { status, body } = await patch(written);
      assert.equal(status, 400, written);
      assertRefusal(body.error.message, fault);
      const { status: soapStatus, xml } = await update(written);
      assert.equal(soapStatus, 500, written); // the status of every SOAP fault
      assertRefusal(faultText(xml).replaceAll('&lt;', '<').replaceAll('&gt;', '>'), fault);
      assert.equal(await stored(), before, written);
    }
  };
  await refusesAll(null); // the first write
  assert.equal((await patch(root('<A>1</A>'))).status, 204);
  await refusesAll(root('<A>1</A>'));
  assert.equal((await update(root('<B>2</B>'))).status, 200);
  assert.equal(await stored(), root('<A>1</A><B>2</B>'));
});

test('null and an empty text clear the settings', async (t) => {
  const write = await settings(t);
  for (const nothing of [null, '']) {
    await write(root('<A>1</A>'));
    assert.equal((await write(nothing)).text, null);
  }
});

test('a stored text that cannot be read does not stop a write', async (t) => {
  const write = await settings(t);
  await write.store.transact(() => {
    write.store.state.tables.organization[0].orgdborgsettings = '<OrgSettings><A>1';
  });
  assert.equal((await write(root('<B>2</B>'))).text, root('<B>2</B>'));
});
