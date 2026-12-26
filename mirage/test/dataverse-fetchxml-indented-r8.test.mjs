// @test-kind observation: Dataverse Web API v9.2 FetchXML documents indented between elements and GUID value forms, recorded 2026-12-19 (run cov8-fetchxml 1797664561975; step ids beside each test)
import test from 'node:test';
import assert from 'node:assert/strict';
import { queryRulesApi, conditionPath, fetchXml, MAKER, WIDGET } from './support/dataverse-query-rules.mjs';

const ALL = { Prefer: 'odata.include-annotations="*"' };
const refusal = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
const like = (letter) => `<condition attribute="name" operator="like" value="${letter}%" />`;

// indented-document.refusal.{filter-type,distinct,link-type}.{compact,crlf,lf-tab}.
test('a refusal quotes the node with the whitespace written between its children, CR LF read as LF', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const [nl, indent] of [
    ['', ''],
    ['\r\n', '  '],
    ['\n', '\t'],
  ]) {
    const line = (depth) => (nl ? (nl === '\r\n' ? '\n' : nl) + indent.repeat(depth) : '');
    const sent = (depth) => (nl ? nl + indent.repeat(depth) : '');
    const filter = await get(
      `widgets?${fetchXml(`<attribute name="name" />${sent(1)}<filter type="OR">${sent(2)}${like('a')}${sent(2)}${like('b')}${sent(1)}</filter>${sent(0)}`)}`,
      ALL,
    );
    const quoted = `<filter type="OR">${line(2)}<condition attribute="name" operator="like" value="redacted" />${line(2)}<condition attribute="name" operator="like" value="redacted" />${line(1)}</filter>`;
    assert.deepEqual(refusal(filter), [
      400,
      '0x80041122',
      `Invalid filter type specified. Valid values are 'and', or 'or'. Filter Type Value = OR NodeXml = ${quoted}`,
    ]);
    const distinct = await get(
      `widgets?fetchXml=${encodeURIComponent(`<fetch distinct="maybe">${sent(1)}<entity name="widget">${sent(2)}<attribute name="name" />${sent(1)}</entity>${sent(0)}</fetch>`)}`,
      ALL,
    );
    assert.deepEqual(refusal(distinct), [
      400,
      '0x80041115',
      `The value 'maybe' is not a valid value. NodeXml: <fetch distinct="maybe">${line(1)}<entity name="widget">${line(2)}<attribute name="name" />${line(1)}</entity>${line(0)}</fetch>`,
    ]);
    const link = await get(
      `widgets?${fetchXml(`<link-entity name="part" from="widgetid" to="widgetid" link-type="left">${sent(2)}<attribute name="name" />${sent(1)}</link-entity>`)}`,
      ALL,
    );
    assert.equal(link.json.error.code, '0x80041117');
    assert.ok(
      link.json.error.message.endsWith(`link-type = left NodeXml = ${line(2)}<attribute name="name" />${line(1)}`),
    );
  }
});

// indented-document.refusal.entity-mismatch.{compact,crlf}.
test('the entity mismatch quotes the rebuilt query: compact, its filter typed', async (t) => {
  const { get } = await queryRulesApi(t);
  const body =
    '\r\n  <attribute name="name" />\r\n  <filter>\r\n    <condition attribute="name" operator="not-null" />\r\n  </filter>\r\n';
  const answer = await get(`widgets(${WIDGET(1)})/widget_parts?${fetchXml(body)}`, ALL);
  assert.deepEqual(refusal(answer), [
    400,
    '0x80041128',
    'Entity Name specified in FetchXml does not match the entity name in the EntityExpression platformNameFromFetchXml: widget platformName: part fetchxml: <fetch distinct="false" useraworderby="false" no-lock="false" mapping="logical"><entity name="widget"><attribute name="name" /><filter type="and"><condition attribute="name" operator="not-null" /></filter></entity></fetch>',
  ]);
});

const names = async (get, attribute, operator, value) => {
  const answer = await get(conditionPath(attribute, operator, value), ALL);
  assert.equal(answer.status, 200, `${attribute} ${operator} ${value}: ${answer.text}`);
  return answer.json.value.map((row) => row.name);
};
const hexGroups = (guid) => {
  const h = guid.replaceAll('-', '');
  return `{0x${h.slice(0, 8)},0x${h.slice(8, 12)},0x${h.slice(12, 16)},{${h
    .slice(16)
    .match(/../g)
    .map((b) => `0x${b}`)
    .join(',')}}}`;
};

// guid-other-forms.{uniqueidentifier,lookup}.{eq,in}.{no-dashes,no-dashes-upper,hex-groups,spaces,braces-spaces}.
test('a GUID value reads without dashes and in hex groups, on the id and on a lookup', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const [attribute, guid, rows] of [
    ['widgetid', WIDGET(2), ['w2']],
    ['makerid', MAKER(1), ['w1', 'w2']],
  ])
    for (const value of [
      guid.replaceAll('-', ''),
      guid.replaceAll('-', '').toUpperCase(),
      hexGroups(guid),
      `  ${guid}  `,
      ` {${guid.toUpperCase()}} `,
    ]) {
      assert.deepEqual(await names(get, attribute, 'eq', value), rows);
      assert.deepEqual(await names(get, attribute, 'in', [value]), rows);
    }
});
